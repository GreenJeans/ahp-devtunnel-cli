// VENDORED, DO NOT EDIT. Upstream xdev/attestation.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import path from 'node:path';
import { canonicalize } from '../canonical.js';
import { ATTESTATION_MAX_TTL_MS, CLOCK_SKEW_MS, type AuditCode } from './codes.js';
import type { AcceptSet, CharterPins, Subject } from './authority.js';
import { isRecord, parseIso, readJsonMaybe, writeAtomic } from './fs-util.js';
import { isDetachedSig, sigFpr, verifyCanonical, type DetachedSig } from './keys.js';
export interface Attestation {
    attestation_id: string;
    issuer_domain: string;
    registrar_key_fpr: string;
    endorsement_id: string;
    endorsement_serial: number;
    subject: Subject;
    counterparty: {
        domain: string;
        agent_id: string;
    };
    action_classes: string[];
    accept_set: AcceptSet;
    issued_at: string;
    expires_at: string;
}
export const ATTESTATION_FIELDS = ['accept_set', 'action_classes', 'attestation_id', 'counterparty', 'endorsement_id', 'endorsement_serial', 'expires_at', 'issued_at', 'issuer_domain', 'registrar_key_fpr', 'subject'] as const;
export interface SignedAttestation {
    attestation: Attestation;
    sig: DetachedSig;
}
export interface Revocation {
    revocation_id: string;
    issuer_domain: string;
    endorsement_id: string;
    endorsement_serial: number;
    revoked_at: string;
    reason: string;
}
export interface SignedRevocation {
    revocation: Revocation;
    sig: DetachedSig;
}
export interface AttestationQuery {
    issuer_domain: string;
    subject: Omit<Subject, 'github_login'> & {
        github_login?: string;
    };
    counterparty: {
        domain: string;
        agent_id: string;
    };
    action_class: string;
}
function wellFormed(a: unknown): a is Attestation {
    if (!isRecord(a))
        return false;
    if (Object.keys(a).sort().join(',') !== ATTESTATION_FIELDS.join(','))
        return false;
    const s = a.subject;
    const c = a.counterparty;
    return (['attestation_id', 'issuer_domain', 'registrar_key_fpr', 'endorsement_id', 'issued_at', 'expires_at'].every((k) => typeof a[k] === 'string') &&
        Number.isInteger(a.endorsement_serial) &&
        isRecord(s) && typeof s.agent_id === 'string' && typeof s.mesh_key_fpr === 'string' && typeof s.github_login === 'string' &&
        isRecord(c) && typeof c.domain === 'string' && typeof c.agent_id === 'string' &&
        Array.isArray(a.action_classes) && a.action_classes.every((x) => typeof x === 'string') &&
        isRecord(a.accept_set));
}
interface BookState {
    attestations: SignedAttestation[];
    newest: Record<string, number>;
    revocations: Revocation[];
}
export class AttestationBook {
    private readonly file: string | undefined;
    private readonly pins: CharterPins;
    private state: BookState;
    constructor(pins: CharterPins, dir?: string) {
        this.pins = pins;
        this.file = dir ? path.join(dir, 'attestations.json') : undefined;
        const loaded = this.file ? readJsonMaybe(this.file) : undefined;
        this.state = isRecord(loaded) && Array.isArray(loaded.attestations) && isRecord(loaded.newest) && Array.isArray(loaded.revocations)
            ? (loaded as unknown as BookState)
            : { attestations: [], newest: {}, revocations: [] };
    }
    private persist(): void {
        if (this.file)
            writeAtomic(this.file, canonicalize(this.state as unknown as Record<string, unknown>));
    }
    ingest(sa: unknown): boolean {
        if (!isRecord(sa) || !wellFormed(sa.attestation) || !isDetachedSig(sa.sig))
            return false;
        const a = sa.attestation;
        this.state.attestations.push({ attestation: a, sig: sa.sig });
        const pin = this.pins.registrarKey(a.issuer_domain);
        if (pin && a.registrar_key_fpr === pin.fpr && sigFpr(sa.sig) === pin.fpr && verifyCanonical(a, sa.sig) && a.endorsement_serial > this.newestSerial(a.issuer_domain)) {
            this.state.newest[a.issuer_domain] = a.endorsement_serial;
        }
        this.persist();
        return true;
    }
    ingestRevocation(sr: unknown): boolean {
        if (!isRecord(sr) || !isRecord(sr.revocation) || !isDetachedSig(sr.sig))
            return false;
        const r = sr.revocation as unknown as Revocation;
        if (typeof r.issuer_domain !== 'string' || typeof r.endorsement_id !== 'string' || !Number.isInteger(r.endorsement_serial))
            return false;
        const pin = this.pins.registrarKey(r.issuer_domain);
        if (!pin || sigFpr(sr.sig) !== pin.fpr || !verifyCanonical(r, sr.sig))
            return false;
        this.state.revocations.push(r);
        this.persist();
        return true;
    }
    newestSerial(issuer: string): number {
        return this.state.newest[issuer] ?? 0;
    }
    check(sa: SignedAttestation, q: AttestationQuery, now: number): {
        ok: true;
    } | {
        ok: false;
        code: AuditCode;
    } {
        const a = sa.attestation;
        const pin = this.pins.registrarKey(a.issuer_domain);
        if (!pin || a.registrar_key_fpr !== pin.fpr || sigFpr(sa.sig) !== pin.fpr)
            return { ok: false, code: 'denied-attestation-unpinned' };
        if (!verifyCanonical(a, sa.sig))
            return { ok: false, code: 'denied-attestation-signature' };
        if (a.issuer_domain !== q.issuer_domain ||
            a.subject.agent_id !== q.subject.agent_id ||
            a.subject.mesh_key_fpr !== q.subject.mesh_key_fpr ||
            (q.subject.github_login !== undefined && a.subject.github_login !== q.subject.github_login) ||
            a.counterparty.domain !== q.counterparty.domain ||
            a.counterparty.agent_id !== q.counterparty.agent_id)
            return { ok: false, code: 'denied-attestation-mismatch' };
        if (!a.action_classes.includes(q.action_class))
            return { ok: false, code: 'denied-attestation-class' };
        const issued = parseIso(a.issued_at);
        const expires = parseIso(a.expires_at);
        if (issued === undefined || expires === undefined || issued > now + CLOCK_SKEW_MS || expires <= issued || expires - issued > ATTESTATION_MAX_TTL_MS || now >= expires) {
            return { ok: false, code: 'denied-attestation-expired' };
        }
        if (a.endorsement_serial < this.newestSerial(a.issuer_domain))
            return { ok: false, code: 'denied-attestation-serial' };
        if (this.state.revocations.some((r) => r.issuer_domain === a.issuer_domain && r.endorsement_id === a.endorsement_id && r.endorsement_serial >= a.endorsement_serial)) {
            return { ok: false, code: 'denied-attestation-revoked' };
        }
        return { ok: true };
    }
    resolve(q: AttestationQuery, now: number): {
        ok: true;
        attestation: Attestation;
    } | {
        ok: false;
        code: AuditCode;
    } {
        const cands = this.state.attestations
            .filter((s) => s.attestation.issuer_domain === q.issuer_domain && s.attestation.subject.agent_id === q.subject.agent_id)
            .sort((x, y) => (parseIso(y.attestation.issued_at) ?? 0) - (parseIso(x.attestation.issued_at) ?? 0));
        let first: AuditCode | undefined;
        for (const c of cands) {
            const r = this.check(c, q, now);
            if (r.ok) {
                if (c.attestation.endorsement_serial > this.newestSerial(q.issuer_domain)) {
                    this.state.newest[q.issuer_domain] = c.attestation.endorsement_serial;
                    this.persist();
                }
                return { ok: true, attestation: c.attestation };
            }
            first ??= r.code;
        }
        return { ok: false, code: first ?? 'denied-attestation-missing' };
    }
}
