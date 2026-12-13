// VENDORED, DO NOT EDIT. Upstream xdev/rule-of-two.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import path from 'node:path';
import { canonicalize } from '../canonical.js';
import type { AttestationBook } from './attestation.js';
import type { LocalRegister, TicketVerifier } from './authority.js';
import { ACTION_CLASSES, CLOCK_SKEW_MS, PROPOSAL_MAX_TTL_MS, TICKET_LEG_CLASSES, type AuditCode } from './codes.js';
import { isRecord, iso, parseIso, readJsonMaybe, writeAtomic } from './fs-util.js';
import { isDetachedSig, sha256Hex, sigFpr, verifyCanonical, type DetachedSig, type KeyPair } from './keys.js';
import { readLaneRecord, writeLaneRecord } from './lane.js';
import type { ClassHandler } from './receiver.js';
import type { OuterHeader } from './lane.js';
export interface Proposal {
    proposal_id: string;
    proposal_version: number;
    proposal_hash: string;
    action: unknown;
    action_class: string;
    legs_required: string[];
    created_at: string;
    expires_at: string;
    idem_key: string;
}
export const PROPOSAL_FIELDS = ['action', 'action_class', 'created_at', 'expires_at', 'idem_key', 'legs_required', 'proposal_hash', 'proposal_id', 'proposal_version'] as const;
export interface Leg {
    proposal_hash: string;
    proposal_version: number;
    leg_domain: string;
    endorsement_id: string;
    endorsement_serial: number;
    signer?: {
        agent_id: string;
        mesh_key_fpr: string;
    };
    tyler_ticket_id?: string;
    signed_at: string;
}
export const LEG_FIELDS_AGENT = ['endorsement_id', 'endorsement_serial', 'leg_domain', 'proposal_hash', 'proposal_version', 'signed_at', 'signer'] as const;
export const LEG_FIELDS_TICKET = ['endorsement_id', 'endorsement_serial', 'leg_domain', 'proposal_hash', 'proposal_version', 'signed_at', 'tyler_ticket_id'] as const;
export interface SignedLeg {
    leg: Leg;
    sig?: DetachedSig;
}
export interface SettlementRecord {
    proposal_hash: string;
    proposal_version: number;
    leg_hashes: string[];
    settled_at: string;
}
export type ProposalStatus = 'open' | 'settled' | 'halted' | 'withdrawn' | 'expired';
interface Entry {
    proposal: Proposal;
    proposer_domain: string;
    status: ProposalStatus;
    legs: SignedLeg[];
    voided: {
        leg_hash: string;
        reason: string;
    }[];
    history: {
        proposal_hash: string;
        proposal_version: number;
    }[];
    halt_reason?: string;
    settlement?: SettlementRecord;
}
export type Verdict = {
    ok: true;
} | {
    ok: false;
    code: AuditCode;
};
export const proposalHash = (p: Omit<Proposal, 'proposal_hash'> | Proposal): string => {
    const rest = Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'proposal_hash'));
    return sha256Hex(canonicalize(rest));
};
export const legHash = (l: Leg): string => sha256Hex(canonicalize(l));
const settlementName = (hash: string, version: number): string => `settlement-${hash}-v${version}`;
const expiredName = (hash: string, version: number): string => `refused-expired-${hash}-v${version}`;
export interface ProposalBookOptions {
    domain: string;
    agent_id: string;
    counterpartyDomain: string;
    ticketDomain: string;
    register: LocalRegister;
    attestations: AttestationBook;
    tickets: TicketVerifier;
    ownLaneDir: string;
    registrar: KeyPair;
    stateDir?: string;
    clock?: () => number;
}
export class ProposalBook implements ClassHandler {
    private readonly o: ProposalBookOptions;
    private readonly clock: () => number;
    private readonly file: string | undefined;
    private entries: Record<string, Entry>;
    constructor(o: ProposalBookOptions) {
        this.o = o;
        this.clock = o.clock ?? Date.now;
        this.file = o.stateDir ? path.join(o.stateDir, 'proposals.json') : undefined;
        const loaded = this.file ? readJsonMaybe(this.file) : undefined;
        this.entries = isRecord(loaded) ? (loaded as unknown as Record<string, Entry>) : {};
    }
    private persist(): void {
        if (this.file)
            writeAtomic(this.file, canonicalize(this.entries as unknown as Record<string, unknown>));
    }
    status(proposalId: string): ProposalStatus | undefined {
        return this.entries[proposalId]?.status;
    }
    get(proposalId: string): Readonly<Entry> | undefined {
        return this.entries[proposalId];
    }
    validateProposal(p: unknown, now: number): Verdict {
        if (!isRecord(p) || Object.keys(p).sort().join(',') !== PROPOSAL_FIELDS.join(','))
            return { ok: false, code: 'proposal-invalid' };
        const q = p as unknown as Proposal;
        if (typeof q.proposal_id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(q.proposal_id))
            return { ok: false, code: 'proposal-invalid' };
        if (!Number.isInteger(q.proposal_version) || q.proposal_version < 1)
            return { ok: false, code: 'proposal-invalid' };
        if (typeof q.idem_key !== 'string' || q.idem_key.length === 0 || typeof q.action_class !== 'string')
            return { ok: false, code: 'proposal-invalid' };
        if (q.proposal_hash !== proposalHash(q))
            return { ok: false, code: 'proposal-invalid' };
        const need = [this.o.domain, this.o.counterpartyDomain].sort();
        if (!Array.isArray(q.legs_required) || q.legs_required.length !== 2 || [...q.legs_required].sort().join('\n') !== need.join('\n'))
            return { ok: false, code: 'proposal-invalid' };
        const c = parseIso(q.created_at);
        const x = parseIso(q.expires_at);
        if (c === undefined || x === undefined || x <= c || x - c > PROPOSAL_MAX_TTL_MS || c > now + CLOCK_SKEW_MS)
            return { ok: false, code: 'proposal-invalid' };
        if ((TICKET_LEG_CLASSES as readonly string[]).includes(q.action_class) || !(ACTION_CLASSES as readonly string[]).includes(q.action_class))
            return { ok: false, code: 'proposal-class-denied' };
        return { ok: true };
    }
    create(p: unknown, proposerDomain: string, now: number = this.clock()): Verdict {
        const v = this.validateProposal(p, now);
        if (!v.ok)
            return v;
        const q = p as Proposal;
        if (!q.legs_required.includes(proposerDomain))
            return { ok: false, code: 'proposal-invalid' };
        if (this.entries[q.proposal_id])
            return { ok: false, code: 'proposal-invalid' };
        if (now >= (parseIso(q.expires_at) ?? 0))
            return { ok: false, code: 'proposal-not-open' };
        this.entries[q.proposal_id] = { proposal: q, proposer_domain: proposerDomain, status: 'open', legs: [], voided: [], history: [{ proposal_hash: q.proposal_hash, proposal_version: q.proposal_version }] };
        this.persist();
        return { ok: true };
    }
    amend(p: unknown, byDomain: string, now: number = this.clock()): Verdict {
        const v = this.validateProposal(p, now);
        if (!v.ok)
            return v;
        const q = p as Proposal;
        const e = this.entries[q.proposal_id];
        if (!e)
            return { ok: false, code: 'proposal-invalid' };
        if (e.status !== 'open')
            return { ok: false, code: 'proposal-not-open' };
        if (byDomain !== e.proposer_domain || q.proposal_version !== e.proposal.proposal_version + 1)
            return { ok: false, code: 'proposal-invalid' };
        for (const l of e.legs)
            e.voided.push({ leg_hash: legHash(l.leg), reason: 'amended' });
        e.legs = [];
        e.proposal = q;
        e.history.push({ proposal_hash: q.proposal_hash, proposal_version: q.proposal_version });
        this.persist();
        return { ok: true };
    }
    withdraw(proposalId: string, byDomain: string): boolean {
        const e = this.entries[proposalId];
        if (!e || e.status !== 'open' || byDomain !== e.proposer_domain)
            return false;
        e.status = 'withdrawn';
        this.persist();
        return true;
    }
    private findByHash(hash: string): {
        e: Entry;
        current: boolean;
    } | undefined {
        for (const e of Object.values(this.entries)) {
            if (e.proposal.proposal_hash === hash)
                return { e, current: true };
            if (e.history.some((h) => h.proposal_hash === hash))
                return { e, current: false };
        }
        return undefined;
    }
    verifyLeg(sl: SignedLeg, e: Entry, now: number): Verdict {
        const l = sl.leg;
        const keys = isRecord(l) ? Object.keys(l).sort().join(',') : '';
        const isAgent = keys === LEG_FIELDS_AGENT.join(',');
        const isTicket = keys === LEG_FIELDS_TICKET.join(',');
        if (!isAgent && !isTicket)
            return { ok: false, code: 'leg-invalid' };
        if (typeof l.endorsement_id !== 'string' || !Number.isInteger(l.endorsement_serial) || typeof l.leg_domain !== 'string')
            return { ok: false, code: 'leg-invalid' };
        const p = e.proposal;
        if (l.proposal_hash !== p.proposal_hash || l.proposal_version !== p.proposal_version)
            return { ok: false, code: 'leg-superseded' };
        if (!p.legs_required.includes(l.leg_domain))
            return { ok: false, code: 'leg-invalid' };
        const signed = parseIso(l.signed_at);
        const expires = parseIso(p.expires_at) ?? 0;
        if (signed === undefined || signed > now + CLOCK_SKEW_MS)
            return { ok: false, code: 'leg-invalid' };
        if (signed >= expires)
            return { ok: false, code: 'leg-post-expiry' };
        const ticketClass = (TICKET_LEG_CLASSES as readonly string[]).includes(p.action_class);
        if (isTicket) {
            if (l.leg_domain !== this.o.ticketDomain || typeof l.tyler_ticket_id !== 'string')
                return { ok: false, code: 'leg-domain-mismatch' };
            return this.o.tickets.verify(l.tyler_ticket_id, { proposal_hash: p.proposal_hash, proposal_version: p.proposal_version }) ? { ok: true } : { ok: false, code: 'leg-invalid' };
        }
        const signer = l.signer;
        if (!isRecord(signer) || typeof signer.agent_id !== 'string' || typeof signer.mesh_key_fpr !== 'string' || Object.keys(signer).length !== 2)
            return { ok: false, code: 'leg-invalid' };
        if (ticketClass && l.leg_domain === this.o.ticketDomain)
            return { ok: false, code: 'leg-ticket-required' };
        if (!isDetachedSig(sl.sig) || sigFpr(sl.sig) !== signer.mesh_key_fpr || !verifyCanonical(l, sl.sig))
            return { ok: false, code: 'leg-invalid' };
        const local = this.localVerdict(l, signer, now);
        const remote = this.remoteVerdict(l, signer, now);
        if (l.leg_domain === this.o.domain) {
            if (local.ok)
                return local;
            return remote.ok || remote.found ? { ok: false, code: 'leg-domain-mismatch' } : { ok: false, code: local.code };
        }
        if (l.leg_domain === this.o.counterpartyDomain) {
            if (remote.ok)
                return { ok: true };
            return local.ok || local.found ? { ok: false, code: 'leg-domain-mismatch' } : { ok: false, code: 'leg-unendorsed' };
        }
        return { ok: false, code: 'leg-invalid' };
    }
    private localVerdict(l: Leg, signer: {
        agent_id: string;
        mesh_key_fpr: string;
    }, now: number): {
        ok: true;
    } | {
        ok: false;
        code: AuditCode;
        found: boolean;
    } {
        const records = this.o.register.endorsementsFor(this.o.domain, signer.agent_id).filter((r) => r.subject.mesh_key_fpr === signer.mesh_key_fpr && r.subject.agent_id === signer.agent_id);
        const all = this.o.register.endorsementsFor(this.o.domain, signer.agent_id);
        const r = records.find((x) => x.endorsement_id === l.endorsement_id);
        if (!r)
            return { ok: false, code: 'leg-unendorsed', found: records.some((x) => x.subject_domain === this.o.domain) };
        if (r.subject_domain !== this.o.domain)
            return { ok: false, code: 'leg-domain-mismatch', found: true };
        const exp = parseIso(r.expires_at);
        const maxSerial = Math.max(...all.map((x) => x.serial));
        const current = r.status === 'active' && exp !== undefined && now < exp && r.serial === maxSerial && r.serial === l.endorsement_serial;
        const fits = r.action_classes.includes('leg') && r.counterparty.domain === this.o.counterpartyDomain;
        return current && fits ? { ok: true } : { ok: false, code: 'leg-unendorsed', found: true };
    }
    private remoteVerdict(l: Leg, signer: {
        agent_id: string;
        mesh_key_fpr: string;
    }, now: number): {
        ok: true;
    } | {
        ok: false;
        found: boolean;
    } {
        const r = this.o.attestations.resolve({ issuer_domain: this.o.counterpartyDomain, subject: { agent_id: signer.agent_id, mesh_key_fpr: signer.mesh_key_fpr }, counterparty: { domain: this.o.domain, agent_id: this.o.agent_id }, action_class: 'leg' }, now);
        if (!r.ok)
            return { ok: false, found: false };
        return r.attestation.endorsement_id === l.endorsement_id && r.attestation.endorsement_serial === l.endorsement_serial ? { ok: true } : { ok: false, found: true };
    }
    submitLegs(legs: SignedLeg[], now: number = this.clock()): Verdict[] {
        const out = legs.map((sl): Verdict => {
            if (!isRecord(sl) || !isRecord(sl.leg) || typeof sl.leg.proposal_hash !== 'string')
                return { ok: false, code: 'leg-invalid' };
            const found = this.findByHash(sl.leg.proposal_hash);
            if (!found)
                return { ok: false, code: 'leg-invalid' };
            const { e, current } = found;
            if (!current)
                return { ok: false, code: 'leg-superseded' };
            if (e.status === 'halted')
                return { ok: false, code: 'leg-conflict' };
            if (e.status !== 'open')
                return { ok: false, code: 'proposal-not-open' };
            const v = this.verifyLeg(sl, e, now);
            if (!v.ok)
                return v;
            const h = legHash(sl.leg);
            if (e.legs.some((x) => legHash(x.leg) === h))
                return { ok: true };
            if (e.legs.some((x) => x.leg.leg_domain === sl.leg.leg_domain)) {
                e.legs.push(sl);
                e.status = 'halted';
                e.halt_reason = 'leg-conflict';
                return { ok: false, code: 'leg-conflict' };
            }
            e.legs.push(sl);
            return { ok: true };
        });
        this.persist();
        return out;
    }
    trySettle(proposalId: string, now: number = this.clock()): SettlementRecord | undefined {
        const e = this.entries[proposalId];
        if (!e || e.status !== 'open')
            return undefined;
        const p = e.proposal;
        const expires = parseIso(p.expires_at) ?? 0;
        if (now >= expires)
            return undefined;
        const valid: SignedLeg[] = [];
        for (const sl of e.legs) {
            const v = this.verifyLeg(sl, e, now);
            if (v.ok)
                valid.push(sl);
            else
                e.voided.push({ leg_hash: legHash(sl.leg), reason: v.code });
        }
        e.legs = valid;
        const perDomain = p.legs_required.map((d) => valid.filter((sl) => sl.leg.leg_domain === d));
        if (perDomain.some((ls) => ls.length > 1)) {
            e.status = 'halted';
            e.halt_reason = 'leg-conflict';
            this.persist();
            return undefined;
        }
        if (!perDomain.every((ls) => ls.length === 1) || valid.length !== p.legs_required.length) {
            this.persist();
            return undefined;
        }
        const record: SettlementRecord = { proposal_hash: p.proposal_hash, proposal_version: p.proposal_version, leg_hashes: valid.map((sl) => legHash(sl.leg)).sort(), settled_at: iso(now) };
        e.status = 'settled';
        e.settlement = record;
        this.persist();
        writeLaneRecord(this.o.ownLaneDir, settlementName(p.proposal_hash, p.proposal_version), 'settlement', record as unknown as Record<string, unknown>, this.o.registrar);
        return record;
    }
    sweep(now: number = this.clock()): string[] {
        const out: string[] = [];
        for (const [id, e] of Object.entries(this.entries)) {
            if ((e.status !== 'open' && e.status !== 'halted') || now < (parseIso(e.proposal.expires_at) ?? 0))
                continue;
            e.status = 'expired';
            this.persist();
            const p = e.proposal;
            writeLaneRecord(this.o.ownLaneDir, expiredName(p.proposal_hash, p.proposal_version), 'refused-expired', {
                proposal_id: id,
                proposal_hash: p.proposal_hash,
                proposal_version: p.proposal_version,
                outcome: 'refused-expired',
                recorded_at: iso(now),
            }, this.o.registrar);
            out.push(id);
        }
        return out;
    }
    mayAct(proposalId: string): boolean {
        const e = this.entries[proposalId];
        if (!e || e.status !== 'settled' || !e.settlement)
            return false;
        const r = readLaneRecord(this.o.ownLaneDir, settlementName(e.proposal.proposal_hash, e.proposal.proposal_version));
        return !!r && r.kind === 'settlement' && sigFpr(r.registrar_sig) === this.o.registrar.fpr && verifyCanonical({ kind: r.kind, record: r.record }, r.registrar_sig) && canonicalize(r.record) === canonicalize(e.settlement);
    }
    handle(o: {
        action_class: 'propose' | 'leg';
        header: OuterHeader;
        body: Buffer;
        now: number;
    }): Verdict {
        let body: unknown;
        try {
            body = JSON.parse(o.body.toString('utf8'));
        }
        catch {
            return { ok: false, code: o.action_class === 'propose' ? 'proposal-invalid' : 'leg-invalid' };
        }
        if (o.action_class === 'propose') {
            if (!isRecord(body))
                return { ok: false, code: 'proposal-invalid' };
            return typeof body.proposal_id === 'string' && this.entries[body.proposal_id] ? this.amend(body, o.header.from_domain, o.now) : this.create(body, o.header.from_domain, o.now);
        }
        if (!isRecord(body) || !isRecord(body.leg))
            return { ok: false, code: 'leg-invalid' };
        const sl = body as unknown as SignedLeg;
        if (sl.leg.signer?.agent_id !== o.header.from_agent || sl.leg.leg_domain !== o.header.from_domain)
            return { ok: false, code: 'leg-domain-mismatch' };
        const [v] = this.submitLegs([sl], o.now);
        return v ?? { ok: false, code: 'leg-invalid' };
    }
    afterBatch(now: number): void {
        for (const id of Object.keys(this.entries))
            this.trySettle(id, now);
    }
}
