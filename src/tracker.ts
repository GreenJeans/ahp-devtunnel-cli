/** Shared channel tracker: one channel's state, seeded from the subscribe
 *  snapshot and kept current by pumping the subscription's action
 *  envelopes through the channel's official reducer. (`AhpStateMirror`
 *  cannot be used for chat channels — it has no `ahp-chat:` routing.)
 *
 *  Reducer failures and the subscription ending are surfaced to the caller
 *  through optional hooks. Without hooks the tracker keeps the long-standing
 *  behaviour of read/enrich/prompt: a rejected action leaves the prior state
 *  in place and a closed subscription simply stops the pump. */
import type { ActionEnvelope, StateAction } from "@microsoft/agent-host-protocol";
import type { AhpClient, Subscription } from "@microsoft/agent-host-protocol/client";
import { isTransientSubscribeError, withRetry } from "./opening.js";

export type Reducer<S> = (state: S, action: StateAction) => S;

export interface TrackerHooks {
  /** After an action envelope was reduced into `state` (in arrival order). */
  onAction?: (envelope: ActionEnvelope) => void;
  /** The reducer threw on this envelope; `state` keeps its prior value. */
  onReducerError?: (error: unknown, envelope: ActionEnvelope) => void;
  /** The subscription ended without `close()` being called (socket drop,
   *  client teardown). `error` is set when the iterator itself threw. */
  onEnd?: (error?: unknown) => void;
}

export class ChannelTracker<S> {
  state!: S; // assigned in the constructor before the pump can observe it
  private pump: Promise<void>;
  private closing = false;
  constructor(private client: AhpClient, readonly uri: string, subscription: Subscription, initial: S, reduce: Reducer<S>, hooks: TrackerHooks = {}) {
    this.state = initial;
    this.pump = (async () => {
      let failure: unknown;
      try {
        for await (const ev of subscription) {
          if (ev.type !== "action") continue;
          try { this.state = reduce(this.state, ev.params.action); }
          catch (e) { hooks.onReducerError?.(e, ev.params); continue; }
          hooks.onAction?.(ev.params);
        }
      } catch (e) { failure = e; }
      if (!this.closing) hooks.onEnd?.(failure);
    })();
  }
  async waitFor(pred: (s: S) => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred(this.state)) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return pred(this.state);
  }
  async close(): Promise<void> {
    this.closing = true;
    try { await this.client.unsubscribe(this.uri); } catch { /* best effort */ }
    await Promise.race([this.pump, new Promise((r) => setTimeout(r, 500))]);
  }
}

/** Subscribe and track; null (after a best-effort unsubscribe) when the
 *  host returns no snapshot for the channel. */
export async function subscribeTracker<S>(client: AhpClient, uri: string, reduce: Reducer<S>, hooks?: TrackerHooks): Promise<ChannelTracker<S> | null> {
  // subscribe is read-only: transient faults (timeout / transport) get the
  // bounded retry (src/opening.ts, D-0393); an RPC error answer does not.
  const { result, subscription } = (await withRetry(() => client.subscribe(uri), { retryable: isTransientSubscribeError })).value;
  const snap = result.snapshot?.state as S | undefined;
  if (!snap) {
    try { await client.unsubscribe(uri); } catch { /* best effort */ }
    return null;
  }
  return new ChannelTracker(client, uri, subscription, snap, reduce, hooks);
}
