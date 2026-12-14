/** `--json` output discipline, end-to-end against a fake host.
 *
 *  Drives the exported main() in-process for every in-scope command with
 *  --json and asserts stdout is exactly ONE JSON.parse-able value (object
 *  or array) while the human text lands on stderr; error paths assert
 *  `{error, message}` (code from the fixed set) + nonzero exit, with no
 *  usage text on stdout. Also asserts the human (no --json) output is
 *  unchanged for spot-checked commands.
 *
 *  Fake host: global fetch is stubbed for the Dev Tunnels REST calls (one
 *  protocolv5 tunnel whose portUriFormat points at a local WebSocketServer;
 *  v5 = no gateway handshake), and the WebSocketServer speaks just enough
 *  AHP JSON-RPC (initialize, listSessions, subscribe/unsubscribe,
 *  fetchTurns, dispatchAction echo). State lives in a temp
 *  AHP_DEVTUNNEL_HOME (node --test runs each file in its own process). */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { main } from "../src/cli.js";
import { CanaryError, sha256Hex, TitleMismatchError } from "../src/prompt.js";
import { GatewayTimeout } from "../src/tunnel-gateway.js";
import { ERROR_CODES, classifyError, emitJson, failJson, resetJsonWriter } from "../src/json-output.js";
import { COMMANDS } from "../src/flags.js";

const HOME = mkdtempSync(join(tmpdir(), "ahp-cli-json-state-"));
process.env.AHP_DEVTUNNEL_HOME = HOME;
delete process.env.AHP_HEALTH_RIGS;
writeFileSync(join(HOME, ".tokens.json"), JSON.stringify({ access: "fake-access", refresh: null, expiresAt: null }), { mode: 0o600 });

const TUNNEL = "fake-tunnel-1";
const S1 = "ahp-session:/11111111-1111-4111-8111-111111111111";
const S2 = "ahp-session:/22222222-2222-4222-8222-222222222222";
const C1 = "ahp-chat:/c1"; const C2 = "ahp-chat:/c2";
const TITLE = "Fake One";

const SUMMARIES = [
  { resource: S1, provider: "copilotcli", title: TITLE, status: 1, createdAt: "2026-12-01T09:00:00.000Z", modifiedAt: "2026-12-01T10:00:00.000Z", workingDirectories: ["file:///work/a"] },
  { resource: S2, provider: "copilotcli", title: "Fake Two", status: 24 | 64, createdAt: "2026-12-01T09:00:00.000Z", modifiedAt: "2026-12-01T11:00:00.000Z" },
];
const sessionState = (uri: string): Record<string, unknown> => {
  const s = SUMMARIES.find((x) => x.resource === uri)!;
  return {
    resource: uri, provider: s.provider, title: s.title, status: s.status, lifecycle: "ready", activeClients: [],
    chats: [{ resource: uri === S1 ? C1 : C2 }], defaultChat: uri === S1 ? C1 : C2,
    customizations: [
      { type: "agent", name: "builder", id: "builder", uri: "file:///agents/builder.md", description: "Builds things" },
      // Context visibility: only id/name/type/enabled/status may survive the projection.
      { type: "plugin", id: "plug-1", name: "Toolkit", uri: "file:///home/someone/.plugins/toolkit", _meta: { secret: "x" }, enablement: [{ kind: "workspace", uri: "file:///work/a", enabled: true }], load: { kind: "loaded" },
        children: [{ type: "skill", id: "sk-child", name: "Lint", uri: "file:///home/someone/.plugins/toolkit/lint", enabled: false }] },
      { type: "mcpServer", id: "mcp-1", name: "Docs", uri: "https://mcp.example.test/sse?token=abc", channel: "mcp://docs", _meta: { headers: { Authorization: "Bearer zzz" } },
        state: { kind: "authRequired", reason: "required", resource: { resource: "https://mcp.example.test" }, oauthClient: { clientId: "cid", clientSecret: "shh" } } },
    ],
  };
};
const chatState = (uri: string): Record<string, unknown> => ({
  resource: uri,
  turns: uri === C1
    ? [
      { id: "t1", message: { text: "first question" }, responseParts: [{ kind: "markdown", content: `first answer, spawned ${S2}` }] },
      { id: "t2", message: { text: "second question" }, responseParts: [{ kind: "markdown", content: "second answer" }],
        usage: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 800, model: "m-strong", _meta: { credits: 3 } } },
    ]
    : [{ id: "t3", message: { text: "child" }, responseParts: [{ kind: "markdown", content: "opened PR #42" }] }],
});
const ROOT = {
  agents: [{ provider: "copilotcli", displayName: "Copilot", models: [{ id: "m-fast", name: "Fast" }, { id: "m-strong", name: "Strong", configSchema: { type: "object" } }] }],
  activeSessions: [{ resource: S1, modifiedAt: "2026-12-01T10:00:00.000Z" }],
};

let wss: WebSocketServer; let port = 0;
const dispatched: { channel: string; action: { type: string } }[] = [];
before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let serverSeq = 1;
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; action?: { type: string }; clientSeq?: number } };
      const ch = f.params?.channel ?? "";
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "listSessions": return reply(f.id, { items: SUMMARIES });
        case "subscribe": {
          let state: unknown;
          if (ch === "ahp-root://") state = ROOT;
          else if (ch.startsWith("ahp-session:")) state = SUMMARIES.some((s) => s.resource === ch) ? sessionState(ch) : undefined;
          else if (ch.startsWith("ahp-chat:")) state = chatState(ch);
          return reply(f.id, state ? { snapshot: { state, serverSeq: 1 } } : {});
        }
        case "fetchTurns": return reply(f.id, {});
        case "dispatchAction": {
          dispatched.push({ channel: ch, action: f.params!.action! });
          // Accept: echo the action on the channel, as a host would.
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: ch, action: f.params!.action, serverSeq: ++serverSeq, origin: { clientId: "x", clientSeq: f.params!.clientSeq } } }));
          return;
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => { wss.close(); rmSync(HOME, { recursive: true, force: true }); });

/** Dev Tunnels REST fake: one online protocolv5 tunnel → the local WSS. */
async function fakeFetch(url: string | URL): Promise<Response> {
  const u = new URL(String(url));
  const tunnel = { tunnelId: TUNNEL, clusterId: "usw2", labels: ["vscode-server-launcher", "protocolv5", "fake-box"], status: { hostConnectionCount: 1 }, ports: [{ portNumber: 31546 }] };
  if (u.pathname === "/tunnels") return new Response(JSON.stringify({ value: [{ value: [tunnel] }] }), { status: 200 });
  if (u.pathname === `/tunnels/${TUNNEL}`) {
    // {port} lands in the path; the fake WSS ignores the path.
    return new Response(JSON.stringify({ ...tunnel, endpoints: [{ portUriFormat: `http://127.0.0.1:${port}/p{port}` }], accessTokens: { connect: "fake-connect" } }), { status: 200 });
  }
  return new Response("{}", { status: 404 });
}

interface Run { exitCode: number | undefined; out: string; err: string }
async function run(argv: string[]): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  mock.method(globalThis, "fetch", fakeFetch);
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n") };
  } finally { process.exitCode = prior; mock.restoreAll(); }
}
/** stdout is exactly one JSON value (object or array). */
function one(r: Run): Record<string, unknown> {
  const v = JSON.parse(r.out) as unknown; // throws on non-JSON or two values
  assert.ok(v !== null && typeof v === "object", "stdout is an object or array");
  return v as Record<string, unknown>;
}
function assertError(r: Run, code: string, exit = 1): Record<string, unknown> {
  assert.equal(r.exitCode, exit, `exit code for ${code}: ${r.out} / ${r.err}`);
  const v = one(r);
  assert.equal(v.error, code); assert.equal(typeof v.message, "string");
  assert.ok((ERROR_CODES as readonly string[]).includes(v.error as string));
  assert.doesNotMatch(r.out, /Usage: /, "no usage text on stdout");
  assert.ok(r.err.length > 0, "human text on stderr");
  return v;
}
function tmpFiles(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-json-files-"));
  const paths: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) { paths[k] = join(dir, k); writeFileSync(paths[k], v); }
  return paths;
}
const T = ["--tunnel", TUNNEL];

// ---- the writer ----

test("emitJson writes exactly one value per run; failJson shapes {error, message}", () => {
  const logs: string[] = [];
  mock.method(console, "log", (s: string) => { logs.push(s); });
  const prior = process.exitCode;
  try {
    resetJsonWriter();
    emitJson({ a: 1 });
    assert.throws(() => emitJson({ b: 2 }), /twice/);
    assert.throws(() => { resetJsonWriter(); emitJson("str" as never); }, /object or array/);
    resetJsonWriter();
    failJson("timeout", "slow", { clientSeq: 3 }, 2);
    assert.equal(process.exitCode, 2);
    assert.deepEqual(JSON.parse(logs.at(-1)!), { clientSeq: 3, error: "timeout", message: "slow" });
  } finally { process.exitCode = prior; mock.restoreAll(); resetJsonWriter(); }
});

test("failJson after a value was emitted prints no second value but still sets the exit code", () => {
  const logs: string[] = [];
  mock.method(console, "log", (s: string) => { logs.push(s); });
  const prior = process.exitCode;
  try {
    resetJsonWriter();
    emitJson({ ok: true });
    const n = logs.length;
    failJson("host-error", "late failure", {}, 2);
    assert.equal(logs.length, n, "stdout keeps exactly the one value already emitted");
    assert.equal(process.exitCode, 2, "the exit code still signals the failure");
  } finally { process.exitCode = prior; mock.restoreAll(); resetJsonWriter(); }
});

test("README's error-code list and ERROR_CODES are the same set", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const line = readme.split("\n").find((l) => l.startsWith("Error codes (fixed set):"));
  assert.ok(line, "README carries the fixed-set error-code line");
  const listed = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort();
  assert.deepEqual(listed, [...ERROR_CODES].sort());
});

test("COMMANDS: --json is a bool on every in-scope command", () => {
  for (const c of ["hosts", "health", "probe", "read", "sync", "enrich", "models", "agents", "fanout", "wait", "send", "prompt", "spawn", "spawn-send", "archive"]) {
    assert.ok(COMMANDS[c].bools.includes("--json"), c);
  }
});

// ---- every in-scope command, success path ----

test("hosts --json", async () => {
  const r = await run(["hosts", "--json"]);
  assert.equal(r.exitCode, undefined);
  const v = one(r) as { tunnels: Array<Record<string, unknown>> };
  assert.deepEqual(v.tunnels, [{ name: "fake-box", tunnelId: TUNNEL, clusterId: "usw2", online: true, protocolVersion: 5, hostConnectionCount: 1, ports: [31546] }]);
  assert.match(r.err, /^online {3}fake-box {2}id=fake-tunnel-1/);
});

test("probe --json matches the human probe line's facts", async () => {
  const human = await run(["probe", ...T]);
  const r = await run(["probe", ...T, "--json"]);
  assert.equal(r.exitCode, undefined);
  const v = one(r);
  assert.deepEqual(v, { host: "fake-box", tunnelId: TUNNEL, protocolVersion: "1.0.0", sessionCount: 2, breakdown: { idle: 1, in_progress: 0, input_needed: 1, error: 0, unknown: 0 }, archived: 1 });
  assert.equal(r.err, human.out, "human line moves to stderr unchanged");
  assert.match(human.out, /AHP protocolVersion 1\.0\.0 — 2 sessions: 1 input-needed, 0 in-progress, 1 idle, 0 error, 0 unknown; 1 archived/);
  assert.equal(human.err, "");
});

test("sync --dry-run --json: one value (no probe line on stdout)", async () => {
  const human = await run(["sync", "--dry-run", ...T]);
  const r = await run(["sync", "--dry-run", ...T, "--json"]);
  const v = one(r) as { dryRun: boolean; sessions: unknown[]; sessionCount: number };
  assert.equal(v.dryRun, true); assert.equal(v.sessionCount, 2);
  // Same mapped records the human mode prints after its probe line.
  const humanJson = human.out.slice(human.out.indexOf("\n") + 1);
  assert.deepEqual(v.sessions, JSON.parse(humanJson));
  assert.match(r.err, /^Host: fake-box/);
});

test("health --json matches the human table", async () => {
  const human = await run(["health"]);
  const r = await run(["health", "--json"]);
  const v = one(r) as { hosts: Array<Record<string, unknown>>; rigs: unknown[]; rigsConfigured: boolean; tunnelSweep: boolean; stateDir: { dir: string } };
  assert.deepEqual(v.hosts, [{ host: "fake-box", tunnelId: TUNNEL, protocolVersion: 5, state: "online", ahpProtocolVersion: "1.0.0", sessionCount: 2, breakdown: { idle: 1, in_progress: 0, input_needed: 1, error: 0, unknown: 0 } }]);
  assert.deepEqual(v.rigs, []); assert.equal(v.rigsConfigured, false); assert.equal(v.tunnelSweep, true);
  assert.equal(v.stateDir.dir, HOME);
  // The state-dir roll-up comes first, then the host table.
  assert.match(human.out, /^state {4}/);
  assert.match(human.out, /\nonline {3}fake-box {2}id=fake-tunnel-1 protocolv5 — 2 sessions: 1 input-needed, 0 in-progress, 1 idle, 0 error/);
  assert.equal(r.err, human.out);
});

const CONTEXT_VIEW = {
  customizations: [
    { id: "builder", name: "builder", type: "agent" },
    { id: "plug-1", name: "Toolkit", type: "plugin", enabled: true, status: "loaded" },
    { id: "sk-child", name: "Lint", type: "skill", enabled: false },
  ],
  mcpServers: [{ id: "mcp-1", name: "Docs", type: "mcpServer", status: "authRequired" }],
};
test("read --json: turns as JSON, same facts as the rendered text", async () => {
  const human = await run(["read", ...T, "--session", S1]);
  assert.match(human.out, /^session: ahp-session:\/1111.*\ntitle: Fake One\nchat: ahp-chat:\/c1\nturns: 2 of 2/);
  const r = await run(["read", ...T, "--session", S1, "--turns", "1", "--json"]);
  const v = one(r);
  // Additive fields: per-turn usage (no unitless credits), allowlisted customization/MCP view.
  assert.deepEqual(v, { session: S1, title: TITLE, chat: C1, totalTurns: 2, renderedTurns: 1, ...CONTEXT_VIEW, turns: [{ userText: "second question", agentText: "second answer", openInputText: null, usage: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 800, model: "m-strong" } }] });
  for (const leak of ["file:///", "token=abc", "Bearer", "clientSecret", "shh", "mcp://", "_meta", "credits"]) assert.ok(!r.out.includes(leak), `read --json leaks ${leak}`);
  assert.ok(r.err.length > 0);
});

test("read --out --json: wrote-line on stderr, summary on stdout, file written", async () => {
  const outFile = join(mkdtempSync(join(tmpdir(), "ahp-cli-json-read-")), "read.txt");
  const r = await run(["read", ...T, "--session", S1, "--out", outFile, "--json"]);
  const v = one(r);
  assert.deepEqual(v, { session: S1, title: TITLE, chat: C1, totalTurns: 2, renderedTurns: 2, ...CONTEXT_VIEW, out: outFile });
  assert.match(r.err, /read\.txt: 2 turns total, 2 rendered/);
  assert.match(readFileSync(outFile, "utf8"), /=== turn 2 ===/);
});

test("enrich --out --json: wrote-lines on stderr, one summary on stdout", async () => {
  const outFile = join(mkdtempSync(join(tmpdir(), "ahp-cli-json-enrich-")), "enrichment.json");
  const r = await run(["enrich", ...T, "--out", outFile, "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const v = one(r) as { hosts: Array<Record<string, unknown>>; out: string; total: number };
  assert.equal(v.out, outFile); assert.equal(typeof v.total, "number");
  assert.equal(v.hosts[0].host, "fake-box"); assert.equal(v.hosts[0].online, true);
  assert.match(r.err, /enrichment\.json: \d+ sessions total/);
  assert.ok(existsSync(outFile));
  // Additive entry fields: usage summary + allowlisted customization/MCP view.
  const entry = (JSON.parse(readFileSync(outFile, "utf8")) as Record<string, { usage: unknown; customizations: unknown; mcpServers: unknown }>)[`${TUNNEL}::${S1}`];
  assert.deepEqual(entry.usage, { lastTurn: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 800, model: "m-strong" }, turnsWithUsage: 1, inputTokens: 1200, outputTokens: 340, cacheReadTokens: 800 });
  assert.deepEqual({ customizations: entry.customizations, mcpServers: entry.mcpServers }, CONTEXT_VIEW);
});

test("models --json", async () => {
  const r = await run(["models", ...T, "--json"]);
  const v = one(r);
  assert.deepEqual(v, { host: "fake-box", tunnelId: TUNNEL, agents: [{ provider: "copilotcli", displayName: "Copilot", models: [{ id: "m-fast", name: "Fast" }, { id: "m-strong", name: "Strong", configSchema: { type: "object" } }] }] });
  assert.match(r.err, /model id=m-strong name=Strong\n {4}configSchema=\{"type":"object"\}/);
});

test("agents --json (session defaulted from root)", async () => {
  const r = await run(["agents", ...T, "--json"]);
  const v = one(r) as { session: string; agents: Array<{ name: string }> };
  assert.equal(v.session, S1); assert.equal(v.agents[0].name, "builder");
});

test("fanout --json: the tree, unchanged shape", async () => {
  const r = await run(["fanout", ...T, "--anchor", S1, "--json"]);
  const v = one(r) as { anchor: { uri: string }; children: Array<{ uri: string; prs: Array<{ ref: string }> }> };
  assert.equal(v.anchor.uri, S1); assert.equal(v.children[0].uri, S2);
  assert.match(r.err, /^anchor ahp-session:/);
});

test("wait --json reached; timeout → {error:timeout} exit 2 with the facts", async () => {
  let r = await run(["wait", ...T, "--session", S1, "--until", "idle", "--json"]);
  assert.equal(r.exitCode, undefined);
  assert.deepEqual({ ...one(r), waitedMs: 0 }, { session: S1, until: "idle", reached: true, status: "idle", title: TITLE, waitedMs: 0 });
  r = await run(["wait", ...T, "--session", S1, "--until", "input-needed", "--timeout", "0.3", "--json"]);
  const v = assertError(r, "timeout", 2);
  assert.equal(v.reached, false); assert.equal(v.status, "idle");
  // Human mode: TIMEOUT line on stdout, nothing on stderr, exit 2 (unchanged).
  const human = await run(["wait", ...T, "--session", S1, "--until", "input-needed", "--timeout", "0.3"]);
  assert.equal(human.exitCode, 2); assert.match(human.out, /^TIMEOUT status=idle title="Fake One" waited=\d+s$/); assert.equal(human.err, "");
});

// ---- write-tier dry-run envelopes ----

const TEXT = "Exact approved text.\n";
function allowlist(uri: string): void { writeFileSync(join(HOME, ".write-sessions"), `${uri}\n`, { mode: 0o600 }); }
function clearGates(): void { rmSync(join(HOME, ".write-sessions"), { force: true }); rmSync(join(HOME, ".write-enabled"), { force: true }); }

test("send --dry-run --json: envelope fields kept (mode, textSha256, envelope.action); keyed tickets minted; no gate files", async () => {
  clearGates();
  const f = tmpFiles({ "text.md": TEXT });
  const human = await run(["send", ...T, "--session", S1, "--text-file", f["text.md"], "--dry-run"]);
  assert.match(human.out, /\ndry-run: nothing dispatched$/);
  const r = await run(["send", ...T, "--session", S1, "--text-file", f["text.md"], "--dry-run", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const v = one(r) as Record<string, unknown> & { envelope: { channel: string; mode: string; action: { type: string } } };
  assert.equal(v.dryRun, true); assert.equal(v.mode, "immediate"); assert.equal(v.textSha256, sha256Hex(TEXT));
  assert.equal(v.chat, C1); assert.equal(v.model, null);
  assert.equal(v.envelope.channel, C1); assert.equal(v.envelope.mode, "immediate"); assert.equal(v.envelope.action.type, "chat/turnStarted");
  // The human envelope JSON block is the same object as v.envelope (minus the random turnId).
  const humanEnv = JSON.parse(human.out.slice(human.out.indexOf("{"), human.out.lastIndexOf("}") + 1)) as typeof v.envelope;
  assert.deepEqual(Object.keys(humanEnv), Object.keys(v.envelope));
  assert.match(r.err, /^host-bound ticket: hostScope=tunnel:fake-tunnel-1 confirmSha256=v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}\nHost: fake-box .* textSha256=[0-9a-f]{64} chars=21 mode=immediate model=\(host default\)\nticket: v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}\ndry-run: nothing dispatched$/);
  assert.equal(v.hostScope, "tunnel:fake-tunnel-1"); assert.match(String(v.confirmSha256), /^v1\./);
  assert.match(String(v.ticket), /^v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/, "the dry-run mints the primary send ticket");
  assert.equal(existsSync(join(HOME, ".write-enabled")), false);
});

test("prompt --dry-run --mode queue --json: pendingId at top and in envelope", async () => {
  clearGates(); allowlist(S1);
  const f = tmpFiles({ "text.md": TEXT });
  const r = await run(["prompt", ...T, "--session", S1, "--text-file", f["text.md"], "--dry-run", "--mode", "queue", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const v = one(r) as { mode: string; pendingId: string; envelope: { pendingId: string; mode: string } };
  assert.equal(v.mode, "queue"); assert.match(v.pendingId, /^[0-9a-f-]{36}$/); assert.equal(v.envelope.pendingId, v.pendingId);
  clearGates();
});

test("archive --dry-run --json: ticketSha256 + envelope", async () => {
  clearGates(); allowlist(S1);
  const r = await run(["archive", ...T, "--session", S1, "--dry-run", "--json"]);
  const v = one(r);
  const { ticketSha256, ...rest } = v;
  assert.match(ticketSha256 as string, /^v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/, "the dry-run mints the keyed archive ticket");
  assert.deepEqual(rest, { dryRun: true, host: "fake-box", tunnelId: TUNNEL, session: S1, title: TITLE, direction: "archive", envelope: { channel: S1, action: { type: "session/isArchivedChanged", isArchived: true } } });
  clearGates();
});

test("spawn / spawn-send --dry-run --json", async () => {
  const spec = JSON.stringify({ provider: "copilotcli", agent: "builder" });
  const f = tmpFiles({ "spec.json": spec, "text.md": TEXT });
  let r = await run(["spawn", ...T, "--spec-file", f["spec.json"], "--dry-run", "--json"]);
  let v = one(r) as Record<string, unknown> & { create: { channel: string; provider: string } };
  assert.equal(v.dryRun, true); assert.equal(v.specSha256, sha256Hex(spec)); assert.equal(v.create.provider, "copilotcli");
  assert.match(v.ticket as string, /^v1\./, "the dry-run mints the spawn ticket");
  assert.match(r.err, /dry-run: nothing created$/);
  r = await run(["spawn-send", ...T, "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--model", "m-fast", "--effort", "high", "--dry-run", "--json"]);
  v = one(r) as typeof v;
  assert.equal(v.textSha256, sha256Hex(TEXT)); assert.deepEqual(v.model, { id: "m-fast", effort: "high" }); assert.equal(v.agent, "builder");
  assert.match(v.ticket as string, /^v1\./, "the dry-run mints the spawn-send ticket");
  assert.equal(existsSync(join(HOME, ".write-enabled")), false);
});

test("send live --json against the fake host: dispatched + gatesOff folded in, gates really off", async () => {
  clearGates();
  const f = tmpFiles({ "text.md": TEXT });
  const mint = await run(["send", ...T, "--session", S1, "--text-file", f["text.md"], "--dry-run", "--json"]);
  assert.equal(mint.exitCode, undefined, mint.err);
  const r = await run(["send", ...T, "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", one(mint).ticket as string, "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const v = one(r) as { dryRun: boolean; gatesOff: boolean; dispatched: { verified: boolean; sent: boolean; turnId: string } };
  assert.equal(v.dryRun, false); assert.equal(v.gatesOff, true);
  assert.equal(v.dispatched.sent, true); assert.equal(v.dispatched.verified, true);
  assert.match(r.err, /\ngates off \(\.write-enabled removed, \.write-sessions restored\)$/);
  assert.equal(existsSync(join(HOME, ".write-enabled")), false);
  assert.equal(existsSync(join(HOME, ".write-sessions")), false);
  assert.equal(dispatched.at(-1)?.action.type, "chat/turnStarted");
});

// ---- error paths: {error, message} + nonzero exit, fixed codes ----

test("errors: usage (validateFlags, missing flags, unknown command, unsupported --json)", async () => {
  let v = assertError(await run(["probe", "--bogus", "--json"]), "usage");
  assert.match(v.message as string, /unknown or unsupported flag for probe: --bogus/);
  v = assertError(await run(["read", ...T, "--json"]), "usage");
  assert.doesNotMatch(v.message as string, /Usage:/);
  assertError(await run(["nope", "--json"]), "usage");
  assertError(await run(["connection", "--json"]), "usage"); // out of scope: rejected, but still as JSON
  assertError(await run(["sync", ...T, "--json"]), "usage"); // sync without --dry-run
});

test("errors: disconnected (gateHostCommands) for every in-scope host command", async () => {
  writeFileSync(join(HOME, ".disconnected"), "x");
  try {
    for (const argv of [["probe"], ["health"], ["read", ...T, "--session", S1], ["models", ...T], ["wait", ...T, "--session", S1]]) {
      const r = await run([...argv, "--json"]);
      assertError(r, "disconnected");
    }
  } finally { rmSync(join(HOME, ".disconnected"), { force: true }); }
});

test("errors: not-allowlisted, gate-disabled, sha-mismatch, title-mismatch", async () => {
  clearGates();
  const f = tmpFiles({ "text.md": TEXT });
  assertError(await run(["prompt", ...T, "--session", S1, "--text-file", f["text.md"], "--dry-run", "--json"]), "not-allowlisted");
  allowlist(S1);
  assertError(await run(["prompt", ...T, "--session", S1, "--text-file", f["text.md"], "--confirm-sha256", sha256Hex(TEXT), "--json"]), "gate-disabled");
  assertError(await run(["send", ...T, "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", "0".repeat(64), "--json"]), "sha-mismatch");
  const v = assertError(await run(["archive", ...T, "--session", S1, "--dry-run", "--expect-title", "Other", "--json"]), "title-mismatch");
  assert.match(v.message as string, /title mismatch/);
  clearGates();
  // Title mismatch on a LIVE send: gates opened, then off — folded into the error.
  const live = assertError(await run(["send", ...T, "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(TEXT), "--expect-title", "Other", "--json"]), "title-mismatch");
  assert.equal(live.gatesOff, true);
  assert.equal(existsSync(join(HOME, ".write-enabled")), false);
});

test("errors: host-error (unknown tunnel, missing session snapshot)", async () => {
  assertError(await run(["probe", "--tunnel", "nope", "--json"]), "host-error");
  assertError(await run(["read", ...T, "--session", "ahp-session:/99999999-9999-4999-8999-999999999999", "--json"]), "host-error");
});

test("errors: usage for bad caller-supplied paths (missing, directory, bad parent, invalid JSON)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-json-paths-"));
  const missing = join(dir, "missing.md"), badParent = join(dir, "missing-dir", "x");
  const f = tmpFiles({ "text.md": TEXT, "spec.json": "{}", "bad.json": "{not json", "obj.json": "{}" });
  const sha = sha256Hex(TEXT);
  // --text-file: ENOENT, EISDIR, ENOTDIR
  for (const p of [missing, dir, join(f["text.md"], "x")]) {
    const v = assertError(await run(["send", ...T, "--session", S1, "--text-file", p, "--ticket-sha256", sha, "--dry-run", "--json"]), "usage");
    assert.match(v.message as string, /^--text-file /);
  }
  // --spec-file
  assertError(await run(["spawn", ...T, "--spec-file", missing, "--ticket-sha256", sha, "--dry-run", "--json"]), "usage");
  assertError(await run(["spawn-send", ...T, "--spec-file", dir, "--text-file", f["text.md"], "--ticket-sha256", sha, "--dry-run", "--json"]), "usage");
  // --attach-file
  const a = assertError(await run(["send", ...T, "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha, "--attach-file", missing, "--attach-sha256", sha, "--dry-run", "--json"]), "usage");
  assert.match(a.message as string, /^--attach-file /);
  // --sessions-file: missing, invalid JSON, not an array
  assertError(await run(["enrich", ...T, "--sessions-file", missing, "--json"]), "usage");
  assert.match(assertError(await run(["enrich", ...T, "--sessions-file", f["bad.json"], "--json"]), "usage").message as string, /not valid JSON/);
  assert.match(assertError(await run(["enrich", ...T, "--sessions-file", f["obj.json"], "--json"]), "usage").message as string, /must be a JSON array/);
  // --out: bad parent dir, or a directory
  assert.match(assertError(await run(["read", ...T, "--session", S1, "--out", badParent, "--json"]), "usage").message as string, /^--out /);
  assertError(await run(["read", ...T, "--session", S1, "--out", dir, "--json"]), "usage");
  assertError(await run(["enrich", ...T, "--out", badParent, "--json"]), "usage");
});

test("classifyError: gateway timeout → timeout; canary errors carry the canary prefix", () => {
  const t = classifyError(new GatewayTimeout("the gateway inventory"));
  assert.equal(t.code, "timeout"); assert.equal(t.exitCode, 1);
  assert.match(t.message, /Timed out waiting for the gateway inventory/);
  const c = classifyError(new CanaryError("no session state for ahp-session:/x"));
  assert.equal(c.code, "host-error"); assert.equal(c.exitCode, 1);
  assert.equal(c.message, "canary abort: no session state for ahp-session:/x");
  const m = classifyError(new TitleMismatchError("title is 'Other'"));
  assert.equal(m.code, "title-mismatch"); assert.equal(m.exitCode, 1);
  assert.equal(m.message, "canary abort: title is 'Other'");
});

test("enrich: --sessions-file is parsed before the host is resolved (its usage error wins)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-json-early-"));
  const f = tmpFiles({ "bad.json": "{not json" });
  const missingToken = join(dir, "no-such-token");
  try {
    // Under the old order resolveHost ran first and this run failed on
    // the missing token file; the sessions file's own error must win.
    const v = assertError(await run(["enrich", "--url", "wss://rig.example", "--token-file", missingToken, "--sessions-file", f["bad.json"], "--json"]), "usage");
    assert.match(v.message as string, /sessions file is not valid JSON/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("classifyError: a bare errno+path (state dir, token file) is host-error, not usage", () => {
  const e = Object.assign(new Error("ENOENT: no such file or directory, open '/state/.tokens.json'"), { code: "ENOENT", path: "/state/.tokens.json" });
  assert.equal(classifyError(e).code, "host-error");
  const d = Object.assign(new Error("EISDIR: illegal operation on a directory"), { code: "EISDIR", path: "/state/captures" });
  assert.equal(classifyError(d).code, "host-error");
});

test("human mode unchanged on errors: message on stderr, nothing on stdout", async () => {
  const r = await run(["read", ...T]);
  assert.equal(r.exitCode, 1); assert.equal(r.out, "");
  assert.equal(r.err, "Usage: ahp-devtunnel-cli read (--tunnel <name|id> | --url <ws(s)://host:port>) --session <ahp-session:/…> [--turns <n>] [--out <path>]");
  const f = await run(["probe", "--bogus"]);
  assert.equal(f.err, `unknown or unsupported flag for probe: --bogus\nUsage: ${COMMANDS.probe.usage}`);
});

test("help/version with --json emit one JSON value", async () => {
  assert.match(one(await run(["--version", "--json"])).version as string, /^\d+\.\d+\.\d+/);
  assert.match(one(await run(["hosts", "--help", "--json"])).usage as string, /^Usage: ahp-devtunnel-cli hosts/);
});
