// VENDORED, DO NOT EDIT. Upstream xdev/ulid.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import { randomBytes } from 'node:crypto';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export function ulid(now: number = Date.now()): string {
    if (!Number.isInteger(now) || now < 0 || now > 0xffffffffffff)
        throw new RangeError('ULID time out of range.');
    let time = '';
    let t = now;
    for (let i = 0; i < 10; i++) {
        time = (CROCKFORD[t % 32] ?? '0') + time;
        t = Math.floor(t / 32);
    }
    const rnd = randomBytes(10);
    let bits = 0n;
    for (const b of rnd)
        bits = (bits << 8n) | BigInt(b);
    let rand = '';
    for (let i = 0; i < 16; i++) {
        rand = (CROCKFORD[Number(bits & 31n)] ?? '0') + rand;
        bits >>= 5n;
    }
    return time + rand;
}
export function isUlid(s: unknown): s is string {
    return typeof s === 'string' && ULID_RE.test(s);
}
