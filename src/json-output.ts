/** `--json` output discipline (B11). One writer for every command:
 *
 *  - `emitJson(value)` writes exactly one JSON value (object or array) to
 *    stdout. A second call in the same run is an internal error, so a
 *    command can never print two values.
 *  - `failJson(code, message, extra)` is the error form of the same writer:
 *    `{ "error": <code>, "message": <text>, ...extra }` on stdout, nonzero
 *    exit. `code` is one of the fixed ERROR_CODES.
 *  - `Output` is the per-run sink commands print through. Without `--json`,
 *    `out.line()` is `console.log` (stdout, byte-identical to the pre-B11
 *    CLI); with `--json` the same human lines go to stderr and stdout carries
 *    only the one JSON value.
 *
 *  Commands signal a controlled failure by throwing `CliError(code, message)`;
 *  main() renders it via `reportError` (human: the message on stderr; json:
 *  failJson). Uncontrolled throws are classified by `classifyError`. */
import { DisconnectedError } from "./connection.js";
import { CapabilityDeniedError } from "./capability.js";
import { GatewayTimeout } from "./tunnel-gateway.js";
import { FlagError } from "./flags.js";
import { GateFilesError } from "./gate-files.js";
import { CanaryError, TitleMismatchError } from "./prompt.js";

/** The fixed error-code set. Never extend without a README + test update. */
export const ERROR_CODES = [
  "usage", "disconnected", "gate-disabled", "not-allowlisted",
  "sha-mismatch", "title-mismatch", "host-error", "timeout",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface JsonError { error: ErrorCode; message: string; [k: string]: unknown }

/** A controlled command failure. `message` is exactly the human stderr
 *  text (pre-B11 wording). Options:
 *  - `exitCode` (default 1; wait/spawn-send settle timeouts use 2);
 *  - `extra`: facts merged into the JSON error object (e.g. clientSeq on a
 *    verify timeout, `gatesOff`);
 *  - `jsonMessage`: the JSON `message` when the human text is a usage line
 *    (usage text never goes to stdout; it stays on stderr);
 *  - `stderrOnly`: extra human text (e.g. general usage) printed on stderr
 *    in both modes after the message;
 *  - `quietHuman`: the command already printed its human output (e.g. the
 *    wait TIMEOUT line), so human mode prints nothing more — exit code only. */
export class CliError extends Error {
  readonly exitCode: number;
  extra?: Record<string, unknown>;
  readonly jsonMessage?: string;
  readonly stderrOnly?: string;
  readonly quietHuman: boolean;
  constructor(readonly code: ErrorCode, message: string, opts: { exitCode?: number; extra?: Record<string, unknown>; jsonMessage?: string; stderrOnly?: string; quietHuman?: boolean } = {}) {
    super(message);
    this.name = "CliError";
    this.exitCode = opts.exitCode ?? 1;
    this.extra = opts.extra;
    this.jsonMessage = opts.jsonMessage;
    this.stderrOnly = opts.stderrOnly;
    this.quietHuman = opts.quietHuman ?? false;
  }
}

let emitted = false;
/** Reset the one-value guard (main() calls this at the start of each run). */
export function resetJsonWriter(): void { emitted = false; }
/** True once a JSON value has been written this run. */
export function jsonEmitted(): boolean { return emitted; }

/** THE stdout JSON writer. Exactly one value per run. */
export function emitJson(value: unknown): void {
  if (emitted) throw new Error("internal: emitJson called twice in one run (stdout must carry exactly one JSON value)");
  if (value === null || typeof value !== "object") throw new Error("internal: --json output must be an object or array");
  emitted = true;
  console.log(JSON.stringify(value, null, 2));
}

/** THE stdout JSON error writer: `{error, message, ...extra}`, nonzero exit. */
export function failJson(code: ErrorCode, message: string, extra: Record<string, unknown> = {}, exitCode = 1): void {
  process.exitCode = exitCode;
  if (emitted) return; // a value already went out; never print a second one (exit code still signals failure)
  emitJson({ ...extra, error: code, message } satisfies JsonError);
}

/** Map any thrown value to an error code + human message. */
export interface Classified { code: ErrorCode; message: string; exitCode: number; extra?: Record<string, unknown>; jsonMessage?: string; stderrOnly?: string; quietHuman?: boolean }
export function classifyError(e: unknown): Classified {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof CliError) return { code: e.code, message, exitCode: e.exitCode, extra: e.extra, jsonMessage: e.jsonMessage, stderrOnly: e.stderrOnly, quietHuman: e.quietHuman };
  if (e instanceof FlagError) return { code: "usage", message, exitCode: 1, stderrOnly: `Usage: ${e.usage}` };
  if (e instanceof DisconnectedError) return { code: "disconnected", message, exitCode: 1 };
  if (e instanceof CapabilityDeniedError) return { code: "gate-disabled", message, exitCode: 1 };
  if (e instanceof GateFilesError) return { code: "gate-disabled", message, exitCode: 1 };
  if (e instanceof GatewayTimeout) return { code: "timeout", message, exitCode: 1 };
  if (e instanceof TitleMismatchError) return { code: "title-mismatch", message: `canary abort: ${message}`, exitCode: 1 };
  if (e instanceof CanaryError) return { code: "host-error", message: `canary abort: ${message}`, exitCode: 1 };
  const errno = (e as { code?: unknown } | null)?.code;
  if (typeof errno === "string" && /^E[A-Z]+$/.test(errno) && (e as { path?: unknown }).path !== undefined) return { code: "usage", message, exitCode: 1 };
  return { code: "host-error", message, exitCode: 1 };
}

/** Per-run output sink. */
export class Output {
  constructor(readonly json: boolean) {}
  /** Human result line: stdout without --json, stderr with --json. */
  line(s: string): void { if (this.json) console.error(s); else console.log(s); }
  /** Human-only diagnostic: always stderr. */
  err(s: string): void { console.error(s); }
  /** Emit the command's JSON result (no-op without --json). */
  result(value: unknown): void { if (this.json) emitJson(value); }
}

/** Render a thrown error for this run. Human mode: the message (and any
 *  usage text) on stderr, exactly as the pre-B11 CLI printed it. JSON mode:
 *  usage/diagnostic text on stderr, the `{error, message}` object on stdout. */
export function reportError(out: Output, e: unknown): void {
  const c = classifyError(e);
  if (out.json) {
    console.error(c.stderrOnly ? `${c.message}\n${c.stderrOnly}` : c.message);
    failJson(c.code, c.jsonMessage ?? c.message, c.extra, c.exitCode);
  } else {
    if (!c.quietHuman) console.error(c.stderrOnly ? `${c.message}\n${c.stderrOnly}` : c.message);
    process.exitCode = c.exitCode;
  }
}
