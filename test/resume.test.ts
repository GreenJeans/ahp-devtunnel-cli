/** `resume`: run a chat's failed turn again (src/resume.ts), end to end
 *  through main() against a WebSocket host that applies the protocol's own
 *  chat reducer and the reference host's resume conditions. */
import { after, before, beforeEach, mock, test } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { chatReducer, type ChatState } from "@microsoft/agent-host-protocol";
import { main } from "../src/cli.js";
import { assertAllowed, CapabilityDeniedError } from "../src/capability.js";
import { COMMANDS, validateFlags } from "../src/flags.js";
import { buildTurnResumeAction, mintResumeTicket, resumableTurn, resumeTicketPreimage, type ResumeTicketEnvelope } from "../src/resume.js";
import { verifyTicket } from "../src/tickets.js";

const ROOT = mkdtempSync(join(tmpdir(), "ahp-cli-resume-"));
const TOKEN_FILE = join(ROOT, "token"); writeFileSync(TOKEN_FILE, "resume-test-token\n");
const S = "ahp-session:/11111111-1111-4111-8111-111111111111"; const C = "ahp-chat:/c1";
const LIMIT = { kind: "error", error: { errorType: "rateLimit", message: "limit reached" }, resumable: true };
const turn = (id: string, state: string, parts: unknown[]) => ({ id, startedAt: "2026-12-25T10:00:00.000Z", message: { text: "do it", origin: { kind: "user" } }, responseParts: parts, state, duration: 5 });
const failed = (id = "t1") => turn(id, "error", [LIMIT]);
const chatOf = (over: Record<string, unknown> = {}) => ({ resource: C, title: "Chat", status: 1, modifiedAt: "2026-12-25T10:00:00.000Z", turns: [failed()], ...over }) as unknown as ChatState;

const host = {
  chat: chatOf(), sessionStatus: 1,
  /** `apply` = the reference host; `refail` = the turn errors again in the same breath; `refuse`; `other` = only another client's resume is echoed. */
  mode: "apply" as "apply" | "refail" | "refuse" | "silent" | "other",
};
let wss: WebSocketServer; let port = 0; let skew = 0;
const dispatched: { channel: string; action: { type: string; turnId?: string } }[] = [];
before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let clientId = ""; let seq = 1;
    const say = (action: unknown, more: Record<string, unknown> = {}) => {
      if (more.rejectionReason === undefined) host.chat = chatReducer(host.chat, action as never);
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: C, action, serverSeq: ++seq, ...more } }));
    };
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params: { clientId?: string; channel: string; clientSeq: number; action: { type: string; turnId?: string } } };
      const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result }));
      if (f.method === "initialize") { clientId = f.params.clientId ?? ""; return reply({ protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] }); }
      if (f.method === "subscribe") {
        const session = { resource: S, provider: "copilotcli", title: "T", status: host.sessionStatus, lifecycle: "ready", activeClients: [], chats: [{ resource: C }], defaultChat: C, customizations: [] };
        return reply(f.params.channel === S ? { snapshot: { state: session, serverSeq: 1 } } : f.params.channel === C ? { snapshot: { state: host.chat, serverSeq: 1 } } : {});
      }
      if (f.method === "dispatchAction") {
        dispatched.push({ channel: f.params.channel, action: f.params.action });
        const origin = { clientId, clientSeq: f.params.clientSeq };
        if (host.mode === "silent") { skew = 60_000; return; }
        if (host.mode === "refuse") return say(f.params.action, { origin, rejectionReason: "The requested turn is not the latest resumable errored turn." });
        if (host.mode === "other") { say(f.params.action, { origin: { clientId: "someone-else", clientSeq: f.params.clientSeq } }); setTimeout(() => { skew = 60_000; }, 100); return; }
        say(f.params.action, { origin });
        if (host.mode === "refail") say({ type: "chat/error", turnId: f.params.action.turnId, duration: 5, part: LIMIT });
        return;
      }
      if (f.id !== undefined) reply({});
    });
  });
});
after(() => { wss.close(); rmSync(ROOT, { recursive: true, force: true }); });
beforeEach(() => { host.chat = chatOf(); host.sessionStatus = 1; host.mode = "apply"; dispatched.length = 0; });

const URL_ = () => `ws://127.0.0.1:${port}`;
let n = 0;
function home(allow: string[] = [S]): string {
  const dir = join(ROOT, `home-${++n}`); mkdirSync(dir);
  writeFileSync(join(dir, ".write-sessions"), allow.map((u) => `${u}\n`).join(""));
  return dir;
}
async function run(dir: string, argv: string[]): Promise<{ exit: number | undefined; out: string; json: Record<string, any>; err: string }> {
  const out: string[] = []; const err: string[] = []; skew = 0;
  const realNow = Date.now.bind(Date);
  mock.method(Date, "now", () => realNow() + skew);
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; const priorHome = process.env.AHP_DEVTUNNEL_HOME;
  process.exitCode = undefined; process.env.AHP_DEVTUNNEL_HOME = dir;
  try {
    await main(argv);
    const text = out.join("\n");
    return { exit: process.exitCode as number | undefined, out: text, json: argv.includes("--json") ? JSON.parse(text) : {}, err: err.join("\n") };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome;
  }
}
const argv = (...more: string[]) => ["resume", "--url", URL_(), "--token-file", TOKEN_FILE, "--session", S, ...more, "--json"];
const consumed = (dir: string) => (existsSync(join(dir, "consumed")) ? readdirSync(join(dir, "consumed")).length : 0);
async function mint(dir: string): Promise<string> {
  const r = await run(dir, argv("--dry-run")); assert.equal(r.exit, undefined, r.err);
  return r.json.ticketSha256 as string;
}

test("resume --dry-run: reads the failed turn, mints, dispatches nothing, raises no gate file", async () => {
  const dir = home();
  const r = await run(dir, argv("--dry-run"));
  assert.equal(r.exit, undefined, r.err);
  assert.deepEqual(dispatched, []);
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
  const { ticketSha256, ticket, tunnelId, host: label, ...rest } = r.json;
  assert.equal(ticket, ticketSha256); assert.equal(label, tunnelId);
  assert.deepEqual(rest, { dryRun: true, session: S, chat: C, turnId: "t1", hostScope: `${URL_()}/`, envelope: { channel: C, action: { type: "chat/turnResume", turnId: "t1" } } });
  verifyTicket(dir, ticket, "resume", resumeTicketPreimage({ v: 1, command: "resume", hostScope: `${URL_()}/`, sessionUri: S, turnId: "t1" }), { what: "t" });
  // A dry-run can check a ticket without spending it.
  assert.equal((await run(dir, argv("--dry-run", "--ticket-sha256", ticket))).json.ticketSha256, ticket);
  assert.equal(consumed(dir), 0);
});

test("resume live: one chat/turnResume on the chat, verified, ticket spent, gates off, logged", async () => {
  const dir = home(); const ticket = await mint(dir);
  const r = await run(dir, argv("--ticket-sha256", ticket));
  assert.equal(r.exit, undefined, r.err);
  assert.deepEqual(dispatched, [{ channel: C, action: { type: "chat/turnResume", turnId: "t1" } }]);
  assert.equal(r.json.dispatched.type, "chat/turnResume"); assert.equal(r.json.dispatched.verified, true); assert.equal(r.json.gatesOff, true);
  assert.equal(host.chat.activeTurn?.id, "t1");
  assert.equal(consumed(dir), 1);
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
  const log = readFileSync(join(dir, ".action-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(log.map((e) => [e.command, e.phase]), [["resume", "intent"], ["resume", "outcome"]]);
  assert.equal(log[1].certainty, "verified"); assert.equal(log[1].ticket, ticket); assert.deepEqual(log[1].params.turnId, "t1");
  // Single use, even against the same turn failed again.
  host.chat = chatOf();
  const again = await run(dir, argv("--ticket-sha256", ticket));
  assert.equal(again.json.error, "sha-mismatch"); assert.equal(dispatched.length, 1);
});

test("resume live: a turn that fails again at once is still verified (the echo, not a running turn)", async () => {
  const dir = home(); const ticket = await mint(dir); host.mode = "refail";
  const r = await run(dir, argv("--ticket-sha256", ticket));
  assert.equal(r.exit, undefined, r.err); assert.equal(r.json.dispatched.verified, true);
  assert.equal(host.chat.turns.at(-1)?.state, "error");
});

test("resume live: a different failed turn than the ticket names is refused, unspent, nothing dispatched", async () => {
  const dir = home(); const ticket = await mint(dir);
  host.chat = chatOf({ turns: [failed("t1"), failed("t2")] });
  const r = await run(dir, argv("--ticket-sha256", ticket));
  assert.equal(r.exit, 1); assert.equal(r.json.error, "sha-mismatch");
  assert.deepEqual(dispatched, []); assert.equal(consumed(dir), 0);
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
});

test("resume canaries: every state the host would refuse stops before dispatch with the ticket unspent", async () => {
  const cases: [string, Record<string, unknown>, RegExp, number?][] = [
    ["turn in flight", { activeTurn: { id: "t9", startedAt: "2026-12-25T10:00:00.000Z", message: { text: "x", origin: { kind: "user" } }, responseParts: [] } }, /a turn is in flight \(t9\)/],
    ["no turns", { turns: [] }, /has no turns/],
    ["latest turn completed", { turns: [failed(), turn("t2", "complete", [])] }, /t2 did not fail/],
    ["error not resumable", { turns: [turn("t1", "error", [{ ...LIMIT, resumable: false }])] }, /not in an error the host can resume/],
    ["error is not the last part", { turns: [turn("t1", "error", [LIMIT, { kind: "markdown", id: "p", content: "x" }])] }, /not in an error the host can resume/],
    ["read-only chat", { interactivity: "read-only" }, /takes no input/],
    ["archived session", {}, /is archived/, 1 | 64],
  ];
  for (const [what, over, message, status] of cases) {
    host.chat = chatOf(); host.sessionStatus = 1;
    const dir = home(); const ticket = await mint(dir);
    host.chat = chatOf(over); host.sessionStatus = status ?? 1;
    for (const args of [["--ticket-sha256", ticket], ["--dry-run"]]) {
      const r = await run(dir, argv(...args));
      assert.equal(r.exit, 1, what); assert.equal(r.json.error, "host-error", what); assert.match(r.json.message, message, what);
    }
    assert.equal(consumed(dir), 0, what);
  }
  assert.deepEqual(dispatched, []);
});

test("resume live: a host refusal is host-refused with its reason; silence and another client's resume are timeouts", async () => {
  for (const [mode, code, message] of [
    ["refuse", "host-refused", /not the latest resumable errored turn/],
    ["silent", "timeout", /outcome UNKNOWN/],
    ["other", "timeout", /outcome UNKNOWN/],
  ] as const) {
    host.chat = chatOf(); host.mode = "apply";
    const dir = home(); const ticket = await mint(dir); host.mode = mode;
    const r = await run(dir, argv("--ticket-sha256", ticket));
    assert.equal(r.exit, 1, mode); assert.equal(r.json.error, code, mode); assert.match(r.json.message, message, mode);
    assert.equal(r.json.dispatched.verified, false, mode); assert.equal(r.json.gatesOff, true, mode);
    assert.equal(existsSync(join(dir, ".write-enabled")), false, mode);
  }
});

test("resume gates: allowlist and ticket are required before any I/O; a gate already held refuses unspent", async () => {
  const dir = home([]);
  assert.equal((await run(dir, argv("--dry-run"))).json.error, "not-allowlisted");
  assert.equal((await run(dir, argv())).json.error, "usage");
  const busy = home(); const ticket = await mint(busy);
  writeFileSync(join(busy, ".write-enabled"), "another run");
  assert.equal((await run(busy, argv("--ticket-sha256", ticket))).json.error, "gate-disabled");
  assert.equal(consumed(busy), 0); assert.equal(readFileSync(join(busy, ".write-enabled"), "utf8"), "another run");
  assert.deepEqual(dispatched, []);
});

test("resume ticket: keyed, resume domain, binds host scope + session + turn", () => {
  const dir = home(); const env: ResumeTicketEnvelope = { v: 1, command: "resume", hostScope: "tunnel:x", sessionUri: S, turnId: "t1" };
  const ticket = mintResumeTicket(dir, env); const what = { what: "resume ticket" };
  verifyTicket(dir, ticket, "resume", resumeTicketPreimage(env), what);
  for (const other of [{ hostScope: "tunnel:y" }, { sessionUri: "ahp-session:/other" }, { turnId: "t2" }]) {
    assert.throws(() => verifyTicket(dir, ticket, "resume", resumeTicketPreimage({ ...env, ...other }), what));
  }
  assert.throws(() => verifyTicket(dir, ticket, "cancel", resumeTicketPreimage(env), what));
});

test("resume: exact action shape, flags, and the transport gate", () => {
  assert.deepEqual(buildTurnResumeAction("t1"), { type: "chat/turnResume", turnId: "t1" });
  assert.deepEqual(resumableTurn(chatOf()), { turnId: "t1" });
  assert.throws(() => validateFlags("resume", ["--session", S, "--turn", "t1"]), /unknown or unsupported flag/, "the turn is read, never passed");
  assert.match(COMMANDS.resume.usage, /--ticket-sha256 <ticket> \[--dry-run\]/);
  const msg = { jsonrpc: "2.0", method: "dispatchAction", params: { channel: C, clientSeq: 1, action: buildTurnResumeAction("t1") } };
  assert.throws(() => assertAllowed(msg), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg, { enabled: true, channels: new Set([S]) }), CapabilityDeniedError);
  assertAllowed(msg, { enabled: true, channels: new Set([C]) });
});
