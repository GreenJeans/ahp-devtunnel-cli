/** Wire log (`--wire <file>`): every protocol frame, both directions,
 *  appended as JSON lines `{at, dir, frame}` — for protocol debugging
 *  without hand-rolled harnesses.
 *
 *  REDACTION IS THE POINT. A wire file must be safe to attach to a
 *  findings doc, so frames are scrubbed BEFORE anything touches disk:
 *  - an `authenticate` frame's params are replaced wholesale (the
 *    protocol authenticate call carries the credential);
 *  - any object key naming a credential (token, authorization, secret,
 *    password, api key, credential, cookie, tkn) has its value replaced,
 *    at any depth;
 *  - any string value that is a Bearer credential is replaced;
 *  - a frame that does not parse as JSON is recorded as
 *    `{unparseable: true, bytes}` — its bytes never reach the file.
 *  The replacement is one fixed marker, so a reader can see THAT a
 *  credential rode the frame without learning anything about it.
 *  The HTTP-level Authorization header is not a frame and never
 *  reaches this log. */
import { appendFileSync } from "node:fs";

export const WIRE_REDACTED = "<redacted>";

const SENSITIVE_KEY = /token|tkn|authorization|secret|password|passwd|api[-_]?key|credential|cookie/i;
const BEARER_VALUE = /^Bearer\s+\S+$/i;

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (typeof value === "string") return BEARER_VALUE.test(value.trim()) ? WIRE_REDACTED : value;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? WIRE_REDACTED : scrub(v);
    }
    return out;
  }
  return value;
}

/** Redact one frame (object, JSON string, or anything else) for the
 *  wire log. Pure — the tests pin the credential cases against this. */
export function redactFrame(frame: unknown): unknown {
  let value: unknown = frame;
  if (typeof frame === "string") {
    try { value = JSON.parse(frame); }
    catch { return { unparseable: true, bytes: frame.length }; }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const m = value as Record<string, unknown>;
    if (m.method === "authenticate" && "params" in m) {
      return { ...scrub({ ...m, params: undefined }) as Record<string, unknown>, params: WIRE_REDACTED };
    }
  }
  return scrub(value);
}

/** Append-only wire logger. Writes are synchronous appends: a frame is
 *  on disk before the transport moves on, and a crash loses nothing
 *  already sent. A write failure is swallowed after the first warning —
 *  the log is a debugging aid and must never break the connection it
 *  observes. */
export class WireLog {
  private failed = false;
  constructor(private path: string, private warn: (text: string) => void = (t) => console.error(t)) {}
  log(dir: "out" | "in", frame: unknown): void {
    if (this.failed) return;
    try {
      appendFileSync(this.path, `${JSON.stringify({ at: new Date().toISOString(), dir, frame: redactFrame(frame) })}\n`, "utf8");
    } catch (e) {
      this.failed = true;
      this.warn(`wire: cannot append to ${this.path} (${e instanceof Error ? e.message : String(e)}) — wire logging disabled for this connection`);
    }
  }
}
