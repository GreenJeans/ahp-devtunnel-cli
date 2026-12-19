/** Opening-turn hardening (D-0393 / DP-15a): host preflight + bounded
 *  retry of the side-effect-free open steps.
 *
 *  Preflight. Before an opening turn (`spawn-send`, `send`) the CLI
 *  records three host checks into the run's action-log record (the
 *  attempt's params — the opening record every intent/outcome line of
 *  the run carries) and prints one `preflight:` line:
 *  - `endpoint`   — direct mode: a bounded TCP connect to the target's
 *                   host:port (`ok` | `unreachable:<code>`); tunnel mode:
 *                   the picked tunnel's online state from the tunnel
 *                   listing (`ok` | `offline`), filled in at pick time.
 *  - `registered` — `send`: the session URI appears in the state-dir spawn
 *                   ledger (`ok` | `missing`; not a refusal — sessions not
 *                   spawned by this CLI are legitimate targets); spawn-send:
 *                   the state dir accepts the registration write
 *                   (`pending:writable` | `pending:unwritable:<code>`).
 *  - `cwd`        — the process cwd is traversable, and for a spawn spec on
 *                   a loopback (same-machine) host every
 *                   `workingDirectories` entry is too (`ok` |
 *                   `bad:<path>:<code>`; remote spec dirs are not checkable
 *                   from here and are reported as `ok+remote-unchecked`).
 *  Preflight never blocks: it attributes. When the open finally fails the
 *  error message carries the preflight summary, so "transport failed"
 *  arrives already naming the host problem that explains it.
 *
 *  Retry. Transport open + `initialize`, and `subscribe`, are read-only
 *  and safe to repeat; they get OPEN_ATTEMPTS attempts with exponential
 *  backoff on transient errors only (socket errors, timeouts, 5xx upgrade
 *  answers, no running endpoint). Auth refusals, the kill switch, policy
 *  refusals and usage errors fail on the first attempt. Writes
 *  (createSession, createChat, dispatch) are NEVER retried. */
import { accessSync, constants } from "node:fs";
import { connect } from "node:net";

/** Total attempts (1 + 2 retries) and backoff base: waits 500ms, 1000ms. */
export const OPEN_ATTEMPTS = 3;
export const BACKOFF_BASE_MS = 500;

const TRANSIENT_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "EPIPE", "ECONNABORTED", "ENOTFOUND"]);
const TRANSIENT_NAMES = new Set(["GatewayTimeout", "GatewayNoEndpoints", "RpcTimeoutError", "TransportError"]);

/** Transient = worth another attempt of an idempotent open step. */
export function isTransientOpenError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  const name = e.name !== "Error" ? e.name : e.constructor?.name;
  if (TRANSIENT_NAMES.has(name) || TRANSIENT_NAMES.has(e.constructor?.name ?? "")) return true;
  // `ws` upgrade refusals: "Unexpected server response: 502" — only 5xx is transient.
  const m = /Unexpected server response: (\d{3})/.exec(e.message);
  if (m) return m[1].startsWith("5");
  return /socket hang up/i.test(e.message);
}

/** subscribe: only timeouts and transport faults are retried — an RPC
 *  error answer (unknown channel, refused) is the host's decision. */
export function isTransientSubscribeError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const n = e.constructor?.name ?? e.name;
  return n === "RpcTimeoutError" || n === "TransportError" || e.name === "RpcTimeoutError" || e.name === "TransportError";
}

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  retryable?: (e: unknown) => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Called before each retry with the failed attempt number (1-based). */
  onRetry?: (attempt: number, e: unknown, waitMs: number) => void;
}
export interface RetryOutcome<T> { value: T; attempts: number }

/** Run fn up to `attempts` times; between tries wait baseMs * 2^(n-1). A
 *  non-retryable error, or the last attempt's error, propagates with
 *  `openAttempts` set on it. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<RetryOutcome<T>> {
  const attempts = opts.attempts ?? OPEN_ATTEMPTS;
  const base = opts.baseMs ?? BACKOFF_BASE_MS;
  const retryable = opts.retryable ?? isTransientOpenError;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let n = 1; ; n++) {
    try { return { value: await fn(n), attempts: n }; }
    catch (e) {
      if (n >= attempts || !retryable(e)) {
        if (e && typeof e === "object") (e as { openAttempts?: number }).openAttempts = n;
        throw e;
      }
      const wait = base * 2 ** (n - 1);
      opts.onRetry?.(n, e, wait);
      await sleep(wait);
    }
  }
}

// ---- preflight ------------------------------------------------------

export type CheckResult = string; // "ok" | "<fail-kind>:<detail>" | "pending:..." | "skipped"
export interface PreflightRecord { endpoint: CheckResult; registered: CheckResult; cwd: CheckResult }
export const preflightOk = (r: PreflightRecord): boolean =>
  [r.endpoint, r.registered, r.cwd].every((v) => v === "ok" || v.startsWith("ok+") || v.startsWith("pending:writable") || v === "skipped");
export const preflightSummary = (r: PreflightRecord): string => `endpoint=${r.endpoint} registered=${r.registered} cwd=${r.cwd}`;

/** Bounded TCP connect: "ok" or "unreachable:<code>". */
export function probeTcp(host: string, port: number, timeoutMs = 3000): Promise<CheckResult> {
  return new Promise((resolve) => {
    const h = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const s = connect({ host: h, port });
    const done = (r: CheckResult) => { clearTimeout(t); s.removeAllListeners(); s.on("error", () => {}); s.destroy(); resolve(r); };
    const t = setTimeout(() => done("unreachable:ETIMEDOUT"), timeoutMs);
    s.once("connect", () => done("ok"));
    s.once("error", (e) => done(`unreachable:${(e as { code?: string }).code ?? "error"}`));
  });
}

/** Endpoint check for a ws(s):// URL (direct mode). */
export async function checkEndpointUrl(url: string, timeoutMs?: number): Promise<CheckResult> {
  let u: URL;
  try { u = new URL(url); } catch { return "unreachable:bad-url"; }
  const port = u.port ? Number(u.port) : u.protocol === "wss:" ? 443 : 80;
  return probeTcp(u.hostname, port, timeoutMs);
}

function traversable(path: string): string | null {
  try { accessSync(path, constants.R_OK | constants.X_OK); return null; }
  catch (e) { return (e as { code?: string }).code ?? "error"; }
}

/** cwd check: process cwd, plus (same-machine host only) spec dirs. */
export function checkCwd(opts: { cwd?: string; specDirs?: string[]; local: boolean }): CheckResult {
  let cwd: string;
  try { cwd = opts.cwd ?? process.cwd(); } catch (e) { return `bad:(cwd):${(e as { code?: string }).code ?? "error"}`; }
  const c = traversable(cwd);
  if (c) return `bad:${cwd}:${c}`;
  const dirs = opts.specDirs ?? [];
  if (!dirs.length) return "ok";
  if (!opts.local) return "ok+remote-unchecked";
  for (const d of dirs) { const r = traversable(d); if (r) return `bad:${d}:${r}`; }
  return "ok";
}

/** spawn-send: can the state dir take the registration write? */
export function checkRegistrationWritable(stateDir: string): CheckResult {
  try { accessSync(stateDir, constants.W_OK | constants.X_OK); return "pending:writable"; }
  catch (e) { return `pending:unwritable:${(e as { code?: string }).code ?? "error"}`; }
}

/** Fold the record into flat action-log params. */
export function preflightParams(r: PreflightRecord): Record<string, string | boolean> {
  return { preflightEndpoint: r.endpoint, preflightRegistered: r.registered, preflightCwd: r.cwd, preflightOk: preflightOk(r) };
}
