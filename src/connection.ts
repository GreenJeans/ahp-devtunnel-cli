/** Connection kill-switch. The connector is one-shot — it connects to an
 *  AHP host only while a command runs, with no daemon — so the switch gates
 *  FUTURE connections: the presence of a `.disconnected` flag file in the
 *  state directory (see state-dir.ts — survives reinstalls) means "do not
 *  connect". Absent = connected, which
 *  keeps the pre-toggle behaviour the default. The flag path is a parameter
 *  everywhere so tests can point it at a temp directory. */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { STATE_FILE_MODE, stateDir, stateReadPath } from "./state-dir.js";

export const FLAG_FILENAME = ".disconnected";
/** Resolved per call so AHP_DEVTUNNEL_HOME changes (tests) are honoured.
 *  Read-only resolution: checking the switch never creates the state dir. */
export function defaultFlagPath(): string { return stateReadPath(FLAG_FILENAME); }
export const DISCONNECTED_MESSAGE = "Connector is disconnected (connection toggle is off). Run `ahp-devtunnel-cli connect` to re-enable.";

export class DisconnectedError extends Error {
  constructor() { super(DISCONNECTED_MESSAGE); this.name = "DisconnectedError"; }
}
/** True when the kill-switch is off (flag file present). Sync and cheap: safe on hot paths. */
export function isDisconnected(flagPath: string = defaultFlagPath()): boolean {
  return existsSync(flagPath);
}
/** Throws DisconnectedError when the kill-switch is off. Call before any network work. */
export function assertConnected(flagPath: string = defaultFlagPath()): void {
  if (isDisconnected(flagPath)) throw new DisconnectedError();
}
/** Flip the switch off: create the flag file. Idempotent. */
export function setDisconnected(flagPath: string = defaultFlagPath()): void {
  if (flagPath === defaultFlagPath()) stateDir(); // create the default dir (0700) on first write
  writeFileSync(flagPath, `disconnected at ${new Date().toISOString()} — delete this file or run \`ahp-devtunnel-cli connect\` to re-enable\n`, { mode: STATE_FILE_MODE });
}
/** Flip the switch on: remove the flag file. Idempotent. */
export function setConnected(flagPath: string = defaultFlagPath()): void {
  rmSync(flagPath, { force: true });
}
