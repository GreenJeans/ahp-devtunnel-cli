/** Run a chat's failed turn again (WRITE tier).
 *
 *  Protocol: client-dispatchable `chat/turnResume {turnId}` on the CHAT
 *  channel. The host reopens the SAME turn — its message, parts and usage
 *  intact — and asks the provider to run it again; no message is added.
 *  It is the only thing that lets go of a queue held behind a failure:
 *  while the latest turn ended in a resumable error (a provider limit,
 *  say) the host starts none of the chat's pending messages, and sending
 *  another one only makes the queue longer.
 *
 *  The host takes it only when no turn is running, the chat takes input,
 *  and the LATEST turn is in state `error` with a resumable error as its
 *  last part. The canary reads the same conditions off live state, so a
 *  run the host would refuse stops here with the ticket unspent.
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `resume` domain over
 *  the canonical-JSON envelope below (host scope, session, exact turn
 *  id). The caller never supplies the turn id: the dry-run and the live
 *  run each read it from chat state, so a live run that finds a different
 *  failed turn than the one approved does not match its ticket.
 *
 *  Verified by the host's echo of this very dispatch, not by looking for
 *  a running turn: a turn that fails again at once is running for less
 *  than one poll, and a turn another client resumed is not ours. Verified
 *  therefore means the host reopened the turn — not that it ended well.
 *  A host refusal settles immediately as `rejection`. A verify timeout is
 *  outcome unknown — never blind-retry. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { chatReducer, sessionReducer, type ActionEnvelope, type ChatState, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { decodeStatus } from "./map-session.js";
import { CanaryError, resolveChatUri, subscribeTracker, type ChannelTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";
import type { SessionTracker } from "./archive.js";

export interface ChatTurnResumeAction {
  type: "chat/turnResume";
  turnId: string;
}

export function buildTurnResumeAction(turnId: string): ChatTurnResumeAction {
  return { type: "chat/turnResume", turnId };
}

export interface ResumeTicketEnvelope {
  v: 1;
  command: "resume";
  hostScope: string;
  sessionUri: string;
  turnId: string;
}

export function resumeTicketPreimage(e: ResumeTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintResumeTicket(dir: string, e: ResumeTicketEnvelope): string {
  return mintTicket(dir, "resume", resumeTicketPreimage(e));
}

/** The turn `chat/turnResume` may name, or why there is none. Pure; the
 *  host's own conditions in the host's order. */
export function resumableTurn(state: ChatState): { turnId: string } | { refusal: string } {
  if (state.activeTurn) return { refusal: `a turn is in flight (${state.activeTurn.id}) — nothing to resume` };
  if (state.interactivity !== undefined && state.interactivity !== "full") return { refusal: `the chat takes no input (${state.interactivity})` };
  const last = (state.turns ?? []).at(-1);
  if (!last) return { refusal: "the chat has no turns" };
  if (last.state !== "error") return { refusal: `the latest turn ${last.id} did not fail (state ${last.state})` };
  const part = last.responseParts.at(-1);
  if (part?.kind !== "error" || part.resumable !== true) return { refusal: `the latest turn ${last.id} failed, but not in an error the host can resume` };
  return { turnId: last.id };
}

export interface ResumePlan {
  sessionUri: string;
  chatUri: string;
  turnId: string;
  action: ChatTurnResumeAction;
}

export interface PlannedResume {
  plan: ResumePlan;
  chatTracker: ChannelTracker<ChatState>;
  sessionTracker: SessionTracker;
  /** Every `chat/turnResume` the host applied to the planned turn while this plan was open. */
  echoes: ActionEnvelope[];
}

function assertResumable(sessionUri: string, chatUri: string, session: SessionState, chat: ChatState): string {
  if (decodeStatus(session.status as unknown as number).isArchived) throw new CanaryError(`session ${sessionUri} is archived — nothing resumed`);
  const found = resumableTurn(chat);
  if ("refusal" in found) throw new CanaryError(`no failed turn to resume on chat ${chatUri}: ${found.refusal}`);
  return found.turnId;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  The failed turn's id comes from the session's default chat. */
export async function planResume(client: AhpClient, args: { sessionUri: string }): Promise<PlannedResume> {
  const sessionTracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  const chatUri = resolveChatUri(sessionTracker.state);
  if (!chatUri) { await sessionTracker.close(); throw new CanaryError(`session ${args.sessionUri} has no chat`); }
  const echoes: ActionEnvelope[] = [];
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never), {
    onAction: (env) => { if (env.action.type === "chat/turnResume") echoes.push(env); },
  });
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  try {
    const turnId = assertResumable(args.sessionUri, chatUri, sessionTracker.state, chatTracker.state);
    return { plan: { sessionUri: args.sessionUri, chatUri, turnId, action: buildTurnResumeAction(turnId) }, chatTracker, sessionTracker, echoes };
  } catch (e) {
    await chatTracker.close(); await sessionTracker.close();
    throw e;
  }
}

/** Last look at live state before the ticket is spent: the planned turn
 *  must still be the one the host would resume. */
export function recheckResume(planned: PlannedResume): void {
  const { plan, chatTracker, sessionTracker } = planned;
  const now = assertResumable(plan.sessionUri, plan.chatUri, sessionTracker.state, chatTracker.state);
  if (now !== plan.turnId) throw new CanaryError(`the failed turn on chat ${plan.chatUri} is now ${now}, not ${plan.turnId} — nothing resumed`);
}

/** Dispatch the resume and verify it by the host's echo. Caller MUST have
 *  added plan.chatUri to the transport WriteGate first. */
export async function dispatchResume(
  client: AhpClient,
  planned: PlannedResume,
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<{ clientSeq: number; verified: boolean; rejection?: string }> {
  const { plan, chatTracker, echoes } = planned;
  const handle = client.dispatch(plan.chatUri, plan.action as never);
  const ours = (env: ActionEnvelope): boolean =>
    (env.action as unknown as ChatTurnResumeAction).turnId === plan.turnId
    && env.origin?.clientSeq === handle.clientSeq
    && (clientId === undefined || env.origin.clientId === clientId);
  const outcome = await waitForDispatch(chatTracker, () => echoes.some(ours), { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs });
  return { clientSeq: handle.clientSeq, verified: outcome.verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}) };
}
