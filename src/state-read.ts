/** Motion-true session state read : `state`.
 *
 *  One row per session, every field from the HOST: the root catalog
 *  (`listSessions`) and, per session, the session channel + every chat
 *  channel. It reads NO registry, build record, board, run log or spawn
 *  ledger for liveness, and carries no ledger data at all (the spawn
 *  ledger is registration data; `sessions` shows it, labelled as such —
 *  `state` does not). When the catalog comes back empty or fails, the verb
 *  adds this client's held rows beside the read, labelled as such
 *  (src/previously-seen.ts); they never enter `sessions`.
 *
 *  Row shape:
 *    { session, title, turnInFlight, turnsInFlight: [{chat, turn, startedAt, defaultChat}],
 *      activity,                  // host status bits: idle|in_progress|input_needed|error
 *      waiting: { count, inputs: [{chat, gate, inputKind, input}] },   // host inputNeeded, ALL chats
 *      lastEvent: { kind, at, atSource },
 *      terminal: { archived, closed, archivedSource, catalogArchived, disagree } }
 *
 *  `lastEvent` is the latest event the host's state PROVES, with the time
 *  the host gives for it: a turn in flight → `turn-started` at the turn's
 *  `startedAt`; waiting → `input-needed` (the host stamps no time on the
 *  request — `at` is the catalog `modifiedAt`, atSource says so); a
 *  settled turn → `turn-completed` at startedAt+duration; archived →
 *  `archived` (catalog `modifiedAt`). It is a state read, not a replay: the
 *  event stream (`events`) is the record of every event with its stream
 *  timestamp.
 *
 *  Archived is host truth in two places, both reported: the session
 *  channel's own status bits (`archivedSource: "session"`, authoritative)
 *  and the catalog summary's (`catalogArchived`). A session whose catalog
 *  entry and channel disagree is flagged `disagree: true`, never papered
 *  over. Archived sessions are read from the catalog alone (no per-session
 *  subscribe) unless `verifyArchived` is set. */
import type { SessionSummary } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { decodeStatus, relativeAge, statusGlyph, type AhpStatus } from "./map-session.js";
import { readSessionFacts, type SessionFacts } from "./session-events.js";
import type { CatalogEntry } from "./previously-seen.js";
import { listSessionPages, readEach, readRank, readStopped } from "./session-read.js";
import { mapLimit } from "./session-status.js";

export interface StateRow {
  session: string;
  title: string | null;
  turnInFlight: boolean;
  turnsInFlight: { chat: string; turn: string; startedAt: string | null; defaultChat: boolean }[];
  activity: AhpStatus;
  waiting: { count: number; inputs: { chat: string; gate: string | null; inputKind: string; input: string }[]; gatesOpenOnChats: { chat: string; gate: string; kind: string }[] };
  lastEvent: { kind: string; at: string | null; atSource: "host-turn" | "catalog-modifiedAt" | "none" };
  /** How the default chat's last retained turn ended (`complete` | `error` | `cancelled`), when there is one. */
  lastTurnOutcome: string | null;
  /** Age in whole seconds of lastEvent.at against `now`, when it has one. */
  lastEventAgeSec: number | null;
  terminal: {
    archived: boolean;
    closed: boolean;
    archivedSource: "session" | "catalog";
    catalogArchived: boolean | null;
    disagree: boolean;
  };
  /** Set when the per-session read failed; the row then carries catalog facts only. */
  readError?: string;
  unreadableChats?: string[];
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Pure: one row from facts (+ the catalog summary, when listed). */
export function stateRowOf(
  facts: SessionFacts & { gates?: { chat?: string; id: string; kind: string }[]; unreadableChats?: string[] },
  catalog: { archived: boolean; modifiedAt: string | null } | null,
  now: Date,
  basis: "session" | "catalog",
): StateRow {
  const blocking = facts.inputNeeded.filter((i) => i.blocking);
  const turns = facts.activeTurns;
  let lastEvent: StateRow["lastEvent"];
  const modified = catalog?.modifiedAt ?? facts.modifiedAt;
  if (facts.archived) lastEvent = { kind: "archived", at: modified, atSource: modified ? "catalog-modifiedAt" : "none" };
  else if (blocking.length) lastEvent = { kind: "input-needed", at: modified, atSource: modified ? "catalog-modifiedAt" : "none" };
  else if (turns.length) {
    const starts = turns.map((t) => t.startedAt).filter((x): x is string => !!x).sort();
    lastEvent = { kind: "turn-started", at: starts.at(-1) ?? null, atSource: starts.length ? "host-turn" : "none" };
  } else if (facts.lastTurn) {
    const st = facts.lastTurn.startedAt ? Date.parse(facts.lastTurn.startedAt) : NaN;
    lastEvent = Number.isFinite(st)
      ? { kind: "turn-completed", at: iso(st + (facts.lastTurn.duration ?? 0)), atSource: "host-turn" }
      : { kind: "turn-completed", at: modified, atSource: modified ? "catalog-modifiedAt" : "none" };
  } else lastEvent = { kind: "created", at: modified, atSource: modified ? "catalog-modifiedAt" : "none" };
  const at = lastEvent.at ? Date.parse(lastEvent.at) : NaN;
  return {
    session: facts.uri, title: facts.title,
    turnInFlight: turns.length > 0,
    turnsInFlight: turns.map((t) => ({ chat: t.chat, turn: t.turnId, startedAt: t.startedAt, defaultChat: t.isDefaultChat })),
    activity: facts.activity,
    waiting: {
      count: blocking.length,
      inputs: blocking.map((i) => ({ chat: i.chat, gate: i.gateId, inputKind: i.inputKind, input: i.id })),
      gatesOpenOnChats: (facts.gates ?? []).map((g) => ({ chat: g.chat ?? "", gate: g.id, kind: g.kind })),
    },
    lastEvent,
    lastTurnOutcome: facts.lastTurn?.state ?? null,
    lastEventAgeSec: Number.isFinite(at) ? Math.max(0, Math.floor((now.getTime() - at) / 1000)) : null,
    terminal: {
      archived: facts.archived, closed: false, archivedSource: basis,
      catalogArchived: catalog ? catalog.archived : null,
      disagree: catalog !== null && basis === "session" && catalog.archived !== facts.archived,
    },
    ...(facts.unreadableChats?.length ? { unreadableChats: facts.unreadableChats, readError: `partial read: ${facts.unreadableChats.length} chat(s) unreadable — turn/waiting facts for them are unknown, not absent` } : {}),
  };
}

export interface StateRead {
  rows: StateRow[];
  /** Counted from THIS read of the host catalog + channels; nothing cached. */
  counts: { listed: number; archived: number; live: number; inMotion: number; waiting: number; unreadable: number; archivedDisagree: number };
  /** Catalog sessions the read did not include (e.g. filtered). */
  listError: string | null;
  /** The whole host catalog as listed, before any filter: null when the
   *  listing failed, absent on a single-session read. */
  catalog?: CatalogEntry[] | null;
}


/** Resolve a label to live sessions, trusting the session's own channel
 *  title over the host listing: a listing summary can lag a client-set
 *  title. Candidates are the listing's exact-title hits plus the most
 *  recently modified non-archived sessions (`recent`, default 40); each is
 *  confirmed by a read before it counts. */
export async function resolveLabel(client: AhpClient, label: string, opts: { recent?: number; listed?: SessionSummary[] } = {}): Promise<{ uris: string[]; listed: number; checked: number }> {
  const listed = opts.listed ?? await listAll(client);
  const live = listed.filter((s) => !decodeStatus(s.status as unknown as number).isArchived);
  const byTitle = live.filter((s) => (s.title ?? "") === label);
  const recent = [...live].sort((a, b) => String(b.modifiedAt ?? "").localeCompare(String(a.modifiedAt ?? ""))).slice(0, opts.recent ?? 40);
  const cand = [...new Map([...byTitle, ...recent].map((s) => [s.resource, s])).values()];
  const hits: string[] = [];
  await mapLimit(cand, 4, async (s) => {
    try { if ((await readSessionFacts(client, s.resource)).title === label) hits.push(s.resource); }
    catch { /* unreadable candidate is not evidence either way */ }
  });
  return { uris: hits.sort(), listed: listed.length, checked: cand.length };
}

async function listAll(client: AhpClient): Promise<SessionSummary[]> {
  const { items, error } = await listSessionPages(client);
  if (error) throw error;
  return items;
}

export interface StateReadOptions {
  session?: string;
  /** Only sessions whose host title equals this label (exact). */
  label?: string;
  /** Read archived sessions' channels too (default: catalog bits only). */
  verifyArchived?: boolean;
  /** Only sessions with a turn in flight or waiting (the `now` view). */
  nowOnly?: boolean;
  /** Include archived rows in `rows` (counts always include them). */
  includeArchived?: boolean;
  now?: Date;
  concurrency?: number;
}

export async function readState(client: AhpClient, opts: StateReadOptions = {}): Promise<StateRead> {
  const now = opts.now ?? new Date();
  if (opts.session) {
    let catalog: { archived: boolean; modifiedAt: string | null } | null = null;
    try {
      const hit = (await listAll(client)).find((s) => s.resource === opts.session);
      if (hit) catalog = { archived: decodeStatus(hit.status as unknown as number).isArchived, modifiedAt: hit.modifiedAt ?? null };
    } catch { /* catalog unavailable: the channel read still answers */ }
    try {
      const f = await readSessionFacts(client, opts.session);
      const row = stateRowOf(f, catalog, now, "session");
      return { rows: [row], counts: countOf([row], catalog ? 1 : 0), listError: null };
    } catch (e) {
      const row: StateRow = {
        session: opts.session, title: null, turnInFlight: false, turnsInFlight: [], activity: "unknown",
        waiting: { count: 0, inputs: [], gatesOpenOnChats: [] }, lastEvent: { kind: "none", at: null, atSource: "none" }, lastTurnOutcome: null, lastEventAgeSec: null,
        terminal: { archived: catalog?.archived ?? false, closed: catalog === null, archivedSource: "catalog", catalogArchived: catalog?.archived ?? null, disagree: false },
        readError: (e as Error).message,
      };
      return { rows: [row], counts: countOf([row], catalog ? 1 : 0), listError: null };
    }
  }
  // A listing cut off part-way still names real sessions: they are read, and
  // listError says the listing is not the whole of it.
  const listing = await listSessionPages(client);
  let listed = listing.cut || !listing.error ? listing.items : [];
  const listError = listing.error?.message ?? null;
  const totalListed = listed.length;
  const catalog = listError !== null ? null : listed.map((s) => ({ uri: s.resource, title: s.title ?? null, archived: decodeStatus(s.status as unknown as number).isArchived }));
  if (opts.label !== undefined) {
    const hit = new Set((await resolveLabel(client, opts.label, { listed })).uris);
    listed = listed.filter((s) => hit.has(s.resource));
  }
  const summaryOf = (s: SessionSummary) => ({ archived: decodeStatus(s.status as unknown as number).isArchived, modifiedAt: s.modifiedAt ?? null });
  const fromListing = (s: SessionSummary): StateRow => stateRowOf(factsFromCatalog(s), summaryOf(s), now, "catalog");
  const listingSaysAll = (s: SessionSummary) => summaryOf(s).archived && !opts.verifyArchived;
  const each = await readEach(listed, opts.concurrency ?? 4, async (s): Promise<StateRow> => {
    if (listingSaysAll(s)) return fromListing(s);
    try { return stateRowOf(await readSessionFacts(client, s.resource), summaryOf(s), now, "session"); }
    catch (e) { return { ...fromListing(s), readError: (e as Error).message }; }
  }, { failed: (r) => r.readError !== undefined, stopped: readStopped(client), rank: (s) => readRank(s.status as unknown as number) });
  const rows = listed.map((s, i) => each.results[i] ?? (listingSaysAll(s) ? fromListing(s) : { ...fromListing(s), readError: "not read: the connection to the host was lost" }));
  const counts = countOf(rows, opts.label !== undefined ? totalListed : listed.length);
  let shown = opts.includeArchived || opts.session ? rows : rows.filter((r) => !r.terminal.archived);
  if (opts.nowOnly) shown = shown.filter((r) => r.turnInFlight || r.waiting.count > 0);
  return { rows: shown, counts, listError, catalog };
}

function factsFromCatalog(s: SessionSummary): SessionFacts {
  const d = decodeStatus(s.status as unknown as number);
  return { uri: s.resource, title: s.title ?? null, archived: d.isArchived, activity: d.ahpStatus, modifiedAt: s.modifiedAt ?? null, activeTurns: [], lastTurn: null, inputNeeded: [], basis: "summary" };
}

export function countOf(rows: StateRow[], listed: number): StateRead["counts"] {
  return {
    listed,
    archived: rows.filter((r) => r.terminal.archived).length,
    live: rows.filter((r) => !r.terminal.archived && !r.terminal.closed).length,
    inMotion: rows.filter((r) => r.turnInFlight).length,
    waiting: rows.filter((r) => r.waiting.count > 0).length,
    unreadable: rows.filter((r) => r.readError).length,
    archivedDisagree: rows.filter((r) => r.terminal.disagree).length,
  };
}

export function formatStateRow(r: StateRow): string {
  const flags = [
    r.terminal.closed ? "CLOSED" : r.terminal.archived ? "ARCHIVED" : r.waiting.count ? "WAITING" : r.turnInFlight ? "RUNNING" : "IDLE",
    r.waiting.count ? `waiting=${r.waiting.count}` : "",
    r.turnInFlight ? `turns=${r.turnsInFlight.length}` : "",
    `last=${r.lastEvent.kind}@${r.lastEvent.at ?? "?"}(${r.lastEvent.atSource})`,
    r.lastEventAgeSec !== null ? `age=${relativeAge(r.lastEventAgeSec * 1000)}` : "",
    r.terminal.disagree ? "ARCHIVED-DISAGREE" : "",
    r.readError ? `readError=${JSON.stringify(r.readError)}` : "",
  ].filter(Boolean).join(" ");
  const glyph = statusGlyph({ ahpStatus: r.activity, isRead: r.waiting.count > 0, isArchived: r.terminal.archived });
  return `${glyph} ${flags} ${r.session} title=${JSON.stringify(r.title ?? "")}`;
}

/** The `now` view (state --now): everything moving or blocked, host-sourced,
 *  each with its last-event age. No registry, ledger or file field appears;
 *  a field the host cannot supply is absent (there is no "seat" concept on
 *  the host surface, so no seats list exists here). */
export interface NowView {
  turnsInFlight: { session: string; title: string | null; turns: StateRow["turnsInFlight"]; lastEvent: StateRow["lastEvent"]; lastEventAgeSec: number | null }[];
  gates: { session: string; title: string | null; chat: string; gate: string | null; kind: string; lastEventAgeSec: number | null; lastEventAtSource: string }[];
}
export function nowViewOf(rows: StateRow[]): NowView {
  const turnsInFlight = rows.filter((r) => r.turnInFlight).map((r) => ({ session: r.session, title: r.title, turns: r.turnsInFlight, lastEvent: r.lastEvent, lastEventAgeSec: r.lastEventAgeSec }));
  const gates: NowView["gates"] = [];
  for (const r of rows) {
    const seen = new Set<string>();
    for (const g of r.waiting.gatesOpenOnChats) { seen.add(`${g.chat}\n${g.gate}`); gates.push({ session: r.session, title: r.title, chat: g.chat, gate: g.gate, kind: g.kind, lastEventAgeSec: r.lastEventAgeSec, lastEventAtSource: r.lastEvent.atSource }); }
    for (const i of r.waiting.inputs) if (!seen.has(`${i.chat}\n${i.gate}`)) gates.push({ session: r.session, title: r.title, chat: i.chat, gate: i.gate, kind: i.inputKind, lastEventAgeSec: r.lastEventAgeSec, lastEventAtSource: r.lastEvent.atSource });
  }
  return { turnsInFlight, gates };
}
