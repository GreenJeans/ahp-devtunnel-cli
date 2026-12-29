/** Reading many sessions without all-or-nothing.
 *
 *  A host with hundreds of sessions can take longer to read than any caller
 *  will wait, and a few of its sessions may be gone or stuck. So a read of
 *  the whole host is made of parts that each stand alone:
 *  - the listing is paged, and pages already received survive a later one
 *    that never arrives;
 *  - every session is read on its own, and one that fails is that session's
 *    fact, not the read's;
 *  - a read that is stopped (its bound passed, or the connection was lost)
 *    returns what it has and names the sessions it did not get to;
 *  - sessions the listing shows waiting for input are read first, then those
 *    with a turn running, so a read cut short has still seen the likeliest
 *    gates.
 *  READ tier only. */
import type { SessionSummary } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { decodeStatus } from "./map-session.js";

export interface Listing {
  items: SessionSummary[];
  error: Error | null;
  /** The listing was cut off (timeout, lost connection) rather than refused
   *  by the host: `items` is then a true but incomplete part of it. */
  cut: boolean;
}

/** The host's session listing, page by page. Never throws. */
export async function listSessionPages(client: AhpClient): Promise<Listing> {
  const items: SessionSummary[] = []; let cursor: string | undefined;
  try {
    do {
      const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100, ...(cursor ? { cursor } : {}) } as never) as { items: SessionSummary[]; nextCursor?: string };
      items.push(...page.items); cursor = page.nextCursor;
    } while (cursor);
    return { items, error: null, cut: false };
  } catch (e) {
    // A numeric code is the host's own answer; anything else means no answer came.
    return { items, error: e as Error, cut: typeof (e as { code?: unknown }).code !== "number" };
  }
}

/** Read order: waiting for input, then a turn running, then sessions the
 *  listing does not carry (this client's own spawns), then the rest. */
export function readRank(listedStatus: number | undefined): number {
  if (listedStatus === undefined) return 2;
  const s = decodeStatus(listedStatus).ahpStatus;
  return s === "input_needed" ? 0 : s === "in_progress" ? 1 : 3;
}

/** True once a read should stop: its signal aborted, or its connection is gone. */
export const readStopped = (client: AhpClient, signal?: AbortSignal): (() => boolean) =>
  () => {
    if (signal?.aborted) return true;
    // Optional: a stand-in client need not track its connection.
    const status = (client as Partial<AhpClient>).connectionState?.status;
    return status === "closing" || status === "closed";
  };

export interface EachRead<R> {
  /** One result per item, in item order; undefined = not read. */
  results: (R | undefined)[];
  /** How many items were not read. */
  unread: number;
}

/** Run `read` over the items, at most `limit` at a time, lowest `rank`
 *  first. Once stopped, no further read starts and the call returns at once:
 *  an item whose read had not finished, or failed because of the stop, is
 *  unread. `read` reports a failure through `failed`, it does not throw. */
export async function readEach<T, R>(items: T[], limit: number, read: (item: T) => Promise<R>, o: {
  failed: (r: R) => boolean; stopped: () => boolean; signal?: AbortSignal; rank?: (item: T) => number;
}): Promise<EachRead<R>> {
  const results = new Array<R | undefined>(items.length).fill(undefined);
  const order = items.map((_, i) => i);
  if (o.rank) { const rank = items.map(o.rank); order.sort((a, b) => rank[a] - rank[b] || a - b); }
  let next = 0; let open = true;
  const worker = async () => {
    while (open && next < order.length && !o.stopped()) {
      const i = order[next++];
      const r = await read(items[i]);
      if (open && !(o.failed(r) && o.stopped())) results[i] = r;
    }
  };
  const work = Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((res) => {
    if (!o.signal) return;
    onAbort = res;
    if (o.signal.aborted) res(); else o.signal.addEventListener("abort", onAbort, { once: true });
  });
  try { await Promise.race([work, aborted]); }
  finally { open = false; if (onAbort) o.signal?.removeEventListener("abort", onAbort); }
  return { results, unread: results.filter((r) => r === undefined).length };
}

/** Settle as `p` does, or reject as soon as the signal aborts. */
export function orAbort<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  let onAbort: (() => void) | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => {
    onAbort = () => rej(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
  })]).finally(() => { if (onAbort) signal.removeEventListener("abort", onAbort); });
}
