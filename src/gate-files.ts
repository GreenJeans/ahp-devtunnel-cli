/** One-call write-gate file management for `cli send` (2026-12-03).
 *
 *  The manual dance per ticketed send used to be: create `.write-enabled`,
 *  append the session URI to `.write-sessions`, run prompt, remember to
 *  remove both. `withWriteGateFiles` folds that into one call and restores
 *  the exact prior state in `finally` — gates are off after every send,
 *  success or failure, with nothing left to forget.
 *
 *  Safety rails:
 *  - Refuses if `.write-enabled` already exists: another send's gate is up
 *    (or a crashed send left one) — never stomp it.
 *  - Restores `.write-sessions` byte-for-byte (or deletes it if this call
 *    created it), so pre-existing allowlist entries survive untouched.
 *  - The gate only opens the file-level tier; the per-connection chat
 *    allowlist + canary + ticket-hash checks in prompt.ts are unchanged. */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WRITE_FLAG_FILE, WRITE_SESSIONS_FILE } from "./capability.js";

export class GateFilesError extends Error {}

/** Flag-only variant for spawn: `.write-enabled` up during fn, removed in
 *  finally, refuse-if-exists. The per-connection gate (exact minted URI)
 *  is constructed in code by the caller; `.write-sessions` is prompt's
 *  list and stays untouched. */
export async function withWriteFlag<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const flagPath = join(dir, WRITE_FLAG_FILE);
  if (existsSync(flagPath)) {
    throw new GateFilesError(
      `${WRITE_FLAG_FILE} already present — another send's gate is up (or a crashed send left one). Refusing to stomp it; remove it manually if it's stale.`,
    );
  }
  writeFileSync(flagPath, "");
  try {
    return await fn();
  } finally {
    rmSync(flagPath, { force: true });
  }
}

export async function withWriteGateFiles<T>(
  dir: string,
  sessionUri: string,
  fn: () => Promise<T>,
): Promise<T> {
  const flagPath = join(dir, WRITE_FLAG_FILE);
  const sessionsPath = join(dir, WRITE_SESSIONS_FILE);
  if (existsSync(flagPath)) {
    throw new GateFilesError(
      `${WRITE_FLAG_FILE} already present — another send's gate is up (or a crashed send left one). Refusing to stomp it; remove it manually if it's stale.`,
    );
  }
  const priorSessions = existsSync(sessionsPath) ? readFileSync(sessionsPath, "utf8") : null;
  const alreadyListed = priorSessions
    ?.split(/\r?\n/)
    .some((line) => line.trim() === sessionUri) ?? false;
  writeFileSync(flagPath, "");
  if (!alreadyListed) {
    const sep = priorSessions && !priorSessions.endsWith("\n") ? "\n" : "";
    writeFileSync(sessionsPath, (priorSessions ?? "") + sep + sessionUri + "\n");
  }
  try {
    return await fn();
  } finally {
    rmSync(flagPath, { force: true });
    if (priorSessions === null) rmSync(sessionsPath, { force: true });
    else writeFileSync(sessionsPath, priorSessions);
  }
}
