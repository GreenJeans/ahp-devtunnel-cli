// VENDORED, DO NOT EDIT. Upstream xdev/receiver.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { canonicalize } from '../canonical.js';
import { AttestationBook } from './attestation.js';
import { AuditStore, type AuditRecord } from './audit.js';
import { boundPairsOf, gateRecordMatches, type CharterPins, type EndorsementRecord, type GateRecords, type GitHubKeySource, type HostVersion, type LocalRegister, type PrincipalApprovals, } from './authority.js';
import { CLASS_BODY_PAIRS, GAP_MAX_ENTRIES, GAP_MAX_MS, T3_CLASSES, tierRank, type AuditCode, type Outcome, type Tier } from './codes.js';
import { bodyTypeAllowed, classKnown, expiryGate, parseHeader, versionGate } from './envelope.js';
import { fingerprint, sha256Hex, sigFpr, verifyCanonical } from './keys.js';
import { isRecord, iso, parseIso, readJsonMaybe, readMaybe, writeAtomic } from './fs-util.js';
import { MANIFEST_FIELDS, bodyPathFor, checkpointHash, commitId, listEntrySeqs, readCommit, readHead, readLaneMeta, readRawEntry, type LaneCommit, type LaneMeta, type Manifest, type OuterHeader, type RawEntry, type SignedCheckpoint, } from './lane.js';
import { makeReceipt, type Receipt, type ReceiptWriter } from './receipt.js';
import { ulid } from './ulid.js';
export interface ClassHandler {
    handle(o: {
        action_class: 'propose' | 'leg';
        header: OuterHeader;
        body: Buffer;
        now: number;
    }): {
        ok: true;
    } | {
        ok: false;
        code: AuditCode;
    };
    afterBatch?(now: number): void;
}
export interface ReceiverOptions {
    domain: string;
    agent_id: string;
    stateDir: string;
    audit: AuditStore;
    host: HostVersion;
    register: LocalRegister;
    keySource: GitHubKeySource;
    pins: CharterPins;
    gate: GateRecords;
    approvals: PrincipalApprovals;
    attestations: AttestationBook;
    receipts: ReceiptWriter;
    classHandler?: ClassHandler;
    clock?: () => number;
    faults?: {
        afterPersist?: (laneId: string, seq: number | null) => void;
    };
}
export interface LaneState {
    lane_id: string;
    lane_dir: string;
    from_domain: string;
    from_agent: string;
    hwm: number;
    manifest_hashes: Record<string, string>;
    commit_ids: Record<string, string>;
    last_head: {
        seq: number;
        commit_id: string;
    } | null;
    seen_msg_ids: string[];
    seen_idem_keys: string[];
    held: Record<string, string>;
    status: 'open' | 'halted' | 'stalled';
    halt_corr_id?: string;
    last_checkpoint?: {
        seq: number;
        manifest_hash: string;
        checkpoint_hash: string;
        approval_id: string;
        at: string;
    };
    pending_receipts: Receipt[];
    admitted: string[];
}
export interface Admitted {
    lane_id: string;
    seq: number;
    msg_id: string;
    corr_id: string;
    header: OuterHeader;
    body: Buffer;
}
export interface PollResult {
    status: 'open' | 'halted' | 'stalled' | 'blocked';
    processed: {
        seq: number;
        outcome: Outcome;
        corr_id: string;
    }[];
    admitted: Admitted[];
    held: number[];
}
export type ResumeResult = {
    ok: true;
    skipped: number[];
} | {
    ok: false;
    reason: string;
};
interface Decision {
    outcome: Outcome;
    epoch?: number;
    code: AuditCode | 'admitted';
    tier?: Tier;
    signals?: string[];
    detail?: string;
    halt?: boolean;
    header?: OuterHeader;
    body?: Buffer;
}
const readdir = (d: string): string[] => readdirSync(d).filter((n) => n.endsWith('.json'));
const isInside = (child: string, parent: string): boolean => {
    const rel = path.relative(path.resolve(parent), path.resolve(child));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
export class Receiver {
    private readonly o: ReceiverOptions;
    private readonly clock: () => number;
    private readonly verified = new Set<string>();
    constructor(o: ReceiverOptions) {
        this.o = o;
        this.clock = o.clock ?? Date.now;
    }
    private stateFile(laneId: string): string {
        return path.join(this.o.stateDir, 'lanes', `${laneId}.json`);
    }
    loadState(laneId: string): LaneState | undefined {
        const s = readJsonMaybe(this.stateFile(laneId));
        return isRecord(s) && s.lane_id === laneId ? (s as unknown as LaneState) : undefined;
    }
    private persist(s: LaneState): void {
        writeAtomic(this.stateFile(s.lane_id), canonicalize(s as unknown as Record<string, unknown>));
    }
    private freshState(meta: LaneMeta, laneDir: string): LaneState {
        return {
            lane_id: meta.lane_id,
            lane_dir: path.resolve(laneDir),
            from_domain: meta.from_domain,
            from_agent: meta.from_agent,
            hwm: 0,
            manifest_hashes: {},
            commit_ids: {},
            last_head: null,
            seen_msg_ids: [],
            seen_idem_keys: [],
            held: {},
            status: 'open',
            pending_receipts: [],
            admitted: [],
        };
    }
    private audit(rec: Omit<AuditRecord, 'corr_id' | 'at' | 'code'> & {
        code: AuditCode | 'admitted';
    }): string {
        const corr_id = ulid(this.clock());
        this.o.audit.record({ ...rec, code: rec.code as AuditCode, corr_id, at: iso(this.clock()) });
        return corr_id;
    }
    private emitPending(s: LaneState): void {
        while (s.pending_receipts.length > 0) {
            const r = s.pending_receipts[0];
            if (!r)
                break;
            if (!this.o.receipts.has(r.corr_id))
                this.o.receipts.write(r);
            s.pending_receipts.shift();
            this.persist(s);
        }
    }
    private halt(s: LaneState, code: AuditCode, seq: number | null, manifest_hash: string | null, detail?: string): void {
        const corr_id = this.audit({ code, lane_id: s.lane_id, seq: seq ?? undefined, manifest_hash: manifest_hash ?? undefined, detail });
        s.status = code === 'gap-stalled' ? 'stalled' : 'halted';
        s.halt_corr_id = corr_id;
        if (manifest_hash)
            s.pending_receipts.push(makeReceipt({ msg_id: null, manifest_hash, outcome: 'refused', corr_id }));
        this.persist(s);
        this.o.faults?.afterPersist?.(s.lane_id, seq);
        this.emitPending(s);
    }
    private gateOpen(meta: LaneMeta): boolean {
        if (this.o.gate.exited())
            return false;
        if (meta.to_domain !== this.o.domain || meta.to_agent !== this.o.agent_id)
            return false;
        return meta.classes.some((action_class) => {
            const q = { from_domain: meta.from_domain, from_agent: meta.from_agent, to_domain: this.o.domain, to_agent: this.o.agent_id, action_class };
            return gateRecordMatches(this.o.gate.recordFor(q), q);
        });
    }
    async poll(laneDir: string): Promise<PollResult> {
        const result: PollResult = { status: 'blocked', processed: [], admitted: [], held: [] };
        if (isInside(this.o.audit.dir, laneDir) || isInside(this.o.stateDir, laneDir))
            throw new Error('Private audit/state must not live inside a lane.');
        const meta = readLaneMeta(laneDir);
        if (!meta || !this.gateOpen(meta))
            return result;
        let s = this.loadState(meta.lane_id);
        if (!s) {
            s = this.freshState(meta, laneDir);
            this.persist(s);
            this.verified.add(s.lane_id);
        }
        this.emitPending(s);
        if (s.from_domain !== meta.from_domain || s.from_agent !== meta.from_agent) {
            if (s.status === 'open')
                this.halt(s, 'lane-fork', null, null, 'lane identity changed');
        }
        if (s.status === 'open' && !this.verified.has(s.lane_id)) {
            this.reverify(s, laneDir);
            this.verified.add(s.lane_id);
        }
        if (s.status === 'open')
            this.fastForwardCheck(s, laneDir);
        if (s.status !== 'open')
            return { ...result, status: s.status, held: this.heldSeqs(s) };
        let next = s.hwm + 1;
        for (;;) {
            const raw = readRawEntry(laneDir, next);
            if (!raw.present || !raw.hasCommitFile)
                break;
            const r = await this.processEntry(s, laneDir, meta, next, raw);
            if (r) {
                result.processed.push({ seq: next, outcome: r.outcome, corr_id: r.corr_id });
                if (r.admitted)
                    result.admitted.push(r.admitted);
            }
            if (s.status !== 'open')
                break;
            next++;
        }
        if (s.status === 'open')
            this.updateHeld(s, laneDir);
        this.o.classHandler?.afterBatch?.(this.clock());
        return { ...result, status: s.status, held: this.heldSeqs(s) };
    }
    private heldSeqs(s: LaneState): number[] {
        return Object.keys(s.held).map(Number).sort((a, b) => a - b);
    }
    private updateHeld(s: LaneState, laneDir: string): void {
        const now = this.clock();
        const present = listEntrySeqs(laneDir).filter((q) => q > s.hwm);
        const held: Record<string, string> = {};
        for (const q of present)
            held[String(q)] = s.held[String(q)] ?? iso(now);
        s.held = held;
        const firsts = Object.values(held).map((t) => parseIso(t) ?? now);
        const oldest = firsts.length ? Math.min(...firsts) : now;
        if (present.length > GAP_MAX_ENTRIES || now - oldest > GAP_MAX_MS) {
            this.halt(s, 'gap-stalled', s.hwm + 1, null, `held ${present.length}`);
            return;
        }
        this.persist(s);
    }
    private fastForwardCheck(s: LaneState, laneDir: string): void {
        if (!s.last_head)
            return;
        const head = readHead(laneDir);
        const base = readCommit(laneDir, s.last_head.seq);
        if (!head || head.seq < s.last_head.seq || !base || base.commit_id !== s.last_head.commit_id || commitId(base.commit) !== base.commit_id) {
            this.halt(s, 'lane-fork', null, null, 'non-fast-forward head');
            return;
        }
        let prev = base.commit_id;
        for (let q = s.last_head.seq + 1; q <= head.seq; q++) {
            const c = readCommit(laneDir, q);
            if (!c)
                return;
            if (commitId(c.commit) !== c.commit_id || c.commit.seq !== q || c.commit.parent !== prev) {
                this.halt(s, 'lane-fork', null, null, 'non-fast-forward head');
                return;
            }
            prev = c.commit_id;
        }
        if (prev !== head.commit_id)
            this.halt(s, 'lane-fork', null, null, 'head does not match its commit');
    }
    private integrity(s: LaneState, laneDir: string, laneId: string, seq: number, raw: RawEntry, anchor: {
        prevHash: string | null;
        prevCommit: string | null;
    }): {
        ok: true;
        manifest: Manifest;
        mh: string;
        commit: LaneCommit;
    } | {
        ok: false;
        code: AuditCode;
        mh: string | null;
        detail: string;
    } {
        const bytes = raw.manifestBytes;
        if (!bytes)
            return { ok: false, code: 'lane-fork', mh: null, detail: 'manifest absent' };
        const mh = sha256Hex(bytes);
        const fork = (detail: string): {
            ok: false;
            code: AuditCode;
            mh: string;
            detail: string;
        } => ({ ok: false, code: 'lane-fork', mh, detail });
        let m: unknown;
        try {
            m = JSON.parse(bytes.toString('utf8'));
        }
        catch {
            return fork('manifest not JSON');
        }
        if (!isRecord(m) || Object.keys(m).sort().join(',') !== MANIFEST_FIELDS.join(','))
            return fork('manifest fields');
        let canon: string;
        try {
            canon = canonicalize(m);
        }
        catch {
            return fork('manifest not canonical');
        }
        if (canon !== bytes.toString('utf8'))
            return fork('manifest not canonical');
        const man = m as unknown as Manifest;
        if (man.lane_id !== laneId || man.seq !== seq)
            return fork('manifest lane/seq');
        const seen = s.manifest_hashes[String(seq)];
        if (seen !== undefined && seen !== mh)
            return fork('seq reuse with a different hash');
        if (man.prev_manifest_hash !== anchor.prevHash)
            return fork('prev_manifest_hash does not chain');
        const c = raw.commit;
        if (!c || commitId(c.commit) !== c.commit_id || c.commit.seq !== seq || c.commit.lane_id !== laneId || c.commit.manifest_hash !== mh || c.commit.parent !== anchor.prevCommit) {
            return fork('commit does not chain');
        }
        if (!raw.headerBytes || sha256Hex(raw.headerBytes) !== man.header_hash)
            return fork('header hash');
        if (man.body_path !== bodyPathFor(seq))
            return fork('body path');
        const body = readMaybe(path.join(laneDir, man.body_path));
        if (!body)
            return { ok: false, code: 'missing-body', mh, detail: 'body absent' };
        if (sha256Hex(body) !== man.body_sha256)
            return fork('body hash');
        return { ok: true, manifest: man, mh, commit: c };
    }
    private anchorFor(s: LaneState, seq: number): {
        prevHash: string | null;
        prevCommit: string | null;
    } {
        if (seq === 1)
            return { prevHash: null, prevCommit: null };
        return { prevHash: s.manifest_hashes[String(seq - 1)] ?? '<none>', prevCommit: s.commit_ids[String(seq - 1)] ?? '<none>' };
    }
    private reverify(s: LaneState, laneDir: string): void {
        const start = s.last_checkpoint?.seq ?? 0;
        for (let q = start + 1; q <= s.hwm; q++) {
            const raw = readRawEntry(laneDir, q);
            const r = this.integrity(s, laneDir, s.lane_id, q, raw, this.anchorFor(s, q));
            if (!r.ok)
                return this.halt(s, r.code, q, null, `restart re-verify: ${r.detail}`);
            if (r.mh !== s.manifest_hashes[String(q)] || r.commit.commit_id !== s.commit_ids[String(q)])
                return this.halt(s, 'lane-fork', q, null, 'restart re-verify: rewritten');
        }
    }
    private async processEntry(s: LaneState, laneDir: string, meta: LaneMeta, seq: number, raw: RawEntry): Promise<{
        outcome: Outcome;
        corr_id: string;
        admitted?: Admitted;
    } | undefined> {
        const integ = this.integrity(s, laneDir, meta.lane_id, seq, raw, this.anchorFor(s, seq));
        if (!integ.ok) {
            this.halt(s, integ.code, seq, integ.mh, integ.detail);
            return s.halt_corr_id ? { outcome: 'refused', corr_id: s.halt_corr_id } : undefined;
        }
        const d = await this.decide(s, meta, raw, integ.manifest, integ.commit, laneDir);
        if (d.halt) {
            this.halt(s, d.code as AuditCode, seq, integ.mh, d.detail);
            return s.halt_corr_id ? { outcome: 'refused', corr_id: s.halt_corr_id } : undefined;
        }
        s.manifest_hashes[String(seq)] = integ.mh;
        s.commit_ids[String(seq)] = integ.commit.commit_id;
        s.hwm = seq;
        s.last_head = { seq, commit_id: integ.commit.commit_id };
        const h = d.header;
        if (h) {
            if (!s.seen_msg_ids.includes(h.msg_id))
                s.seen_msg_ids.push(h.msg_id);
            if (!s.seen_idem_keys.includes(h.idem_key))
                s.seen_idem_keys.push(h.idem_key);
        }
        if (d.outcome === 'admitted' && h)
            s.admitted.push(h.msg_id);
        const corr_id = this.audit({
            code: d.code,
            lane_id: s.lane_id,
            seq,
            msg_id: h?.msg_id,
            manifest_hash: integ.mh,
            computed_tier: d.tier,
            register_epoch: d.epoch,
            detail: d.detail,
            signals: d.signals && d.signals.length ? d.signals : undefined,
        });
        s.pending_receipts.push(makeReceipt({ msg_id: h?.msg_id ?? null, manifest_hash: integ.mh, outcome: d.outcome, corr_id }));
        this.persist(s);
        this.o.faults?.afterPersist?.(s.lane_id, seq);
        this.emitPending(s);
        const admitted = d.outcome === 'admitted' && h && d.body ? { lane_id: s.lane_id, seq, msg_id: h.msg_id, corr_id, header: h, body: d.body } : undefined;
        return { outcome: d.outcome, corr_id, admitted };
    }
    private endorsementVerdict(records: readonly EndorsementRecord[], domain: string, agent: string, meshFpr: string, login: string, now: number): {
        ok: true;
        e: EndorsementRecord;
    } | {
        ok: false;
        code: AuditCode;
    } {
        const mine = records.filter((r) => r.subject_domain === domain && r.subject.agent_id === agent && r.subject.mesh_key_fpr === meshFpr && r.subject.github_login === login);
        if (mine.length === 0)
            return { ok: false, code: 'denied-unendorsed' };
        const e = mine.reduce((a, b) => (b.serial > a.serial ? b : a));
        const maxAll = Math.max(...records.map((r) => r.serial));
        if (e.status === 'revoked')
            return { ok: false, code: e.revoked_reason === 'rebound' ? 'endorsement-stale:rebound' : 'endorsement-stale:revoked' };
        if (e.status === 'superseded')
            return { ok: false, code: 'endorsement-stale:superseded' };
        const exp = parseIso(e.expires_at);
        if (e.status === 'expired' || exp === undefined || now >= exp)
            return { ok: false, code: 'endorsement-stale:expired' };
        if (e.status !== 'active')
            return { ok: false, code: 'endorsement-stale:revoked' };
        if (e.serial < maxAll)
            return { ok: false, code: 'endorsement-stale:old-serial' };
        return { ok: true, e };
    }
    private async decide(s: LaneState, meta: LaneMeta, raw: RawEntry, manifest: Manifest, commit: LaneCommit, laneDir: string): Promise<Decision> {
        const now = this.clock();
        const parsed = parseHeader(raw.headerBytes);
        if (!parsed.ok)
            return { outcome: 'refused', code: parsed.code, detail: parsed.detail };
        const h = parsed.header;
        if (h.seq !== manifest.seq || h.body_sha256 !== manifest.body_sha256)
            return { outcome: 'refused', code: 'lane-fork', halt: true, detail: 'header disagrees with manifest' };
        const claim = h.tier_claim as Tier;
        let tier: Tier = 'T0';
        let epoch: number | undefined = undefined;
        const refuse = (code: AuditCode, detail?: string): Decision => ({
            outcome: 'refused',
            code,
            epoch,
            tier,
            header: h,
            detail,
            signals: tierRank(claim) > tierRank(tier) ? ['tier-claim-exceeds'] : undefined,
        });
        if (!bodyTypeAllowed(h.body_type))
            return refuse('body-type-unknown');
        const signerFpr = sigFpr(raw.manifestSig) ?? '';
        epoch = this.o.register.epoch();
        const records = this.o.register.endorsementsFor(h.from_domain, h.from_agent);
        const forAgent = records.filter((r) => r.subject.agent_id === h.from_agent && r.subject_domain === h.from_domain);
        const pinned = forAgent.length ? forAgent.reduce((a, b) => (b.serial > a.serial ? b : a)).accept_set : undefined;
        const v = versionGate(h, this.o.host, pinned);
        if (!v.ok)
            return refuse('version-unsupported', v.detail);
        if (h.from_domain !== meta.from_domain || h.from_agent !== meta.from_agent)
            return refuse('binding-mismatch', 'header is not the lane owner');
        const pairs = boundPairsOf(this.o.register, h.from_domain, h.from_agent);
        if (pairs.length === 0)
            return refuse('denied-unbound');
        const login = commit.commit.login;
        const commitKeyFpr = sigFpr(commit.sig) ?? '';
        const sigsOk = verifyCanonical(manifest, raw.manifestSig) && verifyCanonical(commit.commit, commit.sig);
        const listedNow = (await this.o.keySource.listKeys(login)).map((k) => fingerprint(k));
        const pair = pairs.find((p) => p.mesh_key_fpr === signerFpr && p.github_login === login && p.listed_key_fprs.includes(commitKeyFpr) && listedNow.includes(commitKeyFpr));
        if (!sigsOk || !pair)
            return refuse('binding-mismatch');
        tier = 'T1';
        const ev = this.endorsementVerdict(records, h.from_domain, h.from_agent, signerFpr, login, now);
        if (!ev.ok)
            return refuse(ev.code);
        const e = ev.e;
        const toAgent = h.to_agent ?? meta.to_agent;
        if (h.to_domain !== this.o.domain || toAgent !== this.o.agent_id || e.counterparty.domain !== this.o.domain || e.counterparty.agent_id !== this.o.agent_id) {
            return refuse('denied-counterparty');
        }
        if (!classKnown(h.action_class))
            return refuse('class-unknown');
        if (!e.action_classes.includes(h.action_class))
            return refuse('class-not-endorsed');
        const paired = CLASS_BODY_PAIRS[h.body_type];
        if ((paired !== undefined && paired !== h.action_class) || (h.action_class === 'propose' && h.body_type !== 'mesh.proposal') || (h.action_class === 'leg' && h.body_type !== 'mesh.leg')) {
            return refuse('class-body-mismatch');
        }
        tier = 'T2';
        const att = this.o.attestations.resolve({ issuer_domain: h.from_domain, subject: e.subject, counterparty: { domain: this.o.domain, agent_id: this.o.agent_id }, action_class: h.action_class }, now);
        if (att.ok)
            tier = 'T3';
        if (T3_CLASSES.includes(h.action_class as 'propose') && !att.ok)
            return refuse(att.code);
        if (tierRank(claim) > tierRank(tier))
            return { ...refuse('tier-claim-exceeds'), signals: ['tier-claim-exceeds'] };
        const x = expiryGate(h, now);
        if (!x.ok)
            return refuse(x.code);
        if (s.seen_msg_ids.includes(h.msg_id))
            return refuse('replay');
        if (s.seen_idem_keys.includes(h.idem_key))
            return refuse('duplicate');
        const body = readMaybe(path.join(laneDir, manifest.body_path)) ?? Buffer.alloc(0);
        if (h.action_class === 'propose' || h.action_class === 'leg') {
            if (!this.o.classHandler)
                return refuse(h.action_class === 'propose' ? 'proposal-invalid' : 'leg-invalid', 'no rule-of-two book');
            const r = this.o.classHandler.handle({ action_class: h.action_class, header: h, body, now });
            if (!r.ok)
                return refuse(r.code);
        }
        return { outcome: 'admitted', code: 'admitted', tier, header: h, body, epoch };
    }
    represent(laneDir: string, seq: number): {
        code: AuditCode;
        corr_id: string;
    } | undefined {
        const meta = readLaneMeta(laneDir);
        if (!meta)
            return undefined;
        const s = this.loadState(meta.lane_id);
        if (!s || seq > s.hwm)
            return undefined;
        const bytes = readRawEntry(laneDir, seq).manifestBytes;
        const mh = bytes ? sha256Hex(bytes) : null;
        const known = s.manifest_hashes[String(seq)];
        if (known === undefined)
            return undefined;
        if (mh !== known) {
            this.halt(s, 'lane-fork', seq, mh, 'seq reuse with a different hash');
            return { code: 'lane-fork', corr_id: s.halt_corr_id ?? '' };
        }
        return { code: 'replay', corr_id: this.audit({ code: 'replay', lane_id: s.lane_id, seq, manifest_hash: mh }) };
    }
    async resume(laneDir: string, sc: SignedCheckpoint): Promise<ResumeResult> {
        const now = this.clock();
        const no = (reason: string): ResumeResult => ({ ok: false, reason });
        const meta = readLaneMeta(laneDir);
        if (!meta || !this.gateOpen(meta))
            return no('gate closed');
        const s = this.loadState(meta.lane_id);
        if (!s)
            return no('unknown lane');
        if (s.status === 'open')
            return no('lane is not halted');
        if (!isRecord(sc) || !isRecord(sc.checkpoint))
            return no('malformed checkpoint');
        const cp = sc.checkpoint;
        if (cp.lane_id !== meta.lane_id || !Number.isInteger(cp.seq) || typeof cp.manifest_hash !== 'string' || typeof cp.reason !== 'string' || Object.keys(cp).length !== 4)
            return no('malformed checkpoint');
        const meshFpr = sigFpr(sc.mesh_sig);
        if (!meshFpr || !verifyCanonical(cp, sc.mesh_sig))
            return no('mesh signature');
        const pin = this.o.pins.registrarKey(meta.from_domain);
        if (!pin || sigFpr(sc.registrar_sig) !== pin.fpr || !verifyCanonical({ checkpoint: cp, mesh_sig: sc.mesh_sig }, sc.registrar_sig))
            return no('registrar countersignature');
        const c = readCommit(laneDir, cp.seq);
        if (!c || commitId(c.commit) !== c.commit_id || c.commit.manifest_hash !== cp.manifest_hash || !verifyCanonical(c.commit, c.sig))
            return no('checkpoint commit');
        const records = this.o.register.endorsementsFor(meta.from_domain, meta.from_agent);
        const ev = this.endorsementVerdict(records, meta.from_domain, meta.from_agent, meshFpr, c.commit.login, now);
        if (!ev.ok)
            return no('endorsement not current');
        const listedNow = (await this.o.keySource.listKeys(c.commit.login)).map((k) => fingerprint(k));
        const pairs = boundPairsOf(this.o.register, meta.from_domain, meta.from_agent);
        const cfpr = sigFpr(c.sig) ?? '';
        if (!pairs.some((p) => p.mesh_key_fpr === meshFpr && p.github_login === c.commit.login && p.listed_key_fprs.includes(cfpr)) || !listedNow.includes(cfpr))
            return no('binding');
        const cph = checkpointHash(cp);
        const ap = this.o.approvals.approvalFor({ domain: this.o.domain, lane_id: meta.lane_id, checkpoint_hash: cph });
        const apAt = parseIso(ap?.approved_at);
        const apExp = parseIso(ap?.expires_at);
        if (!ap || ap.domain !== this.o.domain || ap.lane_id !== meta.lane_id || ap.checkpoint_hash !== cph || ap.revoked === true || apAt === undefined || apExp === undefined || apAt > now || now >= apExp) {
            return no('no current principal approval for this side');
        }
        if (cp.seq < s.hwm)
            return no('checkpoint behind the high-water mark');
        if (cp.seq === s.hwm && s.manifest_hashes[String(cp.seq)] !== cp.manifest_hash)
            return no('checkpoint contradicts the chain');
        const skipped: number[] = [];
        for (let q = s.hwm + 1; q <= cp.seq; q++) {
            skipped.push(q);
            const bytes = readRawEntry(laneDir, q).manifestBytes;
            this.audit({ code: 'gap-skipped', lane_id: s.lane_id, seq: q, manifest_hash: bytes ? sha256Hex(bytes) : undefined });
        }
        s.manifest_hashes[String(cp.seq)] = cp.manifest_hash;
        s.commit_ids[String(cp.seq)] = c.commit_id;
        s.hwm = cp.seq;
        s.last_head = { seq: cp.seq, commit_id: c.commit_id };
        s.held = {};
        s.status = 'open';
        s.halt_corr_id = undefined;
        s.last_checkpoint = { seq: cp.seq, manifest_hash: cp.manifest_hash, checkpoint_hash: cph, approval_id: ap.approval_id, at: iso(now) };
        this.persist(s);
        return { ok: true, skipped };
    }
    charterExit(): Record<string, unknown> {
        if (!this.o.gate.exited())
            throw new Error('The charter has not been exited.');
        const file = path.join(this.o.stateDir, 'retention.json');
        const existing = readJsonMaybe(file);
        if (isRecord(existing))
            return existing;
        const now = this.clock();
        const lanesDir = path.join(this.o.stateDir, 'lanes');
        const lanes = (() => {
            try {
                return readdir(lanesDir);
            }
            catch {
                return [];
            }
        })()
            .map((n) => this.loadState(n.replace(/\.json$/, '')))
            .filter((s): s is LaneState => s !== undefined)
            .map((s) => ({ lane_id: s.lane_id, hwm: s.hwm, last_manifest_hash: s.manifest_hashes[String(s.hwm)] ?? null, admitted: s.admitted.length, status: s.status }));
        const receipt = {
            retention_id: ulid(now),
            domain: this.o.domain,
            agent_id: this.o.agent_id,
            exited_at: iso(now),
            lanes,
            audit_records: this.o.audit.all().length,
            new_admission: 'blocked',
        };
        writeAtomic(file, canonicalize(receipt));
        return receipt;
    }
}
