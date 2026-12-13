// VENDORED, DO NOT EDIT. Upstream xdev/codes.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
export const BODY_TYPES = [
    'ahp.session_envelope',
    'ahp.turn_envelope',
    'ahp.input_request',
    'mesh.presence',
    'mesh.notify',
    'mesh.proposal',
    'mesh.leg',
    'mesh.receipt',
    'mesh.checkpoint',
    'mesh.revocation',
    'mesh.attestation',
] as const;
export type BodyType = (typeof BODY_TYPES)[number];
export const ACTION_CLASSES = ['presence', 'notify', 'propose', 'leg'] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];
export const TICKET_LEG_CLASSES = ['money', 'credential', 'irreversible', 'externally-visible'] as const;
export const T3_CLASSES: readonly ActionClass[] = ['propose', 'leg'];
export const CLASS_BODY_PAIRS: Readonly<Record<string, ActionClass>> = { 'mesh.proposal': 'propose', 'mesh.leg': 'leg' };
const HOUR = 3600000;
export const EXPIRY_CAP_MS: Readonly<Record<ActionClass, number>> = { presence: HOUR, notify: 72 * HOUR, propose: 7 * 24 * HOUR, leg: 7 * 24 * HOUR };
export const CLOCK_SKEW_MS = 5 * 60000;
export const GAP_MAX_ENTRIES = 64;
export const GAP_MAX_MS = 24 * HOUR;
export const ATTESTATION_MAX_TTL_MS = 24 * HOUR;
export const PROPOSAL_MAX_TTL_MS = 7 * 24 * HOUR;
export const CHALLENGE_TTL_MS = 15 * 60000;
export const TIERS = ['T0', 'T1', 'T2', 'T3'] as const;
export type Tier = (typeof TIERS)[number];
export const tierRank = (t: Tier): number => TIERS.indexOf(t);
export const OUTCOMES = ['admitted', 'refused'] as const;
export type Outcome = (typeof OUTCOMES)[number];
export const AUDIT_CODES = [
    'lane-fork',
    'missing-body',
    'gap-stalled',
    'gap-skipped',
    'header-malformed',
    'body-type-unknown',
    'version-unsupported',
    'binding-mismatch',
    'denied-unbound',
    'denied-unendorsed',
    'denied-counterparty',
    'endorsement-stale:old-serial',
    'endorsement-stale:revoked',
    'endorsement-stale:superseded',
    'endorsement-stale:rebound',
    'endorsement-stale:expired',
    'class-unknown',
    'class-not-endorsed',
    'class-body-mismatch',
    'denied-attestation-missing',
    'denied-attestation-unpinned',
    'denied-attestation-signature',
    'denied-attestation-mismatch',
    'denied-attestation-class',
    'denied-attestation-expired',
    'denied-attestation-serial',
    'denied-attestation-revoked',
    'tier-claim-exceeds',
    'expired',
    'expiry-cap-exceeded',
    'clock-skew',
    'replay',
    'duplicate',
    'proposal-invalid',
    'proposal-class-denied',
    'proposal-not-open',
    'leg-invalid',
    'leg-superseded',
    'leg-post-expiry',
    'leg-domain-mismatch',
    'leg-unendorsed',
    'leg-ticket-required',
    'leg-conflict',
] as const;
export type AuditCode = (typeof AUDIT_CODES)[number];
