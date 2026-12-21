/** Dispose (delete) one chat of a session — the chat-level
 *  counterpart to the session `dispose` verb (src/dispose.ts).
 *
 *  Protocol: `disposeChat` is a client→server REQUEST (not a
 *  dispatchable action), params just `{channel: <chat URI>}`: it
 *  removes the chat and its server-side resources. Archive has no
 *  chat-level form at all, and sessions accumulate chats (subagent,
 *  tool, side chats) that outlive their usefulness — the census has
 *  found hosts carrying thousands of archived sessions, and chat
 *  litter is the same problem one level down. Delete ≠ archive
 *  stays mechanical: archive is a state action on the session;
 *  dispose is the removal, at both levels.
 *
 *  Canary discipline is dispose's: a chat whose turn is in flight
 *  refuses unless the ticketed envelope carries force=true. Success
 *  is the read-back — the chat gone from the session's chat list —
 *  never the request's ack alone. A host refusal of the request
 *  surfaces as an RpcError and classifies as `host-refused`
 *  (src/json-output.ts).
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `dispose-chat`
 *  domain over the canonical-JSON envelope below (host scope,
 *  session, chat, force) — host-bound by construction. Gate: the
 *  `disposeChat` request method gated on the exact CHAT channel
 *  (src/capability.ts WRITE_REQUEST_METHODS). */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { chatReducer, sessionReducer, type ChatState, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { CanaryError, resolveChatUri, subscribeTracker, type ChannelTracker } from "./prompt.js";
import { chatUrisOf } from "./session-chats.js";
import { mintTicket } from "./tickets.js";
import type { SessionTracker } from "./archive.js";

export interface DisposeChatTicketEnvelope {
  v: 1;
  command: "dispose-chat";
  hostScope: string;
  sessionUri: string;
  chatUri: string;
  force: boolean;
}

export function disposeChatTicketPreimage(e: DisposeChatTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintDisposeChatTicket(dir: string, e: DisposeChatTicketEnvelope): string {
  return mintTicket(dir, "dispose-chat", disposeChatTicketPreimage(e));
}

export interface DisposeChatPlan {
  sessionUri: string;
  chatUri: string;
  /** The chat is the session's default chat (named in the report:
   *  disposing it is a bigger act than disposing a side chat). */
  isDefault: boolean;
  /** A turn is in flight on this chat — disposal needs force. */
  busy: boolean;
  force: boolean;
}

/** Resolve + canary-check the target. Reads only; sends nothing.
 *  Throws CanaryError on missing state, an unknown chat (not one of
 *  the session's chats), or a busy chat without force. A chatUri of
 *  null means "the session's default chat" (resolved here, and the
 *  resolved URI is what the caller must put in the envelope — the
 *  ticket names the exact chat). */
export async function planDisposeChat(
  client: AhpClient,
  args: { sessionUri: string; chatUri: string | null; force: boolean },
): Promise<{ plan: DisposeChatPlan; sessionTracker: SessionTracker; chatTracker: ChannelTracker<ChatState> }> {
  const sessionTracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new CanaryError(`no session state for ${args.sessionUri} (nothing to dispose)`);
  const chatUri = args.chatUri ?? resolveChatUri(sessionTracker.state);
  if (!chatUri) { await sessionTracker.close(); throw new CanaryError(`session ${args.sessionUri} has no chat to dispose`); }
  if (!chatUrisOf(sessionTracker.state).includes(chatUri)) {
    await sessionTracker.close();
    throw new CanaryError(`chat ${chatUri} is not one of session ${args.sessionUri}'s chats (nothing to dispose — an unknown chat is a read result, not a disposal)`);
  }
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  const busy = chatTracker.state.activeTurn != null;
  if (busy && !args.force) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`chat ${chatUri} has a turn in flight — refusing to dispose it; re-mint the ticket with --force if the disposal is deliberate`);
  }
  const isDefault = (sessionTracker.state.defaultChat as string | undefined) === chatUri;
  return { plan: { sessionUri: args.sessionUri, chatUri, isDefault, busy, force: args.force }, sessionTracker, chatTracker };
}

/** Send the dispose request and verify by read-back: the chat must
 *  leave the session's chat list within verifyTimeoutMs (the session
 *  tracker pumps the session channel, where the removal lands). The
 *  request's own resolution is NOT the success. A host refusal
 *  (RpcError) propagates. Caller MUST have added plan.chatUri to the
 *  transport WriteGate first. */
export async function dispatchDisposeChat(
  client: AhpClient,
  planned: { plan: DisposeChatPlan; sessionTracker: SessionTracker },
  verifyTimeoutMs = 15000,
): Promise<{ verified: boolean }> {
  const { plan, sessionTracker } = planned;
  await client.request("disposeChat", { channel: plan.chatUri } as never);
  const gone = await sessionTracker.waitFor((s) => !chatUrisOf(s).includes(plan.chatUri), verifyTimeoutMs);
  return { verified: gone };
}
