/** One-call write-gate file management for `cli send` (2026-12-03).
 *
 *  The manual dance per ticketed send used to be: create `.write-enabled`,
 *  append the session URI to `.write-sessions`, run prompt, remember to
 *  remove both. `withWriteGateFiles` folds that into one call and restores
 *  the exact prior state in `finally` — gates are off after every send,
 *  success or failure. SIGINT/SIGTERM during the call restore the same
 *  prior state before exiting nonzero (130/143). SIGKILL or a hard crash
 *  cannot be caught: the refuse-if-exists rail below then blocks the next
 *  send until the stale flag is removed by hand. Also delete the stray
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
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { STATE_FILE_MODE } from "./state-dir.js";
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

/** Create the write flag exclusively (O_EXCL via flag "wx") holding a
 *  random owner token, and return the token. EEXIST — another send's
 *  gate is up, or a crashed send left one — is the refuse-to-stomp
 *  GateFilesError; the check and the create are one syscall, so two
 *  processes cannot both win. */
function createFlagExclusive(flagPath: string): string {
  const owner = randomUUID();
  try {
    writeFileSync(flagPath, `${owner}\n`, { flag: "wx", mode: STATE_FILE_MODE });
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === "EEXIST") {
      throw new GateFilesError(
        `${WRITE_FLAG_FILE} already present — another send's gate is up (or a crashed send left one). Refusing to stomp it; remove it manually if it's stale, and remove the ${WRITE_SESSIONS_FILE} line the dead send appended too — left behind, that line is never restored away and becomes a permanent allowlist entry.`,
      );
    }
    throw e;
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
  if (content.trim() !== owner) return false;
  rmSync(flagPath, { force: true });
  return true;
}

export interface GateOptions {
  /** Called after a signal-triggered restore; defaults to process.exit.
   *  Injectable so tests can observe the restore without dying. */
  exit?: (code: number) => void;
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
  const owner = createFlagExclusive(flagPath);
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
  const owner = createFlagExclusive(flagPath);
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
