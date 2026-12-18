/** Session event surface: host-sourced session facts, the event
 *  mapping (facts → events), and the stream runner behind `events`.
 *
 *  Every fact here comes from the host's own state — the root session
 *  catalog (`listSessions` + root `sessionAdded` / `sessionSummaryChanged` /
 *  `sessionRemoved` notifications), each session channel's snapshot
 *  (`status`, `inputNeeded`, chat catalog) and each chat's `activeTurn` /
 *  retained turns. It reads no registry, board, ledger or run-log file.
 *
 *  Event lines: `{ts, session, kind, ...}`. `ts` is when THIS process
 *  learned of the change (the notification arrived, or the sweep ran) —
 *  the host's own event frames carry no wall-clock, so it is an upper
 *  bound on the real time by the push latency (sub-second when `via` is
 *  `push`, up to one sweep interval when `via` is `sweep`). `hostTs` is
 *  set when the host does supply a time (a turn's `startedAt`).
 *
 *  Kinds: created · turn-started · turn-completed · input-needed ·
 *  input-cleared · title-changed · archived · unarchived · closed · error
 *  — plus `snapshot` (state at stream start, for a session already in
 *  motion) and the stream-control lines (`session: null`): `stream-up`,
 *  `gap`, `heartbeat`. */
import type { SessionState, SessionSummary } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { decodeStatus, type AhpStatus } from "./map-session.js";
import { openSessionChats, type ChatFacts } from "./session-chats.js";

// ---- facts ---------------------------------------------------------------

export interface InputFact {
  /** The host's own `inputNeeded` entry id (opaque, stable until cleared). */
  id: string;
  /** The chat the request lives in — where the answer is dispatched. */
  chat: string;
  /** `chatInput` | `toolConfirmation` | `toolClientExecution` | `toolAuthentication`. */
  inputKind: string;
  turnId: string | null;
  /** The gate id `answer --gate` takes (request id / tool call id), when known. */
  gateId: string | null;
  /** False for client-execution entries: work delegated to a client, not a prompt. */
  blocking: boolean;
}
export interface ActiveTurnFact { chat: string; turnId: string; startedAt: string | null; isDefaultChat: boolean; chatOrigin: string | null }
export interface LastTurnFact { chat: string; id: string; state: string | null; startedAt: string | null; duration: number | null }

export interface SessionFacts {
  uri: string;
  title: string | null;
  archived: boolean;
  activity: AhpStatus;
  /** Host `modifiedAt` of the summary this was read against, when known. */
  modifiedAt: string | null;
  activeTurns: ActiveTurnFact[];
  /** The default chat's last retained turn. */
  lastTurn: LastTurnFact | null;
  /** The last retained turn of EVERY chat (outcome lookup for subagent / tool chats). */
  lastTurns?: LastTurnFact[];
  inputNeeded: InputFact[];
  /** `summary` = built from the catalog summary alone (an idle session at
   *  baseline: no turn, no input by the host's own aggregate); `read` =
   *  from the session + chat channels. */
  basis: "summary" | "read";
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function inputFactOf(i: unknown): InputFact | undefined {
  if (!isObj(i) || typeof i.id !== "string" || typeof i.chat !== "string" || typeof i.kind !== "string") return undefined;
  const gateId = isObj(i.request) && typeof i.request.id === "string" ? i.request.id
    : isObj(i.toolCall) && typeof i.toolCall.toolCallId === "string" ? i.toolCall.toolCallId : null;
  return { id: i.id, chat: i.chat, inputKind: i.kind, turnId: typeof i.turnId === "string" ? i.turnId : null, gateId, blocking: i.kind !== "toolClientExecution" };
}

/** Facts of an idle/archived session from its catalog summary alone. */
export function factsFromSummary(s: Pick<SessionSummary, "resource" | "title" | "status" | "modifiedAt">): SessionFacts {
  const d = decodeStatus(s.status as unknown as number);
  return { uri: s.resource, title: s.title ?? null, archived: d.isArchived, activity: d.ahpStatus, modifiedAt: s.modifiedAt ?? null, activeTurns: [], lastTurn: null, inputNeeded: [], basis: "summary" };
}

/** Pure: facts from a session state + its chats' facts. */
export function factsFromRead(uri: string, session: Pick<SessionState, "title" | "status" | "inputNeeded">, chats: ChatFacts[], modifiedAt: string | null = null): SessionFacts {
  const d = decodeStatus(session.status as unknown as number);
  const activeTurns: ActiveTurnFact[] = chats.filter((c) => c.activeTurnId).map((c) => ({ chat: c.uri, turnId: c.activeTurnId as string, startedAt: c.activeTurnStartedAt, isDefaultChat: c.isDefault, chatOrigin: c.origin }));
  const def = chats.find((c) => c.isDefault);
  return {
    uri, title: session.title ?? null, archived: d.isArchived, activity: d.ahpStatus,
    modifiedAt,
    activeTurns,
    lastTurn: def?.lastTurn ? { chat: def.uri, ...def.lastTurn } : null,
    lastTurns: chats.filter((c) => c.lastTurn).map((c) => ({ chat: c.uri, ...(c.lastTurn as NonNullable<ChatFacts["lastTurn"]>) })),
    inputNeeded: (session.inputNeeded ?? []).map(inputFactOf).filter((x): x is InputFact => !!x),
    basis: "read",
  };
}

/** Read one session's facts from the host (READ tier). Throws on no snapshot. */
export async function readSessionFacts(client: AhpClient, uri: string): Promise<SessionFacts & { chatsRead: number; unreadableChats: string[]; gates: ChatFacts["gates"] }> {
  const sc = await openSessionChats(client, uri);
  try {
    return { ...factsFromRead(uri, sc.session, sc.chats), chatsRead: sc.chats.length, unreadableChats: sc.unreadable, gates: sc.chats.flatMap((c) => c.gates) };
  } finally { await sc.close(); }
}

// ---- event mapping (pure) -------------------------------------------------

export type EventKind = "snapshot" | "created" | "turn-started" | "turn-completed" | "input-needed" | "input-cleared" | "title-changed" | "archived" | "unarchived" | "closed" | "error";
export type EventVia = "push" | "sweep" | "baseline" | "catch-up";

export interface SessionEvent {
  ts: string;
  session: string;
  kind: EventKind;
  via: EventVia;
  [k: string]: unknown;
}

/** Facts → events. `prev` undefined means the session was not known:
 *  `created` when `fresh` (the host announced it, or it appeared after
 *  baseline), else `snapshot` (it was already there when the stream began).
 *  Pure and deterministic: the mapping tests drive this directly. */
export function diffFacts(prev: SessionFacts | undefined, next: SessionFacts, o: { ts: string; via: EventVia; fresh?: boolean; /** Stream start (ISO): bounds inferred turns for summary-basis priors. */ since?: string }): SessionEvent[] {
  const ev: SessionEvent[] = [];
  const mk = (kind: EventKind, extra: Record<string, unknown> = {}): SessionEvent => ({ ts: o.ts, session: next.uri, kind, via: o.via, ...extra });
  const inFlight = (f: SessionFacts) => f.activeTurns.length;
  const inputIds = (f: SessionFacts) => new Map(f.inputNeeded.map((i) => [i.id, i]));
  const turnKey = (t: { chat: string; turnId: string }) => `${t.chat}\n${t.turnId}`;

  if (!prev) {
    if (o.fresh) ev.push(mk("created", { title: next.title, activity: next.activity, archived: next.archived }));
    else {
      const live = next.activeTurns.length > 0 || next.inputNeeded.length > 0 || next.activity !== "idle";
      if (!live && !next.archived) return ev; // idle at baseline: no news
      ev.push(mk("snapshot", { title: next.title, activity: next.activity, archived: next.archived, turnsInFlight: inFlight(next), turns: next.activeTurns, inputNeeded: next.inputNeeded.filter((i) => i.blocking) }));
      return ev;
    }
    prev = { ...next, activeTurns: [], inputNeeded: [], lastTurn: null, archived: false, title: null, activity: "unknown" as AhpStatus, basis: "read" };
  }

  if (prev.title !== next.title && prev.title !== null) ev.push(mk("title-changed", { title: next.title, previous: prev.title }));

  // Turns: started (new active turn on a chat), completed (a previously
  // active turn is gone — outcome from the chat's retained turn when it is
  // the default chat's last turn).
  const prevTurns = new Map(prev.activeTurns.map((t) => [turnKey(t), t]));
  const nextTurns = new Map(next.activeTurns.map((t) => [turnKey(t), t]));
  const startedKeys = [...nextTurns.keys()].filter((k) => !prevTurns.has(k));
  for (const k of startedKeys) {
    const t = nextTurns.get(k) as ActiveTurnFact;
    ev.push(mk("turn-started", { turn: t.turnId, chat: t.chat, defaultChat: t.isDefaultChat, ...(t.chatOrigin ? { chatOrigin: t.chatOrigin } : {}), ...(t.startedAt ? { hostTs: t.startedAt } : {}), turnsInFlight: inFlight(next) }));
  }
  // A whole turn that began and ended between two reads: the retained-turn
  // history proves it happened; report both lines, flagged inferred.
  const lt = next.lastTurn;
  const lastIsNew = lt !== null && lt.id !== prev.lastTurn?.id && !prevTurns.has(turnKey({ chat: lt.chat, turnId: lt.id })) && !nextTurns.has(turnKey({ chat: lt.chat, turnId: lt.id }));
  // A summary-basis prev (idle at baseline) never saw the retained turns, so
  // an unseen last turn only proves a NEW turn when its host start time is
  // after the stream began.
  const provablyNew = prev.basis === "read" || (lt !== null && lt.startedAt !== null && o.since !== undefined && lt.startedAt >= o.since);
  if (lastIsNew && provablyNew) {
    ev.push(mk("turn-started", { turn: lt!.id, chat: lt!.chat, defaultChat: true, inferred: true, ...(lt!.startedAt ? { hostTs: lt!.startedAt } : {}), turnsInFlight: 0 }));
    ev.push(mk("turn-completed", { turn: lt!.id, chat: lt!.chat, defaultChat: true, inferred: true, outcome: lt!.state ?? "unknown", ...(lt!.duration !== null ? { durationMs: lt!.duration } : {}), turnsInFlight: inFlight(next), terminal: inFlight(next) === 0 }));
  }
  for (const [k, t] of prevTurns) {
    if (nextTurns.has(k)) continue;
    const settled = (next.lastTurns ?? (lt ? [lt] : [])).find((x) => x.chat === t.chat && x.id === t.turnId) ?? null;
    ev.push(mk("turn-completed", {
      turn: t.turnId, chat: t.chat, defaultChat: t.isDefaultChat, ...(t.chatOrigin ? { chatOrigin: t.chatOrigin } : {}),
      outcome: settled?.state ?? "unknown", ...(settled && settled.duration !== null ? { durationMs: settled.duration } : {}),
      turnsInFlight: inFlight(next), terminal: inFlight(next) === 0,
    }));
  }

  // Input: aggregated across ALL chats by the host's own inputNeeded list.
  const pi = inputIds(prev), ni = inputIds(next);
  for (const [id, i] of ni) if (!pi.has(id) && i.blocking) ev.push(mk("input-needed", { input: i.id, inputKind: i.inputKind, chat: i.chat, ...(i.gateId ? { gate: i.gateId } : {}), ...(i.turnId ? { turn: i.turnId } : {}), waiting: next.inputNeeded.filter((x) => x.blocking).length }));
  for (const [id, i] of pi) if (!ni.has(id) && i.blocking) ev.push(mk("input-cleared", { input: i.id, inputKind: i.inputKind, chat: i.chat, ...(i.gateId ? { gate: i.gateId } : {}), ...(i.turnId ? { turn: i.turnId } : {}), waiting: next.inputNeeded.filter((x) => x.blocking).length }));

  if (next.activity === "error" && prev.activity !== "error") ev.push(mk("error", { activity: next.activity }));
  if (!prev.archived && next.archived) ev.push(mk("archived", {}));
  if (prev.archived && !next.archived && prev.activity !== ("unknown" as AhpStatus)) ev.push(mk("unarchived", {}));
  return ev;
}

/** The `closed` event: the host removed the session from its catalog. */
export function closedEvent(uri: string, ts: string, via: EventVia, last?: SessionFacts): SessionEvent {
  return { ts, session: uri, kind: "closed", via, ...(last ? { lastActivity: last.activity, wasArchived: last.archived } : {}) };
}

// ---- stream runner --------------------------------------------------------

export interface StreamLine { ts: string; session: string | null; kind: string; [k: string]: unknown }

export interface FollowConn { client: AhpClient; close: () => Promise<void> }

export interface EventStreamOptions {
  connect: () => Promise<FollowConn>;
  emit: (line: StreamLine) => void;
  /** stderr text (drops, reconnects) — never stdout. */
  warn: (text: string) => void;
  /** Only these sessions (empty = all). */
  sessions?: string[];
  /** `live` (default): snapshot lines for sessions in motion at start; `all`: also archived/idle ones are skipped anyway; `none`. */
  snapshot?: "live" | "none";
  heartbeatMs?: number;
  sweepMs?: number;
  pingMs?: number;
  pingTimeoutMs?: number;
  /** Consecutive unanswered pings before the stream is declared down (default 2). */
  pingMisses?: number;
  connectTimeoutMs?: number;
  backoffMs?: number[];
  /** Give up (resolve `{reason:"down"}`) after this long continuously disconnected; 0 = never. */
  maxDownMs?: number;
  /** Stop after this many event lines (not control lines); 0 = unbounded. */
  maxEvents?: number;
  now?: () => number;
}

export const EVENT_STREAM_DEFAULTS = { heartbeatMs: 30_000, sweepMs: 15_000, pingMs: 5_000, pingTimeoutMs: 10_000, pingMisses: 2, connectTimeoutMs: 20_000, backoffMs: [1_000, 2_000, 5_000, 10_000], maxDownMs: 300_000 } as const;
export type StreamEnd = { reason: "stopped" | "down" | "max-events"; events: number };

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms); })]).finally(() => clearTimeout(t));
};
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
  if (signal.aborted) return r();
  const t = setTimeout(() => { signal.removeEventListener("abort", d); r(); }, ms);
  const d = () => { clearTimeout(t); r(); };
  signal.addEventListener("abort", d, { once: true });
});

async function listSummaries(client: AhpClient): Promise<SessionSummary[]> {
  const items: SessionSummary[] = []; let cursor: string | undefined;
  do {
    const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100, ...(cursor ? { cursor } : {}) } as never) as { items: SessionSummary[]; nextCursor?: string };
    items.push(...page.items); cursor = page.nextCursor;
  } while (cursor);
  return items;
}

/** Run the event stream until `signal` aborts (or `maxDownMs` / `maxEvents`
 *  ends it). One connection at a time; on a drop: a `gap` line (stdout) and
 *  a stderr warning, then reconnect with backoff; after reconnect every
 *  session whose catalog summary moved while we were away is re-read and
 *  its differences are emitted as `via: "catch-up"` events — the gap is
 *  stated, and the state across it is reconciled, not guessed. */
export async function runEventStream(opts: EventStreamOptions, signal: AbortSignal): Promise<StreamEnd> {
  const o = { ...EVENT_STREAM_DEFAULTS, snapshot: "live" as const, ...opts };
  const now = opts.now ?? Date.now;
  const iso = (t = now()) => new Date(t).toISOString();
  const want = (uri: string) => !o.sessions?.length || o.sessions.includes(uri);
  const known = new Map<string, SessionFacts>();
  let emitted = 0; let ended: StreamEnd | null = null;
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const emitEvent = (e: SessionEvent) => {
    if (ended) return;
    o.emit(e); emitted++;
    if (o.maxEvents && emitted >= o.maxEvents) { ended = { reason: "max-events", events: emitted }; stop.abort(); }
  };
  const streamStart = iso();
  let everUp = false; let downSince: number | null = null; let attempt = 0; let lastUpAt: number | null = null;

  while (!stop.signal.aborted) {
    let conn: FollowConn;
    try {
      conn = await withTimeout(o.connect(), o.connectTimeoutMs, "connect");
    } catch (e) {
      if (downSince === null) { downSince = now(); o.warn(`events: cannot connect — ${errMsg(e)}; retrying`); }
      else o.warn(`events: still down (${Math.round((now() - downSince) / 1000)}s) — ${errMsg(e)}`);
      if (o.maxDownMs > 0 && now() - downSince >= o.maxDownMs) { ended = { reason: "down", events: emitted }; break; }
      await sleep(o.backoffMs[Math.min(attempt++, o.backoffMs.length - 1)], stop.signal);
      continue;
    }
    if (stop.signal.aborted) { await conn.close().catch(() => {}); break; }
    attempt = 0;
    const client = conn.client;
    const wasDownSince = downSince;
    downSince = null;
    const upAt = now();

    // Trigger queue: coalesced per-session reconcile, serialized per session.
    const dirty = new Map<string, { via: EventVia; at: number; fresh: boolean }>();
    const running = new Set<string>();
    let dead = false;
    const reconcile = async (uri: string, via: EventVia, at: number, fresh: boolean, modifiedAt: string | null = null): Promise<void> => {
      if (!want(uri) || dead) return;
      if (running.has(uri)) { const d = dirty.get(uri); dirty.set(uri, { via, at: d?.at ?? at, fresh: fresh || !!d?.fresh }); return; }
      running.add(uri);
      try {
        let next: SessionFacts | null = null;
        // An inconclusive read (no snapshot, or a chat that would not
        // subscribe) is NOT evidence: never turned into turn-completed or
        // closed. The prior facts stand; the next push/sweep re-reads.
        try {
          const r = await readSessionFacts(client, uri);
          if (r.unreadableChats.length) throw new Error(`inconclusive read: ${r.unreadableChats.length} chat(s) unreadable (${r.unreadableChats.join(", ")})`);
          next = r;
        } catch (e) { if (!dead) o.warn(`events: read of ${uri} failed — ${errMsg(e)} (prior state kept)`); }
        if (next) {
          const prev = known.get(uri);
          for (const e of diffFacts(prev, next, { ts: iso(at), via, fresh: fresh && !prev, since: streamStart })) emitEvent(e);
          known.set(uri, { ...next, modifiedAt: modifiedAt ?? next.modifiedAt });
        }
      } finally {
        running.delete(uri);
        const d = dirty.get(uri);
        if (d) { dirty.delete(uri); void reconcile(uri, d.via, d.at, d.fresh); }
      }
    };

    // Baseline / catch-up from the host's catalog.
    const catalogPass = async (via: EventVia, freshOk: boolean): Promise<void> => {
      const at = now();
      const list = (await listSummaries(client)).filter((s) => want(s.resource));
      const seen = new Set<string>();
      const reads: Promise<void>[] = [];
      let i = 0;
      const pending: SessionSummary[] = [];
      for (const s of list) {
        seen.add(s.resource);
        const prev = known.get(s.resource);
        const sum = factsFromSummary(s);
        if (!prev) {
          if (via === "baseline" && sum.activity === "idle" && !sum.archived) { known.set(s.resource, sum); continue; }
          if (via === "baseline" && sum.archived) { known.set(s.resource, sum); continue; }
          pending.push(s); continue;
        }
        const moved = prev.modifiedAt !== sum.modifiedAt || prev.activity !== sum.activity || prev.archived !== sum.archived || prev.title !== sum.title || prev.activeTurns.length > 0 || prev.inputNeeded.length > 0;
        if (moved) pending.push(s);
      }
      // removed sessions
      // Absence from a listing is NOT proof of removal (a paged listing can
      // miss an entry while the host is busy or re-ordering). `closed` from
      // here needs the host to say it no longer serves the session; a
      // session it still serves is simply read; an inconclusive answer
      // keeps the prior state. The authoritative removal signal is the
      // root sessionRemoved push.
      for (const [uri, f] of [...known]) {
        if (seen.has(uri) || !want(uri) || via === "baseline") continue;
        try { await readSessionFacts(client, uri); pending.push({ resource: uri, modifiedAt: null } as unknown as SessionSummary); }
        catch (e) {
          if (/no session snapshot/i.test(errMsg(e))) { emitEvent(closedEvent(uri, iso(at), via, f)); known.delete(uri); }
          else o.warn(`events: ${uri} missing from the listing and unreadable (${errMsg(e)}) — not claiming closed`);
        }
      }
      const worker = async () => { while (i < pending.length) { const s = pending[i++]; await reconcile(s.resource, via, at, freshOk && !known.has(s.resource) && via !== "baseline" && via !== "catch-up", s.modifiedAt ?? null); } };
      for (let w = 0; w < 4; w++) reads.push(worker());
      await Promise.all(reads);
    };

    const reason = await new Promise<string>((resolve) => {
      let done = false;
      const timers: NodeJS.Timeout[] = [];
      const finish = (r: string) => { if (!done) { done = true; dead = true; for (const t of timers) clearInterval(t); stop.signal.removeEventListener("abort", onStop); resolve(r); } };
      const onStop = () => finish("stopped");
      stop.signal.addEventListener("abort", onStop, { once: true });

      // Root notifications → reconcile the named session.
      (async () => {
        try {
          for await (const ev of client.events() as AsyncIterable<{ channel?: string; event: { type: string; params?: unknown } }>) {
            if (done) break;
            const e = ev.event; const p = (e.params ?? {}) as { session?: unknown; summary?: { resource?: unknown } };
            const at = now();
            if (e.type === "sessionAdded") {
              const uri = typeof p.summary?.resource === "string" ? p.summary.resource : typeof p.session === "string" ? p.session : null;
              if (uri) void reconcile(uri, "push", at, true).catch((x) => o.warn(`events: ${errMsg(x)}`));
            } else if (e.type === "sessionSummaryChanged" && typeof p.session === "string") {
              void reconcile(p.session, "push", at, false).catch((x) => o.warn(`events: ${errMsg(x)}`));
            } else if (e.type === "sessionRemoved" && typeof p.session === "string" && want(p.session)) {
              const f = known.get(p.session); known.delete(p.session);
              emitEvent(closedEvent(p.session, iso(at), "push", f));
            }
          }
          finish("stream ended (connection closed)");
        } catch (e) { finish(`stream error: ${errMsg(e)}`); }
      })();

      // Liveness: a half-open socket must not look like a quiet stream.
      let pingBusy = false; let misses = 0;
      timers.push(setInterval(() => {
        if (pingBusy || done) return; pingBusy = true;
        withTimeout(client.ping(), o.pingTimeoutMs, "ping")
          .then(() => { misses = 0; })
          .catch((e: unknown) => { if (typeof (e as { code?: unknown }).code === "number") { misses = 0; return; } if (++misses >= o.pingMisses) finish(`ping failed ${misses}x: ${errMsg(e)}`); })
          .finally(() => { pingBusy = false; });
      }, o.pingMs));
      timers.push(setInterval(() => { if (!done) o.emit({ ts: iso(), session: null, kind: "heartbeat", connected: true, sessionsKnown: known.size, inMotion: [...known.values()].filter((f) => f.activeTurns.length || f.inputNeeded.length).length }); }, o.heartbeatMs));
      let sweeping = false;
      timers.push(setInterval(() => { if (sweeping || done) return; sweeping = true; catalogPass("sweep", true).catch((e) => { finish(`sweep failed: ${errMsg(e)}`); }).finally(() => { sweeping = false; }); }, o.sweepMs));

      // Up: state the gap (if any), then reconcile.
      (async () => {
        try {
          if (everUp) {
            const gapMs = wasDownSince !== null ? upAt - (lastUpAt ?? wasDownSince) : 0;
            o.emit({ ts: iso(), session: null, kind: "gap", from: iso(lastUpAt ?? wasDownSince ?? upAt), to: iso(upAt), gapMs, resumed: "reconciled", detail: "events between from and to were not observed live; state was re-read from the host and differences are emitted as via=catch-up" });
          }
          o.emit({ ts: iso(upAt), session: null, kind: "stream-up", resumed: everUp, snapshot: o.snapshot });
          await catalogPass(everUp ? "catch-up" : "baseline", false);
          everUp = true;
        } catch (e) { finish(`initial read failed: ${errMsg(e)}`); }
      })();
    });

    await conn.close().catch(() => {});
    lastUpAt = now();
    if (stop.signal.aborted) break;
    downSince = now();
    o.warn(`events: STREAM DOWN — ${reason}; reconnecting (events during the outage are reconciled on reconnect, a gap line will state it)`);
    o.emit({ ts: iso(), session: null, kind: "stream-down", reason });
    await sleep(o.backoffMs[0], stop.signal);
  }
  signal.removeEventListener("abort", onAbort);
  return ended ?? { reason: "stopped", events: emitted };
}
