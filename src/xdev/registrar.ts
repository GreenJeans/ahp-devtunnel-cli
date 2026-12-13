/** The local Registrar, reached as a spawned CLI (read-only verbs plus the rule-of-two book).
 *
 *  Every authority input the lane library reads comes through here: the register (endorsements, bindings, epoch), the charter gate
 *  records, the charter-pinned Registrar keys, and the rule-of-two book. The Registrar is the sole writer of its register and the
 *  sole holder of its signing key; this module never writes the register and never holds a Registrar key (sign at write: the book's
 *  settlement records and every Registrar-signed payload are signed inside the Registrar's own process).
 *
 *  No authority cache: every read spawns the verb afresh and nothing is memoized, so a revocation is effective at the next read.
 *  Fail closed: a verb that exits nonzero, times out, or answers anything but the documented JSON reads as "nothing" (no records, no
 *  gate record, no pin, exited) — every failure denies.
 *
 *  The verb contract (one JSON object on stdout per call; inputs as flags, the book's inputs as JSON on stdin):
 *    register-read epoch                                         -> {"epoch": n}
 *    register-read endorsements --domain D --agent A             -> {"epoch": n, "records": [EndorsementRecord...]}
 *    register-read bindings --domain D --agent A                 -> {"bindings": [BoundPair...]}
 *    gate-read record --from-domain --from-agent --to-domain --to-agent --class
 *                                                                -> {"record": GateRecord | null}
 *    gate-read exited                                            -> {"exited": boolean}
 *    gate-read pin --domain D                                    -> {"registrar_key": {"publicKey","fpr"} | null}
 *    book-handle      stdin {own_lane, attestations_dir, action_class, header, body_b64, now}  -> {"ok": true} | {"ok": false, "code"}
 *    book-after-batch stdin {own_lane, attestations_dir, now}                               -> {"settled": [SettlementRecord...]}
 *    book-create      stdin {own_lane, attestations_dir, proposal, proposer_domain, now}    -> {"ok": true} | {"ok": false, "code"}
 *    book-legs        stdin {own_lane, attestations_dir, legs, now}                         -> {"verdicts": [...]}
 *    book-list        stdin {own_lane, attestations_dir, now}                               -> {"proposals": [ProposalView...]}
 */
import { spawnSync } from "node:child_process";
import type { BoundPair, CharterPins, EndorsementRecord, GateQuery, GateRecord, GateRecords, LocalRegister } from "./core/xdev/authority.js";
import type { AuditCode } from "./core/xdev/codes.js";
import type { ClassHandler } from "./core/xdev/receiver.js";
import type { OuterHeader } from "./core/xdev/lane.js";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One verb failure, kept for the operator's view (never an authority input). */
export interface RegistrarFault { verb: string; reason: string }

export interface ProposalView {
  proposal_id: string;
  proposal_hash: string;
  proposal_version: number;
  action_class: string;
  proposer_domain: string;
  status: string;
  expires_at: string;
  leg_domains: string[];
  may_act: boolean;
  settlement: Record<string, unknown> | null;
}

export class SpawnedRegistrar implements LocalRegister, GateRecords, CharterPins {
  readonly faults: RegistrarFault[] = [];
  /** Spawn count, for the no-cache evidence (every read is a spawn). */
  spawns = 0;

  constructor(readonly domain: string, private readonly argv: readonly string[], private readonly timeoutMs = 15_000) {
    if (argv.length === 0) throw new Error("registrar argv is empty");
  }

  /** Runs one verb; undefined on any failure (recorded in `faults`). */
  call(verb: string[], stdin?: unknown): Record<string, unknown> | undefined {
    this.spawns++;
    const [cmd, ...base] = this.argv;
    const r = spawnSync(cmd as string, [...base, ...verb], {
      input: stdin === undefined ? undefined : JSON.stringify(stdin),
      encoding: "utf8",
      timeout: this.timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: process.env,
    });
    const name = verb.slice(0, 2).join(" ");
    if (r.error) { this.faults.push({ verb: name, reason: r.error.message }); return undefined; }
    if (r.status !== 0) { this.faults.push({ verb: name, reason: `exit ${String(r.status)}: ${(r.stderr ?? "").trim().split("\n")[0] ?? ""}` }); return undefined; }
    try {
      const v: unknown = JSON.parse(r.stdout);
      if (isObj(v)) return v;
    } catch { /* fall through */ }
    this.faults.push({ verb: name, reason: "answer is not one JSON object" });
    return undefined;
  }

  // ---- LocalRegister (synchronous, current, uncached)

  epoch(): number {
    const v = this.call(["register-read", "epoch"]);
    return v && Number.isInteger(v.epoch) ? (v.epoch as number) : 0;
  }

  endorsementsFor(domain: string, agentId: string): readonly EndorsementRecord[] {
    const v = this.call(["register-read", "endorsements", "--domain", domain, "--agent", agentId]);
    return v && Array.isArray(v.records) ? (v.records.filter(isObj) as unknown as EndorsementRecord[]) : [];
  }

  bindingsFor(domain: string, agentId: string): readonly BoundPair[] {
    const v = this.call(["register-read", "bindings", "--domain", domain, "--agent", agentId]);
    return v && Array.isArray(v.bindings) ? (v.bindings.filter(isObj) as unknown as BoundPair[]) : [];
  }

  // ---- GateRecords (the charter gate; closed unless the Registrar answers a record)

  recordFor(q: GateQuery): GateRecord | undefined {
    const v = this.call(["gate-read", "record", "--from-domain", q.from_domain, "--from-agent", q.from_agent, "--to-domain", q.to_domain, "--to-agent", q.to_agent, "--class", q.action_class]);
    return v && isObj(v.record) ? (v.record as unknown as GateRecord) : undefined;
  }

  /** Fail closed: an unanswered exit query reads as exited (no new admission, no emission). */
  exited(): boolean {
    const v = this.call(["gate-read", "exited"]);
    return !(v && v.exited === false);
  }

  // ---- CharterPins

  registrarKey(domain: string): { publicKey: string; fpr: string } | undefined {
    const v = this.call(["gate-read", "pin", "--domain", domain]);
    const k = v?.registrar_key;
    return isObj(k) && typeof k.publicKey === "string" && typeof k.fpr === "string" ? { publicKey: k.publicKey, fpr: k.fpr } : undefined;
  }
}

/** Where the book's Registrar-side calls need to find this side's lane and attestation state. */
export interface BookContext { own_lane: string; attestations_dir: string }

/** The rule-of-two book, held by the Registrar (its settlement records are Registrar-signed at write). Implements the receiver's
 *  ClassHandler by forwarding to the Registrar's book verbs. A failed call refuses (`proposal-invalid` / `leg-invalid`). */
export class RegistrarBook implements ClassHandler {
  constructor(private readonly reg: SpawnedRegistrar, private readonly ctx: BookContext) {}

  handle(o: { action_class: "propose" | "leg"; header: OuterHeader; body: Buffer; now: number }): { ok: true } | { ok: false; code: AuditCode } {
    const v = this.reg.call(["book-handle"], { ...this.ctx, action_class: o.action_class, header: o.header, body_b64: o.body.toString("base64"), now: o.now });
    if (v?.ok === true) return { ok: true };
    const code = typeof v?.code === "string" ? (v.code as AuditCode) : (o.action_class === "propose" ? "proposal-invalid" : "leg-invalid");
    return { ok: false, code };
  }

  afterBatch(now: number): void {
    this.reg.call(["book-after-batch"], { ...this.ctx, now });
  }

  create(proposal: unknown, proposerDomain: string, now: number): { ok: true } | { ok: false; code: string } {
    const v = this.reg.call(["book-create"], { ...this.ctx, proposal, proposer_domain: proposerDomain, now });
    if (v?.ok === true) return { ok: true };
    return { ok: false, code: typeof v?.code === "string" ? v.code : "registrar-unavailable" };
  }

  submitLegs(legs: unknown[], now: number): ({ ok: true } | { ok: false; code: string })[] {
    const v = this.reg.call(["book-legs"], { ...this.ctx, legs, now });
    if (!v || !Array.isArray(v.verdicts)) return legs.map(() => ({ ok: false, code: "registrar-unavailable" }));
    return v.verdicts.map((x) => (isObj(x) && x.ok === true ? { ok: true as const } : { ok: false as const, code: isObj(x) && typeof x.code === "string" ? x.code : "leg-invalid" }));
  }

  list(now: number): ProposalView[] {
    const v = this.reg.call(["book-list"], { ...this.ctx, now });
    return v && Array.isArray(v.proposals) ? (v.proposals.filter(isObj) as unknown as ProposalView[]) : [];
  }
}
