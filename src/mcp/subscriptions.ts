/** Subscription leases over one held host connection.
 *
 *  `AhpClient.unsubscribe(uri)` is connection-wide: it ends EVERY local
 *  reader of the channel and the host's subscription with it. serve-mcp
 *  runs its tool calls and its lifecycle poll on one connection, so the
 *  poll closing its read used to end the tracker a send was still
 *  verifying on, and a delivered send reported UNKNOWN (finding
 *  serve-mcp-delivered-reported-unknown).
 *
 *  Each user of the connection (one tool call, one poll cycle) therefore
 *  works through its own lease: an AhpClient view whose unsubscribe ends
 *  that lease's readers only. The host is told to unsubscribe when the last
 *  lease reading the channel lets go. Within one lease unsubscribe keeps its
 *  usual meaning. */
import type { SubscribeResult } from "@microsoft/agent-host-protocol";
import type { AhpClient, SubscribeOptions, Subscription, SubscriptionEvent } from "@microsoft/agent-host-protocol/client";

export interface ClientLease {
  /** The connection's client, with subscribe/unsubscribe scoped to this lease. */
  client: AhpClient;
  /** End every reader this lease still has open. Idempotent; the lease
   *  cannot subscribe again. */
  release(): void;
}

const DONE: IteratorResult<SubscriptionEvent> = { value: undefined, done: true };

/** One lease's reader. Ends when the lease closes it or the connection does.
 *
 *  A reader attaches before its snapshot is requested, so on a channel
 *  another lease already holds open it also receives the actions the
 *  snapshot already includes. Those are skipped: reduced twice, a streamed
 *  chunk would appear twice. Refusals always pass; they are never reduced,
 *  and a send's settlement needs them. */
class LeasedReader implements AsyncIterableIterator<SubscriptionEvent> {
  private closed = false;
  private wake: (() => void) | undefined;
  private readonly inner: AsyncIterator<SubscriptionEvent>;
  constructor(readonly uri: string, subscription: Subscription, private readonly fromSeq: number | undefined) {
    this.inner = subscription[Symbol.asyncIterator]();
  }
  [Symbol.asyncIterator](): this { return this; }
  async next(): Promise<IteratorResult<SubscriptionEvent>> {
    while (!this.closed) {
      const r = await new Promise<IteratorResult<SubscriptionEvent>>((resolve, reject) => {
        this.wake = () => resolve(DONE);
        this.inner.next().then(resolve, reject);
      });
      if (this.closed) break;
      if (r.done || !this.inSnapshot(r.value)) return r;
    }
    return DONE;
  }
  async return(): Promise<IteratorResult<SubscriptionEvent>> { await this.close(); return DONE; }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.wake?.();
    void this.inner.return?.()?.catch(() => {});
  }
  private inSnapshot(ev: SubscriptionEvent): boolean {
    return ev.type === "action" && this.fromSeq !== undefined && !ev.params.rejectionReason && ev.params.serverSeq <= this.fromSeq;
  }
}

interface Hold { reader?: LeasedReader; dropped: boolean }

export class SubscriptionHub {
  /** Open readers per channel, across all leases. */
  private readonly holds = new Map<string, number>();
  constructor(private readonly base: AhpClient) {}

  lease(): ClientLease {
    const mine = new Map<string, Set<Hold>>();
    let released = false;

    const drop = (uri: string, hold: Hold): void => {
      if (hold.dropped) return;
      hold.dropped = true;
      mine.get(uri)?.delete(hold);
      void hold.reader?.close();
      const left = (this.holds.get(uri) ?? 1) - 1;
      if (left > 0) { this.holds.set(uri, left); return; }
      this.holds.delete(uri);
      void this.base.unsubscribe(uri).catch(() => { /* best effort, as in tracker.ts */ });
    };
    const dropAll = (uri: string): void => { for (const hold of [...(mine.get(uri) ?? [])]) drop(uri, hold); };

    const subscribe = async (uri: string, options?: SubscribeOptions): Promise<{ result: SubscribeResult; subscription: Subscription }> => {
      if (released) throw new Error(`subscription lease already released (${uri})`);
      // Counted before the request goes out, so another lease letting go
      // during the round trip does not unsubscribe the channel under it.
      const hold: Hold = { dropped: false };
      if (!mine.has(uri)) mine.set(uri, new Set());
      mine.get(uri)!.add(hold);
      this.holds.set(uri, (this.holds.get(uri) ?? 0) + 1);
      try {
        const { result, subscription } = await this.base.subscribe(uri, options);
        const reader = new LeasedReader(uri, subscription, result.snapshot?.fromSeq);
        // Given up while the request was out (a subscribe timeout).
        if (hold.dropped) await reader.close(); else hold.reader = reader;
        return { result, subscription: reader as unknown as Subscription };
      } catch (e) { drop(uri, hold); throw e; }
    };
    const unsubscribe = async (uri: string): Promise<void> => { dropAll(uri); };

    // A proxy, not a derived object: the client keeps counters on itself
    // (clientSeq, request ids), and every lease must share them.
    const client = new Proxy(this.base, {
      get(target, key) {
        if (key === "subscribe") return subscribe;
        if (key === "unsubscribe") return unsubscribe;
        const v = Reflect.get(target, key, target) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
      set(target, key, value) { return Reflect.set(target, key, value, target); },
    });
    return { client, release: () => { released = true; for (const uri of [...mine.keys()]) dropAll(uri); } };
  }
}
