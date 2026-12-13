// VENDORED, DO NOT EDIT. Upstream xdev/keys.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { canonicalize } from '../canonical.js';
export interface KeyPair {
    publicKey: string;
    privateKey: KeyObject;
    fpr: string;
}
export interface DetachedSig {
    key: string;
    sig: string;
}
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
export const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
export function fingerprint(publicKeyB64: string): string {
    return `sha256:${sha256Hex(Buffer.from(publicKeyB64, 'base64'))}`;
}
function rawPublic(pub: KeyObject): string {
    const jwk = pub.export({ format: 'jwk' });
    if (typeof jwk.x !== 'string')
        throw new Error('Not an Ed25519 public key.');
    return Buffer.from(jwk.x, 'base64url').toString('base64');
}
function toPair(privateKey: KeyObject): KeyPair {
    const publicKey = rawPublic(createPublicKey(privateKey));
    return { publicKey, privateKey, fpr: fingerprint(publicKey) };
}
export function generateKeyPair(): KeyPair {
    return toPair(generateKeyPairSync('ed25519').privateKey);
}
export function keyPairFromSeed(seedHex: string): KeyPair {
    const seed = Buffer.from(seedHex, 'hex');
    if (seed.length !== 32)
        throw new RangeError('Seed must be 32 bytes.');
    return toPair(createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' }));
}
function publicKeyObject(publicKeyB64: string): KeyObject | undefined {
    try {
        const raw = Buffer.from(publicKeyB64, 'base64');
        if (raw.length !== 32)
            return undefined;
        return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
    }
    catch {
        return undefined;
    }
}
export function signBytes(kp: KeyPair, bytes: Buffer): DetachedSig {
    return { key: kp.publicKey, sig: sign(null, bytes, kp.privateKey).toString('base64') };
}
export function verifyBytes(bytes: Buffer, ds: unknown): boolean {
    if (!isDetachedSig(ds))
        return false;
    const pub = publicKeyObject(ds.key);
    if (!pub)
        return false;
    try {
        return verify(null, bytes, pub, Buffer.from(ds.sig, 'base64'));
    }
    catch {
        return false;
    }
}
export function signCanonical(kp: KeyPair, value: unknown): DetachedSig {
    return signBytes(kp, Buffer.from(canonicalize(value), 'utf8'));
}
export function verifyCanonical(value: unknown, ds: unknown): boolean {
    let bytes: Buffer;
    try {
        bytes = Buffer.from(canonicalize(value), 'utf8');
    }
    catch {
        return false;
    }
    return verifyBytes(bytes, ds);
}
export function isDetachedSig(v: unknown): v is DetachedSig {
    if (typeof v !== 'object' || v === null || Array.isArray(v))
        return false;
    const o = v as Record<string, unknown>;
    return typeof o.key === 'string' && typeof o.sig === 'string' && Object.keys(o).length === 2;
}
export function sigFpr(ds: unknown): string | undefined {
    return isDetachedSig(ds) ? fingerprint(ds.key) : undefined;
}
