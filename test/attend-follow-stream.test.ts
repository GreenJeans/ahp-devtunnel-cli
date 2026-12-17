/** Attend follow input (B1b): the root-stream follower against a fake host
 *  (a local WebSocketServer in direct mode), and `attend --follow` end to
 *  end.
 *  - up on initialize; root/sessionSummaryChanged → that session's wake;
 *    sessionAdded → the new session; sessionRemoved → a catalog wake;
 *  - a dropped socket → one `down` (not one per failed reconnect), then
 *    `up` again when the host takes connections;
 *  - a host that stops answering ping → `down` (half-open socket);
 *  - `attend --follow`: a gate raised after start is decided from a
 *    stream wake (observed_via stream), the run ends cleanly on
 *    --max-cycles, and the follow connection identifies itself. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { main, setAttendAnswerRunner } from "../src/cli.js";
import { TOKEN_ENV, parseDirectUrl } from "../src/direct.js";
import { openDirectTransport } from "../src/direct-transport.js";
import { Secret } from "../src/github-device-auth.js";
import { ATTEND_ACTIONS_FILE, ATTEND_POLICY_ENV, ATTEND_POLICY_FILE, FollowInbox, type FollowSignal, type Heartbeat } from "../src/attend.js";
import { runRootFollower, type FollowConnection } from "../src/attend-follow.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-attend-stream-"));
delete process.env[TOKEN_ENV];
delete process.env[ATTEND_POLICY_ENV];
after(() => rmSync(ROOT_TMP, { recursive: true, force: true }));

const TOKEN = "follow-token-8812";
const IDLE = 1, INPUT = 24, BUSY = 8;
const states = new Map<string, any>();
const listed: string[] = [];
function addSession(uri: string, status: number, chat: Record<string, unknown>): void {
  const chatUri = `ahp-chat:/${uri.split("/").pop()}`;
  states.set(uri, { resource: uri, provider: "copilotcli", title: uri, status, lifecycle: "ready", activeClients: [], chats: [{ resource: chatUri }], defaultChat: chatUri, customizations: [] });
  states.set(chatUri, { resource: chatUri, turns: [], ...chat });
  listed.push(uri);
}
const toolGate = (turnId: string, id: string) => ({ activeTurn: { id: turnId, startedAt: "2026-12-17T08:00:00.000Z", message: {}, responseParts: [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: id, toolName: "bash", displayName: "Bash", toolInput: `echo ${id}`, options: [{ id: "allow-once", label: "Allow once", kind: "approve" }] } }], usage: undefined } });
const running = (turnId: string) => ({ activeTurn: { id: turnId, startedAt: "2026-12-17T08:00:00.000Z", message: {}, responseParts: [], usage: undefined } });

const LATE = "ahp-session:/late"; const QUIET = "ahp-session:/quiet";
addSession(LATE, BUSY, running("turn-l"));
addSession(QUIET, IDLE, { turns: [] });

/** Server knobs. */
const host = { refuse: false, answerPing: true, followInits: [] as string[], sockets: new Set<WebSocket>() };
let wss: WebSocketServer; let port = 0;
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => cb(!host.refuse && info.req.headers.authorization === `Bearer ${TOKEN}`, host.refuse ? 503 : 401),
  });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    host.sockets.add(ws); ws.on("close", () => host.sockets.delete(ws));
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; clientId?: string } };
      const ch = f.params?.channel ?? "";
      switch (f.method) {
        case "initialize":
          if (f.params?.clientId?.includes("attend-follow")) { host.followInits.push(f.params.clientId); onFollowInit(ws); }
          return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "ping": if (host.answerPing) reply(f.id, {}); return;
        case "listSessions": return reply(f.id, { items: listed.map((u) => ({ resource: u, provider: "copilotcli", title: u, status: states.get(u).status, createdAt: "2026-12-17T07:00:00.000Z", modifiedAt: "2026-12-17T08:00:00.000Z" })) });
        case "subscribe": { const s = states.get(ch); return reply(f.id, s ? { snapshot: { state: structuredClone(s), serverSeq: 1 } } : {}); }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => wss.close());
let onFollowInit: (ws: WebSocket) => void = () => {};
const push = (ws: WebSocket, method: string, params: Record<string, unknown>) => ws.send(JSON.stringify({ jsonrpc: "2.0", method, params: { channel: "ahp-root://", ...params } }));

const URL_ = () => `ws://127.0.0.1:${port}`;
/** A connect() for the follower that tags itself like the CLI does. */
const connect = async (): Promise<FollowConnection> => {
  const t = await openDirectTransport(parseDirectUrl(URL_()), { token: new Secret(TOKEN) });
  const client = new AhpClient(t);
  client.connect();
  await client.request("initialize", { channel: "ahp-root://", clientId: `test-attend-follow-${Math.random()}`, protocolVersions: ["1.0.0"], initialSubscriptions: ["ahp-root://"] } as never);
  return { client, close: async () => { await client.shutdown().catch(() => {}); } };
};
async function until(pred: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 10)); }
}
/** Collect every signal the follower produces. */
function collector(inbox: FollowInbox, signal: AbortSignal) {
  const got: FollowSignal[] = [];
  void (async () => { while (!signal.aborted) { const s = await inbox.next(null, signal); if (s) got.push(s); } })();
  return got;
}

test("follower: up on initialize; summary change / added / removed route to wakes; a dropped socket is one down, recovery one up", async () => {
  const inbox = new FollowInbox(); const ac = new AbortController();
  const got = collector(inbox, ac.signal);
  let followWs: WebSocket | null = null;
  onFollowInit = (ws) => { followWs = ws; };
  const done = runRootFollower(inbox, { connect, backoffMs: [50], pingMs: 200, pingTimeoutMs: 500 }, ac.signal);
  await until(() => got.some((s) => s.kind === "up"));
  push(followWs!, "root/sessionSummaryChanged", { session: LATE, changes: { status: INPUT } });
  push(followWs!, "root/sessionAdded", { summary: { resource: "ahp-session:/new", status: BUSY } });
  await until(() => got.filter((s) => s.kind === "wake").length >= 1 && got.some((s) => s.kind === "wake" && s.sessions !== "all" && s.sessions.has("ahp-session:/new")));
  push(followWs!, "root/sessionRemoved", { session: "ahp-session:/new" });
  await until(() => got.some((s) => s.kind === "wake" && s.sessions === "all"));
  const woke = got.flatMap((s) => (s.kind === "wake" && s.sessions !== "all" ? [...s.sessions.keys()] : []));
  assert.ok(woke.includes(LATE) && woke.includes("ahp-session:/new"));
  // Drop the stream and refuse reconnects for a while: exactly one down.
  host.refuse = true;
  followWs!.terminate();
  await until(() => got.some((s) => s.kind === "down"));
  await new Promise((r) => setTimeout(r, 400)); // several failed reconnects
  assert.equal(got.filter((s) => s.kind === "down").length, 1, "one down per outage, not one per failed reconnect");
  const down = got.find((s) => s.kind === "down");
  assert.match(down?.kind === "down" ? down.reason : "", /stream ended|stream error|ping failed/);
  host.refuse = false;
  await until(() => got.filter((s) => s.kind === "up").length === 2);
  ac.abort(); await done;
  assert.deepEqual(got.filter((s) => s.kind !== "wake").map((s) => s.kind), ["up", "down", "up"]);
});

test("follower: a first connect that fails is reported down at once (connecting never lasts silently)", async () => {
  const inbox = new FollowInbox(); const ac = new AbortController();
  const got = collector(inbox, ac.signal);
  host.refuse = true;
  const done = runRootFollower(inbox, { connect, backoffMs: [50] }, ac.signal);
  await until(() => got.length > 0);
  host.refuse = false;
  await until(() => got.some((s) => s.kind === "up"));
  ac.abort(); await done;
  assert.equal(got[0].kind, "down");
  assert.match(got[0].kind === "down" ? got[0].reason : "", /^connect failed: /);
});

test("follower: a host that stops answering ping is down (half-open socket), then up when it answers again", async () => {
  const inbox = new FollowInbox(); const ac = new AbortController();
  const got = collector(inbox, ac.signal);
  onFollowInit = () => {};
  const done = runRootFollower(inbox, { connect, backoffMs: [50], pingMs: 50, pingTimeoutMs: 150 }, ac.signal);
  await until(() => got.some((s) => s.kind === "up"));
  host.answerPing = false;
  await until(() => got.some((s) => s.kind === "down"));
  host.answerPing = true;
  await until(() => got.filter((s) => s.kind === "up").length === 2);
  ac.abort(); await done;
  const down = got.find((s) => s.kind === "down");
  assert.match(down?.kind === "down" ? down.reason : "", /^ping failed: ping timed out/);
});

test("attend --follow: a gate raised after start is decided from the stream wake; --max-cycles ends the run and the follower", async () => {
  const h = join(ROOT_TMP, "home-cli"); mkdirSync(h, { mode: 0o700 });
  writeFileSync(join(h, ".host-label"), "follow-box\n");
  writeFileSync(join(h, ATTEND_POLICY_FILE), JSON.stringify({ sessions: { "*": { answer: [] } }, cadenceS: 30 }));
  const tokenFile = join(ROOT_TMP, "token"); writeFileSync(tokenFile, `${TOKEN}\n`);
  host.followInits.length = 0;
  let raisedAt = 0;
  onFollowInit = (ws) => {
    // After the reconcile read: raise the gate on the host, then push its summary change.
    setTimeout(() => {
      states.set(LATE, { ...states.get(LATE), status: INPUT });
      states.set("ahp-chat:/late", { ...states.get("ahp-chat:/late"), ...toolGate("turn-l", "tc-late") });
      raisedAt = Date.now();
      push(ws, "root/sessionSummaryChanged", { session: LATE, changes: { status: INPUT } });
    }, 500);
  };
  setAttendAnswerRunner(undefined);
  const out: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", () => {});
  const priorHome = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = h;
  const t0 = Date.now();
  try {
    await main(["attend", "--url", URL_(), "--token-file", tokenFile, "--follow", "--max-cycles", "3"]);
  } finally {
    mock.restoreAll();
    if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome;
  }
  assert.ok(Date.now() - t0 < 10_000, "decided from the stream, not after a 30 s poll");
  assert.equal(host.followInits.length, 1, "one follow connection");
  assert.match(host.followInits[0], /^ahp-devtunnel-cli-attend-follow-/);
  const events = readFileSync(join(h, "gate-events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>);
  const opened = events.find((e) => e.type === "gate_opened" && e.gate.gateId === "tc-late");
  assert.equal(opened?.observed_via, "stream");
  assert.ok(Date.parse(opened!.wake_ts) >= raisedAt - 5 && Date.parse(opened!.ts) - raisedAt < 2_000, "observed within 2 s of the push");
  const acts = readFileSync(join(h, ATTEND_ACTIONS_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>);
  assert.deepEqual(acts.map((a) => [a.gateId, a.decision, a.basis]), [["tc-late", "escalated", "kind-uncovered"]]);
  const hb = JSON.parse(readFileSync(join(h, "attend-heartbeat.json"), "utf8")) as Heartbeat;
  assert.deepEqual([hb.state, hb.driverMode, hb.driverAlarm, hb.cycles], ["stopped", "follow", null, 3]);
  assert.ok(out.some((l) => /input=follow/.test(l)));
  assert.ok(!events.some((e) => String(e.type).startsWith("driver_")), "no alarm on a healthy run");
});
