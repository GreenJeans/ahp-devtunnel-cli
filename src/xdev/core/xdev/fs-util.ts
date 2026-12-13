// VENDORED, DO NOT EDIT. Upstream xdev/fs-util.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
export function writeAtomic(file: string, data: string | Buffer): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, data);
    try {
        fs.renameSync(tmp, file);
    }
    catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
    }
}
export function writeNew(file: string, data: string | Buffer): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { flag: 'wx' });
}
export function readMaybe(file: string): Buffer | undefined {
    try {
        return fs.readFileSync(file);
    }
    catch {
        return undefined;
    }
}
export function readJsonMaybe(file: string): unknown {
    const b = readMaybe(file);
    if (b === undefined)
        return undefined;
    try {
        return JSON.parse(b.toString('utf8')) as unknown;
    }
    catch {
        return undefined;
    }
}
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function assertSafeId(id: string, what: string): void {
    if (!SAFE_ID.test(id) || id.includes('..'))
        throw new Error(`Unsafe ${what}: ${JSON.stringify(id)}`);
}
export const iso = (ms: number): string => new Date(ms).toISOString();
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
export function parseIso(v: unknown): number | undefined {
    if (typeof v !== 'string' || !ISO_RE.test(v))
        return undefined;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : undefined;
}
export const seqName = (seq: number): string => String(seq).padStart(8, '0');
