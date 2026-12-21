/** Archive/unarchive one existing session.
 *
 *  Protocol: client-dispatchable `session/isArchivedChanged {isArchived}`
 *  on the session channel. Same gate discipline as prompt: the session URI
 *  must be in the write allowlist, one session per call, canary-checked
 *  before dispatch, and verified by reading the IsArchived status flag back
 *  from session state. A verify timeout means outcome unknown — never
 *  blind-retry. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { sessionReducer, type SessionState } from "@microsoft/agent-host-protocol";
import { decodeStatus } from "./map-session.js";
import { CanaryError, TitleMismatchError, subscribeTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";

export type SessionTracker = NonNullable<Awaited<ReturnType<typeof subscribeTracker<SessionState>>>>;

export interface SessionIsArchivedChangedAction {
  type: "session/isArchivedChanged";
  isArchived: boolean;
}

export function buildArchiveAction(isArchived: boolean): SessionIsArchivedChangedAction {
  return { type: "session/isArchivedChanged", isArchived };
}

/** Ticket preimage for an archive call: "<archive|unarchive>\n<sessionUri>".
 *  The ticket itself is a keyed ticket (src/tickets.ts) over this
 *  preimage in the "archive" domain (or, under a target policy, the
 *  host-bound preimage in envelope.ts). */
export function archiveTicketPreimage(sessionUri: string, isArchived: boolean): string {
  return `${isArchived ? "archive" : "unarchive"}\n${sessionUri}`;
}
export function mintArchiveTicket(dir: string, sessionUri: string, isArchived: boolean): string {
  return mintTicket(dir, "archive", archiveTicketPreimage(sessionUri, isArchived));
}

export interface ArchivePlan {
  sessionUri: string;
  title: string;
  isArchived: boolean;
  action: SessionIsArchivedChangedAction;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on missing state, title mismatch, or when the session
 *  is already in the requested state. */
export async function planArchive(
  client: AhpClient,
  args: { sessionUri: string; isArchived: boolean; expectTitle?: string },
): Promise<{ plan: ArchivePlan; tracker: SessionTracker }> {
  const tracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!tracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  const state = tracker.state;
  const title = state.title ?? "";
  if (args.expectTitle !== undefined && title !== args.expectTitle) {
    await tracker.close();
    throw new TitleMismatchError(`session title mismatch: expected "${args.expectTitle}", got "${title}"`);
  }
  const current = decodeStatus(state.status as unknown as number).isArchived;
  if (current === args.isArchived) {
    await tracker.close();
    throw new CanaryError(`session ${args.sessionUri} is already ${args.isArchived ? "archived" : "unarchived"}`);
  }
  return { plan: { sessionUri: args.sessionUri, title, isArchived: args.isArchived, action: buildArchiveAction(args.isArchived) }, tracker };
}

/** Dispatch the planned action and verify the IsArchived flag flips.
 *  Caller MUST have added plan.sessionUri to the transport WriteGate first.
 *  A host refusal settles immediately as `rejection` (the echo's
 *  rejectionReason). Returns verified=false on timeout (outcome
 *  unknown; do not retry). */
export async function dispatchArchive(
  client: AhpClient,
  planned: { plan: ArchivePlan; tracker: SessionTracker },
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<{ clientSeq: number; verified: boolean; rejection?: string }> {
  const handle = client.dispatch(planned.plan.sessionUri, planned.plan.action as never);
  const outcome = await waitForDispatch(planned.tracker,
    (s) => decodeStatus(s.status as unknown as number).isArchived === planned.plan.isArchived,
    { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs },
  );
  return { clientSeq: handle.clientSeq, verified: outcome.verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}) };
}
