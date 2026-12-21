/** Dispose (delete) one session — the protocol's session removal,
 *  distinct from archive.
 *
 *  Protocol: `disposeSession` is a client→server REQUEST (not a
 *  dispatchable action): archive is the state action
 *  (`session/isArchivedChanged`, reversible); dispose removes the
 *  session and its server-side resources, and the host broadcasts
 *  `root/sessionRemoved`. Upstream's ordering (the host's removeSession) is:
 *  ownership refusal first with nothing touched, removal from the
 *  catalogue BEFORE the broadcast so a racing list cannot resurrect
 *  the row. The client-side mirror of that discipline: never report
 *  success off the request's ack alone — success is the read-back
 *  showing the session gone from the catalogue.
 *
 *  A host refusal of the request (not the owner, session already gone
 *  server-side, …) surfaces as an RpcError and classifies as
 *  `host-refused` (src/json-output.ts) — its own class, not a
 *  transport failure and not a silent absence.
 *
 *  Canary: a session with a turn in flight (status in_progress or
 *  input_needed) refuses unless the ticketed envelope carries
 *  force=true — disposing mid-turn is a deliberate act, never a
 *  default. The force flag is IN the envelope, so the ticket covers it.
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `dispose` domain
 *  over the canonical-JSON envelope below (host scope, session, force)
 *  — host-bound by construction, like toggle's. Gate discipline is
 *  the same: write flag + session allowlist before any I/O, the
 *  `disposeSession` method gated on the exact session channel
 *  (src/capability.ts WRITE_REQUEST_METHODS). */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { sessionReducer, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { decodeStatus } from "./map-session.js";
import { CanaryError, subscribeTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import type { SessionTracker } from "./archive.js";

export interface DisposeTicketEnvelope {
  v: 1;
  command: "dispose";
  hostScope: string;
  sessionUri: string;
  force: boolean;
}

export function disposeTicketPreimage(e: DisposeTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintDisposeTicket(dir: string, e: DisposeTicketEnvelope): string {
  return mintTicket(dir, "dispose", disposeTicketPreimage(e));
}

export interface DisposePlan {
  sessionUri: string;
  title: string;
  /** Decoded session status at plan time (the report line). */
  status: string;
  /** A turn is in flight or parked on input — disposal needs force. */
  busy: boolean;
  force: boolean;
}

/** Resolve + canary-check the target. Reads only; sends nothing.
 *  Throws CanaryError on missing session state, or on a busy session
 *  without force. */
export async function planDispose(
  client: AhpClient,
  args: { sessionUri: string; force: boolean },
): Promise<{ plan: DisposePlan; tracker: SessionTracker }> {
  const tracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!tracker) throw new CanaryError(`no session state for ${args.sessionUri} (nothing to dispose — an absent session is a read result, not a disposal)`);
  const decoded = decodeStatus(tracker.state.status as unknown as number);
  const busy = decoded.ahpStatus === "in_progress" || decoded.ahpStatus === "input_needed";
  if (busy && !args.force) {
    await tracker.close();
    throw new CanaryError(`session ${args.sessionUri} has a turn in flight (status=${decoded.ahpStatus}) — refusing to dispose it; re-mint the ticket with --force if the disposal is deliberate`);
  }
  return {
    plan: { sessionUri: args.sessionUri, title: tracker.state.title ?? "", status: decoded.ahpStatus, busy, force: args.force },
    tracker,
  };
}

/** Is the session still in the host's catalogue? Pages listSessions
 *  to exhaustion; a host error propagates (an RpcError classifies as
 *  host-refused — the catalogue read failing is not "gone"). */
export async function sessionListed(client: AhpClient, sessionUri: string): Promise<boolean> {
  let cursor: string | undefined;
  do {
    const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100, ...(cursor ? { cursor } : {}) } as never) as { items: Array<{ resource?: string }>; nextCursor?: string };
    if ((page.items ?? []).some((s) => s.resource === sessionUri)) return true;
    cursor = page.nextCursor;
  } while (cursor);
  return false;
}

/** Send the dispose request and verify by read-back: the session must
 *  leave the catalogue within verifyTimeoutMs. The request's own
 *  resolution is NOT the success — the catalogue is. A host refusal
 *  (RpcError) propagates to the caller. Caller MUST have added
 *  plan.sessionUri to the transport WriteGate first. Returns
 *  verified=false when the session is still listed at the deadline
 *  (outcome unknown — do not retry blindly). */
export async function dispatchDispose(
  client: AhpClient,
  planned: { plan: DisposePlan; tracker: SessionTracker },
  verifyTimeoutMs = 15000,
): Promise<{ verified: boolean }> {
  await client.request("disposeSession", { channel: planned.plan.sessionUri } as never);
  const deadline = Date.now() + verifyTimeoutMs;
  for (;;) {
    if (!(await sessionListed(client, planned.plan.sessionUri))) return { verified: true };
    if (Date.now() >= deadline) return { verified: false };
    await new Promise((r) => setTimeout(r, 250));
  }
}
