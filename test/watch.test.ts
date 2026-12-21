/** `watch` end-to-end against a scripted fake host (direct mode, local
 *  WebSocketServer). Each test sets the session/chat snapshots and a
 *  script of host actions (or a socket drop) that the host pushes once the
 *  chat channel is subscribed; the test drives main() in-process and
 *  asserts the emitted JSONL sequence and the exit code. */
import { test, mock, before, after, beforeEach } from "node:test"; import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { main } from "../src/cli.js";
import { TOKEN_ENV } from "../src/direct.js";
import { ERROR_CODES } from "../src/json-output.js";
import { ChannelTracker } from "../src/tracker.js";
import type { AhpClient, Subscription } from "@microsoft/agent-host-protocol/client";

const HOME = mkdtempSync(join(tmpdir(), "ahp-cli-watch-state-"));
process.env.AHP_DEVTUNNEL_HOME = HOME;
process.env[TOKEN_ENV] = "watch-test-token";

const S1 = "ahp-session:/33333333-3333-4333-8333-333333333333";
const C1 = "ahp-chat:/w1";
const IN_PROGRESS = 8, IDLE = 1;

type Step = { channel: string; action: Record<string, unknown> } | { drop: true } | { delayMs: number };
let sessionStatus = IN_PROGRESS;
let chatSnapshot: Record<string, unknown> = {};
let script: Step[] = [];

const turnStarted = (turnId: string) => ({ channel: C1, action: { type: "chat/turnStarted", turnId, startedAt: "2026-12-01T00:00:00.000Z", message: { text: "go" } } });
const delta = (turnId: string, n: number) => ({ channel: C1, action: { type: "chat/delta", turnId, partId: "p1", content: `chunk${n} ` } });
const reasoning = (turnId: string) => ({ channel: C1, action: { type: "chat/reasoning", turnId, partId: "r1", content: "thinking" } });
const toolDelta = (turnId: string) => ({ channel: C1, action: { type: "chat/toolCallDelta", turnId, toolCallId: "tc1", content: "{" } });
const responsePart = (turnId: string) => ({ channel: C1, action: { type: "chat/responsePart", turnId, part: { kind: "markdown", id: "p1", content: "" } } });
const turnComplete = (turnId: string) => ({ channel: C1, action: { type: "chat/turnComplete", turnId, duration: 5 } });
const inputRequested = (id: string) => ({ channel: C1, action: { type: "chat/inputRequested", request: { id, message: "Which branch?", questions: [] } } });
const inputCompleted = (id: string) => ({ channel: C1, action: { type: "chat/inputCompleted", requestId: id, response: "accept", answers: {} } });

let wss: WebSocketServer; let port = 0;
before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let serverSeq = 1;
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    const play = async () => {
      for (const step of script) {
        if ("delayMs" in step) { await new Promise((r) => setTimeout(r, step.delayMs)); continue; }
        if ("drop" in step) { ws.terminate(); return; }
        if (ws.readyState !== ws.OPEN) return;
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: step.channel, action: step.action, serverSeq: ++serverSeq, origin: undefined } }));
      }
    };
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string } };
      const ch = f.params?.channel ?? "";
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "subscribe": {
          if (ch === S1) return reply(f.id, { snapshot: { state: { resource: S1, provider: "copilotcli", title: "Watch One", status: sessionStatus, lifecycle: "ready", activeClients: [], chats: [{ resource: C1 }], defaultChat: C1, customizations: [{ type: "mcpServer", id: "m1", name: "Docs", uri: "https://x.test/?k=v", state: { kind: "ready" } }] }, serverSeq: 1 } });
          if (ch === C1) { reply(f.id, { snapshot: { state: { resource: C1, turns: [], ...chatSnapshot }, serverSeq: 1 } }); setTimeout(() => void play(), 20); return; }
          return reply(f.id, {});
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => { wss.close(); rmSync(HOME, { recursive: true, force: true }); });
beforeEach(() => { sessionStatus = IN_PROGRESS; chatSnapshot = {}; script = []; rmSync(join(HOME, ".disconnected"), { force: true }); });

interface Run { exitCode: number | undefined; lines: string[]; err: string }
async function run(argv: string[], onLine?: (line: Record<string, unknown>) => void): Promise<Run> {
  const lines: string[] = []; const err: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => {
    const s = a.join(" "); lines.push(s);
    if (onLine) { try { onLine(JSON.parse(s) as Record<string, unknown>); } catch { /* not JSON */ } }
  });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, lines, err: err.join("\n") };
  } finally { process.exitCode = prior; mock.restoreAll(); }
}
const W = () => ["watch", "--url", `ws://127.0.0.1:${port}`, "--session", S1];
/** Every stdout line is one compact JSON object with a string type. */
function parsed(r: Run): Array<Record<string, unknown>> {
  return r.lines.map((l) => {
    assert.ok(!l.includes("\n"), "one object per line");
    const v = JSON.parse(l) as Record<string, unknown>;
    assert.equal(typeof v.type, "string");
    return v;
  });
}
const actions = (v: Array<Record<string, unknown>>) => v.filter((l) => l.type === "action").map((l) => l.action);

test("watch --jsonl: snapshot first, deltas suppressed by default (still reduced), clean end on timeout without --until", async () => {
  script = [turnStarted("t1"), delta("t1", 1), delta("t1", 2), reasoning("t1"), toolDelta("t1"), responsePart("t1"), delta("t1", 3), turnComplete("t1")];
  const r = await run([...W(), "--jsonl", "--timeout", "0.6"]);
  assert.equal(r.exitCode ?? 0, 0, r.err);
  const v = parsed(r);
  assert.equal(v[0].type, "snapshot");
  assert.equal(v[0].session, S1); assert.equal(v[0].status, "in_progress"); assert.equal(v[0].chat, C1);
  assert.deepEqual(v[0].mcpServers, [{ id: "m1", name: "Docs", type: "mcpServer", status: "ready" }]);
  assert.ok(!r.lines[0].includes("https://x.test"), "snapshot context is allowlisted");
  assert.deepEqual(actions(v), ["chat/turnStarted", "chat/responsePart", "chat/turnComplete"]);
  const started = v.find((l) => l.action === "chat/turnStarted")!;
  assert.equal(started.turnId, "t1"); assert.equal(started.channel, C1); assert.equal(started.activeTurn, "t1");
  assert.equal(v.find((l) => l.action === "chat/responsePart")!.partId, "p1");
  assert.equal(v.find((l) => l.action === "chat/turnComplete")!.activeTurn, null, "reduced state follows the actions");
  assert.deepEqual(v.at(-1), { type: "end", reason: "timeout", events: 3, received: 8 });
});

test("watch --include-deltas emits the delta frames", async () => {
  script = [turnStarted("t1"), delta("t1", 1), reasoning("t1"), toolDelta("t1"), turnComplete("t1")];
  const r = await run([...W(), "--jsonl", "--timeout", "0.5", "--include-deltas"]);
  const v = parsed(r);
  assert.deepEqual(actions(v), ["chat/turnStarted", "chat/delta", "chat/reasoning", "chat/toolCallDelta", "chat/turnComplete"]);
  assert.equal(v.find((l) => l.action === "chat/toolCallDelta")!.toolCallId, "tc1");
});

test("watch: gate lifecycle lines (input requested → completed) carry the open gates", async () => {
  script = [turnStarted("t1"), inputRequested("q1"), inputCompleted("q1"), turnComplete("t1")];
  const r = await run([...W(), "--jsonl", "--timeout", "0.5"]);
  const v = parsed(r);
  assert.deepEqual(actions(v), ["chat/turnStarted", "chat/inputRequested", "chat/inputCompleted", "chat/turnComplete"]);
  const req = v.find((l) => l.action === "chat/inputRequested")!;
  assert.equal(req.requestId, "q1");
  assert.deepEqual(req.gates, [{ kind: "input", id: "q1" }]);
  const done = v.find((l) => l.action === "chat/inputCompleted")!;
  assert.equal(done.requestId, "q1"); assert.deepEqual(done.gates, []);
});

test("watch --until gate: ends when a gate opens (exit 0); already-open gate ends right after the snapshot", async () => {
  script = [turnStarted("t1"), delta("t1", 1), inputRequested("q9"), { delayMs: 50 }, turnComplete("t1")];
  const r = await run([...W(), "--jsonl", "--until", "gate", "--timeout", "5"]);
  assert.equal(r.exitCode ?? 0, 0, r.err);
  const v = parsed(r);
  assert.deepEqual(actions(v), ["chat/turnStarted", "chat/inputRequested"]);
  assert.deepEqual(v.at(-1), { type: "end", reason: "until", events: 2, until: "gate", received: 3 });

  chatSnapshot = { activeTurn: { id: "t5", startedAt: "2026-12-01T00:00:00.000Z", message: { text: "x" }, responseParts: [{ kind: "inputRequest", request: { id: "q5", message: "ok?" } }], usage: undefined } };
  const r2 = await run([...W(), "--jsonl", "--until", "gate", "--timeout", "5"]);
  const v2 = parsed(r2);
  assert.equal(v2.length, 2);
  assert.equal(v2[0].type, "snapshot"); assert.equal((v2[0].gates as unknown[]).length, 1);
  assert.equal(v2[1].reason, "until");
});

test("watch --timeout split: with --until a timeout is an error line + exit 2; without --until a clean end + exit 0", async () => {
  const r = await run([...W(), "--jsonl", "--until", "idle", "--timeout", "0.3"]);
  assert.equal(r.exitCode, 2);
  const v = parsed(r);
  assert.equal(v[0].type, "snapshot");
  const last = v.at(-1)!;
  assert.equal(last.type, "error"); assert.equal(last.error, "timeout"); assert.equal(typeof last.message, "string");
  assert.equal(v.filter((l) => l.type === "error" || l.type === "end").length, 1, "exactly one terminal line");

  const r2 = await run([...W(), "--jsonl", "--timeout", "0.3"]);
  assert.equal(r2.exitCode ?? 0, 0);
  assert.deepEqual(parsed(r2).at(-1), { type: "end", reason: "timeout", events: 0, received: 0 });
});

test("watch --until idle: already idle at subscribe → snapshot then end", async () => {
  script = [{ channel: S1, action: { type: "session/activityChanged", activity: undefined } }, turnStarted("t1"), turnComplete("t1")];
  sessionStatus = IDLE;
  const r = await run([...W(), "--jsonl", "--until", "idle", "--timeout", "2"]);
  const v = parsed(r);
  assert.equal(v.length, 2, "idle at subscribe: snapshot then end");
  assert.deepEqual(v[1], { type: "end", reason: "until", events: 0, until: "idle", received: 0 });
});

test("watch --max-events counts emitted lines (after the delta filter), not received actions", async () => {
  script = [turnStarted("t1"), delta("t1", 1), delta("t1", 2), delta("t1", 3), reasoning("t1"), responsePart("t1"), delta("t1", 4), turnComplete("t1")];
  const r = await run([...W(), "--jsonl", "--max-events", "2", "--timeout", "5"]);
  assert.equal(r.exitCode ?? 0, 0, r.err);
  const v = parsed(r);
  assert.deepEqual(actions(v), ["chat/turnStarted", "chat/responsePart"]);
  assert.deepEqual(v.at(-1), { type: "end", reason: "max-events", events: 2, received: 6 });
});

test("watch: socket drop → host-error line + nonzero exit (no reconnect)", async () => {
  script = [turnStarted("t1"), { delayMs: 20 }, { drop: true }];
  const r = await run([...W(), "--jsonl", "--follow"]);
  assert.equal(r.exitCode, 1);
  const v = parsed(r);
  assert.equal(v[0].type, "snapshot");
  assert.deepEqual(actions(v), ["chat/turnStarted"]);
  const last = v.at(-1)!;
  assert.equal(last.type, "error"); assert.equal(last.error, "host-error");
  assert.match(last.message as string, /connection lost/);
});

test("watch: pre-stream failures are one compact error line on stdout, nonzero exit", async () => {
  const expectOne = (r: Run, code: string) => {
    assert.equal(r.exitCode, 1, r.err);
    assert.equal(r.lines.length, 1, `exactly one stdout line: ${r.lines.join(" | ")}`);
    const v = JSON.parse(r.lines[0]) as Record<string, unknown>;
    assert.equal(v.type, "error"); assert.equal(v.error, code);
    assert.ok((ERROR_CODES as readonly string[]).includes(code));
    assert.doesNotMatch(r.lines[0], /Usage: /);
    assert.ok(r.err.length > 0, "human text on stderr");
  };
  expectOne(await run(["watch", "--url", `ws://127.0.0.1:${port}`, "--jsonl"]), "usage"); // missing --session
  expectOne(await run([...W(), "--jsonl", "--bogus"]), "usage"); // flag validation
  expectOne(await run([...W(), "--jsonl", "--follow", "--timeout", "5"]), "usage");
  expectOne(await run([...W(), "--jsonl", "--max-events", "0"]), "usage");
  expectOne(await run(["watch", "--url", "ws://example.com:1", "--session", S1, "--jsonl"]), "usage"); // host resolution: plain ws to a public host
  expectOne(await run(["watch", "--url", "ws://127.0.0.1:1", "--session", S1, "--jsonl"]), "host-error"); // socket open fails
  expectOne(await run([...W().map((a) => (a === S1 ? "ahp-session:/missing" : a)), "--jsonl"]), "host-error"); // no snapshot
  writeFileSync(join(HOME, ".disconnected"), "x");
  expectOne(await run([...W(), "--jsonl"]), "disconnected"); // kill-switch
});

test("watch --json is a usage error (one JSON value); other commands' --json is untouched", async () => {
  const r = await run([...W(), "--json"]);
  assert.equal(r.exitCode, 1);
  const v = JSON.parse(r.lines.join("\n")) as Record<string, unknown>;
  assert.equal(v.error, "usage"); assert.match(v.message as string, /--json/);
});

test("watch human mode: one text line per event", async () => {
  script = [turnStarted("t1"), turnComplete("t1")];
  const r = await run([...W(), "--timeout", "0.4"]);
  assert.match(r.lines[0], /^snapshot session=ahp-session:\/3333.* status=in_progress/);
  assert.match(r.lines[1], /^action chat\/turnStarted .*turnId=t1/);
  assert.match(r.lines.at(-1)!, /^end reason=timeout events=2 received=2$/);
});

// The test runner has its own SIGINT/SIGTERM listeners (a process-wide
// emit would stop the run), so these tests call only the listener watch
// registered.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  test(`watch: ${sig} ends cleanly with an end line (signal), handler removed afterwards`, async () => {
    const before = process.listeners(sig);
    let fired = false;
    const r = await run([...W(), "--jsonl", "--follow"], (line) => {
      if (line.type === "snapshot" && !fired) {
        fired = true;
        const added = process.listeners(sig).filter((l) => !before.includes(l));
        assert.equal(added.length, 1, `watch registered one ${sig} handler`);
        setTimeout(() => (added[0] as () => void)(), 30);
      }
    });
    assert.ok(fired);
    assert.equal(r.exitCode ?? 0, 0, r.err);
    assert.deepEqual(parsed(r).at(-1), { type: "end", reason: "signal", events: 0, received: 0 });
    assert.deepEqual(process.listeners(sig), before);
  });
}

// The runner reports over this process's stdout, so (as with signals) only
// watch's own stdout error listener is invoked.
test("watch: EPIPE on stdout exits quietly (no further lines, exit 0)", async () => {
  const before = process.stdout.listeners("error");
  let fired = false;
  const r = await run([...W(), "--jsonl", "--follow"], (line) => {
    if (line.type === "snapshot" && !fired) {
      fired = true;
      const added = process.stdout.listeners("error").filter((l) => !before.includes(l));
      assert.equal(added.length, 1, "watch registered one stdout error handler");
      setTimeout(() => (added[0] as (e: Error) => void)(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })), 30);
    }
  });
  assert.ok(fired);
  assert.equal(r.exitCode ?? 0, 0);
  assert.equal(parsed(r).length, 1, "only the snapshot was written");
  assert.deepEqual(process.stdout.listeners("error"), before);
});

// ---- shared tracker helper ----

function fakeSubscription(events: unknown[], opts: { throwAtEnd?: boolean } = {}): Subscription {
  return (async function* () {
    for (const e of events) yield e;
    if (opts.throwAtEnd) throw new Error("socket reset");
  })() as unknown as Subscription;
}
const fakeClient = { unsubscribe: async () => {} } as unknown as AhpClient;
const env = (type: string) => ({ type: "action", params: { channel: "c", action: { type }, serverSeq: 1, origin: undefined } });

test("ChannelTracker surfaces reducer throws and subscription ends to its caller", async () => {
  const seen: string[] = []; const errors: string[] = []; let ended: unknown = "not-called";
  const reduce = (s: number, a: { type: string }) => { if (a.type === "bad") throw new Error("boom"); return s + 1; };
  const t = new ChannelTracker<number>(fakeClient, "c", fakeSubscription([env("ok"), env("bad"), env("ok")], { throwAtEnd: true }), 0, reduce as never, {
    onAction: (e) => seen.push(e.action.type), onReducerError: (e) => errors.push((e as Error).message), onEnd: (e) => { ended = e; },
  });
  await t.waitFor(() => ended !== "not-called", 1000);
  assert.equal(t.state, 2, "rejected action keeps prior state");
  assert.deepEqual(seen, ["ok", "ok"]); assert.deepEqual(errors, ["boom"]);
  assert.match((ended as Error).message, /socket reset/);
});

test("ChannelTracker without hooks keeps the old behaviour; close() does not report an end", async () => {
  let ended = false;
  const reduce = (s: number, a: { type: string }) => { if (a.type === "bad") throw new Error("boom"); return s + 1; };
  const quiet = new ChannelTracker<number>(fakeClient, "c", fakeSubscription([env("ok"), env("bad")]), 0, reduce as never);
  assert.equal(await quiet.waitFor((s) => s === 1, 500), true);
  const never = (async function* () { await new Promise(() => {}); })() as unknown as Subscription;
  const t = new ChannelTracker<number>(fakeClient, "c", never, 0, reduce as never, { onEnd: () => { ended = true; } });
  await t.close();
  assert.equal(ended, false);
});
