/** Gate guard (D-0808): a send that would abort an open gate is refused
 *  unless --abort-gate is passed.
 *
 *  Fake host: a local WebSocketServer whose channel states run through the
 *  protocol's own reducers. Every scenario raises a FRESH gate (new id, new
 *  session, new state dir) and asserts it is open on the host before the
 *  send, so no pass here can come from a session with nothing to abort.
 *
 *  Zero spend is asserted from both sides: the consumed-ticket directory,
 *  and the action log (one refused outcome, no intent line). "Nothing
 *  dispatched" is read from the host's received frames. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { chatReducer, sessionReducer, SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import type { ChatState } from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { main } from "../src/cli.js";
import { ACTION_LOG_FILE, type ActionLogEntry } from "../src/action-log.js";
import { openDirectTransport } from "../src/direct-transport.js";
import { parseDirectUrl, TOKEN_ENV } from "../src/direct.js";
import { buildSendTicketEnvelope, sendTicketPreimage, TARGET_POLICY_FILE } from "../src/envelope.js";
import { answerWatch, attributeClosures, canAbortGate, closedGates, collectOpenGates, gateLabel, guardsMode } from "../src/gate-guard.js";
import { collectPendingGates } from "../src/gates.js";
import { Secret } from "../src/github-device-auth.js";
import { McpContext, type HostConnection } from "../src/mcp/context.js";
import { McpCore } from "../src/mcp/core.js";
import { buildTools } from "../src/mcp/tools.js";
import { buildTurnCancelledAction, buildTurnStartedAction, dispatchPrompt, GateOpenError, planPrompt, recheckGates, SEND_MODES, SEND_TIMING, settledByAbort, sha256Hex, type DispatchResult, type SendMode } from "../src/prompt.js";
import { envelopeSpendCount, mintStandingEnvelope } from "../src/standing-envelope.js";
import { CONSUMED_DIR, mintTicket } from "../src/tickets.js";

type AnyRec = Record<string, any>;
delete process.env[TOKEN_ENV];
const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-gate-guard-"));
const TOKEN = "gate-guard-token-SENSITIVE-7a1c";
const TOKEN_FILE = join(ROOT_TMP, "token"); writeFileSync(TOKEN_FILE, TOKEN);
const TEXT = "the approved message\n";
const TEXT_FILE = join(ROOT_TMP, "text.md"); writeFileSync(TEXT_FILE, TEXT);

// ---- host ----

const states = new Map<string, AnyRec>();
const unreadable = new Set<string>();
/** Holds back the host's next answer to a subscribe on this chat. */
const slowRead = new Map<string, () => Promise<void>>();
/** Chats whose host takes a send without ever showing the message in chat
 *  state (the D-0808 shape), and what that host does instead. */
const silent = new Map<string, () => void>();
/** Chats whose host will not cancel: it says why, or ("") says nothing. */
const keepsTurn = new Map<string, string>();
const dispatched: { channel: string; action: AnyRec; origin: AnyRec }[] = [];
const subscribers = new Map<string, Set<WebSocket>>();
let seq = 1;
let wss: WebSocketServer; let port = 0;

/** Apply an action to the host's state and tell every subscriber. */
function emit(channel: string, action: AnyRec, origin?: AnyRec): void {
  const reduce = (channel.startsWith("ahp-session:") ? sessionReducer : chatReducer) as unknown as (s: AnyRec, a: AnyRec) => AnyRec;
  states.set(channel, reduce(states.get(channel)!, action));
  for (const ws of subscribers.get(channel) ?? []) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel, action, serverSeq: ++seq, ...(origin ? { origin } : {}) } }));
}
before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let clientId = "";
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("close", () => { for (const s of subscribers.values()) s.delete(ws); });
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: AnyRec };
      const ch = String(f.params?.channel ?? "");
      if (f.method === "initialize") { clientId = f.params!.clientId; return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] }); }
      if (f.method === "subscribe") {
        const state = ch === "ahp-root://" ? { agents: [], activeSessions: [] } : unreadable.has(ch) ? undefined : states.get(ch);
        if (!subscribers.has(ch)) subscribers.set(ch, new Set());
        subscribers.get(ch)!.add(ws);
        const answer = () => reply(f.id, state ? { snapshot: { state, serverSeq: seq } } : {});
        const hold = slowRead.get(ch);
        if (!hold) return answer();
        slowRead.delete(ch); void hold().then(answer); return;
      }
      if (f.method === "dispatchAction") {
        const action = f.params!.action as AnyRec;
        dispatched.push({ channel: ch, action, origin: { clientId, clientSeq: f.params!.clientSeq } });
        const keeps = action.type === "chat/turnCancelled" ? keepsTurn.get(ch) : undefined;
        if (keeps !== undefined) { if (keeps) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: ch, action, serverSeq: ++seq, origin: { clientId, clientSeq: f.params!.clientSeq }, rejectionReason: keeps } })); return; }
        const quiet = silent.get(ch);
        if (quiet && action.type !== "chat/turnCancelled") { setTimeout(quiet, 30); return; }
        emit(ch, action, { clientId, clientSeq: f.params!.clientSeq });
        // The backend takes a steer at once and drops what it was doing,
        // the held confirmation included.
        const turn = states.get(ch)?.activeTurn;
        if (action.type === "chat/pendingMessageSet" && action.kind === "steering" && turn) setTimeout(() => emit(ch, buildTurnCancelledAction(turn.id, 1) as AnyRec), 80);
        return;
      }
      if (f.id !== undefined) reply(f.id, {});
    });
  });
});
after(() => { wss.close(); rmSync(ROOT_TMP, { recursive: true, force: true }); });

const toolPart = (id: string): AnyRec => ({ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: id, toolName: "bash", displayName: "Bash", invocationMessage: "Run it", toolInput: "SENSITIVE-INPUT-5521", confirmationTitle: "Run in terminal" } });
const resultPart = (id: string): AnyRec => ({ kind: "toolCall", toolCall: { status: "pending-result-confirmation", toolCallId: id, toolName: "bash", displayName: "Bash", invocationMessage: "Ran it", toolInput: "SENSITIVE-INPUT-5521", confirmed: "user-action", success: true, pastTenseMessage: "Ran it", content: [{ type: "text", text: "SENSITIVE-INPUT-RESULT" }] } });
const inputPart = (id: string): AnyRec => ({ kind: "inputRequest", request: { id, message: "Pick one", questions: [{ id: "q", kind: "boolean", message: "Proceed?" }] } });
const turnWith = (parts: AnyRec[]): AnyRec => ({ id: `turn-${randomUUID()}`, startedAt: new Date(Date.now() - 5000).toISOString(), message: { text: "work", origin: { kind: "user" } }, responseParts: parts, usage: undefined });

interface Scene { session: string; chat: string; sibling: string; gate: string; dir: string }
/** A new session with one running turn and, by default, one fresh open gate
 *  on it; or the gate on a second chat of the same session. `ghost` lists a
 *  second chat that cannot be read and that the host says nothing about. */
function scene(o: { gate?: "tool" | "input" | "result" | "none"; on?: "chat" | "sibling"; idle?: boolean; inputNeeded?: boolean; ghost?: boolean } = {}): Scene {
  const s = { session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, sibling: `ahp-chat:/${randomUUID()}`, gate: `gate-${randomUUID()}`, dir: mkdtempSync(join(ROOT_TMP, "state-")) };
  const part = (o.gate === "input" ? inputPart : o.gate === "result" ? resultPart : toolPart)(s.gate);
  const parts = o.gate === "none" ? [] : [part];
  if (o.ghost) unreadable.add(s.sibling);
  const sib = o.on === "sibling";
  states.set(s.chat, { resource: s.chat, title: "Chat", turns: [], ...(o.idle ? {} : { activeTurn: turnWith(sib ? [] : parts) }) });
  if (sib) states.set(s.sibling, { resource: s.sibling, title: "Sub", turns: [], activeTurn: turnWith(parts) });
  states.set(s.session, {
    resource: s.session, provider: "scripted", title: "Gated", status: 1, lifecycle: "ready", activeClients: [], customizations: [],
    chats: [{ resource: s.chat }, ...(sib || o.ghost ? [{ resource: s.sibling }] : [])], defaultChat: s.chat,
    ...(o.inputNeeded ? { inputNeeded: [{ kind: "toolConfirmation", id: "in-1", chat: s.sibling, turnId: "t", toolCall: part.toolCall }] } : {}),
  });
  if (o.gate !== "none") assert.equal(openOnHost(s, sib ? s.sibling : s.chat), true, "precondition: the gate is open");
  return s;
}
/** Read from the host's own state, not through the guard's reader. */
const openOnHost = (s: Scene, chat = s.chat): boolean => (states.get(chat)?.activeTurn?.responseParts ?? []).some((p: AnyRec) =>
  (p.toolCall?.toolCallId === s.gate && /^pending-/.test(p.toolCall.status)) || (p.request?.id === s.gate && p.response === undefined));

// ---- CLI ----

const target = () => ["--url", `ws://127.0.0.1:${port}`, "--token-file", TOKEN_FILE];
async function run(dir: string, argv: string[]): Promise<{ code: number; json: AnyRec; out: string; err: string; writes: AnyRec[] }> {
  const out: string[] = []; const err: string[] = []; const start = dispatched.length;
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const priorCode = process.exitCode, priorHome = process.env.AHP_DEVTUNNEL_HOME;
  process.exitCode = undefined; process.env.AHP_DEVTUNNEL_HOME = dir;
  try {
    await main(argv);
    let json: AnyRec = {}; try { json = JSON.parse(out.join("\n")); } catch { /* text run */ }
    return { code: Number(process.exitCode ?? 0), json, out: out.join("\n"), err: err.join("\n"), writes: dispatched.slice(start).map((d) => d.action) };
  } finally {
    process.exitCode = priorCode; mock.restoreAll();
    if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome;
  }
}
const argvOf = (s: Scene, verb: string, mode: SendMode | undefined, ...extra: string[]) => [verb, ...target(), "--session", s.session, "--text-file", TEXT_FILE, ...(mode ? ["--mode", mode] : []), ...extra, "--json"];
const logOf = (dir: string): ActionLogEntry[] => { const p = join(dir, ACTION_LOG_FILE); return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ActionLogEntry) : []; };
const spent = (dir: string): string[] => { const p = join(dir, CONSUMED_DIR); return existsSync(p) ? readdirSync(p) : []; };
const ticketFlag = (verb: string) => (verb === "prompt" ? "--confirm-sha256" : "--ticket-sha256");
/** `prompt` leaves its write gate to the operator; send and steer raise their own. */
function allow(s: Scene, verb: string): void { if (verb === "prompt") { writeFileSync(join(s.dir, ".write-enabled"), "", { mode: 0o600 }); writeFileSync(join(s.dir, ".write-sessions"), `${s.session}\n`, { mode: 0o600 }); } }
async function mint(s: Scene, verb: string, mode: SendMode | undefined, ...extra: string[]): Promise<{ ticket: string; dry: AnyRec }> {
  allow(s, verb);
  const r = await run(s.dir, argvOf(s, verb, mode, ...extra, "--dry-run"));
  assert.equal(r.code, 0, r.err); assert.equal(typeof r.json.ticket, "string"); assert.equal(r.writes.length, 0);
  return { ticket: r.json.ticket, dry: r.json };
}
/** Zero spend, three ways: no consumed ticket, one refused log line with no
 *  intent, no write frame at the host. Returns the log line's params. */
function assertZeroSpend(s: Scene, r: Awaited<ReturnType<typeof run>>, linesBefore: number, code: string): AnyRec {
  assert.equal(r.code, 1, r.out); assert.equal(r.json.error, code, r.err);
  assert.deepEqual(spent(s.dir), [], "no ticket file consumed");
  const added = logOf(s.dir).slice(linesBefore);
  assert.deepEqual(added.map((l) => [l.phase, l.result]), [["outcome", "refused"]], "one refused line, no intent");
  assert.equal(r.writes.length, 0, "nothing dispatched");
  return added[0].params as AnyRec;
}
/** Refused by the guard, naming the gate; nothing spent, nothing sent. */
function assertRefused(s: Scene, r: Awaited<ReturnType<typeof run>>, linesBefore: number, chat = s.chat): void {
  const params = assertZeroSpend(s, r, linesBefore, "gate-open");
  assert.equal(r.json.openGates[0].id, s.gate); assert.equal(r.json.openGates[0].chat, chat);
  assert.ok(r.err.includes(s.gate), "the message names the gate");
  assert.ok(!`${r.out}${r.err}`.includes("SENSITIVE-INPUT"), "tool input is never printed");
  assert.ok(String(params.refusedGate).includes(s.gate), "the log names the gate it protected");
  assert.equal(openOnHost(s, chat), true, "the gate survives");
}

// ---- unit ----

test("every send mode is classified: queue alone is unguarded, only steer and stop-and-send take --abort-gate", () => {
  assert.deepEqual(SEND_MODES.filter((m) => !guardsMode(m)), ["queue"]);
  assert.deepEqual(SEND_MODES.filter(canAbortGate), ["steer", "stop-and-send"]);
});

// ---- Foil's fixtures ----

for (const [verb, mode] of [["steer", "steer"], ["send", "steer"], ["send", "stop-and-send"], ["prompt", "steer"], ["prompt", "stop-and-send"]] as const) {
  test(`fixture 1: ${verb} --mode ${mode} into a gated session is refused, spends nothing, and the gate survives`, async () => {
    const s = scene();
    const { ticket, dry } = await mint(s, verb, mode);
    assert.equal(dry.openGates[0].id, s.gate, "dry-run surfaces the gate"); assert.equal(dry.gateGuard, "live-refuses");
    const lines = logOf(s.dir).length;
    assertRefused(s, await run(s.dir, argvOf(s, verb, mode, ticketFlag(verb), ticket)), lines);
    if (verb !== "prompt") assert.equal(existsSync(join(s.dir, ".write-enabled")), false, "gate files restored");
  });
}

test("fixture 1: under a target policy the host-bound confirm ticket is not spent either", async () => {
  const s = scene();
  writeFileSync(join(s.dir, TARGET_POLICY_FILE), JSON.stringify({ targets: [{ url: `ws://127.0.0.1:${port}` }] }));
  const { ticket, dry } = await mint(s, "send", "steer");
  assert.equal(typeof dry.confirmSha256, "string");
  const lines = logOf(s.dir).length;
  assertRefused(s, await run(s.dir, argvOf(s, "send", "steer", "--ticket-sha256", ticket, "--confirm-sha256", dry.confirmSha256)), lines);
});

for (const mode of ["queue", undefined] as const) {
  test(`fixture 2: steer ${mode ? "--mode queue" : "with no --mode (defaults to queue)"} is accepted and the gate survives`, async () => {
    const s = scene();
    const { ticket, dry } = await mint(s, "steer", mode);
    assert.equal("gateGuard" in dry, false);
    const r = await run(s.dir, argvOf(s, "steer", mode, "--ticket-sha256", ticket));
    assert.equal(r.code, 0, r.err); assert.equal(r.json.dispatched.verified, true);
    assert.deepEqual(r.writes.map((a) => [a.type, a.kind]), [["chat/pendingMessageSet", "queued"]]);
    assert.equal(spent(s.dir).length, 1); assert.equal(openOnHost(s), true, "the gate survives");
  });
}

for (const [verb, mode, sends] of [["steer", "steer", ["chat/pendingMessageSet"]], ["send", "stop-and-send", ["chat/turnCancelled", "chat/turnStarted"]], ["prompt", "stop-and-send", ["chat/turnCancelled", "chat/turnStarted"]]] as const) {
  test(`fixture 3: ${verb} --mode ${mode} --abort-gate goes through, aborts the gate, and the log names it`, async () => {
    const s = scene();
    const { ticket, dry } = await mint(s, verb, mode, "--abort-gate");
    assert.equal(dry.gateGuard, "will-abort"); assert.equal(openOnHost(s), true, "a dry-run aborts nothing");
    const r = await run(s.dir, argvOf(s, verb, mode, "--abort-gate", ticketFlag(verb), ticket));
    assert.equal(r.code, 0, r.err); assert.deepEqual(r.writes.map((a) => a.type), [...sends]);
    assert.equal(r.json.abortedGates[0].id, s.gate); assert.equal(openOnHost(s), false, "the gate is gone");
    assert.equal(spent(s.dir).length, 1);
    const [intent, outcome] = logOf(s.dir).slice(-2);
    assert.equal(intent.phase, "intent"); assert.ok(String((intent.params as AnyRec).abortGate).includes(s.gate), "intent names the gate before the dispatch");
    assert.equal(outcome.phase, "outcome"); assert.equal(outcome.result, "ok"); assert.ok(String((outcome.params as AnyRec).abortedGate).includes(s.gate));
  });
}

// ---- SG-2: the ticket covers --abort-gate ----

for (const [verb, mode] of [["steer", "steer"], ["send", "steer"], ["send", "stop-and-send"], ["prompt", "steer"], ["prompt", "stop-and-send"]] as const) {
  test(`SG-2: ${verb} --mode ${mode}: a ticket minted without --abort-gate refuses the flag; minted with it, it survives a refusal and then works`, async () => {
    const s = scene();
    const live = (ticket: string, ...extra: string[]) => run(s.dir, argvOf(s, verb, mode, ...extra, ticketFlag(verb), ticket));
    const without = (await mint(s, verb, mode)).ticket;
    let lines = logOf(s.dir).length;
    assertZeroSpend(s, await live(without, "--abort-gate"), lines, "sha-mismatch");
    assert.equal(openOnHost(s), true, "the gate survives");
    // Fixture 3's flow: a refusal leaves the ticket unspent, and that same
    // ticket then goes through — because the flag was bound at mint.
    const bound = (await mint(s, verb, mode, "--abort-gate")).ticket;
    lines = logOf(s.dir).length;
    // prompt checks its ticket before it connects, so there the mismatch speaks first.
    assertZeroSpend(s, await live(bound), lines, verb === "prompt" ? "sha-mismatch" : "gate-open");
    assert.equal(openOnHost(s), true, "the gate survives");
    const r = await live(bound, "--abort-gate");
    assert.equal(r.code, 0, r.err); assert.equal(r.json.abortedGates[0].id, s.gate);
    assert.equal(openOnHost(s), false); assert.equal(spent(s.dir).length, 1);
  });
}

test("SG-2: with no gate open, a ticket minted with --abort-gate still refuses a run without it", async () => {
  const s = scene({ gate: "none" });
  const { ticket } = await mint(s, "send", "steer", "--abort-gate");
  const lines = logOf(s.dir).length;
  assertZeroSpend(s, await run(s.dir, argvOf(s, "send", "steer", "--ticket-sha256", ticket)), lines, "sha-mismatch");
});

test("SG-2: under a target policy the mismatch spends neither the ticket nor the host-bound confirm", async () => {
  const s = scene();
  writeFileSync(join(s.dir, TARGET_POLICY_FILE), JSON.stringify({ targets: [{ url: `ws://127.0.0.1:${port}` }] }));
  const { ticket, dry } = await mint(s, "send", "steer");
  const lines = logOf(s.dir).length;
  assertZeroSpend(s, await run(s.dir, argvOf(s, "send", "steer", "--abort-gate", "--ticket-sha256", ticket, "--confirm-sha256", dry.confirmSha256)), lines, "sha-mismatch");
});

test("SG-2: a dry-run checks a presented ticket the way the live run would", async () => {
  const s = scene();
  const { ticket } = await mint(s, "send", "steer");
  const dry = (...extra: string[]) => run(s.dir, argvOf(s, "send", "steer", ...extra, "--ticket-sha256", ticket, "--dry-run"));
  assert.equal((await dry()).code, 0); assert.equal((await dry("--abort-gate")).json.error, "sha-mismatch");
});

test("SG-2: queue and immediate envelopes are byte-for-byte what they were; steer and stop-and-send carry the flag", () => {
  const pre = (mode: SendMode, abortGate?: boolean) => sendTicketPreimage(buildSendTicketEnvelope({ hostScope: "ws://h/", sessionUri: "ahp-session:/s", textSha256: "t", attachments: [], mode, agent: undefined, model: undefined, cancelTurnId: undefined, ...(abortGate !== undefined ? { abortGate } : {}) }));
  for (const mode of ["queue", "immediate"] as const) assert.equal(pre(mode), `{"agent":null,"attachments":[],"cancelTurnId":null,"command":"send","hostScope":"ws://h/","mode":"${mode}","model":null,"sessionUri":"ahp-session:/s","textSha256":"t","v":1}`);
  for (const mode of ["steer", "stop-and-send"] as const) {
    assert.match(pre(mode), /^\{"abortGate":false,/); assert.match(pre(mode, true), /^\{"abortGate":true,/); assert.equal(pre(mode), pre(mode, false));
  }
});

// ---- which modes abort a gate ----

test("pin: stop-and-send's turnCancelled ends the gate; so would a turnStarted over the running turn; a queued message does not", () => {
  const s = scene();
  const chat = states.get(s.chat) as unknown as ChatState;
  const after = (a: AnyRec) => collectPendingGates(chatReducer(chat, a as never), s.chat).length;
  assert.equal(after(buildTurnCancelledAction((chat.activeTurn as AnyRec).id, 1) as AnyRec), 0);
  assert.equal(after(buildTurnStartedAction("over it") as unknown as AnyRec), 0);
  assert.equal(after({ type: "chat/pendingMessageSet", kind: "queued", id: "p", message: { text: "x", origin: { kind: "user" } } }), 1);
});

test("pin: immediate never proceeds over a gate, on dry-run or live, and --abort-gate does not unlock it", async () => {
  const s = scene();
  const dry = await run(s.dir, argvOf(s, "send", "immediate", "--dry-run"));
  assert.equal(dry.json.error, "gate-open"); assert.equal(dry.json.openGates[0].id, s.gate); assert.equal(dry.json.ticket, undefined);
  const env = buildSendTicketEnvelope({ hostScope: `ws://127.0.0.1:${port}/`, sessionUri: s.session, textSha256: sha256Hex(TEXT), attachments: [], mode: "immediate", agent: undefined, model: undefined, cancelTurnId: undefined });
  const ticket = mintTicket(s.dir, "send", sendTicketPreimage(env));
  const lines = logOf(s.dir).length;
  assertRefused(s, await run(s.dir, argvOf(s, "send", "immediate", "--ticket-sha256", ticket)), lines);
});

for (const mode of ["queue", "immediate", undefined] as const) {
  test(`--abort-gate with ${mode ?? "steer's default mode"} is a usage error, nothing sent`, async () => {
    const s = scene();
    const r = await run(s.dir, argvOf(s, "steer", mode, "--abort-gate", "--dry-run"));
    assert.equal(r.code, 1); assert.equal(r.json.error, "usage"); assert.match(r.err, /--abort-gate applies to --mode steer or stop-and-send only/);
    assert.equal(r.writes.length, 0); assert.equal(openOnHost(s), true);
  });
}

// ---- ungated sends are unchanged ----

for (const [mode, idle] of [["steer", false], ["steer", true], ["stop-and-send", false], ["immediate", true]] as const) {
  test(`no gate: ${mode} into ${idle ? "an idle" : "a busy"} session still sends`, async () => {
    const s = scene({ gate: "none", idle });
    const { ticket, dry } = await mint(s, "send", mode);
    assert.equal("openGates" in dry, false);
    const r = await run(s.dir, argvOf(s, "send", mode, "--ticket-sha256", ticket));
    assert.equal(r.code, 0, r.err); assert.equal(r.json.dispatched.verified, true); assert.equal(spent(s.dir).length, 1);
  });
}

test("--abort-gate with no gate open sends, and the log says none was open", async () => {
  const s = scene({ gate: "none" });
  const { ticket } = await mint(s, "steer", "steer", "--abort-gate");
  const r = await run(s.dir, argvOf(s, "steer", "steer", "--abort-gate", "--ticket-sha256", ticket));
  assert.equal(r.code, 0, r.err);
  const last = logOf(s.dir).at(-1)!.params as AnyRec;
  assert.equal(last.abortGate, "none open"); assert.equal("abortedGate" in last, false);
});

test("prompt: a spent ticket is still refused in a guarded mode, nothing sent", async () => {
  const s = scene({ gate: "none" });
  const { ticket } = await mint(s, "prompt", "steer");
  assert.equal((await run(s.dir, argvOf(s, "prompt", "steer", "--confirm-sha256", ticket))).code, 0);
  const again = await run(s.dir, argvOf(s, "prompt", "steer", "--confirm-sha256", ticket));
  assert.equal(again.json.error, "sha-mismatch"); assert.equal(again.writes.length, 0);
});

// ---- gates the target chat does not show ----

test("an unanswered input request is a gate too", async () => {
  const s = scene({ gate: "input" });
  const { ticket, dry } = await mint(s, "steer", "steer");
  assert.equal(dry.openGates[0].kind, "input");
  const lines = logOf(s.dir).length;
  assertRefused(s, await run(s.dir, argvOf(s, "steer", "steer", "--ticket-sha256", ticket)), lines);
});

for (const mode of ["steer", "stop-and-send"] as const) {
  test(`a gate on another chat of the session refuses ${mode}`, async () => {
    const s = scene({ on: "sibling" });
    const { ticket } = await mint(s, "send", mode);
    const lines = logOf(s.dir).length;
    assertRefused(s, await run(s.dir, argvOf(s, "send", mode, "--ticket-sha256", ticket)), lines, s.sibling);
  });
}

test("a sibling chat that cannot be read is refused on the host's inputNeeded entry, naming that gate", async () => {
  const listed = scene({ on: "sibling", inputNeeded: true }); unreadable.add(listed.sibling);
  const { ticket } = await mint(listed, "steer", "steer");
  const lines = logOf(listed.dir).length;
  assertRefused(listed, await run(listed.dir, argvOf(listed, "steer", "steer", "--ticket-sha256", ticket)), lines, listed.sibling);
});

// ---- SG-1: an unreadable chat proves nothing ----

for (const [verb, mode] of [["steer", "steer"], ["send", "stop-and-send"], ["prompt", "steer"]] as const) {
  test(`SG-1: ${verb} --mode ${mode} with an unreadable chat and no listed gate is refused, naming the chat, nothing spent`, async () => {
    const s = scene({ gate: "none", ghost: true });
    const { ticket, dry } = await mint(s, verb, mode);
    assert.deepEqual(dry.unreadableChats, [s.sibling]); assert.equal(dry.gateGuard, "live-refuses"); assert.equal("openGates" in dry, false);
    const lines = logOf(s.dir).length;
    const r = await run(s.dir, argvOf(s, verb, mode, ticketFlag(verb), ticket));
    const params = assertZeroSpend(s, r, lines, "gate-open");
    assert.deepEqual(r.json.unreadableChats, [s.sibling]); assert.deepEqual(r.json.openGates, []);
    assert.ok(r.json.message.includes(s.sibling), "the refusal names the chat"); assert.ok(r.err.includes(s.sibling));
    assert.equal(params.unreadableChats, s.sibling); assert.equal("refusedGate" in params, false, "no gate is claimed");
  });
}

test("SG-1: with a gate open as well, the refusal names both", async () => {
  const s = scene({ ghost: true });
  const { ticket } = await mint(s, "steer", "steer");
  const lines = logOf(s.dir).length;
  const r = await run(s.dir, argvOf(s, "steer", "steer", "--ticket-sha256", ticket));
  assertRefused(s, r, lines);
  assert.deepEqual(r.json.unreadableChats, [s.sibling]); assert.ok(r.json.message.includes(s.sibling));
  assert.match(r.json.message, /no ticket spent; answer the gate first and retry once the chat can be read, use --mode queue, or have the operator abort it deliberately/);
});

for (const gate of ["none", "tool"] as const) {
  test(`SG-1: --abort-gate proceeds past an unreadable chat (${gate === "none" ? "no gate seen" : "a gate open too"}); the log names the gate state and the chat`, async () => {
    const s = scene({ gate, ghost: true });
    const { ticket, dry } = await mint(s, "steer", "steer", "--abort-gate");
    assert.equal(dry.gateGuard, gate === "none" ? "may-abort" : "will-abort");
    const r = await run(s.dir, argvOf(s, "steer", "steer", "--abort-gate", "--ticket-sha256", ticket));
    assert.equal(r.code, 0, r.err); assert.equal(r.json.dispatched.verified, true); assert.equal(spent(s.dir).length, 1);
    const pair = logOf(s.dir).slice(-2); assert.deepEqual(pair.map((l) => l.phase), ["intent", "outcome"]);
    for (const { params } of pair as unknown as { params: AnyRec }[]) {
      assert.equal(params.unreadableChats, s.sibling);
      if (gate === "none") { assert.equal(params.abortGate, "none seen", "never 'none open': that was not read"); assert.equal("abortedGate" in params, false); }
      else assert.ok(params.abortGate.includes(s.gate));
    }
  });
}

test("--abort-gate: a gate the host lists on an unreadable chat is logged as gateStateUnknown, never as still open", async () => {
  const s = scene({ on: "sibling", inputNeeded: true }); unreadable.add(s.sibling);
  const { ticket } = await mint(s, "steer", "steer", "--abort-gate");
  const r = await run(s.dir, argvOf(s, "steer", "steer", "--abort-gate", "--ticket-sha256", ticket));
  assert.equal(r.code, 0, r.err);
  const last = logOf(s.dir).at(-1)!; const params = last.params as AnyRec;
  assert.equal(last.phase, "outcome"); assert.equal(params.gateStateUnknown, `tool-confirmation:${s.gate}@${s.sibling}`);
  for (const claim of ["gateStillOpen", "abortedGate", "gateAnswered"]) assert.equal(claim in params, false, claim);
  assert.equal(r.json.gatesStateUnknown[0].id, s.gate); assert.equal("gatesStillOpen" in r.json, false); assert.deepEqual(r.json.abortedGates, []);
  assert.match(r.err, /state unknown \(chat could not be read\)/); assert.ok(!r.err.includes("still open"));
});

test("--abort-gate: a gate read back as still open is still logged as gateStillOpen", async () => {
  const s = scene({ on: "sibling" }); // the steer ends the target chat's turn; the sibling's gate stays
  const { ticket } = await mint(s, "steer", "steer", "--abort-gate");
  const r = await run(s.dir, argvOf(s, "steer", "steer", "--abort-gate", "--ticket-sha256", ticket));
  assert.equal(r.code, 0, r.err); assert.equal(openOnHost(s, s.sibling), true);
  const params = logOf(s.dir).at(-1)!.params as AnyRec;
  assert.equal(params.gateStillOpen, `tool-confirmation:${s.gate}@${s.sibling}`); assert.equal("gateStateUnknown" in params, false);
});

test("SG-1: queue mode does not look, so an unreadable chat changes nothing for it", async () => {
  const s = scene({ ghost: true });
  const { ticket, dry } = await mint(s, "steer", "queue");
  assert.equal("unreadableChats" in dry, false);
  const r = await run(s.dir, argvOf(s, "steer", "queue", "--ticket-sha256", ticket));
  assert.equal(r.code, 0, r.err); assert.equal(openOnHost(s), true);
});

// ---- SG-3: result confirmations ----

for (const mode of ["steer", "stop-and-send"] as const) {
  test(`SG-3: a tool result awaiting confirmation refuses ${mode}; --abort-gate aborts it and the log names it`, async () => {
    const s = scene({ gate: "result" });
    const { ticket, dry } = await mint(s, "send", mode);
    assert.equal(dry.openGates[0].kind, "result-confirmation"); assert.equal(dry.openGates[0].tool, "bash");
    const lines = logOf(s.dir).length;
    assertRefused(s, await run(s.dir, argvOf(s, "send", mode, "--ticket-sha256", ticket)), lines);
    const bound = (await mint(s, "send", mode, "--abort-gate")).ticket;
    const r = await run(s.dir, argvOf(s, "send", mode, "--abort-gate", "--ticket-sha256", bound));
    assert.equal(r.code, 0, r.err); assert.equal(openOnHost(s), false);
    assert.equal((logOf(s.dir).at(-1)!.params as AnyRec).abortedGate, `result-confirmation:${s.gate}@${s.chat}`);
  });
}

test("SG-3: on an unreadable chat the host's listing is named as a result confirmation", async () => {
  const s = scene({ gate: "result", on: "sibling", inputNeeded: true }); unreadable.add(s.sibling);
  const { ticket, dry } = await mint(s, "steer", "steer");
  assert.equal(dry.openGates[0].kind, "result-confirmation");
  const lines = logOf(s.dir).length;
  assertRefused(s, await run(s.dir, argvOf(s, "steer", "steer", "--ticket-sha256", ticket)), lines, s.sibling);
});

test("SG-3: a human dry-run names the result confirmation without printing the result", async () => {
  const s = scene({ gate: "result" });
  const r = await run(s.dir, argvOf(s, "send", "steer", "--dry-run").filter((x) => x !== "--json"));
  assert.match(r.out, new RegExp(`gate kind=result-confirmation id=${s.gate}`)); assert.ok(!`${r.out}${r.err}`.includes("SENSITIVE-INPUT"));
});

test("SG-3: queue leaves a result confirmation alone, and the shared reader behind answer/attend still does not list it", async () => {
  const s = scene({ gate: "result" });
  const { ticket } = await mint(s, "steer", "queue");
  assert.equal((await run(s.dir, argvOf(s, "steer", "queue", "--ticket-sha256", ticket))).code, 0); assert.equal(openOnHost(s), true);
  const chat = states.get(s.chat) as unknown as ChatState;
  assert.deepEqual(collectPendingGates(chat), []); assert.equal(collectOpenGates(chat).length, 1);
});

// ---- a steer the host took without showing it (D-0808) ----

test("the CLI's verify window is 15 s", () => { assert.equal(SEND_TIMING.verifyMs, 15_000); });

/** One --abort-gate send against a host that takes the message silently and
 *  does `act` instead, with a short verify window. */
async function silently(s: Scene, mode: SendMode, act: () => void): Promise<{ r: Awaited<ReturnType<typeof run>>; last: ActionLogEntry; params: AnyRec }> {
  const { ticket } = await mint(s, "send", mode, "--abort-gate");
  silent.set(s.chat, act); SEND_TIMING.verifyMs = 400;
  try {
    const r = await run(s.dir, argvOf(s, "send", mode, "--abort-gate", "--ticket-sha256", ticket));
    const last = logOf(s.dir).at(-1)!;
    assert.equal(last.phase, "outcome"); assert.equal(spent(s.dir).length, 1);
    return { r, last, params: last.params as AnyRec };
  } finally { SEND_TIMING.verifyMs = 15_000; silent.delete(s.chat); }
}
const turnOf = (s: Scene): string => states.get(s.chat)!.activeTurn.id;
/** The host takes the steer as the reference host did on the drill (wire log
 *  of run-2): it echoes the message under its sender's origin and removes it
 *  in the same millisecond. One TCP write, so no poll sees it in between. */
function takeSteer(s: Scene): void {
  const { action, origin } = dispatched.at(-1)!;
  const sockets = [...(subscribers.get(s.chat) ?? [])].map((ws) => (ws as unknown as { _socket: { cork(): void; uncork(): void } })._socket);
  for (const k of sockets) k.cork();
  emit(s.chat, action, origin);
  emit(s.chat, { type: "chat/pendingMessageRemoved", kind: "steering", id: action.id });
  for (const k of sockets) k.uncork();
}
const confirmed = (s: Scene, approved: boolean): AnyRec => ({ type: "chat/toolCallConfirmed", turnId: turnOf(s), toolCallId: s.gate, approved, ...(approved ? { confirmed: "user-action" } : { reason: "denied" }) });

for (const [how, act] of [
  ["ends the turn", (s: Scene) => emit(s.chat, buildTurnCancelledAction(turnOf(s), 1) as AnyRec)],
  ["drops the confirmation and keeps the turn", (s: Scene) => emit(s.chat, confirmed(s, false))],
] as const) {
  test(`D-0808: gate aborted (host ${how}), log written, no settle in the window: reported as dispatched, not timeout`, async () => {
    const s = scene();
    const { r, last, params } = await silently(s, "steer", () => { takeSteer(s); act(s); });
    assert.equal(r.code, 0, r.err); assert.equal("error" in r.json, false);
    assert.equal(r.json.dispatched.sent, true); assert.equal(r.json.dispatched.verified, false, "the message was not read back, and says so");
    assert.equal(r.json.dispatched.settledBy, "aborted-gate"); assert.equal(r.json.abortedGates[0].id, s.gate);
    assert.match(r.err, /do not resend/); assert.ok(!r.err.includes("UNKNOWN"));
    assert.equal(last.result, "ok"); assert.equal(last.certainty, "reported"); assert.ok(params.abortedGate.includes(s.gate));
    assert.equal(r.writes.length, 1, "sent once");
  });
}

for (const approved of [true, false]) {
  test(`a gate another client ${approved ? "approved" : "denied"} during the window is not an abort: the outcome stays UNKNOWN`, async () => {
    const s = scene();
    const { r, last, params } = await silently(s, "steer", () => emit(s.chat, confirmed(s, approved), { clientId: "editor", clientSeq: 4 }));
    assert.equal(r.json.error, "timeout"); assert.match(r.json.message, /UNKNOWN/);
    assert.equal(last.result, "error"); assert.equal(last.certainty, "UNKNOWN");
    assert.ok(params.gateAnswered.includes(s.gate)); assert.equal("abortedGate" in params, false);
    assert.equal(r.json.gatesAnswered[0].id, s.gate); assert.deepEqual(r.json.abortedGates, []);
  });
}

// ---- a gate closed by something other than this send ----

const EDITOR = { clientId: "editor", clientSeq: 1 }; // the CLI's own first clientSeq, on another client
const cancelTurn = (s: Scene): AnyRec => buildTurnCancelledAction(turnOf(s), 1) as AnyRec;

test("accepted steer + gate aborted by the host as part of it: settledBy aborted-gate is earned, and nothing is unattributed", async () => {
  const s = scene();
  // The drill's order: echo, removal, the host's own denial, the turn's end.
  const { r, last, params } = await silently(s, "steer", () => { takeSteer(s); emit(s.chat, confirmed(s, false)); emit(s.chat, { type: "chat/turnComplete", turnId: turnOf(s), duration: 1 }); });
  assert.equal(r.code, 0, r.err); assert.equal(r.json.dispatched.verified, false);
  assert.equal(r.json.dispatched.settledBy, "aborted-gate"); assert.equal(last.result, "ok"); assert.equal(last.certainty, "reported");
  assert.equal(params.abortedGate, `tool-confirmation:${s.gate}@${s.chat}`);
  assert.equal("gateClosedUnattributed" in params, false); assert.equal("gatesClosedUnattributed" in r.json, false);
});

for (const [what, cause, act] of [
  ["steer lost + another client cancels the turn", "another-client", (s: Scene) => emit(s.chat, cancelTurn(s), EDITOR)],
  ["steer lost + another client starts a new turn over the running one", "another-client", (s: Scene) => emit(s.chat, buildTurnStartedAction("theirs") as unknown as AnyRec, EDITOR)],
  ["steer lost + the host ends the turn for its own reasons", "host", (s: Scene) => emit(s.chat, cancelTurn(s))],
  ["steer lost + the host takes another client's steer, dropping the gate itself", "host", (s: Scene) => {
    emit(s.chat, { type: "chat/pendingMessageSet", kind: "steering", id: "theirs", message: { text: "x", origin: { kind: "user" } } }, EDITOR);
    emit(s.chat, { type: "chat/pendingMessageRemoved", kind: "steering", id: "theirs" });
    emit(s.chat, confirmed(s, false));
  }],
  ["steer accepted, but another client cancels the turn", "another-client", (s: Scene) => { takeSteer(s); emit(s.chat, cancelTurn(s), EDITOR); }],
] as const) {
  test(`${what}: the outcome stays timeout/UNKNOWN and the log claims no abort`, async () => {
    const s = scene();
    const { r, last, params } = await silently(s, "steer", () => act(s));
    assert.equal(openOnHost(s), false, "the gate did close");
    assert.equal(r.code, 1); assert.equal(r.json.error, "timeout"); assert.match(r.json.message, /UNKNOWN/);
    assert.equal("settledBy" in r.json.dispatched, false); assert.equal(last.result, "error"); assert.equal(last.certainty, "UNKNOWN");
    for (const claim of ["abortedGate", "gateAnswered", "gateStillOpen"]) assert.equal(claim in params, false, claim);
    assert.deepEqual(r.json.abortedGates, []);
    assert.equal(params.gateClosedUnattributed, `tool-confirmation:${s.gate}@${s.chat}`);
    assert.equal(r.json.gatesClosedUnattributed[0].id, s.gate); assert.equal(r.json.gatesClosedUnattributed[0].cause, cause);
    assert.match(r.err, /not shown to be by this send/);
  });
}

test("attributeClosures: what does and does not count as evidence", () => {
  const me = { clientId: "me", clientSeq: 7 };
  const steer = (id: string): AnyRec => ({ type: "chat/pendingMessageSet", kind: "steering", id, message: { text: "x", origin: { kind: "user" } } });
  const removed = (id: string): AnyRec => ({ type: "chat/pendingMessageRemoved", kind: "steering", id });
  type Step = [AnyRec, AnyRec?];
  for (const [what, gate, steps, expected] of [
    ["host cancels the turn after our steer", "tool", (s) => [[steer("p"), me], [cancelTurn(s)]], "aborted"],
    ["host denies the call after our steer", "tool", (s) => [[steer("p"), me], [confirmed(s, false)]], "aborted"],
    ["host cancels the question after our steer", "input", (s) => [[steer("p"), me], [{ type: "chat/inputCompleted", requestId: s.gate, response: "cancel" }]], "aborted"],
    ["host rejects the result after our steer", "result", (s) => [[steer("p"), me], [{ type: "chat/toolCallResultConfirmed", turnId: turnOf(s), toolCallId: s.gate, approved: false }]], "aborted"],
    ["the closing action carries our own origin", "tool", (s) => [[cancelTurn(s), me]], "aborted"],
    ["our clientSeq on another client", "tool", (s) => [[steer("p"), me], [cancelTurn(s), { ...me, clientId: "editor" }]], "another-client"],
    ["another client starts a turn over ours after our steer", "tool", (s) => [[steer("p"), me], [buildTurnStartedAction("theirs") as unknown as AnyRec, EDITOR]], "another-client"],
    ["our clientId on some other dispatch", "tool", (s) => [[steer("p"), me], [cancelTurn(s), { ...me, clientSeq: 8 }]], "another-client"],
    ["no steer accepted", "tool", (s) => [[cancelTurn(s)]], "host"],
    ["our steer accepted only after the gate closed", "tool", (s) => [[cancelTurn(s)], [steer("p"), me]], "host"],
    ["another client's steer accepted as well", "tool", (s) => [[steer("p"), me], [steer("q"), EDITOR], [cancelTurn(s)]], "host"],
    ["another client withdrew our steer", "tool", (s) => [[steer("p"), me], [removed("p"), EDITOR], [cancelTurn(s)]], "host"],
    ["a queued message is no steer", "tool", (s) => [[{ ...steer("p"), kind: "queued" }, me], [cancelTurn(s)]], "host"],
    ["host let the call through", "tool", (s) => [[steer("p"), me], [{ type: "chat/toolCallConfirmed", turnId: turnOf(s), toolCallId: s.gate, approved: true, confirmed: "setting" }]], "host"],
    ["the turn failed", "tool", (s) => [[steer("p"), me], [{ type: "chat/error", turnId: turnOf(s), duration: 1, part: { kind: "error", error: { errorType: "x", message: "x" } } }]], "host"],
    ["nothing seen", "tool", () => [], "unseen"],
  ] as [string, "tool" | "input" | "result", (s: Scene) => Step[], string][]) {
    const s = scene({ gate }); const w = answerWatch();
    let state = states.get(s.chat) as unknown as ChatState;
    const open = collectOpenGates(state, s.chat);
    for (const [action, origin] of steps(s)) { state = w.reduce(state, action as never); w.hooks.onAction!({ channel: s.chat, action, serverSeq: 1, origin } as never); }
    if (expected !== "unseen") assert.equal(collectOpenGates(state).length, 0, `${what}: the gate closed`);
    const send = { chatUri: s.chat, pendingId: "p", dispatches: [me], gateClosures: w.closures };
    const r = attributeClosures(open, send);
    assert.deepEqual([r.aborted.length, r.unattributed.map((u) => u.cause)], expected === "aborted" ? [1, []] : [0, [expected]], what);
    // The same gate on a chat that was not watched.
    assert.deepEqual(attributeClosures(open.map((g) => ({ ...g, chat: s.sibling })), send).unattributed.map((u) => u.cause), ["unseen"], what);
  }
});

test("stop-and-send: its own cancel closed the gate, which proves nothing about the message: still UNKNOWN", async () => {
  const s = scene();
  const { r, last, params } = await silently(s, "stop-and-send", () => {});
  assert.equal(r.json.error, "timeout"); assert.equal(last.certainty, "UNKNOWN"); assert.ok(params.abortedGate.includes(s.gate));
});

for (const [what, why, code] of [["never clears", "", "timeout"], ["is refused by the host", "turn is not cancellable", "host-refused"]] as const) {
  test(`CLI send: stop-and-send whose cancel ${what} says the message was NOT sent`, async () => {
    const s = scene({ gate: "none" });
    const { ticket } = await mint(s, "send", "stop-and-send");
    keepsTurn.set(s.chat, why); SEND_TIMING.verifyMs = 200;
    try {
      const r = await run(s.dir, argvOf(s, "send", "stop-and-send", "--ticket-sha256", ticket));
      assert.equal(r.code, 1); assert.equal(r.json.error, code); assert.match(r.json.message, /message NOT sent/);
      assert.ok(!/(?<!cancel )outcome UNKNOWN/.test(r.json.message), "only the cancel's outcome may be UNKNOWN");
      assert.equal(r.json.dispatched.sent, false); assert.ok(r.json.message.includes(why));
      assert.deepEqual(r.writes.map((a) => a.type), ["chat/turnCancelled"], "the message never left");
    } finally { SEND_TIMING.verifyMs = 15_000; keepsTurn.delete(s.chat); }
  });
}

test("settledByAbort: only an unverified, unrefused steer with an abort on record", () => {
  const steer: DispatchResult = { mode: "steer", turnId: "p", clientSeq: 1, verified: false, sent: true };
  assert.equal(settledByAbort(steer, "tool-confirmation:g"), true);
  assert.equal(settledByAbort(steer, undefined), false, "no record, no claim");
  assert.equal(settledByAbort({ ...steer, rejection: "no" }, "tool-confirmation:g"), false, "a host refusal stands");
  assert.equal(settledByAbort({ ...steer, verified: true }, "tool-confirmation:g"), false);
  assert.equal(settledByAbort({ ...steer, mode: "queue" }, "tool-confirmation:g"), false);
});

test("answerWatch: an answer that arrives after the abort does not turn it into an answered gate", () => {
  for (const abortedFirst of [true, false]) {
    const s = scene(); const w = answerWatch();
    let state = states.get(s.chat) as unknown as ChatState;
    const answer = confirmed(s, true);
    const feed = (action: AnyRec, origin?: AnyRec) => { state = w.reduce(state, action as never); w.hooks.onAction!({ channel: s.chat, action, serverSeq: 1, origin } as never); };
    if (abortedFirst) feed(buildTurnCancelledAction(turnOf(s), 1) as AnyRec);
    feed(answer, { clientId: "editor", clientSeq: 1 });
    assert.equal(w.answered.size, abortedFirst ? 0 : 1);
  }
});

// ---- the window between the plan and the ticket ----

async function connected<T>(fn: (c: AhpClient) => Promise<T>, chat?: string): Promise<T> {
  const client = new AhpClient(await openDirectTransport(parseDirectUrl(`ws://127.0.0.1:${port}`), { token: new Secret(TOKEN), writeGate: { enabled: true, channels: new Set(chat ? [chat] : []) } }));
  client.connect();
  try {
    await client.initialize({ clientId: `t-${randomUUID()}`, protocolVersions: SUPPORTED_PROTOCOL_VERSIONS, initialSubscriptions: ["ahp-root://"] } as never);
    return await fn(client);
  } finally { await client.shutdown().catch(() => {}); }
}
const raise = (s: Scene) => emit(s.chat, { type: "chat/responsePart", turnId: states.get(s.chat)!.activeTurn.id, part: inputPart(s.gate) });

test("a gate raised after the plan is caught by the recheck; under abort it is named instead", async () => {
  for (const gatePolicy of ["refuse", "abort"] as const) {
    const s = scene({ gate: "none" });
    await connected(async (client) => {
      const planned = await planPrompt(client, { sessionUri: s.session, text: TEXT, mode: "steer", gatePolicy });
      recheckGates(planned); assert.equal(planned.plan.openGates, undefined);
      raise(s);
      assert.equal(await planned.chatTracker.waitFor((c) => collectPendingGates(c).length === 1, 2000), true);
      if (gatePolicy === "refuse") assert.throws(() => recheckGates(planned), (e: unknown) => e instanceof GateOpenError && e.gates[0].id === s.gate);
      else { recheckGates(planned); assert.equal(planned.plan.openGates![0].id, s.gate); }
    });
  }
});

test("the race the CLI cannot close: a gate raised after the recheck is aborted without a refusal", async () => {
  const s = scene({ gate: "none" });
  await connected(async (client) => {
    const planned = await planPrompt(client, { sessionUri: s.session, text: TEXT, mode: "steer" });
    recheckGates(planned);
    raise(s); assert.equal(openOnHost(s), true, "open on the host; the frame has not reached this client");
    const r = await dispatchPrompt(client, planned, 2000);
    assert.equal(r.sent, true);
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(openOnHost(s), false, "aborted: documented, not prevented");
  }, s.chat);
});

test("planPrompt refuses by default, so a caller that does not know about the guard is covered", async () => {
  const s = scene();
  await connected(async (client) => {
    for (const mode of ["steer", "stop-and-send"] as const) await assert.rejects(planPrompt(client, { sessionUri: s.session, text: TEXT, mode }), GateOpenError);
  });
});

test("SG-1: planPrompt itself refuses an unreadable chat, and the recheck would refuse it again", async () => {
  const s = scene({ gate: "none", ghost: true });
  await connected(async (client) => {
    for (const mode of ["steer", "stop-and-send"] as const) {
      const args = { sessionUri: s.session, text: TEXT, mode };
      await assert.rejects(planPrompt(client, args), (e: unknown) => e instanceof GateOpenError && e.unreadable[0] === s.sibling && e.gates.length === 0);
      const reported = await planPrompt(client, { ...args, gatePolicy: "report" });
      assert.throws(() => recheckGates(reported), (e: unknown) => e instanceof GateOpenError && e.unreadable[0] === s.sibling);
    }
  });
});

test("closedGates: a gate that stays open is reported open; one on an unreadable chat is unknown, neither open nor closed", async () => {
  const s = scene(), far = scene({ on: "sibling" });
  await connected(async (client) => {
    const planned = await planPrompt(client, { sessionUri: s.session, text: TEXT, mode: "steer", gatePolicy: "report" });
    const gone = { ...planned.plan.openGates![0], id: "answered-already" };
    const lost = { ...collectPendingGates(states.get(far.sibling) as unknown as ChatState, far.sibling)[0] };
    unreadable.add(far.sibling);
    const r = await closedGates(client, [planned.plan.openGates![0], gone, lost], s.chat, planned.chatTracker, 100);
    assert.deepEqual(r.open.map(gateLabel), [`tool-confirmation:${s.gate}@${s.chat}`]);
    assert.deepEqual(r.unknown.map(gateLabel), [`tool-confirmation:${far.gate}@${far.sibling}`]);
    assert.deepEqual(r.closed.map((g) => g.id), ["answered-already"]);
  });
});

test("closedGates: a sibling chat's snapshot separates an answered gate from an aborted one", async () => {
  await connected(async (client) => {
    const s = scene();
    const planned = await planPrompt(client, { sessionUri: s.session, text: TEXT, mode: "steer", gatePolicy: "report" });
    for (const [gate, action, expected] of [
      ["tool", { type: "chat/toolCallConfirmed", approved: true, confirmed: "user-action" }, "answered"],
      ["tool", { type: "chat/toolCallConfirmed", approved: false, reason: "denied" }, "answered"],
      ["result", { type: "chat/toolCallResultConfirmed", approved: true }, "answered"],
      ["input", { type: "chat/inputCompleted", response: "accept" }, "answered"],
      ["tool", null, "closed"], ["result", null, "closed"],
    ] as const) {
      const far = scene({ gate, on: "sibling" });
      const turnId = states.get(far.sibling)!.activeTurn.id;
      const open = collectOpenGates(states.get(far.sibling) as unknown as ChatState, far.sibling);
      emit(far.sibling, action ? { ...action, turnId, toolCallId: far.gate, requestId: far.gate } : buildTurnCancelledAction(turnId, 1) as AnyRec);
      const r = await closedGates(client, open, s.chat, planned.chatTracker, 100);
      assert.deepEqual({ closed: r.closed.length, answered: r.answered.length, open: r.open.length, unknown: r.unknown.length }, { closed: 0, answered: 0, open: 0, unknown: 0, [expected]: 1 }, `${gate} ${action?.type ?? "turn cancelled"}`);
    }
  });
});

// ---- serve-mcp ----

async function mcp(s: Scene, fn: (call: (name: string, args: AnyRec) => Promise<AnyRec>, scope: string, ctx: McpContext) => Promise<void>, lifecyclePollMs = 10): Promise<void> {
  const scope = `ws://127.0.0.1:${port}/`;
  allow(s, "prompt");
  await connected(async (client) => {
    const ctx = new McpContext({
      seat: "seat-test", stateDir: s.dir, policyActive: false, lifecyclePollMs, warn: () => {},
      hosts: [{ name: "fake", scope, connect: async (gate): Promise<HostConnection> => ({ client, clientId: "mcp", label: scope, tunnelId: "", scope, gate, close: async () => {} }) }],
    });
    const sent: AnyRec[] = []; let id = 0;
    const core = new McpCore(buildTools(ctx), { name: "test", version: "0" }, (m) => sent.push(m as AnyRec));
    try {
      await fn(async (name, args) => {
        const mine = ++id;
        core.handle({ jsonrpc: "2.0", id: mine, method: "tools/call", params: { name, arguments: args } });
        for (let i = 0; i < 1000; i++) { const r = sent.find((m) => m.id === mine); if (r) return r.result; await new Promise((res) => setTimeout(res, 5)); }
        throw new Error(`${name} did not answer`);
      }, scope, ctx);
    } finally { await ctx.closeAll(); }
  }, s.chat);
}

for (const [tool, mode] of [["queue_turn", "steer"], ["send_turn", "stop-and-send"]] as const) {
  test(`serve-mcp: ${tool} in ${mode} is refused over an open gate, ticket and envelope unspent`, async () => {
    const s = scene(); const start = dispatched.length;
    await mcp(s, async (call, scope) => {
      const cancelTurnId = mode === "stop-and-send" ? states.get(s.chat)!.activeTurn.id : undefined;
      const ticket = mintTicket(s.dir, "send", sendTicketPreimage(buildSendTicketEnvelope({ hostScope: scope, sessionUri: s.session, textSha256: sha256Hex(TEXT), attachments: [], mode, agent: undefined, model: undefined, cancelTurnId })));
      const standing = mintStandingEnvelope(s.dir, { seat: "seat-test", hostScope: scope, actions: [tool] });
      for (const auth of [{ ticket }, { envelope: standing.id }]) {
        const r = await call(tool, { session: s.session, text: TEXT, mode, ...auth });
        assert.equal(r.isError, true, JSON.stringify(r)); assert.equal(r.structuredContent.error, "gate-open", JSON.stringify(r));
        assert.ok(JSON.stringify(r).includes(s.gate));
        const last = logOf(s.dir).at(-1)!;
        assert.equal(last.result, "refused"); assert.ok(String((last.params as AnyRec).refusedGate).includes(s.gate));
      }
      assert.deepEqual(spent(s.dir), []); assert.equal(envelopeSpendCount(s.dir, standing.id), 0);
    });
    assert.equal(logOf(s.dir).some((l) => l.phase === "intent"), false);
    assert.equal(dispatched.length, start, "nothing dispatched"); assert.equal(openOnHost(s), true);
  });
}

for (const [tool, mode] of [["queue_turn", "steer"], ["send_turn", "stop-and-send"]] as const) {
  test(`serve-mcp: ${tool} in ${mode} refuses an unreadable chat, ticket and envelope unspent`, async () => {
    const s = scene({ gate: "none", ghost: true });
    const { ticket } = await mint(s, "send", mode);
    const start = dispatched.length;
    await mcp(s, async (call, scope) => {
      const standing = mintStandingEnvelope(s.dir, { seat: "seat-test", hostScope: scope, actions: [tool] });
      for (const auth of [{ ticket }, { envelope: standing.id }]) {
        const r = await call(tool, { session: s.session, text: TEXT, mode, ...auth });
        assert.equal(r.structuredContent.error, "gate-open", JSON.stringify(r)); assert.ok(JSON.stringify(r).includes(s.sibling));
        const last = logOf(s.dir).at(-1)!;
        assert.equal(last.result, "refused"); assert.equal((last.params as AnyRec).unreadableChats, s.sibling);
      }
      assert.deepEqual(spent(s.dir), []); assert.equal(envelopeSpendCount(s.dir, standing.id), 0);
    });
    assert.equal(logOf(s.dir).some((l) => l.phase === "intent"), false); assert.equal(dispatched.length, start, "nothing dispatched");
  });
}

test("SG-2 on serve-mcp: a CLI-minted steer ticket verifies there, one minted with --abort-gate is refused unspent", async () => {
  const s = scene({ gate: "none" });
  const plain = (await mint(s, "send", "steer")).ticket, flagged = (await mint(s, "send", "steer", "--abort-gate")).ticket;
  const start = dispatched.length;
  await mcp(s, async (call) => {
    const refused = await call("queue_turn", { session: s.session, text: TEXT, mode: "steer", ticket: flagged });
    assert.equal(refused.structuredContent.error, "sha-mismatch", JSON.stringify(refused));
    assert.deepEqual(spent(s.dir), []); assert.equal(dispatched.length, start);
    // serve-mcp logs every ticket refusal as "error", not "refused"; what proves zero spend is the absent intent.
    const last = logOf(s.dir).at(-1)!; assert.equal(last.phase, "outcome"); assert.equal(last.certainty, "verified"); assert.equal(logOf(s.dir).some((l) => l.phase === "intent"), false);
    const ok = await call("queue_turn", { session: s.session, text: TEXT, mode: "steer", ticket: plain });
    assert.notEqual(ok.isError, true, JSON.stringify(ok)); assert.equal(spent(s.dir).length, 1);
  }); // with the lifecycle poll running every 10 ms on the same connection
});

test("serve-mcp: a poll finishing between the plan and the ticket does not blind the guard's last look", async () => {
  const s = scene({ gate: "none", on: "sibling" }); // two readable chats, no gate
  const { ticket } = await mint(s, "send", "steer");
  const start = dispatched.length;
  await mcp(s, async (call, scope, ctx) => {
    // While the plan reads the sibling, a whole poll cycle comes and goes,
    // and only then is a gate raised on the target chat.
    slowRead.set(s.sibling, async () => {
      await ctx.lifecycle.pollOnce("fake", scope, s.session);
      raise(s);
    });
    const r = await call("queue_turn", { session: s.session, text: TEXT, mode: "steer", ticket });
    assert.equal(r.structuredContent.error, "gate-open", JSON.stringify(r)); assert.ok(JSON.stringify(r).includes(s.gate));
  }, 60_000);
  assert.equal(dispatched.length, start, "nothing dispatched"); assert.deepEqual(spent(s.dir), []); assert.equal(openOnHost(s), true);
});
