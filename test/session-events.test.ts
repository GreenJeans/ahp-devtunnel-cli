/** Session event surface: the facts → events mapping (pure), all-chats gate
 *  collection and answer routing, the event stream against a fake host
 *  (push, sweep, drop + gap), and the host-only state read.
 *
 *  Fake host: an in-process WebSocketServer (direct mode, Bearer) over a
 *  mutable `world` of session / chat states. `touch(uri)` pushes the root
 *  `sessionSummaryChanged` notification a real host sends. */
import { test, before, after } from "node:test"; import assert from "node:assert/strict";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { openDirectTransport } from "../src/direct-transport.js";
import { parseDirectUrl, TOKEN_ENV } from "../src/direct.js";
import { Secret } from "../src/github-device-auth.js";
import { dispatchAnswer, planAnswer, type AnswerPayload } from "../src/gates.js";
import { fetchPendingGates } from "../src/read.js";
import { waitForGate } from "../src/wait.js";
import { observeSession } from "../src/session-status.js";
import { chatUrisOf } from "../src/session-chats.js";
import { diffFacts, factsFromRead, factsFromSummary, readSessionFacts, runEventStream, type SessionFacts, type StreamLine } from "../src/session-events.js";
import { readState, stateRowOf } from "../src/state-read.js";
import type { WriteGate } from "../src/capability.js";

delete process.env[TOKEN_ENV];
const TOKEN = "events-token-5521";
const IDLE = 1, BUSY = 8, INPUT = 24, ARCHIVED = 64;

// ---- pure mapping ----------------------------------------------------------

const base = (o: Partial<SessionFacts> = {}): SessionFacts => ({ uri: "ahp-session:/s", title: "t", archived: false, activity: "idle", modifiedAt: null, activeTurns: [], lastTurn: null, inputNeeded: [], basis: "read", ...o });
const T0 = "2026-12-17T16:00:00.000Z";
const mapOpts = { ts: T0, via: "push" as const };
const kinds = (ev: { kind: string }[]) => ev.map((e) => e.kind);

test("mapping: created, then turn-started on the default chat", () => {
  assert.deepEqual(kinds(diffFacts(undefined, base(), { ...mapOpts, fresh: true })), ["created"]);
  const ev = diffFacts(base(), base({ activity: "in_progress", activeTurns: [{ chat: "ahp-chat:/c", turnId: "t1", startedAt: "2026-12-17T16:00:01.000Z", isDefaultChat: true, chatOrigin: "user" }] }), mapOpts);
  assert.deepEqual(kinds(ev), ["turn-started"]);
  assert.equal(ev[0].turn, "t1"); assert.equal(ev[0].chat, "ahp-chat:/c"); assert.equal(ev[0].hostTs, "2026-12-17T16:00:01.000Z"); assert.equal(ev[0].turnsInFlight, 1); assert.equal(ev[0].ts, T0);
});

test("mapping: turn-completed carries the outcome from the retained turn and terminal=true when no turn is left", () => {
  const running = base({ activity: "in_progress", activeTurns: [{ chat: "c", turnId: "t1", startedAt: T0, isDefaultChat: true, chatOrigin: null }] });
  const done = base({ lastTurn: { chat: "c", id: "t1", state: "complete", startedAt: T0, duration: 4200 } });
  const ev = diffFacts(running, done, mapOpts);
  assert.deepEqual(kinds(ev), ["turn-completed"]);
  assert.deepEqual({ outcome: ev[0].outcome, terminal: ev[0].terminal, turnsInFlight: ev[0].turnsInFlight, durationMs: ev[0].durationMs }, { outcome: "complete", terminal: true, turnsInFlight: 0, durationMs: 4200 });
});

test("mapping: a subagent chat finishing while the main turn continues is turn-completed with terminal=false", () => {
  const prev = base({ activity: "in_progress", activeTurns: [
    { chat: "main", turnId: "m1", startedAt: T0, isDefaultChat: true, chatOrigin: "user" },
    { chat: "sub", turnId: "s1", startedAt: T0, isDefaultChat: false, chatOrigin: "tool" }] });
  const next = base({ activity: "in_progress", activeTurns: [{ chat: "main", turnId: "m1", startedAt: T0, isDefaultChat: true, chatOrigin: "user" }] });
  const ev = diffFacts(prev, next, mapOpts);
  assert.deepEqual(kinds(ev), ["turn-completed"]);
  assert.equal(ev[0].chat, "sub"); assert.equal(ev[0].defaultChat, false); assert.equal(ev[0].terminal, false); assert.equal(ev[0].turnsInFlight, 1); assert.equal(ev[0].chatOrigin, "tool");
});

test("mapping: a subagent chat's turn outcome comes from that chat's own retained turn", () => {
  const prev = base({ activity: "in_progress", activeTurns: [
    { chat: "main", turnId: "m1", startedAt: T0, isDefaultChat: true, chatOrigin: "user" },
    { chat: "sub", turnId: "s1", startedAt: T0, isDefaultChat: false, chatOrigin: "tool" }] });
  const next = base({ activity: "in_progress", activeTurns: [{ chat: "main", turnId: "m1", startedAt: T0, isDefaultChat: true, chatOrigin: "user" }],
    lastTurns: [{ chat: "sub", id: "s1", state: "complete", startedAt: T0, duration: 5 }] });
  assert.equal(diffFacts(prev, next, mapOpts)[0].outcome, "complete");
});

test("mapping: input-needed / input-cleared aggregate every chat and name the chat to answer on", () => {
  const sub = { id: "in-1", chat: "ahp-chat:/sub", inputKind: "toolConfirmation", turnId: "s1", gateId: "tc-9", blocking: true };
  const needed = diffFacts(base({ activity: "in_progress" }), base({ activity: "input_needed", inputNeeded: [sub] }), mapOpts);
  assert.deepEqual(kinds(needed), ["input-needed"]);
  assert.deepEqual({ chat: needed[0].chat, gate: needed[0].gate, input: needed[0].input, inputKind: needed[0].inputKind, waiting: needed[0].waiting }, { chat: "ahp-chat:/sub", gate: "tc-9", input: "in-1", inputKind: "toolConfirmation", waiting: 1 });
  const cleared = diffFacts(base({ activity: "input_needed", inputNeeded: [sub] }), base({ activity: "in_progress" }), mapOpts);
  assert.deepEqual(kinds(cleared), ["input-cleared"]); assert.equal(cleared[0].chat, "ahp-chat:/sub"); assert.equal(cleared[0].waiting, 0);
  // Client-execution entries are delegated work, not a prompt: no input event.
  const ce = { ...sub, id: "ce-1", inputKind: "toolClientExecution", blocking: false };
  assert.deepEqual(diffFacts(base(), base({ inputNeeded: [ce] }), mapOpts), []);
});

test("mapping: archived, unarchived, title-changed, error, closed", () => {
  assert.deepEqual(kinds(diffFacts(base(), base({ archived: true }), mapOpts)), ["archived"]);
  assert.deepEqual(kinds(diffFacts(base({ archived: true }), base(), mapOpts)), ["unarchived"]);
  const t = diffFacts(base({ title: "a" }), base({ title: "b" }), mapOpts);
  assert.deepEqual([kinds(t), t[0].title, t[0].previous], [["title-changed"], "b", "a"]);
  assert.deepEqual(kinds(diffFacts(base(), base({ activity: "error" }), mapOpts)), ["error"]);
});

test("mapping: baseline snapshot only for sessions in motion; an idle one is no news", () => {
  assert.deepEqual(diffFacts(undefined, base(), mapOpts), []);
  const ev = diffFacts(undefined, base({ activity: "in_progress", activeTurns: [{ chat: "c", turnId: "t", startedAt: T0, isDefaultChat: true, chatOrigin: null }] }), { ...mapOpts, via: "baseline" });
  assert.deepEqual(kinds(ev), ["snapshot"]); assert.equal(ev[0].turnsInFlight, 1);
});

test("mapping: a whole turn between two reads is reported as inferred start+complete, never silently dropped", () => {
  const next = base({ lastTurn: { chat: "c", id: "t9", state: "complete", startedAt: "2026-12-17T16:00:02.000Z", duration: 100 } });
  const ev = diffFacts(base(), next, mapOpts);
  assert.deepEqual(kinds(ev), ["turn-started", "turn-completed"]);
  assert.ok(ev.every((e) => e.inferred === true));
  // A summary-basis prior (idle at baseline) infers only a turn that started after the stream did.
  const sumPrev = base({ basis: "summary" });
  assert.deepEqual(diffFacts(sumPrev, next, { ...mapOpts, since: "2026-12-17T16:30:00.000Z" }), []);
  assert.deepEqual(kinds(diffFacts(sumPrev, next, { ...mapOpts, since: "2026-12-17T15:00:00.000Z" })), ["turn-started", "turn-completed"]);
});

test("facts: built from session + chats; the host aggregate (inputNeeded) rides through", () => {
  const f = factsFromRead("ahp-session:/s", { title: "x", status: INPUT as never, inputNeeded: [{ id: "i", chat: "ahp-chat:/sub", kind: "toolConfirmation", turnId: "t", toolCall: { toolCallId: "tc-1" } } as never] },
    [{ uri: "ahp-chat:/main", isDefault: true, title: null, origin: null, activeTurnId: "t", activeTurnStartedAt: T0, lastTurn: null, gates: [] }]);
  assert.equal(f.activity, "input_needed"); assert.equal(f.inputNeeded[0].gateId, "tc-1"); assert.equal(f.activeTurns[0].isDefaultChat, true);
  assert.equal(factsFromSummary({ resource: "ahp-session:/a", title: "a", status: (IDLE | ARCHIVED) as never, modifiedAt: T0 }).archived, true);
});

// ---- fake host --------------------------------------------------------------

const S_MAIN = "ahp-session:/aaaaaaaa-0000-4000-8000-000000000001"; // default chat + a subagent chat
const C_MAIN = "ahp-chat:/main", C_SUB = "ahp-chat:/sub";
const S_PLAIN = "ahp-session:/aaaaaaaa-0000-4000-8000-000000000002";
const C_PLAIN = "ahp-chat:/plain";
const S_ARCH = "ahp-session:/aaaaaaaa-0000-4000-8000-000000000003";
const C_ARCH = "ahp-chat:/arch";

const toolGate = (id: string, turn = "sub-turn") => ({ id: turn, startedAt: "2026-12-17T16:00:05.000Z", message: {}, usage: undefined, responseParts: [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: id, toolName: "bash", displayName: "Bash", toolInput: "touch x", options: [{ id: "allow-once", label: "Allow once", kind: "approve" }, { id: "deny-once", label: "Deny", kind: "deny" }] } }] });
const runningTurn = (id: string) => ({ id, startedAt: "2026-12-17T16:00:01.000Z", message: {}, usage: undefined, responseParts: [] });

type World = Record<string, any>;
let world: World = {};
const listed = new Set<string>();
const listTitleOverride = new Map<string, string>(); // uri → title shown in listSessions only (a lagging summary)
const catalogOverride = new Map<string, number>(); // uri → status bits shown in listSessions only
const dispatched: { channel: string; action: Record<string, any> }[] = [];
function resetWorld(): void {
  world = {}; listed.clear(); catalogOverride.clear(); listTitleOverride.clear(); dispatched.length = 0;
  const addSession = (uri: string, chat: string, status: number, chats: { resource: string; title: string; origin?: unknown }[], chatStates: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    world[uri] = { resource: uri, provider: "p", title: `T ${uri.slice(-1)}`, status, lifecycle: "ready", activeClients: [], chats, defaultChat: chat, customizations: [], ...extra };
    for (const [c, st] of Object.entries(chatStates)) world[c] = { resource: c, title: c, status: IDLE, turns: [], ...(st as object) };
    listed.add(uri);
  };
  addSession(S_MAIN, C_MAIN, BUSY, [{ resource: C_MAIN, title: "main" }, { resource: C_SUB, title: "sub", origin: { kind: "tool", chat: C_MAIN, toolCallId: "tool-1" } }], { [C_MAIN]: { activeTurn: runningTurn("main-turn") }, [C_SUB]: { origin: { kind: "tool", chat: C_MAIN, toolCallId: "tool-1" } } });
  addSession(S_PLAIN, C_PLAIN, IDLE, [{ resource: C_PLAIN, title: "plain" }], { [C_PLAIN]: {} });
  addSession(S_ARCH, C_ARCH, IDLE | ARCHIVED, [{ resource: C_ARCH, title: "arch" }], { [C_ARCH]: {} });
}
let wss: WebSocketServer; let port = 0;
const sockets = new Set<WebSocket>();
let answerPing = true;
before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1", verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => cb(info.req.headers.authorization === `Bearer ${TOKEN}`, 401) });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    sockets.add(ws); ws.on("close", () => sockets.delete(ws));
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; action?: Record<string, any>; clientSeq?: number } };
      const ch = f.params?.channel ?? "";
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "ping": if (answerPing) reply(f.id, {}); return;
        case "listSessions": return reply(f.id, { items: [...listed].map((u) => ({ resource: u, provider: "p", title: listTitleOverride.get(u) ?? world[u].title, status: catalogOverride.get(u) ?? world[u].status, createdAt: "2026-12-17T15:00:00.000Z", modifiedAt: "2026-12-17T16:00:00.000Z" })) });
        case "subscribe": { const s = world[ch]; return reply(f.id, s ? { snapshot: { state: structuredClone(s), serverSeq: 1 } } : {}); }
        case "dispatchAction": {
          dispatched.push({ channel: ch, action: f.params!.action! });
          const a = f.params!.action!;
          // Echo the action and clear the gate as a host would.
          const chat = world[ch];
          if (chat?.activeTurn && a.type === "chat/toolCallConfirmed") {
            chat.activeTurn.responseParts = chat.activeTurn.responseParts.map((p: any) => (p.kind === "toolCall" && p.toolCall.toolCallId === a.toolCallId ? { ...p, toolCall: { ...p.toolCall, status: "running" } } : p));
          }
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: ch, action: a, serverSeq: 2, origin: { clientId: "x", clientSeq: f.params!.clientSeq } } }));
          return;
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => wss.close());
const URL_ = () => `ws://127.0.0.1:${port}`;
const connectClient = async (writeGate?: WriteGate): Promise<{ client: AhpClient; close: () => Promise<void> }> => {
  const t = await openDirectTransport(parseDirectUrl(URL_()), { token: new Secret(TOKEN), ...(writeGate ? { writeGate } : {}) });
  const client = new AhpClient(t); client.connect();
  await client.request("initialize", { channel: "ahp-root://", clientId: `test-events-${Math.random()}`, protocolVersions: ["1.0.0"], initialSubscriptions: ["ahp-root://"] } as never);
  return { client, close: async () => { await client.shutdown().catch(() => {}); } };
};
const rootPush = (method: string, params: Record<string, unknown>) => { for (const ws of sockets) ws.send(JSON.stringify({ jsonrpc: "2.0", method, params: { channel: "ahp-root://", ...params } })); };
const touch = (uri: string) => rootPush("root/sessionSummaryChanged", { session: uri, changes: {} });
async function until(pred: () => boolean, ms = 6_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 10)); }
}
/** Park a tool gate on the SUBAGENT chat only; the host aggregates it into inputNeeded. */
function parkSubagentGate(): void {
  world[C_SUB].activeTurn = toolGate("tc-sub");
  world[S_MAIN].status = INPUT;
  world[S_MAIN].inputNeeded = [{ id: `${C_SUB}#tc-sub`, chat: C_SUB, kind: "toolConfirmation", turnId: "sub-turn", toolCall: { toolCallId: "tc-sub" } }];
}

// ---- all-chats gate collection (widened gates) -------------------------------

test("gates: a gate parked on a subagent chat is enumerated, carries its chat URI, and the default chat shows none", async () => {
  resetWorld(); parkSubagentGate();
  const { client, close } = await connectClient();
  try {
    assert.deepEqual(chatUrisOf(world[S_MAIN]), [C_MAIN, C_SUB]);
    const r = await fetchPendingGates(client, S_MAIN);
    assert.equal(r.chatUri, C_MAIN); assert.equal(r.activeTurnId, "main-turn");
    assert.equal(r.gates.length, 1);
    assert.deepEqual({ kind: r.gates[0].kind, id: r.gates[0].id, chat: r.gates[0].chat }, { kind: "tool-confirmation", id: "tc-sub", chat: C_SUB });
    assert.deepEqual(r.chats.map((c) => [c.chat, c.gates, c.origin]), [[C_MAIN, 0, null], [C_SUB, 1, "tool"]]);
    // attend / sessions --blocked read through observeSession: same widening.
    const obs = await observeSession(client, S_MAIN);
    assert.deepEqual(obs.gates.map((g) => g.id), ["tc-sub"]);
    // wait --until gate sees it too.
    const w = await waitForGate(client, S_MAIN, { timeoutMs: 1000 });
    assert.equal(w.reached, true); assert.equal(w.gates[0].chat, C_SUB);
  } finally { await close(); }
});

test("answer: the gate is found on the subagent chat and the action is dispatched to THAT chat", async () => {
  resetWorld(); parkSubagentGate();
  const wg: WriteGate = { enabled: false, channels: new Set() };
  const { client, close } = await connectClient(wg);
  try {
    const payload: AnswerPayload = { kind: "tool-confirmation", approve: true, option: "allow-once" };
    const planned = await planAnswer(client, { sessionUri: S_MAIN, gateId: "tc-sub", payload });
    assert.equal(planned.plan.chatUri, C_SUB);
    wg.enabled = true; wg.channels.add(planned.plan.chatUri);
    const r = await dispatchAnswer(client, planned, 3000);
    assert.equal(r.verified, true);
    assert.equal(dispatched.length, 1);
    assert.deepEqual({ channel: dispatched[0].channel, type: dispatched[0].action.type, toolCallId: dispatched[0].action.toolCallId, turnId: dispatched[0].action.turnId }, { channel: C_SUB, type: "chat/toolCallConfirmed", toolCallId: "tc-sub", turnId: "sub-turn" });
    await planned.chatTracker.close(); await planned.sessionTracker.close();
    // --chat restricts the lookup: the default chat has no such gate.
    await assert.rejects(() => planAnswer(client, { sessionUri: S_MAIN, gateId: "tc-sub", payload, chat: C_MAIN }), /no open tool-confirmation gate tc-sub/);
  } finally { await close(); }
});

// ---- state read ---------------------------------------------------------------

test("state: turn in flight and waiting come from the host across chats; archived is host truth and is counted live", async () => {
  resetWorld(); parkSubagentGate();
  const { client, close } = await connectClient();
  try {
    const r = await readState(client, { includeArchived: true, now: new Date("2026-12-17T16:10:00.000Z") });
    const m = r.rows.find((x) => x.session === S_MAIN)!;
    assert.equal(m.turnInFlight, true); assert.equal(m.turnsInFlight[0].turn, "main-turn");
    assert.equal(m.waiting.count, 1); assert.equal(m.waiting.inputs[0].chat, C_SUB); assert.equal(m.waiting.gatesOpenOnChats[0].chat, C_SUB);
    assert.equal(m.lastEvent.kind, "input-needed");
    const p = r.rows.find((x) => x.session === S_PLAIN)!;
    assert.equal(p.turnInFlight, false); assert.equal(p.terminal.archived, false);
    assert.deepEqual({ listed: r.counts.listed, archived: r.counts.archived, inMotion: r.counts.inMotion, waiting: r.counts.waiting }, { listed: 3, archived: 1, inMotion: 1, waiting: 1 });
    // Archive another session on the host: the very next read moves the count.
    world[S_PLAIN].status = IDLE | ARCHIVED;
    const r2 = await readState(client, { includeArchived: true });
    assert.equal(r2.counts.archived, 2);
    assert.equal(r2.rows.find((x) => x.session === S_PLAIN)!.terminal.archived, true);
    // --now: only what is moving or waiting.
    const now = await readState(client, { nowOnly: true });
    assert.deepEqual(now.rows.map((x) => x.session), [S_MAIN]);
  } finally { await close(); }
});

test("state: a catalog that disagrees with the session channel about archived is flagged, not papered over", async () => {
  resetWorld();
  catalogOverride.set(S_PLAIN, IDLE | ARCHIVED); // catalog says archived; the channel says not
  const { client, close } = await connectClient();
  try {
    const r = await readState(client, { session: S_PLAIN });
    assert.equal(r.rows[0].terminal.archived, false); assert.equal(r.rows[0].terminal.archivedSource, "session");
    assert.equal(r.rows[0].terminal.catalogArchived, true); assert.equal(r.rows[0].terminal.disagree, true);
    assert.equal(r.counts.archivedDisagree, 0 + 1);
    // A session the host does not know: closed, with the read error, not a guess.
    const gone = await readState(client, { session: "ahp-session:/nope" });
    assert.equal(gone.rows[0].terminal.closed, true); assert.ok(gone.rows[0].readError);
  } finally { await close(); }
});

test("state: the row reads no file — lastEvent for a settled turn is host-turn time", () => {
  const f = { ...base({ lastTurn: { chat: "c", id: "t", state: "complete", startedAt: "2026-12-17T16:00:00.000Z", duration: 60_000 } }), uri: "ahp-session:/x" };
  const row = stateRowOf(f, { archived: false, modifiedAt: "2026-12-17T16:05:00.000Z" }, new Date("2026-12-17T16:02:00.000Z"), "session");
  assert.deepEqual(row.lastEvent, { kind: "turn-completed", at: "2026-12-17T16:01:00.000Z", atSource: "host-turn" });
  assert.equal(row.lastEventAgeSec, 60);
});

// ---- event stream ---------------------------------------------------------------

function startStream(extra: Partial<Parameters<typeof runEventStream>[0]> = {}) {
  const lines: StreamLine[] = []; const warns: string[] = [];
  const ac = new AbortController();
  const done = runEventStream({
    connect: () => connectClient(), emit: (l) => lines.push(l), warn: (t) => warns.push(t),
    heartbeatMs: 200, sweepMs: 400, pingMs: 100, pingTimeoutMs: 150, backoffMs: [50], connectTimeoutMs: 2000, maxDownMs: 0, ...extra,
  }, ac.signal);
  return { lines, warns, stop: async () => { ac.abort(); return done; }, done };
}
const ofKind = (lines: StreamLine[], k: string, session?: string) => lines.filter((l) => l.kind === k && (session === undefined || l.session === session));

test("stream: the full arc over push — created, turn-started, input-needed (subagent chat), input-cleared, turn-completed (terminal), archived, closed", async () => {
  resetWorld();
  const s = startStream({ sweepMs: 60_000 }); // push only: the sweep must not be what finds these
  try {
    await until(() => ofKind(s.lines, "stream-up").length === 1);
    await until(() => ofKind(s.lines, "snapshot", S_MAIN).length === 1); // S_MAIN already running at start
    assert.equal(ofKind(s.lines, "snapshot", S_PLAIN).length, 0, "an idle session at baseline is no news");
    // A new session is announced, then runs a turn.
    const NEW = "ahp-session:/aaaaaaaa-0000-4000-8000-000000000009", C_NEW = "ahp-chat:/new";
    world[NEW] = { resource: NEW, provider: "p", title: "new one", status: IDLE, lifecycle: "ready", activeClients: [], chats: [{ resource: C_NEW, title: "n" }], defaultChat: C_NEW, customizations: [] };
    world[C_NEW] = { resource: C_NEW, title: "n", status: IDLE, turns: [] }; listed.add(NEW);
    rootPush("root/sessionAdded", { summary: { resource: NEW } });
    await until(() => ofKind(s.lines, "created", NEW).length === 1);
    world[C_NEW].activeTurn = runningTurn("n-turn"); world[NEW].status = BUSY; touch(NEW);
    await until(() => ofKind(s.lines, "turn-started", NEW).length === 1);
    // Gate on a subagent chat of the first session.
    parkSubagentGate(); touch(S_MAIN);
    await until(() => ofKind(s.lines, "input-needed", S_MAIN).length === 1);
    const need = ofKind(s.lines, "input-needed", S_MAIN)[0];
    assert.equal(need.chat, C_SUB); assert.equal(need.gate, "tc-sub"); assert.equal(need.via, "push");
    // Cleared, then the session's turn ends.
    world[S_MAIN].inputNeeded = []; world[S_MAIN].status = BUSY; world[C_SUB].activeTurn = undefined; touch(S_MAIN);
    await until(() => ofKind(s.lines, "input-cleared", S_MAIN).length === 1);
    world[C_MAIN].activeTurn = undefined; world[C_MAIN].turns = [{ id: "main-turn", startedAt: "2026-12-17T16:00:01.000Z", duration: 9000, state: "complete", message: {}, responseParts: [], usage: undefined }]; world[S_MAIN].status = IDLE; touch(S_MAIN);
    await until(() => ofKind(s.lines, "turn-completed", S_MAIN).some((l) => l.chat === C_MAIN));
    const subDone = ofKind(s.lines, "turn-completed", S_MAIN).find((l) => l.chat === C_SUB)!;
    assert.deepEqual({ terminal: subDone.terminal, defaultChat: subDone.defaultChat }, { terminal: false, defaultChat: false }); // main still running then
    const tc = ofKind(s.lines, "turn-completed", S_MAIN).find((l) => l.chat === C_MAIN)!;
    assert.deepEqual({ terminal: tc.terminal, outcome: tc.outcome, turnsInFlight: tc.turnsInFlight }, { terminal: true, outcome: "complete", turnsInFlight: 0 });
    world[S_MAIN].status = IDLE | ARCHIVED; touch(S_MAIN);
    await until(() => ofKind(s.lines, "archived", S_MAIN).length === 1);
    listed.delete(NEW); delete world[NEW]; rootPush("root/sessionRemoved", { session: NEW });
    await until(() => ofKind(s.lines, "closed", NEW).length === 1);
    // ts is ISO and monotone per session.
    for (const l of s.lines) assert.ok(Number.isFinite(Date.parse(l.ts)), l.kind);
  } finally { await s.stop(); }
});

test("stream: a quiet stream says so — heartbeats flow with no events", async () => {
  resetWorld();
  const s = startStream();
  try {
    await until(() => ofKind(s.lines, "heartbeat").length >= 2);
    const hb = ofKind(s.lines, "heartbeat")[0];
    assert.equal(hb.session, null); assert.equal(hb.connected, true);
  } finally { await s.stop(); }
});

test("stream: a missed notification is caught by the sweep (via=sweep)", async () => {
  resetWorld();
  const s = startStream();
  try {
    await until(() => ofKind(s.lines, "stream-up").length === 1);
    parkSubagentGate(); // no push at all
    await until(() => ofKind(s.lines, "input-needed", S_MAIN).length === 1);
    assert.equal(ofKind(s.lines, "input-needed", S_MAIN)[0].via, "sweep");
  } finally { await s.stop(); }
});

test("stream: a dropped connection is loud (stderr + stream-down), then a gap line and catch-up events reconcile what was missed", async () => {
  resetWorld();
  const s = startStream();
  try {
    await until(() => ofKind(s.lines, "stream-up").length === 1);
    await until(() => ofKind(s.lines, "snapshot", S_MAIN).length === 1);
    // Drop every socket, and change state while the stream is away.
    for (const ws of sockets) ws.terminate();
    parkSubagentGate();
    await until(() => ofKind(s.lines, "stream-down").length === 1);
    assert.ok(s.warns.some((w) => /STREAM DOWN/.test(w)));
    await until(() => ofKind(s.lines, "gap").length === 1);
    const gap = ofKind(s.lines, "gap")[0];
    assert.equal(gap.resumed, "reconciled");
    await until(() => ofKind(s.lines, "input-needed", S_MAIN).length === 1);
    const need = ofKind(s.lines, "input-needed", S_MAIN)[0];
    assert.equal(need.via, "catch-up"); assert.equal(need.chat, C_SUB);
    assert.equal(ofKind(s.lines, "stream-up").length, 2);
  } finally { await s.stop(); }
});

test("stream: a host that stops answering ping is down, not a quiet stream", async () => {
  resetWorld();
  const s = startStream();
  try {
    await until(() => ofKind(s.lines, "stream-up").length === 1);
    answerPing = false;
    await until(() => ofKind(s.lines, "stream-down").length >= 1);
    assert.match(String(ofKind(s.lines, "stream-down")[0].reason), /ping failed/);
  } finally { answerPing = true; await s.stop(); }
});

test("stream: gives up loudly after --max-down when the host never comes back", async () => {
  resetWorld();
  const lines: StreamLine[] = []; const warns: string[] = [];
  const ac = new AbortController();
  const end = await runEventStream({ connect: async () => { throw new Error("ECONNREFUSED"); }, emit: (l) => lines.push(l), warn: (t) => warns.push(t), backoffMs: [20], maxDownMs: 150 }, ac.signal);
  assert.equal(end.reason, "down");
  assert.ok(warns.some((w) => /cannot connect/.test(w)));
});

test("readSessionFacts: unreadable chats are reported, not skipped silently", async () => {
  resetWorld(); world[S_MAIN].chats.push({ resource: "ahp-chat:/ghost", title: "ghost" });
  const { client, close } = await connectClient();
  try {
    const f = await readSessionFacts(client, S_MAIN);
    assert.deepEqual(f.unreadableChats, ["ahp-chat:/ghost"]); assert.equal(f.chatsRead, 2);
  } finally { await close(); }
});

test("stream: an inconclusive read (a chat that will not subscribe) is never turned into turn-completed or closed — prior state is kept and the stream says so", async () => {
  resetWorld();
  const s = startStream({ sweepMs: 150 });
  try {
    await until(() => ofKind(s.lines, "snapshot", S_MAIN).length === 1); // main-turn in flight
    world[S_MAIN].chats.push({ resource: "ahp-chat:/flaky", title: "flaky" }); // listed, but the host returns no snapshot for it
    world[C_MAIN].activeTurn = undefined; // and, separately, the main chat's turn really ends only after we check below
    touch(S_MAIN);
    await new Promise((r) => setTimeout(r, 700)); // several pushes + sweeps
    assert.equal(ofKind(s.lines, "turn-completed", S_MAIN).length, 0, "no completion may be claimed from a partial read");
    assert.ok(s.warns.some((w) => /inconclusive read/.test(w)), s.warns.join("\n"));
    assert.equal(ofKind(s.lines, "closed").length, 0);
    // Once the host can answer for every chat, the real completion is reported.
    world[S_MAIN].chats = world[S_MAIN].chats.filter((c: { resource: string }) => c.resource !== "ahp-chat:/flaky"); touch(S_MAIN);
    await until(() => ofKind(s.lines, "turn-completed", S_MAIN).length === 1);
  } finally { await s.stop(); }
});

test("state: a partial read is flagged with a readError, never presented as 'nothing in flight'", async () => {
  resetWorld(); world[S_MAIN].chats.push({ resource: "ahp-chat:/ghost", title: "ghost" });
  const { client, close } = await connectClient();
  try {
    const r = await readState(client, { session: S_MAIN });
    assert.match(r.rows[0].readError ?? "", /partial read: 1 chat\(s\) unreadable/);
    assert.deepEqual(r.rows[0].unreadableChats, ["ahp-chat:/ghost"]);
  } finally { await close(); }
});

test("stream: a session missing from one listing page is NOT reported closed while the host still serves it (live defect: a sweep claimed closed, then created)", async () => {
  resetWorld();
  const s = startStream({ sweepMs: 150 });
  try {
    await until(() => ofKind(s.lines, "snapshot", S_MAIN).length === 1);
    listed.delete(S_MAIN); // the listing drops it; the channel still answers
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(ofKind(s.lines, "closed", S_MAIN).length, 0);
    assert.equal(ofKind(s.lines, "created", S_MAIN).length, 0);
    // The host's own removal notification is what closes it.
    rootPush("root/sessionRemoved", { session: S_MAIN });
    await until(() => ofKind(s.lines, "closed", S_MAIN).length === 1);
  } finally { await s.stop(); }
});

test("now view: turns in flight and gates on ALL chats, each with last-event age; no file-sourced field", async () => {
  const { nowViewOf } = await import("../src/state-read.js");
  resetWorld(); parkSubagentGate();
  const { client, close } = await connectClient();
  try {
    const r = await readState(client, { nowOnly: true, now: new Date("2026-12-17T16:10:00.000Z") });
    const v = nowViewOf(r.rows);
    assert.deepEqual(v.turnsInFlight.map((t) => t.session), [S_MAIN]);
    assert.deepEqual(v.gates.map((g) => [g.session, g.chat, g.gate, g.kind]), [[S_MAIN, C_SUB, "tc-sub", "tool-confirmation"]]);
    assert.equal(typeof v.gates[0].lastEventAgeSec, "number");
    assert.equal("seats" in v, false);
  } finally { await close(); }
});

// ---- label: state --label, steer resolution ----
import { main } from "../src/cli.js";
import { mkdtempSync, writeFileSync as wf, rmSync as rm } from "node:fs";
import { tmpdir as td } from "node:os"; import { join as j } from "node:path";

test("state --label: finds a session by its host title (exact), host-sourced", async () => {
  resetWorld(); world[S_PLAIN].title = "my-label";
  const { client, close } = await connectClient();
  try {
    const r = await readState(client, { label: "my-label" });
    assert.deepEqual(r.rows.map((x) => [x.session, x.title]), [[S_PLAIN, "my-label"]]);
    assert.equal(r.counts.listed, 3);
    assert.deepEqual((await readState(client, { label: "my-lab" })).rows, []);
  } finally { await close(); }
});

test("state --label: a lagging listing title does not hide a session whose own channel carries the label (live defect)", async () => {
  resetWorld(); world[S_PLAIN].title = "my-label"; listTitleOverride.set(S_PLAIN, "Acceptance probe");
  const { client, close } = await connectClient();
  try {
    const r = await readState(client, { label: "my-label" });
    assert.deepEqual(r.rows.map((x) => x.session), [S_PLAIN]);
    // and a listing that still carries a title the channel no longer has is not a match
    world[S_PLAIN].title = "renamed"; listTitleOverride.set(S_PLAIN, "my-label");
    assert.deepEqual((await readState(client, { label: "my-label" })).rows, []);
  } finally { await close(); }
});

test("steer: bad addressing and an unknown or ambiguous label abort before anything is sent", async () => {
  resetWorld(); world[S_PLAIN].title = "dup"; world[S_MAIN].title = "dup";
  const dir = mkdtempSync(j(td(), "ahp-steer-")); const prev = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = dir;
  const tf = j(dir, "tok"); wf(tf, TOKEN + "\n"); const txt = j(dir, "t.md"); wf(txt, "hi\n");
  const errs: string[] = []; const orig = console.error; console.error = (...a: unknown[]) => { errs.push(a.join(" ")); };
  const base = ["--url", URL_(), "--token-file", tf, "--text-file", txt, "--dry-run"];
  try {
    const run = async (extra: string[]) => { errs.length = 0; process.exitCode = undefined; await main(["steer", ...base, ...extra]); const c = process.exitCode; process.exitCode = undefined; return [c, errs.join("\n")] as const; };
    let [c, e] = await run([]); assert.equal(c, 1); assert.match(e, /Usage: ahp-devtunnel-cli steer/);
    [c, e] = await run(["--label", "nope"]); assert.equal(c, 1); assert.match(e, /no live session is titled "nope"/);
    [c, e] = await run(["--label", "dup"]); assert.equal(c, 1); assert.match(e, /matches 2 sessions/);
    assert.equal(dispatched.length, 0);
    [c, e] = await run(["--label", "dup", "--session", S_PLAIN]); assert.equal(c, 1); assert.match(e, /Usage: ahp-devtunnel-cli steer/);
  } finally { console.error = orig; if (prev === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = prev; rm(dir, { recursive: true, force: true }); }
});
