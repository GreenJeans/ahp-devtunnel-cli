/** Connection kill-switch. The connector is one-shot — it connects to an
 *  AHP host only while a command runs, with no daemon — so the switch gates
 *  FUTURE connections: the presence of a `.disconnected` flag file in the
 *  state directory (see state-dir.ts — survives reinstalls) means "do not
 *  connect". Absent = connected, which
 *  keeps the pre-toggle behaviour the default. The flag path is a parameter
 *  everywhere so tests can point it at a temp directory. */
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LEGACY_DIR, STATE_FILE_MODE, stateDir, stateReadPath, type StateDirEnv } from "./state-dir.js";

export const FLAG_FILENAME = ".disconnected";
/** Resolved per call so AHP_DEVTUNNEL_HOME changes (tests) are honoured.
 *  Read-only resolution: checking the switch never creates the state dir. */
export function defaultFlagPath(o: StateDirEnv = {}): string { return stateReadPath(FLAG_FILENAME, o); }
/** Legacy flag location (git-checkout package root). Still honoured by the
 *  default check so a user who toggled off before the state-dir move can't
 *  silently reconnect once the platform dir exists (fail closed). */
export function legacyFlagPath(o: StateDirEnv = {}): string { return join(o.legacyDir ?? LEGACY_DIR, FLAG_FILENAME); }
export const DISCONNECTED_MESSAGE = "Connector is disconnected (connection toggle is off). Run `ahp-devtunnel-cli connect` to re-enable.";

export class DisconnectedError extends Error {
  constructor() { super(DISCONNECTED_MESSAGE); this.name = "DisconnectedError"; }
}
/** True when AHP_DEVTUNNEL_HOME pins the state dir. A pinned dir is a
 *  self-contained client dir: it never falls back to legacy package-root
 *  files (see state-dir.ts), so the legacy kill-switch flag neither
 *  stops it nor is removed by it. */
function homePinned(o: StateDirEnv): boolean {
  return !!(o.env ?? process.env).AHP_DEVTUNNEL_HOME;
}
/** True when the kill-switch is off. Sync and cheap: safe on hot paths.
 *  Explicit flagPath = that file only (tests). Default = the state-dir
 *  flag, OR (only when the state dir is not pinned by AHP_DEVTUNNEL_HOME)
 *  the legacy package-root flag. */
export function isDisconnected(flagPath?: string, o: StateDirEnv = {}): boolean {
  if (flagPath !== undefined) return existsSync(flagPath);
  if (homePinned(o)) return existsSync(defaultFlagPath(o));
  return existsSync(defaultFlagPath(o)) || existsSync(legacyFlagPath(o));
}
/** Which flag(s) hold the kill-switch off, with the same scoping as
 *  isDisconnected(): a pinned state dir (AHP_DEVTUNNEL_HOME) never sees the
 *  legacy flag. Read-only (never creates the state dir). */
export type DisconnectedSource = "state-dir" | "legacy" | "both" | "none";
export function disconnectedSource(o: StateDirEnv = {}): DisconnectedSource {
  const dir = existsSync(defaultFlagPath(o));
  const legacy = !homePinned(o) && existsSync(legacyFlagPath(o));
  return dir && legacy ? "both" : dir ? "state-dir" : legacy ? "legacy" : "none";
}
/** Throws DisconnectedError when the kill-switch is off. Call before any network work. */
export function assertConnected(flagPath?: string, o: StateDirEnv = {}): void {
  if (isDisconnected(flagPath, o)) throw new DisconnectedError();
}
/** Flip the switch off: create the flag file. Idempotent. */
export function setDisconnected(flagPath?: string, o: StateDirEnv = {}): void {
  const path = flagPath ?? defaultFlagPath(o);
  if (flagPath === undefined || flagPath === defaultFlagPath(o)) stateDir(o); // create the default dir (0700) on first write
  writeFileSync(path, `disconnected at ${new Date().toISOString()} — delete this file or run \`ahp-devtunnel-cli connect\` to re-enable\n`, { mode: STATE_FILE_MODE });
  chmodSync(path, STATE_FILE_MODE); // writeFileSync's mode applies only on create
}
/** Flip the switch on: remove the flag file. Idempotent. The default form
 *  also removes the legacy flag, since isDisconnected() honours it —
 *  except from a pinned client dir (AHP_DEVTUNNEL_HOME set), which must
 *  not reach outside its own state dir. */
export function setConnected(flagPath?: string, o: StateDirEnv = {}): void {
  if (flagPath !== undefined) { rmSync(flagPath, { force: true }); return; }
  rmSync(defaultFlagPath(o), { force: true });
  if (!homePinned(o)) rmSync(legacyFlagPath(o), { force: true });
}
