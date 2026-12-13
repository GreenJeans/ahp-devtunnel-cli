/** Attend facility (stall-prevention design item 2b, 2026-12-10): a
 *  long-running CLI process that watches ONE target daemon's gates and
 *  answers the ones its declared policy covers. CLI-side only — the daemon
 *  (the agent-host server) is upstream and unchanged.
 *
 *  Binding compile rulings (session `stall-prevention-design`, closed
 *  2026-12-10 20:35 PT):
 *  - ESCALATE IS THE DEFAULT. Attend answers exactly one shape — a
 *    `tool-confirmation` gate on a session its policy covers for that kind
 *    and that is not human-ticketed. Every other shape is escalated: logged,
 *    never answered.
 *  - `input` (elicitation) is EXCLUDED: attend never answers it, even when a
 *    policy lists it.
 *  - The answerer is derived (F-a); the policy file is the human-ticketed
 *    marker `sessions` consults (src/session-status.ts).
 *  - Driver heartbeat carries {kind, host, lastBeat, cadenceS}; a reader
 *    treats the driver as dead when now − lastBeat > 3 × cadenceS (F-d).
 *
 *  Answers go through the ticketed `answer` verb itself (a child process
 *  running this CLI's `answer` command with a ticket attend derives from its
 *  own payload bytes) — never around it. Every rail that verb carries (kill
 *  switch, read-only latch, target policy, `.write-sessions` allowlist,
 *  `.write-enabled` flag, live canary + re-check, single dispatch, bounded
 *  verify, `.action-log.jsonl` intent/outcome) applies to every answer
 *  attend sends.
 *
 *  Named limit: poll-based (policy `cadenceS`, default 20). The design's
 *  principle is event-driven wherever possible; this verb's cadence is the
 *  named exception until `watch --follow` integration (recorded follow-on,
 *  not built here). */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CliError } from "./json-output.js";
import { STATE_FILE_MODE } from "./state-dir.js";

// ---- policy --------------------------------------------------------------

export const ATTEND_POLICY_FILE = "attend-policy.json";
export const ATTEND_POLICY_ENV = "AHP_ATTEND_POLICY";
export const ATTEND_ACTIONS_FILE = "attend-actions.jsonl";
export const DEFAULT_HEARTBEAT_FILE = "attend-heartbeat.json";
export const DEFAULT_CADENCE_S = 20;
/** F-d: a reader treats the driver as dead past this many cadences. */
export const DEAD_AFTER_CADENCES = 3;
/** Consecutive sha-mismatch answer refusals that trip the
 *  STALE-TICKET-REGIME alert. A sha-mismatch refusal means attend's
 *  derived ticket did not verify under the answer verb's regime —
 *  one gate can mismatch on its own (a stale hand-minted ticket, a
 *  clock edge), but three in a row, with no other outcome between,
 *  is a regime: the ticket secret rotated, or the two processes'
 *  state dirs diverged, and every covered gate will refuse the same
 *  way until a human repairs it. At the default 20s cadence even a
 *  one-gate-per-cycle host trips this within about a minute. */
export const STALE_REGIME_STREAK = 3;
export const STALE_TICKET_REGIME = "STALE-TICKET-REGIME";
/** The one gate kind attend can ever answer. */
export const ANSWERABLE_KIND = "tool-confirmation";
/** Kinds attend never answers, whatever the policy says (compile ruling:
 *  kind:input excluded). `elicitation` is the design's name for `input`. */
export const EXCLUDED_KINDS: ReadonlySet<string> = new Set(["input", "elicitation"]);
/** The exact answer bytes attend sends: approve this one call (no
 *  server-offered option is ever selected, so never "allow always"). The
 *  ticket is computed over exactly these bytes. */
export const ATTEND_ANSWER_PAYLOAD = '{"approve":true}';
/** Policy key matching every session without an exact entry. */
export const WILDCARD = "*";

export interface SessionPolicy { answer: string[]; humanTicketed: boolean }
export interface AttendPolicy {
  path: string;
  sessions: Record<string, SessionPolicy>;
  escalateDefault: true;
  cadenceS: number;
  /** Absolute heartbeat path (policy `heartbeat`, relative to the state dir). */
  heartbeat: string;
}

const POLICY_KEYS = new Set(["sessions", "escalateDefault", "cadenceS", "heartbeat"]);
const ENTRY_KEYS = new Set(["answer", "humanTicketed"]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Policy path precedence: `--policy` flag → `AHP_ATTEND_POLICY` → the
 *  state dir's `attend-policy.json`. */
export function resolvePolicyPath(flag: string | undefined, stateDirPath: string, env: NodeJS.ProcessEnv = process.env): string {
  if (flag) return resolve(flag);
  if (env[ATTEND_POLICY_ENV]) return resolve(env[ATTEND_POLICY_ENV] as string);
  return join(stateDirPath, ATTEND_POLICY_FILE);
}

/** Parse + shape-check a policy file's text. Unknown keys are refused (a
 *  typo must not silently drop a claim). `escalateDefault` may be omitted
 *  (it is always true) but never false: there is no answer-by-default mode. */
export function parseAttendPolicy(text: string, path: string, stateDirPath: string): AttendPolicy {
  const bad = (what: string) => new CliError("usage", `attend policy ${path}: ${what} — no valid policy, no attend`);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw bad("not valid JSON"); }
  if (!isObj(raw)) throw bad("must be a JSON object");
  for (const k of Object.keys(raw)) if (!POLICY_KEYS.has(k)) throw bad(`unknown key "${k}" (allowed: ${[...POLICY_KEYS].join(", ")})`);
  if (raw.escalateDefault !== undefined && raw.escalateDefault !== true) throw bad(`"escalateDefault" must be true (escalate is the default for every uncovered shape; there is no other mode)`);
  if (!isObj(raw.sessions)) throw bad(`"sessions" must be an object keyed by session URI or "${WILDCARD}"`);
  const sessions: Record<string, SessionPolicy> = {};
  for (const [uri, e] of Object.entries(raw.sessions)) {
    if (!uri.trim()) throw bad(`"sessions" has an empty key`);
    if (!isObj(e)) throw bad(`sessions["${uri}"] must be an object`);
    for (const k of Object.keys(e)) if (!ENTRY_KEYS.has(k)) throw bad(`sessions["${uri}"] has unknown key "${k}" (allowed: ${[...ENTRY_KEYS].join(", ")})`);
    if (e.answer !== undefined && !(Array.isArray(e.answer) && e.answer.every((x) => typeof x === "string" && x.length > 0))) throw bad(`sessions["${uri}"].answer must be an array of gate kinds`);
    if (e.humanTicketed !== undefined && typeof e.humanTicketed !== "boolean") throw bad(`sessions["${uri}"].humanTicketed must be true or false`);
    sessions[uri] = { answer: (e.answer as string[] | undefined) ?? [], humanTicketed: (e.humanTicketed as boolean | undefined) ?? false };
  }
  if (raw.cadenceS !== undefined && !(typeof raw.cadenceS === "number" && Number.isInteger(raw.cadenceS) && raw.cadenceS >= 1)) throw bad(`"cadenceS" must be a positive integer (seconds)`);
  if (raw.heartbeat !== undefined && !(typeof raw.heartbeat === "string" && raw.heartbeat.trim())) throw bad(`"heartbeat" must be a non-empty path`);
  const hb = (raw.heartbeat as string | undefined) ?? DEFAULT_HEARTBEAT_FILE;
  return { path, sessions, escalateDefault: true, cadenceS: (raw.cadenceS as number | undefined) ?? DEFAULT_CADENCE_S, heartbeat: isAbsolute(hb) ? hb : join(stateDirPath, hb) };
}

/** Load the policy for `attend`: absent is a loud refusal (no policy = no
 *  attend), as is anything malformed. */
export function loadAttendPolicy(path: string, stateDirPath: string): AttendPolicy {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) {
    const code = (e as { code?: string }).code;
    throw new CliError("usage", `attend: no policy file at ${path}${code && code !== "ENOENT" ? ` (${code})` : ""} — no policy = no attend. Write one (see docs/details.md#attend-policy-gated-gate-answering) or point --policy / ${ATTEND_POLICY_ENV} at it.`);
  }
  return parseAttendPolicy(text, path, stateDirPath);
}

/** Best-effort read for the composed status (`sessions`): absent = null
 *  (no marker; derivation by kind), malformed = an error string. */
export function readPolicyMarker(path: string, stateDirPath: string): { policy: AttendPolicy | null; error: string | null } {
  if (!existsSync(path)) return { policy: null, error: null };
  try { return { policy: loadAttendPolicy(path, stateDirPath), error: null }; } catch (e) { return { policy: null, error: (e as Error).message }; }
}

/** The policy entry for a session: an exact URI entry wins over `*`. */
export function policyEntryFor(policy: Pick<AttendPolicy, "sessions">, sessionUri: string): { key: string; entry: SessionPolicy } | null {
  if (Object.hasOwn(policy.sessions, sessionUri)) return { key: sessionUri, entry: policy.sessions[sessionUri] };
  if (Object.hasOwn(policy.sessions, WILDCARD)) return { key: WILDCARD, entry: policy.sessions[WILDCARD] };
  return null;
}

/** The human-ticketed marker 2a's answerer derivation consults. */
export function isHumanTicketed(policy: Pick<AttendPolicy, "sessions"> | null, sessionUri: string): boolean {
  return policy ? policyEntryFor(policy, sessionUri)?.entry.humanTicketed === true : false;
}

// ---- decision ------------------------------------------------------------

export type DecisionBasis = "policy-covered" | "kind-excluded" | "human-ticketed" | "session-uncovered" | "kind-uncovered" | "answer-failed" | "answer-deferred";
export interface Decision { answer: boolean; basis: DecisionBasis; policyEntry: string | null }

/** The decision for one open gate. Order matters: the kind exclusion is
 *  checked first, so no policy entry can ever reach an input gate. */
export function decideGate(policy: Pick<AttendPolicy, "sessions">, sessionUri: string, kind: string): Decision {
  if (EXCLUDED_KINDS.has(kind)) return { answer: false, basis: "kind-excluded", policyEntry: null };
  const hit = policyEntryFor(policy, sessionUri);
  if (!hit) return { answer: false, basis: "session-uncovered", policyEntry: null };
  if (hit.entry.humanTicketed) return { answer: false, basis: "human-ticketed", policyEntry: hit.key };
  if (kind !== ANSWERABLE_KIND || !hit.entry.answer.includes(kind)) return { answer: false, basis: "kind-uncovered", policyEntry: hit.key };
  return { answer: true, basis: "policy-covered", policyEntry: hit.key };
}

// ---- action log ----------------------------------------------------------

export type DecisionName = "answered" | "escalated" | "would-answer" | "would-escalate" | "deferred";
export interface AnswerOutcome {
  /** ok = dispatched and verified; refused/error = the answer verb's own
   *  outcome; unknown = dispatched, verify timed out (never retried). */
  result: "ok" | "refused" | "error" | "unknown";
  code: string | null;
  exitCode: number | null;
  verified: boolean | null;
  resolution: string | null;
  message: string | null;
  ticketSha256: string;
}
export interface AttendAction {
  at: string;
  target: string;
  sessionUri: string;
  gateId: string;
  turnId: string;
  kind: string;
  decision: DecisionName;
  basis: DecisionBasis;
  policyEntry: string | null;
  answerOutcome: AnswerOutcome | null;
}

/** Append one decision line (0600, append-only). Throws on failure: an
 *  unrecordable decision stops attend rather than run unlogged. */
export function appendAttendAction(stateDirPath: string, a: AttendAction): string {
  const p = join(stateDirPath, ATTEND_ACTIONS_FILE);
  const fresh = !existsSync(p);
  appendFileSync(p, JSON.stringify(a) + "\n", { mode: STATE_FILE_MODE });
  if (fresh) { try { chmodSync(p, STATE_FILE_MODE); } catch { /* best effort */ } }
  return p;
}

// ---- heartbeat -----------------------------------------------------------

export interface Heartbeat {
  kind: "attend";
  host: string | null;
  hostSource: string;
  target: string;
  lastBeat: string;
  cadenceS: number;
  pid: number;
  startedAt: string;
  state: "running" | "stopped";
  dryRun: boolean;
  policy: string;
  actionLog: string;
  cycles: number;
  /** The CLI version the running driver was started from. */
  version: string;
  /** Named alert while a condition needs a human, else null. The one
   *  alert today is "STALE-TICKET-REGIME": a streak of consecutive
   *  sha-mismatch answer refusals (see STALE_REGIME_STREAK). */
  alert: string | null;
  lastCycle: { at: string; ok: boolean; sessions?: number; waiting?: number; decisions?: number; error?: string } | null;
}

/** Atomic rewrite (tmp + rename, 0600). */
export function writeHeartbeat(path: string, hb: Heartbeat): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(hb, null, 1) + "\n", { mode: STATE_FILE_MODE });
  renameSync(tmp, path);
}

/** F-d dead rule, for readers (and the collision check below). */
export function heartbeatDead(hb: Pick<Heartbeat, "lastBeat" | "cadenceS">, now: Date = new Date()): boolean {
  const t = Date.parse(hb.lastBeat);
  return !Number.isFinite(t) || now.getTime() - t > DEAD_AFTER_CADENCES * hb.cadenceS * 1000;
}

// ---- single instance per target -------------------------------------------

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}

/** Lock file name for a target: readable slug + a short hash (no collisions
 *  between targets that slug alike). */
export function lockFileFor(target: string): string {
  const slug = target.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60);
  return `attend-${slug}-${createHash("sha256").update(target).digest("hex").slice(0, 8)}.lock`;
}

/** Take the per-target lock (O_EXCL). A lock whose pid is dead is stale and
 *  replaced; a live pid (or an unreadable lock) refuses loudly. Returns the
 *  release function (removes the lock only while it is still ours). */
export function acquireLock(stateDirPath: string, target: string): { path: string; release: () => void; replacedStale: number | null } {
  const p = join(stateDirPath, lockFileFor(target));
  const body = JSON.stringify({ pid: process.pid, target, startedAt: new Date().toISOString() }) + "\n";
  let replacedStale: number | null = null;
  for (let tries = 0; tries < 2; tries++) {
    try {
      const fd = openSync(p, "wx", STATE_FILE_MODE);
      try { writeSync(fd, body); } finally { closeSync(fd); }
      const release = () => {
        try { if ((JSON.parse(readFileSync(p, "utf8")) as { pid?: unknown }).pid === process.pid) rmSync(p, { force: true }); } catch { /* gone */ }
      };
      return { path: p, release, replacedStale };
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
      let held: { pid?: unknown } | null = null;
      try { held = JSON.parse(readFileSync(p, "utf8")) as { pid?: unknown }; } catch { held = null; }
      const pid = typeof held?.pid === "number" ? held.pid : NaN;
      if (held === null || !Number.isInteger(pid)) throw new CliError("usage", `attend: lock ${p} exists but is unreadable — refusing to start (one attend per target); remove it if no attend is running for ${target}`);
      if (pidAlive(pid)) throw new CliError("usage", `attend: another attend (pid ${pid}) already holds ${p} for target ${target} — one attend per target; refusing to start`);
      rmSync(p, { force: true });
      replacedStale = pid;
    }
  }
  throw new CliError("usage", `attend: could not take lock ${p} (raced another starter) — refusing to start`);
}

/** Refuse to share a heartbeat path with a live attend for another target
 *  (the census reads one driver per path). */
export function assertHeartbeatFree(path: string, target: string): void {
  let hb: Partial<Heartbeat>;
  try { hb = JSON.parse(readFileSync(path, "utf8")) as Partial<Heartbeat>; } catch { return; }
  if (hb.state === "running" && hb.target !== target && typeof hb.pid === "number" && hb.pid !== process.pid && pidAlive(hb.pid)) {
    throw new CliError("usage", `attend: heartbeat ${path} belongs to a live attend (pid ${hb.pid}) for target ${hb.target} — declare a separate "heartbeat" path in this target's policy`);
  }
}

// ---- answering via the ticketed answer verb -------------------------------

export interface AnswerRequest { sessionUri: string; gateId: string; payloadText: string; ticketSha256: string }
export type AnswerRunner = (req: AnswerRequest) => Promise<AnswerOutcome>;

const REFUSED_CODES = new Set(["usage", "disconnected", "gate-disabled", "not-allowlisted", "sha-mismatch", "title-mismatch"]);

/** Classify the answer verb's `--json` value + exit code. */
export function outcomeFromAnswerJson(stdout: string, exitCode: number | null, ticketSha256: string): AnswerOutcome {
  // `--json` prints exactly one JSON value (possibly pretty-printed).
  let v: Record<string, unknown> | null = null;
  try { const parsed: unknown = JSON.parse(stdout); v = isObj(parsed) ? parsed : null; } catch { v = null; }
  if (!v) return { result: exitCode === 0 ? "unknown" : "error", code: null, exitCode, verified: null, resolution: null, message: `answer produced no JSON value (exit ${exitCode})`, ticketSha256 };
  const d = isObj(v.dispatched) ? v.dispatched : null;
  if (typeof v.error === "string") {
    const code = v.error;
    const result = code === "timeout" ? "unknown" : REFUSED_CODES.has(code) ? "refused" : "error";
    return { result, code, exitCode, verified: d && typeof d.verified === "boolean" ? d.verified : null, resolution: null, message: typeof v.message === "string" ? v.message : null, ticketSha256 };
  }
  const verified = d?.verified === true;
  return { result: verified && exitCode === 0 ? "ok" : "unknown", code: null, exitCode, verified, resolution: typeof d?.resolution === "string" ? d.resolution : null, message: null, ticketSha256 };
}

/** argv for one answer run (node + optional tsx loader + this CLI's entry). */
export function answerArgv(cliEntry: string, targetArgs: string[], req: AnswerRequest, answerFile: string): string[] {
  return [
    ...(cliEntry.endsWith(".ts") ? ["--import", "tsx"] : []),
    cliEntry, "answer", ...targetArgs,
    "--session", req.sessionUri, "--gate", req.gateId,
    "--answer-file", answerFile, "--ticket-sha256", req.ticketSha256, "--json",
  ];
}

/** The default runner: write the payload to a private temp file (exact
 *  bytes, no trailing newline — the ticket covers exactly these bytes), run
 *  this CLI's `answer` verb as a child process, classify its JSON result. */
export function subprocessAnswerRunner(cliEntry: string, targetArgs: string[], timeoutMs = 120_000): AnswerRunner {
  return async (req) => {
    const dir = mkdtempSync(join(tmpdir(), "ahp-attend-"));
    const file = join(dir, "answer.json");
    try {
      writeFileSync(file, req.payloadText, { mode: STATE_FILE_MODE });
      const { stdout, code } = await new Promise<{ stdout: string; code: number | null }>((res) => {
        execFile(process.execPath, answerArgv(cliEntry, targetArgs, req, file), { cwd: dirname(dirname(cliEntry)), env: process.env, timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, out) => {
          const c = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : null) : 0;
          res({ stdout: String(out ?? ""), code: c });
        });
      });
      return outcomeFromAnswerJson(stdout, code, req.ticketSha256);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

// ---- the watch loop --------------------------------------------------------

export interface ObservedGate { kind: string; id: string; turnId: string }
export interface ObservedSession { uri: string; gates: ObservedGate[] }
export interface CycleRead { sessions: number; waiting: ObservedSession[]; host?: { label: string; source: string } }

export interface AttendDeps {
  policy: AttendPolicy;
  target: string;
  stateDir: string;
  dryRun: boolean;
  /** One composed read of the target (all sessions; the waiting ones returned). */
  read: () => Promise<CycleRead>;
  /** Ticket for one gate, derived from the payload bytes exactly as `answer` does. */
  ticketFor: (sessionUri: string, gateId: string, payloadText: string) => string;
  answer: AnswerRunner;
  host: { label: string | null; source: string };
  /** CLI version, carried into the heartbeat (the caller resolves it;
   *  "unknown" when a test drives the loop without one). */
  version?: string;
  maxCycles?: number;
  /** Interruptible sleep; resolves early when stop() is called. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => Date;
  log?: (line: string) => void;
  signal?: AbortSignal;
}
export interface AttendSummary { cycles: number; decisions: Record<DecisionName, number>; failedCycles: number; actionLog: string; heartbeat: string }

const defaultSleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
  if (signal.aborted) return r();
  const t = setTimeout(() => { signal.removeEventListener("abort", done); r(); }, ms);
  const done = () => { clearTimeout(t); r(); };
  signal.addEventListener("abort", done, { once: true });
});

/** Run the loop until maxCycles or the signal aborts. Each gate (session,
 *  turn, gate id) is decided once per run; a failed answer is logged as
 *  answered-with-outcome and then escalated (basis answer-failed) — never
 *  retried. The one exception is a `gate-disabled` refusal: the answer
 *  verb refused before any ticket was evaluated because another process
 *  held the shared write gate at that moment (a manual send or
 *  archive-confirm in the same state dir). That collision is transient,
 *  so the gate is un-decided, the attempt logged as a deferral (never an
 *  escalation), and a later cycle retries while the gate still pends;
 *  the gate's own lifetime (answered or expired) bounds the retries.
 *  Heartbeat: rewritten at start, at every cycle end, and after
 *  every decision (so a long answer never reads as a dead driver). */
export async function runAttendLoop(d: AttendDeps): Promise<AttendSummary> {
  const now = d.now ?? (() => new Date());
  const log = d.log ?? (() => {});
  const sleep = d.sleep ?? defaultSleep;
  const signal = d.signal ?? new AbortController().signal;
  const actionLog = join(d.stateDir, ATTEND_ACTIONS_FILE);
  const decisions: Record<DecisionName, number> = { answered: 0, escalated: 0, "would-answer": 0, "would-escalate": 0, deferred: 0 };
  const decided = new Set<string>();
  const startedAt = now().toISOString();
  let cycles = 0; let failedCycles = 0;
  let lastCycle: Heartbeat["lastCycle"] = null;
  let shaMismatchStreak = 0;
  const host = { ...d.host };
  const beat = (state: Heartbeat["state"] = "running") => writeHeartbeat(d.policy.heartbeat, {
    kind: "attend", host: host.label, hostSource: host.source, target: d.target, lastBeat: now().toISOString(), cadenceS: d.policy.cadenceS,
    pid: process.pid, startedAt, state, dryRun: d.dryRun, policy: d.policy.path, actionLog, cycles,
    version: d.version ?? "unknown", alert: shaMismatchStreak >= STALE_REGIME_STREAK ? STALE_TICKET_REGIME : null, lastCycle,
  });
  const record = (a: Omit<AttendAction, "at" | "target">) => {
    appendAttendAction(d.stateDir, { at: now().toISOString(), target: d.target, ...a });
    decisions[a.decision]++;
    const o = a.answerOutcome;
    log(`${a.decision} session=${a.sessionUri} gate=${a.gateId} kind=${a.kind} basis=${a.basis}${a.policyEntry ? ` policy=${a.policyEntry}` : ""}${o ? ` outcome=${o.result}${o.code ? `:${o.code}` : ""}${o.resolution ? ` resolution=${o.resolution}` : ""}` : ""}`);
  };
  beat();
  try {
    while (!signal.aborted && (d.maxCycles === undefined || cycles < d.maxCycles)) {
      cycles++;
      let read: CycleRead;
      try {
        read = await d.read();
        if (read.host) { host.label = read.host.label; host.source = read.host.source; }
      } catch (e) {
        // A usage error (e.g. --tunnel given as a name, not the id the answer
        // verb requires) will fail every cycle: stop loudly instead.
        if (e instanceof CliError && e.code === "usage") throw e;
        failedCycles++;
        lastCycle = { at: now().toISOString(), ok: false, error: (e as Error).message };
        log(`cycle ${cycles}: read failed: ${(e as Error).message}`);
        beat();
        if (signal.aborted || (d.maxCycles !== undefined && cycles >= d.maxCycles)) break;
        await sleep(d.policy.cadenceS * 1000, signal);
        continue;
      }
      let made = 0;
      for (const s of read.waiting) {
        for (const g of s.gates) {
          if (signal.aborted) break;
          const key = `${s.uri}|${g.turnId}|${g.id}`;
          if (decided.has(key)) continue;
          decided.add(key);
          made++;
          const dec = decideGate(d.policy, s.uri, g.kind);
          const base = { sessionUri: s.uri, gateId: g.id, turnId: g.turnId, kind: g.kind, policyEntry: dec.policyEntry };
          if (!dec.answer) { record({ ...base, decision: d.dryRun ? "would-escalate" : "escalated", basis: dec.basis, answerOutcome: null }); beat(); continue; }
          if (d.dryRun) { record({ ...base, decision: "would-answer", basis: dec.basis, answerOutcome: null }); beat(); continue; }
          const ticketSha256 = d.ticketFor(s.uri, g.id, ATTEND_ANSWER_PAYLOAD);
          let outcome: AnswerOutcome;
          try { outcome = await d.answer({ sessionUri: s.uri, gateId: g.id, payloadText: ATTEND_ANSWER_PAYLOAD, ticketSha256 }); }
          catch (e) { outcome = { result: "error", code: null, exitCode: null, verified: null, resolution: null, message: (e as Error).message, ticketSha256 }; }
          if (outcome.result === "refused" && outcome.code === "gate-disabled") {
            // Transient collision, not a verdict on this gate: the write
            // gate was held by another process for the moment of the
            // attempt, so no ticket was evaluated. Un-decide and defer —
            // a later cycle retries while the gate still pends. The
            // sha-mismatch streak is untouched: nothing was evaluated.
            decided.delete(key);
            record({ ...base, decision: "deferred", basis: "answer-deferred", answerOutcome: outcome });
            beat();
            continue;
          }
          // Refusal-streak breaker: consecutive sha-mismatch refusals are
          // a stale ticket regime, not per-gate failures — name it once
          // per episode on the log and carry it in the heartbeat until
          // an answer lands differently. The per-gate records below keep
          // today's shape (answered-with-outcome, then escalated).
          if (outcome.result === "refused" && outcome.code === "sha-mismatch") {
            shaMismatchStreak++;
            if (shaMismatchStreak === STALE_REGIME_STREAK) {
              log(`error ${STALE_TICKET_REGIME}: ${shaMismatchStreak} consecutive sha-mismatch answer refusals — attend's tickets no longer verify under the answer verb's regime (ticket secret rotated, or the state dirs diverged); covered gates will keep refusing until the regime is repaired`);
            }
          } else {
            shaMismatchStreak = 0;
          }
          record({ ...base, decision: "answered", basis: dec.basis, answerOutcome: outcome });
          if (outcome.result !== "ok") record({ ...base, decision: "escalated", basis: "answer-failed", answerOutcome: outcome });
          beat();
        }
      }
      lastCycle = { at: now().toISOString(), ok: true, sessions: read.sessions, waiting: read.waiting.length, decisions: made };
      beat();
      if (signal.aborted || (d.maxCycles !== undefined && cycles >= d.maxCycles)) break;
      await sleep(d.policy.cadenceS * 1000, signal);
    }
  } finally {
    try { beat("stopped"); } catch { /* best effort on the way out */ }
  }
  return { cycles, decisions, failedCycles, actionLog, heartbeat: d.policy.heartbeat };
}
