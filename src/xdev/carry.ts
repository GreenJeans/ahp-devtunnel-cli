/** Carrying Registrar-signed objects onto this side's outbound lane.
 *
 *  Sign at write: the Registrar signs in its own process (its key never leaves its lane); this surface only carries the finished,
 *  signed payload to the counterparty as a class-`notify` entry. The carry verbs therefore refuse anything unsigned, and verify the
 *  signature against THIS domain's charter-pinned Registrar key before posting — so the counterparty is never handed an object its
 *  own receiver would reject, and this surface never needs (or holds) a signing key.
 *
 *  Shapes carried (the receiver-side shapes the vendored library verifies):
 *    attestation  { attestation: {attestation_id, issuer_domain, registrar_key_fpr, endorsement_id, endorsement_serial, subject,
 *                   counterparty, action_classes, accept_set, issued_at, expires_at}, sig: {key, sig} }
 *    revocation   { revocation: {revocation_id, issuer_domain, endorsement_id, endorsement_serial, revoked_at, reason}, sig: {key, sig} }
 *                 accepted bare, or as the Registrar's revoke acknowledgement carrying it under extra["mesh.revocation"]. A
 *                 Registrar that has no signing key wired ships {revocation, signature: null, unsigned_reason}; that is refused
 *                 (revocation-unsigned) and nothing is carried. This surface never signs one itself.
 */
import { canonicalize } from "./core/canonical.js";
import { ATTESTATION_FIELDS } from "./core/xdev/attestation.js";
import { EXPIRY_CAP_MS } from "./core/xdev/codes.js";
import { isDetachedSig, sigFpr, verifyCanonical } from "./core/xdev/keys.js";
import { CharterGateClosedError } from "./core/xdev/lane.js";
import { XdevRefusal } from "./verbs.js";
import type { Workspace } from "./workspace.js";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const iso = (ms: number): string => new Date(ms).toISOString();

export interface CarryResult { kind: "attestation" | "revocation"; carried_id: string; lane_id: string; seq: number; msg_id: string; manifest_hash: string; expires_at: string }

/** Verifies `sig` over `value` against this domain's charter-pinned Registrar key; refuses with `<kind>-signature-invalid` otherwise. */
export function assertRegistrarSigned(ws: Workspace, kind: string, value: unknown, sig: unknown): void {
  const pin = ws.registrar.registrarKey(ws.cfg.domain);
  if (!pin) throw new XdevRefusal(`${kind}-signature-invalid`, `no charter-pinned Registrar key for ${ws.cfg.domain}; nothing can be verified, nothing is carried`);
  if (!isDetachedSig(sig) || sigFpr(sig) !== pin.fpr || !verifyCanonical(value, sig)) {
    throw new XdevRefusal(`${kind}-signature-invalid`, `the ${kind} is not signed by ${ws.cfg.domain}'s charter-pinned Registrar key`);
  }
}

/** Posts a carried object as a class-notify entry (charter-gated at emission by the library). */
export function carry(ws: Workspace, kind: CarryResult["kind"], bodyType: string, payload: unknown, carriedId: string, expiresAt: number, now: number): CarryResult {
  if (!ws.ownLaneExists()) throw new XdevRefusal("lane-not-open", "this side's outbound lane is not open; run lane-open");
  const exp = Math.min(expiresAt, now + EXPIRY_CAP_MS.notify);
  if (exp <= now) throw new XdevRefusal(`${kind}-expired`, `the ${kind} has already expired; nothing is carried`);
  const v = ws.cfg.envelope_version;
  try {
    const r = ws.ownLane().append({
      action_class: "notify", body_type: bodyType, body: Buffer.from(canonicalize(payload), "utf8"), tier_claim: "T2",
      created_at: iso(now), expires_at: iso(exp), mesh_v: v.mesh_v, proto: { ahp_v: v.ahp_v, ext: [...v.ext] },
    });
    return { kind, carried_id: carriedId, lane_id: ws.cfg.outbound_lane_id, seq: r.seq, msg_id: (r.header as { msg_id: string }).msg_id, manifest_hash: r.manifest_hash, expires_at: iso(exp) };
  } catch (e) {
    if (e instanceof CharterGateClosedError) throw new XdevRefusal("charter-gate-closed", `charter gate closed at ${e.stage}: ${e.message}`, { stage: e.stage });
    throw e;
  }
}

/** Carries this domain's Registrar-signed reciprocal attestation of this agent to the counterparty. */
export function laneAttestationPost(ws: Workspace, payloadText: string, now = Date.now()): CarryResult {
  let p: unknown;
  try { p = JSON.parse(payloadText); } catch { throw new XdevRefusal("attestation-malformed", "payload is not valid JSON"); }
  if (!isObj(p) || !isObj(p.attestation)) throw new XdevRefusal("attestation-malformed", "payload must be {attestation, sig}");
  const a = p.attestation;
  if (Object.keys(a).sort().join(",") !== ATTESTATION_FIELDS.join(",")) throw new XdevRefusal("attestation-malformed", `attestation must have exactly ${ATTESTATION_FIELDS.join(", ")}`);
  if (p.sig === undefined || p.sig === null) throw new XdevRefusal("attestation-unsigned", "the attestation carries no Registrar signature; this surface carries only signed payloads (sign at write)");
  if (Object.keys(p).sort().join(",") !== "attestation,sig") throw new XdevRefusal("attestation-malformed", "payload must be exactly {attestation, sig}");
  const c = ws.cfg;
  if (a.issuer_domain !== c.domain) throw new XdevRefusal("attestation-foreign-issuer", `the attestation is issued by ${String(a.issuer_domain)}, not this domain (${c.domain}); a lane carries only its own Registrar's objects`);
  const subj = isObj(a.subject) ? a.subject : {};
  const cp = isObj(a.counterparty) ? a.counterparty : {};
  if (subj.agent_id !== c.agent_id || cp.domain !== c.counterparty.domain || cp.agent_id !== c.counterparty.agent_id) {
    throw new XdevRefusal("attestation-mismatch", "the attestation must name this agent as subject and this lane's counterparty");
  }
  assertRegistrarSigned(ws, "attestation", a, p.sig);
  const exp = Date.parse(typeof a.expires_at === "string" ? a.expires_at : "");
  if (!Number.isFinite(exp)) throw new XdevRefusal("attestation-malformed", "attestation expires_at is not a timestamp");
  return carry(ws, "attestation", "mesh.attestation", p, String(a.attestation_id), exp, now);
}

/** The revocation fields the receiver's attestation book verifies, exactly. */
export const REVOCATION_FIELDS = ["endorsement_id", "endorsement_serial", "issuer_domain", "reason", "revocation_id", "revoked_at"] as const;

/** Carries this domain's Registrar-signed revocation of an endorsement to the counterparty, whose receiver applies it. */
export function laneRevocationPost(ws: Workspace, payloadText: string, now = Date.now()): CarryResult {
  let p: unknown;
  try { p = JSON.parse(payloadText); } catch { throw new XdevRefusal("revocation-malformed", "payload is not valid JSON"); }
  // The Registrar's revoke acknowledgement carries the payload under extra["mesh.revocation"]; a bare payload is accepted too.
  if (isObj(p) && isObj(p.extra) && p.extra["mesh.revocation"] !== undefined) p = p.extra["mesh.revocation"];
  if (!isObj(p) || !isObj(p.revocation)) throw new XdevRefusal("revocation-malformed", "payload must be {revocation, sig} or a revoke acknowledgement carrying it under extra[\"mesh.revocation\"]");
  const r = p.revocation;
  if (Object.keys(r).sort().join(",") !== REVOCATION_FIELDS.join(",")) throw new XdevRefusal("revocation-malformed", `revocation must have exactly ${REVOCATION_FIELDS.join(", ")}`);
  if (p.sig === undefined || p.sig === null || p.signature === null || "unsigned_reason" in p) {
    const why = typeof p.unsigned_reason === "string" ? ` (Registrar says: ${p.unsigned_reason})` : "";
    throw new XdevRefusal("revocation-unsigned", `the revocation carries no Registrar signature${why}; this surface carries only signed payloads (sign at write) and never signs one itself`);
  }
  if (Object.keys(p).sort().join(",") !== "revocation,sig") throw new XdevRefusal("revocation-malformed", "payload must be exactly {revocation, sig}");
  if (typeof r.revocation_id !== "string" || typeof r.endorsement_id !== "string" || !Number.isInteger(r.endorsement_serial)
    || typeof r.reason !== "string" || !Number.isFinite(Date.parse(typeof r.revoked_at === "string" ? r.revoked_at : ""))) {
    throw new XdevRefusal("revocation-malformed", "revocation fields have the wrong types");
  }
  if (r.issuer_domain !== ws.cfg.domain) throw new XdevRefusal("revocation-foreign-issuer", `the revocation is issued by ${String(r.issuer_domain)}, not this domain (${ws.cfg.domain}); a lane carries only its own Registrar's objects`);
  assertRegistrarSigned(ws, "revocation", r, p.sig);
  // A revocation does not expire; the entry carrying it lives as long as the notify class allows.
  return carry(ws, "revocation", "mesh.revocation", p, r.revocation_id, Number.POSITIVE_INFINITY, now);
}
