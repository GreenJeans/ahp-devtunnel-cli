/** `--json` output discipline. One writer for every command:
 *
 *  - `emitJson(value)` writes exactly one JSON value (object or array) to
 *    stdout. A second call in the same run is an internal error, so a
 *    command can never print two values.
 *  - `failJson(code, message, extra)` is the error form of the same writer:
 *    `{ "error": <code>, "message": <text>, ...extra }` on stdout, nonzero
 *    exit. `code` is one of the fixed ERROR_CODES.
 *  - `Output` is the per-run sink commands print through. Without `--json`,
 *    `out.line()` is `console.log` (stdout, byte-identical to the human-mode
 *    CLI); with `--json` the same human lines go to stderr and stdout carries
 *    only the one JSON value.
 *
 *  `watch` is the one streaming command and the documented exception: it
 *  takes `--jsonl`, never `--json`. `emitJsonLine(obj)` writes one compact
 *  JSON object per line (each with a `type`), and with `--jsonl` the error
 *  form is a final `{"type":"error","error":<code>,"message":…}` line —
 *  including failures before the stream starts.
 *
 *  Commands signal a controlled failure by throwing `CliError(code, message)`;
 *  main() renders it via `reportError` (human: the message on stderr; json:
 *  failJson). Uncontrolled throws are classified by `classifyError`. */
import { RpcError } from "@microsoft/agent-host-protocol/client";
import { DisconnectedError } from "./connection.js";
import { CapabilityDeniedError } from "./capability.js";
import { GatewayTimeout } from "./tunnel-gateway.js";
import { FlagError } from "./flags.js";
import { GateFilesError } from "./gate-files.js";
import { CanaryError, GateOpenError, TitleMismatchError } from "./prompt.js";
import { gateRefs } from "./gate-guard.js";

/** The fixed error-code set. Never extend without a README + test update. */
export const ERROR_CODES = [
  "usage", "disconnected", "gate-disabled", "not-allowlisted",
  "sha-mismatch", "title-mismatch", "host-error", "host-refused", "timeout",
  "registration-failed", "gate-open", "xdev-refused", "core-unresolved", "core-hash-mismatch",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface JsonError { error: ErrorCode; message: string; [k: string]: unknown }

/** A controlled command failure. `message` is exactly the human stderr
 *  text (the human-mode wording). Options:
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
let jsonlClosed = false;
/** Reset the one-value guard and the line stream (main() calls this at the
 *  start of each run). */
export function resetJsonWriter(): void { emitted = false; jsonlClosed = false; }
/** True once a JSON value has been written this run. */
export function jsonEmitted(): boolean { return emitted; }

/** THE stdout JSON writer. Exactly one value per run. */
export function emitJson(value: unknown): void {
  if (emitted) throw new Error("internal: emitJson called twice in one run (stdout must carry exactly one JSON value)");
  if (value === null || typeof value !== "object") throw new Error("internal: --json output must be an object or array");
  emitted = true;
  console.log(JSON.stringify(value, null, 2));
}

/** THE stdout JSON-lines writer (`--jsonl`): one compact object per line,
 *  written (and so flushed) per line; every line carries a string `type`.
 *  After an `end` or `error` line, or once stdout is gone, further lines
 *  are dropped — the stream never gets a second terminal line. */
export function emitJsonLine(value: { type: string } & Record<string, unknown>): void {
  if (jsonlClosed) return;
  if (value === null || typeof value !== "object" || typeof value.type !== "string") throw new Error("internal: --jsonl lines must be objects with a string type");
  console.log(JSON.stringify(value));
  if (value.type === "end" || value.type === "error") jsonlClosed = true;
}
/** Stop writing lines (downstream closed stdout). */
export function closeJsonLines(): void { jsonlClosed = true; }

/** THE stdout JSON error writer: `{error, message, ...extra}`, nonzero exit. */
export function failJson(code: ErrorCode, message: string, extra: Record<string, unknown> = {}, exitCode = 1): void {
  process.exitCode = exitCode;
  if (emitted) return; // a value already went out; never print a second one (exit code still signals failure)
  emitJson({ ...extra, error: code, message } satisfies JsonError);
}

/** The package's RpcError constructor formats its message as
 *  `RPC error <code>: <text>` (a defect upstream records in its own
 *  conformance notes): a host message that already carries the prefix
 *  — every message that has made one client round trip — grows
 *  another per trip, so a relayed refusal reads "RPC error -32002:
 *  RPC error -32002: …". ahpc restores the bare message at its seam;
 *  this is the same restoration for ours: strip every leading
 *  `RPC error <code>: ` wrapper, leaving the host's own sentence.
 *  Applied ONLY where human output renders an RpcError — the --json
 *  error form keeps the exact pre-restoration text (see
 *  classifyError's RpcError branch, which pins it as jsonMessage). */
const RPC_ERROR_PREFIX = /^RPC error -?\d+:\s*/;
export function bareRpcMessage(message: string): string {
  let out = message;
  while (RPC_ERROR_PREFIX.test(out)) out = out.replace(RPC_ERROR_PREFIX, "");
  return out;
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
  if (e instanceof GateOpenError) return { code: "gate-open", message, exitCode: 1, extra: { openGates: gateRefs(e.gates), ...(e.unreadable.length ? { unreadableChats: e.unreadable } : {}) } };
  if (e instanceof CanaryError) return { code: "host-error", message: `canary abort: ${message}`, exitCode: 1 };
  // Host refusal is its own class (from the reference client's taxonomy): the
  // request REACHED the host and the host said no (an RpcError response
  // — session gone, not the owner, action not applicable). That is
  // forever, where a transport failure is transient and an absent
  // session is a read result; conflating them is what made stale-state
  // probes misdiagnose refusals as offline hosts. The RPC code rides
  // in `extra` so --json consumers can branch on it.
  // Human text renders the host's bare sentence (bareRpcMessage);
  // jsonMessage pins the exact composed text the --json form has
  // always carried, prefix and all — the restoration is a human-
  // output fix, not a wire-format change.
  if (e instanceof RpcError) return { code: "host-refused", message: `host refused the request (RPC error ${e.code}): ${bareRpcMessage(message)}`, jsonMessage: `host refused the request (RPC error ${e.code}): ${message}`, exitCode: 1, extra: { rpcCode: e.code } };
  return { code: "host-error", message, exitCode: 1 };
}

/** Per-run output sink. */
export class Output {
  /** `jsonl`: the run streams JSON lines (`watch --jsonl`); human lines go
   *  to stderr and errors become a `{"type":"error"}` line. `--json` wins
   *  when both are given (watch then fails flag validation as one value). */
  constructor(readonly json: boolean, readonly jsonl = false) {}
  /** Human result line: stdout in human mode, stderr with --json/--jsonl. */
  line(s: string): void { if (this.json || this.jsonl) console.error(s); else console.log(s); }
  /** Human-only diagnostic: always stderr. */
  err(s: string): void { console.error(s); }
  /** Emit the command's JSON result (no-op without --json). */
  result(value: unknown): void { if (this.json) emitJson(value); }
}

/** Render a thrown error for this run. Human mode: the message (and any
 *  usage text) on stderr, exactly as the CLI prints it without --json. JSON mode:
 *  usage/diagnostic text on stderr, the `{error, message}` object on stdout. */
export function reportError(out: Output, e: unknown): void {
  const c = classifyError(e);
  if (out.json) {
    console.error(c.stderrOnly ? `${c.message}\n${c.stderrOnly}` : c.message);
    failJson(c.code, c.jsonMessage ?? c.message, c.extra, c.exitCode);
  } else if (out.jsonl) {
    console.error(c.stderrOnly ? `${c.message}\n${c.stderrOnly}` : c.message);
    process.exitCode = c.exitCode;
    emitJsonLine({ ...(c.extra ?? {}), type: "error", error: c.code, message: c.jsonMessage ?? c.message });
  } else {
    if (!c.quietHuman) console.error(c.stderrOnly ? `${c.message}\n${c.stderrOnly}` : c.message);
    process.exitCode = c.exitCode;
  }
}
