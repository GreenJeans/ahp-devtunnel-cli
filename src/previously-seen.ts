/** Previously-seen record and the held-rows view.
 *
 *  A host whose catalogue went silently empty answers `listSessions` with
 *  a clean zero: no error, no rows. That is the same answer a host with no
 *  sessions gives. This client's own records can tell them apart: when a
 *  listing comes back empty (or fails), the sessions this client saw on
 *  that host before, and did not itself close, are HELD — shown beside the
 *  result as rows that existed and are now missing. Held rows are the
 *  client's memory, never host truth, and are always labelled so.
 *
 *  What counts as seen, per host:
 *  - the last non-empty listing, recorded in `.previously-seen.json` in
 *    the state dir on every good read. An empty listing never overwrites
 *    it. A non-empty one replaces it: a working catalogue that no longer
 *    carries a session has resolved it (removed by someone else, say);
 *  - sessions the spawn ledger, the action log, or the serve-mcp lifecycle
 *    file show since that listing (all of them, when none is recorded).
 *
 *  False-alarm guard: a session this client disposed or archived is never
 *  held. The closures come from the action log and the lifecycle file, and
 *  match by session URI alone, so closing over a tunnel also counts for the
 *  same host reached by URL. A dispatched close whose outcome is unknown
 *  counts as a close, unless a later listing still shows the session open.
 *  Archived by anyone else is not a closure by this client: such a row is
 *  held, marked archived. If the closures cannot be read, no row is
 *  asserted and the reason is reported instead. */
import { chmodSync, closeSync, constants, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACTION_LOG_FILE } from "./action-log.js";
import { SPAWN_LEDGER_FILE, readSpawnLedger } from "./build-registry.js";
import { LIFECYCLE_FILE } from "./mcp/lifecycle.js";
import { STATE_FILE_MODE } from "./state-dir.js";

export const PREVIOUSLY_SEEN_FILE = ".previously-seen.json";

/** One session as a host listing gave it. */
export interface CatalogEntry { uri: string; title: string | null; archived: boolean }
export type SeenSource = "listing" | "spawn-ledger" | "action-log" | "mcp-lifecycle";
export type HeldReason = "empty-listing" | "listing-failed";

export interface HeldRow {
  session: string;
  title: string | null;
  /** The archived bit in the last listing; null when never listed. */
  archived: boolean | null;
  lastSeenAt: string;
  sources: SeenSource[];
}
export interface HeldRows {
  /** `empty-listing`: the host answered, with nothing. `listing-failed`:
   *  the host did not answer, so whether the rows still exist is unknown. */
  reason: HeldReason;
  /** When this client last got a non-empty listing from the host. */
  lastListedAt: string | null;
  /** Seen sessions left out because this client disposed or archived them. */
  closedByClient: number;
  rows: HeldRow[];
}

interface HostRecord { scopes: string[]; listedAt: string; sessions: CatalogEntry[] }
interface SeenFile { version: 1; hosts: HostRecord[] }

/** Every name one connected host goes by in this client's records: the
 *  direct URL (normalized, and as labelled), or `tunnel:` + id / name /
 *  selector as typed. */
export function hostScopes(o: { scope?: string; label: string; tunnelId: string; direct: boolean }): string[] {
  const names = o.direct ? [o.scope, o.label] : [o.tunnelId && `tunnel:${o.tunnelId}`, o.label && `tunnel:${o.label}`, o.scope];
  return [...new Set(names.filter((s): s is string => !!s && s !== "tunnel:"))];
}

/** Text of a state file; undefined when absent. Any other failure throws. */
function readStateText(path: string): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (e) { if ((e as { code?: unknown }).code === "ENOENT") return undefined; throw e; }
  try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); }
}
/** JSON objects of a JSONL file; a torn or malformed line is skipped. */
function readJsonl(path: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of (readStateText(path) ?? "").split("\n")) {
    if (!line.trim()) continue;
    try { const v: unknown = JSON.parse(line); if (v && typeof v === "object" && !Array.isArray(v)) out.push(v as Record<string, unknown>); } catch { /* torn line */ }
  }
  return out;
}

function loadSeen(dir: string): SeenFile {
  const text = readStateText(join(dir, PREVIOUSLY_SEEN_FILE));
  if (text === undefined) return { version: 1, hosts: [] };
  const raw = JSON.parse(text) as Partial<SeenFile> | null;
  const valid = raw?.version === 1 && Array.isArray(raw.hosts)
    && raw.hosts.every((h) => Array.isArray(h?.scopes) && typeof h.listedAt === "string" && Array.isArray(h.sessions) && h.sessions.every((s) => typeof s?.uri === "string"));
  if (!valid) throw new Error("not a previously-seen record");
  return raw as SeenFile;
}
const sameHost = (scopes: string[]) => (h: HostRecord): boolean => h.scopes.some((s) => scopes.includes(s));

/** Record a non-empty listing as what this client last saw on the host. */
export function recordListing(dir: string, scopes: string[], sessions: CatalogEntry[], listedAt: Date): void {
  if (!sessions.length) return;
  const p = join(dir, PREVIOUSLY_SEEN_FILE);
  // A record that no longer parses is replaced: this listing is newer.
  let hosts: HostRecord[] = [];
  try { hosts = loadSeen(dir).hosts; } catch { /* replaced below */ }
  const mine = hosts.filter(sameHost(scopes));
  const next: SeenFile = {
    version: 1,
    hosts: [...hosts.filter((h) => !mine.includes(h)), { scopes: [...new Set([...scopes, ...mine.flatMap((h) => h.scopes)])], listedAt: listedAt.toISOString(), sessions }],
  };
  const tmp = `${p}.tmp-${process.pid}`;
  const fresh = !existsSync(p);
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 1) + "\n", { mode: STATE_FILE_MODE });
    renameSync(tmp, p);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
  if (fresh) { try { chmodSync(p, STATE_FILE_MODE); } catch { /* best effort */ } }
}

/** The action log's attempts at an action. A `--allow-host-mismatch` run
 *  also writes one line under its own command and session, result "ok", at
 *  target resolution (dry runs included): it records the override, not that
 *  the session was reached or closed, so it is evidence of neither. */
function readAttempts(path: string): Record<string, unknown>[] {
  return readJsonl(path).filter((l) => (l.params as { allowHostMismatch?: unknown } | null | undefined)?.allowHostMismatch !== true);
}

interface Closure { kind: "archive" | "dispose"; at: number; certain: boolean }
const CLOSERS: Record<string, Closure["kind"]> = { archive: "archive", "mcp:archive_session": "archive", dispose: "dispose", "mcp:dispose_session": "dispose" };

/** The sessions this client disposed or archived, from its own logs. */
function closuresOf(log: Record<string, unknown>[], lifecycle: Record<string, unknown>[]): Map<string, Closure> {
  const closed = new Map<string, Closure>();
  // One record per attempt: whether it was dispatched, and how it ended.
  const attempts = new Map<unknown, { line: Record<string, unknown>; dispatched: boolean }>();
  log.forEach((line, i) => {
    if (typeof line.command !== "string" || !Object.hasOwn(CLOSERS, line.command) || typeof line.session !== "string") return;
    const key = line.attempt ?? i;
    const prev = attempts.get(key);
    attempts.delete(key); // keep the order of each attempt's last line
    attempts.set(key, { line, dispatched: line.phase === "intent" || (prev?.dispatched ?? false) });
  });
  for (const { line, dispatched } of attempts.values()) {
    const session = line.session as string;
    const certain = line.result === "ok" || (dispatched && line.phase === "outcome" && line.certainty === "verified" && line.result !== "refused");
    if (!certain && (!dispatched || line.result === "refused")) continue; // never reached the host, or the host declined
    const kind = CLOSERS[line.command as string];
    const prev = closed.get(session);
    if (kind === "archive" && (line.params as { archived?: unknown } | null)?.archived === false) {
      if (certain && prev?.kind === "archive") closed.delete(session);
      continue;
    }
    if (prev?.kind === "dispose" && prev.certain) continue;
    closed.set(session, { kind, at: Date.parse(String(line.ts)), certain });
  }
  for (const l of lifecycle) if (l.kind === "disposed" && typeof l.session === "string") closed.set(l.session, { kind: "dispose", at: Date.parse(String(l.ts)), certain: true });
  return closed;
}

export interface HeldOptions {
  reason: HeldReason;
  /** The serve-mcp lifecycle file, when not the state-dir default. */
  lifecycleFile?: string;
  /** Sessions this run read back live from the host: not missing. */
  live?: Iterable<string>;
}

/** The held rows for a host, or null when nothing this client saw there is
 *  unaccounted for. Throws when this client's own records are unreadable. */
export function heldRows(dir: string, scopes: string[], opts: HeldOptions): HeldRows | null {
  const host = loadSeen(dir).hosts.find(sameHost(scopes));
  const log = readAttempts(join(dir, ACTION_LOG_FILE));
  const lifecycle = readJsonl(opts.lifecycleFile ?? join(dir, LIFECYCLE_FILE));
  readStateText(join(dir, SPAWN_LEDGER_FILE)); // readSpawnLedger reads an unreadable ledger as empty: throw instead
  const rows = new Map<string, HeldRow>();
  for (const s of host?.sessions ?? []) rows.set(s.uri, { session: s.uri, title: s.title ?? null, archived: s.archived === true, lastSeenAt: host!.listedAt, sources: ["listing"] });
  const listedMs = host ? Date.parse(host.listedAt) : -Infinity;
  // Ledger times carry whole seconds, so "since" is judged to the second.
  const since = Math.floor(listedMs / 1000) * 1000;
  const add = (uri: unknown, scope: unknown, ts: unknown, source: SeenSource): void => {
    const at = Date.parse(String(ts));
    if (typeof uri !== "string" || !uri || typeof scope !== "string" || !scopes.includes(scope) || !(at >= since)) return;
    const row = rows.get(uri) ?? { session: uri, title: null, archived: null, lastSeenAt: new Date(at).toISOString(), sources: [] };
    if (!row.sources.includes(source)) row.sources.push(source);
    if (at > Date.parse(row.lastSeenAt)) row.lastSeenAt = new Date(at).toISOString();
    rows.set(uri, row);
  };
  for (const e of readSpawnLedger(dir).entries) add(e.sessionUri, e.hostSource === "tunnel" && !scopes.includes(e.target) ? `tunnel:${e.host}` : e.target, e.spawnedAt, "spawn-ledger");
  for (const l of log) if (l.phase === "outcome" && l.result === "ok") add(l.session, l.host, l.ts, "action-log");
  for (const l of lifecycle) if (l.kind !== "error" && l.kind !== "closed") add(l.session, l.host, l.ts, "mcp-lifecycle");

  for (const uri of opts.live ?? []) rows.delete(uri);
  const closed = closuresOf(log, lifecycle);
  const listed = new Map((host?.sessions ?? []).map((s) => [s.uri, s]));
  let closedByClient = 0;
  for (const uri of [...rows.keys()]) {
    const c = closed.get(uri);
    if (!c) continue;
    // A listing after the close that still shows the session open: the
    // close did not take, or was undone. A verified dispose is final.
    const after = listedMs > c.at ? listed.get(uri) : undefined;
    const reopened = after !== undefined && (c.kind === "archive" ? !after.archived : !c.certain);
    if (!reopened) { rows.delete(uri); closedByClient++; }
  }
  return rows.size ? { reason: opts.reason, lastListedAt: host?.listedAt ?? null, closedByClient, rows: [...rows.values()] } : null;
}

/** What a listing verb adds to its result: nothing on a good listing or a
 *  genuinely empty host. */
export interface HeldReport { heldRows?: HeldRows; heldRowsError?: string }

/** The one entry point for listing verbs. A non-empty catalogue is
 *  recorded; an empty or failed one (null) is checked against the record.
 *  Trouble with this client's own files never fails the read. */
export function checkCatalogue(dir: string, scopes: string[], catalog: CatalogEntry[] | null, listedAt: Date, warn: (s: string) => void, opts: Omit<HeldOptions, "reason"> = {}): HeldReport {
  const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  if (catalog?.length) {
    try { recordListing(dir, scopes, catalog, listedAt); }
    catch (e) { warn(`warning: could not record this listing in ${PREVIOUSLY_SEEN_FILE} (${why(e)}); a later empty listing will be checked against an older record`); }
    return {};
  }
  try {
    const held = heldRows(dir, scopes, { ...opts, reason: catalog === null ? "listing-failed" : "empty-listing" });
    return held ? { heldRows: held } : {};
  } catch (e) {
    const heldRowsError = `this client's own records are unreadable (${why(e)}); whether sessions are missing from this host is unknown`;
    warn(`warning: ${heldRowsError}`);
    return { heldRowsError };
  }
}

/** The human view: a headline, then one line per held row. */
export function formatHeldRows(h: HeldRows): string[] {
  const n = `${h.rows.length} session${h.rows.length === 1 ? "" : "s"}`;
  const listed = h.lastListedAt ? `last non-empty listing ${h.lastListedAt}` : "no earlier listing recorded";
  const head = h.reason === "empty-listing"
    ? `HELD ROWS: the host listed nothing, but this client saw ${n} here that it did not close (${listed}). The host may have lost its catalogue; do not read this as "no sessions".`
    : `HELD ROWS: the host's listing failed; this client saw ${n} here that it did not close (${listed}). Whether they still exist is unknown.`;
  return [head, ...h.rows.map((r) => `held ${r.session} lastSeen=${r.lastSeenAt}${r.archived ? " ARCHIVED" : ""} from=${r.sources.join("+")} title=${JSON.stringify(r.title ?? "")}`)];
}
