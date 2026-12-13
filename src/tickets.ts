/** Keyed tickets: the authorization mechanism behind every
 *  ticketed mutation (send / prompt / answer / archive / spawn /
 *  spawn-send, and the host-bound `--confirm-sha256`).
 *
 *  Previously a ticket was an unkeyed sha256 of the payload — anyone who
 *  could invoke the CLI could compute one, so the ticket only proved
 *  the payload had not changed since approval (a change-detector, per
 *  Overlay Trial 1). A keyed ticket is instead an HMAC over the same
 *  canonical payload, keyed by a per-install local secret, and carries
 *  its issue time and a random nonce:
 *
 *      v1.<issuedAtMs>.<nonceHex16>.<hmacHex64>
 *      hmac = HMAC-SHA256(secret, "v1\n<domain>\n<issuedAtMs>\n<nonce>\n<preimage>")
 *
 *  Properties:
 *  - unforgeable: minting needs the secret, which lives only in the
 *    state dir (`.ticket-secret`, 0600, generated on first use). It is
 *    never printed and never written to the action log.
 *  - fully bound: verification recomputes the HMAC over the exact
 *    payload the live run is about to execute (per-command preimages;
 *    for `send`, the full envelope in envelope.ts). Any field that
 *    differs — host, session, text, mode, agent, model, attachments,
 *    the cancelled turn — fails verification.
 *  - single-use: a verified live ticket is consumed (its sha256 is
 *    recorded in `.consumed-tickets.json`) and can never verify again.
 *  - expiring: a ticket older than TICKET_TTL_MS is refused.
 *  - no legacy fallback: a bare 64-hex (legacy) ticket is refused as
 *    an unkeyed legacy ticket, never accepted.
 *
 *  The domain string separates ticket classes (send, prompt, answer,
 *  archive, spawn, spawn-send, host-bound) so a ticket minted for one
 *  command can never verify for another, even over an identical
 *  preimage.
 *
 *  Rotation: delete `.ticket-secret`; the next mint generates a fresh
 *  secret and every outstanding ticket (at most TICKET_TTL_MS old)
 *  stops verifying. There is no other rotation ceremony — tickets are
 *  short-lived by design. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./json-output.js";
import { STATE_FILE_MODE } from "./state-dir.js";

export const TICKET_SECRET_FILE = ".ticket-secret";
export const CONSUMED_TICKETS_FILE = ".consumed-tickets.json";
/** How long a minted ticket stays verifiable. */
export const TICKET_TTL_MS = 15 * 60 * 1000;
/** A ticket dated slightly in the future (clock skew between the
 *  minting and verifying processes) is tolerated up to this much. */
const FUTURE_SKEW_MS = 60 * 1000;

const TICKET_RE = /^v1\.(\d+)\.([0-9a-f]{16})\.([0-9a-f]{64})$/;
const LEGACY_RE = /^[0-9a-f]{64}$/;

/** The per-install ticket secret: 32 random bytes, hex at rest in
 *  `.ticket-secret` (0600). Generated on first use with O_EXCL; a lost
 *  creation race re-reads the winner's file. A malformed file fails
 *  closed — silently regenerating would mask tampering or corruption. */
export function ticketSecret(dir: string): Buffer {
  const path = join(dir, TICKET_SECRET_FILE);
  if (existsSync(path)) return parseTicketSecret(path);
  const secret = randomBytes(32);
  try {
    writeFileSync(path, `${secret.toString("hex")}\n`, { mode: STATE_FILE_MODE, flag: "wx" });
    return secret;
  } catch (e) {
    if ((e as { code?: unknown })?.code === "EEXIST") return parseTicketSecret(path);
    throw e;
  }
}

function parseTicketSecret(path: string): Buffer {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch { throw new CliError("usage", `ticket secret ${path} is unreadable — refusing to mint or verify tickets; delete the file to generate a fresh secret (outstanding tickets are invalidated)`); }
  const hex = raw.trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new CliError("usage", `ticket secret ${path} is malformed (expected 64 hex chars) — refusing to mint or verify tickets; delete the file to generate a fresh secret (outstanding tickets are invalidated)`);
  }
  return Buffer.from(hex, "hex");
}

function ticketMac(secret: Buffer, domain: string, issuedAtMs: number, nonce: string, preimage: string): string {
  return createHmac("sha256", secret).update(`v1\n${domain}\n${issuedAtMs}\n${nonce}\n${preimage}`, "utf8").digest("hex");
}

/** Mint a fresh ticket over `preimage` in `domain`. Minting never
 *  consumes: a dry-run may mint freely; only live verification consumes. */
export function mintTicket(dir: string, domain: string, preimage: string, now: number = Date.now()): string {
  const nonce = randomBytes(8).toString("hex");
  return `v1.${now}.${nonce}.${ticketMac(ticketSecret(dir), domain, now, nonce, preimage)}`;
}

export interface VerifyTicketOpts {
  now?: number;
  /** Noun for error messages: "send ticket", "host-bound ticket", … */
  what?: string;
}

/** Verify a ticket against the exact payload about to execute. Throws
 *  CliError("sha-mismatch") on any failure: legacy unkeyed ticket,
 *  malformed, expired, future-dated, or HMAC mismatch (which is how a
 *  wrong host / session / any covered field presents). Does NOT
 *  consume — see consumeTicket. */
export function verifyTicket(dir: string, ticket: string, domain: string, preimage: string, opts: VerifyTicketOpts = {}): void {
  const what = opts.what ?? "ticket";
  const fail = (why: string): CliError => new CliError("sha-mismatch", `${what}: ${why} — aborting, nothing sent`);
  if (LEGACY_RE.test(ticket)) {
    throw fail("unkeyed legacy ticket refused (a bare sha256) — tickets are now keyed; re-mint with --dry-run");
  }
  const m = TICKET_RE.exec(ticket);
  if (!m) throw fail("malformed ticket — re-mint with --dry-run");
  const issuedAt = Number(m[1]);
  const now = opts.now ?? Date.now();
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now + FUTURE_SKEW_MS) throw fail("ticket is dated in the future — re-mint with --dry-run");
  if (now - issuedAt > TICKET_TTL_MS) throw fail(`ticket expired (older than ${TICKET_TTL_MS / 60000} minutes) — re-mint with --dry-run`);
  const expected = ticketMac(ticketSecret(dir), domain, issuedAt, m[2], preimage);
  const a = Buffer.from(expected, "hex"); const b = Buffer.from(m[3], "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw fail("ticket mismatch (does not cover this host, session and payload) — re-mint with --dry-run");
  }
}

type ConsumedStore = Record<string, number>;

function loadConsumedStore(path: string): ConsumedStore {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw consumedStoreError(path); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw consumedStoreError(path);
  const out: ConsumedStore = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isFinite(v)) throw consumedStoreError(path);
    out[k] = v;
  }
  return out;
}

const consumedStoreError = (path: string) =>
  new CliError("usage", `consumed-ticket store ${path} is malformed — refusing to consume tickets (a store that cannot be read cannot prove a ticket is unused); delete the file to reset it (this re-arms any still-unexpired tickets)`);

/** Consume a verified ticket: record its sha256 so it can never verify
 *  again. Entries older than the TTL are pruned on every write (an
 *  expired ticket can never verify, so its record is dead weight).
 *  Throws CliError("sha-mismatch") when the ticket was already consumed. */
export function consumeTicket(dir: string, ticket: string, now: number = Date.now()): void {
  const path = join(dir, CONSUMED_TICKETS_FILE);
  const store = loadConsumedStore(path);
  for (const [digest, at] of Object.entries(store)) {
    if (now - at > TICKET_TTL_MS) delete store[digest];
  }
  const digest = createHash("sha256").update(ticket, "utf8").digest("hex");
  if (digest in store) {
    throw new CliError("sha-mismatch", "ticket already used — tickets are single-use; re-mint with --dry-run — aborting, nothing sent");
  }
  store[digest] = now;
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, { mode: STATE_FILE_MODE });
}

/** Verify, then consume. The pair every live ticketed run performs at
 *  its point of no return (after every other local check, before the
 *  dispatch it authorizes). */
export function verifyAndConsumeTicket(dir: string, ticket: string, domain: string, preimage: string, opts: VerifyTicketOpts = {}): void {
  verifyTicket(dir, ticket, domain, preimage, opts);
  consumeTicket(dir, ticket, opts.now);
}
