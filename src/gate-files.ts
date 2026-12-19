/** One-call write-gate file management for `cli send` (2026-12-03).
 *
 *  The manual dance per ticketed send used to be: create `.write-enabled`,
 *  append the session URI to `.write-sessions`, run prompt, remember to
 *  remove both. `withWriteGateFiles` folds that into one call and restores
 *  the exact prior state in `finally` — gates are off after every send,
 *  success or failure. SIGINT/SIGTERM during the call restore the same
 *  prior state before exiting nonzero (130/143). SIGKILL or a hard crash
 *  cannot be caught: the next send takes the stale flag over when it is
 *  empty or names a dead pid on this host (D-0393, `lock-takeover` line);
 *  any other leftover still blocks until removed by hand. Also delete the stray
 *  session line the killed send appended to `.write-sessions` — otherwise
 *  the next gated send for that session sees it as already listed, never
 *  appends, and restores it back afterwards, making it a permanent
 *  allowlist entry.
 *
 *  Safety rails:
 *  - Refuses if `.write-enabled` already exists: another send's gate is up
 *    (or a crashed send left one) — never stomp it. Creation is exclusive
 *    (O_EXCL): the old existsSync-then-write sequence let two
 *    processes both observe "no flag" and both create it.
 *  - Cleanup is ownership-checked: the flag carries a random owner
 *    token written at creation, and a process removes the flag only when
 *    the content still matches its token — if this call's flag was
 *    removed as stale and another send created its own, this call's
 *    cleanup leaves the new gate standing. `.write-sessions` needs no
 *    token: the exclusive flag is the mutex that serializes its
 *    snapshot/restore. The snapshot is taken only after the flag is
 *    held, and the restore runs only when ownership is still held at
 *    cleanup — a call that lost its flag mid-run leaves the sessions
 *    file to the later send that now owns the gate (restoring a stale
 *    snapshot would clobber that send's allowlist state; this call's
 *    own appended line then leaks, the same accepted hazard as a
 *    SIGKILLed send's, cleared by hand with the stale flag).
 *  - Restores `.write-sessions` byte-for-byte (or deletes it if this call
 *    created it), so pre-existing allowlist entries survive untouched.
 *  - Refuses while the `.read-only` latch is present (envelope.ts), before
 *    any gate file is touched — every caller inherits the latch.
 *  - The gate only opens the file-level tier; the per-connection chat
 *    allowlist + canary + ticket-hash checks in prompt.ts are unchanged. */
import { chmodSync, existsSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { STATE_FILE_MODE } from "./state-dir.js";
import { appendActionLog } from "./action-log-append.js";
import { loadWriteGate, READ_ONLY_FILE, WRITE_FLAG_FILE, WRITE_SESSIONS_FILE, type WriteGate } from "./capability.js";

export class GateFilesError extends Error {}

/** The `.read-only` latch, checked before any gate file is touched. The
 *  CLI refuses earlier (envelope.ts) with the same meaning; this is the
 *  backstop every gate-helper caller inherits. */
function assertNotReadOnly(dir: string): void {
  if (existsSync(join(dir, READ_ONLY_FILE))) {
    throw new GateFilesError(`read-only latch is set (${join(dir, READ_ONLY_FILE)} present) — refusing to open a write gate; remove the file to allow writes again`);
  }
}

/** writeFileSync's `mode` applies only when the file is created; chmod
 *  afterwards so a pre-existing lax-mode file is tightened to 0600 too. */
function writeStateFile(path: string, data: string | Buffer): void {
  writeFileSync(path, data, { mode: STATE_FILE_MODE });
  chmodSync(path, STATE_FILE_MODE);
}

/** Stale-lock takeover (D-0393 / DP-14).
 *
 *  The flag records `<owner-uuid> pid=<pid> host=<hostname>`. When the
 *  exclusive create hits EEXIST, the existing flag is classified:
 *  - `empty`    — zero bytes / whitespace: no owner at all (a crash between
 *                 create and write, or a hand-made `touch`) → taken over.
 *  - `dead-pid` — names a pid on THIS host that no longer exists
 *                 (kill(pid, 0) → ESRCH) → taken over.
 *  - `live-pid` — the pid exists (EPERM counts: it exists, another user)
 *                 → never taken; the refuse-to-stomp error stands.
 *  - `foreign-host` — names a pid on another host: liveness cannot be
 *                 checked from here → refused.
 *  - `legacy`   — a token with no pid (an older CLI's flag): liveness is
 *                 unknowable → refused, remove by hand as before.
 *  Takeover is a rename of the stale file to a unique sidecar name, a
 *  re-read of the renamed bytes (they must equal what was judged stale —
 *  if another process replaced the flag in between, its flag is put back
 *  with link(), which cannot clobber), then the normal O_EXCL create. Two
 *  racing takers: only one rename succeeds; the loser's create then sees
 *  the winner's live flag and refuses. Each takeover emits one
 *  `lock-takeover` line on stderr and in the action log naming the
 *  prior state. */
export type FlagState =
  | { kind: "empty" }
  | { kind: "dead-pid"; pid: number; owner: string }
  | { kind: "live-pid"; pid: number; owner: string }
  | { kind: "foreign-host"; pid: number; host: string; owner: string }
  | { kind: "legacy"; owner: string };

export const flagContent = (owner: string, pid = process.pid, host = hostname()): string => `${owner} pid=${pid} host=${host}\n`;

/** kill(pid, 0): true unless the process is definitely gone (ESRCH). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as { code?: unknown }).code !== "ESRCH"; }
}

export function classifyFlag(content: string, alive: (pid: number) => boolean = pidAlive, thisHost = hostname()): FlagState {
  const t = content.trim();
  if (t === "") return { kind: "empty" };
  const owner = t.split(/\s+/)[0];
  const pidM = /(?:^|\s)pid=(\d+)(?:\s|$)/.exec(t);
  if (!pidM) return { kind: "legacy", owner };
  const pid = Number(pidM[1]);
  const hostM = /(?:^|\s)host=(\S+)/.exec(t);
  if (hostM && hostM[1] !== thisHost) return { kind: "foreign-host", pid, host: hostM[1], owner };
  return alive(pid) ? { kind: "live-pid", pid, owner } : { kind: "dead-pid", pid, owner };
}

const describeFlag = (s: FlagState): string =>
  s.kind === "empty" ? "empty (no owner recorded)"
  : s.kind === "dead-pid" ? `dead pid ${s.pid}`
  : s.kind === "live-pid" ? `live pid ${s.pid}`
  : s.kind === "foreign-host" ? `pid ${s.pid} on another host (${s.host}) — liveness not checkable here`
  : "no pid recorded (older CLI flag) — liveness unknowable";

function staleRefusal(state: FlagState | null): GateFilesError {
  const why = state ? ` Holder: ${describeFlag(state)}.` : "";
  return new GateFilesError(
    `${WRITE_FLAG_FILE} already present — another send's gate is up (or a crashed send left one).${why} Refusing to stomp it; remove it manually if it's stale, and remove the ${WRITE_SESSIONS_FILE} line the dead send appended too — left behind, that line is never restored away and becomes a permanent allowlist entry.`,
  );
}

export interface TakeoverEvent { flag: string; prior: "empty" | "dead-pid"; priorPid: number | null; priorOwner: string | null }

/** Default sink: one stderr line + one action-log line in the flag's dir.
 *  A log failure never blocks the takeover (it only warns). */
function logTakeover(dir: string, ev: TakeoverEvent, warn: (s: string) => void): void {
  warn(`lock-takeover: ${ev.flag} prior=${ev.prior}${ev.priorPid !== null ? ` pid=${ev.priorPid}` : ""} newPid=${process.pid}`);
  const err = appendActionLog(dir, {
    ts: new Date().toISOString(), command: "lock-takeover", host: null, session: null, ticket: null,
    params: { flag: WRITE_FLAG_FILE, prior: ev.prior, priorPid: ev.priorPid, newPid: process.pid },
    result: "ok", certainty: "verified", phase: "outcome", attempt: randomUUID(),
  });
  if (err !== undefined) warn(`warning: lock-takeover could not be recorded in the action log (${err})`);
}

/** Exclusive create that never exposes an empty flag: the content is
 *  written to a private temp file first and link()ed into place — link
 *  is atomic and fails EEXIST like O_EXCL. (A plain `wx` write leaves a
 *  window between open and write where a racing process would read an
 *  empty flag and, under the takeover rule, take a live gate.) */
function tryCreate(flagPath: string, owner: string): boolean {
  const tmp = `${flagPath}.new-${owner}`;
  writeFileSync(tmp, flagContent(owner), { flag: "wx", mode: STATE_FILE_MODE });
  try {
    linkSync(tmp, flagPath);
    return true;
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === "EEXIST") return false;
    throw e;
  } finally { rmSync(tmp, { force: true }); }
}

/** Create the write flag exclusively (atomic link, see tryCreate) holding a
 *  random owner token + this pid/host, and return the token. EEXIST:
 *  take over an empty or dead-pid flag (see above), otherwise the
 *  refuse-to-stomp GateFilesError. The check and the create are one
 *  syscall, so two processes cannot both win. */
function createFlagExclusive(flagPath: string, opts: GateOptions = {}): string {
  const owner = randomUUID();
  if (!tryCreate(flagPath, owner)) {
    let content: string;
    try { content = readFileSync(flagPath, "utf8"); }
    catch (e) {
      // Vanished between EEXIST and read (its owner released it): one more try.
      if ((e as { code?: unknown }).code === "ENOENT" && tryCreate(flagPath, owner)) { chmodSync(flagPath, STATE_FILE_MODE); return owner; }
      throw staleRefusal(null);
    }
    const state = classifyFlag(content, opts.pidAlive ?? pidAlive);
    if (state.kind !== "empty" && state.kind !== "dead-pid") throw staleRefusal(state);
    const aside = `${flagPath}.stale-${randomUUID()}`;
    try { renameSync(flagPath, aside); }
    catch { throw staleRefusal(state); } // another taker won the rename
    const moved = readFileSync(aside, "utf8");
    if (moved !== content) {
      // Replaced between our read and rename: not the flag we judged. Put it back (link never clobbers).
      try { linkSync(aside, flagPath); } catch { /* a newer flag already stands */ }
      rmSync(aside, { force: true });
      throw staleRefusal(classifyFlag(moved, opts.pidAlive ?? pidAlive));
    }
    rmSync(aside, { force: true });
    if (!tryCreate(flagPath, owner)) throw staleRefusal(null);
    const ev: TakeoverEvent = { flag: flagPath, prior: state.kind, priorPid: state.kind === "dead-pid" ? state.pid : null, priorOwner: state.kind === "dead-pid" ? state.owner : null };
    if (opts.onTakeover) opts.onTakeover(ev);
    else logTakeover(dirname(flagPath), ev, opts.warn ?? ((s) => console.error(s)));
  }
  chmodSync(flagPath, STATE_FILE_MODE);
  return owner;
}

/** Remove the flag only if it still carries `owner`'s token. Returns
 *  true when this call's flag was there to remove (ownership held
 *  through cleanup). A flag whose content differs belongs to a later
 *  send (this call's flag was removed as stale and a new gate created)
 *  and is left standing; a flag that is already gone means ownership
 *  was lost mid-run. Both return false. */
function removeOwnedFlag(flagPath: string, owner: string): boolean {
  let content: string;
  try { content = readFileSync(flagPath, "utf8"); }
  catch { return false; } // already gone (or unreadable): ownership not held
  if (content.trim().split(/\s+/)[0] !== owner) return false;
  rmSync(flagPath, { force: true });
  return true;
}

export interface GateOptions {
  /** Called after a signal-triggered restore; defaults to process.exit.
   *  Injectable so tests can observe the restore without dying. */
  exit?: (code: number) => void;
  /** Liveness probe for a pid named in an existing flag (default kill(pid, 0)). */
  pidAlive?: (pid: number) => boolean;
  /** Takeover sink; default writes the `lock-takeover` stderr + action-log line. */
  onTakeover?: (ev: TakeoverEvent) => void;
  /** stderr writer for the default takeover sink. */
  warn?: (s: string) => void;
}

const SIGNAL_EXIT: Record<"SIGINT" | "SIGTERM", number> = { SIGINT: 130, SIGTERM: 143 };

/** Run fn with SIGINT/SIGTERM handlers that call `restore` (once, sync) and
 *  then exit nonzero. Normal completion/throw also restores via finally.
 *  Handlers are removed afterwards so the process's default signal
 *  behaviour returns. */
async function withSignalRestore<T>(restore: () => void, fn: () => Promise<T>, opts: GateOptions): Promise<T> {
  let done = false;
  const restoreOnce = () => { if (done) return; done = true; restore(); };
  const handlers = (Object.keys(SIGNAL_EXIT) as (keyof typeof SIGNAL_EXIT)[]).map((sig) => {
    const h = () => {
      try { restoreOnce(); }
      finally { (opts.exit ?? ((c: number) => process.exit(c)))(SIGNAL_EXIT[sig]); }
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  try {
    return await fn();
  } finally {
    for (const [sig, h] of handlers) process.removeListener(sig, h);
    restoreOnce();
  }
}

/** Flag-only variant for spawn: `.write-enabled` up during fn, removed in
 *  finally, refuse-if-exists. The per-connection gate (exact minted URI)
 *  is constructed in code by the caller; `.write-sessions` is prompt's
 *  list and stays untouched. */
export async function withWriteFlag<T>(dir: string, fn: () => Promise<T>, opts: GateOptions = {}): Promise<T> {
  assertNotReadOnly(dir);
  const flagPath = join(dir, WRITE_FLAG_FILE);
  const owner = createFlagExclusive(flagPath, opts);
  return withSignalRestore(() => removeOwnedFlag(flagPath, owner), fn, opts);
}

export async function withWriteGateFiles<T>(
  dir: string,
  sessionUri: string,
  fn: () => Promise<T>,
  opts: GateOptions = {},
): Promise<T> {
  assertNotReadOnly(dir);
  const flagPath = join(dir, WRITE_FLAG_FILE);
  const sessionsPath = join(dir, WRITE_SESSIONS_FILE);
  // The exclusive create is the entry gate (and the mutex for the
  // sessions snapshot/restore below): a concurrent send refuses here.
  const owner = createFlagExclusive(flagPath, opts);
  let priorSessions: Buffer | null;
  try {
    // Snapshot AFTER the flag is held — under the mutex, so the bytes
    // are a state this call owns — as raw bytes so restore is
    // byte-for-byte even for content that isn't valid UTF-8 (a utf8
    // string round-trip would replace it).
    priorSessions = existsSync(sessionsPath) ? readFileSync(sessionsPath) : null;
    const alreadyListed = priorSessions
      ?.toString("utf8")
      .split(/\r?\n/)
      .some((line) => line.trim() === sessionUri) ?? false;
    if (!alreadyListed) {
      const prior = priorSessions ?? Buffer.alloc(0);
      const sep = prior.length > 0 && prior[prior.length - 1] !== 0x0a ? "\n" : "";
      writeStateFile(sessionsPath, Buffer.concat([prior, Buffer.from(sep + sessionUri + "\n", "utf8")]));
    }
  } catch (e) {
    removeOwnedFlag(flagPath, owner);
    throw e;
  }
  return withSignalRestore(() => {
    // Restore the sessions file only when flag ownership was actually
    // held at cleanup: if a later send took the gate over, the file is
    // that send's state now and a stale snapshot would clobber it.
    if (!removeOwnedFlag(flagPath, owner)) return;
    if (priorSessions === null) rmSync(sessionsPath, { force: true });
    else writeStateFile(sessionsPath, priorSessions);
  }, fn, opts);
}

/** send's gate: with --dry-run, fn runs with NO gate files touched and no
 *  writeGate (undefined → every write denied at the transport). Otherwise
 *  withWriteGateFiles is up and fn gets the gate loaded from those files. */
export function withSendGate<T>(
  dir: string, sessionUri: string, dryRun: boolean,
  fn: (gate: WriteGate | undefined) => Promise<T>, opts: GateOptions = {},
): Promise<T> {
  if (dryRun) return fn(undefined);
  return withWriteGateFiles(dir, sessionUri, async () => fn(loadWriteGate(dir).gate), opts);
}

/** spawn / spawn-send gate: with --dry-run, no flag file and no writeGate.
 *  Otherwise `.write-enabled` is up and fn gets an enabled gate scoped to
 *  exactly the client-minted `channels`. */
export function withSpawnGate<T>(
  dir: string, channels: string[], dryRun: boolean,
  fn: (gate: WriteGate | undefined) => Promise<T>, opts: GateOptions = {},
): Promise<T> {
  if (dryRun) return fn(undefined);
  return withWriteFlag(dir, async () => fn({ enabled: true, channels: new Set(channels) }), opts);
}
