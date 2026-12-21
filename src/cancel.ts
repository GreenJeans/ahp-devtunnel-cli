/** Cancel one in-flight turn (WRITE tier; H1).
 *
 *  Protocol: client-dispatchable `chat/turnCancelled {turnId, duration}`
 *  on the CHAT channel — the same dispatch stop-and-send makes before
 *  its message. This verb is the standalone form: stop the turn, send
 *  nothing after it.
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `cancel` domain over
 *  the canonical-JSON envelope below (host scope, session, exact turn
 *  id) — host-bound by construction, like unqueue's. The dry-run
 *  resolves the session's active turn when `--turn` is omitted, so the
 *  ticket always names the exact turn it may cancel; a live run whose
 *  active turn has moved on refuses in the canary rather than
 *  cancelling whatever replaced it.
 *
 *  Gate discipline is unqueue's: the write flag + the session
 *  allowlist, canary-checked before dispatch, verified by reading the
 *  active turn back out of chat state. A host refusal settles
 *  immediately as `rejection`. A verify timeout is outcome unknown —
 *  never blind-retry. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { chatReducer, sessionReducer, type ChatState, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { buildTurnCancelledAction, CanaryError, resolveChatUri, subscribeTracker, type ChannelTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";
import type { SessionTracker } from "./archive.js";

export interface CancelTicketEnvelope {
  v: 1;
  command: "cancel";
  hostScope: string;
  sessionUri: string;
  turnId: string;
}

export function cancelTicketPreimage(e: CancelTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintCancelTicket(dir: string, e: CancelTicketEnvelope): string {
  return mintTicket(dir, "cancel", cancelTicketPreimage(e));
}

export interface CancelPlan {
  sessionUri: string;
  chatUri: string;
  turnId: string;
  durationMs: number;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  `turnId` null means "the active turn, whichever it is" — resolved
 *  here so the caller can put the exact id in the ticket envelope
 *  (the dry-run form). Throws CanaryError on missing state, no turn
 *  in flight, or an active turn that is not the ticketed one. */
export async function planCancel(
  client: AhpClient,
  args: { sessionUri: string; turnId: string | null },
): Promise<{ plan: CancelPlan; chatTracker: ChannelTracker<ChatState>; sessionTracker: SessionTracker }> {
  const sessionTracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  const chatUri = resolveChatUri(sessionTracker.state);
  if (!chatUri) { await sessionTracker.close(); throw new CanaryError(`session ${args.sessionUri} has no chat`); }
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  const active = chatTracker.state.activeTurn as { id: string; startedAt?: string } | undefined;
  if (!active) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`session ${args.sessionUri} has no turn in flight on chat ${chatUri} (nothing to cancel)`);
  }
  if (args.turnId !== null && active.id !== args.turnId) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`active turn on chat ${chatUri} is ${active.id}, not the ticketed ${args.turnId} — the turn moved on; nothing cancelled`);
  }
  const started = active.startedAt ? Date.parse(active.startedAt) : NaN;
  const durationMs = Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0;
  return { plan: { sessionUri: args.sessionUri, chatUri, turnId: active.id, durationMs }, chatTracker, sessionTracker };
}

/** Dispatch the cancel and verify by read-back: the ticketed turn
 *  must no longer be the chat's active turn. Caller MUST have added
 *  plan.chatUri to the transport WriteGate first. */
export async function dispatchCancel(
  client: AhpClient,
  planned: { plan: CancelPlan; chatTracker: ChannelTracker<ChatState> },
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<{ clientSeq: number; verified: boolean; rejection?: string }> {
  const { plan, chatTracker } = planned;
  const handle = client.dispatch(plan.chatUri, buildTurnCancelledAction(plan.turnId, plan.durationMs) as never);
  const outcome = await waitForDispatch(chatTracker,
    (s) => (s.activeTurn as { id?: string } | undefined)?.id !== plan.turnId,
    { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs });
  return { clientSeq: handle.clientSeq, verified: outcome.verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}) };
}
