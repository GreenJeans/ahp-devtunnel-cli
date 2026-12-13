// VENDORED, DO NOT EDIT. Upstream xdev/receipt.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import path from 'node:path';
import { canonicalize } from '../canonical.js';
import { EXPIRY_CAP_MS, OUTCOMES, type Outcome } from './codes.js';
import { isRecord, iso, readMaybe } from './fs-util.js';
import { listEntrySeqs, readRawEntry, type LaneWriter } from './lane.js';
import { isUlid } from './ulid.js';
export interface Receipt {
    msg_id: string | null;
    manifest_hash: string;
    outcome: Outcome;
    corr_id: string;
}
export const RECEIPT_FIELDS = ['corr_id', 'manifest_hash', 'msg_id', 'outcome'] as const;
export function makeReceipt(r: Receipt): Receipt {
    if (!(OUTCOMES as readonly string[]).includes(r.outcome))
        throw new Error('A receipt outcome is admitted or refused.');
    if (!isUlid(r.corr_id))
        throw new Error('A receipt corr_id is a ULID.');
    if (r.msg_id !== null && !isUlid(r.msg_id))
        throw new Error('A receipt msg_id is a ULID or null.');
    if (!/^[0-9a-f]{64}$/.test(r.manifest_hash))
        throw new Error('A receipt manifest_hash is a sha256.');
    return { msg_id: r.msg_id, manifest_hash: r.manifest_hash, outcome: r.outcome, corr_id: r.corr_id };
}
export function isReceipt(v: unknown): v is Receipt {
    return isRecord(v) && Object.keys(v).sort().join(',') === RECEIPT_FIELDS.join(',') && (OUTCOMES as readonly unknown[]).includes(v.outcome) && isUlid(v.corr_id);
}
export interface ReceiptWriter {
    write(r: Receipt): void;
    has(corrId: string): boolean;
}
export class LaneReceiptWriter implements ReceiptWriter {
    private readonly lane: LaneWriter;
    private readonly version: {
        mesh_v: string;
        proto: {
            ahp_v: string;
            ext: string[];
        };
    };
    private readonly clock: () => number;
    constructor(lane: LaneWriter, version: {
        mesh_v: string;
        proto: {
            ahp_v: string;
            ext: string[];
        };
    }, clock: () => number = Date.now) {
        this.lane = lane;
        this.version = version;
        this.clock = clock;
    }
    write(r: Receipt): void {
        const receipt = makeReceipt(r);
        const now = this.clock();
        this.lane.append({
            action_class: 'notify',
            body_type: 'mesh.receipt',
            body: Buffer.from(canonicalize(receipt), 'utf8'),
            tier_claim: 'T2',
            created_at: iso(now),
            expires_at: iso(now + EXPIRY_CAP_MS.notify),
            mesh_v: this.version.mesh_v,
            proto: this.version.proto,
        });
    }
    list(): Receipt[] {
        const out: Receipt[] = [];
        for (const seq of listEntrySeqs(this.lane.dir)) {
            const raw = readRawEntry(this.lane.dir, seq);
            let h: unknown;
            try {
                h = JSON.parse(raw.headerBytes?.toString('utf8') ?? 'null');
            }
            catch {
                continue;
            }
            if (!isRecord(h) || h.body_type !== 'mesh.receipt')
                continue;
            const body = readMaybe(path.join(this.lane.dir, 'bodies', `${String(seq).padStart(8, '0')}.body`));
            try {
                const r: unknown = JSON.parse(body?.toString('utf8') ?? 'null');
                if (isReceipt(r))
                    out.push(r);
            }
            catch {
            }
        }
        return out;
    }
    has(corrId: string): boolean {
        return this.list().some((r) => r.corr_id === corrId);
    }
}
