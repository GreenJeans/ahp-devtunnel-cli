/** Reorder one chat's pending-message queue — the third leg of the
 *  queue surgery: set (`chat/pendingMessageSet`, the
 *  prompt/send queue modes), remove (`chat/pendingMessageRemoved`,
 *  unqueue), and now reorder (`chat/queuedMessagesReordered`).
 *
 *  Protocol: the action carries the ENTIRE desired raw order of the
 *  chat's queuedMessages id list. Host semantics (the action's own
 *  doc): unknown or duplicate ids in `order` are ignored; ids absent
 *  from `order` are appended at the end in their original relative
 *  order. Those semantics make a partial or stale order a silent
 *  no-op factory, so the canary is strict: the ticketed order must
 *  name EXACTLY the chat's current pending ids (queued and steering
 *  entries both live in queuedMessages) — a permutation, nothing
 *  added, nothing missing — and must differ from the current order
 *  (reordering to the order already in force is nothing to do).
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `reorder` domain
 *  over the canonical-JSON envelope below (host scope, session, the
 *  full id order) — host-bound by construction, and the order itself
 *  is inside the ticket: what was approved is the exact permutation
 *  dispatched. Gate discipline is the queue's own (unqueue's): write
 *  flag + session allowlist, dispatch on the chat channel, a host
 *  refusal settles immediately as `rejection`, verified by reading
 *  the queue order back. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { chatReducer, sessionReducer, type ChatState, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { CanaryError, resolveChatUri, subscribeTracker, type ChannelTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";
import type { SessionTracker } from "./archive.js";

export interface ChatQueuedMessagesReorderedAction {
  type: "chat/queuedMessagesReordered";
  order: string[];
}

export function buildQueuedMessagesReorderedAction(order: string[]): ChatQueuedMessagesReorderedAction {
  return { type: "chat/queuedMessagesReordered", order: [...order] };
}

export interface ReorderTicketEnvelope {
  v: 1;
  command: "reorder";
  hostScope: string;
  sessionUri: string;
  order: string[];
}

export function reorderTicketPreimage(e: ReorderTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintReorderTicket(dir: string, e: ReorderTicketEnvelope): string {
  return mintTicket(dir, "reorder", reorderTicketPreimage(e));
}

/** The chat's current pending order: queuedMessages ids in list
 *  order (steering entries included — they share the list). */
export function pendingOrder(state: ChatState): string[] {
  return (state.queuedMessages ?? []).map((m) => m.id);
}

export interface ReorderPlan {
  sessionUri: string;
  chatUri: string;
  /** The queue's order at plan time (the report line). */
  current: string[];
  order: string[];
  action: ChatQueuedMessagesReorderedAction;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on missing state, an empty queue, a ticketed
 *  order that is not an exact permutation of the current ids (the
 *  message names what is unknown and what is missing), or an order
 *  identical to the current one. */
export async function planReorder(
  client: AhpClient,
  args: { sessionUri: string; order: string[] },
): Promise<{ plan: ReorderPlan; chatTracker: ChannelTracker<ChatState>; sessionTracker: SessionTracker }> {
  const sessionTracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  const chatUri = resolveChatUri(sessionTracker.state);
  if (!chatUri) { await sessionTracker.close(); throw new CanaryError(`session ${args.sessionUri} has no chat`); }
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  const fail = async (msg: string): Promise<never> => { await chatTracker.close(); await sessionTracker.close(); throw new CanaryError(msg); };
  const current = pendingOrder(chatTracker.state);
  if (current.length === 0) return fail(`chat ${chatUri} has no pending messages — nothing to reorder`);
  if (new Set(args.order).size !== args.order.length) return fail(`the ticketed order names an id more than once: ${args.order.join(", ")}`);
  const currentSet = new Set(current);
  const unknown = args.order.filter((id) => !currentSet.has(id));
  if (unknown.length) return fail(`the ticketed order names pending ids not in the queue: ${unknown.join(", ")} (current queue: ${current.join(", ")})`);
  const orderSet = new Set(args.order);
  const missing = current.filter((id) => !orderSet.has(id));
  if (missing.length) return fail(`the ticketed order omits pending ids: ${missing.join(", ")} — the reorder names the whole queue or it names nothing (host semantics append the omitted at the end, which is a different order than the one ticketed)`);
  if (args.order.every((id, i) => id === current[i])) return fail(`the queue is already in the ticketed order (${current.join(", ")}) — nothing to do`);
  return {
    plan: { sessionUri: args.sessionUri, chatUri, current, order: [...args.order], action: buildQueuedMessagesReorderedAction(args.order) },
    chatTracker, sessionTracker,
  };
}

/** Dispatch the reorder and verify by read-back: the chat's pending
 *  order must equal the ticketed order exactly (the canary made the
 *  ticket a full permutation, so the host's append-the-omitted rule
 *  never engages). Caller MUST have added plan.chatUri to the
 *  transport WriteGate first. */
export async function dispatchReorder(
  client: AhpClient,
  planned: { plan: ReorderPlan; chatTracker: ChannelTracker<ChatState> },
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<{ clientSeq: number; verified: boolean; rejection?: string }> {
  const { plan, chatTracker } = planned;
  const handle = client.dispatch(plan.chatUri, plan.action as never);
  const outcome = await waitForDispatch(chatTracker,
    (s) => {
      const now = pendingOrder(s);
      return now.length === plan.order.length && now.every((id, i) => id === plan.order[i]);
    },
    { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs },
  );
  return { clientSeq: handle.clientSeq, verified: outcome.verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}) };
}
