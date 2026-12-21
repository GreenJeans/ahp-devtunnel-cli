/** Toggle one customization in one session (the one write in its
 *  round: everything else the steal round added is read-only).
 *
 *  Protocol: client-dispatchable `session/customizationToggled
 *  {id, enablement}` on the session channel. The action REPLACES the
 *  entry's whole enablement decision list, so the plan reads the
 *  current list first and computes the replacement from it
 *  (src/customizations.ts: a leading session-scoped decision; prior
 *  global/workspace decisions are preserved underneath, never silently
 *  dropped by a bare flip).
 *
 *  Same gate discipline as archive: the session URI must be in the
 *  write allowlist, one entry per call, canary-checked before dispatch
 *  (entry exists; not already in the target effective state), and
 *  verified by reading the entry's effective state back from session
 *  state. A verify timeout or a read-back mismatch is a FAILURE —
 *  outcome unknown, never blind-retry.
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `toggle` domain over
 *  the canonical-JSON envelope below. The envelope carries the host
 *  scope, so the ticket is host-bound by construction — it verifies
 *  with or without a target policy in force. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { sessionReducer, type SessionState } from "@microsoft/agent-host-protocol";
import { canonicalJson } from "./envelope.js";
import { findCustomization, flattenCustomizations, toggledEnablement, type CustRow, type EnablementDecision } from "./customizations.js";
import { CanaryError, subscribeTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";
import type { SessionTracker } from "./archive.js";

export interface SessionCustomizationToggledAction {
  type: "session/customizationToggled";
  id: string;
  enablement: EnablementDecision[];
}

export function buildToggleAction(id: string, enablement: EnablementDecision[]): SessionCustomizationToggledAction {
  return { type: "session/customizationToggled", id, enablement };
}

/** The toggle ticket envelope: everything the run will do, as one
 *  canonical-JSON payload the keyed ticket is an HMAC over (the send
 *  envelope's shape, src/envelope.ts). `enabled` is the target
 *  EFFECTIVE state the read-back must show. */
export interface ToggleTicketEnvelope {
  v: 1;
  command: "toggle";
  hostScope: string;
  sessionUri: string;
  customizationId: string;
  enabled: boolean;
}

export function toggleTicketPreimage(e: ToggleTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintToggleTicket(dir: string, e: ToggleTicketEnvelope): string {
  return mintTicket(dir, "toggle", toggleTicketPreimage(e));
}

export interface TogglePlan {
  sessionUri: string;
  customizationId: string;
  /** The entry as read at plan time (name/type for the report line). */
  entry: CustRow;
  /** Target effective state. */
  enabled: boolean;
  action: SessionCustomizationToggledAction;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on missing state, an unknown customization id,
 *  or when the entry's effective state already equals the target. */
export async function planToggle(
  client: AhpClient,
  args: { sessionUri: string; customizationId: string; enabled: boolean },
): Promise<{ plan: TogglePlan; tracker: SessionTracker }> {
  const tracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!tracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  const rows = flattenCustomizations((tracker.state as { customizations?: unknown[] }).customizations);
  const entry = findCustomization(rows, args.customizationId);
  if (!entry) {
    await tracker.close();
    throw new CanaryError(`no customization with id "${args.customizationId}" in session ${args.sessionUri} (${rows.length} entries; list via cli customizations --session)`);
  }
  if (entry.effectiveEnabled === args.enabled) {
    await tracker.close();
    throw new CanaryError(`customization ${args.customizationId} is already ${args.enabled ? "on" : "off"} (effective) in session ${args.sessionUri}`);
  }
  const action = buildToggleAction(args.customizationId, toggledEnablement(entry, args.enabled));
  return { plan: { sessionUri: args.sessionUri, customizationId: args.customizationId, entry, enabled: args.enabled, action }, tracker };
}

/** Dispatch the planned action and verify by read-back: the entry's
 *  effective state in session state must become the target. Caller MUST
 *  have added plan.sessionUri to the transport WriteGate first.
 *  A host refusal settles immediately as `rejection` (the echo's
 *  rejectionReason). Returns verified=false on timeout or mismatch
 *  (outcome unknown or not-as-approved; do not retry). */
export async function dispatchToggle(
  client: AhpClient,
  planned: { plan: TogglePlan; tracker: SessionTracker },
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<{ clientSeq: number; verified: boolean; rejection?: string; effectiveAfter: boolean | null }> {
  const handle = client.dispatch(planned.plan.sessionUri, planned.plan.action as never);
  const outcome = await waitForDispatch(planned.tracker, (s) => {
    const rows = flattenCustomizations((s as { customizations?: unknown[] }).customizations);
    const after = findCustomization(rows, planned.plan.customizationId);
    return after !== undefined && after.effectiveEnabled === planned.plan.enabled;
  }, { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs });
  const rows = flattenCustomizations((planned.tracker.state as { customizations?: unknown[] }).customizations);
  const after = findCustomization(rows, planned.plan.customizationId);
  return { clientSeq: handle.clientSeq, verified: outcome.verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}), effectiveAfter: after ? after.effectiveEnabled : null };
}
