/** Set or clear one chat's host-held draft — the CLI half of the
 *  host-held-drafts surface (a mobile composer's the other half).
 *
 *  Protocol: client-dispatchable `chat/draftChanged` on the CHAT
 *  channel. The draft is `ChatState.draft`: the message a user is
 *  composing, held by the host so it survives reloads and is visible
 *  to other clients of the same chat. Setting carries
 *  `draft: {text, origin: {kind: "user"}}` (a client may only draft
 *  user messages); clearing omits the `draft` field entirely — an
 *  empty-text draft is NOT the clear (ahpc's setDraft makes the same
 *  distinction). Nothing here sends the draft: it is composed state,
 *  not a turn.
 *
 *  Gate discipline is prompt's (its sibling chat write): the write
 *  flag + the session allowlist, canary-checked before dispatch
 *  (setting the text the draft already holds, or clearing an absent
 *  draft, refuses), verified by reading the draft back from chat
 *  state. A host refusal settles immediately as `rejection` (the
 *  echo's rejectionReason). A verify timeout is outcome unknown —
 *  never blind-retry. The draft text is never printed; the run
 *  reports its length and sha256 only.
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `draft` domain over
 *  the canonical-JSON envelope below (host scope, session, the
 *  text's sha256 — or null for a clear) — host-bound by construction,
 *  and the text itself bound by its hash, like send's. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { chatReducer, sessionReducer, type ChatState, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { CanaryError, resolveChatUri, sha256Hex, subscribeTracker, type ChannelTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";
import type { SessionTracker } from "./archive.js";

export interface ChatDraftChangedAction {
  type: "chat/draftChanged";
  draft?: { text: string; origin: { kind: "user" } };
}

/** Build the action: a text sets the draft; undefined clears it (the
 *  field is omitted, per the protocol's clear semantics). */
export function buildDraftChangedAction(text?: string): ChatDraftChangedAction {
  return text === undefined
    ? { type: "chat/draftChanged" }
    : { type: "chat/draftChanged", draft: { text, origin: { kind: "user" } } };
}

export interface DraftTicketEnvelope {
  v: 1;
  command: "draft";
  hostScope: string;
  sessionUri: string;
  /** sha256 of the draft text; null for a clear. */
  textSha256: string | null;
  clear: boolean;
}

export function draftTicketPreimage(e: DraftTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintDraftTicket(dir: string, e: DraftTicketEnvelope): string {
  return mintTicket(dir, "draft", draftTicketPreimage(e));
}

export interface DraftPlan {
  sessionUri: string;
  chatUri: string;
  /** The text to set; undefined = clear. */
  text?: string;
  action: ChatDraftChangedAction;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on missing state, on setting the exact text the
 *  draft already holds, or on clearing when no draft is held. */
export async function planDraft(
  client: AhpClient,
  args: { sessionUri: string; text?: string },
): Promise<{ plan: DraftPlan; chatTracker: ChannelTracker<ChatState>; sessionTracker: SessionTracker }> {
  const sessionTracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  const chatUri = resolveChatUri(sessionTracker.state);
  if (!chatUri) { await sessionTracker.close(); throw new CanaryError(`session ${args.sessionUri} has no chat`); }
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  const current = chatTracker.state.draft?.text;
  if (args.text === undefined && current === undefined) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`chat ${chatUri} holds no draft — nothing to clear`);
  }
  if (args.text !== undefined && current === args.text) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`chat ${chatUri} already holds this exact draft (sha256 ${sha256Hex(args.text)}) — nothing to do`);
  }
  return {
    plan: { sessionUri: args.sessionUri, chatUri, ...(args.text !== undefined ? { text: args.text } : {}), action: buildDraftChangedAction(args.text) },
    chatTracker, sessionTracker,
  };
}

/** Dispatch the draft change and verify by read-back: the chat's
 *  held draft must become the text (set) or absent (clear). Caller
 *  MUST have added plan.chatUri to the transport WriteGate first. */
export async function dispatchDraft(
  client: AhpClient,
  planned: { plan: DraftPlan; chatTracker: ChannelTracker<ChatState> },
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<{ clientSeq: number; verified: boolean; rejection?: string }> {
  const { plan, chatTracker } = planned;
  const handle = client.dispatch(plan.chatUri, plan.action as never);
  const outcome = await waitForDispatch(chatTracker,
    (s) => (plan.text === undefined ? s.draft === undefined : s.draft?.text === plan.text),
    { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs },
  );
  return { clientSeq: handle.clientSeq, verified: outcome.verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}) };
}
