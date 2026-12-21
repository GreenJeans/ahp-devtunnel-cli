/** `cli wait`: block until a session reaches a target status (2026-12-03).
 *  READ tier only (subscribe/unsubscribe). Replaces the ad-hoc
 *  "poll probe until it flips" loops. Prints status/title only — never
 *  transcript content.
 *
 *  `--until gate` is different: it watches the chat's `activeTurn` for an
 *  open gate (an unanswered input request or a tool call pending
 *  confirmation), not the session status bits — those can lag the part
 *  appearing or miss the flip entirely. */
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { decodeStatus, type AhpStatus } from "./map-session.js";
import { collectPendingGates, type PendingGate } from "./gates.js";
import { resolveChatUri, subscribeTracker } from "./prompt.js";
import { chatUrisOf } from "./session-chats.js";

export type WaitTarget = "idle" | "input-needed" | "gate" | "any";
export const WAIT_TARGETS: readonly WaitTarget[] = ["idle", "input-needed", "gate", "any"];

/** Status-based targets only; `gate` never matches on status. */
export function statusMatches(status: AhpStatus, until: WaitTarget): boolean {
  if (until === "gate") return false;
  if (until === "any") return status === "idle" || status === "input_needed" || status === "error";
  if (until === "idle") return status === "idle";
  return status === "input_needed";
}

export interface WaitResult {
  reached: boolean;
  status: AhpStatus;
  title: string;
  waitedMs: number;
}

export async function waitForSessionStatus(
  client: AhpClient,
  sessionUri: string,
  opts: { until?: WaitTarget; timeoutMs?: number; pollMs?: number; refreshMs?: number } = {},
): Promise<WaitResult> {
  const until = opts.until ?? "any";
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const pollMs = opts.pollMs ?? 250;
  const refreshMs = opts.refreshMs ?? 1000;
  const { result, subscription } = await client.subscribe(sessionUri);
  let state = (result as { snapshot: { state: SessionState } }).snapshot.state;
  const pump = (async () => {
    try {
      for await (const ev of subscription) {
        if (ev.type === "action") {
          try { state = sessionReducer(state, ev.params.action as never); } catch { /* keep prior state */ }
        }
      }
    } catch { /* subscription closed */ }
  })();
  void pump;
  const t0 = Date.now();
  let lastRefresh = t0;
  try {
    for (;;) {
      const status = decodeStatus(state.status as unknown as number).ahpStatus;
      if (statusMatches(status, until)) {
        return { reached: true, status, title: state.title ?? "", waitedMs: Date.now() - t0 };
      }
      if (Date.now() - t0 >= timeoutMs) {
        return { reached: false, status, title: state.title ?? "", waitedMs: Date.now() - t0 };
      }
      // Readback refresh: the reduced action stream is only
      // one host's dialect of the truth. On the SDK demo host a turn's
      // completion never moved the reduced session status at all —
      // wait polled 100 s past a finished turn while `state` read the
      // truth throughout (demo-host-conformance F1). So wait also
      // re-reads the snapshot on a slow cadence and adopts it: a fresh
      // subscribe returns the host's current snapshot, which is the
      // durable truth on every host (the protocol's own recovery
      // path). The refresh subscription is a second local consumer on
      // the same channel; closing it does not unsubscribe the main
      // one. A failed refresh keeps the prior state — the action pump
      // may still be carrying the truth.
      if (Date.now() - lastRefresh >= refreshMs) {
        lastRefresh = Date.now();
        try {
          const again = await client.subscribe(sessionUri);
          const snap = (again.result as { snapshot?: { state: SessionState } }).snapshot?.state;
          if (snap) state = snap;
          await again.subscription.close().catch(() => {});
        } catch { /* keep prior state */ }
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    try { await client.unsubscribe(sessionUri); } catch { /* best effort */ }
  }
}

export interface GateWaitResult extends WaitResult {
  /** The default chat (earlier field). */
  chatUri: string | null;
  /** Open gates across ALL of the session's chats; each carries `chat`. */
  gates: PendingGate[];
}

/** Block until ANY of the session's chats has at least one open gate on its
 *  active turn (subagent / tool chats included — chats are
 *  discovered as the session catalog grows). Reads chat state
 *  (activeTurn.responseParts) via the reducer; the session status is
 *  reported for information only and never decides the outcome. A session
 *  with no chat yet is watched until one appears. */
export async function waitForGate(
  client: AhpClient,
  sessionUri: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<GateWaitResult> {
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const pollMs = opts.pollMs ?? 250;
  const session = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!session) throw new Error(`no session snapshot for ${sessionUri}`);
  const chats = new Map<string, NonNullable<Awaited<ReturnType<typeof subscribeTracker<ChatState>>>>>();
  const failed = new Set<string>();
  const t0 = Date.now();
  try {
    for (;;) {
      for (const uri of chatUrisOf(session.state)) {
        if (chats.has(uri) || failed.has(uri)) continue;
        try { const t = await subscribeTracker<ChatState>(client, uri, (s, a) => chatReducer(s, a as never)); if (t) chats.set(uri, t); else failed.add(uri); } catch { failed.add(uri); }
      }
      const gates = [...chats].flatMap(([uri, t]) => collectPendingGates(t.state, uri));
      const status = decodeStatus(session.state.status as unknown as number).ahpStatus;
      const chatUri = resolveChatUri(session.state) ?? null;
      const base = { status, title: session.state.title ?? "", waitedMs: Date.now() - t0, chatUri, gates };
      if (gates.length > 0) return { reached: true, ...base };
      if (Date.now() - t0 >= timeoutMs) return { reached: false, ...base };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    for (const t of chats.values()) await t.close().catch(() => {});
    await session.close().catch(() => {});
  }
}
