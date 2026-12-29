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
 *  Input path (B1b, D-0052): with `--follow`, attend's primary input is the
 *  host's root action stream (one long-lived subscription, src/attend-follow.ts).
 *  A session summary change on the stream wakes the decision path at once
 *  with a targeted read of that session, so a gate is decided when it is
 *  raised, not on the next poll. Polling (policy `cadenceS`, default 20)
 *  remains only as the degraded fallback while the stream is down, and
 *  entering it raises a named driver-mode alarm on the gate-event record
 *  (`driver_mode_alarm`); stream recovery clears it with its own event
 *  (`driver_mode_cleared`). Without `--follow`, attend polls as before and
 *  says so (heartbeat `driverMode: "poll"`). The decision path is the same
 *  code in every mode.
 *
 *  A read that fails or falls short never blinds the loop: it is cancelled
 *  at its bound, what it did read is decided, and only the sessions it
 *  missed are read next, one short read at a time (src/attend-reads.ts). */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, existsSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync, appendFileSync } from "node:fs";
import { open as openFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { boundedRead, OwedReads, readNothing, tallyOf, type Wanted } from "./attend-reads.js";
import { identifyPid, type PidIdentity } from "./attend-process.js";
import { CliError } from "./json-output.js";
import { scrubCommandLine } from "./scrub.js";
import { STATE_FILE_MODE } from "./state-dir.js";

// ---- policy --------------------------------------------------------------

export const ATTEND_POLICY_FILE = "attend-policy.json";
export const ATTEND_POLICY_ENV = "AHP_ATTEND_POLICY";
export const ATTEND_ACTIONS_FILE = "attend-actions.jsonl";
export const DEFAULT_HEARTBEAT_FILE = "attend-heartbeat.json";
/** Gate lifecycle events, JSONL in the state dir by default. */
export const DEFAULT_GATE_EVENT_FILE = "gate-events.jsonl";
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
/** Bound on one cycle's read:
 *  the composed read had no timeout at any layer, so one channel whose
 *  subscribe a wedged host never answered stalled the loop's first read
 *  forever — the loop never beat again while the follower kept pinging
 *  on its own connection. At the bound the read is cancelled (its
 *  connection closes) and returns the sessions it got to; with none, it
 *  rejects with `read timed out after ${READ_TIMEOUT_MS}ms` and the cycle
 *  takes the ordinary failed-cycle path; the loop lives. */
export const READ_TIMEOUT_MS = 30_000;
/** This many failed cycles in a row, or full reads in a row that never got
 *  through the host's listing, raise READ_ALARM: attend may be missing
 *  gates. A cycle fails when its read returns nothing usable. */
export const READ_ALARM_STREAK = 3;
export const READ_ALARM = "READ-FAILING";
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
  /** Absolute gate-event JSONL path (policy `gateEventFile`, relative to
   *  the state dir). Confined: it must resolve inside the state dir (P-1);
   *  every append re-checks it (see appendGateEventLine). */
  gateEventFile: string;
}

const POLICY_KEYS = new Set(["sessions", "escalateDefault", "cadenceS", "heartbeat", "gateEventFile"]);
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
  if (raw.gateEventFile !== undefined && !(typeof raw.gateEventFile === "string" && raw.gateEventFile.trim())) throw bad(`"gateEventFile" must be a non-empty path`);
  const hb = (raw.heartbeat as string | undefined) ?? DEFAULT_HEARTBEAT_FILE;
  const ge = (raw.gateEventFile as string | undefined) ?? DEFAULT_GATE_EVENT_FILE;
  const root = resolve(stateDirPath);
  const geAbs = resolve(root, ge);
  if (!geAbs.startsWith(root + sep)) throw bad(`"gateEventFile" must be a path inside the state dir (${root}); got "${ge}" — the gate event file is confined to the state dir`);
  return {
    path, sessions, escalateDefault: true, cadenceS: (raw.cadenceS as number | undefined) ?? DEFAULT_CADENCE_S,
    heartbeat: isAbsolute(hb) ? hb : join(stateDirPath, hb), gateEventFile: geAbs,
  };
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
  /** The gate event file this driver appends to (policy `gateEventFile`,
   *  resolved), so a collector can find a non-default path. */
  gateEventFile: string;
  cycles: number;
  /** The CLI version the running driver was started from. */
  version: string;
  /** Named alert while a condition needs a human, else null:
   *  "STALE-TICKET-REGIME" (a streak of consecutive sha-mismatch answer
   *  refusals, see STALE_REGIME_STREAK), else "READ-FAILING" (reads keep
   *  failing, see READ_ALARM_STREAK). */
  alert: string | null;
  /** READ_ALARM while it stands, else null (also when `alert` names the
   *  other condition). */
  readAlarm: string | null;
  /** Cycles failed in a row, up to now. */
  failedInARow: number;
  /** The input path in force (B1b): `poll` = started without `--follow`
   *  (the named poll mode); `connecting` = `--follow`, the stream not yet
   *  up (bounded by the follower's connect timeout); `follow` = the host
   *  stream is the input; `fallback` = the stream is down and attend is
   *  polling — `driverAlarm` is set for exactly as long as this lasts. */
  driverMode: DriverMode;
  /** DRIVER_MODE_ALARM while in fallback, else null. */
  driverAlarm: string | null;
  lastCycle: { at: string; ok: boolean; sessions?: number; waiting?: number; decisions?: number; error?: string; via?: ObservedVia;
    /** Sessions attend knows of and has still to read, when there are any:
     *  a full read fell short and the rest is being worked through. */
    unread?: number } | null;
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

/** Lock file name for a target: readable slug + a short hash (no collisions
 *  between targets that slug alike). */
export function lockFileFor(target: string): string {
  const slug = target.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60);
  return `attend-${slug}-${createHash("sha256").update(target).digest("hex").slice(0, 8)}.lock`;
}

/** Locks this process holds. Its own pid in a lock it does NOT hold is a
 *  previous process's, reused (a service in a container often gets the same
 *  pid back at every start). */
const heldLocks = new Set<string>();

/** Take the per-target lock (O_EXCL). It is honored only while the process it
 *  names is alive AND an attend for this target (src/attend-process.ts); a
 *  dead or reused pid makes it stale, and it is replaced. A live process that
 *  cannot be identified, or an unreadable lock, refuses loudly: two attends on
 *  one target must never run. Returns the release function (removes the lock
 *  only while it is still ours). */
export function acquireLock(stateDirPath: string, target: string, identify: (pid: number, target: string) => PidIdentity = identifyPid): { path: string; release: () => void; replacedStale: number | null; staleReason: string | null } {
  const p = join(stateDirPath, lockFileFor(target));
  const body = JSON.stringify({ pid: process.pid, target, startedAt: new Date().toISOString() }) + "\n";
  let replacedStale: number | null = null; let staleReason: string | null = null;
  for (let tries = 0; tries < 2; tries++) {
    try {
      const fd = openSync(p, "wx", STATE_FILE_MODE);
      try { writeSync(fd, body); } finally { closeSync(fd); }
      heldLocks.add(p);
      const release = () => {
        heldLocks.delete(p);
        try { if ((JSON.parse(readFileSync(p, "utf8")) as { pid?: unknown }).pid === process.pid) rmSync(p, { force: true }); } catch { /* gone */ }
      };
      return { path: p, release, replacedStale, staleReason };
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
      let held: { pid?: unknown } | null = null; let text = "";
      try { text = readFileSync(p, "utf8"); held = JSON.parse(text) as { pid?: unknown }; } catch { held = null; }
      const pid = typeof held?.pid === "number" ? held.pid : NaN;
      if (held === null || !Number.isInteger(pid)) throw new CliError("usage", `attend: lock ${p} exists but is unreadable — refusing to start (one attend per target); remove it if no attend is running for ${target}`);
      const who = pid === process.pid ? (heldLocks.has(p) ? "attend" : "other") : identify(pid, target);
      if (who === "attend") throw new CliError("usage", `attend: another attend (pid ${pid}) already holds ${p} for target ${target} — one attend per target; refusing to start`);
      if (who === "unknown") throw new CliError("usage", `attend: lock ${p} names pid ${pid}, which is running but cannot be identified — refusing to start (one attend per target); remove the lock if that process is not an attend for ${target}`);
      // Identifying took time: remove only the very lock that was judged.
      try { if (readFileSync(p, "utf8") !== text) continue; } catch { continue; }
      rmSync(p, { force: true });
      replacedStale = pid; staleReason = who === "dead" ? "not running" : "running, but not an attend for this target";
    }
  }
  throw new CliError("usage", `attend: could not take lock ${p} (raced another starter) — refusing to start`);
}

/** Refuse to share a heartbeat path with a live attend for another target
 *  (the census reads one driver per path). */
export function assertHeartbeatFree(path: string, target: string): void {
  let hb: Partial<Heartbeat>;
  try { hb = JSON.parse(readFileSync(path, "utf8")) as Partial<Heartbeat>; } catch { return; }
  if (hb.state === "running" && typeof hb.target === "string" && hb.target !== target && typeof hb.pid === "number" && hb.pid !== process.pid && ["attend", "unknown"].includes(identifyPid(hb.pid, hb.target))) {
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

// ---- gate events (emitted by attend itself, at decision time) ---------------
//
// Every gate attend observes gets lifecycle events appended to the gate
// event file (schema `gate-event/1`, one JSON object per line):
// `gate_opened` once per gate identity G (target|sessionUri|turnId|gateId)
// per attend run (a restart re-emits it for a still-open gate; subscribers
// dedupe by G) when attend first observes it, `gate_escalated` at the same moment when
// attend's decision is escalate (and later, when an in-envelope answer
// fails and attend escalates it, classification `escalated:answer-failed`),
// and `gate_resolved` when the gate is no longer open on a read — or, in
// its place, `gate_died` when attend escalated the gate, attend saw no
// answer to it, and the read that shows it gone shows its turn over — the
// session settled, or a different turn active (turnOver). `gate_died`
// means "attend saw no answer", never "nothing answered it". Once every
// gate attend tracked on a turn has closed and a read shows that turn
// over, one `turn_ended`
// carries that turn's gate history; it is an observation, not a verdict —
// a turn that ended right after an answered gate and one that continued
// both emit it, and the record (activity seen after the last gate) is what
// tells them apart. Emission
// is append-only and failure-isolated: appends are queued off the answer
// path (never awaited by it) and an append failure is logged, never thrown.
// Events change nothing about what attend answers or how.

/** The envelope's `v`. `v: 1` IS the `gate-event/1` schema tag — there
 *  is no separate `schema` field; additive fields (e.g. `dry_run`) keep
 *  v at 1. */
export const GATE_EVENT_VERSION = 1;
export const COMMAND_SHAPE_MAX = 500;
export type GateEventType = "gate_opened" | "gate_escalated" | "gate_resolved" | "gate_died";
/** How a gate cleared, best-known from attend's own reads; `unknown` when
 *  attend cannot tell (never guessed). */
export type GateResolvedHow = "answered-by-attend" | "escalated" | "session-surface" | "session-gone" | "unknown";
export type GateEventAnswerer = "attend" | "session-surface" | "unknown" | null;
export interface GateEvent {
  v: typeof GATE_EVENT_VERSION;
  ts: string;
  type: GateEventType;
  gate: { target: string; sessionUri: string; turnId: string; gateId: string; kind: string };
  /** Tool-confirmation gates: the command string (secret-scrubbed, first
   *  COMMAND_SHAPE_MAX chars); null for every other kind. */
  command_shape: string | null;
  /** in-envelope | escalated:<basis> | kind-excluded | human-ticketed. */
  classification: string;
  /** gate_opened: the INTENDED answerer from attend's decision, before any
   *  answer exists — `attend` for an in-envelope gate, else null; it is
   *  not a claim that anything answered. gate_resolved: who cleared the
   *  gate, best-known (resolutionOf). gate_escalated / gate_died: null. */
  answerer: GateEventAnswerer;
  /** opened→resolved delta on gate_resolved; null otherwise. */
  wait_ms: number | null;
  /** gate_resolved only; null on the other types. */
  how: GateResolvedHow | null;
  /** Present (always `true`) only on events attend emits in dry-run mode,
   *  where no answer will ever be sent; absent otherwise. Additive within
   *  gate-event/1. */
  dry_run?: true;
  /** gate_opened only, and only when attend runs with `--follow` (absent
   *  in poll mode, so poll-mode lines are unchanged): which read first
   *  showed the gate — `stream` (a targeted read woken by the host
   *  stream), `reconcile` (the full read on start or on stream recovery)
   *  or `poll` (a fallback poll while the stream was down). Additive. */
  observed_via?: ObservedVia;
  /** gate_opened with observed_via `stream` only: when the stream
   *  notification that woke the read arrived (the earliest wake for the
   *  session since its last read). `ts` − `wake_ts` is attend's own
   *  wake-to-observe time. Additive. */
  wake_ts?: string;
}

export type ObservedVia = "stream" | "reconcile" | "poll";

// ---- driver mode (B1b) -------------------------------------------------------

/** The input path in force; see Heartbeat.driverMode. */
export type DriverMode = "poll" | "connecting" | "follow" | "fallback";
/** The named driver-mode alarm, carried on the heartbeat while attend is
 *  in fallback and on the `driver_mode_alarm` event that raises it. */
export const DRIVER_MODE_ALARM = "DRIVER-MODE-FALLBACK";
export type DriverModeEventType = "driver_mode_alarm" | "driver_mode_cleared";
/** Driver-mode transition, in the gate-event/1 envelope (so it lands on the
 *  same record every subscriber already tails). `gate` carries only the
 *  target; the session/turn/gate fields and the gate-level fields are null.
 *  - `driver_mode_alarm`: attend entered fallback (the stream is down, or
 *    never came up within the connect timeout) — it is polling now.
 *  - `driver_mode_cleared`: the stream is back; attend is in follow mode
 *    again and the alarm it raised is cleared. */
export interface DriverModeEvent {
  v: typeof GATE_EVENT_VERSION;
  ts: string;
  type: DriverModeEventType;
  gate: { target: string; sessionUri: null; turnId: null; gateId: null; kind: null };
  command_shape: null;
  classification: null;
  answerer: null;
  wait_ms: null;
  how: null;
  driver: {
    /** The mode entered. */
    mode: "fallback" | "follow";
    /** The mode left. */
    previous: DriverMode;
    /** DRIVER_MODE_ALARM on the alarm; null on the clear. */
    alarm: string | null;
    /** Why the stream went down (alarm), or "stream up" (clear). */
    reason: string;
    /** driver_mode_cleared only: when the alarm it clears was raised, and
     *  how long attend ran in fallback. */
    alarmRaisedAt?: string;
    fallback_ms?: number;
  };
  /** As GateEvent.dry_run. */
  dry_run?: true;
}

/** One stream signal, as the loop consumes it (FollowInbox.next). */
export type FollowSignal =
  | { kind: "wake"; sessions: Map<string, number> | "all" }
  | { kind: "down"; reason: string }
  | { kind: "up" };

/** The hand-off between the stream follower (src/attend-follow.ts, or a
 *  test) and the loop. The follower pushes; the loop pulls with next().
 *  Transitions (down/up) are kept in order and always delivered before
 *  wakes, so an outage between two loop iterations is never collapsed
 *  away: a down followed by an up is two signals, and both land on the
 *  record. Wakes coalesce per session (the earliest wake time is kept). */
export class FollowInbox {
  private wakes = new Map<string, number>();
  private wakeAll = false;
  private transitions: ({ kind: "down"; reason: string } | { kind: "up" })[] = [];
  private notify: (() => void) | null = null;
  /** Wakes folded into a catalog wake already handed out. */
  private folded = new Map<string, number>();
  /** A session summary changed (uri), or the whole catalog may have (null). */
  wake(uri: string | null, atMs: number = Date.now()): void {
    if (uri === null) this.wakeAll = true;
    else if (!this.wakes.has(uri)) this.wakes.set(uri, atMs);
    this.kick();
  }
  down(reason: string): void { this.transitions.push({ kind: "down", reason }); this.kick(); }
  up(): void { this.transitions.push({ kind: "up" }); this.kick(); }
  /** Hand over the pending wakes to a full read about to cover them. The
   *  caller owes a read to any that read does not reach. */
  coverWakes(): Map<string, number> {
    const covered = new Map([...this.wakes, ...this.folded]); // folded ones are older: they win
    this.wakes.clear(); this.folded.clear(); this.wakeAll = false;
    return covered;
  }
  /** The next down/up, if one is pending. */
  takeTransition(): FollowSignal | null { return this.transitions.shift() ?? null; }
  private kick(): void { const n = this.notify; this.notify = null; n?.(); }
  private take(): FollowSignal | null {
    const t = this.transitions.shift();
    if (t) return t;
    if (this.wakeAll) { this.folded = this.coverWakes(); return { kind: "wake", sessions: "all" }; }
    if (this.wakes.size) { const s = this.wakes; this.wakes = new Map(); return { kind: "wake", sessions: s }; }
    return null;
  }
  /** The next signal; null when `timeoutMs` elapses first (null timeout =
   *  wait indefinitely) or the signal aborts. */
  async next(timeoutMs: number | null, signal: AbortSignal): Promise<FollowSignal | null> {
    for (;;) {
      const got = this.take();
      if (got || signal.aborted) return got;
      const woke = await new Promise<boolean>((r) => {
        let t: NodeJS.Timeout | undefined;
        const onAbort = () => { clearTimeout(t); this.notify = null; r(false); };
        this.notify = () => { clearTimeout(t); signal.removeEventListener("abort", onAbort); r(true); };
        if (timeoutMs !== null) t = setTimeout(() => { this.notify = null; signal.removeEventListener("abort", onAbort); r(false); }, timeoutMs);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      if (!woke) return this.take();
    }
  }
}

/** One gate's line in a turn_ended history. */
export interface TurnGateHistory {
  gateId: string;
  kind: string;
  classification: string;
  /** The gate's closing event. */
  end: "gate_resolved" | "gate_died";
  /** gate_resolved's `how`; null for gate_died. */
  how: GateResolvedHow | null;
  answerer: GateEventAnswerer;
  wait_ms: number;
  /** When attend wrote the closing event. */
  closedAt: string;
}
/** Turn-end observation, in the gate-event/1 envelope: `gate` carries the
 *  turn identity (gateId/kind null); the gate-level fields are null. */
export interface TurnEndedEvent {
  v: typeof GATE_EVENT_VERSION;
  ts: string;
  type: "turn_ended";
  gate: { target: string; sessionUri: string; turnId: string; gateId: null; kind: null };
  command_shape: null;
  classification: null;
  answerer: null;
  wait_ms: null;
  how: null;
  turn: {
    /** The session status on the read the turn end was observed on: a
     *  settled status (`idle`/`error`), or — when a different turn was
     *  already active on that read (turnReplaced) — that read's status. */
    status: string;
    firstGateOpenedAt: string;
    lastGateClosedAt: string;
    /** Reads after the last gate closed (or on which it closed) that
     *  showed the session still active — the same turn continuing, or a
     *  new turn replacing it (the read that ends the turn by replacement
     *  counts). 0 = the next look already showed it settled: no
     *  continuation observed, to one poll's resolution. Reset whenever a
     *  gate on the turn opens or closes, so it counts only activity after
     *  the turn's LAST gate. */
    activeReadsAfterLastGate: number;
    /** Active turn ids those reads showed (the same turn continuing, or a
     *  new one), in first-seen order. */
    activeTurnIdsAfterLastGate: string[];
  };
  /** Every gate attend tracked on the turn, in open order. */
  history: TurnGateHistory[];
  /** As GateEvent.dry_run. */
  dry_run?: true;
}
export type GateStreamEvent = GateEvent | TurnEndedEvent | DriverModeEvent;

/** A session is settled when it has no active turn and its status is idle
 *  or error. `unknown` (and any other status) is never read as settled. */
export function sessionSettled(st: { status: string; activeTurnId: string | null } | undefined): boolean {
  return st !== undefined && st.activeTurnId === null && (st.status === "idle" || st.status === "error");
}

/** The session's active turn is a DIFFERENT turn than `turnId`: that turn
 *  has ended even though the session is not settled (a new turn started
 *  within one poll). Any status; null activeTurnId never counts. */
export function turnReplaced(st: { activeTurnId: string | null } | undefined, turnId: string): boolean {
  return st !== undefined && st.activeTurnId !== null && st.activeTurnId !== turnId;
}

/** The gate's turn is over on this read: the session settled, or another
 *  turn replaced it (P-3/R1-1). */
export function turnOver(st: { status: string; activeTurnId: string | null } | undefined, turnId: string): boolean {
  return sessionSettled(st) || turnReplaced(st, turnId);
}

/** A gate that dies with its turn: attend escalated it and attend saw no
 *  answer to it (attend sent none, or the answer verb refused before
 *  dispatch). An unverified/errored dispatch may be what cleared the gate,
 *  so it never reads as died. `gate_died` means "attend saw no answer" —
 *  never "nothing answered it": an answer attend cannot see (a surface
 *  answer in the same poll the turn ended) is not excluded. */
export function diesWithTurn(f: OpenGateFacts): boolean {
  return f.escalated && (f.answered === null || f.answered === "refused");
}

/** Gate identity G (the dedupe key for gate_opened). The dedupe holds per
 *  attend RUN: a restarted attend re-emits gate_opened for a gate still
 *  open, so subscribers dedupe by G. */
export function gateIdentity(target: string, sessionUri: string, turnId: string, gateId: string): string {
  return `${target}|${sessionUri}|${turnId}|${gateId}`;
}

/** Attend's decision in the event vocabulary (reuses DecisionBasis). */
export function classificationOf(dec: Pick<Decision, "answer" | "basis">): string {
  if (dec.answer) return "in-envelope";
  if (dec.basis === "kind-excluded" || dec.basis === "human-ticketed") return dec.basis;
  return `escalated:${dec.basis}`;
}

/** The command string of a tool-confirmation gate (its `toolInput`: the
 *  string itself, or an object's `command` string, else its JSON), scrubbed
 *  by scrubCommandLine and truncated; null for other kinds or no input.
 *  The redaction boundary is scrubCommandLine's (src/scrub.ts): what it
 *  names as not redacted can reach the event file. */
export function commandShapeOf(g: { kind: string; toolInput?: unknown }): string | null {
  if (g.kind !== ANSWERABLE_KIND || g.toolInput === undefined || g.toolInput === null) return null;
  // Total: this runs inside the composed read, where a throw would turn a
  // readable session into a read error — an unrenderable input is null.
  try {
    const ti = g.toolInput;
    const raw = typeof ti === "string" ? ti : isObj(ti) && typeof ti.command === "string" ? ti.command : JSON.stringify(ti);
    return typeof raw === "string" ? scrubCommandLine(raw).slice(0, COMMAND_SHAPE_MAX) : null;
  } catch { return null; }
}

/** What attend knows about one open gate, for its resolve attribution. */
export interface OpenGateFacts {
  /** The answer verb's result for attend's answer (null = attend sent none). */
  answered: AnswerOutcome["result"] | null;
  /** Attend escalated (or, in dry-run, would have escalated) this gate. */
  escalated: boolean;
}

/** `how` + `answerer` for a gate no longer open. `sessionPresent`: true =
 *  the session was read this cycle and the gate is gone from it; false =
 *  the session is absent from a complete listing; null = unknown. */
export function resolutionOf(f: OpenGateFacts, sessionPresent: boolean | null): { how: GateResolvedHow; answerer: Exclude<GateEventAnswerer, null> } {
  if (f.answered === "ok") return { how: "answered-by-attend", answerer: "attend" };
  if (sessionPresent === false) return { how: "session-gone", answerer: "unknown" };
  // Dispatched with an unverified or errored outcome: attend's own answer
  // may be what cleared it — cannot tell.
  if (f.answered === "unknown" || f.answered === "error") return { how: "unknown", answerer: "unknown" };
  if (sessionPresent === null) return { how: "unknown", answerer: "unknown" };
  // The session is live, attend did not answer, the gate is gone.
  return f.escalated ? { how: "escalated", answerer: "session-surface" } : { how: "session-surface", answerer: "session-surface" };
}

export interface GateEventSink { emit: (ev: GateStreamEvent) => void; flush: () => Promise<void> }

/** Append one line to the gate event file, confined to the state dir
 *  (P-1). Checked on EVERY append, so a swap after start is caught too:
 *  - the file's directory, symlinks resolved, is inside the state dir
 *    (also symlinks resolved);
 *  - the file is opened O_NOFOLLOW (a symlink at the path is refused) and
 *    created 0600 if absent;
 *  - the opened file is a regular file, owned by this process's user, and
 *    not group- or other-writable.
 *  Any failed check throws before a byte is written. */
export async function appendGateEventLine(path: string, stateDir: string, line: string): Promise<void> {
  const realRoot = await realpath(stateDir);
  const realParent = await realpath(dirname(path));
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) throw new Error(`gate event file ${path}: its directory resolves to ${realParent}, outside the state dir ${realRoot} — refusing to append`);
  const fh = await openFile(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0), STATE_FILE_MODE);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`gate event file ${path} is not a regular file — refusing to append`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`gate event file ${path} is owned by uid ${st.uid}, not this user (${process.getuid()}) — refusing to append`);
    if ((st.mode & 0o022) !== 0) throw new Error(`gate event file ${path} is group/other-writable (mode ${(st.mode & 0o777).toString(8)}) — refusing to append`);
    await fh.write(line);
  } finally { await fh.close(); }
}

/** Append-only JSONL sink (0600), confined to the state dir (see
 *  appendGateEventLine). `emit` never throws and never blocks: lines are
 *  queued in order on a promise chain; a failed append calls `onError`
 *  (itself guarded) and the chain continues. */
export function fileGateEventSink(path: string, stateDir: string, onError: (err: Error, ev: GateStreamEvent) => void): GateEventSink {
  let chain: Promise<void> = Promise.resolve();
  return {
    emit: (ev) => {
      let line: string;
      try { line = JSON.stringify(ev) + "\n"; } catch (e) { try { onError(e as Error, ev); } catch { /* isolated */ } return; }
      chain = chain.then(() => appendGateEventLine(path, stateDir, line)).catch((e: unknown) => { try { onError(e as Error, ev); } catch { /* isolated */ } });
    },
    flush: () => chain,
  };
}

// ---- the watch loop --------------------------------------------------------

export interface ObservedGate {
  kind: string; id: string; turnId: string;
  /** Gate-event command_shape (commandShapeOf); absent = null. */
  commandShape?: string | null;
}
export interface ObservedSession { uri: string; gates: ObservedGate[] }
export interface CycleRead {
  sessions: number; waiting: ObservedSession[]; host?: { label: string; source: string };
  /** Session presence this cycle, for gate_resolved attribution only:
   *  `readable` = read OK, `unreadable` = enumerated but the read failed
   *  (its gates are left open, not resolved), `complete` = the host
   *  listing succeeded (so absence means the session is gone). Absent =
   *  presence unknown (a cleared gate resolves with how `unknown`, unless
   *  attend answered it). */
  presence?: { readable: string[]; unreadable: string[]; complete: boolean };
  /** Per readable session: its status and active turn id, for gate_died /
   *  turn_ended only (sessionSettled). A session absent here has no settle
   *  facts this cycle: none of its gates die and none of its turns end. */
  sessionStates?: Record<string, { status: string; activeTurnId: string | null }>;
  /** A targeted read (follow mode): only these sessions were read, so
   *  open gates and tracked turns of every OTHER session are left exactly
   *  as they are this cycle (not resolved, not ended). Absent = a full
   *  read of the target. */
  scope?: string[];
  /** Sessions this read did not get to: it was cancelled at its bound, or
   *  lost its connection. Also in `presence.unreadable`, so their open gates
   *  are left alone; attend reads them next. */
  unread?: string[];
  /** Sessions the host itself says it no longer has. Also in
   *  `presence.unreadable`; never retried, and never a failure of the read. */
  gone?: string[];
  /** A full read whose listing was cut off: there may be sessions it does
   *  not know of. It then carries a `scope`. */
  listingCut?: boolean;
  /** Why sessions could not be read (the first reason seen). */
  error?: string;
}

/** A read of exactly these sessions. As for `read`, the signal aborts at the
 *  read bound: stop, close the connection, return what was read. */
export type ReadSessions = (uris: string[], signal: AbortSignal) => Promise<CycleRead>;

/** Follow-mode inputs (B1b). Absent = poll mode, unchanged. */
export interface AttendFollow {
  /** Fed by the stream follower; the loop pulls from it. */
  inbox: FollowInbox;
  /** A composed read of exactly these sessions (the decision path's
   *  input on a stream wake); the result carries `scope`. */
  readSessions: ReadSessions;
}

export interface AttendDeps {
  policy: AttendPolicy;
  target: string;
  stateDir: string;
  dryRun: boolean;
  /** One composed read of the target (all sessions; the waiting ones returned). */
  read: (signal: AbortSignal) => Promise<CycleRead>;
  /** Poll mode: reads what a full read left unread (follow mode has its
   *  own). Absent = every poll starts over. */
  readSessions?: ReadSessions;
  /** Bound on one cycle's read (full or targeted); READ_TIMEOUT_MS
   *  unless a test injects a smaller bound. */
  readTimeoutMs?: number;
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
  /** Gate-event sink override (tests); default appends to policy.gateEventFile. */
  gateEvents?: GateEventSink;
  /** Follow mode (`--follow`); absent = poll mode. */
  follow?: AttendFollow;
}
export interface AttendSummary { cycles: number; decisions: Record<DecisionName, number>; failedCycles: number; actionLog: string; heartbeat: string; gateEventFile: string }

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
  let failedInARow = 0; let fullFailedInARow = 0; let readAlarmed = false;
  const readFailing = () => failedInARow >= READ_ALARM_STREAK || fullFailedInARow >= READ_ALARM_STREAK;
  const host = { ...d.host };
  // B1b: the input path in force. Without d.follow this stays "poll" and
  // the loop below behaves exactly as before (sleep(cadence) between reads).
  let mode: DriverMode = d.follow ? "connecting" : "poll";
  let alarmRaisedMs: number | null = null;
  const beat = (state: Heartbeat["state"] = "running") => writeHeartbeat(d.policy.heartbeat, {
    kind: "attend", host: host.label, hostSource: host.source, target: d.target, lastBeat: now().toISOString(), cadenceS: d.policy.cadenceS,
    pid: process.pid, startedAt, state, dryRun: d.dryRun, policy: d.policy.path, actionLog, gateEventFile: d.policy.gateEventFile, cycles,
    version: d.version ?? "unknown", alert: shaMismatchStreak >= STALE_REGIME_STREAK ? STALE_TICKET_REGIME : readFailing() ? READ_ALARM : null,
    readAlarm: readFailing() ? READ_ALARM : null, failedInARow,
    driverMode: mode, driverAlarm: mode === "fallback" ? DRIVER_MODE_ALARM : null, lastCycle,
  });
  // Gate events: failure-isolated — an emission error goes to the action
  // log (and the log stream), never up into the loop.
  const onEmitError = (err: Error, ev: GateStreamEvent) => {
    log(`gate-event: ${ev.type} emit failed for session=${ev.gate.sessionUri} gate=${ev.gate.gateId}: ${err.message}`);
    try {
      appendFileSync(actionLog, JSON.stringify({ at: now().toISOString(), target: d.target, gateEventError: { type: ev.type, sessionUri: ev.gate.sessionUri, turnId: ev.gate.turnId, gateId: ev.gate.gateId, file: d.policy.gateEventFile, message: err.message } }) + "\n", { mode: STATE_FILE_MODE });
    } catch { /* the log line above stands */ }
  };
  const sink = d.gateEvents ?? fileGateEventSink(d.policy.gateEventFile, d.stateDir, onEmitError);
  interface OpenGate extends OpenGateFacts { openedMs: number; gate: GateEvent["gate"]; commandShape: string | null; classification: string }
  const open = new Map<string, OpenGate>();
  // W3: events from a dry run carry `dry_run: true` (absent otherwise).
  const dryMark: { dry_run?: true } = d.dryRun ? { dry_run: true } : {};
  const emit = (type: GateEventType, o: OpenGate, extra: Partial<Pick<GateEvent, "answerer" | "wait_ms" | "how" | "observed_via" | "wake_ts">> = {}) => {
    const ev: GateEvent = { v: GATE_EVENT_VERSION, ts: now().toISOString(), type, gate: o.gate, command_shape: o.commandShape, classification: o.classification, answerer: null, wait_ms: null, how: null, ...extra, ...dryMark };
    try { sink.emit(ev); } catch (e) { onEmitError(e as Error, ev); }
    return ev;
  };
  // Turn records for turn_ended: every gate attend opened on a turn, until
  // a read shows the session settled with all of them closed. Dedupe: one
  // turn_ended per turn identity per run.
  interface TurnRec { sessionUri: string; turnId: string; firstOpenedMs: number; gates: Map<string, TurnGateHistory | null>; lastClosedMs: number; activeReads: number; activeTurnIds: string[] }
  const turns = new Map<string, TurnRec>();
  const turnsEnded = new Set<string>();
  const turnKeyOf = (uri: string, turnId: string) => `${d.target}|${uri}|${turnId}`;
  const closeGate = (gid: string, og: OpenGate, ev: GateEvent) => {
    const t = turns.get(turnKeyOf(og.gate.sessionUri, og.gate.turnId));
    if (!t || !t.gates.has(gid)) return;
    t.gates.set(gid, { gateId: og.gate.gateId, kind: og.gate.kind, classification: og.classification, end: ev.type === "gate_died" ? "gate_died" : "gate_resolved", how: ev.how, answerer: ev.answerer, wait_ms: ev.wait_ms ?? 0, closedAt: ev.ts });
    t.lastClosedMs = Date.parse(ev.ts);
    // P-4: only activity after the turn's LAST gate counts.
    t.activeReads = 0; t.activeTurnIds = [];
  };
  // ---- B1b: driver mode transitions and the wait between cycles ----------
  const cadenceMs = d.policy.cadenceS * 1000;
  const emitDriver = (type: DriverModeEventType, driver: DriverModeEvent["driver"], atMs?: number) => {
    const ev: DriverModeEvent = {
      v: GATE_EVENT_VERSION, ts: atMs !== undefined ? new Date(atMs).toISOString() : now().toISOString(), type,
      gate: { target: d.target, sessionUri: null, turnId: null, gateId: null, kind: null },
      command_shape: null, classification: null, answerer: null, wait_ms: null, how: null, driver, ...dryMark,
    };
    try { sink.emit(ev); } catch (e) { onEmitError(e as Error, ev); }
  };
  /** Enter fallback: the stream is down. Raises the alarm (event +
   *  heartbeat) once per outage. */
  const enterFallback = (reason: string) => {
    if (mode === "fallback") return;
    const previous = mode;
    mode = "fallback"; alarmRaisedMs = now().getTime();
    // The alarm event's ts IS the raise instant (one clock sample): the
    // cleared event's alarmRaisedAt names it, and two samples can
    // straddle a millisecond boundary.
    emitDriver("driver_mode_alarm", { mode: "fallback", previous, alarm: DRIVER_MODE_ALARM, reason }, alarmRaisedMs);
    log(`error ${DRIVER_MODE_ALARM}: attend's input stream is down (${reason}) — degraded to polling every ${d.policy.cadenceS}s until it recovers`);
    beat();
  };
  /** Enter follow: the stream is up. Clears the alarm (with its own event)
   *  when coming back from fallback. */
  const enterFollow = () => {
    if (mode === "follow") return;
    const previous = mode;
    mode = "follow";
    if (previous === "fallback") {
      const raised = alarmRaisedMs ?? now().getTime();
      emitDriver("driver_mode_cleared", { mode: "follow", previous, alarm: null, reason: "stream up", alarmRaisedAt: new Date(raised).toISOString(), fallback_ms: Math.max(0, now().getTime() - raised) });
      log(`${DRIVER_MODE_ALARM} cleared: attend's input stream is back — follow mode`);
    } else {
      log(`attend: follow mode — the host stream is the input; polling only if it goes down`);
    }
    alarmRaisedMs = null;
    beat();
  };
  /** What the next cycle reads: everything (`wanted` = the wakes that read
   *  is to cover), or just the sessions in `wanted`. */
  type Plan = { full: boolean; via: ObservedVia; wanted: Wanted };
  const readSessions = d.follow?.readSessions ?? d.readSessions;
  const owed = new OwedReads(cadenceMs);
  /** Polling: the next poll reads everything, so no full read is ever owed. */
  const polling = () => mode === "poll" || mode === "fallback";
  const fullPlan = (via: ObservedVia): Plan => ({ full: true, via, wanted: d.follow?.inbox.coverWakes() ?? new Map() });
  const sessionsPlan = (wanted: Wanted): Plan => ({ full: false, wanted, via: [...wanted.values()].some((w) => w !== null) ? "stream" : polling() ? "poll" : "reconcile" });
  const owedPlan = (): Plan | null => {
    const next = owed.next(!polling());
    return next === null ? null : next === "full" ? fullPlan("reconcile") : sessionsPlan(next.sessions);
  };
  let plan = fullPlan(d.follow ? "reconcile" : "poll");
  let wokenLast = false;
  /** Wait for the next cycle and set `plan`. Poll mode: sleep(cadence), then
   *  a full read, unless the last one left sessions unread: those come first.
   *  Follow mode: wait on the stream — a wake reads the woken sessions at
   *  once, whatever became of the read before it; reads still owed run when
   *  due, between wakes; a quiet cadence only beats the heartbeat (it is not
   *  a poll). Connecting/fallback: poll at cadence, and a transition
   *  (down/up) ends the wait at once. */
  const waitNext = async (): Promise<void> => {
    if (!d.follow) {
      const rest = owedPlan();
      if (rest) { plan = rest; return; }
      await sleep(cadenceMs, signal);
      plan = owedPlan() ?? fullPlan("poll");
      return;
    }
    const inbox = d.follow.inbox;
    for (;;) {
      if (signal.aborted) return;
      const dueIn = owed.dueIn(!polling());
      // After a wake's read, a read that is due goes first: a busy stream must not starve it.
      const sig = dueIn === 0 && wokenLast ? inbox.takeTransition() : await inbox.next(Math.min(cadenceMs, Math.ceil(dueIn)), signal);
      if (signal.aborted) return;
      wokenLast = false;
      if (sig === null) {
        const next = owedPlan();
        if (next) { plan = next; return; }
        if (dueIn < cadenceMs) continue; // woke for a read that is due any moment
        if (mode === "follow") { beat(); continue; } // heartbeat only — follow mode never polls
        plan = fullPlan("poll");
        return;
      }
      if (sig.kind === "down") {
        enterFallback(sig.reason);
        // Poll at once: whatever the dying stream did not deliver is read now.
        plan = fullPlan("poll");
        return;
      }
      if (sig.kind === "up") {
        const starting = mode === "connecting";
        enterFollow();
        // Stream notifications are not replayed: reconcile with a full read —
        // at once after an outage; at the start, once the first one is through.
        if (starting && owed.joinFull()) continue;
        plan = fullPlan("reconcile");
        return;
      }
      let woken = sig.sessions;
      if (woken === "all") {
        if (polling() || !owed.joinFull()) { plan = fullPlan(mode === "follow" ? "reconcile" : "poll"); return; }
        woken = inbox.coverWakes();
        if (!woken.size) continue;
      }
      plan = { full: false, via: "stream", wanted: owed.earliest(woken) };
      wokenLast = true;
      return;
    }
  };
  /** Count a cycle toward the read alarm; say so once when it is raised and once when it clears. */
  const countRead = (failed: boolean, full: boolean, listed: boolean, why: string) => {
    failedInARow = failed ? failedInARow + 1 : 0;
    if (full) fullFailedInARow = listed ? 0 : fullFailedInARow + 1;
    if (readFailing() === readAlarmed) return;
    readAlarmed = !readAlarmed;
    log(readAlarmed
      ? `error ${READ_ALARM}: ${failedInARow >= READ_ALARM_STREAK ? `${failedInARow} failed cycles in a row` : `${fullFailedInARow} full reads in a row never got through the host's session listing (sessions are still read one by one as they change)`} — attend may be missing gates; last error: ${why}`
      : `${READ_ALARM} cleared: attend's reads are getting through again`);
  };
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
      const cyclePlan: Plan = plan;
      const { full, via, wanted } = cyclePlan;
      let read: CycleRead | null = null; let failure: string | null = null;
      try {
        read = await boundedRead((stop) => (full ? d.read(stop) : readSessions!([...wanted.keys()], stop)), d.readTimeoutMs ?? READ_TIMEOUT_MS);
        if (read.host) { host.label = read.host.label; host.source = read.host.source; }
        if (readNothing(read)) failure = read.error ?? "no session could be read";
      } catch (e) {
        // A usage error (e.g. --tunnel given as a name, not the id the answer
        // verb requires) will fail every cycle: stop loudly instead.
        if (e instanceof CliError && e.code === "usage") throw e;
        failure = (e as Error).message;
      }
      if (readSessions) owed.settle({ full, wanted, read, failed: failure !== null, polling: polling() });
      countRead(failure !== null, full, read !== null && !read.listingCut, failure ?? read?.error ?? "the listing was cut off");
      if (read === null || failure !== null) {
        failedCycles++;
        lastCycle = { at: now().toISOString(), ok: false, error: failure ?? "", ...(d.follow ? { via } : {}), ...(owed.unread ? { unread: owed.unread } : {}) };
        log(`cycle ${cycles}: read failed: ${failure}`);
        beat();
        if (signal.aborted || (d.maxCycles !== undefined && cycles >= d.maxCycles)) break;
        await waitNext();
        continue;
      }
      if (read.unread?.length || read.listingCut) log(`cycle ${cycles}: partial read: ${tallyOf(read).read.size} session(s) read, ${read.unread?.length ?? 0} not reached${read.listingCut ? ", and the host's listing was cut off" : ""} — deciding what was read; the rest is read next`);
      // A targeted read covers only its sessions: nothing else resolves or ends this cycle.
      const scope = read.scope ? new Set(read.scope) : null;
      // gate_opened provenance (follow mode only; poll-mode lines unchanged).
      const provenance = (uri: string): Pick<GateEvent, "observed_via" | "wake_ts"> => {
        if (!d.follow) return {};
        const w = full ? undefined : wanted.get(uri);
        if (typeof w === "number") return { observed_via: "stream", wake_ts: new Date(w).toISOString() };
        return { observed_via: via === "stream" ? "reconcile" : via };
      };
      let made = 0;
      // Every gate open on this read (complete before any answer runs, so
      // an aborted cycle cannot mistake an unvisited gate for a cleared one).
      const openNow = new Set(read.waiting.flatMap((s) => s.gates.map((g) => gateIdentity(d.target, s.uri, g.turnId, g.id))));
      for (const s of read.waiting) {
        for (const g of s.gates) {
          if (signal.aborted) break;
          const key = `${s.uri}|${g.turnId}|${g.id}`;
          if (decided.has(key)) continue;
          decided.add(key);
          made++;
          const dec = decideGate(d.policy, s.uri, g.kind);
          const base = { sessionUri: s.uri, gateId: g.id, turnId: g.turnId, kind: g.kind, policyEntry: dec.policyEntry };
          // gate_opened once per G (a deferred gate re-decided on a later
          // cycle is already open), before attend acts on the decision.
          const gid = gateIdentity(d.target, s.uri, g.turnId, g.id);
          let og = open.get(gid);
          if (!og) {
            og = {
              openedMs: now().getTime(), gate: { target: d.target, sessionUri: s.uri, turnId: g.turnId, gateId: g.id, kind: g.kind },
              commandShape: g.commandShape ?? null, classification: classificationOf(dec), answered: null, escalated: !dec.answer,
            };
            open.set(gid, og);
            const tk = turnKeyOf(s.uri, g.turnId);
            if (!turnsEnded.has(tk)) {
              let t = turns.get(tk);
              if (!t) { t = { sessionUri: s.uri, turnId: g.turnId, firstOpenedMs: og.openedMs, gates: new Map(), lastClosedMs: og.openedMs, activeReads: 0, activeTurnIds: [] }; turns.set(tk, t); }
              t.gates.set(gid, null);
              // P-4: a new gate on the turn restarts the after-last-gate count.
              t.activeReads = 0; t.activeTurnIds = [];
            }
            emit("gate_opened", og, { answerer: dec.answer ? "attend" : null, ...provenance(s.uri) });
            if (!dec.answer) emit("gate_escalated", og);
          }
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
          og.answered = outcome.result;
          if (outcome.result !== "ok") {
            og.escalated = true;
            og.classification = classificationOf({ answer: false, basis: "answer-failed" });
            emit("gate_escalated", og);
          }
          beat();
        }
      }
      // gate_resolved (or gate_died) for every open gate this read no longer shows.
      const pres = read.presence;
      const readable = pres ? new Set(pres.readable) : null;
      const unreadable = pres ? new Set(pres.unreadable) : null;
      const states = read.sessionStates ?? {};
      for (const [gid, og] of open) {
        if (openNow.has(gid)) continue;
        const uri = og.gate.sessionUri;
        if (scope && !scope.has(uri)) continue; // not read this cycle (targeted read)
        if (unreadable?.has(uri)) continue; // unread this cycle: still open as far as attend knows
        const present = readable?.has(uri) ? true : pres?.complete ? false : null;
        open.delete(gid);
        const wait_ms = Math.max(0, now().getTime() - og.openedMs);
        if (present === true && turnOver(states[uri], og.gate.turnId) && diesWithTurn(og)) {
          // Escalated, attend saw no answer, and the turn is over (settled,
          // or replaced by another turn within the poll): the gate died with it.
          closeGate(gid, og, emit("gate_died", og, { answerer: null, wait_ms }));
          continue;
        }
        const r = resolutionOf(og, present);
        closeGate(gid, og, emit("gate_resolved", og, { answerer: r.answerer, how: r.how, wait_ms }));
      }
      // turn_ended for every tracked turn whose gates have all closed, once
      // a read shows the turn over — the session settled, or a different
      // turn active (P-3); active reads after the last gate closed are
      // counted (the continuation, visible in the record).
      for (const [tk, t] of turns) {
        if ([...t.gates.values()].some((h) => h === null)) continue;
        const uri = t.sessionUri;
        if (scope && !scope.has(uri)) continue; // not read this cycle (targeted read)
        if (unreadable?.has(uri)) continue;
        if (!readable?.has(uri) && pres?.complete) { turns.delete(tk); continue; } // session gone: its gates said so
        const st = states[uri];
        if (st === undefined) continue; // no settle facts this cycle
        const settled = sessionSettled(st);
        if (!settled) {
          // Active: the same turn continuing, or another turn replacing it.
          t.activeReads++;
          if (st.activeTurnId !== null && !t.activeTurnIds.includes(st.activeTurnId)) t.activeTurnIds.push(st.activeTurnId);
          if (!turnReplaced(st, t.turnId)) continue; // still this turn
        }
        turns.delete(tk);
        turnsEnded.add(tk);
        const ev: TurnEndedEvent = {
          v: GATE_EVENT_VERSION, ts: now().toISOString(), type: "turn_ended",
          gate: { target: d.target, sessionUri: uri, turnId: t.turnId, gateId: null, kind: null },
          command_shape: null, classification: null, answerer: null, wait_ms: null, how: null,
          turn: { status: st.status, firstGateOpenedAt: new Date(t.firstOpenedMs).toISOString(), lastGateClosedAt: new Date(t.lastClosedMs).toISOString(), activeReadsAfterLastGate: t.activeReads, activeTurnIdsAfterLastGate: t.activeTurnIds },
          history: [...t.gates.values()].filter((h): h is TurnGateHistory => h !== null),
          ...dryMark,
        };
        try { sink.emit(ev); } catch (e) { onEmitError(e as Error, ev); }
      }
      lastCycle = { at: now().toISOString(), ok: true, sessions: read.sessions, waiting: read.waiting.length, decisions: made, ...(d.follow ? { via } : {}), ...(owed.unread ? { unread: owed.unread } : {}) };
      beat();
      if (signal.aborted || (d.maxCycles !== undefined && cycles >= d.maxCycles)) break;
      await waitNext();
    }
  } finally {
    try { await sink.flush(); } catch { /* emission is failure-isolated */ }
    try { beat("stopped"); } catch { /* best effort on the way out */ }
  }
  return { cycles, decisions, failedCycles, actionLog, heartbeat: d.policy.heartbeat, gateEventFile: d.policy.gateEventFile };
}
