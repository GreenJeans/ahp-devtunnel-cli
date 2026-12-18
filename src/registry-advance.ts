/** Reference consumer of the session event stream: advances build-registry
 *  entries from host events (`registry-advance`).
 *
 *  An entry is matched by the session URI it carries (`ahpd_session`) — the
 *  stream's `session` field. The session's own events are the signal; no
 *  run log is read, so a direct-mode spawn (which never produces one) is
 *  advanced exactly like any other.
 *
 *  What it writes, atomically (tmp + rename, every other field untouched):
 *
 *    motion: { source, live_state, last_event_kind, last_event_at,
 *              last_event_via, turns_in_flight, waiting,
 *              terminal, terminal_kind?, outcome?, updated_at }
 *    last_progress_at, last_signal ("event:<kind>")      — on every event
 *    state, finished_at, closed_by                        — on a terminal event
 *
 *  live_state: running (a turn in flight) · waiting (host input pending,
 *  any chat) · idle (no turn, no input) · terminal.
 *
 *  Terminal events (the entry's completion signal):
 *    - `turn-completed` with terminal=true (no turn left in flight anywhere
 *      in the session) → state `done`; outcome `error` or `cancelled` →
 *      `failed`
 *    - `archived` / `closed` → `done` (`failed` if the last turn errored)
 *  A terminal event moves `state` off `running` and stamps `finished_at`
 *  with the event's own timestamp; `closed_by: "event-stream"` marks that
 *  this consumer made the call. It does NOT claim the landing exists — it
 *  states the session ended; verifying the landing artifact is a separate
 *  check.
 *
 *  Reopening: a `turn-started` on an entry THIS consumer closed (the
 *  session was prompted again) returns it to `running`, clears
 *  `finished_at`, and notes `reopened_at`. An entry closed by anyone else
 *  (a watcher, a human) is never reopened by an event.
 *
 *  Startup / reconnect reconcile: sessions that were already finished
 *  before the stream began produce no events, so the consumer also reads
 *  the host's state (`state-read`) for every entry still `running` and
 *  applies the same terminal rule to what the host says (archived/closed,
 *  or idle with a settled turn and nothing waiting). An entry whose session
 *  has had no turn yet is left alone. Events seen for a session before its
 *  entry exists (the spawn writes the record just after creating the
 *  session) are remembered and applied when the entry appears. */
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StreamLine } from "./session-events.js";
import type { StateRow } from "./state-read.js";

export type LiveState = "running" | "waiting" | "idle" | "terminal";
export interface Motion {
  source: "ahp-event-stream";
  live_state: LiveState;
  last_event_kind: string;
  last_event_at: string;
  last_event_via: string;
  turns_in_flight: number;
  waiting: number;
  terminal: boolean;
  terminal_kind?: string;
  /** When the terminal event happened (the event's own ts). */
  terminal_at?: string;
  outcome?: string;
  updated_at: string;
}

/** Per-session motion memory (what the stream has proven so far). */
export interface SessionMemory { turns: number; waiting: number; lastOutcome?: string; terminal?: { kind: string; at: string; outcome?: string }; lastKind: string; lastAt: string; via: string }

type Rec = Record<string, unknown>;
const RECORD_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;

/** Registry entries by session URI (a session may back more than one entry). */
export function indexRegistry(dir: string): Map<string, { path: string; record: Rec }[]> {
  const idx = new Map<string, { path: string; record: Rec }[]>();
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return idx; }
  for (const n of names) {
    if (!RECORD_FILE.test(n)) continue;
    const path = join(dir, n);
    let record: Rec;
    try { record = JSON.parse(readFileSync(path, "utf8")) as Rec; } catch { continue; }
    const s = record.ahpd_session;
    if (typeof s !== "string" || !s) continue;
    const list = idx.get(s) ?? []; list.push({ path, record }); idx.set(s, list);
  }
  return idx;
}

function writeRecord(path: string, record: Rec): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record, null, 1) + "\n");
  renameSync(tmp, path);
}

const isoLocal = (iso: string): string => {
  // Registry timestamps are local ISO with offset; convert the event's UTC instant.
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const off = -d.getTimezoneOffset(); const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(off / 60)}:${pad(off % 60)}`;
};

/** Pure: fold one stream line into the session's memory. Returns the new
 *  memory, or null when the line says nothing about session state. */
export function foldEvent(prev: SessionMemory | undefined, ev: StreamLine): SessionMemory | null {
  // title-changed is not motion: it must not read as progress on an entry.
  if (!ev.session || ev.kind === "heartbeat" || ev.kind === "gap" || ev.kind === "stream-up" || ev.kind === "stream-down" || ev.kind === "title-changed") return null;
  const m: SessionMemory = { turns: prev?.turns ?? 0, waiting: prev?.waiting ?? 0, ...(prev?.lastOutcome ? { lastOutcome: prev.lastOutcome } : {}), ...(prev?.terminal ? { terminal: prev.terminal } : {}), lastKind: ev.kind, lastAt: ev.ts, via: String(ev.via ?? "") };
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);
  switch (ev.kind) {
    case "snapshot": m.turns = num(ev.turnsInFlight) ?? m.turns; m.waiting = Array.isArray(ev.inputNeeded) ? ev.inputNeeded.length : m.waiting; break;
    case "created": break;
    case "turn-started": m.turns = num(ev.turnsInFlight) ?? Math.max(1, m.turns); delete m.terminal; break;
    case "turn-completed": {
      m.turns = num(ev.turnsInFlight) ?? Math.max(0, m.turns - 1);
      if (typeof ev.outcome === "string" && ev.defaultChat !== false) m.lastOutcome = ev.outcome;
      if (ev.terminal === true) m.terminal = { kind: "turn-completed", at: ev.ts, ...(typeof ev.outcome === "string" ? { outcome: ev.outcome } : {}) };
      break;
    }
    case "input-needed": case "input-cleared": m.waiting = num(ev.waiting) ?? m.waiting; break;
    case "archived": m.terminal = { kind: "archived", at: ev.ts, ...(m.lastOutcome ? { outcome: m.lastOutcome } : {}) }; break;
    case "closed": m.terminal = { kind: "closed", at: ev.ts, ...(m.lastOutcome ? { outcome: m.lastOutcome } : {}) }; break;
    case "unarchived": delete m.terminal; break;
    case "error": m.lastOutcome = "error"; break;
    default: break; // unknown future kinds: refreshes last-event only
  }
  return m;
}

const liveStateOf = (m: SessionMemory): LiveState => (m.terminal && m.turns === 0 ? "terminal" : m.waiting > 0 ? "waiting" : m.turns > 0 ? "running" : "idle");

export interface AdvanceResult { name: string; path: string; changed: boolean; closed: boolean; reopened: boolean; state: unknown; liveState: LiveState }

/** Pure-ish: apply the memory to one record (mutates `record`). */
export function applyToRecord(record: Rec, m: SessionMemory, nowIso: string, landing?: Landing): { closed: boolean; reopened: boolean } {
  const live = liveStateOf(m);
  const motion: Motion = {
    source: "ahp-event-stream", live_state: live, last_event_kind: m.lastKind, last_event_at: m.lastAt, last_event_via: m.via,
    turns_in_flight: m.turns, waiting: m.waiting, terminal: live === "terminal",
    ...(m.terminal ? { terminal_kind: m.terminal.kind, terminal_at: m.terminal.at } : {}),
    ...(m.terminal?.outcome ?? m.lastOutcome ? { outcome: m.terminal?.outcome ?? m.lastOutcome } : {}),
    updated_at: nowIso,
  };
  record.motion = motion;
  record.last_progress_at = isoLocal(m.lastAt);
  record.last_signal = `event:${m.lastKind}`;
  let closed = false, reopened = false;
  if (live === "terminal") {
    if (record.state === "running") {
      const bad = m.terminal?.outcome === "error" || m.terminal?.outcome === "cancelled" || (m.terminal?.kind !== "turn-completed" && m.lastOutcome === "error");
      // With landing checks on: a terminal session closes `done` only if its
      // landing is there; without it the row leaves `running` as `failed`
      // (landing_state absent) and the harvester raises the exception.
      const unlanded = landing !== undefined && landing.type === "file" && !landing.present;
      record.state = bad || unlanded ? "failed" : "done";
      record.finished_at = isoLocal(m.terminal!.at);
      record.closed_by = "event-stream";
      // The landing closes its own row: a row that goes `done` with its landing
      // present is a landing-harvest close whichever consumer path got there
      // first (terminal event, reconcile, or the harvest pass). Without this the
      // terminal event beats the 2s harvest pass and relabels the clear
      // `event-stream`, hiding it from the landing audit (D-0294).
      if (landing?.present && record.state === "done") {
        record.closed_by = "landing-harvest";
        if (landing.evidence.mtime) record.finished_at = isoLocal(landing.evidence.mtime);
      }
      if (landing) applyLanding(record, landing, nowIso);
      closed = true;
    } else if (landing) applyLanding(record, landing, nowIso);
  } else if (m.turns > 0 && record.closed_by === "event-stream" && record.state !== "running") {
    record.state = "running"; record.finished_at = null; record.reopened_at = isoLocal(m.lastAt); delete record.closed_by;
    reopened = true;
  }
  return { closed, reopened };
}

// ---- landing harvest -------------------------------------------------------

/** What the dispatch row declares as its landing, and what is there now. */
export interface Landing {
  /** `file` is the only type checked; anything else is reported unverifiable, never guessed. */
  type: string;
  path: string | null;
  present: boolean;
  evidence: { path: string | null; exists: boolean; size: number | null; mtime: string | null; newerThanStart: boolean | null; note?: string };
}

/** Declared landing: `record.landing {type, path}` when the row carries one,
 *  else the row's `artifact` path (a file). A landing counts only if it is
 *  non-empty and not older than the row's start (a stale file from an earlier
 *  run is not this build's landing). */
export function readLanding(record: Rec): Landing {
  const decl = record.landing && typeof record.landing === "object" ? (record.landing as Rec) : null;
  const type = decl && typeof decl.type === "string" ? decl.type : "file";
  const path = decl && typeof decl.path === "string" ? decl.path : typeof record.artifact === "string" ? record.artifact : null;
  if (type !== "file" || !path) return { type, path, present: false, evidence: { path, exists: false, size: null, mtime: null, newerThanStart: null, note: type !== "file" ? `landing type "${type}" is not verified by this consumer` : "no landing path declared" } };
  try {
    const st = statSync(path);
    const startMs = typeof record.started_at === "string" ? Date.parse(record.started_at) : NaN;
    const newer = Number.isFinite(startMs) ? st.mtimeMs >= startMs - 1000 : null;
    return { type, path, present: st.isFile() && st.size > 0 && newer !== false, evidence: { path, exists: true, size: st.size, mtime: new Date(st.mtimeMs).toISOString(), newerThanStart: newer } };
  } catch { return { type, path, present: false, evidence: { path, exists: false, size: null, mtime: null, newerThanStart: null } }; }
}

function applyLanding(record: Rec, l: Landing, nowIso: string): void {
  const prev = record.landing_state;
  const next = l.type !== "file" || !l.path ? "unverifiable" : l.present ? "present" : "absent";
  record.landing_state = next;
  record.landing_evidence = { ...l.evidence, read_at: nowIso };
  if (next === "present" && prev !== "present") record.landing_seen_at = nowIso;
}

export interface LandingException {
  ts: string;
  kind: "terminal-without-landing" | "landing-without-close" | "landing-appeared-late";
  session: string;
  dispatch_row: string;
  expected_landing: { type: string; path: string | null };
  terminal_event_ts: string | null;
  evidence: Landing["evidence"];
  detail: string;
}

export class RegistryAdvancer {
  private memory = new Map<string, SessionMemory>();
  private idx = new Map<string, { path: string; record: Rec }[]>();
  private scannedAt = 0;
  constructor(private dir: string, private opts: { now?: () => number; rescanMs?: number; log?: (s: string) => void; /** Check landings, close rows on them, raise exceptions. */ harvest?: { graceMs: number; exceptionsFile: string; onException?: (e: LandingException) => void } } = {}) {}
  private now() { return (this.opts.now ?? Date.now)(); }

  private rescan(force = false): void {
    if (!force && this.now() - this.scannedAt < (this.opts.rescanMs ?? 1000)) return;
    this.idx = indexRegistry(this.dir); this.scannedAt = this.now();
  }

  private write(session: string, m: SessionMemory): AdvanceResult[] {
    const out: AdvanceResult[] = [];
    for (const e of this.idx.get(session) ?? []) {
      // Re-read: the record may have been advanced by another writer since the index.
      let record: Rec;
      try { record = JSON.parse(readFileSync(e.path, "utf8")) as Rec; } catch { continue; }
      if (record.ahpd_session !== session) continue;
      const before = JSON.stringify(record);
      const wasRunning = record.state === "running";
      const landing = this.opts.harvest ? readLanding(record) : undefined;
      const { closed, reopened } = applyToRecord(record, m, new Date(this.now()).toISOString(), landing);
      // The row closed on a terminal state we were not here to see, and its
      // landing had already been sitting there past the grace: the landing
      // closed nothing for that long. Same exception as the harvest pass.
      if (closed && wasRunning && landing?.present && landing.evidence.mtime && this.opts.harvest && this.now() - Date.parse(landing.evidence.mtime) >= this.opts.harvest.graceMs) {
        this.raise(record, "landing-without-close", landing, `landing present since ${landing.evidence.mtime} while the row was still running (session terminal ${m.terminal?.kind} at ${m.terminal?.at}); closed now`);
      }
      // `updated_at` always moves; skip the write only when nothing but it would change.
      const strip = (r: Rec) => { const c = JSON.parse(JSON.stringify(r)) as Rec; if (c.motion) delete (c.motion as Rec).updated_at; return JSON.stringify(c); };
      const changed = strip(JSON.parse(before) as Rec) !== strip(record);
      if (changed) { writeRecord(e.path, record); e.record = record; this.opts.log?.(`registry-advance: ${String(record.name)} ${closed ? `→ ${String(record.state)} (terminal ${m.terminal?.kind})` : reopened ? "→ running (reopened)" : `motion ${liveStateOf(m)} (${m.lastKind})`}`); }
      out.push({ name: String(record.name), path: e.path, changed, closed, reopened, state: record.state, liveState: liveStateOf(m) });
    }
    return out;
  }

  private raise(record: Rec, kind: LandingException["kind"], landing: Landing, detail: string): LandingException | null {
    const h = this.opts.harvest; if (!h) return null;
    const raised = Array.isArray(record.landing_exceptions) ? (record.landing_exceptions as string[]) : [];
    if (raised.includes(kind)) return null;
    record.landing_exceptions = [...raised, kind];
    const motion = record.motion as Motion | undefined;
    const ex: LandingException = {
      ts: new Date(this.now()).toISOString(), kind, session: String(record.ahpd_session), dispatch_row: String(record.name),
      expected_landing: { type: landing.type, path: landing.path }, terminal_event_ts: motion?.terminal_at ?? null, evidence: landing.evidence, detail,
    };
    appendFileSync(h.exceptionsFile, JSON.stringify(ex) + "\n", { mode: 0o600 });
    h.onException?.(ex);
    this.opts.log?.(`registry-advance: EXCEPTION ${kind} ${ex.dispatch_row} (${ex.session})`);
    return ex;
  }

  /** Landing pass (call every few seconds). For every row with a session:
   *  - landing present, row still open (`running`): close it `done` (the
   *    landing closes its own row). If the landing is older than the grace
   *    the row sat open unharvested: raise `landing-without-close`.
   *  - session terminal (consumer-closed, landing absent) and the grace has
   *    passed since the terminal event: raise `terminal-without-landing`.
   *  - a landing that appears after a `terminal-without-landing` failure
   *    upgrades the row to `done` and records `landing-appeared-late`. */
  harvest(): LandingException[] {
    const h = this.opts.harvest; if (!h) return [];
    this.rescan(true);
    const out: LandingException[] = [];
    const nowMs = this.now(); const nowIso = new Date(nowMs).toISOString();
    for (const [session, list] of this.idx) for (const e of list) {
      let record: Rec;
      try { record = JSON.parse(readFileSync(e.path, "utf8")) as Rec; } catch { continue; }
      if (record.ahpd_session !== session) continue;
      const landing = readLanding(record);
      if (landing.type !== "file" || !landing.path) continue;
      const motion = record.motion as Motion | undefined;
      let dirty = false;
      if (landing.present && record.state === "running") {
        const mt = landing.evidence.mtime ? Date.parse(landing.evidence.mtime) : nowMs;
        record.state = "done"; record.finished_at = isoLocal(landing.evidence.mtime ?? nowIso); record.closed_by = "landing-harvest";
        applyLanding(record, landing, nowIso); dirty = true;
        if (nowMs - mt >= h.graceMs) { const x = this.raise(record, "landing-without-close", landing, `landing present since ${landing.evidence.mtime} (${Math.round((nowMs - mt) / 1000)}s ago) while the row was still ${"running"}; harvested now`); if (x) out.push(x); }
        this.opts.log?.(`registry-advance: ${String(record.name)} → done (landing appeared)`);
      } else if (record.state === "failed" && record.closed_by === "event-stream" && record.landing_state === "absent") {
        if (landing.present) {
          record.state = "done"; record.closed_by = "landing-harvest"; applyLanding(record, landing, nowIso); dirty = true;
          const x = this.raise(record, "landing-appeared-late", landing, "landing appeared after terminal-without-landing was raised/pending; row upgraded to done"); if (x) out.push(x);
        } else if (motion?.terminal_at && nowMs - Date.parse(motion.terminal_at) >= h.graceMs) {
          const x = this.raise(record, "terminal-without-landing", landing, `session ended (${motion.terminal_kind}, outcome ${motion.outcome ?? "unknown"}) at ${motion.terminal_at}; no landing at ${landing.path} after ${Math.round((nowMs - Date.parse(motion.terminal_at)) / 1000)}s`);
          if (x) { out.push(x); dirty = true; }
        }
      }
      if (dirty) { writeRecord(e.path, record); e.record = record; }
    }
    return out;
  }

  /** Feed one stream line. Returns the entries it touched. */
  onEvent(ev: StreamLine): AdvanceResult[] {
    const m = ev.session ? foldEvent(this.memory.get(ev.session), ev) : null;
    if (!m || !ev.session) return [];
    this.memory.set(ev.session, m);
    this.rescan(!this.idx.has(ev.session)); // an unknown session may have just been registered
    return this.write(ev.session, m);
  }

  /** Apply remembered motion to entries that appeared after their events. */
  sweepLateEntries(): AdvanceResult[] {
    this.rescan(true);
    const out: AdvanceResult[] = [];
    for (const [session, m] of this.memory) {
      for (const e of this.idx.get(session) ?? []) if (!e.record.motion || (e.record.motion as Motion).last_event_at !== m.lastAt) out.push(...this.write(session, m));
    }
    return out;
  }

  /** Reconcile still-running entries against host state rows (startup /
   *  reconnect): finished-before-we-looked sessions get the same terminal
   *  rule. `rows` come from state-read; nothing else is consulted. */
  reconcile(rows: StateRow[], nowIso: string = new Date(this.now()).toISOString()): AdvanceResult[] {
    this.rescan(true);
    const by = new Map(rows.map((r) => [r.session, r]));
    const out: AdvanceResult[] = [];
    for (const [session, list] of this.idx) {
      if (!list.some((e) => e.record.state === "running")) continue;
      const row = by.get(session);
      if (!row) continue;
      if (row.readError) continue; // no (complete) host truth this pass: leave it alone
      const at = row.lastEvent.at ?? nowIso;
      const m: SessionMemory = { turns: row.turnsInFlight.length, waiting: row.waiting.count, lastKind: row.lastEvent.kind, lastAt: at, via: "reconcile" };
      if (row.lastTurnOutcome) m.lastOutcome = row.lastTurnOutcome;
      if (row.terminal.archived || row.terminal.closed) m.terminal = { kind: row.terminal.closed ? "closed" : "archived", at, ...(m.lastOutcome ? { outcome: m.lastOutcome } : {}) };
      else if (!row.turnInFlight && row.waiting.count === 0 && row.lastEvent.kind === "turn-completed") m.terminal = { kind: "turn-completed", at, ...(m.lastOutcome ? { outcome: m.lastOutcome } : {}) };
      this.memory.set(session, { ...(this.memory.get(session) ?? m), ...m });
      out.push(...this.write(session, this.memory.get(session) as SessionMemory));
    }
    return out;
  }
}

export const registryDirExists = (dir: string): boolean => existsSync(dir);
