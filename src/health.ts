/** `health`'s local pieces: the state-directory roll-up and the rig list.
 *
 *  The roll-up is a pure local read. It resolves the state dir without
 *  creating it (resolveStateDir / join — never stateDir()/statePath()), so
 *  `health` on a machine with no state dir creates nothing. It reports:
 *  - the resolved dir and how it was chosen;
 *  - the target policy: none / in force (path + tunnel and url counts —
 *    never the target strings) / malformed;
 *  - the `.read-only` latch;
 *  - the `.disconnected` kill switch and which flag holds it;
 *  - a bounded summary of the action log: the last N distinct attempts,
 *    counted by result and certainty (never host, session, ticket, or
 *    params).
 *
 *  The rig list is resolved before any I/O: under a target policy the rigs
 *  are the policy's url entries (AHP_HEALTH_RIGS may narrow them to a
 *  listed subset; anything else refuses the whole run); with no policy
 *  they are AHP_HEALTH_RIGS. URLs are compared and printed in normalized
 *  form only — a raw entry is never echoed. */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDir, type StateDirSource } from "./state-dir.js";
import { EnvelopeRefusal, latchedDir, loadTargetPolicy, TARGET_POLICY_FILE, type TargetPolicy } from "./envelope.js";
import { disconnectedSource, type DisconnectedSource } from "./connection.js";
import { ACTION_LOG_FILE } from "./action-log.js";
import { parseDirectUrl, type DirectTarget } from "./direct.js";

export const RIGS_ENV = "AHP_HEALTH_RIGS";
/** Action-log tail window: at most this many bytes are read… */
export const LOG_WINDOW_BYTES = 64 * 1024;
/** …and at most this many distinct attempts are counted. */
export const LOG_WINDOW_ATTEMPTS = 20;
/** Printed in place of a rig URL that does not parse (never the raw text). */
export const INVALID_RIG = "<invalid-url>";

export type PolicyState = "none" | "in-force" | "malformed";
export interface PolicyRollup { state: PolicyState; path: string; tunnelCount: number | null; urlCount: number | null }
export type RollupResult = "ok" | "refused" | "error" | "unknown";
export type RollupCertainty = "verified" | "reported" | "UNKNOWN";
export interface ActionLogRollup {
  present: boolean;
  /** Distinct attempts counted (≤ LOG_WINDOW_ATTEMPTS). */
  windowAttempts: number;
  /** Older entries exist that were not counted (byte or attempt bound). */
  truncated: boolean;
  /** Lines in the window that are not valid log entries. */
  parseErrors: number;
  lastTs: string | null;
  byResult: Record<RollupResult, number>;
  byCertainty: Record<RollupCertainty, number>;
  /** Only when the file exists but was not read (symlink, not a regular file, unreadable). */
  error?: string;
}
export interface StateRollup {
  dir: string;
  source: StateDirSource;
  policy: PolicyRollup;
  readOnly: boolean;
  disconnected: { active: boolean; source: DisconnectedSource };
  actionLog: ActionLogRollup;
}

const emptyLog = (present: boolean): ActionLogRollup => ({
  present, windowAttempts: 0, truncated: false, parseErrors: 0, lastTs: null,
  byResult: { ok: 0, refused: 0, error: 0, unknown: 0 },
  byCertainty: { verified: 0, reported: 0, UNKNOWN: 0 },
});

interface LogLine { ts: string; attempt: string; phase: "intent" | "outcome"; result: "ok" | "refused" | "error" | null; certainty: RollupCertainty }
const RESULTS = new Set(["ok", "refused", "error"]);
const CERTAINTIES = new Set(["verified", "reported", "UNKNOWN"]);
function logLine(v: unknown): LogLine | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.ts !== "string" || typeof o.attempt !== "string" || !o.attempt) return null;
  if (typeof o.certainty !== "string" || !CERTAINTIES.has(o.certainty)) return null;
  if (o.phase === "outcome" && typeof o.result === "string" && RESULTS.has(o.result)) return { ts: o.ts, attempt: o.attempt, phase: "outcome", result: o.result as LogLine["result"], certainty: o.certainty as RollupCertainty };
  if (o.phase === "intent" && o.result === null) return { ts: o.ts, attempt: o.attempt, phase: "intent", result: null, certainty: o.certainty as RollupCertainty };
  return null;
}

/** Summarize the tail of an action log. Opens with O_NOFOLLOW (a planted
 *  symlink is reported, not followed) and O_NONBLOCK (a FIFO cannot hang
 *  the read), reads at most `windowBytes` from the end (a line split by the
 *  window edge is discarded), counts unparseable lines instead of failing,
 *  and collapses lines by `attempt`: an outcome line wins over its intent
 *  line; an intent with no outcome counts as result "unknown", certainty
 *  "UNKNOWN". The last `attempts` distinct attempts are counted. */
export function readActionLogWindow(path: string, o: { windowBytes?: number; attempts?: number } = {}): ActionLogRollup {
  const windowBytes = o.windowBytes ?? LOG_WINDOW_BYTES, attempts = o.attempts ?? LOG_WINDOW_ATTEMPTS;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return emptyLog(false);
    return { ...emptyLog(true), error: code === "ELOOP" ? "is a symlink (not followed)" : `unreadable (${typeof code === "string" ? code : "error"})` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ...emptyLog(true), error: "not a regular file" };
    const start = Math.max(0, st.size - windowBytes);
    // One byte before the window shows whether its first line is whole.
    const readFrom = start > 0 ? start - 1 : 0;
    const buf = Buffer.alloc(st.size - readFrom);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, readFrom + got);
      if (n === 0) break;
      got += n;
    }
    let text = buf.subarray(0, got).toString("utf8");
    if (start > 0) { const nl = text.indexOf("\n"); text = nl < 0 ? "" : text.slice(nl + 1); }
    const r = emptyLog(true);
    r.truncated = start > 0;
    const byAttempt = new Map<string, LogLine>(); // insertion order = position of each attempt's latest line
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { r.parseErrors++; continue; }
      const line = logLine(parsed);
      if (!line) { r.parseErrors++; continue; }
      r.lastTs = line.ts;
      const prev = byAttempt.get(line.attempt);
      if (prev?.phase === "outcome" && line.phase === "intent") continue;
      byAttempt.delete(line.attempt);
      byAttempt.set(line.attempt, line);
    }
    const all = [...byAttempt.values()];
    if (all.length > attempts) r.truncated = true;
    const win = all.slice(-attempts);
    r.windowAttempts = win.length;
    for (const a of win) {
      if (a.phase === "intent") { r.byResult.unknown++; r.byCertainty.UNKNOWN++; }
      else { r.byResult[a.result!]++; r.byCertainty[a.certainty]++; }
    }
    return r;
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Assemble the roll-up. Never throws for a bad policy: a policy that
 *  fails to load is `policy.state: "malformed"` here and its refusal is
 *  returned for the caller to raise (after the kill-switch check). */
export function stateRollup(): { rollup: StateRollup; policy: TargetPolicy | null; policyError?: EnvelopeRefusal } {
  const { dir, source } = resolveStateDir();
  const path = join(dir, TARGET_POLICY_FILE);
  let policy: TargetPolicy | null = null; let policyError: EnvelopeRefusal | undefined;
  try { policy = loadTargetPolicy(dir); }
  catch (e) { policyError = e instanceof EnvelopeRefusal ? e : new EnvelopeRefusal("not-allowlisted", `target policy ${path} could not be read — refusing every target until it is fixed`); }
  const ds = disconnectedSource();
  const rollup: StateRollup = {
    dir, source,
    policy: policyError
      ? { state: "malformed", path, tunnelCount: null, urlCount: null }
      : policy ? { state: "in-force", path, tunnelCount: policy.tunnels.size, urlCount: policy.urls.size } : { state: "none", path, tunnelCount: null, urlCount: null },
    readOnly: latchedDir() !== null,
    disconnected: { active: ds !== "none", source: ds },
    actionLog: readActionLogWindow(join(dir, ACTION_LOG_FILE)),
  };
  return { rollup, policy, ...(policyError ? { policyError } : {}) };
}

const SOURCE_TEXT: Record<StateDirSource, string> = { env: "AHP_DEVTUNNEL_HOME", xdg: "XDG_DATA_HOME", platform: "platform default", legacy: "legacy package root" };
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Human lines for the roll-up (printed before any host line). */
export function formatRollup(r: StateRollup): string[] {
  const p = r.policy;
  const policy = p.state === "none" ? "none"
    : p.state === "malformed" ? `MALFORMED ${p.path} — every target is refused until it is fixed`
    : `in force ${p.path} (${plural(p.tunnelCount ?? 0, "tunnel")}, ${plural(p.urlCount ?? 0, "url")})`;
  const l = r.actionLog;
  let log: string;
  if (!l.present) log = "none";
  else if (l.error) log = `${ACTION_LOG_FILE} ${l.error} — not read`;
  else {
    log = `last ${plural(l.windowAttempts, "attempt")}: ok=${l.byResult.ok} refused=${l.byResult.refused} error=${l.byResult.error} unknown=${l.byResult.unknown}; verified=${l.byCertainty.verified} reported=${l.byCertainty.reported} UNKNOWN=${l.byCertainty.UNKNOWN}`;
    if (l.lastTs) log += `; latest ${l.lastTs}`;
    if (l.truncated) log += "; older entries not counted";
    if (l.parseErrors) log += `; ${plural(l.parseErrors, "unparseable line")}`;
  }
  return [
    `state    ${r.dir} (${SOURCE_TEXT[r.source]})`,
    `policy   ${policy}`,
    `latch    read-only ${r.readOnly ? "SET (live mutations refused)" : "clear"}`,
    `switch   ${r.disconnected.active ? `DISCONNECTED (${r.disconnected.source === "both" ? "state-dir and legacy flags" : `${r.disconnected.source} flag`})` : "connected"}`,
    `log      ${log}`,
  ];
}

export type RigEntry = { kind: "rig"; target: DirectTarget } | { kind: "invalid"; reason: string };

/** Why a rig URL failed the direct-URL rules, without any of its text. */
function invalidReason(e: unknown): string {
  const m = e instanceof Error ? e.message : "";
  if (/userinfo/.test(m)) return "userinfo (user:password@) is not allowed";
  if (/query string/.test(m)) return "a query string is not allowed";
  if (/fragment/.test(m)) return "a fragment is not allowed";
  if (/plain ws:\/\//.test(m)) return "plain ws:// is allowed only to loopback, private-range, or 100.64.0.0/10 IP literals — use wss:// for host names";
  if (/scheme must be/.test(m)) return "scheme must be ws:// or wss://";
  if (/port 0/.test(m)) return "port 0 is not a valid port";
  return "not a valid ws:// or wss:// URL";
}

/** The rigs to probe, resolved before any I/O. Under a policy, an
 *  AHP_HEALTH_RIGS entry that does not parse, or whose normalized URL is
 *  not a policy url, refuses the whole run (`not-allowlisted`). */
export function resolveRigs(policy: TargetPolicy | null, envValue: string | undefined): RigEntry[] {
  const entries = (envValue ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const seen = new Set<string>(); const rigs: RigEntry[] = [];
  const add = (t: DirectTarget) => { if (!seen.has(t.url)) { seen.add(t.url); rigs.push({ kind: "rig", target: t }); } };
  if (!policy) {
    for (const raw of entries) {
      try { add(parseDirectUrl(raw)); } catch (e) { rigs.push({ kind: "invalid", reason: invalidReason(e) }); }
    }
    return rigs;
  }
  if (!entries.length) { for (const u of policy.urls) add(parseDirectUrl(u)); return rigs; }
  entries.forEach((raw, i) => {
    let t: DirectTarget;
    try { t = parseDirectUrl(raw); }
    catch (e) { throw new EnvelopeRefusal("not-allowlisted", `health: ${RIGS_ENV} entry ${i + 1} is not a valid rig URL (${invalidReason(e)}) — a target policy is in force (${policy.path}), so every rig must be one of its url targets; refused before any connection`); }
    if (!policy.urls.has(t.url)) throw new EnvelopeRefusal("not-allowlisted", `health: ${RIGS_ENV} entry ${i + 1} (${t.url}) is not in the target policy (${policy.path}) — refused before any connection`);
    add(t);
  });
  return rigs;
}
