/** `term`: a bounded, scrubbed snapshot of one terminal's state (READ tier:
 *  subscribe → snapshot → unsubscribe; no terminal method is called, and
 *  nothing streams).
 *
 *  Output pipeline, in this order:
 *    1. strip ANSI/VT escapes (skipped with --raw),
 *    2. scrub secrets (src/scrub.ts),
 *    3. bound to the last N lines and a byte cap, reporting `truncated`.
 *  Stripping first means escapes inside a secret cannot break the scrub
 *  patterns; scrubbing before bounding means a cut can never leave half of
 *  a secret behind — it can only cut through an already-redacted marker. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { scrubSecrets } from "./scrub.js";
import { CliError } from "./json-output.js";

export const DEFAULT_TERM_LINES = 200;
export const DEFAULT_TERM_BYTES = 64 * 1024;
/** Accepted terminal channel URI forms. */
export const TERMINAL_URI_RE = /^(?:ahp-terminal:\/|agenthost-terminal:\/)\S+$/;

export function isTerminalUri(uri: string): boolean { return TERMINAL_URI_RE.test(uri); }

// CSI (incl. private-mode params), OSC (BEL or ST terminated), DCS/SOS/PM/APC
// strings, other ESC sequences (two-byte, and nF forms such as the charset
// designation `ESC ( B`), and lone C1 CSI introducers.
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?\x1b\\|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]/g;

/** Remove ANSI/VT escape sequences; keeps text, tabs and newlines. Bare
 *  carriage returns before a newline are dropped (CRLF → LF). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "").replace(/\r+\n/g, "\n");
}

/** Keep the tail of `text`: at most `maxLines` lines, then at most
 *  `maxBytes` UTF-8 bytes (a cut never splits a character). */
export function boundTail(text: string, maxLines: number, maxBytes: number): { text: string; truncated: boolean } {
  let truncated = false;
  let out = text;
  const lines = out.split("\n");
  // A trailing newline does not start a new line.
  const trailing = lines.length > 1 && lines[lines.length - 1] === "";
  const body = trailing ? lines.slice(0, -1) : lines;
  if (body.length > maxLines) {
    truncated = true;
    out = body.slice(body.length - maxLines).join("\n") + (trailing ? "\n" : "");
  }
  const buf = Buffer.from(out, "utf8");
  if (buf.length > maxBytes) {
    truncated = true;
    let start = buf.length - maxBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++; // skip continuation bytes
    out = buf.subarray(start).toString("utf8");
  }
  return { text: out, truncated };
}

export interface TermOptions { raw: boolean; maxLines: number; maxBytes: number }

/** Steps 1+2 of the pipeline for one text field. */
export function cleanText(text: string, raw: boolean): string {
  return scrubSecrets(raw ? text : stripAnsi(text));
}

export type TermPart =
  | { type: "unclassified"; text: string }
  | { type: "command"; commandId?: string; commandLine: string; cwd?: string; output: string; isComplete?: boolean; exitCode?: number; durationMs?: number };

export interface TermResult {
  terminal: string;
  title: string | null;
  cwd: string | null;
  lifecycle: { status: string; exitCode?: number } | null;
  isPty?: boolean;
  supportsCommandDetection?: boolean;
  truncated: boolean;
  lines: number;
  bytes: number;
  parts: TermPart[];
}

interface RawPart { type?: unknown; value?: unknown; output?: unknown; commandLine?: unknown; commandId?: unknown; cwd?: unknown; isComplete?: unknown; exitCode?: unknown; durationMs?: unknown }

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** The text a part contributes to the flat terminal stream. */
const partText = (p: TermPart): string => (p.type === "command" ? p.output : p.text);

const countNewlines = (text: string): number => text.split("\n").length - 1;

/** Keep the head of a command line: at most `maxExtraLines` newlines and
 *  at most `maxBytes` UTF-8 bytes (a cut never splits a character). */
export function boundHeaderText(text: string, maxExtraLines: number, maxBytes: number): { text: string; truncated: boolean } {
  let truncated = false;
  let out = text;
  const lines = out.split("\n");
  if (lines.length - 1 > maxExtraLines) { truncated = true; out = lines.slice(0, maxExtraLines + 1).join("\n"); }
  const buf = Buffer.from(out, "utf8");
  if (buf.length > maxBytes) {
    truncated = true;
    let end = Math.max(0, maxBytes);
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    out = buf.subarray(0, end).toString("utf8");
  }
  return { text: out, truncated };
}

/** The rendered surface: command parts show as `$ <commandLine>` lines. */
const renderParts = (parts: TermPart[]): string =>
  parts.map((p) => (p.type === "command" ? `$ ${p.commandLine}\n${p.output}` : p.text)).join("");

/** Run the pipeline over a terminal snapshot. Parts are cleaned one by
 *  one, then bounded newest-first across parts: older parts are dropped,
 *  the oldest kept part is cut from its start. */
export function processTerminal(uri: string, state: unknown, opts: TermOptions): TermResult {
  const s = (state ?? {}) as { title?: unknown; cwd?: unknown; content?: unknown; lifecycle?: { status?: unknown; exitCode?: unknown }; isPty?: unknown; supportsCommandDetection?: unknown };
  const rawParts = Array.isArray(s.content) ? (s.content as RawPart[]) : typeof s.content === "string" ? [{ type: "unclassified", value: s.content }] : [];
  const cleaned: TermPart[] = rawParts.map((p): TermPart => {
    if (p?.type === "command") {
      const cwd = typeof p.cwd === "string" ? cleanText(p.cwd, opts.raw) : undefined;
      return {
        type: "command",
        ...(typeof p.commandId === "string" ? { commandId: p.commandId } : {}),
        commandLine: cleanText(str(p.commandLine), opts.raw),
        ...(cwd !== undefined ? { cwd } : {}),
        output: cleanText(str(p.output), opts.raw),
        ...(typeof p.isComplete === "boolean" ? { isComplete: p.isComplete } : {}),
        ...(num(p.exitCode) !== undefined ? { exitCode: num(p.exitCode) } : {}),
        ...(num(p.durationMs) !== undefined ? { durationMs: num(p.durationMs) } : {}),
      };
    }
    return { type: "unclassified", text: cleanText(str(p?.value), opts.raw) };
  });
  // Step 3: bound newest-first. A command part's rendered header
  // (`$ <commandLine>` + newline) is charged against BOTH budgets —
  // its bytes, and its lines (the command line's own newlines + 1) —
  // and the header itself is truncated or dropped when it does not
  // fit. Reported lines/bytes describe the rendered surface.
  let linesLeft = opts.maxLines, bytesLeft = opts.maxBytes, truncated = false;
  const kept: TermPart[] = [];
  for (let i = cleaned.length - 1; i >= 0; i--) {
    if (linesLeft <= 0 || bytesLeft <= 0) { truncated = true; break; }
    const p = cleaned[i];
    let headerLines = 0, headerBytes = 0, commandLine = "";
    if (p.type === "command") {
      // The framing is "$ " + "\n" (3 bytes, +1 line); the command
      // line's content gets what remains of both budgets.
      if (linesLeft < 1 || bytesLeft < 3) { truncated = true; break; }
      const hb = boundHeaderText(p.commandLine, linesLeft - 1, bytesLeft - 3);
      if (hb.truncated) truncated = true;
      commandLine = hb.text;
      headerLines = countNewlines(commandLine) + 1;
      headerBytes = 3 + Buffer.byteLength(commandLine, "utf8");
    }
    const b = boundTail(partText(p), linesLeft - headerLines, bytesLeft - headerBytes);
    if (b.truncated) truncated = true;
    const kept1: TermPart = p.type === "command" ? { ...p, commandLine, output: b.text } : { ...p, text: b.text };
    kept.unshift(kept1);
    linesLeft -= headerLines + countLines(b.text);
    bytesLeft -= headerBytes + Buffer.byteLength(b.text, "utf8");
    if (b.truncated) { if (i > 0) truncated = true; break; }
  }
  const rendered = renderParts(kept);
  const life = s.lifecycle && typeof s.lifecycle.status === "string"
    ? { status: s.lifecycle.status, ...(num(s.lifecycle.exitCode) !== undefined ? { exitCode: num(s.lifecycle.exitCode) } : {}) }
    : null;
  return {
    terminal: uri,
    title: typeof s.title === "string" ? cleanText(s.title, opts.raw) : null,
    cwd: typeof s.cwd === "string" ? cleanText(s.cwd, opts.raw) : null,
    lifecycle: life,
    ...(typeof s.isPty === "boolean" ? { isPty: s.isPty } : {}),
    ...(typeof s.supportsCommandDetection === "boolean" ? { supportsCommandDetection: s.supportsCommandDetection } : {}),
    truncated,
    lines: countLines(rendered),
    bytes: Buffer.byteLength(rendered, "utf8"),
    parts: kept,
  };
}

function countLines(text: string): number {
  if (!text) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/** Human rendering: the flat stream, command lines shown as `$ <line>`. */
export function renderTerminal(r: TermResult): string {
  return renderParts(r.parts);
}

/** Subscribe to the terminal channel, take the snapshot, unsubscribe. */
export async function fetchTerminal(client: AhpClient, uri: string, opts: TermOptions): Promise<TermResult> {
  const { result } = await client.subscribe(uri);
  try {
    const state = result.snapshot?.state;
    if (!state) throw new CliError("host-error", `no terminal snapshot for ${uri}`);
    return processTerminal(uri, state, opts);
  } finally {
    try { await client.unsubscribe(uri); } catch { /* best effort */ }
  }
}
