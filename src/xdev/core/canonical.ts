// VENDORED, DO NOT EDIT. Upstream canonical.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import { createHash } from 'node:crypto';
export class CanonicalError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CanonicalError';
    }
}
export type CanonicalMode = 'strict' | 'legacy';
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
export const hasLoneSurrogate = (s: string): boolean => LONE_SURROGATE.test(s);
function str(s: string, mode: CanonicalMode): string {
    if (mode === 'strict' && LONE_SURROGATE.test(s))
        throw new CanonicalError('A string holds a lone UTF-16 surrogate (not I-JSON).');
    return JSON.stringify(s);
}
function isPlainObject(v: object): boolean {
    const proto = Object.getPrototypeOf(v) as unknown;
    return proto === Object.prototype || proto === null;
}
function ser(v: unknown, mode: CanonicalMode, inArray: boolean): string | undefined {
    if (v === null)
        return 'null';
    switch (typeof v) {
        case 'boolean':
            return v ? 'true' : 'false';
        case 'string':
            return str(v, mode);
        case 'number':
            if (!Number.isFinite(v)) {
                if (mode === 'strict')
                    throw new CanonicalError('A number is not finite (NaN or Infinity is not JSON).');
                return 'null';
            }
            return JSON.stringify(v);
        case 'undefined':
            return inArray ? 'null' : undefined;
        case 'bigint':
            throw new CanonicalError('A bigint is not JSON.');
        case 'function':
        case 'symbol':
            if (mode === 'strict')
                throw new CanonicalError(`A ${typeof v} is not JSON.`);
            return 'null';
        default:
            break;
    }
    if (Array.isArray(v))
        return `[${v.map((x) => ser(x, mode, true) ?? 'null').join(',')}]`;
    const o = v as Record<string, unknown>;
    if (mode === 'strict' && (!isPlainObject(o) || typeof o.toJSON === 'function'))
        throw new CanonicalError('Only plain objects are JSON (a Date, Map or class instance is not).');
    const parts: string[] = [];
    for (const k of Object.keys(o).sort()) {
        const val = o[k];
        if (val === undefined)
            continue;
        const s = ser(val, mode, false);
        parts.push(`${str(k, mode)}:${s ?? 'null'}`);
    }
    return `{${parts.join(',')}}`;
}
export function canonicalize(value: unknown, mode: CanonicalMode = 'strict'): string {
    if (value === undefined) {
        if (mode === 'strict')
            throw new CanonicalError('undefined is not JSON.');
        return 'null';
    }
    return ser(value, mode, false) as string;
}
export function canonicalHash(value: unknown, mode: CanonicalMode = 'strict'): string {
    return createHash('sha256').update(canonicalize(value, mode), 'utf8').digest('hex');
}
