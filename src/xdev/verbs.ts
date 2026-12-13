/** The lane verbs: the operator surface over the vendored lane library. Each verb returns a plain result object; cli.ts renders it.
 *
 *  The library does the protocol work (lanes, manifests, the receiver's gate pipeline, receipts, audit, attestation validation); the
 *  Registrar does the authority work (register, gate records, pins, the rule-of-two book and every Registrar signature). These verbs
 *  compose inputs, call the two, and print outcomes. Nothing here decides an admission.
 *
 *  External form (the refusal-oracle rule): a sync prints each processed entry as exactly `admitted | refused` + its opaque corr_id.
 *  The detailed private audit code is printed only with the explicit local audit flag, read back from the private audit store by
 *  corr_id. */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "./core/canonical.js";
import type { AuditRecord } from "./core/xdev/audit.js";
import { gateRecordMatches, type EndorsementRecord, type GateQuery } from "./core/xdev/authority.js";
import { ACTION_CLASSES, EXPIRY_CAP_MS, type ActionClass } from "./core/xdev/codes.js";
import { sha256Hex, signCanonical } from "./core/xdev/keys.js";
import { CharterGateClosedError, listEntrySeqs, readRawEntry, type AppendResult } from "./core/xdev/lane.js";
import type { Admitted, LaneState, PollResult } from "./core/xdev/receiver.js";
import { isReceipt, type Receipt } from "./core/xdev/receipt.js";
import { proposalHash, type Leg, type SignedLeg } from "./core/xdev/rule-of-two.js";
import { ulid } from "./core/xdev/ulid.js";
import { createKeys, KeyExistsError, loadPublicKeys, loadSenderKeys, type PublicKeys } from "./mesh-keys.js";
import { ringDoorbell, type DoorbellLine } from "./doorbell.js";
import { screenEntry, type Rendering } from "./screen.js";
import type { ProposalView } from "./registrar.js";
import { ensurePrivate, parseConfig, pathsOf, writeConfig, Workspace, CONFIG_FILE, type XdevConfig } from "./workspace.js";

/** A refusal by the lane surface itself, with a named reason (rendered as error `xdev-refused` + `reason`). */
export class XdevRefusal extends Error {
  constructor(readonly reason: string, message: string, readonly extra: Record<string, unknown> = {}) { super(message); this.name = "XdevRefusal"; }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const iso = (ms: number): string => new Date(ms).toISOString();

function gateClosed(e: unknown): never {
  if (e instanceof CharterGateClosedError) throw new XdevRefusal("charter-gate-closed", `charter gate closed at ${e.stage}: ${e.message}`, { stage: e.stage });
  throw e;
}

/** Body types that have their own verb (or are the receiver's alone) and so are refused by the generic post. */
const DEDICATED_BODY_TYPES: Readonly<Record<string, string>> = {
  "mesh.proposal": "lane-propose",
  "mesh.leg": "lane-leg",
  "mesh.receipt": "the receiver (receipts are written by lane-sync only)",
  "mesh.revocation": "lane-revocation-post",
  "mesh.attestation": "lane-attestation-post",
  "mesh.checkpoint": "a Registrar-countersigned checkpoint (not a lane verb at this stage)",
};

// ---------------------------------------------------------------- lane-init

export interface InitResult { root: string; config: string; keys: PublicKeys; keys_created: boolean }

/** Validates the config, lays out the workspace, and creates the agent's mesh keys (kept if they already exist). Never overwrites a
 *  workspace config. */
export function laneInit(root: string, configText: string): InitResult {
  let raw: unknown;
  try { raw = JSON.parse(configText); } catch { throw new XdevRefusal("config-invalid", "config file is not valid JSON"); }
  let cfg: XdevConfig;
  try { cfg = parseConfig(raw); } catch (e) { throw new XdevRefusal("config-invalid", (e as Error).message); }
  const p = pathsOf(root, cfg.outbound_lane_id);
  if (existsSync(p.config)) throw new XdevRefusal("workspace-exists", `${p.config} already exists; a workspace is never re-initialised in place`);
  mkdirSync(p.root, { recursive: true });
  ensurePrivate(p);
  writeConfig(p.root, cfg);
  let keys: PublicKeys;
  let created = true;
  try {
    keys = createKeys(cfg.domain, cfg.agent_id, cfg.github_login);
  } catch (e) {
    if (!(e instanceof KeyExistsError)) throw e;
    created = false;
    keys = loadPublicKeys(cfg.domain, cfg.agent_id) as PublicKeys;
    if (keys.github.login !== cfg.github_login) throw new XdevRefusal("keys-mismatch", `existing keys for ${cfg.domain}/${cfg.agent_id} are bound to login ${keys.github.login}, not ${cfg.github_login}`);
  }
  return { root: p.root, config: join(p.root, CONFIG_FILE), keys, keys_created: created };
}

// ---------------------------------------------------------------- lane-open

export interface OpenResult { lane_id: string; lane_dir: string; created: boolean; classes: string[] }

export function laneOpen(ws: Workspace): OpenResult {
  if (ws.ownLaneExists()) return { lane_id: ws.cfg.outbound_lane_id, lane_dir: ws.paths.ownLane, created: false, classes: ws.cfg.classes };
  try { ws.createOwnLane(); } catch (e) { gateClosed(e); }
  return { lane_id: ws.cfg.outbound_lane_id, lane_dir: ws.paths.ownLane, created: true, classes: ws.cfg.classes };
}

// ---------------------------------------------------------------- lane-status

export interface GateView { action_class: string; outbound: boolean; inbound: boolean }
export interface StatusResult {
  domain: string; agent_id: string; counterparty: { domain: string; agent_id: string };
  keys: { mesh_fpr: string; github_login: string; github_fpr: string } | null;
  charter: { exited: boolean; gates: GateView[] };
  register_epoch: number;
  outbound: { lane_id: string; exists: boolean; tip_seq: number; manifest_hash: string | null };
  inbound: { lane: string; lane_id: string | null; status: string; hwm: number; held: number; admitted: number };
  proposals: ProposalView[];
  registrar_faults: { verb: string; reason: string }[];
}

export function laneStatus(ws: Workspace): StatusResult {
  const c = ws.cfg;
  const pk = loadPublicKeys(c.domain, c.agent_id);
  const gates: GateView[] = ACTION_CLASSES.map((action_class) => {
    const out: GateQuery = { from_domain: c.domain, from_agent: c.agent_id, to_domain: c.counterparty.domain, to_agent: c.counterparty.agent_id, action_class };
    const inb: GateQuery = { from_domain: c.counterparty.domain, from_agent: c.counterparty.agent_id, to_domain: c.domain, to_agent: c.agent_id, action_class };
    return { action_class, outbound: gateRecordMatches(ws.registrar.recordFor(out), out), inbound: gateRecordMatches(ws.registrar.recordFor(inb), inb) };
  });
  const tip = ws.ownLaneExists() ? ws.ownLane().tip() : { seq: 0, manifest_hash: null };
  const meta = inboundLaneId(ws);
  const st = meta ? ws.receiver().loadState(meta) : undefined;
  return {
    domain: c.domain, agent_id: c.agent_id, counterparty: c.counterparty,
    keys: pk ? { mesh_fpr: pk.mesh.fpr, github_login: pk.github.login, github_fpr: pk.github.fpr } : null,
    charter: { exited: ws.registrar.exited(), gates },
    register_epoch: ws.registrar.epoch(),
    outbound: { lane_id: c.outbound_lane_id, exists: ws.ownLaneExists(), tip_seq: tip.seq, manifest_hash: tip.manifest_hash },
    inbound: { lane: c.inbound_lane, lane_id: meta ?? null, status: st?.status ?? "not-polled", hwm: st?.hwm ?? 0, held: st ? Object.keys(st.held).length : 0, admitted: st?.admitted.length ?? 0 },
    proposals: ws.ownLaneExists() ? ws.book().list(Date.now()) : [],
    registrar_faults: ws.registrar.faults,
  };
}

function inboundLaneId(ws: Workspace): string | undefined {
  try {
    const m: unknown = JSON.parse(readFileSync(join(ws.cfg.inbound_lane, "lane.json"), "utf8"));
    return isObj(m) && typeof m.lane_id === "string" ? m.lane_id : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- lane-post (presence / notify / AHP-shaped bodies)

export interface PostInput { action_class: string; body_type: string; body: Buffer; expires_in_s?: number; tier_claim?: string }
export interface PostResult { lane_id: string; seq: number; msg_id: string; manifest_hash: string; action_class: string; body_type: string; expires_at: string; body_sha256: string }

function expiry(action_class: string, expiresInS: number | undefined, now: number): string {
  const cap = (EXPIRY_CAP_MS as Record<string, number>)[action_class];
  if (cap === undefined) throw new XdevRefusal("class-unknown", `unknown action class: ${action_class}`);
  const ms = expiresInS === undefined ? Math.min(cap, 3_600_000) : expiresInS * 1000;
  if (!Number.isInteger(ms) || ms <= 0 || ms > cap) throw new XdevRefusal("expiry-out-of-range", `--expires-in must be 1..${cap / 1000} seconds for class ${action_class}`);
  return iso(now + ms);
}

function append(ws: Workspace, i: { action_class: string; body_type: string; body: Buffer; expires_at: string; tier_claim: string; now: number; msg_id?: string; idem_key?: string }): AppendResult {
  if (!ws.ownLaneExists()) throw new XdevRefusal("lane-not-open", "this side's outbound lane is not open; run lane-open");
  const v = ws.cfg.envelope_version;
  try {
    return ws.ownLane().append({
      action_class: i.action_class, body_type: i.body_type, body: i.body, tier_claim: i.tier_claim, expires_at: i.expires_at,
      created_at: iso(i.now), mesh_v: v.mesh_v, proto: { ahp_v: v.ahp_v, ext: [...v.ext] }, msg_id: i.msg_id, idem_key: i.idem_key,
    });
  } catch (e) {
    return gateClosed(e);
  }
}

function postResult(ws: Workspace, r: AppendResult, i: { action_class: string; body_type: string; expires_at: string }): PostResult {
  const h = r.header as { msg_id: string; body_sha256: string };
  return { lane_id: ws.cfg.outbound_lane_id, seq: r.seq, msg_id: h.msg_id, manifest_hash: r.manifest_hash, action_class: i.action_class, body_type: i.body_type, expires_at: i.expires_at, body_sha256: h.body_sha256 };
}

export function lanePost(ws: Workspace, i: PostInput, now = Date.now()): PostResult {
  const dedicated = DEDICATED_BODY_TYPES[i.body_type];
  if (dedicated) throw new XdevRefusal("body-type-dedicated", `${i.body_type} is posted by ${dedicated}, not lane-post`);
  if (i.action_class === "propose" || i.action_class === "leg") throw new XdevRefusal("class-dedicated", `class ${i.action_class} is posted by lane-${i.action_class === "propose" ? "propose" : "leg"}`);
  const expires_at = expiry(i.action_class, i.expires_in_s, now);
  const r = append(ws, { action_class: i.action_class, body_type: i.body_type, body: i.body, expires_at, tier_claim: i.tier_claim ?? "T2", now });
  return postResult(ws, r, { action_class: i.action_class, body_type: i.body_type, expires_at });
}

// ---------------------------------------------------------------- lane-propose

export interface ProposeInput { proposal_id: string; action: unknown; action_class: string; expires_in_s?: number }

export function lanePropose(ws: Workspace, i: ProposeInput, now = Date.now()): PostResult & { proposal_hash: string; proposal_version: number } {
  if (!ws.ownLaneExists()) throw new XdevRefusal("lane-not-open", "this side's outbound lane is not open; run lane-open");
  const c = ws.cfg;
  // Emission is charter-gated by the library; ask first so a closed gate files nothing in the book.
  const q: GateQuery = { from_domain: c.domain, from_agent: c.agent_id, to_domain: c.counterparty.domain, to_agent: c.counterparty.agent_id, action_class: "propose" };
  if (ws.registrar.exited() || !c.classes.includes("propose") || !gateRecordMatches(ws.registrar.recordFor(q), q)) throw new XdevRefusal("charter-gate-closed", "charter gate closed at emission: no gate record for this pair and class propose", { stage: "emission" });
  const expires_at = expiry("propose", i.expires_in_s, now);
  const base = { proposal_id: i.proposal_id, proposal_version: 1, action: i.action, action_class: i.action_class, legs_required: [c.domain, c.counterparty.domain], created_at: iso(now), expires_at, idem_key: ulid(now) };
  const proposal = { ...base, proposal_hash: proposalHash(base) };
  const filed = ws.book().create(proposal, c.domain, now);
  if (!filed.ok) throw new XdevRefusal("proposal-not-filed", `the Registrar's book refused the proposal (${filed.code}); nothing was posted`);
  const r = append(ws, { action_class: "propose", body_type: "mesh.proposal", body: Buffer.from(canonicalize(proposal), "utf8"), expires_at, tier_claim: "T3", now });
  return { ...postResult(ws, r, { action_class: "propose", body_type: "mesh.proposal", expires_at }), proposal_hash: proposal.proposal_hash, proposal_version: 1 };
}

// ---------------------------------------------------------------- lane-leg

export interface LegResult extends PostResult { proposal_id: string; leg_hash: string; local_verdict: string; settled: boolean; settlement: Record<string, unknown> | null; may_act: boolean }

/** This side's current endorsement for its own legs: newest serial, active, unexpired, class leg, naming the counterparty domain. */
function ownLegEndorsement(ws: Workspace, now: number): EndorsementRecord | undefined {
  const c = ws.cfg;
  const all = ws.registrar.endorsementsFor(c.domain, c.agent_id);
  if (all.length === 0) return undefined;
  const newest = all.reduce((a, b) => (b.serial > a.serial ? b : a));
  const exp = Date.parse(newest.expires_at);
  const ok = newest.status === "active" && Number.isFinite(exp) && now < exp && newest.action_classes.includes("leg") && newest.counterparty.domain === c.counterparty.domain && newest.subject_domain === c.domain;
  return ok ? newest : undefined;
}

export function laneLeg(ws: Workspace, proposalId: string, now = Date.now()): LegResult {
  if (!ws.ownLaneExists()) throw new XdevRefusal("lane-not-open", "this side's outbound lane is not open; run lane-open");
  const c = ws.cfg;
  const book = ws.book();
  const p = book.list(now).find((x) => x.proposal_id === proposalId);
  if (!p) throw new XdevRefusal("proposal-unknown", `no proposal ${proposalId} in this side's book`);
  if (p.status !== "open") throw new XdevRefusal("proposal-not-open", `proposal ${proposalId} is ${p.status}`);
  if (p.leg_domains.includes(c.domain)) throw new XdevRefusal("leg-exists", `this side already holds its leg on ${proposalId}`);
  const e = ownLegEndorsement(ws, now);
  if (!e) throw new XdevRefusal("leg-unendorsed", "no current endorsement of this agent for class leg naming the counterparty");
  const keys = loadSenderKeys(c.domain, c.agent_id);
  const leg: Leg = { proposal_hash: p.proposal_hash, proposal_version: p.proposal_version, leg_domain: c.domain, endorsement_id: e.endorsement_id, endorsement_serial: e.serial, signer: { agent_id: c.agent_id, mesh_key_fpr: keys.mesh.fpr }, signed_at: iso(now) };
  const signed: SignedLeg = { leg, sig: signCanonical(keys.mesh, leg) };
  const q: GateQuery = { from_domain: c.domain, from_agent: c.agent_id, to_domain: c.counterparty.domain, to_agent: c.counterparty.agent_id, action_class: "leg" };
  if (ws.registrar.exited() || !c.classes.includes("leg") || !gateRecordMatches(ws.registrar.recordFor(q), q)) throw new XdevRefusal("charter-gate-closed", "charter gate closed at emission: no gate record for this pair and class leg", { stage: "emission" });
  const [v] = book.submitLegs([signed], now);
  if (!v || !v.ok) throw new XdevRefusal("leg-not-filed", `the Registrar's book refused this side's leg (${v && !v.ok ? v.code : "no verdict"}); nothing was posted`);
  const expires_at = p.expires_at;
  const r = append(ws, { action_class: "leg", body_type: "mesh.leg", body: Buffer.from(canonicalize(signed), "utf8"), expires_at, tier_claim: "T3", now });
  book.afterBatch(now);
  const after = book.list(now).find((x) => x.proposal_id === proposalId);
  return {
    ...postResult(ws, r, { action_class: "leg", body_type: "mesh.leg", expires_at }),
    proposal_id: proposalId, leg_hash: sha256Hex(canonicalize(leg)), local_verdict: "accepted",
    settled: after?.status === "settled", settlement: after?.settlement ?? null, may_act: after?.may_act ?? false,
  };
}

// ---------------------------------------------------------------- lane-sync

export interface InboxRecord {
  v: 1; lane_id: string; seq: number; msg_id: string; corr_id: string; header: Record<string, unknown>;
  body_b64: string; body_sha256: string; admitted_at: string; routed: { kind: "attestation" | "revocation"; accepted: boolean } | null;
  /** The screened rendering (provenance label, flags, body unedited or withheld) the host side delivers. */
  render: Rendering;
}
export interface SyncEntry { seq: number; outcome: "admitted" | "refused"; corr_id: string; code?: string; tier?: string }
export interface SyncResult {
  lane_id: string | null; status: PollResult["status"]; entries: SyncEntry[]; held: number[];
  admitted: { corr_id: string; seq: number; body_type: string }[];
  proposals: ProposalView[]; pending_gates: PendingGate[];
  /** The doorbell lines this sync rang (empty when nothing new was admitted). */
  doorbell: DoorbellLine[];
}
export interface PendingGate {
  proposal_id: string; proposal_hash: string; proposal_version: number; action_class: string; expires_at: string; proposer_domain: string; awaiting: string;
  /** The admitted `mesh.proposal` entry this gate came from, whose screened rendering a decision surface shows (null if none is held). */
  corr_id: string | null;
}

function writePrivate(file: string, text: string): void {
  writeFileSync(file, text, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
}

export function inboxFile(ws: Workspace, corrId: string): string { return join(ws.paths.inbox, `${corrId}.json`); }

export function readInbox(inboxDir: string): InboxRecord[] {
  let names: string[] = [];
  try { names = readdirSync(inboxDir).filter((n) => /^[0-9A-Z]{26}\.json$/.test(n)); } catch { return []; }
  const out: InboxRecord[] = [];
  for (const n of names.sort()) {
    try {
      const r: unknown = JSON.parse(readFileSync(join(inboxDir, n), "utf8"));
      if (isObj(r) && r.v === 1) out.push(r as unknown as InboxRecord);
    } catch { /* skip unreadable */ }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** Polls the inbound lane once through the library's receiver and records the admitted entries in the private inbox. Registrar-signed
 *  attestations and revocations that arrive admitted are handed to the library's attestation book (it verifies them against the
 *  charter-pinned key; a refusal there is recorded, never acted on). */
export async function laneSync(ws: Workspace, opts: { audit: boolean }): Promise<SyncResult> {
  if (!ws.ownLaneExists()) throw new XdevRefusal("lane-not-open", "this side's outbound lane is not open (receipts are written there); run lane-open");
  const attestations = ws.attestations();
  const audit = ws.audit();
  const receiver = ws.receiver(attestations, audit);
  const r = await receiver.poll(ws.cfg.inbound_lane);
  const laneId = inboundLaneId(ws) ?? null;
  for (const a of r.admitted) recordAdmitted(ws, a, attestations, audit.get(a.corr_id)?.computed_tier);
  const entries: SyncEntry[] = r.processed.map((p) => {
    const e: SyncEntry = { seq: p.seq, outcome: p.outcome, corr_id: p.corr_id };
    if (opts.audit) {
      const rec: AuditRecord | undefined = audit.get(p.corr_id);
      e.code = rec?.code ?? "unknown";
      if (rec?.computed_tier) e.tier = rec.computed_tier;
    }
    return e;
  });
  const now = Date.now();
  const proposals = r.status === "blocked" ? [] : ws.book().list(now);
  const pending = pendingGates(ws, proposals);
  writePrivate(ws.paths.gates, JSON.stringify({ v: 1, updated_at: iso(now), gates: pending }, null, 2) + "\n");
  // The doorbell rings only through an open gate: a blocked poll (no gate record, or charter exited) rings nothing.
  const doorbell = r.status === "blocked" ? [] : ringDoorbell({ inbox: ws.paths.inbox, spool: ws.paths.spool }, now);
  return {
    lane_id: laneId, status: r.status, entries, held: r.held,
    admitted: r.admitted.map((a) => ({ corr_id: a.corr_id, seq: a.seq, body_type: a.header.body_type })),
    proposals, pending_gates: pending, doorbell,
  };
}

function recordAdmitted(ws: Workspace, a: Admitted, attestations: ReturnType<Workspace["attestations"]>, tier: string | undefined): void {
  const file = inboxFile(ws, a.corr_id);
  if (existsSync(file)) return;
  let routed: InboxRecord["routed"] = null;
  if (a.header.body_type === "mesh.attestation" || a.header.body_type === "mesh.revocation") {
    let parsed: unknown;
    try { parsed = JSON.parse(a.body.toString("utf8")); } catch { parsed = undefined; }
    routed = a.header.body_type === "mesh.attestation"
      ? { kind: "attestation", accepted: parsed !== undefined && attestations.ingest(parsed) }
      : { kind: "revocation", accepted: parsed !== undefined && attestations.ingestRevocation(parsed) };
  }
  const rec: InboxRecord = {
    v: 1, lane_id: a.lane_id, seq: a.seq, msg_id: a.msg_id, corr_id: a.corr_id, header: a.header as unknown as Record<string, unknown>,
    body_b64: a.body.toString("base64"), body_sha256: sha256Hex(a.body), admitted_at: iso(Date.now()), routed,
    render: screenEntry({ body: a.body, corr_id: a.corr_id, header: a.header as unknown as Record<string, unknown>, tier }),
  };
  writePrivate(file, JSON.stringify(rec) + "\n");
}

/** Proposals open in this side's book that still need this side's leg: the pending cross-domain gates a principal must decide. */
export function pendingGates(ws: Workspace, proposals: ProposalView[]): PendingGate[] {
  const open = proposals.filter((p) => p.status === "open" && !p.leg_domains.includes(ws.cfg.domain));
  if (open.length === 0) return [];
  // The admitted proposal entries, by proposal hash (the newest admitted entry wins).
  const entryOf = new Map<string, string>();
  for (const rec of readInbox(ws.paths.inbox)) {
    if (rec.header.body_type !== "mesh.proposal") continue;
    try {
      const b: unknown = JSON.parse(Buffer.from(rec.body_b64, "base64").toString("utf8"));
      if (isObj(b) && typeof b.proposal_hash === "string") entryOf.set(b.proposal_hash, rec.corr_id);
    } catch { /* not a proposal body */ }
  }
  return open.map((p) => ({
    proposal_id: p.proposal_id, proposal_hash: p.proposal_hash, proposal_version: p.proposal_version, action_class: p.action_class,
    expires_at: p.expires_at, proposer_domain: p.proposer_domain, awaiting: ws.cfg.domain, corr_id: entryOf.get(p.proposal_hash) ?? null,
  }));
}

// ---------------------------------------------------------------- lane-receipts

export interface ReceiptsResult {
  /** This side's entries and what the counterparty's receipts say about each (no receipt = not delivered). */
  sent: { seq: number; msg_id: string | null; body_type: string; delivery: "admitted" | "refused" | "not-delivered"; corr_id: string | null }[];
  /** Receipts this side wrote on its own lane for the counterparty's entries. */
  written: Receipt[];
}

export function laneReceipts(ws: Workspace): ReceiptsResult {
  if (!ws.ownLaneExists()) throw new XdevRefusal("lane-not-open", "this side's outbound lane is not open; run lane-open");
  const received: Receipt[] = [];
  for (const rec of readInbox(ws.paths.inbox)) {
    if (rec.header.body_type !== "mesh.receipt") continue;
    try {
      const b: unknown = JSON.parse(Buffer.from(rec.body_b64, "base64").toString("utf8"));
      if (isReceipt(b)) received.push(b);
    } catch { /* not a receipt */ }
  }
  const byHash = new Map(received.map((r) => [r.manifest_hash, r]));
  const sent: ReceiptsResult["sent"] = [];
  for (const seq of listEntrySeqs(ws.paths.ownLane)) {
    const raw = readRawEntry(ws.paths.ownLane, seq);
    if (!raw.manifestBytes || !raw.headerBytes) continue;
    let h: Record<string, unknown> = {};
    try { const v: unknown = JSON.parse(raw.headerBytes.toString("utf8")); if (isObj(v)) h = v; } catch { /* keep empty */ }
    const r = byHash.get(sha256Hex(raw.manifestBytes));
    sent.push({ seq, msg_id: typeof h.msg_id === "string" ? h.msg_id : null, body_type: typeof h.body_type === "string" ? h.body_type : "?", delivery: r ? r.outcome : "not-delivered", corr_id: r ? r.corr_id : null });
  }
  return { sent, written: ws.receiptWriter().list() };
}

// ---------------------------------------------------------------- lane-audit (local, private)

export function laneAudit(ws: Workspace, corrId?: string): { records: AuditRecord[] } {
  const audit = ws.audit();
  if (corrId !== undefined) {
    const r = audit.get(corrId);
    if (!r) throw new XdevRefusal("corr-id-unknown", `no private audit record for corr_id ${corrId}`);
    return { records: [r] };
  }
  return { records: audit.all() };
}

/** One admitted entry's screened rendering, re-derived from the stored body to show screening is deterministic and never edits it. */
export function laneRender(ws: Workspace, corrId: string): { corr_id: string; render: Rendering; rescreen_matches: boolean; body_unchanged: boolean } {
  if (!/^[0-9A-Z]{26}$/.test(corrId)) throw new XdevRefusal("corr-id-unknown", `no admitted entry with corr_id ${corrId}`);
  let rec: InboxRecord;
  try { rec = JSON.parse(readFileSync(inboxFile(ws, corrId), "utf8")) as InboxRecord; } catch { throw new XdevRefusal("corr-id-unknown", `no admitted entry with corr_id ${corrId}`); }
  const body = Buffer.from(rec.body_b64, "base64");
  const again = screenEntry({ body, corr_id: rec.corr_id, header: rec.header, tier: rec.render?.label.tier === "unknown" ? undefined : rec.render?.label.tier });
  const render = rec.render ?? again;
  return {
    corr_id: corrId, render, rescreen_matches: rec.render !== undefined && again.text === rec.render.text,
    body_unchanged: sha256Hex(body) === rec.body_sha256 && render.body_sha256 === rec.body_sha256 && render.body_sha256_after === rec.body_sha256,
  };
}

/** The receiver's persisted state for the inbound lane (operator view). */
export function inboundState(ws: Workspace): LaneState | undefined {
  const id = inboundLaneId(ws);
  return id ? ws.receiver().loadState(id) : undefined;
}

export const isActionClass = (c: string): c is ActionClass => (ACTION_CLASSES as readonly string[]).includes(c);
