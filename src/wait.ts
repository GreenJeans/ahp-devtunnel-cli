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
  opts: { until?: WaitTarget; timeoutMs?: number; pollMs?: number } = {},
): Promise<WaitResult> {
  const until = opts.until ?? "any";
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const pollMs = opts.pollMs ?? 250;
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
  try {
    for (;;) {
      const status = decodeStatus(state.status as unknown as number).ahpStatus;
      if (statusMatches(status, until)) {
        return { reached: true, status, title: state.title ?? "", waitedMs: Date.now() - t0 };
      }
      if (Date.now() - t0 >= timeoutMs) {
        return { reached: false, status, title: state.title ?? "", waitedMs: Date.now() - t0 };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    try { await client.unsubscribe(sessionUri); } catch { /* best effort */ }
  }
}

export interface GateWaitResult extends WaitResult {
  chatUri: string | null;
  gates: PendingGate[];
}

/** Block until the session's chat has at least one open gate on its active
 *  turn. Reads chat state (activeTurn.responseParts) via the reducer; the
 *  session status is reported for information only and never decides the
 *  outcome. A session with no chat yet is watched until one appears. */
export async function waitForGate(
  client: AhpClient,
  sessionUri: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<GateWaitResult> {
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const pollMs = opts.pollMs ?? 250;
  const session = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!session) throw new Error(`no session snapshot for ${sessionUri}`);
  let chat: Awaited<ReturnType<typeof subscribeTracker<ChatState>>> = null;
  let chatUri: string | null = null;
  const t0 = Date.now();
  try {
    for (;;) {
      if (!chat) {
        chatUri = resolveChatUri(session.state) ?? null;
        if (chatUri) chat = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
      }
      const gates = chat ? collectPendingGates(chat.state) : [];
      const status = decodeStatus(session.state.status as unknown as number).ahpStatus;
      const base = { status, title: session.state.title ?? "", waitedMs: Date.now() - t0, chatUri, gates };
      if (gates.length > 0) return { reached: true, ...base };
      if (Date.now() - t0 >= timeoutMs) return { reached: false, ...base };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    await chat?.close().catch(() => {});
    await session.close().catch(() => {});
  }
}
