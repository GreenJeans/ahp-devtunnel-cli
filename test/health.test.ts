/** `health`: scoped probing, authenticated direct rigs, and the state-dir
 *  roll-up — per property, against a fake host.
 *
 *  Fake host: one local WebSocketServer. Path `/open` accepts a connection
 *  with no Authorization header (an unauthenticated loopback rig); path
 *  `/silent` accepts and never answers initialize; any other path needs
 *  `Authorization: Bearer <TOKEN>` (tunnel connections, which carry
 *  X-Tunnel-Authorization, are let through). Dev Tunnels REST is a stubbed
 *  fetch listing three tunnels (two online, one offline).
 *
 *  Account-side calls are counted at their source: the sign-in file read
 *  (fs/promises readFile of `.tokens.json`), GitHubDeviceAuth.refresh,
 *  DevTunnelsClient.listAgentHostTunnels and .resolveConnectTarget, plus
 *  every fetch. Each scenario gets its own state dir. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { attemptDirFor, main } from "../src/cli.js";
import { isLoopbackLiteral, parseDirectUrl, writeTokenBinding, TOKEN_ENV } from "../src/direct.js";
import { openDirectTransport } from "../src/direct-transport.js";
import { TARGET_POLICY_FILE, READ_ONLY_FILE } from "../src/envelope.js";
import { ACTION_LOG_FILE, ActionAttempt, type ActionLogEntry } from "../src/action-log.js";
import { disconnectedSource, DISCONNECTED_MESSAGE } from "../src/connection.js";
import { readActionLogWindow, resolveRigs, INVALID_RIG, LOG_WINDOW_BYTES } from "../src/health.js";
import { DevTunnelsClient } from "../src/devtunnels-client.js";
import { GitHubDeviceAuth } from "../src/github-device-auth.js";
import { CliError } from "../src/json-output.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-health-"));
delete process.env[TOKEN_ENV];
delete process.env.AHP_HEALTH_RIGS;

const TOKEN = "health-token-SENSITIVE-5c21a0";
const S1 = "ahp-session:/11111111-1111-4111-8111-111111111111";
const SUMMARIES = [{ resource: S1, provider: "copilotcli", title: "Health One", status: 1, createdAt: "2026-12-01T09:00:00.000Z", modifiedAt: "2026-12-01T10:00:00.000Z" }];

interface Conn { path: string; authorization: string | undefined; tunnel: boolean }
let wss: WebSocketServer; let port = 0;
const conns: Conn[] = [];
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
      const h = info.req.headers; const path = info.req.url ?? "";
      conns.push({ path, authorization: h.authorization, tunnel: !!h["x-tunnel-authorization"] });
      if (h["x-tunnel-authorization"] || path === "/open" || path === "/silent") return cb(true);
      cb(h.authorization === `Bearer ${TOKEN}`, 401);
    },
  });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    if (req.url === "/silent") return; // accepts, never answers
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string };
      if (f.method === "initialize") return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [{ resource: "ahp-root://", state: { agents: [{ provider: "a" }, { provider: "b" }] } }] });
      if (f.method === "listSessions") return reply(f.id, { items: SUMMARIES });
      if (f.id !== undefined) reply(f.id, {});
    });
  });
});
after(() => { wss.close(); rmSync(ROOT_TMP, { recursive: true, force: true }); });

const RIG = () => `ws://127.0.0.1:${port}/rig`;          // Bearer required
const OPEN_RIG = () => `ws://127.0.0.1:${port}/open`;    // no auth needed
const SILENT_RIG = () => `ws://127.0.0.1:${port}/silent`;
const norm = (u: string) => parseDirectUrl(u).url;

/** Dev Tunnels REST fake: three tunnels (2 online, 1 offline) + extras. */
const tunnelRec = (id: string, name: string, online = true) => ({ tunnelId: id, clusterId: "usw2", labels: ["vscode-server-launcher", "protocolv5", name], status: { hostConnectionCount: online ? 1 : 0 }, ports: [{ portNumber: 31546 }] });
const BASE_TUNNELS = [tunnelRec("tun-a", "box-a"), tunnelRec("tun-b", "box-b"), tunnelRec("tun-c", "box-c", false)];
let extraTunnels: ReturnType<typeof tunnelRec>[] = [];
async function fakeFetch(url: string | URL): Promise<Response> {
  calls.fetch++;
  const u = new URL(String(url));
  const all = [...BASE_TUNNELS, ...extraTunnels];
  if (u.pathname === "/tunnels") return new Response(JSON.stringify({ value: [{ value: all }] }), { status: 200 });
  const t = all.find((x) => u.pathname === `/tunnels/${x.tunnelId}`);
  if (t) return new Response(JSON.stringify({ ...t, endpoints: [{ portUriFormat: `http://127.0.0.1:${port}/p{port}` }], accessTokens: { connect: "fake-connect" } }), { status: 200 });
  if (u.pathname === "/login/oauth/access_token") return new Response(JSON.stringify({ access_token: "renewed-access", token_type: "bearer" }), { status: 200 });
  return new Response("{}", { status: 404 });
}

const calls = { tokenRead: 0, refresh: 0, list: 0, resolve: 0, fetch: 0 };
let n = 0;
/** A fresh state dir. tokens: "fresh" (valid sign-in) or "expired" (a
 *  refresh would be attempted if the sign-in were ever read). */
function home(o: { tokens?: "fresh" | "expired"; policy?: unknown; readOnly?: boolean; disconnected?: boolean; log?: string } = {}): string {
  const dir = join(ROOT_TMP, `home-${++n}`);
  mkdirSync(dir, { mode: 0o700 });
  if (o.tokens) writeFileSync(join(dir, ".tokens.json"), JSON.stringify({ access: "fake-access-SENSITIVE", refresh: o.tokens === "expired" ? "fake-refresh-SENSITIVE" : null, expiresAt: o.tokens === "expired" ? "2020-01-01T00:00:00.000Z" : null }), { mode: 0o600 });
  if (o.policy !== undefined) writeFileSync(join(dir, TARGET_POLICY_FILE), typeof o.policy === "string" ? o.policy : JSON.stringify(o.policy));
  if (o.readOnly) writeFileSync(join(dir, READ_ONLY_FILE), "");
  if (o.disconnected) writeFileSync(join(dir, ".disconnected"), "x");
  if (o.log !== undefined) writeFileSync(join(dir, ACTION_LOG_FILE), o.log, { mode: 0o600 });
  return dir;
}
function tmpFile(name: string, content: string): string {
  const d = mkdtempSync(join(ROOT_TMP, "files-")); const p = join(d, name); writeFileSync(p, content); return p;
}
const TOKEN_FILE = tmpFile("token", `${TOKEN}\n`);

interface Run { exitCode: number | undefined; out: string; err: string; conns: Conn[]; calls: typeof calls; ms: number }
async function run(dir: string, argv: string[], env: Record<string, string | undefined> = {}, o: { readFileErrno?: string } = {}): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  for (const k of Object.keys(calls) as (keyof typeof calls)[]) calls[k] = 0;
  const connStart = conns.length;
  const realReadFile = fsp.readFile.bind(fsp);
  mock.method(fsp, "readFile", (async (p: Parameters<typeof fsp.readFile>[0], opt?: unknown) => {
    if (String(p).endsWith(".tokens.json")) calls.tokenRead++;
    if (o.readFileErrno && String(p) === TOKEN_FILE) throw Object.assign(new Error(`${o.readFileErrno}: simulated`), { code: o.readFileErrno });
    return realReadFile(p, opt as never);
  }) as typeof fsp.readFile);
  syncBuiltinESMExports();
  const origList = DevTunnelsClient.prototype.listAgentHostTunnels, origResolve = DevTunnelsClient.prototype.resolveConnectTarget, origRefresh = GitHubDeviceAuth.prototype.refresh;
  mock.method(DevTunnelsClient.prototype, "listAgentHostTunnels", function (this: DevTunnelsClient, ...a: Parameters<typeof origList>) { calls.list++; return origList.apply(this, a); });
  mock.method(DevTunnelsClient.prototype, "resolveConnectTarget", function (this: DevTunnelsClient, ...a: Parameters<typeof origResolve>) { calls.resolve++; return origResolve.apply(this, a); });
  mock.method(GitHubDeviceAuth.prototype, "refresh", function (this: GitHubDeviceAuth, ...a: Parameters<typeof origRefresh>) { calls.refresh++; return origRefresh.apply(this, a); });
  mock.method(globalThis, "fetch", fakeFetch);
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const allEnv = { AHP_DEVTUNNEL_HOME: dir, AHP_HEALTH_RIGS: undefined, [TOKEN_ENV]: undefined, ...env };
  const priorEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(allEnv)) { priorEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const t0 = Date.now();
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), conns: conns.slice(connStart), calls: { ...calls }, ms: Date.now() - t0 };
  } finally {
    process.exitCode = prior; mock.restoreAll(); syncBuiltinESMExports();
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    extraTunnels = [];
  }
}
type J = Record<string, unknown>;
const jsonOf = (r: Run) => JSON.parse(r.out) as J;
const rigsOf = (r: Run) => jsonOf(r).rigs as J[];
const hostsOf = (r: Run) => jsonOf(r).hosts as J[];
const rollupOf = (v: J) => v.stateDir as { dir: string; source: string; policy: J; readOnly: boolean; disconnected: J; actionLog: J };
const ZERO_ACCOUNT = { tokenRead: 0, refresh: 0, list: 0, resolve: 0, fetch: 0 };
function noLeak(r: Run, ...secrets: string[]): void {
  for (const s of [TOKEN, "fake-access-SENSITIVE", "fake-refresh-SENSITIVE", ...secrets]) {
    assert.ok(!r.out.includes(s), `stdout leaks ${s}`); assert.ok(!r.err.includes(s), `stderr leaks ${s}`);
  }
}
/** Whole-run pre-IO failure: the code, exit 1, roll-up attached, zero account calls, zero sockets. */
function preIoFailure(r: Run, code: string, re?: RegExp): J {
  assert.equal(r.exitCode, 1, r.err);
  const v = jsonOf(r);
  assert.equal(v.error, code, r.out);
  if (re) assert.match(r.err, re);
  assert.ok(rollupOf(v), "roll-up attached to the error");
  assert.deepEqual(r.calls, ZERO_ACCOUNT, "no sign-in read, refresh, tunnel list, connect-target, or fetch");
  assert.equal(r.conns.length, 0, "no socket opened");
  return v;
}

// ---- (4) loopback literal + tokenless transport ----

test("isLoopbackLiteral: 127/8 and ::1 (incl. IPv4-mapped) only — never names, unspecified, or private ranges", () => {
  for (const u of ["ws://127.1.2.3", "ws://127.0.0.1:9", "ws://[::1]:9", "ws://[::ffff:127.0.0.1]:9"]) assert.equal(isLoopbackLiteral(new URL(u).hostname), true, u);
  for (const u of ["ws://localhost:9", "ws://0.0.0.0:9", "ws://[::]:9", "ws://10.0.0.1:9", "ws://100.64.0.1:9", "ws://[fc00::1]:9", "ws://[::ffff:10.0.0.1]:9", "wss://example.test"]) assert.equal(isLoopbackLiteral(new URL(u).hostname), false, u);
  // Bare forms (no brackets) behave the same.
  assert.equal(isLoopbackLiteral("::1"), true); assert.equal(isLoopbackLiteral("[::]"), false);
});

test("openDirectTransport without a token: refuses a non-loopback target before any socket; loopback connects with no Authorization header", async () => {
  const before = conns.length;
  for (const u of ["ws://10.255.255.1:9/", "ws://192.168.0.1:9/", "wss://unreachable.invalid/"]) {
    await assert.rejects(openDirectTransport(parseDirectUrl(u), { timeoutMs: 200 }), (e: unknown) => e instanceof CliError && e.code === "usage" && /loopback IP literal/.test(e.message), u);
  }
  assert.equal(conns.length, before, "no connection reached the fake host");
  const t = await openDirectTransport(parseDirectUrl(OPEN_RIG()), { timeoutMs: 2000 });
  try {
    const c = conns.at(-1)!;
    assert.equal(c.path, "/open"); assert.equal(c.authorization, undefined, "tokenless: no Authorization header (never an empty Bearer)");
  } finally { t.close?.(); }
});

// ---- (1) direct-only scope: zero account calls ----

test("direct-only scope (--rigs-only): zero sign-in reads, refreshes, tunnel lists, connect-target calls, or fetches", async () => {
  const dir = home({ tokens: "expired" }); // reading the sign-in would trigger a refresh
  const r = await run(dir, ["health", "--rigs-only", "--json", "--token-file", TOKEN_FILE], { AHP_HEALTH_RIGS: RIG() });
  assert.equal(r.exitCode, undefined, r.err);
  assert.deepEqual(r.calls, ZERO_ACCOUNT);
  const v = jsonOf(r);
  assert.equal(v.tunnelSweep, false); assert.deepEqual(v.hosts, []);
  assert.deepEqual(rigsOf(r), [{ url: norm(RIG()), auth: "bearer", ok: true, protocolVersion: "1.0.0", agents: 2 }]);
  assert.match(r.err, /tunnel sweep skipped: --rigs-only/);
  assert.ok(r.conns.every((c) => !c.tunnel), "no tunnel connection");
});

test("direct-only scope (a policy listing only urls, no flag): zero account calls; rigs are the policy urls", async () => {
  const dir = home({ tokens: "expired", policy: { targets: [{ url: RIG() }, { url: OPEN_RIG() }] } });
  const r = await run(dir, ["health", "--json"], { [TOKEN_ENV]: TOKEN });
  assert.equal(r.exitCode, undefined, r.err);
  assert.deepEqual(r.calls, ZERO_ACCOUNT);
  assert.deepEqual(rigsOf(r).map((x) => [x.url, x.ok, x.auth]), [[norm(RIG()), true, "bearer"], [norm(OPEN_RIG()), true, "bearer"]]);
  assert.match(r.err, /tunnel sweep skipped: the target policy lists no tunnel/);
});

test("empty policy {\"targets\": []}: roll-up only, zero account calls, zero sockets, exit 0", async () => {
  const dir = home({ tokens: "expired", policy: { targets: [] } });
  for (const argv of [["health"], ["health", "--json"]]) {
    const r = await run(dir, argv);
    assert.equal(r.exitCode, undefined, r.err);
    assert.deepEqual(r.calls, ZERO_ACCOUNT); assert.equal(r.conns.length, 0);
    if (argv.includes("--json")) {
      const v = jsonOf(r);
      assert.deepEqual(v.hosts, []); assert.deepEqual(v.rigs, []); assert.equal(v.rigsConfigured, false); assert.equal(v.tunnelSweep, false);
      assert.deepEqual(rollupOf(v).policy, { state: "in-force", path: join(dir, TARGET_POLICY_FILE), tunnelCount: 0, urlCount: 0 });
    } else {
      assert.match(r.out, /^state {4}/); assert.match(r.out, /\npolicy {3}in force .* \(0 tunnels, 0 urls\)/);
      assert.equal(r.err, "");
    }
  }
});

// ---- (2) tunnel scope: exactly one list call ----

test("tunnel scope, no policy: ONE tunnel list call for K hosts; one connect-target per online host", async () => {
  const dir = home({ tokens: "fresh" });
  const r = await run(dir, ["health", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.calls.list, 1, "the K+1 list calls are gone");
  assert.equal(r.calls.resolve, 2, "tun-a + tun-b (tun-c is offline)");
  assert.equal(r.calls.tokenRead, 1); assert.equal(r.calls.refresh, 0);
  assert.deepEqual(hostsOf(r).map((h) => [h.tunnelId, h.state]), [["tun-a", "online"], ["tun-b", "online"], ["tun-c", "offline"]]);
  assert.equal(jsonOf(r).tunnelSweep, true);
  noLeak(r);
});

test("tunnel scope, policy: only listed tunnels probed and printed; missing → not-found; still one list call", async () => {
  const dir = home({ tokens: "fresh", policy: { targets: [{ tunnel: "box-b" }, { tunnel: "gone-box" }] } });
  const r = await run(dir, ["health", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.calls.list, 1); assert.equal(r.calls.resolve, 1);
  assert.deepEqual(hostsOf(r).map((h) => [h.host, h.state]), [["box-b", "online"], ["gone-box", "not-found"]]);
  for (const unlisted of ["box-a", "tun-a", "box-c", "tun-c"]) {
    assert.ok(!r.out.includes(unlisted) && !r.err.includes(unlisted), `unlisted account tunnel ${unlisted} printed`);
  }
  assert.ok(!r.conns.some((c) => !c.tunnel), "no rig sockets (policy has no urls)");
});

test("tunnel scope, policy: an ambiguous selector refuses (not-allowlisted) after the one list call, before any host connect", async () => {
  const dir = home({ tokens: "fresh", policy: { targets: [{ tunnel: "box-a" }] } });
  const run1 = async () => { extraTunnels = [tunnelRec("tun-z", "box-a")]; return run(dir, ["health", "--json"]); };
  const r = await run1();
  assert.equal(r.exitCode, 1, r.err);
  const v = jsonOf(r);
  assert.equal(v.error, "not-allowlisted"); assert.ok(rollupOf(v));
  assert.match(r.err, /--tunnel box-a matches 2 tunnels/);
  assert.equal(r.calls.list, 1); assert.equal(r.calls.resolve, 0); assert.equal(r.conns.length, 0);
});

// ---- (3) Bearer rigs ----

test("Bearer rig: healthy with a token from --token-file or AHP_DEVTUNNEL_TOKEN; token never in output", async () => {
  const dir = home();
  for (const [argv, env] of [[["--token-file", TOKEN_FILE], {}], [[], { [TOKEN_ENV]: TOKEN }]] as const) {
    const r = await run(dir, ["health", "--rigs-only", "--json", ...argv], { AHP_HEALTH_RIGS: RIG(), ...env });
    assert.equal(r.exitCode, undefined, r.err);
    assert.deepEqual(rigsOf(r), [{ url: norm(RIG()), auth: "bearer", ok: true, protocolVersion: "1.0.0", agents: 2 }]);
    assert.equal(r.conns.at(-1)?.authorization, `Bearer ${TOKEN}`);
    noLeak(r);
    const human = await run(dir, ["health", "--rigs-only", ...argv], { AHP_HEALTH_RIGS: RIG(), ...env });
    assert.match(human.out, new RegExp(`rig {6}${norm(RIG()).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} \\[bearer\\] — negotiated 1\\.0\\.0 agents=2`));
    noLeak(human);
  }
});

test("Bearer rig: a wrong token is a per-rig error (exit 0) and neither token appears anywhere", async () => {
  const WRONG = "wrong-token-SENSITIVE-77";
  const r = await run(home(), ["health", "--rigs-only", "--json"], { AHP_HEALTH_RIGS: RIG(), [TOKEN_ENV]: WRONG });
  assert.equal(r.exitCode, undefined, r.err);
  const [rig] = rigsOf(r);
  assert.equal(rig.ok, false); assert.equal(rig.auth, "bearer"); assert.match(String(rig.error), /401/);
  noLeak(r, WRONG);
});

// ---- (4) unauthenticated loopback only; invalid configured token never degrades ----

test("no token configured: loopback literal rigs probed unauthenticated (auth none); every other rig is a per-rig error with no socket", async () => {
  const r = await run(home(), ["health", "--rigs-only", "--json"], { AHP_HEALTH_RIGS: `${OPEN_RIG()}, ws://10.0.0.1:9, wss://rig.example.invalid` });
  assert.equal(r.exitCode, undefined, r.err);
  const rigs = rigsOf(r);
  assert.deepEqual(rigs[0], { url: norm(OPEN_RIG()), auth: "none", ok: true, protocolVersion: "1.0.0", agents: 2 });
  for (const [i, u] of [[1, "ws://10.0.0.1:9"], [2, "wss://rig.example.invalid"]] as const) {
    assert.equal(rigs[i].url, norm(u)); assert.equal(rigs[i].ok, false); assert.equal(rigs[i].auth, "none");
    assert.match(String(rigs[i].error), /no connection token configured/);
  }
  assert.equal(r.conns.length, 1, "only the loopback rig was connected");
  assert.equal(r.conns[0].authorization, undefined);
  assert.match(r.err, /\[none\] — negotiated/);
});

test("configured-but-invalid token = pre-IO usage error (never a fall back to unauthenticated)", async () => {
  const dir = home();
  const dirFile = mkdtempSync(join(ROOT_TMP, "tokdir-"));
  const cases: [string[], Record<string, string>, RegExp, { readFileErrno?: string }?][] = [
    [[], { [TOKEN_ENV]: "" }, /AHP_DEVTUNNEL_TOKEN: token is empty/],
    [[], { [TOKEN_ENV]: "   " }, /token is empty/],
    [[], { [TOKEN_ENV]: "has space" }, /whitespace or control characters/],
    [["--token-file", tmpFile("empty", "\n")], {}, /token is empty/],
    [["--token-file", join(ROOT_TMP, "no-such-token")], {}, /--token-file .*no-such-token/],
    [["--token-file", dirFile], {}, /--token-file/],
    [["--token-file", TOKEN_FILE], {}, /--token-file .*EACCES/, { readFileErrno: "EACCES" }],
  ];
  for (const [argv, env, re, o] of cases) {
    // A loopback rig that would accept an unauthenticated probe: the run must not degrade to it.
    const r = await run(dir, ["health", "--rigs-only", "--json", ...argv], { AHP_HEALTH_RIGS: OPEN_RIG(), ...env }, o);
    preIoFailure(r, "usage", re);
    noLeak(r);
  }
});

// ---- (5) roll-up ----

const entry = (o: Partial<ActionLogEntry> & { attempt: string; phase: "intent" | "outcome" }): string =>
  JSON.stringify({ ts: "2026-12-10T10:00:00.000Z", command: "send", host: "tunnel:HOST-MARKER", session: "ahp-session:/SESSION-MARKER", ticket: "TICKET-MARKER", params: { mode: "PARAM-MARKER" }, result: o.phase === "intent" ? null : "ok", certainty: o.phase === "intent" ? "UNKNOWN" : "verified", ...o }) + "\n";

test("roll-up: dir, source, policy counts (no target strings), latch, kill switch, action-log summary", async () => {
  const log = [
    entry({ attempt: "a1", phase: "intent", ts: "2026-12-10T10:00:01.000Z" }),
    entry({ attempt: "a1", phase: "outcome", result: "ok", certainty: "reported", ts: "2026-12-10T10:00:02.000Z" }),
    entry({ attempt: "a2", phase: "outcome", result: "refused", certainty: "verified", ts: "2026-12-10T10:00:03.000Z" }),
    entry({ attempt: "a3", phase: "intent", ts: "2026-12-10T10:00:04.000Z" }), // never finished → unknown / UNKNOWN
    "{not json\n",
    JSON.stringify({ attempt: "a9", phase: "outcome" }) + "\n", // wrong shape
    entry({ attempt: "a4", phase: "outcome", result: "error", certainty: "verified", ts: "2026-12-10T10:00:05.000Z" }),
  ].join("");
  const POLICY = { targets: [{ tunnel: "TUNNEL-MARKER" }, { url: "wss://url-marker.example" }, { url: "wss://url-marker-2.example" }] };
  const dir = home({ policy: POLICY, readOnly: true, log });
  const r = await run(dir, ["health", "--rigs-only", "--json"], { AHP_HEALTH_RIGS: undefined });
  // The policy's urls are non-loopback and no token is configured: per-rig errors, run ok.
  assert.equal(r.exitCode, undefined, r.err);
  const ru = rollupOf(jsonOf(r));
  assert.deepEqual(ru, {
    dir, source: "env",
    policy: { state: "in-force", path: join(dir, TARGET_POLICY_FILE), tunnelCount: 1, urlCount: 2 },
    readOnly: true,
    disconnected: { active: false, source: "none" },
    actionLog: { present: true, windowAttempts: 4, truncated: false, parseErrors: 2, lastTs: "2026-12-10T10:00:05.000Z", byResult: { ok: 1, refused: 1, error: 1, unknown: 1 }, byCertainty: { verified: 2, reported: 1, UNKNOWN: 1 } },
  });
  const rollupText = JSON.stringify(ru) + r.err.split("\n").slice(0, 5).join("\n");
  for (const m of ["TUNNEL-MARKER", "url-marker", "HOST-MARKER", "SESSION-MARKER", "TICKET-MARKER", "PARAM-MARKER"]) assert.ok(!rollupText.includes(m), `roll-up leaks ${m}`);
  for (const m of ["HOST-MARKER", "SESSION-MARKER", "TICKET-MARKER", "PARAM-MARKER", "TUNNEL-MARKER"]) assert.ok(!r.out.includes(m) && !r.err.includes(m), `output leaks ${m}`);
  assert.match(r.err, /^state {4}.* \(AHP_DEVTUNNEL_HOME\)\npolicy {3}in force .* \(1 tunnel, 2 urls\)\nlatch {4}read-only SET/);
  assert.match(r.err, /\nlog {6}last 4 attempts: ok=1 refused=1 error=1 unknown=1; verified=2 reported=1 UNKNOWN=1; latest 2026-12-10T10:00:05\.000Z; 2 unparseable lines/);
});

test("roll-up: a missing state dir is reported, never created (direct-only and tunnel scope)", async () => {
  const dir = join(ROOT_TMP, `absent-${++n}`);
  const a = await run(dir, ["health", "--rigs-only", "--json"]);
  assert.equal(a.exitCode, undefined, a.err);
  const ru = rollupOf(jsonOf(a));
  assert.equal(ru.dir, dir); assert.equal(ru.policy.state, "none"); assert.equal(ru.readOnly, false);
  assert.deepEqual(ru.actionLog, { present: false, windowAttempts: 0, truncated: false, parseErrors: 0, lastTs: null, byResult: { ok: 0, refused: 0, error: 0, unknown: 0 }, byCertainty: { verified: 0, reported: 0, UNKNOWN: 0 } });
  assert.equal(existsSync(dir), false, "health --rigs-only created the state dir");
  const b = await run(dir, ["health", "--json"]);
  assert.equal(b.exitCode, 1); assert.match(String(jsonOf(b).message), /No stored sign-in/);
  assert.ok(rollupOf(jsonOf(b)), "roll-up attached");
  assert.equal(existsSync(dir), false, "health (tunnel scope) created the state dir");
});

test("roll-up: kill-switch source honours the pinned-dir isolation (state-dir / legacy / both / none)", () => {
  const legacyDir = mkdtempSync(join(ROOT_TMP, "legacy-")); const home_ = mkdtempSync(join(ROOT_TMP, "plat-"));
  const platDir = join(home_, ".local", "share", "ahp-devtunnel-cli"); mkdirSync(platDir, { recursive: true });
  const o = { env: {}, platform: "linux" as const, home: home_, legacyDir };
  assert.equal(disconnectedSource(o), "none");
  writeFileSync(join(legacyDir, ".disconnected"), "x");
  assert.equal(disconnectedSource(o), "legacy");
  writeFileSync(join(platDir, ".disconnected"), "x");
  assert.equal(disconnectedSource(o), "both");
  rmSync(join(legacyDir, ".disconnected"));
  assert.equal(disconnectedSource(o), "state-dir");
  // Pinned (AHP_DEVTUNNEL_HOME): the legacy flag is never consulted.
  const pinned = mkdtempSync(join(ROOT_TMP, "pinned-"));
  writeFileSync(join(legacyDir, ".disconnected"), "x");
  assert.equal(disconnectedSource({ ...o, env: { AHP_DEVTUNNEL_HOME: pinned } }), "none");
  writeFileSync(join(pinned, ".disconnected"), "x");
  assert.equal(disconnectedSource({ ...o, env: { AHP_DEVTUNNEL_HOME: pinned } }), "state-dir");
});

test("action-log window: attempt dedupe, last-N bound, bounded byte tail with split-line discard, O_NOFOLLOW", () => {
  const d = mkdtempSync(join(ROOT_TMP, "log-"));
  // 25 completed attempts → only the last 20 counted, truncated.
  const many = Array.from({ length: 25 }, (_, i) => entry({ attempt: `m${i}`, phase: "outcome", result: i < 5 ? "error" : "ok", ts: `2026-12-10T10:00:${String(i).padStart(2, "0")}.000Z` })).join("");
  writeFileSync(join(d, "many.jsonl"), many);
  const m = readActionLogWindow(join(d, "many.jsonl"));
  assert.equal(m.windowAttempts, 20); assert.equal(m.truncated, true); assert.equal(m.byResult.ok, 20); assert.equal(m.byResult.error, 0);
  assert.equal(m.lastTs, "2026-12-10T10:00:24.000Z");
  // Intent then outcome collapse to one attempt; the attempt's position is its latest line.
  writeFileSync(join(d, "pair.jsonl"), entry({ attempt: "p", phase: "intent" }) + entry({ attempt: "q", phase: "outcome", result: "refused" }) + entry({ attempt: "p", phase: "outcome", result: "ok" }));
  const p = readActionLogWindow(join(d, "pair.jsonl"), { attempts: 1 });
  assert.deepEqual([p.windowAttempts, p.byResult.ok, p.byResult.refused, p.truncated], [1, 1, 0, true]);
  // Byte bound: a file larger than the window is tail-read; the split first line is dropped, not a parse error.
  const big = Array.from({ length: 2000 }, (_, i) => entry({ attempt: `b${i}`, phase: "outcome", ts: `2026-12-10T11:00:00.${String(i % 1000).padStart(3, "0")}Z` })).join("");
  assert.ok(Buffer.byteLength(big) > LOG_WINDOW_BYTES);
  writeFileSync(join(d, "big.jsonl"), big);
  const b = readActionLogWindow(join(d, "big.jsonl"));
  assert.equal(b.parseErrors, 0); assert.equal(b.truncated, true); assert.equal(b.windowAttempts, 20);
  // A small window that starts mid-line: that line is discarded.
  const two = entry({ attempt: "x1", phase: "outcome" }) + entry({ attempt: "x2", phase: "outcome" });
  writeFileSync(join(d, "two.jsonl"), two);
  const t = readActionLogWindow(join(d, "two.jsonl"), { windowBytes: Buffer.byteLength(two) - 5 });
  assert.deepEqual([t.windowAttempts, t.parseErrors, t.truncated], [1, 0, true]);
  // A window starting exactly on a line boundary keeps that line.
  const e = readActionLogWindow(join(d, "two.jsonl"), { windowBytes: Buffer.byteLength(entry({ attempt: "x2", phase: "outcome" })) });
  assert.deepEqual([e.windowAttempts, e.parseErrors], [1, 0]);
  // Symlink: not followed.
  symlinkSync(join(d, "many.jsonl"), join(d, "link.jsonl"));
  const l = readActionLogWindow(join(d, "link.jsonl"));
  assert.equal(l.present, true); assert.equal(l.windowAttempts, 0); assert.match(String(l.error), /symlink/);
  // Absent.
  assert.equal(readActionLogWindow(join(d, "none.jsonl")).present, false);
});

test("roll-up via the CLI: a symlinked action log is reported, not read", async () => {
  const dir = home();
  const target = tmpFile("real.jsonl", entry({ attempt: "z", phase: "outcome" }));
  symlinkSync(target, join(dir, ACTION_LOG_FILE));
  const r = await run(dir, ["health", "--rigs-only", "--json"]);
  const al = rollupOf(jsonOf(r)).actionLog;
  assert.equal(al.present, true); assert.equal(al.windowAttempts, 0); assert.match(String(al.error), /symlink/);
  assert.match(r.err, /\nlog {6}\.action-log\.jsonl is a symlink \(not followed\) — not read/);
});

// ---- (6) policy-scoped rigs ----

test("policy + AHP_HEALTH_RIGS: a listed subset (compared NORMALIZED) is probed; anything else refuses the whole run pre-IO", async () => {
  const dir = home({ policy: { targets: [{ url: `${RIG()}` }, { url: OPEN_RIG() }] } });
  // Env spells the URL differently (explicit default path absent vs present, case) — normalized equal.
  const ok = await run(dir, ["health", "--json", "--token-file", TOKEN_FILE], { AHP_HEALTH_RIGS: ` ${RIG().replace("ws://", "WS://")} ` });
  assert.equal(ok.exitCode, undefined, ok.err);
  assert.deepEqual(rigsOf(ok).map((x) => x.url), [norm(RIG())], "only the env subset is probed");
  // An unlisted (valid) URL → whole-run not-allowlisted, roll-up attached, logged as a refusal.
  const off = await run(dir, ["health", "--json", "--token-file", TOKEN_FILE], { AHP_HEALTH_RIGS: `${RIG()},ws://127.0.0.1:${port}/other` });
  preIoFailure(off, "not-allowlisted", /entry 2 \(ws:\/\/127\.0\.0\.1:\d+\/other\) is not in the target policy/);
  const logged = readFileSync(join(dir, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as ActionLogEntry).at(-1)!;
  assert.equal(logged.command, "health"); assert.equal(logged.result, "refused");
  // A bad URL under a policy → whole-run not-allowlisted, raw text never echoed.
  for (const bad of ["ws://user:RAWPASS-1@127.0.0.1:9", "ws://rawhost-marker.example:9", "not a url RAW-2"]) {
    const r = await run(dir, ["health", "--json"], { AHP_HEALTH_RIGS: bad });
    preIoFailure(r, "not-allowlisted", /entry 1 is not a valid rig URL/);
    for (const raw of ["RAWPASS-1", "rawhost-marker", "RAW-2"]) assert.ok(!r.out.includes(raw) && !r.err.includes(raw), `echoed ${raw}`);
  }
});

test("empty policy + AHP_HEALTH_RIGS: every entry is off-policy → whole-run not-allowlisted", async () => {
  const r = await run(home({ policy: { targets: [] } }), ["health", "--json"], { AHP_HEALTH_RIGS: OPEN_RIG() });
  preIoFailure(r, "not-allowlisted", /is not in the target policy/);
});

test("no policy: a bad rig URL is an <invalid-url> line (raw never echoed); the run continues, exit 0", async () => {
  const r = await run(home(), ["health", "--rigs-only", "--json"], { AHP_HEALTH_RIGS: `ws://user:RAWPASS-3@127.0.0.1:9,ws://rawhost-marker.example:9,${OPEN_RIG()},bogus RAW-4` });
  assert.equal(r.exitCode, undefined, r.err);
  const rigs = rigsOf(r);
  assert.deepEqual(rigs.map((x) => x.url), [INVALID_RIG, INVALID_RIG, norm(OPEN_RIG()), INVALID_RIG], "input order kept");
  assert.match(String(rigs[0].error), /userinfo/); assert.match(String(rigs[1].error), /use wss:\/\/ for host names/);
  assert.equal(rigs[2].ok, true);
  for (const raw of ["RAWPASS-3", "rawhost-marker", "RAW-4"]) assert.ok(!r.out.includes(raw) && !r.err.includes(raw), `echoed ${raw}`);
  assert.match(r.err, /rig {6}<invalid-url> — userinfo/);
});

test("resolveRigs (unit): normalization, dedupe, policy subset", () => {
  const pol = { tunnels: new Set<string>(), urls: new Set([norm("wss://h.example")]), hosts: new Map(), tunnelHosts: new Map(), urlHosts: new Map(), path: "/p" };
  assert.deepEqual(resolveRigs(pol, undefined).map((r) => r.kind === "rig" && r.target.url), ["wss://h.example:443/"]);
  assert.deepEqual(resolveRigs(pol, "wss://H.example:443, wss://h.example").map((r) => r.kind === "rig" && r.target.url), ["wss://h.example:443/"]);
  assert.deepEqual(resolveRigs(null, "").length, 0);
});

// ---- rig sweep bound ----

test("rigs are probed concurrently, each bounded at 5s (open + initialize), printed in input order", async () => {
  // Two silent rigs (same server, distinct normalized URLs) + one healthy one.
  const r2 = await run(home(), ["health", "--rigs-only", "--json"], { AHP_HEALTH_RIGS: `${SILENT_RIG()},${OPEN_RIG()},ws://[::ffff:127.0.0.1]:${port}/silent` });
  const rigs = rigsOf(r2);
  assert.deepEqual(rigs.map((x) => x.ok), [false, true, false]);
  assert.match(String(rigs[0].error), /Timed out waiting for initialize/);
  assert.ok(r2.ms < 8000, `two silent rigs took ${r2.ms}ms — not concurrent`);
  assert.ok(r2.ms >= 4500, `timeout fired early (${r2.ms}ms)`);
});

// ---- (7) exit / JSON shape ----

test("disconnected: roll-up first, then the error; exit 1 both modes; checked before a malformed policy", async () => {
  const dir = home({ disconnected: true, policy: "{oops" });
  const j = await run(dir, ["health", "--json"]);
  const v = preIoFailure(j, "disconnected");
  assert.equal(v.message, DISCONNECTED_MESSAGE);
  assert.deepEqual(rollupOf(v).disconnected, { active: true, source: "state-dir" });
  assert.equal(rollupOf(v).policy.state, "malformed");
  const h = await run(dir, ["health"]);
  assert.equal(h.exitCode, 1);
  assert.match(h.out, /^state {4}.*\npolicy {3}MALFORMED .*\nlatch .*\nswitch {3}DISCONNECTED \(state-dir flag\)\nlog /);
  assert.equal(h.err, DISCONNECTED_MESSAGE);
  assert.deepEqual(h.calls, ZERO_ACCOUNT); assert.equal(h.conns.length, 0);
});

test("malformed policy: roll-up (state malformed) + not-allowlisted; exit 1 both modes; logged as a refusal", async () => {
  const dir = home({ tokens: "fresh", policy: "{oops" });
  const v = preIoFailure(await run(dir, ["health", "--json"]), "not-allowlisted", /is malformed/);
  assert.deepEqual(rollupOf(v).policy, { state: "malformed", path: join(dir, TARGET_POLICY_FILE), tunnelCount: null, urlCount: null });
  const h = await run(dir, ["health"]);
  assert.equal(h.exitCode, 1);
  assert.match(h.out, /^state /); assert.match(h.out, /\npolicy {3}MALFORMED /);
  assert.match(h.err, /^target policy .* is malformed/);
  const last = readFileSync(join(dir, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as ActionLogEntry).at(-1)!;
  assert.equal(last.command, "health"); assert.equal(last.result, "refused");
});

test("attempt dir: health resolves without creating — a refusal on a missing dir warns loudly and creates nothing", () => {
  const missing = join(ROOT_TMP, "no-such-state-dir");
  const created = join(ROOT_TMP, "mutation-state-dir");
  const prior = process.env.AHP_DEVTUNNEL_HOME;
  process.env.AHP_DEVTUNNEL_HOME = missing;
  try {
    // health's getter is the pure resolution: same path, no mkdir.
    assert.equal(attemptDirFor("health"), missing);
    assert.equal(existsSync(missing), false);
    // A refusal finish against the missing dir: the append fails
    // ENOENT, the loud refusal warning names it, and the directory is
    // still not created just to hold the log line.
    const warnings: string[] = [];
    const a = new ActionAttempt("health", () => attemptDirFor("health"), (s) => { warnings.push(s); });
    a.finish("refused");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ACTION LOG WRITE FAILED for a REFUSAL of health/);
    assert.match(warnings[0], /ENOENT/);
    assert.equal(existsSync(missing), false);
    // A mutating command's getter keeps the creating behaviour.
    process.env.AHP_DEVTUNNEL_HOME = created;
    assert.equal(attemptDirFor("send"), created);
    assert.equal(existsSync(created), true);
  } finally {
    if (prior === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = prior;
    rmSync(created, { recursive: true, force: true });
  }
});

test("--json success shape: exactly one value with the roll-up; human text on stderr", async () => {
  const r = await run(home(), ["health", "--rigs-only", "--json"], { AHP_HEALTH_RIGS: OPEN_RIG() });
  const v = jsonOf(r); // throws on two values
  assert.deepEqual(Object.keys(v).sort(), ["hosts", "rigs", "rigsConfigured", "stateDir", "tunnelSweep"]);
  assert.match(r.err, /^state /);
});

test("help: health documents --rigs-only, --token-file, and that one token goes as Bearer to every rig", async () => {
  const r = await run(home(), ["help", "health"]);
  assert.match(r.out, /^Usage: ahp-devtunnel-cli health \[--rigs-only\] \[--token-file <path>\] \[--allow-host-mismatch\] \[--wire <file>\] \[--json\]/);
  assert.match(r.out, /checked against its host binding \(bind-token\) per rig/);
  assert.match(r.out, /Authorization: Bearer to EVERY rig probed — with\nno policy in force that is every AHP_HEALTH_RIGS host/);
  assert.match(r.out, /a ws:\/\/ rig naming a host name is reported as an error on that rig's own line/);
  assert.match(r.out, /the run's exit status is unchanged/);
});

// ---- (6) rig token host binding (the token-binding check on health's own path) ----

test("rig token binding: bound to the rig's origin → sent; bound elsewhere → per-rig error, no socket", async () => {
  const dir = home();
  const bound = tmpFile("bound-token", `${TOKEN}\n`);
  writeTokenBinding(bound, parseDirectUrl(RIG()));
  const ok = await run(dir, ["health", "--rigs-only", "--json", "--token-file", bound], { AHP_HEALTH_RIGS: RIG() });
  assert.equal(ok.exitCode, undefined, ok.err);
  assert.equal(rigsOf(ok)[0].ok, true);
  assert.equal(ok.conns.at(-1)?.authorization, `Bearer ${TOKEN}`);

  const foreign = tmpFile("foreign-token", `${TOKEN}\n`);
  writeTokenBinding(foreign, parseDirectUrl("wss://other.example:9187"));
  const refused = await run(dir, ["health", "--rigs-only", "--json", "--token-file", foreign], { AHP_HEALTH_RIGS: RIG() });
  assert.equal(refused.exitCode, undefined, refused.err);
  const [rig] = rigsOf(refused);
  assert.equal(rig.ok, false);
  assert.match(String(rig.error), /bound to wss:\/\/other\.example:9187/);
  assert.equal(refused.conns.length, 0, "no socket opened to the rig");
  noLeak(refused);
});

test("rig token binding: an unbound token file reaches loopback rigs only", async () => {
  const dir = home();
  const unbound = tmpFile("unbound-token", `${TOKEN}\n`);
  const r = await run(dir, ["health", "--rigs-only", "--json", "--token-file", unbound], { AHP_HEALTH_RIGS: `${RIG()}, wss://rig.example.invalid` });
  assert.equal(r.exitCode, undefined, r.err);
  const rigs = rigsOf(r);
  assert.equal(rigs[0].ok, true, "loopback rig probed (unbound-loopback)");
  assert.equal(rigs[1].ok, false);
  assert.match(String(rigs[1].error), /no host binding/);
  assert.equal(r.conns.length, 1, "only the loopback rig was connected");
});

test("rig token binding: --allow-host-mismatch overrides for the run and is recorded in the action log", async () => {
  const dir = home();
  const foreign = tmpFile("foreign-token-2", `${TOKEN}\n`);
  writeTokenBinding(foreign, parseDirectUrl("wss://other.example:9187"));
  const r = await run(dir, ["health", "--rigs-only", "--json", "--token-file", foreign, "--allow-host-mismatch"], { AHP_HEALTH_RIGS: RIG() });
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(rigsOf(r)[0].ok, true);
  const lines = readFileSync(join(dir, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as ActionLogEntry);
  const rec = lines.find((l) => l.command === "health");
  assert.ok(rec, "the override use is in the action log");
  assert.equal(rec.params.allowHostMismatch, true);
  assert.equal(rec.params.tokenBinding, "override-mismatch");
  noLeak(r);
});

test("rig token binding: --allow-host-mismatch without --token-file is a usage error before any I/O", async () => {
  const r = await run(home(), ["health", "--rigs-only", "--json", "--allow-host-mismatch"], { AHP_HEALTH_RIGS: RIG(), [TOKEN_ENV]: TOKEN });
  preIoFailure(r, "usage", /--allow-host-mismatch applies only with --token-file/);
  assert.equal(r.conns.length, 0);
});

test("rig token binding: a corrupt binding sidecar is a whole-run usage error, not a per-rig error", async () => {
  const dir = home();
  const garbage = tmpFile("garbage-token", `${TOKEN}\n`);
  writeFileSync(`${garbage}.binding`, "not a valid origin\n");
  const r = await run(dir, ["health", "--rigs-only", "--json", "--token-file", garbage], { AHP_HEALTH_RIGS: RIG() });
  preIoFailure(r, "usage", /does not hold a valid host origin/);
  assert.equal(r.conns.length, 0, "no rig was probed");
  const empty = tmpFile("empty-binding-token", `${TOKEN}\n`);
  writeFileSync(`${empty}.binding`, "");
  const r2 = await run(dir, ["health", "--rigs-only", "--json", "--token-file", empty], { AHP_HEALTH_RIGS: RIG() });
  preIoFailure(r2, "usage", /binding file is empty/);
  assert.equal(r2.conns.length, 0);
});

test("rig token binding: a mismatch names the rig as the target (no --url in a health run)", async () => {
  const dir = home();
  const foreign = tmpFile("foreign-token-3", `${TOKEN}\n`);
  writeTokenBinding(foreign, parseDirectUrl("wss://other.example:9187"));
  const r = await run(dir, ["health", "--rigs-only", "--json", "--token-file", foreign], { AHP_HEALTH_RIGS: RIG() });
  assert.equal(r.exitCode, undefined, r.err);
  const [rig] = rigsOf(r);
  assert.equal(rig.ok, false);
  assert.match(String(rig.error), /is bound to wss:\/\/other\.example:9187 but the rig is /);
  assert.doesNotMatch(String(rig.error), /--url targets/);
});
