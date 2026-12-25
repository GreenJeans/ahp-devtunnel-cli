/** Keyed tickets: the authorization mechanism behind every
 *  ticketed mutation (send / prompt / answer / archive / spawn /
 *  spawn-send, and the host-bound `--confirm-sha256`).
 *
 *  Previously a ticket was an unkeyed sha256 of the payload — anyone who
 *  could invoke the CLI could compute one, so the ticket only proved
 *  the payload had not changed since approval (a change-detector).
 *  A keyed ticket is instead an HMAC over the same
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
 *    the cancelled turn, --abort-gate — fails verification.
 *  - single-use: a verified live ticket is consumed (its sha256 is
 *    recorded as a per-digest file under `consumed/` in the state dir,
 *    created exclusively) and can never verify again. The exclusive
 *    create is the claim: two concurrent processes cannot both consume
 *    the same ticket. (Tickets consumed by older versions, recorded in
 *    the legacy `.consumed-tickets.json`, are still honoured — that
 *    file is read, never written, and a corrupt one fails closed.)
 *  - expiring: a ticket older than TICKET_TTL_MS is refused.
 *  - no legacy fallback: a bare 64-hex (legacy) ticket is refused as
 *    an unkeyed legacy ticket, never accepted.
 *
 *  The domain string separates ticket classes (send, prompt,
 *  prompt-abort-gate, answer, archive, spawn, spawn-send, host-bound) so a ticket minted for one
 *  command can never verify for another, even over an identical
 *  preimage.
 *
 *  Rotation: delete `.ticket-secret`; the next mint generates a fresh
 *  secret and every outstanding ticket (at most TICKET_TTL_MS old)
 *  stops verifying. There is no other rotation ceremony — tickets are
 *  short-lived by design. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./json-output.js";
import { STATE_DIR_MODE, STATE_FILE_MODE } from "./state-dir.js";

export const TICKET_SECRET_FILE = ".ticket-secret";
/** Legacy consumed-ticket store (a single JSON file). Read-only now:
 *  consulted on consume so a ticket consumed before the per-digest
 *  store existed stays consumed; never written. */
export const CONSUMED_TICKETS_FILE = ".consumed-tickets.json";
/** Per-digest consumed-ticket store: one file per consumed ticket,
 *  named by the ticket's sha256, created exclusively (O_EXCL). */
export const CONSUMED_DIR = "consumed";
/** How long a minted ticket stays verifiable. */
export const TICKET_TTL_MS = 15 * 60 * 1000;
/** A ticket dated slightly in the future (clock skew between the
 *  minting and verifying processes) is tolerated up to this much. */
export const FUTURE_SKEW_MS = 60 * 1000;

const TICKET_RE = /^v1\.(\d+)\.([0-9a-f]{16})\.([0-9a-f]{64})$/;
const LEGACY_RE = /^[0-9a-f]{64}$/;

/** The per-install ticket secret: 32 random bytes, hex at rest in
 *  `.ticket-secret` (0600). Generated on first MINT with O_EXCL; a lost
 *  creation race re-reads the winner's file. A malformed file fails
 *  closed — silently regenerating would mask tampering or corruption.
 *  Verification never creates the file: with no secret on disk, nothing
 *  was minted under this install, so no ticket can verify — a verify
 *  must not mint a secret as a side effect. */
export function ticketSecret(dir: string, create: boolean): Buffer {
  const path = join(dir, TICKET_SECRET_FILE);
  if (existsSync(path)) return parseTicketSecret(path);
  if (!create) {
    throw new CliError("sha-mismatch", `ticket mismatch (no ticket secret in ${dir} — a ticket verifies only under the secret that minted it) — re-mint with --dry-run`);
  }
  mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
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
  return `v1.${now}.${nonce}.${ticketMac(ticketSecret(dir, true), domain, now, nonce, preimage)}`;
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
  const expected = ticketMac(ticketSecret(dir, false), domain, issuedAt, m[2], preimage);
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

const consumedDirError = (path: string, why: string) =>
  new CliError("usage", `consumed-ticket store ${path} ${why} — refusing to consume tickets (a store that cannot be written cannot prove a ticket is unused); delete it to reset it (this re-arms any still-unexpired tickets)`);

const alreadyUsedError = () =>
  new CliError("sha-mismatch", "ticket already used — tickets are single-use; re-mint with --dry-run — aborting, nothing sent");

const DIGEST_FILE_RE = /^[0-9a-f]{64}$/;

/** Read-only: is this ticket's digest already recorded consumed — in
 *  the per-digest store, or in the legacy single-file store? A caller
 *  holding a pair of tickets (a primary plus its host-bound confirm)
 *  checks the confirm with this immediately before consuming the
 *  primary, so a confirm spent since its verification refuses the run
 *  before the primary is burned. A corrupt legacy store fails closed,
 *  exactly as on consume. Note the per-digest check is an existence
 *  probe, not the claim — consumeTicket's exclusive create remains
 *  the single-use enforcement under concurrency. */
export function isTicketConsumed(dir: string, ticket: string): boolean {
  const digest = createHash("sha256").update(ticket, "utf8").digest("hex");
  const legacyPath = join(dir, CONSUMED_TICKETS_FILE);
  if (existsSync(legacyPath) && digest in loadConsumedStore(legacyPath)) return true;
  return existsSync(join(dir, CONSUMED_DIR, digest));
}

/** Consume a verified ticket: record its sha256 so it can never verify
 *  again, as a per-digest file under `consumed/` created exclusively —
 *  the O_EXCL create is the claim, so exactly one of any number of
 *  concurrent processes consumes a given ticket and the rest see
 *  EEXIST. (The previous single JSON store was rewritten whole on
 *  every consume: two processes could both read "unused", both write,
 *  and both dispatch.) Files older than the TTL plus the future-skew
 *  allowance are pruned by mtime on every consume (a record younger
 *  than that can still belong to a ticket that verifies — one minted
 *  on a slightly-ahead clock stays valid for TTL + skew — so pruning
 *  at the bare TTL could re-arm it). A corrupt or partial store state
 *  fails closed. Throws CliError("sha-mismatch") when the ticket was
 *  already consumed. */
export function consumeTicket(dir: string, ticket: string, now: number = Date.now()): void {
  const digest = createHash("sha256").update(ticket, "utf8").digest("hex");
  // Legacy store (written by older versions): a digest recorded there
  // stays consumed. Read-only — a corrupt legacy file fails closed,
  // exactly as it did when it was the live store.
  if (isTicketConsumed(dir, ticket)) throw alreadyUsedError();
  const cdir = join(dir, CONSUMED_DIR);
  if (existsSync(cdir) && !statSync(cdir).isDirectory()) throw consumedDirError(cdir, "is not a directory");
  try { mkdirSync(cdir, { recursive: true, mode: STATE_DIR_MODE }); }
  catch { if (!existsSync(cdir) || !statSync(cdir).isDirectory()) throw consumedDirError(cdir, "could not be created"); }
  let entries: string[];
  try { entries = readdirSync(cdir); }
  catch { throw consumedDirError(cdir, "could not be listed"); }
  for (const name of entries) {
    if (!DIGEST_FILE_RE.test(name)) continue; // not a digest record — not ours to prune
    const p = join(cdir, name);
    try {
      if (now - statSync(p).mtimeMs > TICKET_TTL_MS + FUTURE_SKEW_MS) rmSync(p, { force: true });
    } catch { /* vanished mid-prune (another process pruned it) — fine */ }
  }
  try {
    writeFileSync(join(cdir, digest), `${now}\n`, { mode: STATE_FILE_MODE, flag: "wx" });
  } catch (e) {
    if ((e as { code?: unknown })?.code === "EEXIST") throw alreadyUsedError();
    throw consumedDirError(cdir, "could not record the ticket");
  }
}

/** Verify, then consume. The pair every live ticketed run performs at
 *  its point of no return (after every other local check, before the
 *  dispatch it authorizes). */
export function verifyAndConsumeTicket(dir: string, ticket: string, domain: string, preimage: string, opts: VerifyTicketOpts = {}): void {
  verifyTicket(dir, ticket, domain, preimage, opts);
  consumeTicket(dir, ticket, opts.now);
}
