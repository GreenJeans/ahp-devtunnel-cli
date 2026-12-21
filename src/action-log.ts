/** Intent + outcome log: `.action-log.jsonl` in the state dir, append-only,
 *  mode 0600 (created 0600; an existing file is tightened to 0600, never
 *  widened). One JSON object per line.
 *
 *  Design: an intent line + outcome line pair per live mutation. The
 *  intent line is written immediately before the first write frame (or
 *  create request) leaves the process; the outcome line when the command
 *  ends. A run killed between the two (SIGKILL, power loss, a crash past
 *  the signal handlers) still leaves the intent line — a dispatched
 *  mutation is never missing from the log; an intent with no matching
 *  outcome (same `attempt`) means the outcome is UNKNOWN. Attempts that
 *  never dispatch (refusals, pre-dispatch errors) write a single outcome
 *  line. Every line is one `write` syscall on an O_APPEND descriptor.
 *
 *  Fields: ts, command, host (label: `tunnel:<selector>` or normalized
 *  URL — never a token), session (URI or null), ticket (sha256 hex or
 *  null), params (parameters no ticket covers — never bodies, file
 *  contents, or tokens), result ("ok"|"refused"|"error"; null on intent
 *  lines), certainty ("verified"|"reported"|"UNKNOWN"), phase
 *  ("intent"|"outcome"), attempt (random id pairing the two lines).
 *
 *  A log write failure never fails the command: it is a stderr warning
 *  (a louder one for refusal lines). */
import { closeSync, constants, fchmodSync, openSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { STATE_FILE_MODE } from "./state-dir.js";
import { EnvelopeRefusal, isReadOnly, latchedDir, readOnlyRefusal } from "./envelope.js";
import type { StateDirEnv } from "./state-dir.js";

export const ACTION_LOG_FILE = ".action-log.jsonl";

export type ActionResult = "ok" | "refused" | "error";
export type ActionCertainty = "verified" | "reported" | "UNKNOWN";
export type ParamValue = string | number | boolean | null;

export interface ActionLogEntry {
  ts: string;
  /** serve-mcp attribution (H1): the server-start seat and server
   *  instance id. Absent on one-shot CLI lines. */
  seat?: string;
  server?: string;
  /** The standing envelope id that authorized the action (H2),
   *  when the action ran under an envelope instead of a ticket. */
  envelope?: string;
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

/** How far a live mutation got. pre = nothing left the process;
 *  dispatched = the write frame/request was sent, no ack or read-back;
 *  accepted = the host acknowledged it (request resolved), no read-back;
 *  verified = the command read the effect back from host state. */
export type Stage = "pre" | "dispatched" | "accepted" | "verified";

/** One command run's log record. */
export class ActionAttempt {
  readonly id = randomUUID();
  host: string | null = null;
  session: string | null = null;
  seat?: string;
  server?: string;
  envelope?: string;
  ticket: string | null = null;
  params: Record<string, ParamValue> = {};
  stage: Stage = "pre";
  private finished = false;
  constructor(readonly command: string, private readonly dir: () => string, private readonly warn: (s: string) => void = (s) => console.error(s), private readonly policyActive: () => boolean = () => false, private readonly latchEnv?: StateDirEnv) {}

  private entry(phase: "intent" | "outcome", result: ActionResult | null, certainty: ActionCertainty): ActionLogEntry {
    return { ts: new Date().toISOString(), ...(this.seat !== undefined ? { seat: this.seat } : {}), ...(this.server !== undefined ? { server: this.server } : {}), ...(this.envelope !== undefined ? { envelope: this.envelope } : {}), command: this.command, host: this.host, session: this.session, ticket: this.ticket, params: { ...this.params }, result, certainty, phase, attempt: this.id };
  }
  private write(e: ActionLogEntry): string | undefined {
    let dir: string; let err: string | undefined;
    try { dir = this.dir(); err = appendActionLog(dir, e); } catch (x) { err = x instanceof Error ? x.message : String(x); }
    if (err === undefined) return undefined;
    if (e.result === "refused") this.warn(`WARNING: ACTION LOG WRITE FAILED for a REFUSAL of ${e.command} (${err}) — the refusal stands, but it is NOT recorded in ${ACTION_LOG_FILE}`);
    else this.warn(`warning: action log write failed (${err}); the ${e.command} ${e.phase} is not recorded in ${ACTION_LOG_FILE}`);
    return err;
  }
  /** The read-only latch, re-checked at the point of dispatch:
   *  the front-door check (cli dispatch) runs before host resolution,
   *  the canary, and ticket verification, so a latch dropped at any
   *  point in that window would otherwise be seen only by the gate
   *  files' earlier backstop. intent()/dispatchAgain() are the last
   *  moments before a write frame leaves the process — the closest
   *  point to "use" the code has — so the latch is re-read here. The
   *  re-check is resolution-aware (latchedDir, the same scoping the
   *  front door uses): an unpinned run's legacy package-root latch
   *  counts, not just the resolved dir's — checking only the attempt's
   *  own dir missed a legacy latch dropped after the front-door check.
   *  The attempt's own dir is checked too, as a backstop for any
   *  caller whose dir resolution differs from the ambient one. */
  private assertLatchClear(): void {
    const latched = latchedDir(this.latchEnv);
    if (latched !== null) throw readOnlyRefusal(latched, this.command);
    let dir: string | undefined;
    try { dir = this.dir(); } catch { /* the write below surfaces dir failures */ }
    if (dir !== undefined && isReadOnly(dir)) throw readOnlyRefusal(dir, this.command);
  }
  /** Call immediately before the first write frame / create request.
   *  Fail-closed under a target policy: if the intent line cannot be
   *  recorded, the mutation must not dispatch unlogged — throw before
   *  the stage advances. Without a policy the failure stays warn-only. */
  intent(): void {
    if (this.stage !== "pre") return;
    this.assertLatchClear();
    const err = this.write(this.entry("intent", null, "UNKNOWN"));
    if (err !== undefined && this.policyActive()) {
      throw new EnvelopeRefusal("gate-disabled", `${this.command}: the intent could not be recorded in ${ACTION_LOG_FILE} (${err}) — a target policy is in force, so the mutation is refused before dispatch rather than sent unlogged`);
    }
    this.stage = "dispatched";
  }
  /** A further write in the same attempt (e.g. spawn-send's first turn
   *  after createSession): its outcome is unknown again until acked/read. */
  dispatchAgain(): void { if (this.stage !== "pre") { this.assertLatchClear(); this.stage = "dispatched"; } }
  accepted(): void { if (this.stage === "dispatched") this.stage = "accepted"; }
  verified(): void { if (this.stage !== "pre") this.stage = "verified"; }
  /** Write the outcome line (once). Before dispatch nothing reached the
   *  host, so the outcome is certain by construction ("verified"); after
   *  dispatch, certainty follows the stage reached. */
  finish(result: ActionResult): void {
    if (this.finished) return;
    this.finished = true;
    const certainty: ActionCertainty = this.stage === "pre" || this.stage === "verified" ? "verified" : this.stage === "accepted" ? "reported" : "UNKNOWN";
    this.write(this.entry("outcome", result, certainty));
  }
}
