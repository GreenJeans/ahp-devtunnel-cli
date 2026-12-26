/** Gate inspection and answering: the capability set, gate parsing from
 *  activeTurn.responseParts fixtures, answer-file parsing, ticket coverage
 *  (host scope + session + gate id + exact answer bytes), the pre-network
 *  refusals, dry-run envelopes, the tunnel id post-pick abort, the live
 *  canary / single dispatch / bounded verify, and `wait --until gate`.
 *
 *  Fake host: an in-process WebSocketServer accepting both direct (Bearer)
 *  and tunnel (X-Tunnel-Authorization, via a stubbed Dev Tunnels REST
 *  fetch) connections and speaking just enough AHP. Each connection gets a
 *  fresh copy of the fixture state; a dispatched action is echoed back so
 *  the client reducer applies it (unless `silent`). State lives in a temp
 *  AHP_DEVTUNNEL_HOME. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import type { ChatState } from "@microsoft/agent-host-protocol";
import { main } from "../src/cli.js";
import { assertAllowed, CapabilityDeniedError, WRITE_ACTION_TYPES, type WriteGate } from "../src/capability.js";
import {
  answerTicketPreimage, assertTunnelIdMatch, buildAnswerAction, checkPayloadAgainstGate, collectPendingGates,
  dispatchAnswer, escapeGateText, findGate, formatGates, mintAnswerTicket, parseAnswerPayload, planAnswer, recheckGate, tunnelHostScope, type PendingGate,
} from "../src/gates.js";
import { verifyTicket } from "../src/tickets.js";
import { CanaryError, sha256Hex } from "../src/prompt.js";
import { openDirectTransport } from "../src/direct-transport.js";
import { parseDirectUrl, TOKEN_ENV } from "../src/direct.js";
import { Secret } from "../src/github-device-auth.js";
import { CliError } from "../src/json-output.js";
import { statusMatches } from "../src/wait.js";

const HOME = mkdtempSync(join(tmpdir(), "ahp-cli-gates-state-"));
process.env.AHP_DEVTUNNEL_HOME = HOME;
delete process.env[TOKEN_ENV];
writeFileSync(join(HOME, ".tokens.json"), JSON.stringify({ access: "fake-access", refresh: null, expiresAt: null }), { mode: 0o600 });

const TOKEN = "gates-token-SENSITIVE-41d0";
const TUNNEL_ID = "fake-tunnel-1";
const TUNNEL_NAME = "fake-box";
const S1 = "ahp-session:/11111111-1111-4111-8111-111111111111"; // active turn with gates
const C1 = "ahp-chat:/c1";
const S2 = "ahp-session:/22222222-2222-4222-8222-222222222222"; // idle, no active turn
const C2 = "ahp-chat:/c2";
const S3 = "ahp-session:/33333333-3333-4333-8333-333333333333"; // active turn, gate arrives later, status stays idle
const C3 = "ahp-chat:/c3";
const TURN = "turn-1";

const INPUT_PART = {
  kind: "inputRequest",
  request: {
    id: "req-1", message: "Pick a plan",
    questions: [
      { id: "q-single", kind: "single-select", title: "Approach", message: "Which approach?", required: true, options: [{ id: "opt-a", label: "A", recommended: true }, { id: "opt-b", label: "B" }] },
      { id: "q-multi", kind: "multi-select", message: "Which extras?", options: [{ id: "x1", label: "X1" }, { id: "x2", label: "X2" }, { id: "x3", label: "X3" }], max: 2 },
      { id: "q-bool", kind: "boolean", message: "Proceed?" },
      { id: "q-text", kind: "text", message: "Anything else?" },
    ],
  },
};
const TOOL_PART = {
  kind: "toolCall",
  toolCall: {
    status: "pending-confirmation", toolCallId: "tc-1", toolName: "bash", displayName: "Bash",
    invocationMessage: "Run `ls -la`", toolInput: "ls -la", confirmationTitle: "Run in terminal", editable: true,
    options: [{ id: "allow-once", label: "Allow once", kind: "approve" }, { id: "deny-once", label: "Deny", kind: "deny" }],
  },
};
const ACTIVE_TURN = {
  id: TURN, startedAt: "2026-12-01T10:00:00.000Z", message: { text: "do it", origin: { kind: "user" } }, usage: undefined,
  responseParts: [
    { kind: "markdown", id: "m1", content: "thinking" },
    { kind: "inputRequest", request: { id: "req-0", message: "earlier" }, response: "accept" }, // answered: not a gate
    INPUT_PART,
    { kind: "toolCall", toolCall: { status: "running", toolCallId: "tc-0", toolName: "read", displayName: "Read", invocationMessage: "r", confirmed: "not-needed" } },
    TOOL_PART,
  ],
};
const session = (resource: string, chat: string) => ({ resource, provider: "copilotcli", title: `T ${resource.slice(-4)}`, status: 1, lifecycle: "ready", activeClients: [], chats: [{ resource: chat }], defaultChat: chat, customizations: [] });
const STATES: Record<string, unknown> = {
  [S1]: session(S1, C1),
  [C1]: { resource: C1, status: 1, turns: [], activeTurn: ACTIVE_TURN },
  [S2]: session(S2, C2),
  [C2]: { resource: C2, status: 1, turns: [] },
  [S3]: session(S3, C3),
  [C3]: { resource: C3, status: 1, turns: [], activeTurn: { ...ACTIVE_TURN, responseParts: [{ kind: "markdown", id: "m1", content: "working" }] } },
};
const SUMMARIES = [S1, S2, S3].map((s) => ({ resource: s, provider: "copilotcli", title: `T ${s.slice(-4)}`, status: 1, createdAt: "2026-12-01T09:00:00.000Z", modifiedAt: "2026-12-01T10:00:00.000Z" }));

interface Conn { path: string; authorization?: string; tunnelAuth?: string }
let wss: WebSocketServer; let port = 0;
const conns: Conn[] = [];
const dispatched: { channel: string; action: Record<string, unknown> }[] = [];
let silent = false;
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
      const h = info.req.headers;
      conns.push({ path: info.req.url ?? "", authorization: h.authorization, tunnelAuth: h["x-tunnel-authorization"] as string | undefined });
      if (h["x-tunnel-authorization"]) return cb(true);
      cb(h.authorization === `Bearer ${TOKEN}`, 401);
    },
  });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let serverSeq = 1;
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    const push = (channel: string, action: unknown, clientSeq?: number) => ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel, action, serverSeq: ++serverSeq, ...(clientSeq !== undefined ? { origin: { clientId: "x", clientSeq } } : {}) } }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; action?: Record<string, unknown>; clientSeq?: number } };
      const ch = f.params?.channel ?? "";
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "listSessions": return reply(f.id, { items: SUMMARIES });
        case "subscribe": {
          const state = STATES[ch] ? structuredClone(STATES[ch]) : undefined;
          reply(f.id, state ? { snapshot: { state, serverSeq: 1 } } : {});
          // A gate that appears after subscribe; the session status bits never change.
          if (ch === C3) setTimeout(() => push(C3, { type: "chat/inputRequested", request: { id: "late-1", message: "late question", questions: [{ id: "q", kind: "boolean", message: "ok?" }] } }), 300);
          return;
        }
        case "dispatchAction": {
          dispatched.push({ channel: ch, action: f.params!.action! });
          if (!silent) push(ch, f.params!.action, f.params!.clientSeq);
          return;
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => { wss.close(); rmSync(HOME, { recursive: true, force: true }); });

const URL_ = () => `ws://127.0.0.1:${port}`;
const SCOPE = () => parseDirectUrl(URL_()).url; // normalized --url
function tmpFiles(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-gates-files-"));
  const paths: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) { paths[k] = join(dir, k); writeFileSync(paths[k], v); }
  return paths;
}
const TOKEN_FILE = tmpFiles({ token: `${TOKEN}\n` }).token;

let fetches = 0;
async function fakeFetch(url: string | URL): Promise<Response> {
  fetches++;
  const u = new URL(String(url));
  const tunnel = { tunnelId: TUNNEL_ID, clusterId: "usw2", labels: ["vscode-server-launcher", "protocolv5", TUNNEL_NAME], status: { hostConnectionCount: 1 }, ports: [{ portNumber: 31546 }] };
  if (u.pathname === "/tunnels") return new Response(JSON.stringify({ value: [{ value: [tunnel] }] }), { status: 200 });
  if (u.pathname === `/tunnels/${TUNNEL_ID}`) return new Response(JSON.stringify({ ...tunnel, endpoints: [{ portUriFormat: `http://127.0.0.1:${port}/p{port}` }], accessTokens: { connect: "fake-connect" } }), { status: 200 });
  return new Response("{}", { status: 404 });
}
interface Run { exitCode: number | undefined; out: string; err: string; fetches: number; conns: Conn[]; dispatches: number }
async function run(argv: string[]): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  fetches = 0; const connStart = conns.length; const dispStart = dispatched.length;
  mock.method(globalThis, "fetch", fakeFetch);
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), fetches, conns: conns.slice(connStart), dispatches: dispatched.length - dispStart };
  } finally { process.exitCode = prior; mock.restoreAll(); }
}
const D = () => ["--url", URL_(), "--token-file", TOKEN_FILE];
const T = (id = TUNNEL_ID) => ["--tunnel", id];
const jsonOf = (r: Run) => JSON.parse(r.out) as Record<string, unknown>;
const FLAG = join(HOME, ".write-enabled"), SESSIONS = join(HOME, ".write-sessions");
function allowlist(...uris: string[]): void { writeFileSync(SESSIONS, uris.map((u) => `${u}\n`).join(""), { mode: 0o600 }); }
function clearGates(): void { rmSync(SESSIONS, { force: true }); rmSync(FLAG, { force: true }); }
function noIo(r: Run): void {
  assert.equal(r.fetches, 0, "no Dev Tunnels / GitHub call");
  assert.equal(r.conns.length, 0, "no socket opened");
  assert.equal(r.dispatches, 0, "nothing dispatched");
  assert.equal(existsSync(FLAG), false, ".write-enabled never raised");
}

const APPROVE = JSON.stringify({ approve: true, option: "allow-once" }) + "\n";
const ACCEPT = JSON.stringify({ response: "accept", answers: { "q-single": "opt-b", "q-multi": ["x1", "x3"], "q-bool": true } }) + "\n";

// ---- capability ----

test("capability: exactly the gate-answer pair, the toggle/publish actions, the queue trio, reorder, and resume were added to the WRITE tier", () => {
  const prior = ["chat/pendingMessageSet", "chat/turnCancelled", "chat/turnStarted", "session/isArchivedChanged", "session/titleChanged"];
  const added = [...WRITE_ACTION_TYPES].filter((t) => !prior.includes(t)).sort();
  assert.deepEqual(added, ["chat/draftChanged", "chat/inputCompleted", "chat/pendingMessageRemoved", "chat/queuedMessagesReordered", "chat/toolCallConfirmed", "chat/turnResume", "session/activeClientSet", "session/customizationToggled", "session/isReadChanged"]);
  assert.equal(WRITE_ACTION_TYPES.size, prior.length + 9);
  // Neighbouring client-dispatchable actions stay denied.
  const gate: WriteGate = { enabled: true, channels: new Set([C1]) };
  const msg = (type: string, channel = C1) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action: { type } } });
  for (const type of ["chat/inputAnswerChanged", "chat/toolCallResultConfirmed", "chat/toolCallComplete", "chat/inputRequested"]) {
    assert.throws(() => assertAllowed(msg(type), gate), CapabilityDeniedError, type);
  }
  // The new ones pass only with the gate up and the exact channel allowlisted.
  for (const type of ["chat/inputCompleted", "chat/toolCallConfirmed", "session/customizationToggled", "session/activeClientSet", "chat/pendingMessageRemoved", "session/isReadChanged", "chat/draftChanged", "chat/queuedMessagesReordered"]) {
    assert.doesNotThrow(() => assertAllowed(msg(type), gate));
    assert.throws(() => assertAllowed(msg(type)), CapabilityDeniedError);
    assert.throws(() => assertAllowed(msg(type), { enabled: false, channels: new Set([C1]) }), CapabilityDeniedError);
    assert.throws(() => assertAllowed(msg(type, C2), gate), CapabilityDeniedError);
  }
});

// ---- gate parsing ----

test("collectPendingGates: open input requests and pending-confirmation tool calls, in stream order; nothing else", () => {
  const gates = collectPendingGates({ activeTurn: ACTIVE_TURN } as unknown as ChatState);
  assert.deepEqual(gates.map((g) => `${g.kind}:${g.id}`), ["input:req-1", "tool-confirmation:tc-1"]);
  const [input, tool] = gates as [Extract<PendingGate, { kind: "input" }>, Extract<PendingGate, { kind: "tool-confirmation" }>];
  assert.equal(input.turnId, TURN); assert.equal(input.message, "Pick a plan");
  assert.deepEqual(input.questions.map((q) => [q.id, q.kind]), [["q-single", "single-select"], ["q-multi", "multi-select"], ["q-bool", "boolean"], ["q-text", "text"]]);
  assert.deepEqual(input.questions[0].options, [{ id: "opt-a", label: "A", recommended: true }, { id: "opt-b", label: "B" }]);
  assert.equal(input.questions[1].max, 2);
  assert.equal(tool.turnId, TURN); assert.equal(tool.toolName, "bash"); assert.equal(tool.toolInput, "ls -la");
  assert.equal(tool.confirmationTitle, "Run in terminal");
  assert.deepEqual(tool.options, [{ id: "allow-once", label: "Allow once", kind: "approve" }, { id: "deny-once", label: "Deny", kind: "deny" }]);
  for (const g of gates) assert.match(g.fingerprint, /^[0-9a-f]{64}$/);
});

test("collectPendingGates: no active turn, empty parts, or only resolved parts → no gates; completed turns are never read", () => {
  assert.deepEqual(collectPendingGates(undefined), []);
  assert.deepEqual(collectPendingGates({} as ChatState), []);
  assert.deepEqual(collectPendingGates({ activeTurn: { ...ACTIVE_TURN, responseParts: [] } } as unknown as ChatState), []);
  const resolved = [
    { ...INPUT_PART, response: "decline" },
    { kind: "toolCall", toolCall: { ...TOOL_PART.toolCall, status: "running", confirmed: "user-action" } },
    { kind: "toolCall", toolCall: { ...TOOL_PART.toolCall, status: "cancelled", reason: "denied" } },
    { kind: "toolCall", toolCall: { ...TOOL_PART.toolCall, status: "streaming" } },
  ];
  assert.deepEqual(collectPendingGates({ activeTurn: { ...ACTIVE_TURN, responseParts: resolved } } as unknown as ChatState), []);
  // An unanswered request left in a finished turn is not a gate.
  assert.deepEqual(collectPendingGates({ turns: [{ ...ACTIVE_TURN, state: "complete" }] } as unknown as ChatState), []);
});

test("findGate matches id AND kind; the fingerprint tracks any change to the part and ignores key order", () => {
  const chat = { activeTurn: ACTIVE_TURN } as unknown as ChatState;
  assert.equal(findGate(chat, "tc-1", "tool-confirmation")?.id, "tc-1");
  assert.equal(findGate(chat, "tc-1", "input"), undefined);
  assert.equal(findGate(chat, "req-0", "input"), undefined, "answered request is not open");
  const fp = findGate(chat, "tc-1", "tool-confirmation")!.fingerprint;
  const reordered = { kind: "toolCall", toolCall: Object.fromEntries(Object.entries(TOOL_PART.toolCall).reverse()) };
  assert.equal(collectPendingGates({ activeTurn: { ...ACTIVE_TURN, responseParts: [reordered] } } as unknown as ChatState)[0].fingerprint, fp);
  const edited = { kind: "toolCall", toolCall: { ...TOOL_PART.toolCall, toolInput: "rm -rf /tmp/x" } };
  assert.notEqual(collectPendingGates({ activeTurn: { ...ACTIVE_TURN, responseParts: [edited] } } as unknown as ChatState)[0].fingerprint, fp);
});

// ---- answer payload ----

test("parseAnswerPayload: the two accepted forms", () => {
  assert.deepEqual(parseAnswerPayload('{"approve":true}', "f"), { kind: "tool-confirmation", approve: true });
  assert.deepEqual(parseAnswerPayload('{"approve":false,"option":"deny-once"}', "f"), { kind: "tool-confirmation", approve: false, option: "deny-once" });
  assert.deepEqual(parseAnswerPayload('{"response":"decline"}', "f"), { kind: "input", response: "decline" });
  assert.deepEqual(parseAnswerPayload(ACCEPT, "f"), { kind: "input", response: "accept", answers: { "q-single": "opt-b", "q-multi": ["x1", "x3"], "q-bool": true } });
});

test("parseAnswerPayload: edited tool input and every other malformed shape is a usage error", () => {
  const bad = (text: string, re: RegExp) => assert.throws(() => parseAnswerPayload(text, "a.json"), (e: unknown) => e instanceof CliError && e.code === "usage" && re.test(e.message), text);
  bad('{"approve":true,"editedToolInput":"rm -rf /"}', /edited tool input is not supported/);
  bad('{"approve":true,"toolInput":"x"}', /edited tool input is not supported/);
  bad("not json", /not valid JSON/);
  bad("[]", /must be a JSON object/);
  bad("{}", /exactly one of/);
  bad('{"approve":true,"response":"accept"}', /exactly one of/);
  bad('{"approve":"yes"}', /"approve" must be true or false/);
  bad('{"approve":true,"option":""}', /"option" must be a non-empty/);
  bad('{"approve":true,"reason":"x"}', /unknown key "reason"/);
  bad('{"response":"maybe"}', /"response" must be one of/);
  bad('{"response":"decline","answers":{"q":"a"}}', /only allowed with "response": "accept"/);
  bad('{"response":"accept","answers":{}}', /non-empty object/);
  bad('{"response":"accept","answers":{"q":3}}', /answer for "q"/);
  bad('{"response":"accept","answers":{"q":[]}}', /answer for "q"/);
  bad('{"response":"accept","extra":1}', /unknown key "extra"/);
});

test("checkPayloadAgainstGate: kind, options, question ids and answer shapes must fit the live gate", () => {
  const [input, tool] = collectPendingGates({ activeTurn: ACTIVE_TURN } as unknown as ChatState);
  const ok = (p: string, g: PendingGate) => assert.doesNotThrow(() => checkPayloadAgainstGate(parseAnswerPayload(p, "f"), g));
  const no = (p: string, g: PendingGate, re: RegExp) => assert.throws(() => checkPayloadAgainstGate(parseAnswerPayload(p, "f"), g), (e: unknown) => e instanceof CanaryError && re.test(e.message), p);
  ok(APPROVE, tool); ok('{"approve":false}', tool); ok('{"approve":false,"option":"deny-once"}', tool);
  ok(ACCEPT, input); ok('{"response":"cancel"}', input);
  no(APPROVE, input, /is input, answer file is for tool-confirmation/);
  no(ACCEPT, tool, /is tool-confirmation, answer file is for input/);
  no('{"approve":true,"option":"nope"}', tool, /not offered/);
  no('{"approve":true,"option":"deny-once"}', tool, /is a deny option but the answer is approve/);
  no('{"response":"accept","answers":{"q-zzz":"opt-a"}}', input, /no question "q-zzz"/);
  no('{"response":"accept","answers":{"q-single":"opt-z"}}', input, /has no option "opt-z"/);
  no('{"response":"accept","answers":{"q-single":["opt-a"]}}', input, /single-select/);
  no('{"response":"accept","answers":{"q-multi":"x1"}}', input, /multi-select/);
  no('{"response":"accept","answers":{"q-multi":["x1","x2","x3"]}}', input, /at most 2/);
  no('{"response":"accept","answers":{"q-multi":["x1","x1"]}}', input, /repeats/);
  no('{"response":"accept","answers":{"q-bool":"yes"}}', input, /boolean/);
  no('{"response":"accept","answers":{"q-text":"free text"}}', input, /only choice answers/);
  no('{"response":"accept","answers":{"q-multi":["x1"]}}', input, /required question "q-single" is unanswered/);
  no('{"response":"accept"}', input, /required question "q-single" is unanswered/);
  ok('{"response":"accept","answers":{"q-single":"opt-a"}}', input);
  ok('{"response":"decline"}', input);
});

test("buildAnswerAction: binary tool confirmation (never edited input) and input completion", () => {
  assert.deepEqual(buildAnswerAction(parseAnswerPayload(APPROVE, "f"), "tc-1", TURN), { type: "chat/toolCallConfirmed", turnId: TURN, toolCallId: "tc-1", approved: true, confirmed: "user-action", selectedOptionId: "allow-once" });
  assert.deepEqual(buildAnswerAction(parseAnswerPayload('{"approve":false}', "f"), "tc-1", TURN), { type: "chat/toolCallConfirmed", turnId: TURN, toolCallId: "tc-1", approved: false, reason: "denied" });
  assert.deepEqual(buildAnswerAction(parseAnswerPayload(ACCEPT, "f"), "req-1", null), {
    type: "chat/inputCompleted", requestId: "req-1", response: "accept",
    answers: {
      "q-single": { state: "submitted", value: { kind: "selected", value: "opt-b" } },
      "q-multi": { state: "submitted", value: { kind: "selected-many", value: ["x1", "x3"] } },
      "q-bool": { state: "submitted", value: { kind: "boolean", value: true } },
    },
  });
  assert.deepEqual(buildAnswerAction(parseAnswerPayload('{"response":"cancel"}', "f"), "req-1", null), { type: "chat/inputCompleted", requestId: "req-1", response: "cancel" });
});

// ---- ticket + host scope ----

test("ticket covers host scope, session, gate id and the exact answer bytes", () => {
  assert.equal(tunnelHostScope(TUNNEL_ID), `tunnel:${TUNNEL_ID}`);
  assert.equal(answerTicketPreimage("tunnel:x", S1, "tc-1", APPROVE), `tunnel:x\n${S1}\ntc-1\n${APPROVE}`);
  // A keyed ticket minted for one (scope, session, gate, bytes)
  // tuple verifies only for that exact tuple.
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-gates-ticket-"));
  try {
    const base = mintAnswerTicket(dir, "tunnel:x", S1, "tc-1", APPROVE);
    assert.match(base, /^v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
    assert.doesNotThrow(() => verifyTicket(dir, base, "answer", answerTicketPreimage("tunnel:x", S1, "tc-1", APPROVE)));
    const variants: [string, string, string, string, string][] = [
      ["host scope", "tunnel:y", S1, "tc-1", APPROVE],
      ["session", "tunnel:x", S2, "tc-1", APPROVE],
      ["gate id", "tunnel:x", S1, "tc-2", APPROVE],
      ["exact bytes", "tunnel:x", S1, "tc-1", APPROVE.trimEnd()],
    ];
    for (const [why, scope, session, gate, payload] of variants) {
      assert.throws(() => verifyTicket(dir, base, "answer", answerTicketPreimage(scope, session, gate, payload)), /ticket mismatch/, why);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("assertTunnelIdMatch: the picked tunnel's id must equal the id typed", () => {
  assert.doesNotThrow(() => assertTunnelIdMatch({ tunnelId: TUNNEL_ID, name: TUNNEL_NAME }, TUNNEL_ID));
  assert.throws(() => assertTunnelIdMatch({ tunnelId: TUNNEL_ID, name: TUNNEL_NAME }, TUNNEL_NAME), (e: unknown) => e instanceof CliError && e.code === "usage" && /by id only/.test(e.message));
});

// ---- cli: refusals before any network I/O ----

test("cli answer: ticket mismatch aborts before any network call, in both modes", async () => {
  clearGates(); allowlist(S1);
  const f = tmpFiles({ "a.json": APPROVE });
  const cases: [string[], string][] = [
    [D(), "0".repeat(64)],
    [T(), "0".repeat(64)],
    // A ticket minted for a different host scope (the name, not the id) does not match.
    [T(TUNNEL_NAME), mintAnswerTicket(HOME, tunnelHostScope(TUNNEL_ID), S1, "tc-1", APPROVE)],
    // A ticket minted for a different gate does not match.
    [D(), mintAnswerTicket(HOME, SCOPE(), S1, "req-1", APPROVE)],
  ];
  for (const [target, ticket] of cases) {
    for (const dry of [[], ["--dry-run"]]) {
      const r = await run(["answer", ...target, "--session", S1, "--gate", "tc-1", "--answer-file", f["a.json"], "--ticket-sha256", ticket, ...dry, "--json"]);
      assert.equal(r.exitCode, 1); assert.equal(jsonOf(r).error, "sha-mismatch", r.err);
      noIo(r);
    }
  }
  clearGates();
});

test("cli answer: not-allowlisted, malformed answer file, and missing flags refuse before any network call", async () => {
  clearGates();
  const f = tmpFiles({ "a.json": APPROVE, "bad.json": '{"approve":true,"editedToolInput":"x"}' });
  let r = await run(["answer", ...D(), "--session", S1, "--gate", "tc-1", "--answer-file", f["a.json"], "--ticket-sha256", mintAnswerTicket(HOME, SCOPE(), S1, "tc-1", APPROVE), "--json"]);
  assert.equal(jsonOf(r).error, "not-allowlisted"); noIo(r);
  allowlist(S1);
  r = await run(["answer", ...D(), "--session", S1, "--gate", "tc-1", "--answer-file", f["bad.json"], "--ticket-sha256", mintAnswerTicket(HOME, SCOPE(), S1, "tc-1", readFileSync(f["bad.json"], "utf8")), "--json"]);
  assert.equal(jsonOf(r).error, "usage"); assert.match(String(jsonOf(r).message), /edited tool input/); noIo(r);
  r = await run(["answer", ...D(), "--session", S1, "--answer-file", f["a.json"], "--ticket-sha256", "0".repeat(64), "--json"]);
  assert.equal(jsonOf(r).error, "usage"); noIo(r);
  r = await run(["answer", "--session", S1, "--gate", "tc-1", "--answer-file", f["a.json"], "--ticket-sha256", "0".repeat(64), "--json"]);
  assert.equal(jsonOf(r).error, "usage"); noIo(r);
  clearGates();
});

// ---- cli: dry-run envelopes ----

test("cli answer --dry-run: envelope from the payload alone; no host needed, no gate files", async () => {
  clearGates(); allowlist(S1);
  const f = tmpFiles({ "a.json": APPROVE, "i.json": ACCEPT });
  // Direct mode at a URL nothing listens on: the dry-run never connects.
  const deadUrl = "ws://127.0.0.1:1";
  const deadScope = parseDirectUrl(deadUrl).url;
  const deadTicket = mintAnswerTicket(HOME, deadScope, S1, "tc-1", APPROVE);
  let r = await run(["answer", "--url", deadUrl, "--token-file", TOKEN_FILE, "--session", S1, "--gate", "tc-1", "--answer-file", f["a.json"], "--ticket-sha256", deadTicket, "--dry-run", "--json"]);
  assert.equal(r.exitCode, undefined, r.err); noIo(r);
  assert.deepEqual(jsonOf(r), {
    dryRun: true, hostScope: deadScope, session: S1, gate: "tc-1", gateKind: "tool-confirmation", answerSha256: sha256Hex(APPROVE), ticketSha256: deadTicket,
    envelope: { channel: null, action: { type: "chat/toolCallConfirmed", turnId: null, toolCallId: "tc-1", approved: true, confirmed: "user-action", selectedOptionId: "allow-once" } },
  });
  assert.match(r.err, /dry-run: nothing dispatched, no host contacted/);
  assert.doesNotMatch(r.out + r.err, new RegExp(TOKEN));
  // Tunnel mode: no Dev Tunnels REST call either.
  r = await run(["answer", ...T(), "--session", S1, "--gate", "req-1", "--answer-file", f["i.json"], "--ticket-sha256", mintAnswerTicket(HOME, tunnelHostScope(TUNNEL_ID), S1, "req-1", ACCEPT), "--dry-run", "--json"]);
  assert.equal(r.exitCode, undefined, r.err); noIo(r);
  const v = jsonOf(r) as { hostScope: string; gateKind: string; envelope: { channel: null; action: { type: string; requestId: string } } };
  assert.equal(v.hostScope, `tunnel:${TUNNEL_ID}`); assert.equal(v.gateKind, "input");
  assert.equal(v.envelope.action.type, "chat/inputCompleted"); assert.equal(v.envelope.action.requestId, "req-1");
  // Human mode prints the envelope on stdout.
  r = await run(["answer", ...T(), "--session", S1, "--gate", "req-1", "--answer-file", f["i.json"], "--ticket-sha256", mintAnswerTicket(HOME, tunnelHostScope(TUNNEL_ID), S1, "req-1", ACCEPT), "--dry-run"]);
  assert.equal(r.exitCode, undefined, r.err); noIo(r);
  assert.match(r.out, /"type": "chat\/inputCompleted"/); assert.match(r.out, /dry-run: nothing dispatched/);
  clearGates();
});

test("cli gates --json: the active turn's open gates as structured output (direct and tunnel)", async () => {
  for (const target of [D(), T()]) {
    const r = await run(["gates", ...target, "--session", S1, "--json"]);
    assert.equal(r.exitCode, undefined, r.err);
    assert.equal(r.dispatches, 0);
    const v = jsonOf(r) as { session: string; chat: string; activeTurn: string; gates: PendingGate[] };
    assert.equal(v.session, S1); assert.equal(v.chat, C1); assert.equal(v.activeTurn, TURN);
    assert.deepEqual(v.gates, collectPendingGates({ activeTurn: ACTIVE_TURN } as unknown as ChatState, C1));
    assert.match(r.err, /gate kind=tool-confirmation id=tc-1/);
  }
  const idle = await run(["gates", ...D(), "--session", S2, "--json"]);
  assert.deepEqual((jsonOf(idle) as { gates: unknown[]; activeTurn: unknown }).gates, []);
  assert.equal(jsonOf(idle).activeTurn, null);
});

// ---- cli: tunnel id post-pick abort ----

test("cli answer: tunnel mode targets by id only — a name that picks the tunnel aborts before connecting", async () => {
  clearGates(); allowlist(S1);
  const f = tmpFiles({ "a.json": APPROVE });
  // The ticket is valid for what was typed, so the local check passes; the post-pick check must stop it.
  const r = await run(["answer", ...T(TUNNEL_NAME), "--session", S1, "--gate", "tc-1", "--answer-file", f["a.json"], "--ticket-sha256", mintAnswerTicket(HOME, tunnelHostScope(TUNNEL_NAME), S1, "tc-1", APPROVE), "--json"]);
  assert.equal(r.exitCode, 1);
  const v = jsonOf(r);
  assert.equal(v.error, "usage"); assert.match(String(v.message), /by id only/); assert.match(String(v.message), new RegExp(TUNNEL_ID));
  assert.ok(r.fetches > 0, "the tunnel list was read to pick the host");
  assert.equal(r.conns.length, 0, "no socket opened to the host");
  assert.equal(r.dispatches, 0);
  assert.equal(existsSync(FLAG), false);
  clearGates();
});

// ---- cli: live answer ----

test("cli answer live (direct): canary → single toolCallConfirmed → gate cleared → flag removed; allowlist untouched", async () => {
  clearGates(); allowlist(S1);
  const allowBefore = readFileSync(SESSIONS, "utf8");
  const f = tmpFiles({ "a.json": APPROVE });
  const r = await run(["answer", ...D(), "--session", S1, "--gate", "tc-1", "--answer-file", f["a.json"], "--ticket-sha256", mintAnswerTicket(HOME, SCOPE(), S1, "tc-1", APPROVE), "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.dispatches, 1);
  const sent = dispatched.at(-1)!;
  assert.equal(sent.channel, C1);
  assert.deepEqual(sent.action, { type: "chat/toolCallConfirmed", turnId: TURN, toolCallId: "tc-1", approved: true, confirmed: "user-action", selectedOptionId: "allow-once" });
  assert.equal("editedToolInput" in sent.action, false);
  const v = jsonOf(r) as Record<string, unknown> & { dispatched: { type: string; verified: boolean; resolution: string } };
  assert.equal(v.dryRun, false); assert.equal(v.host, `ws://127.0.0.1:${port}`); assert.equal(v.chat, C1); assert.equal(v.turnId, TURN);
  assert.equal(v.hostScope, SCOPE()); assert.equal(v.gatesOff, true);
  assert.deepEqual({ ...v.dispatched, clientSeq: 0 }, { type: "chat/toolCallConfirmed", clientSeq: 0, verified: true, resolution: "running" });
  assert.equal(existsSync(FLAG), false, ".write-enabled removed");
  assert.equal(readFileSync(SESSIONS, "utf8"), allowBefore, ".write-sessions untouched");
  assert.doesNotMatch(r.out + r.err, new RegExp(TOKEN));
  clearGates();
});

test("cli answer live (tunnel, by id): inputCompleted with choice answers; resolution recorded", async () => {
  clearGates(); allowlist(S1);
  const f = tmpFiles({ "i.json": ACCEPT });
  const r = await run(["answer", ...T(), "--session", S1, "--gate", "req-1", "--answer-file", f["i.json"], "--ticket-sha256", mintAnswerTicket(HOME, tunnelHostScope(TUNNEL_ID), S1, "req-1", ACCEPT), "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.dispatches, 1);
  assert.equal(dispatched.at(-1)!.action.type, "chat/inputCompleted");
  assert.equal(dispatched.at(-1)!.action.requestId, "req-1");
  const v = jsonOf(r) as { tunnelId: string; dispatched: { verified: boolean; resolution: string } };
  assert.equal(v.tunnelId, TUNNEL_ID); assert.equal(v.dispatched.verified, true); assert.equal(v.dispatched.resolution, "accept");
  assert.equal(existsSync(FLAG), false);
  clearGates();
});

test("cli answer live: canary aborts when the gate is gone or the answer does not fit — nothing sent, flag never raised", async () => {
  clearGates(); allowlist(S1);
  const f = tmpFiles({ "a.json": APPROVE, "d.json": '{"approve":true,"option":"deny-once"}' });
  // req-0 is already answered; tc-9 does not exist.
  for (const [gate, file] of [["tc-9", "a.json"], ["req-0", "a.json"], ["tc-1", "d.json"]] as const) {
    const text = readFileSync(f[file], "utf8");
    const r = await run(["answer", ...D(), "--session", S1, "--gate", gate, "--answer-file", f[file], "--ticket-sha256", mintAnswerTicket(HOME, SCOPE(), S1, gate, text), "--json"]);
    assert.equal(r.exitCode, 1);
    assert.equal(jsonOf(r).error, "host-error"); assert.match(String(jsonOf(r).message), /^canary abort:/);
    assert.equal(r.dispatches, 0); assert.equal(existsSync(FLAG), false);
  }
  clearGates();
});

test("cli answer live: a stale .write-enabled refuses after the canary — nothing sent, the stale flag is left alone", async () => {
  clearGates(); allowlist(S1);
  writeFileSync(FLAG, "");
  const f = tmpFiles({ "a.json": APPROVE });
  const r = await run(["answer", ...D(), "--session", S1, "--gate", "tc-1", "--answer-file", f["a.json"], "--ticket-sha256", mintAnswerTicket(HOME, SCOPE(), S1, "tc-1", APPROVE), "--json"]);
  assert.equal(r.exitCode, 1); assert.equal(jsonOf(r).error, "gate-disabled");
  assert.equal(r.dispatches, 0);
  assert.equal(existsSync(FLAG), true);
  clearGates();
});

// ---- module: dispatch / verify / recheck ----

async function directClient(gate: WriteGate): Promise<AhpClient> {
  const client = new AhpClient(await openDirectTransport(parseDirectUrl(URL_()), { token: new Secret(TOKEN), writeGate: gate, flagPath: join(HOME, ".disconnected") }));
  client.connect();
  await client.request("initialize", { channel: "ahp-root://", clientId: "test", protocolVersions: ["1.0.0"], initialSubscriptions: [] } as never);
  return client;
}

test("dispatchAnswer: bounded verify — verified=false on timeout, exactly one dispatch, never retried", async () => {
  silent = true;
  const gate: WriteGate = { enabled: true, channels: new Set<string>() };
  const client = await directClient(gate);
  try {
    const planned = await planAnswer(client, { sessionUri: S1, gateId: "tc-1", payload: parseAnswerPayload(APPROVE, "f") });
    gate.channels.add(planned.plan.chatUri);
    const before = dispatched.length; const t0 = Date.now();
    const r = await dispatchAnswer(client, planned, 300);
    assert.equal(r.verified, false); assert.equal(r.resolution, null);
    assert.ok(Date.now() - t0 >= 250, "waited out the verify window");
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(dispatched.length - before, 1, "exactly one dispatch");
    await planned.chatTracker.close(); await planned.sessionTracker.close();
  } finally { silent = false; await client.shutdown().catch(() => {}); }
});

test("recheckGate: aborts when the gate changed or cleared between the canary and the gate opening", async () => {
  const gate: WriteGate = { enabled: false, channels: new Set<string>() };
  const client = await directClient(gate);
  try {
    const planned = await planAnswer(client, { sessionUri: S1, gateId: "tc-1", payload: parseAnswerPayload(APPROVE, "f") });
    assert.doesNotThrow(() => recheckGate(planned));
    const original = planned.chatTracker.state;
    const withParts = (parts: unknown[]) => ({ ...original, activeTurn: { ...original.activeTurn!, responseParts: parts } }) as ChatState;
    planned.chatTracker.state = withParts([{ kind: "toolCall", toolCall: { ...TOOL_PART.toolCall, toolInput: "rm -rf ~" } }]);
    assert.throws(() => recheckGate(planned), (e: unknown) => e instanceof CanaryError && /changed since the canary/.test(e.message));
    planned.chatTracker.state = withParts([]);
    assert.throws(() => recheckGate(planned), (e: unknown) => e instanceof CanaryError && /no longer open/.test(e.message));
    await planned.chatTracker.close(); await planned.sessionTracker.close();
  } finally { await client.shutdown().catch(() => {}); }
});

// ---- wait --until gate ----

test("wait --until gate: watches activeTurn, not the status bits — reached on an existing or late-arriving gate; timeout exit 2", async () => {
  assert.equal(statusMatches("input_needed", "gate"), false, "status never satisfies the gate target");
  let r = await run(["wait", ...D(), "--session", S1, "--until", "gate", "--timeout", "5", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  let v = jsonOf(r) as { reached: boolean; until: string; gates: PendingGate[]; chat: string };
  assert.equal(v.reached, true); assert.equal(v.until, "gate"); assert.equal(v.chat, C1);
  assert.deepEqual(v.gates.map((g) => g.id), ["req-1", "tc-1"]);
  // S3: the session status stays idle throughout; the gate arrives as a chat action.
  r = await run(["wait", ...D(), "--session", S3, "--until", "gate", "--timeout", "5", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  v = jsonOf(r) as typeof v & { status: string };
  assert.equal(v.reached, true); assert.deepEqual(v.gates.map((g) => `${g.kind}:${g.id}`), ["input:late-1"]);
  assert.equal((v as unknown as { status: string }).status, "idle");
  r = await run(["wait", ...D(), "--session", S2, "--until", "gate", "--timeout", "1", "--json"]);
  assert.equal(r.exitCode, 2);
  const e = jsonOf(r);
  assert.equal(e.error, "timeout"); assert.equal(e.reached, false); assert.deepEqual(e.gates, []);
  r = await run(["wait", ...D(), "--session", S1, "--until", "gates", "--json"]);
  assert.equal(jsonOf(r).error, "usage");
});

// ---- gate-text escaping at the render site ----

test("escapeGateText: control characters become visible escapes; printable text is untouched", () => {
  assert.equal(escapeGateText("plain text — ünïcode ✓"), "plain text — ünïcode ✓");
  assert.equal(escapeGateText("a\nb\rc\td"), "a\\nb\\rc\\td");
  assert.equal(escapeGateText("x\x1b[31my"), "x\\e[31my");
  assert.equal(escapeGateText("\x07\x00\x7f\x85"), "\\x07\\x00\\x7f\\x85");
});

test("formatGates: host-supplied tool text cannot inject terminal controls or forged lines", () => {
  const evil = "ev\x1b[31mil\nforged gate line\r\ttab\x07bell\x7f";
  const gate: PendingGate = {
    kind: "tool-confirmation", id: "g\x1b1", turnId: "t1", toolName: evil, displayName: "x",
    invocationMessage: evil, toolInput: evil, fingerprint: "f".repeat(64),
  };
  const lines = formatGates([gate]);
  for (const l of lines) assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(l), `raw control character in rendered line: ${JSON.stringify(l)}`);
  const flat = lines.join("\n");
  assert.ok(flat.includes("ev\\e[31mil\\nforged gate line\\r\\ttab\\x07bell\\x7f"), "the text survives, escaped");
  assert.equal(lines.filter((l) => l.startsWith("gate ")).length, 1, "no forged gate line");
});
