/** The standing envelope (Cluster H slice 2): a pre-minted,
 *  operator-issued authorization mandate the MCP server holds and
 *  spends against, covering a ruled subset of MCP tool actions —
 *  so a caller driving a session conversationally does not need a
 *  fresh per-action ticket per message, while everything outside
 *  the envelope keeps the per-action ticket discipline exactly.
 *
 *  Relationship to the other "envelopes" in this tree, named to
 *  prevent confusion: src/envelope.ts is the *safety* envelope
 *  (target policy, read-only latch, host-bound ticket preimages);
 *  this module is the *standing* envelope, an authorization object.
 *  The D-0595/D-0597 lifecycle envelope is a third thing — an event
 *  record shape — and the H2 DONE carries the conformance analysis:
 *  the mandate cannot be that shape (events are immutable point
 *  records; a mandate is mutable state with a countdown), so the
 *  divergence is named and priced there, and what is shared
 *  (envelope-id attribution in the action log, session + host
 *  identity keys) is adopted here.
 *
 *  Shape and discipline:
 *  - A mandate is a signed JSON file in the state dir
 *    (`envelopes/<id>.json`, 0600): {v, id, seat, hostScope,
 *    actions, uriAllowlist, budget, issuedAtMs, expiresAtMs, mac}.
 *    The mac is HMAC-SHA256 over the canonical contents, keyed by
 *    the per-install ticket secret (src/tickets.ts) in the
 *    `standing-envelope` domain — minting needs the secret, exactly
 *    as ticket minting does, and tampering with any field (budget
 *    raised, actions widened, expiry extended) fails verification.
 *  - Minting is an operator act through the CLI (`envelope mint`);
 *    nothing under src/mcp/ mints (the H1 structural scan covers
 *    this module's consumers: the server side imports only the
 *    check/spend functions).
 *  - The caller references an envelope by id only. The id is not a
 *    bearer secret: without the signed mandate file server-side it
 *    grants nothing, and the server binds the envelope to its
 *    start-configured seat and the configured host scope.
 *  - Spend state is server-held: one claim file per spend under
 *    `envelopes/<id>.spends/`, created under an exclusive lock, so
 *    the countdown survives restarts and two processes cannot both
 *    spend the last unit. A spend is recorded ONLY on a verified
 *    dispatch (a host refusal does not consume budget — the ticket
 *    layer's non-burn rule, carried over).
 *  - Expiry and exhaustion are hard stops with their own refusal
 *    classes; there is no fallback to ticketless operation (a
 *    caller may still present a per-action ticket for the same
 *    action — that path is unchanged).
 *  - Revocation is operator-side: `envelope revoke` drops a marker
 *    file the server checks on every call; deleting the mandate
 *    file revokes it too (a missing mandate verifies as nothing).
 *
 *  The covered action set is Tyler's ruling (walk of 2026-12-21),
 *  encoded as data below: the seven INTERACT tools, archive,
 *  publish, toggle, reorder, and the files constructive four
 *  (write/mkdir/move/copy, URI-allowlist-bound). Spawn, dispose,
 *  dispose-chat, and files delete are NEVER covered — minting an
 *  envelope that names one refuses at mint time, and presenting
 *  an envelope for one refuses at call time. Gate answers are not
 *  an action class here at all: answer_question under an envelope
 *  still refuses tool-confirmation payloads (the tool layer's
 *  check runs before envelope admission). */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "./envelope.js";
import { CliError } from "./json-output.js";
import { STATE_DIR_MODE, STATE_FILE_MODE } from "./state-dir.js";
import { ticketSecret } from "./tickets.js";

export const ENVELOPES_DIR = "envelopes";
export const ENVELOPE_DOMAIN = "standing-envelope";
export const DEFAULT_ENVELOPE_BUDGET = 200;
export const DEFAULT_ENVELOPE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ENVELOPE_BUDGET = 100_000;

/** MCP tool names a standing envelope may cover (Tyler's ruling,
 *  walk of 2026-12-21). Order is the canonical mint order. */
export const ENVELOPABLE_ACTIONS: readonly string[] = [
  "send_turn", "queue_turn", "unqueue", "cancel_turn", "answer_question", "set_draft", "mark_read",
  "archive_session", "publish_bundle", "toggle_customization", "reorder_queue",
  "files_write", "files_mkdir", "files_move", "files_copy",
];
/** MCP tool names an envelope NEVER covers (ruled per-action
 *  ticketed forever). */
export const NEVER_ENVELOPED_ACTIONS: readonly string[] = [
  "new_session", "dispose_session", "dispose_chat", "files_delete",
];
/** The files actions, which additionally require the envelope's
 *  URI allowlist to cover every target URI. */
export const FILES_ENVELOPE_ACTIONS: readonly string[] = [
  "files_write", "files_mkdir", "files_move", "files_copy",
];

const ENVELOPE_ID_RE = /^env\.(\d+)\.([0-9a-f]{16})$/;

export interface StandingEnvelope {
  v: 1;
  id: string;
  /** The seat the envelope was minted for; a server started as any
   *  other seat cannot spend it. */
  seat: string;
  /** Host scope (ticket convention: `tunnel:<selector as typed>`
   *  or the normalized direct URL). One host per envelope. */
  hostScope: string;
  /** Covered MCP tool names (subset of ENVELOPABLE_ACTIONS). */
  actions: string[];
  /** URI allowlist binding the files actions; empty = no files
   *  coverage. An entry covers itself and everything under it at a
   *  `/` boundary (a folder tree bound — deliberately broader than
   *  a per-action ticket's exact-URI pin; see uriCoveredBy). */
  uriAllowlist: string[];
  /** Total actions the envelope may ever spend. */
  budget: number;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface StoredEnvelope extends StandingEnvelope { mac: string }

/** A refusal from the envelope layer, carrying the MCP refusal
 *  class (the tool layer surfaces it verbatim as the isError
 *  result's error field). CLI surfaces convert it to a CliError. */
export class StandingEnvelopeError extends Error {
  constructor(readonly problem: string, message: string) {
    super(message);
    this.name = "StandingEnvelopeError";
  }
}

const envelopesDir = (dir: string): string => join(dir, ENVELOPES_DIR);
const mandatePath = (dir: string, id: string): string => join(envelopesDir(dir), `${id}.json`);
const revokedPath = (dir: string, id: string): string => join(envelopesDir(dir), `${id}.revoked`);
const spendsDir = (dir: string, id: string): string => join(envelopesDir(dir), `${id}.spends`);
const lockPath = (dir: string, id: string): string => join(envelopesDir(dir), `${id}.lock`);

export function isEnvelopeId(id: unknown): id is string {
  return typeof id === "string" && ENVELOPE_ID_RE.test(id);
}

function envelopeMac(secret: Buffer, m: StandingEnvelope): string {
  return createHmac("sha256", secret).update(`${ENVELOPE_DOMAIN}\n${canonicalJson(m)}`, "utf8").digest("hex");
}

export interface MintEnvelopeInput {
  seat: string;
  hostScope: string;
  actions: readonly string[];
  uriAllowlist?: readonly string[];
  budget?: number;
  /** Defaults to DEFAULT_ENVELOPE_TTL_MS from the mint instant. */
  expiresInMs?: number;
}

/** Mint a standing envelope: validate the ruled bounds, sign the
 *  mandate, write it exclusively. Mint-time refusals are CliError
 *  (the mint surface is the CLI): a never-enveloped or unknown
 *  action, files coverage without a URI allowlist, a non-positive
 *  budget, or a non-positive lifetime each refuse BEFORE anything
 *  is written — an envelope that names what it may not cover is
 *  never issued, not issued-and-refused-later. */
export function mintStandingEnvelope(dir: string, input: MintEnvelopeInput, now: number = Date.now()): StoredEnvelope {
  const fail = (why: string): CliError => new CliError("usage", `envelope mint: ${why}`);
  if (!input.seat?.trim()) throw fail("--seat is required (the seat the envelope is minted for)");
  if (!input.hostScope?.trim()) throw fail("a host target is required (the envelope covers exactly one host)");
  if (!input.actions.length) throw fail("--actions is required (the covered MCP tool names, comma-separated)");
  const actions: string[] = [];
  for (const a of input.actions) {
    if (NEVER_ENVELOPED_ACTIONS.includes(a)) {
      throw fail(`${a} is never covered by a standing envelope (ruled per-action-ticketed forever) — refusing to mint`);
    }
    if (!ENVELOPABLE_ACTIONS.includes(a)) {
      throw fail(`unknown or non-envelopable action ${JSON.stringify(a)} — envelopable: ${ENVELOPABLE_ACTIONS.join(", ")}`);
    }
    if (!actions.includes(a)) actions.push(a);
  }
  const uriAllowlist = [...new Set((input.uriAllowlist ?? []).map((u) => u.trim()).filter(Boolean))];
  if (actions.some((a) => FILES_ENVELOPE_ACTIONS.includes(a)) && uriAllowlist.length === 0) {
    throw fail("files actions are covered but no --uri allowlist was given — an envelope without a URI allowlist covers NO files actions; name the folder tree(s) it may touch");
  }
  const budget = input.budget ?? DEFAULT_ENVELOPE_BUDGET;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > MAX_ENVELOPE_BUDGET) {
    throw fail(`--budget must be an integer between 1 and ${MAX_ENVELOPE_BUDGET} (got ${String(input.budget)})`);
  }
  const ttl = input.expiresInMs ?? DEFAULT_ENVELOPE_TTL_MS;
  if (!Number.isFinite(ttl) || ttl <= 0) throw fail("--expires-in must be a positive duration");
  const mandate: StandingEnvelope = {
    v: 1,
    id: `env.${now}.${randomBytes(8).toString("hex")}`,
    seat: input.seat.trim(),
    hostScope: input.hostScope,
    actions,
    uriAllowlist,
    budget,
    issuedAtMs: now,
    expiresAtMs: now + Math.floor(ttl),
  };
  const stored: StoredEnvelope = { ...mandate, mac: envelopeMac(ticketSecret(dir, true), mandate) };
  mkdirSync(envelopesDir(dir), { recursive: true, mode: STATE_DIR_MODE });
  try {
    writeFileSync(mandatePath(dir, mandate.id), `${JSON.stringify(stored, null, 2)}\n`, { mode: STATE_FILE_MODE, flag: "wx" });
  } catch (e) {
    if ((e as { code?: unknown })?.code === "EEXIST") throw fail(`envelope id collision at ${mandate.id} — re-run the mint`);
    throw e;
  }
  return stored;
}

/** Read + verify a mandate. Any problem is a StandingEnvelopeError:
 *  a malformed id or missing file is envelope-not-found (the id is
 *  a caller-supplied reference, never a path), a malformed file is
 *  envelope-malformed, a bad mac is envelope-forged. Verification
 *  never creates the ticket secret: with no secret on disk, nothing
 *  was minted under this install, so nothing can verify. */
export function readStandingEnvelope(dir: string, id: string): StoredEnvelope {
  if (!isEnvelopeId(id)) throw new StandingEnvelopeError("envelope-not-found", `no standing envelope ${JSON.stringify(id)} (not an envelope id)`);
  const path = mandatePath(dir, id);
  if (!existsSync(path)) throw new StandingEnvelopeError("envelope-not-found", `no standing envelope ${id} in this state dir (never minted here, or revoked by deletion)`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new StandingEnvelopeError("envelope-malformed", `standing envelope ${id} is not valid JSON — refusing to honour it`); }
  const m = raw as Partial<StoredEnvelope> | null;
  const bad = (why: string): StandingEnvelopeError => new StandingEnvelopeError("envelope-malformed", `standing envelope ${id} is malformed (${why}) — refusing to honour it`);
  if (typeof m !== "object" || m === null || Array.isArray(m)) throw bad("not an object");
  if (m.v !== 1 || m.id !== id) throw bad("version/id mismatch");
  if (typeof m.seat !== "string" || !m.seat || typeof m.hostScope !== "string" || !m.hostScope) throw bad("seat/hostScope missing");
  if (!Array.isArray(m.actions) || m.actions.some((a) => typeof a !== "string")) throw bad("actions is not a string array");
  if (!Array.isArray(m.uriAllowlist) || m.uriAllowlist.some((u) => typeof u !== "string")) throw bad("uriAllowlist is not a string array");
  if (!Number.isSafeInteger(m.budget) || (m.budget as number) < 1) throw bad("budget is not a positive integer");
  if (!Number.isSafeInteger(m.issuedAtMs) || !Number.isSafeInteger(m.expiresAtMs)) throw bad("timestamps are not integers");
  if (typeof m.mac !== "string" || !/^[0-9a-f]{64}$/.test(m.mac)) throw bad("mac missing or malformed");
  const mandate: StandingEnvelope = {
    v: 1, id, seat: m.seat, hostScope: m.hostScope,
    actions: m.actions as string[], uriAllowlist: m.uriAllowlist as string[],
    budget: m.budget as number, issuedAtMs: m.issuedAtMs as number, expiresAtMs: m.expiresAtMs as number,
  };
  let secret: Buffer;
  try { secret = ticketSecret(dir, false); }
  catch { throw new StandingEnvelopeError("envelope-forged", `standing envelope ${id} cannot verify (no ticket secret in this state dir — nothing was minted under this install)`); }
  const expected = envelopeMac(secret, mandate);
  const a = Buffer.from(expected, "hex"); const b = Buffer.from(m.mac, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new StandingEnvelopeError("envelope-forged", `standing envelope ${id} fails verification (contents altered since mint, or minted under another install's secret) — refusing to honour it`);
  }
  return { ...mandate, mac: m.mac };
}

/** Every envelope id with a mandate file in this state dir. */
export function listEnvelopeIds(dir: string): string[] {
  const d = envelopesDir(dir);
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .filter((id) => isEnvelopeId(id))
    .sort();
}

export function envelopeRevoked(dir: string, id: string): boolean {
  return existsSync(revokedPath(dir, id));
}

/** Operator-side revocation: drop the marker the server checks on
 *  every call. Idempotent. */
export function revokeStandingEnvelope(dir: string, id: string): void {
  mkdirSync(envelopesDir(dir), { recursive: true, mode: STATE_DIR_MODE });
  writeFileSync(revokedPath(dir, id), `${new Date().toISOString()}\n`, { mode: STATE_FILE_MODE });
}

/** Spends recorded so far (one claim file per spend). */
export function envelopeSpendCount(dir: string, id: string): number {
  const d = spendsDir(dir, id);
  if (!existsSync(d)) return 0;
  return readdirSync(d).filter((f) => f.startsWith("spend-")).length;
}

export type EnvelopeStatus = "active" | "expired" | "revoked" | "exhausted";

/** Status at an instant. Revocation outranks expiry (the operator's
 *  act is the news); exhaustion is a state, not a refusal to exist. */
export function envelopeStatus(dir: string, m: StandingEnvelope, now: number = Date.now()): EnvelopeStatus {
  if (envelopeRevoked(dir, m.id)) return "revoked";
  if (now >= m.expiresAtMs) return "expired";
  if (envelopeSpendCount(dir, m.id) >= m.budget) return "exhausted";
  return "active";
}

/** Live for the one-active-envelope binding: minted, verifiable,
 *  unrevoked, unexpired. Exhaustion does NOT release a binding —
 *  a second envelope is refused until the first expires or is
 *  revoked (the brief's rule, as written). */
export function envelopeLive(dir: string, id: string, now: number = Date.now()): boolean {
  try {
    const m = readStandingEnvelope(dir, id);
    return !envelopeRevoked(dir, id) && now < m.expiresAtMs;
  } catch { return false; }
}

/** URI coverage: an allowlist entry covers itself and everything
 *  under it at a `/` boundary — the envelope names folder trees,
 *  where a per-action ticket pins exact URIs. A sibling whose name
 *  merely shares a string prefix (`/ws2` under entry `/ws`) is NOT
 *  covered: the boundary is the path separator. */
export function uriCoveredBy(allowlist: readonly string[], uri: string): boolean {
  for (const entry of allowlist) {
    if (uri === entry) return true;
    const prefix = entry.endsWith("/") ? entry : `${entry}/`;
    if (uri.startsWith(prefix)) return true;
  }
  return false;
}

export interface EnvelopeCheck {
  envelope: StoredEnvelope;
  /** Budget remaining BEFORE this action (the spend happens after
   *  a verified dispatch). */
  remaining: number;
}

/** Full admission check for one enveloped action, in refusal order:
 *  mandate (exists, verifies) → seat → host → revoked → expired →
 *  action covered → files URI allowlist → budget remaining. Pure:
 *  checks spend nothing; the spend is spendStandingEnvelope, called
 *  by the tool layer only after the dispatch settles verified. */
export function checkStandingEnvelope(
  dir: string, id: string,
  o: { seat: string; hostScope: string; action: string; targetUris?: readonly string[]; now?: number },
): EnvelopeCheck {
  const now = o.now ?? Date.now();
  const m = readStandingEnvelope(dir, id);
  if (m.seat !== o.seat) {
    throw new StandingEnvelopeError("envelope-seat-mismatch", `standing envelope ${id} was minted for seat ${JSON.stringify(m.seat)}; this server runs as seat ${JSON.stringify(o.seat)} — an envelope is usable only by the seat it names`);
  }
  if (m.hostScope !== o.hostScope) {
    throw new StandingEnvelopeError("envelope-host-mismatch", `standing envelope ${id} covers host ${m.hostScope}, not ${o.hostScope} — an envelope covers exactly the one host it was minted for`);
  }
  if (envelopeRevoked(dir, id)) {
    throw new StandingEnvelopeError("envelope-revoked", `standing envelope ${id} has been revoked by the operator — it authorizes nothing further`);
  }
  if (now >= m.expiresAtMs) {
    throw new StandingEnvelopeError("envelope-expired", `standing envelope ${id} expired at ${new Date(m.expiresAtMs).toISOString()} — mint a fresh envelope; there is no ticketless fallback (a per-action ticket still works)`);
  }
  if (!m.actions.includes(o.action)) {
    throw new StandingEnvelopeError("envelope-action-not-covered", `standing envelope ${id} does not cover ${o.action} (covered: ${m.actions.join(", ")}) — present a per-action ticket for it instead`);
  }
  if (FILES_ENVELOPE_ACTIONS.includes(o.action)) {
    const targets = o.targetUris ?? [];
    if (targets.length === 0) {
      throw new StandingEnvelopeError("envelope-uri-not-allowed", `standing envelope ${id}: ${o.action} named no target URI to check against the allowlist — refusing`);
    }
    for (const t of targets) {
      if (!uriCoveredBy(m.uriAllowlist, t)) {
        throw new StandingEnvelopeError("envelope-uri-not-allowed", `standing envelope ${id} does not cover ${t} (URI allowlist: ${m.uriAllowlist.join(", ") || "(none)"}) — files actions under an envelope stay inside its named folder trees`);
      }
    }
  }
  const spent = envelopeSpendCount(dir, id);
  if (spent >= m.budget) {
    throw new StandingEnvelopeError("envelope-exhausted", `standing envelope ${id} has spent its whole budget (${m.budget} actions) — mint a fresh envelope; there is no ticketless fallback (a per-action ticket still works)`);
  }
  return { envelope: m, remaining: m.budget - spent };
}

/** Exclusive spend lock: an O_EXCL file, spun on briefly, stale
 *  after 30 s (a crashed spender's lock must not wedge the envelope
 *  forever). Held only for a directory count + one file create. */
function withSpendLock<T>(dir: string, id: string, fn: () => T): T {
  mkdirSync(envelopesDir(dir), { recursive: true, mode: STATE_DIR_MODE });
  const path = lockPath(dir, id);
  const deadline = Date.now() + 5000;
  const spin = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { writeFileSync(path, `${process.pid}\n`, { mode: STATE_FILE_MODE, flag: "wx" }); break; }
    catch (e) {
      if ((e as { code?: unknown })?.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(path).mtimeMs > 30_000) { rmSync(path, { force: true }); continue; } } catch { continue; }
      if (Date.now() > deadline) throw new StandingEnvelopeError("envelope-locked", `standing envelope ${id}: spend lock held by another process for over 5s — refusing rather than risk a double spend`);
      Atomics.wait(spin, 0, 0, 5);
    }
  }
  try { return fn(); }
  finally { rmSync(path, { force: true }); }
}

/** Record one spend, AFTER the action's dispatch settled verified.
 *  The claim is the count: one exclusively-created file per spend
 *  under the lock, carrying the audit record (action, target, seat,
 *  server). Re-checks the budget under the lock, so a budget spent
 *  by another process since the admission check refuses here
 *  instead of overspending. */
export function spendStandingEnvelope(
  dir: string, id: string,
  o: { action: string; target: string; seat: string; server: string; now?: number },
): { spent: number; remaining: number } {
  const m = readStandingEnvelope(dir, id);
  return withSpendLock(dir, id, () => {
    const spent = envelopeSpendCount(dir, id);
    if (spent >= m.budget) {
      throw new StandingEnvelopeError("envelope-exhausted", `standing envelope ${id} has spent its whole budget (${m.budget} actions) — the dispatch was verified but the spend could not be recorded inside the budget`);
    }
    const seq = String(spent + 1).padStart(6, "0");
    const claim = join(spendsDir(dir, id), `spend-${seq}-${randomBytes(4).toString("hex")}`);
    mkdirSync(spendsDir(dir, id), { recursive: true, mode: STATE_DIR_MODE });
    const record = { ts: new Date(o.now ?? Date.now()).toISOString(), envelope: id, action: o.action, target: o.target, seat: o.seat, server: o.server };
    writeFileSync(claim, `${JSON.stringify(record)}\n`, { mode: STATE_FILE_MODE, flag: "wx" });
    return { spent: spent + 1, remaining: m.budget - spent - 1 };
  });
}
