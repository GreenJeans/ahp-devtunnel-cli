// VENDORED, DO NOT EDIT. Upstream xdev/envelope.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import { ACTION_CLASSES, BODY_TYPES, CLOCK_SKEW_MS, EXPIRY_CAP_MS, TIERS, type AuditCode } from './codes.js';
import type { AcceptSet, HostVersion } from './authority.js';
import { isRecord, parseIso } from './fs-util.js';
import type { OuterHeader } from './lane.js';
import { isUlid } from './ulid.js';
const REQUIRED = ['mesh_v', 'proto', 'msg_id', 'idem_key', 'from_agent', 'from_domain', 'to_domain', 'action_class', 'body_type', 'tier_claim', 'seq', 'created_at', 'expires_at', 'body_sha256', 'receipt_hwm'] as const;
export const HEADER_FIELDS: readonly string[] = [...REQUIRED, 'to_agent'];
const VERSION_RE = /^\d{1,6}(\.\d{1,6}){0,3}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;
export type HeaderParse = {
    ok: true;
    header: OuterHeader;
} | {
    ok: false;
    code: AuditCode;
    detail: string;
};
export function parseHeader(bytes: Buffer | undefined): HeaderParse {
    const bad = (detail: string): HeaderParse => ({ ok: false, code: 'header-malformed', detail });
    if (!bytes)
        return bad('absent');
    let h: unknown;
    try {
        h = JSON.parse(bytes.toString('utf8'));
    }
    catch {
        return bad('not JSON');
    }
    if (!isRecord(h))
        return bad('not an object');
    for (const k of Object.keys(h))
        if (!HEADER_FIELDS.includes(k))
            return bad(`unknown field ${k}`);
    for (const k of REQUIRED)
        if (!(k in h))
            return bad(`missing ${k}`);
    const str = (k: string): boolean => typeof h[k] === 'string' && ID_RE.test(h[k] as string);
    if (!['idem_key', 'from_agent', 'from_domain', 'to_domain', 'action_class', 'body_type', 'tier_claim'].every(str))
        return bad('string field');
    if (h.to_agent !== undefined && !str('to_agent'))
        return bad('to_agent');
    if (!isUlid(h.msg_id))
        return bad('msg_id');
    if (typeof h.mesh_v !== 'string' || !VERSION_RE.test(h.mesh_v))
        return bad('mesh_v');
    const p = h.proto;
    if (!isRecord(p) || Object.keys(p).sort().join(',') !== 'ahp_v,ext')
        return bad('proto');
    if (typeof p.ahp_v !== 'string' || !VERSION_RE.test(p.ahp_v))
        return bad('proto.ahp_v');
    if (!Array.isArray(p.ext) || !p.ext.every((e) => typeof e === 'string' && ID_RE.test(e)))
        return bad('proto.ext');
    if (!Number.isInteger(h.seq) || (h.seq as number) < 1)
        return bad('seq');
    if (!Number.isInteger(h.receipt_hwm) || (h.receipt_hwm as number) < 0)
        return bad('receipt_hwm');
    if (parseIso(h.created_at) === undefined)
        return bad('created_at');
    if (parseIso(h.expires_at) === undefined)
        return bad('expires_at');
    if (typeof h.body_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(h.body_sha256))
        return bad('body_sha256');
    if (!(TIERS as readonly string[]).includes(h.tier_claim as string))
        return bad('tier_claim');
    return { ok: true, header: h as unknown as OuterHeader };
}
export const bodyTypeAllowed = (t: string): boolean => (BODY_TYPES as readonly string[]).includes(t);
export const classKnown = (c: string): boolean => (ACTION_CLASSES as readonly string[]).includes(c);
export function compareVersions(a: string, b: string): number {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (d !== 0)
            return d < 0 ? -1 : 1;
    }
    return 0;
}
export function versionGate(h: OuterHeader, host: HostVersion, pinned: AcceptSet | undefined): {
    ok: true;
} | {
    ok: false;
    detail: string;
} {
    if (!pinned)
        return { ok: false, detail: 'no pinned accept-set' };
    if (![pinned.mesh_v_min, pinned.ahp_v_min, host.mesh_v, host.ahp_v].every((v) => typeof v === 'string' && VERSION_RE.test(v)))
        return { ok: false, detail: 'unreadable version' };
    if (compareVersions(h.mesh_v, pinned.mesh_v_min) < 0)
        return { ok: false, detail: 'mesh_v below pinned floor' };
    if (compareVersions(h.proto.ahp_v, pinned.ahp_v_min) < 0)
        return { ok: false, detail: 'ahp_v below pinned floor' };
    if (compareVersions(h.mesh_v, host.mesh_v) > 0)
        return { ok: false, detail: 'mesh_v above host' };
    if (compareVersions(h.proto.ahp_v, host.ahp_v) > 0)
        return { ok: false, detail: 'ahp_v above host' };
    for (const e of h.proto.ext) {
        if (!pinned.ext.includes(e))
            return { ok: false, detail: 'extension outside pinned set' };
        if (!host.ext.includes(e))
            return { ok: false, detail: 'extension outside host set' };
    }
    return { ok: true };
}
export function expiryGate(h: OuterHeader, now: number): {
    ok: true;
} | {
    ok: false;
    code: AuditCode;
} {
    const created = parseIso(h.created_at);
    const expires = parseIso(h.expires_at);
    const cap = (EXPIRY_CAP_MS as Record<string, number>)[h.action_class];
    if (created === undefined || expires === undefined || cap === undefined)
        return { ok: false, code: 'expired' };
    if (created > now + CLOCK_SKEW_MS)
        return { ok: false, code: 'clock-skew' };
    if (expires <= created || expires - created > cap)
        return { ok: false, code: 'expiry-cap-exceeded' };
    if (now >= expires)
        return { ok: false, code: 'expired' };
    return { ok: true };
}
