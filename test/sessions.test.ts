/** Composed session status + blocked view: the pure composition (session
 *  status + open gates + turn timestamps), the answerer derivation table,
 *  first-seen persistence across CLI runs, enumeration merge (host listing
 *  + spawn ledger, de-duplicated, ledger-only flagged), and `sessions` /
 *  `sessions --blocked` / `sessions --session` end-to-end against a fake
 *  host (local WebSocketServer, direct mode, as in
 *  spawn-build-registration.test.ts). */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { main } from "../src/cli.js";
import { TOKEN_ENV } from "../src/direct.js";
import { SPAWN_LEDGER_FILE } from "../src/build-registry.js";
import {
  ANSWERER_BY_KIND, ANSWERER_FALLBACK, STATUS_TRACKING_FILE, composeStatus, deriveAnswerer, formatDwell, lastTurnAtOf, loadTracking,
  mergeEnumeration, saveTracking, trackingKey, type Observation, type TrackedSession,
} from "../src/session-status.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-sessions-"));
delete process.env[TOKEN_ENV];
after(() => rmSync(ROOT_TMP, { recursive: true, force: true }));

// ---- pure composition ----------------------------------------------------

const T0 = new Date("2026-12-10T12:00:00.000Z");
const at = (secs: number) => new Date(T0.getTime() + secs * 1000);
const obsOf = (o: Partial<Observation>): Observation => ({ status: "idle", lifecycle: null, title: null, activeTurn: null, lastTurn: null, gates: [], ...o });

test("composeStatus assembles status + active turn + gate + turn times into one result", () => {
  const { composed } = composeStatus(obsOf({
    status: "input_needed",
    activeTurn: { id: "turn-7", startedAt: "2026-12-10T11:58:00.000Z" },
    lastTurn: { startedAt: "2026-12-10T11:50:00.000Z", duration: 30_000 },
    gates: [{ kind: "tool-confirmation", id: "tc-1", turnId: "turn-7" }],
  }), undefined, T0);
  assert.deepEqual(composed, {
    status: "input_needed", lifecycle: null, activeTurnId: "turn-7",
    waiting: { kind: "tool-confirmation", gateId: "tc-1", since: T0.toISOString(), sinceSource: "first-seen", turnId: "turn-7", answerer: "attend", answererBasis: "kind", pendingGates: 1 },
    statusSince: T0.toISOString(), statusSinceSource: "first-seen",
    lastTurnAt: "2026-12-10T11:58:00.000Z",
  });
});

test("composeStatus: waiting is null when no gate is open (settled input_needed included)", () => {
  const settled = composeStatus(obsOf({ status: "input_needed", lastTurn: { startedAt: "2026-12-10T11:00:00.000Z", duration: 120_000 } }), undefined, T0).composed;
  assert.equal(settled.waiting, null);
  assert.equal(settled.activeTurnId, null);
  // Settled: statusSince comes from turn history (end of the last turn).
  assert.equal(settled.statusSince, "2026-12-10T11:02:00.000Z");
  assert.equal(settled.statusSinceSource, "turn");
  const running = composeStatus(obsOf({ status: "in_progress", activeTurn: { id: "t", startedAt: "2026-12-10T11:59:00.000Z" } }), undefined, T0).composed;
  assert.equal(running.waiting, null);
  assert.equal(running.statusSince, "2026-12-10T11:59:00.000Z");
  assert.equal(running.statusSinceSource, "turn");
});

test("answerer derivation by kind (table-driven), basis always 'kind'", () => {
  const table: [string, string][] = [
    ["tool-confirmation", "attend"],
    ["input", "human"],
    ["tool-client-execution", "coordinator"],
    ["something-new", "coordinator"],
  ];
  for (const [kind, want] of table) assert.deepEqual(deriveAnswerer(kind), { answerer: want, basis: "kind" }, kind);
  assert.deepEqual(Object.keys(ANSWERER_BY_KIND).sort(), ["input", "tool-confirmation"]);
  assert.equal(ANSWERER_FALLBACK, "coordinator");
  // Inherited object keys are not kinds.
  assert.equal(deriveAnswerer("toString").answerer, "coordinator");
  // input is never attend's.
  const w = composeStatus(obsOf({ status: "input_needed", activeTurn: { id: "t" }, gates: [{ kind: "input", id: "rq", turnId: "t" }] }), undefined, T0).composed.waiting;
  assert.equal(w?.answerer, "human");
});

test("first-seen gate since is stable across polls and a reloaded state (simulated restart); a new gate id resets it", () => {
  const dir = mkdtempSync(join(ROOT_TMP, "track-"));
  const key = trackingKey("ws://h:1", "ahp-session:/a");
  const blocked = obsOf({ status: "input_needed", activeTurn: { id: "t1" }, gates: [{ kind: "tool-confirmation", id: "g1", turnId: "t1" }] });
  const r1 = composeStatus(blocked, loadTracking(dir).sessions[key], at(0));
  saveTracking(dir, { [key]: r1.next }, at(0));
  const r2 = composeStatus(blocked, loadTracking(dir).sessions[key], at(60)); // fresh load = new CLI run
  saveTracking(dir, { [key]: r2.next }, at(60));
  const r3 = composeStatus(blocked, loadTracking(dir).sessions[key], at(600));
  assert.equal(r1.composed.waiting?.since, at(0).toISOString());
  assert.equal(r2.composed.waiting?.since, at(0).toISOString());
  assert.equal(r3.composed.waiting?.since, at(0).toISOString());
  assert.equal(r3.composed.statusSince, at(0).toISOString());
  assert.equal(formatDwell(r3.composed.waiting!.since, at(600)), "10m");
  // State file is 0600 and leaves no temp file behind.
  assert.equal(statSync(join(dir, STATUS_TRACKING_FILE)).mode & 0o777, 0o600);
  // A different gate id (answered, a new one raised) starts its own clock; the old one is dropped.
  const r4 = composeStatus(obsOf({ ...blocked, gates: [{ kind: "tool-confirmation", id: "g2", turnId: "t1" }] }), r3.next, at(700));
  assert.equal(r4.composed.waiting?.since, at(700).toISOString());
  assert.deepEqual(Object.keys(r4.next.gates), ["g2"]);
  // The same id re-raised on another turn is a new gate.
  const r5 = composeStatus(obsOf({ ...blocked, activeTurn: { id: "t2" }, gates: [{ kind: "tool-confirmation", id: "g2", turnId: "t2" }] }), r4.next, at(800));
  assert.equal(r5.composed.waiting?.since, at(800).toISOString());
});

test("waiting reports the longest-open gate and counts the rest", () => {
  const first = composeStatus(obsOf({ status: "input_needed", activeTurn: { id: "t" }, gates: [{ kind: "tool-confirmation", id: "old", turnId: "t" }] }), undefined, at(0));
  const both = composeStatus(obsOf({ status: "input_needed", activeTurn: { id: "t" }, gates: [{ kind: "input", id: "new", turnId: "t" }, { kind: "tool-confirmation", id: "old", turnId: "t" }] }), first.next, at(30));
  assert.equal(both.composed.waiting?.gateId, "old");
  assert.equal(both.composed.waiting?.since, at(0).toISOString());
  assert.equal(both.composed.waiting?.pendingGates, 2);
});

test("statusSince: an observed transition bounds it (first-seen) over an older turn value; first observation prefers turn history", () => {
  const busy = composeStatus(obsOf({ status: "in_progress", activeTurn: { id: "t", startedAt: at(-300).toISOString() } }), undefined, at(0));
  assert.equal(busy.composed.statusSince, at(-300).toISOString());
  // in_progress → input_needed (gate) → in_progress again: the turn start is older than the observed flip.
  const parked = composeStatus(obsOf({ status: "input_needed", activeTurn: { id: "t", startedAt: at(-300).toISOString() }, gates: [{ kind: "input", id: "q", turnId: "t" }] }), busy.next, at(60));
  assert.equal(parked.composed.statusSince, at(60).toISOString());
  assert.equal(parked.composed.statusSinceSource, "first-seen");
  const resumed = composeStatus(obsOf({ status: "in_progress", activeTurn: { id: "t", startedAt: at(-300).toISOString() } }), parked.next, at(120));
  assert.equal(resumed.composed.statusSince, at(120).toISOString());
  assert.equal(resumed.composed.statusSinceSource, "first-seen");
  // No timestamps anywhere: first-seen; lastTurnAt null.
  const bare = composeStatus(obsOf({ status: "idle" }), undefined, at(0)).composed;
  assert.deepEqual([bare.statusSince, bare.statusSinceSource, bare.lastTurnAt], [at(0).toISOString(), "first-seen", null]);
  assert.equal(lastTurnAtOf({ activeTurn: null, lastTurn: { startedAt: at(0).toISOString() } }), at(0).toISOString());
});

test("saveTracking merges with entries another run saved and drops entries unseen for 30 days", () => {
  const dir = mkdtempSync(join(ROOT_TMP, "track-merge-"));
  const entry = (lastSeen: Date): TrackedSession => ({ status: "idle", statusFirstSeen: lastSeen.toISOString(), transitioned: false, gates: {}, lastSeen: lastSeen.toISOString() });
  saveTracking(dir, { a: entry(at(0)), stale: entry(at(-31 * 86400)) }, at(0));
  assert.deepEqual(Object.keys(loadTracking(dir).sessions).sort(), ["a"]);
  saveTracking(dir, { b: entry(at(10)) }, at(10));
  assert.deepEqual(Object.keys(loadTracking(dir).sessions).sort(), ["a", "b"]);
  // A torn file reads as empty, never an error.
  writeFileSync(join(dir, STATUS_TRACKING_FILE), "{not json");
  assert.deepEqual(loadTracking(dir).sessions, {});
});

test("mergeEnumeration: listing + ledger de-duplicated by URI; ledger-only when the host cannot list", () => {
  const ledger = [
    { sessionUri: "ahp-session:/both", build: { name: "b", record: "/r/b.json" }, spawnedAt: "x", command: "spawn" },
    { sessionUri: "ahp-session:/adhoc", build: null, spawnedAt: "y", command: "spawn-send" },
    { sessionUri: "ahp-session:/both", build: { name: "b2", record: "/r/b2.json" }, spawnedAt: "z", command: "spawn" },
  ];
  const listed = [{ uri: "ahp-session:/both", title: "Both", isArchived: false }, { uri: "ahp-session:/listed", title: "L", isArchived: false }, { uri: "ahp-session:/listed", title: "dup", isArchived: false }];
  const m = mergeEnumeration(listed, ledger);
  assert.equal(m.mode, "listed+ledger");
  assert.deepEqual(m.sessions.map((s) => [s.uri, s.sources.join("+")]), [["ahp-session:/both", "listed+ledger"], ["ahp-session:/listed", "listed"], ["ahp-session:/adhoc", "ledger"]]);
  assert.equal(m.sessions[0].ledger?.build?.name, "b2"); // latest ledger line wins
  assert.equal(m.sessions[2].ledger?.build, null);
  const lo = mergeEnumeration(null, ledger);
  assert.equal(lo.mode, "ledger-only");
  assert.deepEqual(lo.sessions.map((s) => s.uri), ["ahp-session:/both", "ahp-session:/adhoc"]);
});

// ---- end to end against a fake host --------------------------------------

const TOKEN = "sessions-token-4417";
const IDLE = 1, INPUT = 24, ARCHIVED = 64;
const states = new Map<string, unknown>();
const listedUris: string[] = [];
let listFails = false;
const frames: string[] = [];

function addSession(uri: string, status: number, chat: Record<string, unknown> | null, listed: boolean, title = ""): void {
  const chatUri = `ahp-chat:/${uri.split("/").pop()}`;
  states.set(uri, { resource: uri, provider: "copilotcli", title, status, lifecycle: "ready", activeClients: [], chats: chat ? [{ resource: chatUri }] : [], ...(chat ? { defaultChat: chatUri } : {}), customizations: [] });
  if (chat) states.set(chatUri, { resource: chatUri, turns: [], ...chat });
  if (listed) listedUris.push(uri);
}
const toolGate = (turnId: string, id: string) => ({ activeTurn: { id: turnId, startedAt: "2026-12-10T11:00:00.000Z", message: {}, responseParts: [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: id, toolName: "bash", displayName: "Bash" } }], usage: undefined } });
const inputGate = (turnId: string, id: string) => ({ activeTurn: { id: turnId, startedAt: "2026-12-10T11:05:00.000Z", message: {}, responseParts: [{ kind: "inputRequest", request: { id, questions: [] } }], usage: undefined } });

const S = {
  tool: "ahp-session:/blocked-tool",
  adhoc: "ahp-session:/adhoc-input",
  idle: "ahp-session:/idle-built",
  settled: "ahp-session:/settled",
  archived: "ahp-session:/archived",
  gone: "ahp-session:/gone",
  otherHost: "ahp-session:/other-host",
};
addSession(S.tool, INPUT, toolGate("turn-a", "tc-1"), true, "Tool gate");
addSession(S.adhoc, INPUT, inputGate("turn-b", "rq-1"), false); // ad-hoc spawn: not in the listing, only in the ledger
addSession(S.idle, IDLE, { turns: [{ id: "t0", startedAt: "2026-12-10T10:00:00.000Z", duration: 60_000, message: {}, responseParts: [], usage: undefined, state: "complete" }] }, true, "Idle build");
addSession(S.settled, INPUT, { turns: [{ id: "t1", startedAt: "2026-12-10T09:00:00.000Z", duration: 5_000, message: {}, responseParts: [], usage: undefined, state: "complete" }] }, true, "Settled");
addSession(S.archived, IDLE | ARCHIVED, toolGate("turn-z", "tc-z"), true, "Archived");

let wss: WebSocketServer; let port = 0;
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => cb(info.req.headers.authorization === `Bearer ${TOKEN}`, 401),
  });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string } };
      const ch = f.params?.channel ?? "";
      if (f.method && f.method !== "initialize") frames.push(f.method);
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "listSessions":
          if (listFails) return ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, error: { code: -32601, message: "Method not found" } }));
          return reply(f.id, { items: listedUris.map((u) => { const s = states.get(u) as { title: string; status: number }; return { resource: u, provider: "copilotcli", title: s.title, status: s.status, createdAt: "2026-12-10T08:00:00.000Z", modifiedAt: "2026-12-10T12:00:00.000Z" }; }) });
        case "subscribe": {
          const state = states.get(ch);
          return reply(f.id, state ? { snapshot: { state, serverSeq: 1 } } : {});
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => wss.close());

let n = 0;
const TOKEN_FILE = (() => { const p = join(ROOT_TMP, "token"); writeFileSync(p, `${TOKEN}\n`); return p; })();
const D = () => ["--url", `ws://127.0.0.1:${port}`, "--token-file", TOKEN_FILE];

/** A fresh state dir whose spawn ledger holds the given lines. */
function home(ledger: Record<string, unknown>[]): string {
  const h = join(ROOT_TMP, `home-${++n}`);
  mkdirSync(h, { mode: 0o700 });
  if (ledger.length) writeFileSync(join(h, SPAWN_LEDGER_FILE), ledger.map((l) => JSON.stringify(l)).join("\n") + "\n", { mode: 0o600 });
  return h;
}
const ledgerLine = (sessionUri: string, build: { name: string; record: string } | null, target = `ws://127.0.0.1:${port}/`) =>
  ({ sessionUri, build, host: "box", hostSource: "hostname", target, command: "spawn", spawnedAt: "2026-12-10T08:00:00-08:00" });
const standardLedger = () => [
  ledgerLine(S.adhoc, null),
  ledgerLine(S.idle, { name: "idle-build", record: "/builds/idle-build.json" }),
  ledgerLine(S.gone, null),
  ledgerLine(S.otherHost, null, "tunnel:some-other-tunnel"),
];

interface Run { exitCode: number | undefined; out: string; err: string; frames: string[] }
async function run(h: string, argv: string[]): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  const start = frames.length;
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const priorHome = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = h;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), frames: frames.slice(start) };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome;
  }
}
const jsonOf = (r: Run) => JSON.parse(r.out) as Record<string, any>;

test("sessions --blocked: one call, includes the build:null ledger spawn, excludes unblocked sessions; rows carry waiting + statusSince + lastTurnAt", async () => {
  listFails = false;
  const h = home(standardLedger());
  const r = await run(h, ["sessions", ...D(), "--blocked", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const j = jsonOf(r);
  assert.equal(j.enumeration.mode, "listed+ledger");
  assert.equal(j.enumeration.archivedSkipped, 1);
  assert.deepEqual(j.blocked.map((b: any) => b.uri).sort(), [S.adhoc, S.tool].sort());
  const adhoc = j.blocked.find((b: any) => b.uri === S.adhoc);
  assert.deepEqual(adhoc.sources, ["ledger"]);
  assert.equal(adhoc.ledger.build, null);
  assert.equal(adhoc.waiting.kind, "input");
  assert.equal(adhoc.waiting.gateId, "rq-1");
  assert.equal(adhoc.waiting.answerer, "human");
  assert.equal(adhoc.waiting.turnId, "turn-b");
  assert.equal(adhoc.waiting.sinceSource, "first-seen");
  assert.equal(adhoc.lastTurnAt, "2026-12-10T11:05:00.000Z");
  assert.ok(typeof adhoc.statusSince === "string");
  const tool = j.blocked.find((b: any) => b.uri === S.tool);
  assert.equal(tool.waiting.answerer, "attend");
  assert.equal(tool.ledger, null);
  assert.equal(tool.title, "Tool gate");
  // Read tier only.
  assert.deepEqual([...new Set(r.frames)].sort(), ["listSessions", "subscribe", "unsubscribe"]);
  // Human form: one line per blocked session with dwell.
  const hr = await run(h, ["sessions", ...D(), "--blocked"]);
  const lines = hr.out.split("\n").filter((l) => l.includes(" blocked "));
  assert.equal(lines.length, 2);
  for (const l of lines) assert.match(l, /dwell=\d+s \(first-seen\) .*answerer=(attend|human)/);
  assert.match(hr.out, /enumeration=listed\+ledger sessions=5 blocked=2/);
});

test("sessions: listing + ledger merged without duplicates; other-host ledger lines excluded; gone sessions reported unreadable", async () => {
  listFails = false;
  const h = home(standardLedger());
  const j = jsonOf(await run(h, ["sessions", ...D(), "--json"]));
  const uris = j.sessions.map((s: any) => s.uri);
  assert.equal(new Set(uris).size, uris.length);
  assert.deepEqual(uris, [S.tool, S.idle, S.settled, S.adhoc, S.gone]);
  assert.ok(!uris.includes(S.otherHost));
  assert.ok(!uris.includes(S.archived));
  const idle = j.sessions.find((s: any) => s.uri === S.idle);
  assert.deepEqual(idle.sources, ["listed", "ledger"]);
  assert.equal(idle.ledger.build.name, "idle-build");
  assert.equal(idle.status, "idle");
  assert.equal(idle.waiting, null);
  assert.equal(idle.lastTurnAt, "2026-12-10T10:01:00.000Z");
  assert.equal(idle.statusSince, "2026-12-10T10:01:00.000Z");
  assert.equal(idle.statusSinceSource, "turn");
  const settled = j.sessions.find((s: any) => s.uri === S.settled);
  assert.equal(settled.status, "input_needed");
  assert.equal(settled.waiting, null); // settled, not parked
  const gone = j.sessions.find((s: any) => s.uri === S.gone);
  assert.match(gone.readError, /no session snapshot/);
  assert.equal(gone.status, null);
  assert.deepEqual(j.enumeration, { mode: "listed+ledger", listed: 4, ledger: 3, archivedSkipped: 1 });
});

test("sessions: ledger-only enumeration is flagged in --json and as a human line", async () => {
  listFails = true;
  try {
    const h = home(standardLedger());
    const j = jsonOf(await run(h, ["sessions", ...D(), "--json"]));
    assert.equal(j.enumeration.mode, "ledger-only");
    assert.equal(j.enumeration.listed, null);
    assert.match(j.enumeration.limit, /ledger-only.*Method not found/);
    assert.deepEqual(j.sessions.map((s: any) => s.uri), [S.adhoc, S.idle, S.gone]);
    const b = jsonOf(await run(h, ["sessions", ...D(), "--blocked", "--json"]));
    assert.deepEqual(b.blocked.map((s: any) => s.uri), [S.adhoc]);
    const hr = await run(h, ["sessions", ...D()]);
    assert.match(hr.out, /enumeration=ledger-only/);
    assert.match(hr.out, /^limit: ledger-only: /m);
  } finally { listFails = false; }
});

test("first-seen since persists across CLI runs (state reloaded from the state dir) and is stable across polls", async () => {
  listFails = false;
  const h = home([ledgerLine(S.adhoc, null)]);
  const sinceOf = async () => jsonOf(await run(h, ["sessions", ...D(), "--blocked", "--json"])).blocked.find((b: any) => b.uri === S.adhoc).waiting.since as string;
  const first = await sinceOf();
  const tracked = JSON.parse(readFileSync(join(h, STATUS_TRACKING_FILE), "utf8"));
  assert.equal(tracked.sessions[trackingKey(`ws://127.0.0.1:${port}`, S.adhoc)].gates["rq-1"].firstSeen, first);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(await sinceOf(), first);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(await sinceOf(), first);
  // The per-session read shares the same tracked fact.
  const one = jsonOf(await run(h, ["sessions", ...D(), "--session", S.adhoc, "--json"]));
  assert.equal(one.session.waiting.since, first);
  assert.equal(one.session.ledger.build, null);
  // A fresh state dir has no memory: the clock restarts (the documented limit).
  const fresh = home([ledgerLine(S.adhoc, null)]);
  const other = jsonOf(await run(fresh, ["sessions", ...D(), "--session", S.adhoc, "--json"])).session.waiting.since;
  assert.ok(Date.parse(other) > Date.parse(first));
});

test("sessions --session: one composed read; a missing session is host-error; usage errors before any I/O", async () => {
  listFails = false;
  const h = home([]);
  const r = await run(h, ["sessions", ...D(), "--session", S.tool, "--json"]);
  const j = jsonOf(r);
  assert.equal(j.session.uri, S.tool);
  assert.equal(j.session.waiting.gateId, "tc-1");
  assert.equal(j.session.activeTurnId, "turn-a");
  assert.ok(!r.frames.includes("listSessions"));
  const gone = await run(h, ["sessions", ...D(), "--session", S.gone, "--json"]);
  assert.equal(gone.exitCode, 1);
  assert.equal(jsonOf(gone).error, "host-error");
  for (const argv of [["sessions", "--json"], ["sessions", ...D(), "--blocked", "--session", S.tool, "--json"]]) {
    const u = await run(h, argv);
    assert.equal(jsonOf(u).error, "usage");
    assert.equal(u.frames.length, 0);
  }
});
