/** Direct connection mode (`--url`): URL validation matrix, token
 *  resolution order + redaction, the direct transport against an
 *  in-process WebSocket host, and CLI-level targeting (mode exclusion,
 *  kill-switch, gate discipline, host labels, no token in any output).
 *
 *  Fake host: a local WebSocketServer that requires `Authorization: Bearer
 *  <TOKEN>` (401 otherwise) and speaks just enough AHP JSON-RPC. The same
 *  server also accepts tunnel-mode connections (X-Tunnel-Authorization),
 *  reached through a stubbed Dev Tunnels REST fetch, for the tunnel-mode
 *  regression check. State lives in a temp AHP_DEVTUNNEL_HOME. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { inspect } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { main } from "../src/cli.js";
import { sha256Hex } from "../src/prompt.js";
import { parseDirectUrl, plainWsAllowed, resolveDirectToken, TOKEN_ENV } from "../src/direct.js";
import { openDirectTransport } from "../src/direct-transport.js";
import { CapabilityDeniedError } from "../src/capability.js";
import { DisconnectedError, setDisconnected } from "../src/connection.js";
import { Secret } from "../src/github-device-auth.js";
import { CliError } from "../src/json-output.js";

const HOME = mkdtempSync(join(tmpdir(), "ahp-cli-direct-state-"));
process.env.AHP_DEVTUNNEL_HOME = HOME;
delete process.env[TOKEN_ENV];
// A tunnel-mode sign-in exists only for the regression test; direct mode must never read it.
writeFileSync(join(HOME, ".tokens.json"), JSON.stringify({ access: "fake-access", refresh: null, expiresAt: null }), { mode: 0o600 });

const TOKEN = "direct-token-SENSITIVE-7f3a9c";
const TUNNEL = "fake-tunnel-1";
const S1 = "ahp-session:/11111111-1111-4111-8111-111111111111";
const C1 = "ahp-chat:/c1";
const TITLE = "Direct One";
const SUMMARIES = [{ resource: S1, provider: "copilotcli", title: TITLE, status: 1, createdAt: "2026-12-01T09:00:00.000Z", modifiedAt: "2026-12-01T10:00:00.000Z" }];
const SESSION = { resource: S1, provider: "copilotcli", title: TITLE, status: 1, lifecycle: "ready", activeClients: [], chats: [{ resource: C1 }], defaultChat: C1, customizations: [] };
const CHAT = { resource: C1, turns: [{ id: "t1", message: { text: "q" }, responseParts: [{ kind: "markdown", content: "a" }] }] };
const ROOT = { agents: [{ provider: "copilotcli", displayName: "Copilot", models: [{ id: "m-fast", name: "Fast" }] }], activeSessions: [{ resource: S1, modifiedAt: "2026-12-01T10:00:00.000Z" }] };

interface Conn { path: string; authorization?: string; tunnelAuth?: string }
let wss: WebSocketServer; let port = 0;
const conns: Conn[] = [];
const dispatched: { channel: string; action: { type: string } }[] = [];
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
      const h = info.req.headers;
      conns.push({ path: info.req.url ?? "", authorization: h.authorization, tunnelAuth: h["x-tunnel-authorization"] as string | undefined });
      if (h["x-tunnel-authorization"]) return cb(true); // tunnel-mode regression path
      cb(h.authorization === `Bearer ${TOKEN}`, 401);
    },
  });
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
          const state = ch === "ahp-root://" ? ROOT : ch === S1 ? SESSION : ch === C1 ? CHAT : undefined;
          return reply(f.id, state ? { snapshot: { state, serverSeq: 1 } } : {});
        }
        case "dispatchAction": {
          dispatched.push({ channel: ch, action: f.params!.action! });
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: ch, action: f.params!.action, serverSeq: ++serverSeq, origin: { clientId: "x", clientSeq: f.params!.clientSeq } } }));
          return;
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => { wss.close(); rmSync(HOME, { recursive: true, force: true }); });

const URL_ = () => `ws://127.0.0.1:${port}`;
const LABEL = () => `ws://127.0.0.1:${port}`;

function tmpFiles(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-direct-files-"));
  const paths: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) { paths[k] = join(dir, k); writeFileSync(paths[k], v); }
  return paths;
}
const TOKEN_FILE = tmpFiles({ token: `${TOKEN}\n` }).token;

/** Dev Tunnels REST fake (tunnel regression only): one online v5 tunnel → the local WSS. */
let fetches = 0;
async function fakeFetch(url: string | URL): Promise<Response> {
  fetches++;
  const u = new URL(String(url));
  const tunnel = { tunnelId: TUNNEL, clusterId: "usw2", labels: ["vscode-server-launcher", "protocolv5", "fake-box"], status: { hostConnectionCount: 1 }, ports: [{ portNumber: 31546 }] };
  if (u.pathname === "/tunnels") return new Response(JSON.stringify({ value: [{ value: [tunnel] }] }), { status: 200 });
  if (u.pathname === `/tunnels/${TUNNEL}`) return new Response(JSON.stringify({ ...tunnel, endpoints: [{ portUriFormat: `http://127.0.0.1:${port}/p{port}` }], accessTokens: { connect: "fake-connect" } }), { status: 200 });
  return new Response("{}", { status: 404 });
}
interface Run { exitCode: number | undefined; out: string; err: string; fetches: number; conns: Conn[] }
async function run(argv: string[], env: Record<string, string> = {}): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  fetches = 0; const connStart = conns.length;
  mock.method(globalThis, "fetch", fakeFetch);
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const priorEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { priorEnv[k] = process.env[k]; process.env[k] = v; }
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), fetches, conns: conns.slice(connStart) };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const D = () => ["--url", URL_(), "--token-file", TOKEN_FILE];
function noLeak(r: Run): void {
  assert.doesNotMatch(r.out, new RegExp(TOKEN), "token not on stdout");
  assert.doesNotMatch(r.err, new RegExp(TOKEN), "token not on stderr");
}
function jsonOf(r: Run): Record<string, unknown> { return JSON.parse(r.out) as Record<string, unknown>; }
function usageNoIo(r: Run, re: RegExp): void {
  assert.equal(r.exitCode, 1, r.err);
  assert.match(r.err, re);
  assert.equal(r.fetches, 0, "no Dev Tunnels / GitHub call");
  assert.equal(r.conns.length, 0, "no socket opened");
  noLeak(r);
}

// ---- URL validation matrix ----

test("--url accepts: loopback/private/100.64/10 literals over ws://, any host over wss://; port from the URL", () => {
  const ok: [string, string, string][] = [
    ["ws://127.0.0.1:9191", "ws://127.0.0.1:9191", "ws://127.0.0.1:9191/"],
    ["ws://127.9.8.7:1", "ws://127.9.8.7:1", "ws://127.9.8.7:1/"],
    ["ws://10.1.2.3:4000", "ws://10.1.2.3:4000", "ws://10.1.2.3:4000/"],
    ["ws://172.16.0.1:1", "ws://172.16.0.1:1", "ws://172.16.0.1:1/"],
    ["ws://172.31.255.255:1", "ws://172.31.255.255:1", "ws://172.31.255.255:1/"],
    ["ws://192.168.1.20:9191", "ws://192.168.1.20:9191", "ws://192.168.1.20:9191/"],
    ["ws://100.64.0.1:9191", "ws://100.64.0.1:9191", "ws://100.64.0.1:9191/"],
    ["ws://100.127.255.254:9191", "ws://100.127.255.254:9191", "ws://100.127.255.254:9191/"],
    ["ws://[::1]:9191", "ws://[::1]:9191", "ws://[::1]:9191/"],
    ["ws://[fd12:3456::1]:9191", "ws://[fd12:3456::1]:9191", "ws://[fd12:3456::1]:9191/"],
    ["ws://[::ffff:127.0.0.1]:9191", "ws://[::ffff:7f00:1]:9191", "ws://[::ffff:7f00:1]:9191/"],
    ["ws://10.0.0.1", "ws://10.0.0.1:80", "ws://10.0.0.1:80/"], // scheme default port, never 31546
    ["wss://Host.Example", "wss://host.example:443", "wss://host.example:443/"],
    ["wss://host.example:8443/ahp", "wss://host.example:8443", "wss://host.example:8443/ahp"],
    ["wss://8.8.8.8:9443", "wss://8.8.8.8:9443", "wss://8.8.8.8:9443/"],
  ];
  for (const [raw, label, url] of ok) assert.deepEqual(parseDirectUrl(raw), { label, url, socketUrl: url }, raw);
});

test("--url rejects: ws:// to names or public/link-local addresses, other schemes, userinfo, query, fragment, junk", () => {
  const reject: [string, RegExp][] = [
    ["ws://example.com:9191", /use wss:\/\/ for example\.com/],
    ["ws://localhost:9191", /use wss:\/\/ for localhost/],
    ["ws://8.8.8.8:9191", /plain ws:\/\/ is allowed only/],
    ["ws://172.32.0.1:1", /plain ws:\/\/ is allowed only/],
    ["ws://100.128.0.1:1", /plain ws:\/\/ is allowed only/],
    ["ws://169.254.1.1:1", /plain ws:\/\/ is allowed only/],
    ["ws://[fe80::1]:1", /plain ws:\/\/ is allowed only/],
    ["ws://[2001:db8::1]:1", /plain ws:\/\/ is allowed only/],
    ["http://127.0.0.1:9191", /scheme must be ws:\/\/ or wss:\/\//],
    ["https://host.example", /scheme must be ws:\/\/ or wss:\/\//],
    ["ws://user:hunter2@127.0.0.1:9191", /userinfo/],
    ["wss://@host.example", /userinfo/],
    ["wss://host.example/?token=abc", /query string/],
    ["wss://host.example/?", /query string/],
    ["wss://host.example/#frag", /fragment/],
    ["wss://host.example#", /fragment/],
    ["127.0.0.1:9191", /expected ws:\/\/host:port/],
    ["", /expected ws:\/\/host:port/],
    ["ws://127.0.0.1:0", /port 0/],
  ];
  for (const [raw, re] of reject) {
    assert.throws(() => parseDirectUrl(raw), (e: unknown) => e instanceof CliError && e.code === "usage" && re.test(e.message) && /^--url: /.test(e.message), raw);
  }
  // A userinfo rejection never echoes the credentials back.
  assert.throws(() => parseDirectUrl("ws://user:hunter2@127.0.0.1:9191"), (e: unknown) => !/hunter2/.test((e as Error).message));
});

test("plainWsAllowed: literals only — names never qualify", () => {
  assert.equal(plainWsAllowed("127.0.0.1"), true);
  assert.equal(plainWsAllowed("[::1]"), true);
  assert.equal(plainWsAllowed("100.63.255.255"), false);
  assert.equal(plainWsAllowed("localhost"), false);
  assert.equal(plainWsAllowed("10.0.0.1.example"), false);
});

// ---- token resolution + redaction ----

test("token: --token-file wins over env; env is the fallback; surrounding whitespace trimmed", async () => {
  const f = tmpFiles({ t: "from-file\n" });
  let r = await resolveDirectToken(f.t, { [TOKEN_ENV]: "from-env" });
  assert.equal(r.source, "token-file"); assert.equal(r.token.reveal(), "from-file");
  r = await resolveDirectToken(undefined, { [TOKEN_ENV]: "  from-env\n" });
  assert.equal(r.source, "env"); assert.equal(r.token.reveal(), "from-env");
});

test("token: missing, empty, malformed, or unreadable is a usage error that never echoes the value", async () => {
  const f = tmpFiles({ empty: "\n\n", spaced: "abc def-SECRETPART\n", ctrl: "abc\u0007def" });
  const usage = (re: RegExp) => (e: unknown) => e instanceof CliError && e.code === "usage" && re.test(e.message) && !/SECRETPART|abc/.test(e.message);
  await assert.rejects(resolveDirectToken(undefined, {}), usage(/--token-file <path> or set AHP_DEVTUNNEL_TOKEN/));
  await assert.rejects(resolveDirectToken(f.empty, {}), usage(/token is empty/));
  await assert.rejects(resolveDirectToken(f.spaced, {}), usage(/whitespace or control characters/));
  await assert.rejects(resolveDirectToken(f.ctrl, {}), usage(/whitespace or control characters/));
  await assert.rejects(resolveDirectToken(undefined, { [TOKEN_ENV]: "" }), usage(/AHP_DEVTUNNEL_TOKEN: token is empty/));
  await assert.rejects(resolveDirectToken(join(tmpdir(), "no-such-token-file-xyz"), { [TOKEN_ENV]: "fallback-not-used" }), usage(/^--token-file /));
});

test("token: a read failure outside the not-there family (symlink loop, ELOOP) is the same usage error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-direct-loop-"));
  const loop = join(dir, "loop-token");
  symlinkSync(loop, loop); // a symlink to itself: readFile fails ELOOP, not ENOENT/EISDIR/ENOTDIR
  const usage = (e: unknown) => e instanceof CliError && e.code === "usage" && /^--token-file /.test(e.message) && /ELOOP/.test(e.message);
  try {
    // The shared resolver (direct + bind-token paths): never a raw errno throw.
    await assert.rejects(resolveDirectToken(loop, {}), usage);
    // A non-health CLI path end to end: bind-token refuses with usage, exit 1.
    const prior = process.exitCode; process.exitCode = undefined;
    const errs: string[] = [];
    mock.method(console, "error", (...a: unknown[]) => { errs.push(a.join(" ")); });
    mock.method(console, "log", () => {});
    try {
      await main(["bind-token", "--url", "wss://rig.example", "--token-file", loop]);
      assert.equal(process.exitCode, 1);
      assert.match(errs.join("\n"), /ELOOP/);
    } finally { process.exitCode = prior; mock.restoreAll(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("token: held in the redacting Secret — String/JSON/inspect never show it", async () => {
  const { token } = await resolveDirectToken(TOKEN_FILE, {});
  assert.ok(token instanceof Secret);
  assert.equal(String(token), "***");
  assert.equal(JSON.stringify({ token }), '{"token":"***"}');
  assert.doesNotMatch(inspect(token, { showHidden: true, depth: 5 }), new RegExp(TOKEN));
});

// ---- direct transport against an in-process host ----

test("direct transport: Bearer auth, no tunnel header, path from the URL, AHP initialize/listSessions", async () => {
  const start = conns.length;
  const target = parseDirectUrl(`${URL_()}/ahp`);
  const transport = await openDirectTransport(target, { token: new Secret(TOKEN), timeoutMs: 5000 });
  const client = new AhpClient(transport);
  client.connect();
  try {
    const init = await client.request("initialize", { channel: "ahp-root://", clientId: "t", protocolVersions: ["1.0.0"] } as never);
    assert.equal((init as { protocolVersion: string }).protocolVersion, "1.0.0");
    const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100 } as never);
    assert.equal((page as { items: unknown[] }).items.length, 1);
  } finally { await client.shutdown(); }
  const c = conns.slice(start);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0], { path: "/ahp", authorization: `Bearer ${TOKEN}`, tunnelAuth: undefined });
});

test("direct transport: capability tiers apply — writes refused before bytes hit the socket", async () => {
  const transport = await openDirectTransport(parseDirectUrl(URL_()), { token: new Secret(TOKEN), timeoutMs: 5000 });
  try {
    for (const m of ["dispatchAction", "createSession", "createChat", "disposeSession"]) {
      assert.throws(() => transport.send({ jsonrpc: "2.0", id: 1, method: m, params: {} } as never), CapabilityDeniedError, m);
    }
  } finally { await transport.close(); }
});

test("direct transport: kill-switch refuses before any socket exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-direct-flag-"));
  const flag = join(dir, ".disconnected");
  setDisconnected(flag);
  const start = conns.length;
  try {
    await assert.rejects(openDirectTransport(parseDirectUrl(URL_()), { token: new Secret(TOKEN), flagPath: flag, timeoutMs: 5000 }), DisconnectedError);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(conns.length, start);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("direct transport: wrong token is refused by the host; the error carries no token", async () => {
  await assert.rejects(openDirectTransport(parseDirectUrl(URL_()), { token: new Secret("wrong-token-SECRETPART"), timeoutMs: 5000 }),
    (e: unknown) => /401/.test((e as Error).message) && !/SECRETPART/.test((e as Error).message));
});

test("direct transport: no proxy — HTTPS_PROXY is ignored", async () => {
  const prior = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://127.0.0.1:1"; // would refuse if used
  try {
    const transport = await openDirectTransport(parseDirectUrl(URL_()), { token: new Secret(TOKEN), timeoutMs: 5000 });
    await transport.close();
  } finally { if (prior === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prior; }
});

// ---- CLI: targeting mode exclusion ----

test("cli: --tunnel and --url together is a usage error, before any I/O", async () => {
  for (const argv of [["probe"], ["read", "--session", S1], ["models"], ["wait", "--session", S1]]) {
    usageNoIo(await run([argv[0], "--tunnel", TUNNEL, ...D(), ...argv.slice(1)]), /--tunnel and --url are mutually exclusive/);
  }
  const r = await run(["probe", "--tunnel", TUNNEL, ...D(), "--json"]);
  assert.equal(jsonOf(r).error, "usage");
});

test("cli: --token-file without --url is a usage error, before any I/O", async () => {
  usageNoIo(await run(["probe", "--tunnel", TUNNEL, "--token-file", TOKEN_FILE]), /--token-file applies only with --url/);
  usageNoIo(await run(["probe", "--token-file", TOKEN_FILE]), /--token-file applies only with --url/);
});

test("cli: a command that needs a target refuses with neither --tunnel nor --url", async () => {
  for (const argv of [["read", "--session", S1], ["fanout", "--anchor", S1], ["wait", "--session", S1], ["archive", "--session", S1, "--dry-run"]]) {
    const r = await run(argv);
    usageNoIo(r, /--tunnel <name\|id> \| --url /);
  }
  const v = jsonOf(await run(["read", "--session", S1, "--json"]));
  assert.equal(v.error, "usage"); assert.match(v.message as string, /requires --tunnel or --url/);
});

test("cli: invalid --url or missing token refuses before any I/O", async () => {
  usageNoIo(await run(["probe", "--url", "ws://example.com:9191", "--token-file", TOKEN_FILE]), /use wss:\/\//);
  usageNoIo(await run(["probe", "--url", `ws://u:p@127.0.0.1:${port}`, "--token-file", TOKEN_FILE]), /userinfo/);
  usageNoIo(await run(["probe", "--url", URL_()]), /AHP_DEVTUNNEL_TOKEN/);
  const f = tmpFiles({ "text.md": "x" });
  usageNoIo(await run(["send", "--url", URL_(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex("x")]), /AHP_DEVTUNNEL_TOKEN/);
  assert.equal(existsSync(join(HOME, ".write-enabled")), false, "no gate files touched");
});

test("cli: --tunnel \"\" is a usage error before gate files or network — write and optional-target commands", async () => {
  clearGates();
  const f = tmpFiles({ "text.md": TEXT, "spec.json": "{}" });
  // Write command (live: would open gate files if it got that far).
  usageNoIo(await run(["send", "--tunnel", "", "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(TEXT)]), /--tunnel requires a non-empty tunnel name or id/);
  usageNoIo(await run(["spawn-send", "--tunnel", "", "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(`{}\n${TEXT}`)]), /--tunnel requires a non-empty/);
  assert.equal(existsSync(join(HOME, ".write-enabled")), false, "no gate files touched");
  assert.equal(existsSync(join(HOME, ".write-sessions")), false, "no gate files touched");
  // Optional-target commands: stricter than an absent --tunnel (which default-picks).
  for (const cmd of ["probe", "enrich"]) usageNoIo(await run([cmd, "--tunnel", ""]), /--tunnel requires a non-empty/);
  assert.equal(jsonOf(await run(["probe", "--tunnel", "", "--json"])).error, "usage");
});

test("cli: --url \"\" is a usage error before gate files or network", async () => {
  clearGates();
  const f = tmpFiles({ "text.md": TEXT });
  usageNoIo(await run(["send", "--url", "", "--token-file", TOKEN_FILE, "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(TEXT)]), /^--url: expected ws:\/\/host:port/);
  usageNoIo(await run(["probe", "--url", "", "--token-file", TOKEN_FILE]), /^--url: expected ws:\/\/host:port/);
  assert.equal(existsSync(join(HOME, ".write-enabled")), false, "no gate files touched");
});

// ---- CLI: read-tier commands against the direct host ----

test("cli: direct probe --json labels the host by its normalized URL; no Dev Tunnels or GitHub call", async () => {
  const r = await run(["probe", ...D(), "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.deepEqual(jsonOf(r), { host: LABEL(), tunnelId: LABEL(), protocolVersion: "1.0.0", sessionCount: 1, breakdown: { idle: 1, in_progress: 0, input_needed: 0, error: 0, unknown: 0 }, archived: 0 });
  assert.match(r.err, new RegExp(`^Host: ${LABEL()} \\(${LABEL()}\\) — AHP protocolVersion 1\\.0\\.0`));
  assert.equal(r.fetches, 0);
  assert.equal(r.conns.length, 1); assert.equal(r.conns[0].authorization, `Bearer ${TOKEN}`);
  noLeak(r);
});

test("cli: env token is used when --token-file is absent", async () => {
  const r = await run(["probe", "--url", URL_(), "--json"], { [TOKEN_ENV]: TOKEN });
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(jsonOf(r).host, LABEL());
  noLeak(r);
});

test("cli: every read-tier host command works in direct mode with the URL label", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "ahp-direct-enrich-")), "e.json");
  const cases: [string[], (v: Record<string, unknown>) => void][] = [
    [["sync", "--dry-run"], (v) => { assert.equal(v.host, LABEL()); assert.equal((v.sessions as { externalKey: string }[])[0].externalKey, `${LABEL()}::${S1}`); }],
    [["read", "--session", S1], (v) => assert.equal(v.totalTurns, 1)],
    [["fanout", "--anchor", S1], (v) => assert.ok(v)],
    [["models"], (v) => { assert.equal(v.host, LABEL()); assert.equal(v.tunnelId, LABEL()); }],
    [["agents", "--session", S1], (v) => { assert.equal(v.host, LABEL()); assert.equal(v.session, S1); }],
    [["wait", "--session", S1, "--until", "idle"], (v) => assert.equal(v.reached, true)],
    [["enrich", "--out", out], (v) => assert.deepEqual((v.hosts as { host: string; tunnelId: string; online: boolean }[]).map((h) => [h.host, h.tunnelId, h.online]), [[LABEL(), LABEL(), true]])],
  ];
  for (const [argv, check] of cases) {
    const r = await run([argv[0], ...D(), ...argv.slice(1), "--json"]);
    assert.equal(r.exitCode, undefined, `${argv[0]}: ${r.out} ${r.err}`);
    check(jsonOf(r));
    assert.equal(r.fetches, 0, argv[0]);
    noLeak(r);
  }
});

test("cli: wrong direct token → host-error, token never printed", async () => {
  const f = tmpFiles({ t: "wrong-SECRETPART\n" });
  const r = await run(["probe", "--url", URL_(), "--token-file", f.t, "--json"]);
  assert.equal(r.exitCode, 1);
  const v = jsonOf(r);
  assert.equal(v.error, "host-error");
  assert.doesNotMatch(r.out + r.err, /SECRETPART/);
});

// ---- CLI: kill-switch + gate discipline in direct mode ----

test("cli: kill-switch applies in direct mode — disconnected, zero sockets", async () => {
  writeFileSync(join(HOME, ".disconnected"), "x");
  try {
    for (const argv of [["probe"], ["read", "--session", S1], ["models"]]) {
      const r = await run([argv[0], ...D(), ...argv.slice(1), "--json"]);
      assert.equal(jsonOf(r).error, "disconnected", argv[0]);
      assert.equal(r.conns.length, 0); assert.equal(r.fetches, 0);
    }
  } finally { rmSync(join(HOME, ".disconnected"), { force: true }); }
});

const TEXT = "Exact approved text.\n";
function clearGates(): void { rmSync(join(HOME, ".write-sessions"), { force: true }); rmSync(join(HOME, ".write-enabled"), { force: true }); }

test("cli: gate discipline is unchanged in direct mode (allowlist, flag, ticket)", async () => {
  clearGates();
  const f = tmpFiles({ "text.md": TEXT });
  let r = await run(["prompt", ...D(), "--session", S1, "--text-file", f["text.md"], "--dry-run", "--json"]);
  assert.equal(jsonOf(r).error, "not-allowlisted"); assert.equal(r.conns.length, 0);
  writeFileSync(join(HOME, ".write-sessions"), `${S1}\n`);
  r = await run(["prompt", ...D(), "--session", S1, "--text-file", f["text.md"], "--confirm-sha256", sha256Hex(TEXT), "--json"]);
  assert.equal(jsonOf(r).error, "gate-disabled"); assert.equal(r.conns.length, 0);
  clearGates();
  // Send's ticket is verified against the planned send: the refusal
  // follows the read-only canary, so a connection exists — but nothing is
  // dispatched and the gate files are restored exactly as found.
  const sentBefore = dispatched.length;
  r = await run(["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", "0".repeat(64), "--json"]);
  assert.equal(jsonOf(r).error, "sha-mismatch");
  assert.equal(dispatched.length, sentBefore);
  assert.equal(existsSync(join(HOME, ".write-enabled")), false);
  assert.equal(existsSync(join(HOME, ".write-sessions")), false);
  noLeak(r);
});

test("cli: direct send --dry-run and archive --dry-run: same JSON shapes, URL label", async () => {
  clearGates();
  const f = tmpFiles({ "text.md": TEXT });
  let r = await run(["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--dry-run", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  let v = jsonOf(r);
  assert.equal(v.host, LABEL()); assert.equal(v.tunnelId, LABEL()); assert.equal(v.dryRun, true); assert.equal(v.textSha256, sha256Hex(TEXT));
  assert.match(v.ticket as string, /^v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/, "dry-run mints the keyed send ticket");
  assert.equal(existsSync(join(HOME, ".write-enabled")), false);
  noLeak(r);
  writeFileSync(join(HOME, ".write-sessions"), `${S1}\n`);
  r = await run(["archive", ...D(), "--session", S1, "--dry-run", "--json"]);
  v = jsonOf(r);
  const { ticketSha256: archiveTicket, ...archiveRest } = v;
  assert.match(archiveTicket as string, /^v1\./);
  assert.deepEqual(archiveRest, { dryRun: true, host: LABEL(), tunnelId: LABEL(), session: S1, title: TITLE, direction: "archive", envelope: { channel: S1, action: { type: "session/isArchivedChanged", isArchived: true } } });
  clearGates();
});

test("cli: direct send live — gates open for the call, dispatched + verified, gates off after", async () => {
  clearGates();
  const f = tmpFiles({ "text.md": TEXT });
  const mint = await run(["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--dry-run", "--json"]);
  assert.equal(mint.exitCode, undefined, mint.err);
  const before = dispatched.length;
  const r = await run(["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", jsonOf(mint).ticket as string, "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const v = jsonOf(r) as { host: string; gatesOff: boolean; dispatched: { sent: boolean; verified: boolean } };
  assert.equal(v.host, LABEL()); assert.equal(v.gatesOff, true);
  assert.equal(v.dispatched.sent, true); assert.equal(v.dispatched.verified, true);
  assert.equal(dispatched.length, before + 1); assert.equal(dispatched.at(-1)?.action.type, "chat/turnStarted");
  assert.equal(existsSync(join(HOME, ".write-enabled")), false);
  assert.equal(existsSync(join(HOME, ".write-sessions")), false);
  noLeak(r);
});

// ---- tunnel mode regression ----

test("tunnel mode unchanged: an ambient AHP_DEVTUNNEL_TOKEN is ignored, no Bearer header, same output", async () => {
  const plain = await run(["probe", "--tunnel", TUNNEL, "--json"]);
  const withEnv = await run(["probe", "--tunnel", TUNNEL, "--json"], { [TOKEN_ENV]: TOKEN });
  assert.equal(plain.exitCode, undefined, plain.err);
  assert.equal(withEnv.out, plain.out); assert.equal(withEnv.err, plain.err);
  assert.deepEqual(jsonOf(plain), { host: "fake-box", tunnelId: TUNNEL, protocolVersion: "1.0.0", sessionCount: 1, breakdown: { idle: 1, in_progress: 0, input_needed: 0, error: 0, unknown: 0 }, archived: 0 });
  for (const c of [...plain.conns, ...withEnv.conns]) {
    assert.equal(c.authorization, undefined);
    assert.equal(c.tunnelAuth, "tunnel fake-connect");
    assert.match(c.path, /\?tkn=/, "v5 derived-token path, port from the tunnel");
  }
  assert.ok(plain.fetches > 0, "tunnel mode still uses Dev Tunnels REST");
});
