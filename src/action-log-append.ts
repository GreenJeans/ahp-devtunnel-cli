/** The raw `.action-log.jsonl` append (format: see action-log.ts). Split
 *  out with no envelope/json-output dependency so gate-files.ts can log a
 *  `lock-takeover` without an import cycle (json-output → gate-files →
 *  action-log → envelope → json-output). */
import { closeSync, constants, fchmodSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { STATE_FILE_MODE } from "./state-dir.js";

export const ACTION_LOG_FILE = ".action-log.jsonl";

export type ActionResult = "ok" | "refused" | "error";
export type ActionCertainty = "verified" | "reported" | "UNKNOWN";
export type ParamValue = string | number | boolean | null;

export interface ActionLogEntry {
  ts: string;
  command: string;
  host: string | null;
  session: string | null;
  ticket: string | null;
  params: Record<string, ParamValue>;
  result: ActionResult | null;
  certainty: ActionCertainty;
  phase: "intent" | "outcome";
  attempt: string;
}

/** Append one line. Returns an error message on failure (never throws). */
export function appendActionLog(dir: string, entry: ActionLogEntry): string | undefined {
  const line = Buffer.from(JSON.stringify(entry) + "\n", "utf8");
  let fd: number | undefined;
  try {
    // O_NOFOLLOW: never append through a planted symlink (0 where unsupported).
    fd = openSync(join(dir, ACTION_LOG_FILE), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), STATE_FILE_MODE);
    try { fchmodSync(fd, STATE_FILE_MODE); } catch { /* best effort (e.g. Windows) */ }
    const n = writeSync(fd, line);
    if (n !== line.length) return `short write (${n} of ${line.length} bytes)`;
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

