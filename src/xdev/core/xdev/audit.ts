// VENDORED, DO NOT EDIT. Upstream xdev/audit.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import fs from 'node:fs';
import path from 'node:path';
import { canonicalize } from '../canonical.js';
import type { AuditCode, Tier } from './codes.js';
import { assertSafeId, isRecord, readJsonMaybe, writeNew } from './fs-util.js';
export interface AuditRecord {
    corr_id: string;
    code: AuditCode;
    at: string;
    lane_id?: string;
    seq?: number;
    msg_id?: string;
    manifest_hash?: string;
    computed_tier?: Tier;
    register_epoch?: number;
    detail?: string;
    signals?: string[];
}
export class AuditStore {
    readonly dir: string;
    constructor(dir: string) {
        this.dir = path.resolve(dir);
        fs.mkdirSync(this.dir, { recursive: true });
    }
    record(r: AuditRecord): void {
        assertSafeId(r.corr_id, 'corr_id');
        const clean = Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));
        writeNew(path.join(this.dir, `${r.corr_id}.json`), canonicalize(clean));
    }
    get(corrId: string): AuditRecord | undefined {
        if (!/^[0-9A-Z]{26}$/.test(corrId))
            return undefined;
        const r = readJsonMaybe(path.join(this.dir, `${corrId}.json`));
        return isRecord(r) ? (r as unknown as AuditRecord) : undefined;
    }
    all(): AuditRecord[] {
        let names: string[] = [];
        try {
            names = fs.readdirSync(this.dir).filter((n) => n.endsWith('.json'));
        }
        catch {
            return [];
        }
        return names.sort().map((n) => this.get(n.slice(0, -5))).filter((r): r is AuditRecord => r !== undefined);
    }
}
