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

export type Reducer<S> = (state: S, action: StateAction) => S;

/** A host refusal of one dispatch, as echoed on the channel: the
 *  envelope carrying our action came back with a `rejectionReason`
 *  (the host declined to apply it) and an `origin` naming the
 *  dispatching client + its clientSeq. Recorded by the tracker pump
 *  BEFORE the envelope is reduced, so a settlement check always sees
 *  the refusal even when the local reducer would have applied the
 *  refused action to tracker state. */
export interface DispatchRejection {
  clientSeq: number;
  clientId: string;
  /** The host's stated reason, verbatim. */
  reason: string;
  actionType: string;
}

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
  /** Every dispatch refusal echoed on this channel, in arrival order. */
  readonly rejections: DispatchRejection[] = [];
  private pump: Promise<void>;
  private closing = false;
  constructor(private client: AhpClient, readonly uri: string, subscription: Subscription, initial: S, reduce: Reducer<S>, hooks: TrackerHooks = {}) {
    this.state = initial;
    this.pump = (async () => {
      let failure: unknown;
      try {
        for await (const ev of subscription) {
          if (ev.type !== "action") continue;
          const env = ev.params;
          if (typeof env.rejectionReason === "string" && env.rejectionReason !== "" && env.origin) {
            this.rejections.push({ clientSeq: env.origin.clientSeq, clientId: env.origin.clientId, reason: env.rejectionReason, actionType: env.action.type });
            // A refused action is not a state change: the envelope
            // carries the action the host DECLINED to apply, so
            // reducing it would make the very change the host said
            // did not happen (ahpc channels.ts `rejected`). Record
            // for settlement; never reduce.
            continue;
          }
          try { this.state = reduce(this.state, ev.params.action); }
          catch (e) { hooks.onReducerError?.(e, ev.params); continue; }
          hooks.onAction?.(ev.params);
        }
      } catch (e) { failure = e; }
      if (!this.closing) hooks.onEnd?.(failure);
    })();
  }
  /** The host's reason for refusing the dispatch with this clientSeq,
   *  or undefined when no matching refusal has been echoed. When
   *  `clientId` is given the refusal must also be attributed to that
   *  client (clientSeq is a per-client counter — another client's
   *  dispatch can carry the same number). */
  rejectionFor(clientSeq: number, clientId?: string): string | undefined {
    return this.rejections.find((r) => r.clientSeq === clientSeq && (clientId === undefined || r.clientId === clientId))?.reason;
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

export interface DispatchVerifyResult {
  verified: boolean;
  /** Set when the host refused the dispatch: its stated reason,
   *  surfaced immediately instead of as a verify timeout. */
  rejection?: string;
}

/** Verify one dispatch: poll the tracker until `pred` holds (the
 *  read-back success path, unchanged), the host's echo refuses the
 *  dispatch (origin-matched on clientSeq — and on clientId when the
 *  caller knows its own), or the deadline passes. The refusal is
 *  checked FIRST on every pass: a rejected envelope is recorded
 *  before it is reduced, and a refusal settles the dispatch even if
 *  the local reduction of that same envelope made `pred` true — the
 *  host did not apply the action, whatever our mirror shows. */
export async function waitForDispatch<S>(
  tracker: ChannelTracker<S>,
  pred: (s: S) => boolean,
  opts: { clientSeq: number; clientId?: string; timeoutMs: number },
): Promise<DispatchVerifyResult> {
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    const rejection = tracker.rejectionFor(opts.clientSeq, opts.clientId);
    if (rejection !== undefined) return { verified: false, rejection };
    if (pred(tracker.state)) return { verified: true };
    if (Date.now() >= deadline) return { verified: false };
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Bound on one subscribe round-trip, on the follow connect timeout's
 *  precedent (attend-follow's `FOLLOW_DEFAULTS.connectTimeoutMs`). A
 *  host that never answers a subscribe — a wedged session channel —
 *  must not stall a reader forever: on expiry subscribeTracker
 *  unsubscribes best-effort and answers null, exactly as it does for a
 *  snapshot-less reply. */
export const SUBSCRIBE_TIMEOUT_MS = 10_000;

/** Subscribe and track; null (after a best-effort unsubscribe) when the
 *  host returns no snapshot for the channel — or none within
 *  `timeoutMs` (SUBSCRIBE_TIMEOUT_MS unless a test injects a bound). */
export async function subscribeTracker<S>(client: AhpClient, uri: string, reduce: Reducer<S>, hooks?: TrackerHooks, timeoutMs: number = SUBSCRIBE_TIMEOUT_MS): Promise<ChannelTracker<S> | null> {
  let timer: NodeJS.Timeout | undefined;
  const raced = await Promise.race([
    client.subscribe(uri),
    new Promise<null>((res) => { timer = setTimeout(() => res(null), timeoutMs); }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  if (raced === null) {
    try { await client.unsubscribe(uri); } catch { /* best effort */ }
    return null;
  }
  const { result, subscription } = raced;
  const snap = result.snapshot?.state as S | undefined;
  if (!snap) {
    try { await client.unsubscribe(uri); } catch { /* best effort */ }
    return null;
  }
  return new ChannelTracker(client, uri, subscription, snap, reduce, hooks);
}
