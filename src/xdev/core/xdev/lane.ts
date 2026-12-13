// VENDORED, DO NOT EDIT. Upstream xdev/lane.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import fs from 'node:fs';
import path from 'node:path';
import { canonicalize } from '../canonical.js';
import { gateRecordMatches, type GateRecords } from './authority.js';
import { sha256Hex, signCanonical, type DetachedSig, type KeyPair } from './keys.js';
import { assertSafeId, iso, isRecord, readJsonMaybe, readMaybe, seqName, writeAtomic, writeNew } from './fs-util.js';
import { ulid } from './ulid.js';
export interface Manifest {
    lane_id: string;
    seq: number;
    prev_manifest_hash: string | null;
    header_hash: string;
    body_path: string;
    body_sha256: string;
    created_at: string;
}
export const MANIFEST_FIELDS = ['body_path', 'body_sha256', 'created_at', 'header_hash', 'lane_id', 'prev_manifest_hash', 'seq'] as const;
export interface OuterHeader {
    mesh_v: string;
    proto: {
        ahp_v: string;
        ext: string[];
    };
    msg_id: string;
    idem_key: string;
    from_agent: string;
    from_domain: string;
    to_domain: string;
    to_agent?: string;
    action_class: string;
    body_type: string;
    tier_claim: string;
    seq: number;
    created_at: string;
    expires_at: string;
    body_sha256: string;
    receipt_hwm: number;
}
export interface CommitBody {
    lane_id: string;
    seq: number;
    manifest_hash: string;
    parent: string | null;
    login: string;
}
export interface LaneCommit {
    commit: CommitBody;
    commit_id: string;
    sig: DetachedSig;
}
export interface LaneMeta {
    lane_id: string;
    from_domain: string;
    from_agent: string;
    to_domain: string;
    to_agent: string;
    classes: string[];
    created_at: string;
}
export interface Checkpoint {
    lane_id: string;
    seq: number;
    manifest_hash: string;
    reason: string;
}
export interface SignedCheckpoint {
    checkpoint: Checkpoint;
    mesh_sig: DetachedSig;
    registrar_sig: DetachedSig;
}
export interface SenderKeys {
    mesh: KeyPair;
    github: {
        login: string;
        key: KeyPair;
    };
}
export class CharterGateClosedError extends Error {
    readonly stage: 'lane-creation' | 'emission';
    constructor(stage: 'lane-creation' | 'emission', message: string) {
        super(message);
        this.name = 'CharterGateClosedError';
        this.stage = stage;
    }
}
export const manifestHash = (m: Manifest): string => sha256Hex(canonicalize(m));
export const headerHash = (h: unknown): string => sha256Hex(canonicalize(h));
export const commitId = (c: CommitBody): string => sha256Hex(canonicalize(c));
export const checkpointHash = (c: Checkpoint): string => sha256Hex(canonicalize(c));
export const bodyPathFor = (seq: number): string => `bodies/${seqName(seq)}.body`;
export const entryDir = (laneDir: string, seq: number): string => path.join(laneDir, 'entries', seqName(seq));
export function readLaneMeta(laneDir: string): LaneMeta | undefined {
    const m = readJsonMaybe(path.join(laneDir, 'lane.json'));
    if (!isRecord(m))
        return undefined;
    const strs = ['lane_id', 'from_domain', 'from_agent', 'to_domain', 'to_agent', 'created_at'];
    if (!strs.every((k) => typeof m[k] === 'string'))
        return undefined;
    if (!Array.isArray(m.classes) || !m.classes.every((c) => typeof c === 'string'))
        return undefined;
    return m as unknown as LaneMeta;
}
export function readHead(laneDir: string): {
    seq: number;
    commit_id: string;
} | undefined {
    const h = readJsonMaybe(path.join(laneDir, 'HEAD'));
    if (!isRecord(h) || !Number.isInteger(h.seq) || typeof h.commit_id !== 'string')
        return undefined;
    return { seq: h.seq as number, commit_id: h.commit_id };
}
export function readCommit(laneDir: string, seq: number): LaneCommit | undefined {
    const c = readJsonMaybe(path.join(entryDir(laneDir, seq), 'commit.json'));
    if (!isRecord(c) || !isRecord(c.commit) || typeof c.commit_id !== 'string' || !isRecord(c.sig))
        return undefined;
    return c as unknown as LaneCommit;
}
export interface RawEntry {
    present: boolean;
    manifestBytes?: Buffer;
    manifestSig?: unknown;
    headerBytes?: Buffer;
    commit?: LaneCommit;
    hasCommitFile: boolean;
}
export function readRawEntry(laneDir: string, seq: number): RawEntry {
    const dir = entryDir(laneDir, seq);
    const manifestBytes = readMaybe(path.join(dir, 'manifest.json'));
    return {
        present: manifestBytes !== undefined,
        manifestBytes,
        manifestSig: readJsonMaybe(path.join(dir, 'manifest.sig.json')),
        headerBytes: readMaybe(path.join(dir, 'header.json')),
        commit: readCommit(laneDir, seq),
        hasCommitFile: fs.existsSync(path.join(dir, 'commit.json')),
    };
}
export function listEntrySeqs(laneDir: string): number[] {
    let names: string[];
    try {
        names = fs.readdirSync(path.join(laneDir, 'entries'));
    }
    catch {
        return [];
    }
    return names.filter((n) => /^\d{8}$/.test(n)).map(Number).sort((a, b) => a - b);
}
export function readCheckpoint(laneDir: string, seq: number): SignedCheckpoint | undefined {
    const c = readJsonMaybe(path.join(laneDir, 'checkpoints', `${seqName(seq)}.json`));
    if (!isRecord(c) || !isRecord(c.checkpoint))
        return undefined;
    return c as unknown as SignedCheckpoint;
}
export function laneFiles(laneDir: string): string[] {
    const out: string[] = [];
    const walk = (d: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory())
                walk(p);
            else
                out.push(p);
        }
    };
    if (fs.existsSync(laneDir))
        walk(laneDir);
    return out.sort();
}
export interface LaneCreateOptions {
    root: string;
    lane_id: string;
    from_domain: string;
    from_agent: string;
    to_domain: string;
    to_agent: string;
    classes: string[];
    keys: SenderKeys;
    gate: GateRecords;
    clock?: () => number;
}
export interface AppendInput {
    action_class: string;
    body_type: string;
    body: Buffer;
    tier_claim: string;
    expires_at: string;
    mesh_v: string;
    proto: {
        ahp_v: string;
        ext: string[];
    };
    created_at?: string;
    msg_id?: string;
    idem_key?: string;
    receipt_hwm?: number;
}
export interface AppendResult {
    seq: number;
    manifest_hash: string;
    commit_id: string;
    header: Record<string, unknown>;
}
export class LaneWriter {
    readonly dir: string;
    readonly meta: LaneMeta;
    private readonly keys: SenderKeys;
    private readonly gate: GateRecords;
    private readonly clock: () => number;
    private constructor(dir: string, meta: LaneMeta, keys: SenderKeys, gate: GateRecords, clock: () => number) {
        this.dir = dir;
        this.meta = meta;
        this.keys = keys;
        this.gate = gate;
        this.clock = clock;
    }
    static create(o: LaneCreateOptions): LaneWriter {
        assertSafeId(o.lane_id, 'lane id');
        if (o.gate.exited())
            throw new CharterGateClosedError('lane-creation', 'Charter exited: no lane can be created.');
        if (o.classes.length === 0)
            throw new CharterGateClosedError('lane-creation', 'A lane declares at least one class.');
        for (const action_class of o.classes) {
            const q = { from_domain: o.from_domain, from_agent: o.from_agent, to_domain: o.to_domain, to_agent: o.to_agent, action_class };
            if (!gateRecordMatches(o.gate.recordFor(q), q))
                throw new CharterGateClosedError('lane-creation', 'Charter gate closed: no gate record for this pair and class.');
        }
        const clock = o.clock ?? Date.now;
        const dir = path.join(o.root, o.lane_id);
        const meta: LaneMeta = { lane_id: o.lane_id, from_domain: o.from_domain, from_agent: o.from_agent, to_domain: o.to_domain, to_agent: o.to_agent, classes: [...o.classes], created_at: iso(clock()) };
        writeNew(path.join(dir, 'lane.json'), canonicalize(meta));
        return new LaneWriter(dir, meta, o.keys, o.gate, clock);
    }
    static open(dir: string, keys: SenderKeys, gate: GateRecords, clock: () => number = Date.now): LaneWriter {
        const meta = readLaneMeta(dir);
        if (!meta)
            throw new Error(`Not a lane: ${dir}`);
        return new LaneWriter(dir, meta, keys, gate, clock);
    }
    private assertGate(action_class: string): void {
        if (this.gate.exited())
            throw new CharterGateClosedError('emission', 'Charter exited: no body is emitted.');
        const q = { from_domain: this.meta.from_domain, from_agent: this.meta.from_agent, to_domain: this.meta.to_domain, to_agent: this.meta.to_agent, action_class };
        if (!this.meta.classes.includes(action_class) || !gateRecordMatches(this.gate.recordFor(q), q)) {
            throw new CharterGateClosedError('emission', 'Charter gate closed for this pair and class.');
        }
    }
    tip(): {
        seq: number;
        manifest_hash: string | null;
        commit_id: string | null;
    } {
        const head = readHead(this.dir);
        if (!head)
            return { seq: 0, manifest_hash: null, commit_id: null };
        const c = readCommit(this.dir, head.seq);
        return { seq: head.seq, manifest_hash: c?.commit.manifest_hash ?? null, commit_id: head.commit_id };
    }
    append(input: AppendInput): AppendResult {
        const now = this.clock();
        const seq = this.tip().seq + 1;
        const header: OuterHeader = {
            mesh_v: input.mesh_v,
            proto: { ahp_v: input.proto.ahp_v, ext: [...input.proto.ext] },
            msg_id: input.msg_id ?? ulid(now),
            idem_key: input.idem_key ?? ulid(now),
            from_agent: this.meta.from_agent,
            from_domain: this.meta.from_domain,
            to_domain: this.meta.to_domain,
            to_agent: this.meta.to_agent,
            action_class: input.action_class,
            body_type: input.body_type,
            tier_claim: input.tier_claim,
            seq,
            created_at: input.created_at ?? iso(now),
            expires_at: input.expires_at,
            body_sha256: sha256Hex(input.body),
            receipt_hwm: input.receipt_hwm ?? 0,
        };
        return this.appendRaw({ header: header as unknown as Record<string, unknown>, body: input.body, action_class: input.action_class });
    }
    appendRaw(o: {
        header: Record<string, unknown>;
        body: Buffer;
        action_class: string;
        manifest?: Partial<Manifest>;
        parentOverride?: string | null;
    }): AppendResult {
        this.assertGate(o.action_class);
        const tip = this.tip();
        const seq = typeof o.manifest?.seq === 'number' ? o.manifest.seq : tip.seq + 1;
        const manifest: Manifest = {
            lane_id: this.meta.lane_id,
            seq,
            prev_manifest_hash: tip.manifest_hash,
            header_hash: headerHash(o.header),
            body_path: bodyPathFor(seq),
            body_sha256: sha256Hex(o.body),
            created_at: iso(this.clock()),
            ...o.manifest,
        };
        const mh = manifestHash(manifest);
        const commit: CommitBody = { lane_id: this.meta.lane_id, seq, manifest_hash: mh, parent: o.parentOverride !== undefined ? o.parentOverride : tip.commit_id, login: this.keys.github.login };
        const cid = commitId(commit);
        const dir = entryDir(this.dir, seq);
        writeNew(path.join(this.dir, bodyPathFor(seq)), o.body);
        writeNew(path.join(dir, 'header.json'), canonicalize(o.header));
        writeNew(path.join(dir, 'manifest.json'), canonicalize(manifest));
        writeNew(path.join(dir, 'manifest.sig.json'), canonicalize(signCanonical(this.keys.mesh, manifest)));
        const lc: LaneCommit = { commit, commit_id: cid, sig: signCanonical(this.keys.github.key, commit) };
        writeNew(path.join(dir, 'commit.json'), canonicalize(lc));
        writeAtomic(path.join(this.dir, 'HEAD'), canonicalize({ seq, commit_id: cid }));
        return { seq, manifest_hash: mh, commit_id: cid, header: o.header };
    }
    publishCheckpoint(seq: number, reason: string, registrar: KeyPair): SignedCheckpoint {
        const c = readCommit(this.dir, seq);
        if (!c)
            throw new Error(`No entry at seq ${seq}.`);
        const checkpoint: Checkpoint = { lane_id: this.meta.lane_id, seq, manifest_hash: c.commit.manifest_hash, reason };
        const mesh_sig = signCanonical(this.keys.mesh, checkpoint);
        const signed: SignedCheckpoint = { checkpoint, mesh_sig, registrar_sig: signCanonical(registrar, { checkpoint, mesh_sig }) };
        writeAtomic(path.join(this.dir, 'checkpoints', `${seqName(seq)}.json`), canonicalize(signed));
        return signed;
    }
}
export function writeLaneRecord(laneDir: string, name: string, kind: string, record: Record<string, unknown>, registrar: KeyPair): string {
    assertSafeId(name, 'record name');
    const file = path.join(laneDir, 'records', `${name}.json`);
    const signed = { kind, record, registrar_sig: signCanonical(registrar, { kind, record }) };
    writeNew(file, canonicalize(signed));
    return file;
}
export function readLaneRecord(laneDir: string, name: string): {
    kind: string;
    record: Record<string, unknown>;
    registrar_sig: DetachedSig;
} | undefined {
    const r = readJsonMaybe(path.join(laneDir, 'records', `${name}.json`));
    if (!isRecord(r) || typeof r.kind !== 'string' || !isRecord(r.record) || !isRecord(r.registrar_sig))
        return undefined;
    return r as unknown as {
        kind: string;
        record: Record<string, unknown>;
        registrar_sig: DetachedSig;
    };
}
