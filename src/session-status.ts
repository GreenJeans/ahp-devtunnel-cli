/** Composed session status (READ tier): one answer per session to
 *  "what state, waiting on what, since when", stitched CLI-side from the
 *  host's existing read surface — the session snapshot (status), the
 *  default chat's active turn (open gates, the same parse as `gates`), and
 *  the chat's retained turns (turn timestamps). No host changes.
 *
 *    { status, activeTurnId,
 *      waiting: { kind, gateId, since, turnId, answerer } | null,
 *      statusSince, lastTurnAt }
 *
 *  Where the host surface carries no timestamp, the CLI records the
 *  moment it FIRST SAW a fact (a gate id, a status) in its state dir
 *  (`.session-status.json`, atomic tmp + rename, 0600) and reports that.
 *  First-seen is an upper bound on the real time, not the real time: a
 *  host restart that re-mints gate ids, or a CLI state dir that never
 *  polled the session, resets it. Every derived timestamp carries its
 *  source (`sinceSource`, `statusSinceSource`) so a reader can tell.
 *
 *  Answerer (who clears the gate) is DERIVED — the host carries no answerer
 *  field. The human-ticketed marker is the attend policy file
 *  (src/attend.ts): a session it marks `humanTicketed: true` derives
 *  answerer "human" with `answererBasis: "policy"`; every other session
 *  derives from the gate kind (`answererBasis: "kind"`, ANSWERER_BY_KIND). */
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { existsSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { decodeStatus, type AhpStatus } from "./map-session.js";
import { collectPendingGates, type PendingGate } from "./gates.js";
import { subscribeTracker, type ChannelTracker } from "./tracker.js";
import { STATE_FILE_MODE } from "./state-dir.js";

// ---- answerer derivation -------------------------------------------------

export type Answerer = "attend" | "human" | "coordinator";
/** Derivation table (gate kind → who answers). Kinds are the `gates`
 *  vocabulary. `tool-confirmation` is attend-answered (a supervised answer
 *  agent holding a declared policy) unless the session is human-ticketed —
 *  the marker is the attend policy (deriveAnswerer's `humanTicketed`).
 *  `input` (elicitation: a question for a person) is never attend's. Any
 *  kind the CLI does not recognize goes to the coordinator, who must clear
 *  (or classify) it. */
export const ANSWERER_BY_KIND: Readonly<Record<string, Answerer>> = {
  "tool-confirmation": "attend",
  input: "human",
};
export const ANSWERER_FALLBACK: Answerer = "coordinator";
export type AnswererBasis = "kind" | "policy";
/** Human-ticketed (the policy marker) → human/policy; else by kind. */
export function deriveAnswerer(kind: string, marker: { humanTicketed?: boolean } = {}): { answerer: Answerer; basis: AnswererBasis } {
  if (marker.humanTicketed === true) return { answerer: "human", basis: "policy" };
  return { answerer: Object.hasOwn(ANSWERER_BY_KIND, kind) ? ANSWERER_BY_KIND[kind] : ANSWERER_FALLBACK, basis: "kind" };
}

// ---- composed shape ------------------------------------------------------

export type SinceSource = "host" | "turn" | "first-seen";
export interface Waiting {
  kind: string;
  gateId: string;
  /** ISO-8601. The host's raised-at if it ever provides one (`host`), else
   *  the CLI's first-seen time for this gate id (`first-seen`). */
  since: string;
  sinceSource: SinceSource;
  turnId: string;
  answerer: Answerer;
  answererBasis: AnswererBasis;
  /** Open gates on the active turn; `waiting` describes the longest-open. */
  pendingGates: number;
}
export interface ComposedStatus {
  status: AhpStatus;
  activeTurnId: string | null;
  waiting: Waiting | null;
  statusSince: string;
  statusSinceSource: SinceSource;
  /** Start of the active turn, else end of the last retained turn
   *  (startedAt + duration; startedAt alone without a duration); null
   *  when no turn carries a timestamp. */
  lastTurnAt: string | null;
}

/** What one read of the host surface yields (input to composition). */
export interface Observation {
  status: AhpStatus;
  title: string | null;
  activeTurn: { id: string; startedAt?: string } | null;
  lastTurn: { startedAt?: string; duration?: number } | null;
  /** `toolInput` rides along for attend's gate events (command_shape). */
  gates: (Pick<PendingGate, "kind" | "id" | "turnId"> & { toolInput?: unknown })[];
}

// ---- first-seen tracking state ------------------------------------------

export const STATUS_TRACKING_FILE = ".session-status.json";
/** Tracked entries not observed for this long are dropped on save. */
export const TRACKING_RETENTION_MS = 30 * 24 * 3600 * 1000;

export interface TrackedGate { kind: string; turnId: string; firstSeen: string }
export interface TrackedSession {
  status: AhpStatus;
  /** When the CLI first saw `status` (this run of it). */
  statusFirstSeen: string;
  /** True when `statusFirstSeen` marks an observed change from another
   *  status (so it bounds the transition), false on the first observation. */
  transitioned: boolean;
  gates: Record<string, TrackedGate>;
  lastSeen: string;
}
export interface TrackingState { version: 1; sessions: Record<string, TrackedSession> }

/** Tracking key: the daemon (resolved tunnel id or normalized URL) and the
 *  session URI — the same session on two hosts is two facts. */
export const trackingKey = (hostKey: string, sessionUri: string): string => `${hostKey}|${sessionUri}`;

const emptyTracking = (): TrackingState => ({ version: 1, sessions: {} });

/** Load the tracking state; absent or unreadable = empty (first-seen
 *  restarts from now — the documented limit, never an error). */
export function loadTracking(stateDirPath: string): TrackingState {
  try {
    const raw = JSON.parse(readFileSync(join(stateDirPath, STATUS_TRACKING_FILE), "utf8")) as Partial<TrackingState>;
    if (raw && raw.version === 1 && raw.sessions && typeof raw.sessions === "object") return { version: 1, sessions: raw.sessions };
  } catch { /* absent / torn: start empty */ }
  return emptyTracking();
}

/** Save the entries this run observed: re-read the file, overlay the
 *  updated keys (another CLI run may have saved other sessions meanwhile),
 *  drop entries unseen for TRACKING_RETENTION_MS, write tmp + rename. */
export function saveTracking(stateDirPath: string, updates: Record<string, TrackedSession>, now: Date = new Date()): string {
  const p = join(stateDirPath, STATUS_TRACKING_FILE);
  const merged = loadTracking(stateDirPath);
  Object.assign(merged.sessions, updates);
  const cutoff = now.getTime() - TRACKING_RETENTION_MS;
  for (const [k, v] of Object.entries(merged.sessions)) if (!(Date.parse(v.lastSeen) >= cutoff)) delete merged.sessions[k];
  const tmp = `${p}.tmp-${process.pid}`;
  const fresh = !existsSync(p);
  writeFileSync(tmp, JSON.stringify(merged, null, 1) + "\n", { mode: STATE_FILE_MODE });
  renameSync(tmp, p);
  if (fresh) { try { chmodSync(p, STATE_FILE_MODE); } catch { /* best effort */ } }
  return p;
}

// ---- composition (pure) --------------------------------------------------

const ms = (iso: string | undefined): number | undefined => {
  if (iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
};

/** End of the last retained turn, or the active turn's start. */
export function lastTurnAtOf(obs: Pick<Observation, "activeTurn" | "lastTurn">): string | null {
  const active = ms(obs.activeTurn?.startedAt);
  if (active !== undefined) return new Date(active).toISOString();
  const start = ms(obs.lastTurn?.startedAt);
  if (start === undefined) return null;
  const d = obs.lastTurn?.duration;
  return new Date(start + (typeof d === "number" && d >= 0 ? d : 0)).toISOString();
}

/** The turn-history value for "when did this status begin", where the
 *  turns can say: in_progress → the active turn's start; a settled status
 *  with no active turn → the last turn's end. A status held while a turn is
 *  still active (a parked gate) has no turn-history answer. */
function turnDerivedStatusSince(obs: Observation): string | undefined {
  if (obs.status === "in_progress") {
    const start = ms(obs.activeTurn?.startedAt);
    return start === undefined ? undefined : new Date(start).toISOString();
  }
  if (obs.activeTurn) return undefined;
  return lastTurnAtOf(obs) ?? undefined;
}

/** Compose one session's status from an observation and the prior tracked
 *  entry. Returns the composed status and the entry to persist. `marker`
 *  carries the attend policy's human-ticketed fact for this session. */
export function composeStatus(obs: Observation, prev: TrackedSession | undefined, now: Date = new Date(), marker: { humanTicketed?: boolean } = {}): { composed: ComposedStatus; next: TrackedSession } {
  const nowIso = now.toISOString();
  // Status first-seen: carried while the status holds; reset on a change.
  const sameStatus = prev !== undefined && prev.status === obs.status;
  const statusFirstSeen = sameStatus ? prev.statusFirstSeen : nowIso;
  const transitioned = sameStatus ? prev.transitioned : prev !== undefined;
  // Gate first-seen: carried per gate id while the gate stays open on the
  // same turn with the same kind; gates no longer open are dropped.
  const gates: Record<string, TrackedGate> = {};
  for (const g of obs.gates) {
    const old = prev?.gates[g.id];
    gates[g.id] = old && old.kind === g.kind && old.turnId === g.turnId ? old : { kind: g.kind, turnId: g.turnId, firstSeen: nowIso };
  }
  let waiting: Waiting | null = null;
  if (obs.gates.length) {
    // Longest-open first; stream order breaks ties.
    const oldest = obs.gates.reduce((a, b) => (Date.parse(gates[b.id].firstSeen) < Date.parse(gates[a.id].firstSeen) ? b : a));
    const { answerer, basis } = deriveAnswerer(oldest.kind, marker);
    waiting = { kind: oldest.kind, gateId: oldest.id, since: gates[oldest.id].firstSeen, sinceSource: "first-seen", turnId: oldest.turnId, answerer, answererBasis: basis, pendingGates: obs.gates.length };
  }
  // statusSince: the turn-history value when the turns can answer, unless
  // the CLI watched the status change after it (then the observed
  // first-seen bounds the transition better); else first-seen.
  const turnSince = turnDerivedStatusSince(obs);
  let statusSince: string; let statusSinceSource: SinceSource;
  if (turnSince !== undefined && !(transitioned && Date.parse(turnSince) < Date.parse(statusFirstSeen))) { statusSince = turnSince; statusSinceSource = "turn"; }
  else { statusSince = statusFirstSeen; statusSinceSource = "first-seen"; }
  return {
    composed: { status: obs.status, activeTurnId: obs.activeTurn?.id ?? null, waiting, statusSince, statusSinceSource, lastTurnAt: lastTurnAtOf(obs) },
    next: { status: obs.status, statusFirstSeen, transitioned, gates, lastSeen: nowIso },
  };
}

/** Whole seconds a timestamp has been standing, as a short human dwell. */
export function formatDwell(sinceIso: string, now: Date = new Date()): string {
  const s = Math.max(0, Math.floor((now.getTime() - Date.parse(sinceIso)) / 1000));
  if (!Number.isFinite(s)) return "?";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}

// ---- host read -----------------------------------------------------------

/** Read one session's observation from the host (READ tier: subscribe to
 *  the session and its default chat, read the snapshots, unsubscribe).
 *  Throws when the host returns no session snapshot. */
export async function observeSession(client: AhpClient, sessionUri: string): Promise<Observation> {
  const sessionTracker = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new Error(`no session snapshot for ${sessionUri}`);
  let chatTracker: ChannelTracker<ChatState> | null = null;
  try {
    const s = sessionTracker.state;
    const status = decodeStatus(s.status as unknown as number).ahpStatus;
    const chatUri = s.defaultChat ?? s.chats?.[0]?.resource ?? null;
    let activeTurn: Observation["activeTurn"] = null; let lastTurn: Observation["lastTurn"] = null; let gates: PendingGate[] = [];
    if (chatUri) {
      chatTracker = await subscribeTracker<ChatState>(client, chatUri, (st, a) => chatReducer(st, a as never));
      if (chatTracker) {
        const c = chatTracker.state;
        const at = c.activeTurn as { id?: unknown; startedAt?: unknown } | undefined;
        if (at && typeof at.id === "string") activeTurn = { id: at.id, ...(typeof at.startedAt === "string" ? { startedAt: at.startedAt } : {}) };
        const last = (c.turns ?? []).at(-1) as { startedAt?: unknown; duration?: unknown } | undefined;
        if (last) lastTurn = { ...(typeof last.startedAt === "string" ? { startedAt: last.startedAt } : {}), ...(typeof last.duration === "number" ? { duration: last.duration } : {}) };
        gates = collectPendingGates(c);
      }
    }
    return { status, title: s.title ?? null, activeTurn, lastTurn, gates };
  } finally {
    await chatTracker?.close().catch(() => {});
    await sessionTracker.close().catch(() => {});
  }
}

// ---- enumeration ---------------------------------------------------------

export type EnumerationMode = "listed+ledger" | "ledger-only";
export interface EnumeratedSession {
  uri: string;
  title: string | null;
  sources: ("listed" | "ledger")[];
  /** The spawn-ledger facts when this CLI spawned the session (build is
   *  `null` for an unregistered ad-hoc spawn — a positive fact); null when
   *  the session is not in this CLI's ledger. */
  ledger: { build: { name: string; record: string } | null; spawnedAt: string; command: string } | null;
  isArchived: boolean;
}

/** Merge the host listing (null = the host could not list) with this
 *  target's ledger entries, de-duplicated by session URI, listing order
 *  first, then ledger-only sessions in spawn order. */
export function mergeEnumeration(
  listed: { uri: string; title: string | null; isArchived: boolean }[] | null,
  ledger: { sessionUri: string; build: { name: string; record: string } | null; spawnedAt: string; command: string }[],
): { mode: EnumerationMode; sessions: EnumeratedSession[] } {
  const byUri = new Map<string, EnumeratedSession>();
  for (const l of listed ?? []) {
    if (byUri.has(l.uri)) continue;
    byUri.set(l.uri, { uri: l.uri, title: l.title, sources: ["listed"], ledger: null, isArchived: l.isArchived });
  }
  for (const e of ledger) {
    const facts = { build: e.build ?? null, spawnedAt: e.spawnedAt, command: e.command };
    const row = byUri.get(e.sessionUri);
    if (row) {
      if (!row.sources.includes("ledger")) row.sources.push("ledger");
      row.ledger = facts; // the latest line for a URI wins
    } else byUri.set(e.sessionUri, { uri: e.sessionUri, title: null, sources: ["ledger"], ledger: facts, isArchived: false });
  }
  return { mode: listed === null ? "ledger-only" : "listed+ledger", sessions: [...byUri.values()] };
}

/** Run fn over items with at most `limit` in flight, results in order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
