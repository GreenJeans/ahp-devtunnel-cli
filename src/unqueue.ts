/** Remove one pending (queued or steering) message from one session's
 *  chat — the removal half of the queue surface: prompt/send can set a
 *  pending message (`chat/pendingMessageSet`) but until now nothing
 *  here could take one back.
 *
 *  Protocol: client-dispatchable `chat/pendingMessageRemoved
 *  {kind, id}` on the CHAT channel (ahpc's `unqueue` is the same one
 *  dispatch). The host removes the entry only when both id and kind
 *  match; unknown ids and mismatched kinds are protocol no-ops, so
 *  the canary resolves the message's actual kind from chat state and
 *  refuses a mismatch rather than dispatching a silent no-op.
 *
 *  Gate discipline is the queue's own (prompt's): the write flag +
 *  the session allowlist, canary-checked before dispatch (the pending
 *  message must exist, under the ticketed kind), verified by reading
 *  the id back out of chat state. A host refusal settles immediately
 *  as `rejection` (the echo's rejectionReason). A verify timeout is
 *  outcome unknown — never blind-retry.
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `unqueue` domain
 *  over the canonical-JSON envelope below (host scope, session,
 *  pending id, kind) — host-bound by construction, like toggle's. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { chatReducer, sessionReducer, type ChatState, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { CanaryError, resolveChatUri, subscribeTracker, type ChannelTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";
import type { SessionTracker } from "./archive.js";

export type PendingKind = "queued" | "steering";

export interface ChatPendingMessageRemovedAction {
  type: "chat/pendingMessageRemoved";
  kind: PendingKind;
  id: string;
}

export function buildPendingMessageRemovedAction(kind: PendingKind, id: string): ChatPendingMessageRemovedAction {
  return { type: "chat/pendingMessageRemoved", kind, id };
}

export interface UnqueueTicketEnvelope {
  v: 1;
  command: "unqueue";
  hostScope: string;
  sessionUri: string;
  pendingId: string;
  kind: PendingKind;
}

export function unqueueTicketPreimage(e: UnqueueTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintUnqueueTicket(dir: string, e: UnqueueTicketEnvelope): string {
  return mintTicket(dir, "unqueue", unqueueTicketPreimage(e));
}

/** Where a pending id currently sits in chat state, if anywhere: the
 *  entry's own kind decides (a steering message also sits in
 *  queuedMessages, tagged), with the deprecated steeringMessage field
 *  as the fallback for hosts that surface only it. */
export function locatePending(state: ChatState, pendingId: string): PendingKind | undefined {
  const entry = (state.queuedMessages ?? []).find((m) => m.id === pendingId);
  if (entry) return entry.kind === "steering" ? "steering" : "queued";
  if (state.steeringMessage?.id === pendingId) return "steering";
  return undefined;
}

export interface UnqueuePlan {
  sessionUri: string;
  chatUri: string;
  pendingId: string;
  kind: PendingKind;
  action: ChatPendingMessageRemovedAction;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on missing state, an unknown pending id, or a
 *  kind mismatch (the message exists, under the other kind — the
 *  ticket must name the real one). */
export async function planUnqueue(
  client: AhpClient,
  args: { sessionUri: string; pendingId: string; kind: PendingKind },
): Promise<{ plan: UnqueuePlan; chatTracker: ChannelTracker<ChatState>; sessionTracker: SessionTracker }> {
  const sessionTracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  const chatUri = resolveChatUri(sessionTracker.state);
  if (!chatUri) { await sessionTracker.close(); throw new CanaryError(`session ${args.sessionUri} has no chat`); }
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  const actual = locatePending(chatTracker.state, args.pendingId);
  if (!actual) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`no pending message with id "${args.pendingId}" in chat ${chatUri} (nothing queued or steering — nothing to remove)`);
  }
  if (actual !== args.kind) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`pending message "${args.pendingId}" is a ${actual} message, not ${args.kind} — re-mint the ticket with --kind ${actual}`);
  }
  return {
    plan: { sessionUri: args.sessionUri, chatUri, pendingId: args.pendingId, kind: args.kind, action: buildPendingMessageRemovedAction(args.kind, args.pendingId) },
    chatTracker, sessionTracker,
  };
}

/** Dispatch the removal and verify by read-back: the id must be gone
 *  from the chat's pending entries. Caller MUST have added
 *  plan.chatUri to the transport WriteGate first. */
export async function dispatchUnqueue(
  client: AhpClient,
  planned: { plan: UnqueuePlan; chatTracker: ChannelTracker<ChatState> },
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<{ clientSeq: number; verified: boolean; rejection?: string }> {
  const { plan, chatTracker } = planned;
  const handle = client.dispatch(plan.chatUri, plan.action as never);
  const outcome = await waitForDispatch(chatTracker,
    (s) => locatePending(s, plan.pendingId) === undefined,
    { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs },
  );
  return { clientSeq: handle.clientSeq, verified: outcome.verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}) };
}
