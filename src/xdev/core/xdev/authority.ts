// VENDORED, DO NOT EDIT. Upstream xdev/authority.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import type { ActionClass } from './codes.js';
export interface Subject {
    agent_id: string;
    mesh_key_fpr: string;
    github_login: string;
}
export interface AcceptSet {
    mesh_v_min: string;
    ahp_v_min: string;
    ext: string[];
}
export type Evidence = {
    kind: 'github-key-read';
    login: string;
    key_fprs: string[];
    read_at: string;
} | {
    kind: 'challenge';
    challenge_id: string;
    consumed_at: string;
} | {
    kind: 'binding-proof';
    statement_sha256: string;
    commit_sha256: string;
    read_at: string;
} | {
    kind: 'ticket';
    ticket_id: string;
} | {
    kind: 'host-version-read';
    mesh_v: string;
    ahp_v: string;
    ext: string[];
    read_at: string;
};
export type EndorsementStatus = 'active' | 'revoked' | 'expired' | 'superseded';
export interface EndorsementRecord {
    endorsement_id: string;
    serial: number;
    register_epoch: number;
    subject: Subject;
    subject_domain: string;
    counterparty: {
        domain: string;
        agent_id?: string;
    };
    action_classes: string[];
    accept_set: AcceptSet;
    granted_by: string;
    challenge_id: string;
    evidence: Evidence[];
    issued_at: string;
    expires_at: string;
    status: EndorsementStatus;
    supersedes?: string;
    revoked_at?: string;
    revoked_reason?: string;
}
export interface BoundPair {
    domain: string;
    agent_id: string;
    mesh_key_fpr: string;
    github_login: string;
    listed_key_fprs: string[];
}
export interface LocalRegister {
    readonly domain: string;
    epoch(): number;
    endorsementsFor(domain: string, agentId: string): readonly EndorsementRecord[];
    bindingsFor(domain: string, agentId: string): readonly BoundPair[];
}
export const emptyRegister = (domain: string): LocalRegister => ({
    domain,
    epoch: () => 0,
    endorsementsFor: () => [],
    bindingsFor: () => [],
});
export function boundPairsOf(register: LocalRegister, domain: string, agentId: string): BoundPair[] {
    const out: BoundPair[] = [];
    for (const r of register.endorsementsFor(domain, agentId)) {
        if (r.subject_domain !== domain || r.subject.agent_id !== agentId)
            continue;
        const listed = r.evidence.filter((e): e is Extract<Evidence, {
            kind: 'github-key-read';
        }> => e.kind === 'github-key-read' && e.login === r.subject.github_login);
        out.push({ domain, agent_id: agentId, mesh_key_fpr: r.subject.mesh_key_fpr, github_login: r.subject.github_login, listed_key_fprs: listed.flatMap((e) => e.key_fprs) });
    }
    for (const b of register.bindingsFor(domain, agentId))
        if (b.domain === domain && b.agent_id === agentId)
            out.push(b);
    return out;
}
export interface GitHubKeySource {
    listKeys(login: string): Promise<readonly string[]> | readonly string[];
}
export const NO_KEYS: GitHubKeySource = { listKeys: () => [] };
export interface CharterPins {
    registrarKey(domain: string): {
        publicKey: string;
        fpr: string;
    } | undefined;
}
export const NO_PINS: CharterPins = { registrarKey: () => undefined };
export interface GateQuery {
    from_domain: string;
    from_agent: string;
    to_domain: string;
    to_agent: string;
    action_class: string;
}
export interface GateRecord {
    charter_agreement: {
        agreement_id: string;
        ticket_id: string;
        recorded_at: string;
    };
    endorsement: {
        endorsement_id: string;
        subject_domain: string;
        agent_id: string;
        counterparty: {
            domain: string;
            agent_id: string;
        };
        action_classes: string[];
    };
}
export interface GateRecords {
    recordFor(q: GateQuery): GateRecord | undefined;
    exited(): boolean;
}
export const CLOSED_GATE: GateRecords = { recordFor: () => undefined, exited: () => false };
export function gateRecordMatches(rec: GateRecord | undefined, q: GateQuery): boolean {
    if (!rec || typeof rec !== 'object')
        return false;
    const a = rec.charter_agreement;
    const e = rec.endorsement;
    if (!a || !e)
        return false;
    if (![a.agreement_id, a.ticket_id, a.recorded_at, e.endorsement_id].every((s) => typeof s === 'string' && s.length > 0))
        return false;
    return (e.subject_domain === q.from_domain &&
        e.agent_id === q.from_agent &&
        e.counterparty?.domain === q.to_domain &&
        e.counterparty?.agent_id === q.to_agent &&
        Array.isArray(e.action_classes) &&
        e.action_classes.includes(q.action_class));
}
export interface ResumeApproval {
    approval_id: string;
    domain: string;
    lane_id: string;
    checkpoint_hash: string;
    approved_by: string;
    approved_at: string;
    expires_at: string;
    revoked?: boolean;
}
export interface PrincipalApprovals {
    approvalFor(q: {
        domain: string;
        lane_id: string;
        checkpoint_hash: string;
    }): ResumeApproval | undefined;
}
export const NO_APPROVALS: PrincipalApprovals = { approvalFor: () => undefined };
export interface TicketVerifier {
    verify(ticketId: string, q: {
        proposal_hash: string;
        proposal_version: number;
    }): boolean;
}
export const NO_TICKETS: TicketVerifier = { verify: () => false };
export interface HostVersion {
    mesh_v: string;
    ahp_v: string;
    ext: string[];
}
export const isActionClass = (c: string, classes: readonly string[]): c is ActionClass => classes.includes(c);
