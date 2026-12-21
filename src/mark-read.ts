/** Mark one session read (or unread) — the protocol's read-mark.
 *
 *  Protocol: client-dispatchable `session/isReadChanged {isRead}` on
 *  the session channel (ahpc's `setRead` is the whole shape). Read
 *  state is the host's shared record: a session this CLI has read in
 *  depth stays "unread" on every surface until someone marks it, so
 *  the CLI's own reads can now leave the mark behind. This verb is
 *  the explicit mark — the read verbs themselves stay READ tier and
 *  never dispatch.
 *
 *  Gate discipline is archive's (its sibling session-flag verb): the
 *  write flag + the session allowlist, canary-checked before dispatch
 *  (already in the target state refuses), verified by reading the
 *  IsRead flag back from session state. A host refusal settles
 *  immediately as `rejection` (the echo's rejectionReason). A verify
 *  timeout is outcome unknown — never blind-retry.
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `mark-read` domain
 *  over the canonical-JSON envelope below (host scope, session,
 *  target) — host-bound by construction, like toggle's. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { sessionReducer, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { decodeStatus } from "./map-session.js";
import { CanaryError, subscribeTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";
import type { SessionTracker } from "./archive.js";

export interface SessionIsReadChangedAction {
  type: "session/isReadChanged";
  isRead: boolean;
}

export function buildIsReadChangedAction(isRead: boolean): SessionIsReadChangedAction {
  return { type: "session/isReadChanged", isRead };
}

export interface MarkReadTicketEnvelope {
  v: 1;
  command: "mark-read";
  hostScope: string;
  sessionUri: string;
  isRead: boolean;
}

export function markReadTicketPreimage(e: MarkReadTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintMarkReadTicket(dir: string, e: MarkReadTicketEnvelope): string {
  return mintTicket(dir, "mark-read", markReadTicketPreimage(e));
}

export interface MarkReadPlan {
  sessionUri: string;
  title: string;
  isRead: boolean;
  action: SessionIsReadChangedAction;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on missing state or when the session is already
 *  in the requested read state. */
export async function planMarkRead(
  client: AhpClient,
  args: { sessionUri: string; isRead: boolean },
): Promise<{ plan: MarkReadPlan; tracker: SessionTracker }> {
  const tracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!tracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  const current = decodeStatus(tracker.state.status as unknown as number).isRead;
  if (current === args.isRead) {
    await tracker.close();
    throw new CanaryError(`session ${args.sessionUri} is already ${args.isRead ? "read" : "unread"}`);
  }
  return {
    plan: { sessionUri: args.sessionUri, title: tracker.state.title ?? "", isRead: args.isRead, action: buildIsReadChangedAction(args.isRead) },
    tracker,
  };
}

/** Dispatch the planned action and verify the IsRead flag flips.
 *  Caller MUST have added plan.sessionUri to the transport WriteGate
 *  first. */
export async function dispatchMarkRead(
  client: AhpClient,
  planned: { plan: MarkReadPlan; tracker: SessionTracker },
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<{ clientSeq: number; verified: boolean; rejection?: string }> {
  const handle = client.dispatch(planned.plan.sessionUri, planned.plan.action as never);
  const outcome = await waitForDispatch(planned.tracker,
    (s) => decodeStatus(s.status as unknown as number).isRead === planned.plan.isRead,
    { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs },
  );
  return { clientSeq: handle.clientSeq, verified: outcome.verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}) };
}
