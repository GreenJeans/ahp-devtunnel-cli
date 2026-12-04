/** Connection kill-switch. The connector is one-shot — it connects to an
 *  AHP host only while a command runs, with no daemon — so the switch gates
 *  FUTURE connections: the presence of a `.disconnected` flag file in the
 *  connector directory means "do not connect". Absent = connected, which
 *  keeps the pre-toggle behaviour the default. The flag path is a parameter
 *  everywhere so tests can point it at a temp directory. */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const FLAG_FILENAME = ".disconnected";
export const DEFAULT_FLAG_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", FLAG_FILENAME);
export const DISCONNECTED_MESSAGE = "Connector is disconnected (connection toggle is off). Run `cli connect` to re-enable.";

export class DisconnectedError extends Error {
  constructor() { super(DISCONNECTED_MESSAGE); this.name = "DisconnectedError"; }
}
/** True when the kill-switch is off (flag file present). Sync and cheap: safe on hot paths. */
export function isDisconnected(flagPath: string = DEFAULT_FLAG_PATH): boolean {
  return existsSync(flagPath);
}
/** Throws DisconnectedError when the kill-switch is off. Call before any network work. */
export function assertConnected(flagPath: string = DEFAULT_FLAG_PATH): void {
  if (isDisconnected(flagPath)) throw new DisconnectedError();
}
/** Flip the switch off: create the flag file. Idempotent. */
export function setDisconnected(flagPath: string = DEFAULT_FLAG_PATH): void {
  writeFileSync(flagPath, `disconnected at ${new Date().toISOString()} — delete this file or run \`cli connect\` to re-enable\n`);
}
/** Flip the switch on: remove the flag file. Idempotent. */
export function setConnected(flagPath: string = DEFAULT_FLAG_PATH): void {
  rmSync(flagPath, { force: true });
}
