// VENDORED, DO NOT EDIT. Upstream xdev/identity.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { canonicalize } from '../canonical.js';
import type { Evidence, GitHubKeySource } from './authority.js';
import { CHALLENGE_TTL_MS } from './codes.js';
import { isRecord, iso, parseIso, readJsonMaybe, writeAtomic } from './fs-util.js';
import { fingerprint, isDetachedSig, sha256Hex, sigFpr, signCanonical, verifyCanonical, type DetachedSig, type KeyPair } from './keys.js';
import { ulid } from './ulid.js';
export interface Challenge {
    challenge_id: string;
    nonce: string;
    subject: {
        domain: string;
        agent_id: string;
        github_login: string;
    };
    issued_at: string;
    expires_at: string;
}
export interface BindingStatement {
    challenge_id: string;
    nonce: string;
    github_login: string;
    mesh_key_fpr: string;
    domain: string;
    issued_at: string;
}
export interface SignedCommitProof {
    commit: {
        login: string;
        statement_sha256: string;
        message: string;
    };
    sig: DetachedSig;
}
export interface BindingProof {
    statement: BindingStatement;
    mesh_sig: DetachedSig;
    commit: SignedCommitProof;
}
export type BindingFailure = 'challenge-unknown' | 'challenge-consumed' | 'challenge-expired' | 'statement-mismatch' | 'mesh-signature' | 'commit-signature' | 'github-key-not-listed';
export interface BindingEvidence {
    challenge_id: string;
    agent_id: string;
    domain: string;
    github_login: string;
    mesh_key_fpr: string;
    statement_sha256: string;
    commit_sha256: string;
    listed_key_fprs: string[];
    key_read_at: string;
    consumed_at: string;
    evidence: Evidence[];
}
interface LedgerState {
    challenges: Record<string, Challenge & {
        consumed_at?: string;
    }>;
}
export class ChallengeLedger {
    private readonly file: string | undefined;
    private readonly clock: () => number;
    private state: LedgerState;
    constructor(o: {
        dir?: string;
        clock?: () => number;
    } = {}) {
        this.clock = o.clock ?? Date.now;
        this.file = o.dir ? path.join(o.dir, 'challenges.json') : undefined;
        const loaded = this.file ? readJsonMaybe(this.file) : undefined;
        this.state = isRecord(loaded) && isRecord(loaded.challenges) ? (loaded as unknown as LedgerState) : { challenges: {} };
    }
    private persist(): void {
        if (this.file)
            writeAtomic(this.file, canonicalize(this.state as unknown as Record<string, unknown>));
    }
    issue(subject: Challenge['subject']): Challenge {
        const now = this.clock();
        const c: Challenge = { challenge_id: ulid(now), nonce: randomBytes(32).toString('hex'), subject: { ...subject }, issued_at: iso(now), expires_at: iso(now + CHALLENGE_TTL_MS) };
        this.state.challenges[c.challenge_id] = c;
        this.persist();
        return c;
    }
    get(id: string): (Challenge & {
        consumed_at?: string;
    }) | undefined {
        return this.state.challenges[id];
    }
    async verify(proof: BindingProof, keys: GitHubKeySource): Promise<{
        ok: true;
        evidence: BindingEvidence;
    } | {
        ok: false;
        reason: BindingFailure;
    }> {
        const now = this.clock();
        const st = isRecord(proof) && isRecord(proof.statement) ? proof.statement : undefined;
        const c = st && typeof st.challenge_id === 'string' ? this.state.challenges[st.challenge_id] : undefined;
        if (!st || !c)
            return { ok: false, reason: 'challenge-unknown' };
        if (c.consumed_at !== undefined)
            return { ok: false, reason: 'challenge-consumed' };
        c.consumed_at = iso(now);
        this.persist();
        if (now >= (parseIso(c.expires_at) ?? 0))
            return { ok: false, reason: 'challenge-expired' };
        const fields = ['challenge_id', 'domain', 'github_login', 'issued_at', 'mesh_key_fpr', 'nonce'];
        if (Object.keys(st).sort().join(',') !== fields.join(',') || st.nonce !== c.nonce || st.issued_at !== c.issued_at || st.domain !== c.subject.domain || st.github_login !== c.subject.github_login) {
            return { ok: false, reason: 'statement-mismatch' };
        }
        if (!isDetachedSig(proof.mesh_sig) || sigFpr(proof.mesh_sig) !== st.mesh_key_fpr || !verifyCanonical(st, proof.mesh_sig))
            return { ok: false, reason: 'mesh-signature' };
        const statement_sha256 = sha256Hex(canonicalize(st));
        const cm = proof.commit;
        if (!isRecord(cm) || !isRecord(cm.commit) || cm.commit.login !== st.github_login || cm.commit.statement_sha256 !== statement_sha256 || !verifyCanonical(cm.commit, cm.sig)) {
            return { ok: false, reason: 'commit-signature' };
        }
        const listed = (await keys.listKeys(st.github_login)).map((k) => fingerprint(k));
        const readAt = iso(this.clock());
        const commitKey = sigFpr(cm.sig) ?? '';
        if (!listed.includes(commitKey))
            return { ok: false, reason: 'github-key-not-listed' };
        const commit_sha256 = sha256Hex(canonicalize(cm));
        return {
            ok: true,
            evidence: {
                challenge_id: c.challenge_id,
                agent_id: c.subject.agent_id,
                domain: st.domain,
                github_login: st.github_login,
                mesh_key_fpr: st.mesh_key_fpr,
                statement_sha256,
                commit_sha256,
                listed_key_fprs: listed,
                key_read_at: readAt,
                consumed_at: c.consumed_at,
                evidence: [
                    { kind: 'challenge', challenge_id: c.challenge_id, consumed_at: c.consumed_at },
                    { kind: 'binding-proof', statement_sha256, commit_sha256, read_at: readAt },
                    { kind: 'github-key-read', login: st.github_login, key_fprs: listed, read_at: readAt },
                ],
            },
        };
    }
}
export function makeBindingProof(c: Challenge, mesh: KeyPair, github: {
    login: string;
    key: KeyPair;
}): BindingProof {
    const statement: BindingStatement = { challenge_id: c.challenge_id, nonce: c.nonce, github_login: github.login, mesh_key_fpr: mesh.fpr, domain: c.subject.domain, issued_at: c.issued_at };
    const commit = { login: github.login, statement_sha256: sha256Hex(canonicalize(statement)), message: 'mesh binding statement' };
    return { statement, mesh_sig: signCanonical(mesh, statement), commit: { commit, sig: signCanonical(github.key, commit) } };
}
