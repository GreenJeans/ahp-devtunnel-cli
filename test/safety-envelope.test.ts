/** Per-state-dir safety envelope: target policy, explicit target for
 *  mutations, the `.read-only` latch, host-bound tickets, the legacy
 *  `.disconnected` kill switch's scope, and the intent/outcome log.
 *
 *  Fake host: a local WebSocketServer (Bearer auth for direct mode,
 *  X-Tunnel-Authorization for tunnel mode via a stubbed Dev Tunnels REST
 *  fetch) speaking just enough AHP. Every scenario gets its own state dir
 *  (AHP_DEVTUNNEL_HOME is resolved per call), so policy/latch/log files
 *  never leak between tests. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { main } from "../src/cli.js";
import { sha256Hex } from "../src/prompt.js";
import { mintArchiveTicket } from "../src/archive.js";
import { mintToggleTicket } from "../src/toggle.js";
import { mintPublishTicket } from "../src/publish.js";
import { mintDisposeTicket } from "../src/dispose.js";
import { mintUnqueueTicket } from "../src/unqueue.js";
import { mintDisposeChatTicket } from "../src/dispose-chat.js";
import { mintReorderTicket } from "../src/reorder.js";
import { mintMarkReadTicket } from "../src/mark-read.js";
import { mintDraftTicket } from "../src/draft.js";
import { mintAnswerTicket } from "../src/gates.js";
import { mintFilesTicket } from "../src/files.js";
import { mintCancelTicket } from "../src/cancel.js";
import { mintResumeTicket } from "../src/resume.js";
import { consumeTicket, mintTicket, verifyTicket } from "../src/tickets.js";
import { TOKEN_ENV } from "../src/direct.js";
import { assertExplicitTarget, buildSendTicketEnvelope, canonicalJson, declaredHostFor, hostBoundPreimage, latchedDir, loadTargetPolicy, MUTATING_COMMANDS, READ_ONLY_FILE, sendTicketPreimage, TARGET_POLICY_FILE, EnvelopeRefusal, type HostBound } from "../src/envelope.js";
import { ACTION_LOG_FILE, ActionAttempt, type ActionLogEntry } from "../src/action-log.js";
import { loadWriteGate } from "../src/capability.js";
import { GateFilesError, withWriteFlag, withWriteGateFiles } from "../src/gate-files.js";
import { isDisconnected, setConnected } from "../src/connection.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-envelope-"));
delete process.env[TOKEN_ENV];
delete process.env.AHP_HEALTH_RIGS;

const TOKEN = "envelope-token-SENSITIVE-93be1d";
const TUNNEL = "fake-tunnel-1"; const TUNNEL_NAME = "fake-box";
const S1 = "ahp-session:/11111111-1111-4111-8111-111111111111";
const C1 = "ahp-chat:/c1";
const TITLE = "Envelope One";
const BODY = "BODY-MARKER-4471 the exact approved message text.\n";
const SPEC_OBJ = { provider: "copilotcli", workingDirectories: ["/srv/SPEC-MARKER-0912"] };
const SPEC = JSON.stringify(SPEC_OBJ, null, 2) + "\n";
const SUMMARIES = [{ resource: S1, provider: "copilotcli", title: TITLE, status: 1, createdAt: "2026-12-01T09:00:00.000Z", modifiedAt: "2026-12-01T10:00:00.000Z" }];
const SESSION = { resource: S1, provider: "copilotcli", title: TITLE, status: 1, lifecycle: "ready", activeClients: [], chats: [{ resource: C1 }], defaultChat: C1, customizations: [] };
const CHAT = { resource: C1, turns: [] };
const ROOT = { agents: [{ provider: "copilotcli", displayName: "Copilot", models: [{ id: "m-fast", name: "Fast" }] }], activeSessions: [{ resource: S1, modifiedAt: "2026-12-01T10:00:00.000Z" }] };

/** Host behaviour switches (reset by run()). */
const host = {
  /** dispatchAction is swallowed (no echo) and the clock jumps 60s: the
   *  client's bounded verify times out after dispatch. */
  blackHole: false,
  /** createSession terminates the socket (connection lost mid-command). */
  dropOnCreate: false,
  /** createSession succeeds, but the new session has no snapshot (the
   *  command cannot read the effect back). */
  noSnapshotAfterCreate: false,
  /** createSession succeeds, but the new session's record has no
   *  workingDirectories (otherwise the host echoes them as file URIs). */
  dropFolders: false,
};
let skew = 0;
const created = new Map<string, unknown>();

interface Conn { path: string }
let wss: WebSocketServer; let port = 0;
const conns: Conn[] = [];
const frames: { method: string; channel: string; action?: { type: string } }[] = [];
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
      const h = info.req.headers;
      conns.push({ path: info.req.url ?? "" });
      if (h["x-tunnel-authorization"]) return cb(true);
      cb(h.authorization === `Bearer ${TOKEN}`, 401);
    },
  });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let serverSeq = 1;
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; action?: { type: string }; clientSeq?: number; provider?: string; workingDirectories?: string[] } };
      const ch = f.params?.channel ?? "";
      if (f.method && f.method !== "initialize") frames.push({ method: f.method, channel: ch, action: f.params?.action });
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "listSessions": return reply(f.id, { items: SUMMARIES });
        case "subscribe": {
          const state = ch === "ahp-root://" ? ROOT : ch === S1 ? SESSION : ch === C1 ? CHAT : created.get(ch);
          return reply(f.id, state ? { snapshot: { state, serverSeq: 1 } } : {});
        }
        case "createSession": {
          if (host.dropOnCreate) { ws.terminate(); return; }
          if (!host.noSnapshotAfterCreate) created.set(ch, { resource: ch, provider: f.params?.provider ?? "copilotcli", title: "", status: 1, lifecycle: "ready", activeClients: [], chats: [], customizations: [], ...(f.params?.workingDirectories && !host.dropFolders ? { workingDirectories: f.params.workingDirectories.map((d) => `file://${d}`) } : {}) });
          return reply(f.id, {});
        }
        case "dispatchAction": {
          if (host.blackHole) { skew = 60_000; return; }
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: ch, action: f.params!.action, serverSeq: ++serverSeq, origin: { clientId: "x", clientSeq: f.params!.clientSeq } } }));
          return;
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => { wss.close(); rmSync(ROOT_TMP, { recursive: true, force: true }); });

const URL_ = () => `ws://127.0.0.1:${port}`;
/** Normalized direct URL (host scope / policy form). */
const NURL = () => `ws://127.0.0.1:${port}/`;
const TUNNEL_SCOPE = `tunnel:${TUNNEL}`;

let n = 0;
function tmpFiles(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(ROOT_TMP, "files-"));
  const paths: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) { paths[k] = join(dir, k); writeFileSync(paths[k], v); }
  return paths;
}
const TOKEN_FILE = tmpFiles({ token: `${TOKEN}\n` }).token;
const D = () => ["--url", URL_(), "--token-file", TOKEN_FILE];
const T = () => ["--tunnel", TUNNEL];

/** A fresh state dir. `tokens`: a tunnel-mode sign-in exists. */
function home(o: { tokens?: boolean; policy?: unknown; readOnly?: boolean; allow?: string[] } = {}): string {
  const dir = join(ROOT_TMP, `home-${++n}`);
  mkdirSync(dir, { mode: 0o700 });
  if (o.tokens) writeFileSync(join(dir, ".tokens.json"), JSON.stringify({ access: "fake-access-SENSITIVE", refresh: null, expiresAt: null }), { mode: 0o600 });
  if (o.policy !== undefined) writeFileSync(join(dir, TARGET_POLICY_FILE), typeof o.policy === "string" ? o.policy : JSON.stringify(o.policy));
  if (o.readOnly) writeFileSync(join(dir, READ_ONLY_FILE), "");
  if (o.allow) writeFileSync(join(dir, ".write-sessions"), o.allow.map((u) => `${u}\n`).join(""), { mode: 0o600 });
  return dir;
}

/** Dev Tunnels REST fake. `extraTunnels` adds tunnels to the list. */
let fetches = 0;
let extraTunnels: Record<string, unknown>[] = [];
const tunnelRec = (id: string, name: string) => ({ tunnelId: id, clusterId: "usw2", labels: ["vscode-server-launcher", "protocolv5", name], status: { hostConnectionCount: 1 }, ports: [{ portNumber: 31546 }] });
async function fakeFetch(url: string | URL): Promise<Response> {
  fetches++;
  const u = new URL(String(url));
  const tunnel = tunnelRec(TUNNEL, TUNNEL_NAME);
  if (u.pathname === "/tunnels") return new Response(JSON.stringify({ value: [{ value: [tunnel, ...extraTunnels] }] }), { status: 200 });
  if (u.pathname === `/tunnels/${TUNNEL}`) return new Response(JSON.stringify({ ...tunnel, endpoints: [{ portUriFormat: `http://127.0.0.1:${port}/p{port}` }], accessTokens: { connect: "fake-connect" } }), { status: 200 });
  return new Response("{}", { status: 404 });
}

interface Run { exitCode: number | undefined; out: string; err: string; fetches: number; conns: number; frames: typeof frames; writes: number }
const WRITE_METHODS = new Set(["dispatchAction", "createSession", "createChat"]);
async function run(dir: string | undefined, argv: string[], env: Record<string, string | undefined> = {}): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  fetches = 0; skew = 0; const connStart = conns.length; const frameStart = frames.length;
  const realNow = Date.now.bind(Date);
  mock.method(Date, "now", () => realNow() + skew);
  mock.method(globalThis, "fetch", fakeFetch);
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const allEnv = { AHP_DEVTUNNEL_HOME: dir, ...env };
  const priorEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(allEnv)) { priorEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try {
    await main(argv);
    const fs = frames.slice(frameStart);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), fetches, conns: conns.length - connStart, frames: fs, writes: fs.filter((f) => WRITE_METHODS.has(f.method)).length };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    host.blackHole = false; host.dropOnCreate = false; host.noSnapshotAfterCreate = false; host.dropFolders = false; extraTunnels = [];
  }
}
const jsonOf = (r: Run) => JSON.parse(r.out) as Record<string, unknown>;
/** Keyed-ticket helpers. Tickets are single-use, so every live run
 *  gets a fresh mint. `dryMintSend` goes through the real operator path
 *  (a --dry-run of the same send); the unit mints build the same payloads
 *  directly for runs where a dry-run cannot come first. */
async function dryMintSend(dir: string, target: string[], textFile: string, extra: string[] = []): Promise<string> {
  const r = await run(dir, ["send", ...target, "--session", S1, "--text-file", textFile, ...extra, "--dry-run", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const t = jsonOf(r).ticket;
  assert.equal(typeof t, "string");
  return t as string;
}
const mintSendTicket = (dir: string, hostScope: string): string =>
  mintTicket(dir, "send", sendTicketPreimage(buildSendTicketEnvelope({
    hostScope, sessionUri: S1, textSha256: sha256Hex(BODY), attachments: [], mode: "immediate", agent: undefined, model: undefined, cancelTurnId: undefined,
  })));
const mintHostBound = (dir: string, hostScope: string, b: HostBound): string =>
  mintTicket(dir, "host-bound", hostBoundPreimage(hostScope, b));
function logOf(dir: string): ActionLogEntry[] {
  const p = join(dir, ACTION_LOG_FILE);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ActionLogEntry);
}
const outcome = (dir: string) => logOf(dir).filter((e) => e.phase === "outcome").at(-1);
/** Refused with zero I/O: no Dev Tunnels/GitHub call, no socket, no write frame. */
function refusedNoIo(r: Run, code: string, re?: RegExp): void {
  assert.equal(r.exitCode, 1, r.err);
  assert.equal(jsonOf(r).error, code, r.out);
  if (re) assert.match(r.err, re);
  assert.equal(r.fetches, 0, "no Dev Tunnels / GitHub call");
  assert.equal(r.conns, 0, "no socket opened");
  assert.equal(r.writes, 0, "nothing dispatched");
}

const OTHER_URL = "wss://other-host.example:9443";
const POLICY_OTHER = { targets: [{ tunnel: "some-other-tunnel" }, { url: OTHER_URL }] };
const POLICY_OURS = () => ({ targets: [{ tunnel: TUNNEL }, { url: URL_() }] });

// ---- unit: policy file, preimages ----

test("loadTargetPolicy: absent = null; entries normalized; malformed shapes fail closed", () => {
  assert.equal(loadTargetPolicy(home()), null);
  const p = loadTargetPolicy(home({ policy: { targets: [{ tunnel: " box-a " }, { url: "wss://h.example" }, { url: "ws://10.0.0.5:8080/x" }] } }))!;
  assert.deepEqual([...p.tunnels], ["box-a"]);
  assert.deepEqual([...p.urls], ["wss://h.example:443/", "ws://10.0.0.5:8080/x"]);
  assert.deepEqual([...loadTargetPolicy(home({ policy: { targets: [] } }))!.tunnels], []);
  for (const bad of ["{not json", "[]", "{}", JSON.stringify({ targets: {} }), JSON.stringify({ targets: ["x"] }), JSON.stringify({ targets: [{ tunnel: "a", url: OTHER_URL }] }),
    JSON.stringify({ targets: [{ host: "a" }] }), JSON.stringify({ targets: [{ tunnel: "" }] }), JSON.stringify({ targets: [{ url: "http://x" }] }), JSON.stringify({ targets: [{ url: "ws://example.com" }] })]) {
    assert.throws(() => loadTargetPolicy(home({ policy: bad })), (e: unknown) => e instanceof EnvelopeRefusal && e.code === "not-allowlisted" && /malformed/.test(e.message), bad);
  }
});

test("loadTargetPolicy: host declarations parse into the declared map; malformed declarations fail closed", () => {
  const p = loadTargetPolicy(home({ policy: { targets: [
    { tunnel: "box-a", host: { label: "mac-spike", class: "mac" } },
    { url: "wss://h.example", host: { label: "h-box", class: "linux" } },
    { tunnel: "bare" },
  ] } }))!;
  assert.deepEqual([...p.hosts], [["mac-spike", "mac"], ["h-box", "linux"]]);
  assert.deepEqual(declaredHostFor(p, { kind: "tunnel", sel: "box-a" }), { label: "mac-spike", class: "mac" });
  assert.deepEqual(declaredHostFor(p, { kind: "direct", url: "wss://h.example:443/" }), { label: "h-box", class: "linux" });
  assert.equal(declaredHostFor(p, { kind: "tunnel", sel: "bare" }), undefined, "a bare entry declares no host");
  assert.equal(declaredHostFor(p, { kind: "tunnel", sel: undefined }), undefined);
  assert.equal(declaredHostFor(null, { kind: "tunnel", sel: "box-a" }), undefined, "no policy, no declaration");
  // The same label declared twice with one class is fine; conflicting classes are malformed.
  assert.doesNotThrow(() => loadTargetPolicy(home({ policy: { targets: [{ tunnel: "a", host: { label: "x", class: "mac" } }, { tunnel: "b", host: { label: "X", class: "mac" } }] } })));
  for (const bad of [
    { targets: [{ tunnel: "a", host: "mac" }] },
    { targets: [{ tunnel: "a", host: { label: "x" } }] },
    { targets: [{ tunnel: "a", host: { label: "x", class: "windows" } }] },
    { targets: [{ tunnel: "a", host: { label: " ", class: "mac" } }] },
    { targets: [{ tunnel: "a", host: { label: "x", class: "mac", extra: 1 } }] },
    { targets: [{ tunnel: "a", host: { label: "x", class: "mac" } }, { url: "wss://h.example", host: { label: "X", class: "linux" } }] },
  ]) {
    assert.throws(() => loadTargetPolicy(home({ policy: bad })), (e: unknown) => e instanceof EnvelopeRefusal && e.code === "not-allowlisted" && /malformed/.test(e.message), JSON.stringify(bad));
  }
});

test("host-bound ticket preimages: exact formats; canonical spec ignores key order and whitespace", () => {
  assert.equal(hostBoundPreimage("tunnel:box", { command: "send", sessionUri: S1, text: "hi\n" }), `tunnel:box\nsend\n${S1}\nhi\n`);
  assert.equal(hostBoundPreimage("wss://h:443/", { command: "spawn", spec: { provider: "p", config: { b: 1, a: [1, { d: 2, c: 3 }] } } }), `wss://h:443/\nspawn\n{"config":{"a":[1,{"c":3,"d":2}],"b":1},"provider":"p"}`);
  assert.equal(hostBoundPreimage("tunnel:box", { command: "spawn-send", spec: { provider: "p" }, text: "t" }), `tunnel:box\nspawn-send\n{"provider":"p"}\nt`);
  assert.equal(hostBoundPreimage("tunnel:box", { command: "archive", sessionUri: S1 }), `tunnel:box\narchive\n${S1}`);
  assert.equal(hostBoundPreimage("tunnel:box", { command: "unarchive", sessionUri: S1 }), `tunnel:box\nunarchive\n${S1}`);
  assert.equal(canonicalJson(JSON.parse(SPEC)), canonicalJson({ workingDirectories: ["/srv/SPEC-MARKER-0912"], provider: "copilotcli" }));
});

// ---- property 1: target policy ----

test("policy: off-policy target refused with zero token/transport calls — every host command, both modes", async () => {
  // No .tokens.json and a token file that does not exist: a token load
  // would surface as a different error (no sign-in / --token-file ENOENT).
  const missingToken = join(ROOT_TMP, "no-such-token-file");
  const f = tmpFiles({ "text.md": BODY, "spec.json": SPEC, "a.json": "{}" });
  const argvs: string[][] = [
    ["probe"], ["sync", "--dry-run"], ["enrich"], ["read", "--session", S1], ["fanout", "--anchor", S1], ["models"], ["agents"],
    ["wait", "--session", S1], ["watch", "--session", S1], ["term", "--terminal", "ahp-terminal:/t1"], ["gates", "--session", S1],
    ["send", "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(BODY)],
    ["prompt", "--session", S1, "--text-file", f["text.md"], "--dry-run"],
    ["archive", "--session", S1, "--dry-run"],
    ["answer", "--session", S1, "--gate", "g1", "--answer-file", f["a.json"], "--ticket-sha256", "0".repeat(64)],
    ["spawn", "--spec-file", f["spec.json"], "--ticket-sha256", sha256Hex(SPEC)],
    ["spawn-send", "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(`${SPEC}\n${BODY}`)],
    ["toggle", S1, "plug1", "--confirm-sha256", "0".repeat(64)],
    ["publish", "--session", S1, "--bundle", "bundle-dir", "--confirm-sha256", "0".repeat(64)],
    ["dispose", "--session", S1, "--confirm-sha256", "0".repeat(64)],
    ["unqueue", "--session", S1, "--pending-id", "p1", "--confirm-sha256", "0".repeat(64)],
    ["mark-read", "--session", S1, "--confirm-sha256", "0".repeat(64)],
    ["draft", "--session", S1, "--clear", "--confirm-sha256", "0".repeat(64)],
    ["dispose-chat", "--session", S1, "--confirm-sha256", "0".repeat(64)],
    ["reorder", "--session", S1, "--order", "a,b", "--confirm-sha256", "0".repeat(64)],
    ["exec", "hello?", "--ticket-sha256", sha256Hex("exec")],
    ["files", "delete", "--uri", "file:///ws/x", "--confirm-sha256", "0".repeat(64)],
    ["cancel", "--session", S1, "--turn", "turn-1", "--confirm-sha256", "0".repeat(64)],
    ["resume", "--session", S1, "--ticket-sha256", "0".repeat(64)],
  ];
  for (const argv of argvs) {
    const jsonFlag = argv[0] === "watch" ? [] : ["--json"];
    for (const target of [T(), ["--url", URL_(), "--token-file", missingToken]]) {
      const dir = home({ policy: POLICY_OTHER });
      const r = await run(dir, [argv[0], ...target, ...argv.slice(1), ...jsonFlag]);
      if (argv[0] === "watch") {
        assert.equal(r.exitCode, 1); assert.match(r.err, /is not in the target policy/);
        assert.equal(r.fetches, 0); assert.equal(r.conns, 0);
      } else refusedNoIo(r, "not-allowlisted", /is not in the target policy .* refused before any connection/);
      assert.doesNotMatch(r.err, /no-such-token-file|No stored sign-in/, argv[0]);
      const e = outcome(dir)!;
      assert.equal(e.command, argv[0]); assert.equal(e.result, "refused"); assert.equal(e.certainty, "verified");
      assert.equal(e.host, target[0] === "--tunnel" ? TUNNEL_SCOPE : NURL());
    }
  }
});

test("policy: no target named → refused before discovery (reads included); health is scoped to the policy; malformed policy fails closed", async () => {
  for (const argv of [["probe"], ["models"], ["agents"], ["enrich"], ["sync", "--dry-run"]]) {
    const dir = home({ tokens: true, policy: POLICY_OURS() });
    refusedNoIo(await run(dir, [...argv, "--json"]), "usage", /a target policy is in force .* name the target with --tunnel or --url/);
  }
  // Supersedes the earlier outright refusal of health under a policy: health
  // now probes ONLY the policy's targets (its tunnels, and its urls as rigs)
  // and is no longer refused or logged. Full coverage: test/health.test.ts.
  const dir = home({ tokens: true, policy: POLICY_OURS() });
  extraTunnels = [{ ...tunnelRec("unlisted-tunnel", "unlisted-box") }];
  const h = await run(dir, ["health", "--json", "--token-file", TOKEN_FILE]);
  assert.equal(h.exitCode, undefined, h.err);
  const hv = jsonOf(h) as { hosts: { tunnelId?: string; state: string }[]; rigs: { url: string; ok: boolean; auth: string }[] };
  assert.deepEqual(hv.hosts.map((x) => [x.tunnelId, x.state]), [[TUNNEL, "online"]]);
  assert.deepEqual(hv.rigs.map((x) => [x.url, x.ok, x.auth]), [[NURL(), true, "bearer"]]);
  assert.ok(!h.out.includes("unlisted") && !h.err.includes("unlisted"), "unlisted account tunnel never printed");
  assert.equal(outcome(dir), undefined, "a successful health run is not logged");
  const bad = home({ tokens: true, policy: "{oops" });
  refusedNoIo(await run(bad, ["probe", ...T(), "--json"]), "not-allowlisted", /is malformed/);
});

test("policy: listed targets work in both modes (tunnel by the selector as typed, direct by normalized URL)", async () => {
  const dir = home({ tokens: true, policy: POLICY_OURS() });
  const a = await run(dir, ["probe", ...T(), "--json"]);
  assert.equal(a.exitCode, undefined, a.err); assert.equal(jsonOf(a).sessionCount, 1);
  const b = await run(dir, ["probe", "--url", `${URL_()}/`, "--token-file", TOKEN_FILE, "--json"]);
  assert.equal(b.exitCode, undefined, b.err); assert.equal(jsonOf(b).host, URL_());
  // A name listed instead of the id matches only when typed as that name.
  const byName = home({ tokens: true, policy: { targets: [{ tunnel: TUNNEL_NAME }] } });
  assert.equal((await run(byName, ["probe", "--tunnel", TUNNEL_NAME, "--json"])).exitCode, undefined);
  refusedNoIo(await run(byName, ["probe", ...T(), "--json"]), "not-allowlisted");
  // Successful reads are not logged.
  assert.deepEqual(logOf(dir), []);
});

test("policy: a selector matching more than one tunnel (id of one, name of another) is refused before connecting", async () => {
  const dir = home({ tokens: true, policy: { targets: [{ tunnel: TUNNEL }] } });
  extraTunnels = [tunnelRec("zz-other-id", TUNNEL)];
  const r = await run(dir, ["probe", ...T(), "--json"]);
  assert.equal(r.exitCode, 1); assert.equal(jsonOf(r).error, "not-allowlisted");
  assert.match(r.err, /matches 2 tunnels/); assert.equal(r.conns, 0);
  // Without a policy the long-standing first-match pick is unchanged.
  extraTunnels = [tunnelRec("zz-other-id", TUNNEL)];
  assert.equal((await run(home({ tokens: true }), ["probe", ...T(), "--json"])).exitCode, undefined);
});

test("no policy file: behaviour unchanged — any target, default-host discovery for reads", async () => {
  const dir = home({ tokens: true });
  const r = await run(dir, ["probe", "--json"]);
  assert.equal(r.exitCode, undefined, r.err); assert.ok(r.fetches > 0, "discovery used");
  assert.equal(jsonOf(r).tunnelId, TUNNEL);
  assert.equal((await run(dir, ["models", "--json"])).exitCode, undefined);
});

// ---- property 2: explicit target for mutations ----

test("mutations without --tunnel/--url are refused even when discovery would resolve a host; reads without a target unchanged", async () => {
  const f = tmpFiles({ "text.md": BODY, "spec.json": SPEC, "a.json": "{}" });
  const cases: string[][] = [
    ["send", "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(BODY)],
    ["prompt", "--session", S1, "--text-file", f["text.md"], "--confirm-sha256", sha256Hex(BODY)],
    ["archive", "--session", S1, "--confirm-sha256", "0".repeat(64)],
    ["answer", "--session", S1, "--gate", "g1", "--answer-file", f["a.json"], "--ticket-sha256", "0".repeat(64)],
    ["steer", "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(BODY)],
    ["spawn", "--spec-file", f["spec.json"], "--ticket-sha256", sha256Hex(SPEC)],
    ["spawn-send", "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(`${SPEC}\n${BODY}`)],
    ["toggle", S1, "plug1", "--confirm-sha256", "0".repeat(64)],
    ["publish", "--session", S1, "--bundle", "bundle-dir", "--confirm-sha256", "0".repeat(64)],
    ["dispose", "--session", S1, "--confirm-sha256", "0".repeat(64)],
    ["unqueue", "--session", S1, "--pending-id", "p1", "--confirm-sha256", "0".repeat(64)],
    ["mark-read", "--session", S1, "--confirm-sha256", "0".repeat(64)],
    ["draft", "--session", S1, "--clear", "--confirm-sha256", "0".repeat(64)],
    ["dispose-chat", "--session", S1, "--confirm-sha256", "0".repeat(64)],
    ["reorder", "--session", S1, "--order", "a,b", "--confirm-sha256", "0".repeat(64)],
    ["exec", "hello?", "--ticket-sha256", sha256Hex("exec")],
    ["files", "delete", "--uri", "file:///ws/x", "--confirm-sha256", "0".repeat(64)],
    ["cancel", "--session", S1, "--turn", "turn-1", "--confirm-sha256", "0".repeat(64)],
    ["resume", "--session", S1, "--ticket-sha256", "0".repeat(64)],
  ];
  assert.deepEqual(new Set(cases.map((c) => c[0])), MUTATING_COMMANDS);
  for (const argv of cases) {
    const dir = home({ tokens: true, allow: [S1] }); // discovery would find the online fake tunnel
    for (const dry of [[], ["--dry-run"]]) {
      if (argv[0] === "prompt" && dry.length) continue; // --dry-run and --confirm-sha256 are exclusive
      if (argv[0] === "archive" && dry.length) continue;
      const r = await run(dir, [...argv, ...dry, "--json"]);
      refusedNoIo(r, "usage");
      assert.equal(existsSync(join(dir, ".write-enabled")), false);
    }
    assert.equal(outcome(dir)?.result, "refused");
  }
  // The resolveHost backstop names the rule if a command's own check is bypassed.
  assert.throws(() => assertExplicitTarget("send", { kind: "tunnel", sel: undefined }), /requires an explicit target/);
  assert.doesNotThrow(() => assertExplicitTarget("probe", { kind: "tunnel", sel: undefined }));
});

// ---- property 3: the read-only latch ----

test("latch: every live mutating command is refused pre-gate (no gate files, no I/O); the refusal is logged", async () => {
  const f = tmpFiles({ "text.md": BODY, "spec.json": SPEC, "a.json": JSON.stringify({ approve: true }) });
  // Each case carries a VALID keyed ticket for its own state dir, so the
  // latch — not a ticket failure — is what refuses it.
  const cases: ((dir: string) => string[])[] = [
    (dir) => ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", mintSendTicket(dir, NURL())],
    (dir) => ["prompt", ...D(), "--session", S1, "--text-file", f["text.md"], "--confirm-sha256", mintTicket(dir, "prompt", BODY)],
    (dir) => ["archive", ...D(), "--session", S1, "--confirm-sha256", mintArchiveTicket(dir, S1, true)],
    (dir) => ["answer", ...D(), "--session", S1, "--gate", "g1", "--answer-file", f["a.json"], "--ticket-sha256", mintAnswerTicket(dir, NURL(), S1, "g1", JSON.stringify({ approve: true }))],
    (dir) => ["spawn", ...T(), "--spec-file", f["spec.json"], "--ticket-sha256", mintTicket(dir, "spawn", SPEC)],
    (dir) => ["spawn-send", ...T(), "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", mintTicket(dir, "spawn-send", `${SPEC}\n${BODY}`)],
    (dir) => ["toggle", ...D(), S1, "plug1", "--confirm-sha256", mintToggleTicket(dir, { v: 1, command: "toggle", hostScope: NURL(), sessionUri: S1, customizationId: "plug1", enabled: true })],
    (dir) => ["publish", ...D(), "--session", S1, "--bundle", "bundle-dir", "--confirm-sha256", mintPublishTicket(dir, { v: 1, command: "publish", hostScope: NURL(), sessionUri: S1, bundleUri: "ahp-devtunnel-cli://bundle/x", bundleName: "x", nonce: "0".repeat(64), enabled: true, holdMs: 0 })],
    (dir) => ["dispose", ...D(), "--session", S1, "--confirm-sha256", mintDisposeTicket(dir, { v: 1, command: "dispose", hostScope: NURL(), sessionUri: S1, force: false })],
    (dir) => ["unqueue", ...D(), "--session", S1, "--pending-id", "p1", "--confirm-sha256", mintUnqueueTicket(dir, { v: 1, command: "unqueue", hostScope: NURL(), sessionUri: S1, pendingId: "p1", kind: "queued" })],
    (dir) => ["mark-read", ...D(), "--session", S1, "--confirm-sha256", mintMarkReadTicket(dir, { v: 1, command: "mark-read", hostScope: NURL(), sessionUri: S1, isRead: true })],
    (dir) => ["draft", ...D(), "--session", S1, "--clear", "--confirm-sha256", mintDraftTicket(dir, { v: 1, command: "draft", hostScope: NURL(), sessionUri: S1, textSha256: null, clear: true })],
    (dir) => ["dispose-chat", ...D(), "--session", S1, "--chat", "ahp-chat:/c1", "--confirm-sha256", mintDisposeChatTicket(dir, { v: 1, command: "dispose-chat", hostScope: NURL(), sessionUri: S1, chatUri: "ahp-chat:/c1", force: false })],
    (dir) => ["reorder", ...D(), "--session", S1, "--order", "a,b", "--confirm-sha256", mintReorderTicket(dir, { v: 1, command: "reorder", hostScope: NURL(), sessionUri: S1, order: ["a", "b"] })],
    (dir) => ["exec", ...D(), "hello?", "--ticket-sha256", mintTicket(dir, "spawn-send", "{}\nhello?")],
    (dir) => ["files", "delete", ...D(), "--uri", "file:///ws/x", "--confirm-sha256", mintFilesTicket(dir, { v: 1, command: "files", operation: "delete", hostScope: NURL(), uri: "file:///ws/x", source: null, destination: null, contentSha256: null, bytes: null, encoding: null, mode: null, createOnly: null, ifMatch: null, failIfExists: null, recursive: false })],
    (dir) => ["cancel", ...D(), "--session", S1, "--turn", "turn-1", "--confirm-sha256", mintCancelTicket(dir, { v: 1, command: "cancel", hostScope: NURL(), sessionUri: S1, turnId: "turn-1" })],
    (dir) => ["resume", ...D(), "--session", S1, "--ticket-sha256", mintResumeTicket(dir, { v: 1, command: "resume", hostScope: NURL(), sessionUri: S1, turnId: "turn-1" })],
  ];
  for (const mk of cases) {
    const dir = home({ tokens: true, readOnly: true, allow: [S1] });
    const argv = mk(dir);
    const before = readFileSync(join(dir, ".write-sessions"), "utf8");
    const r = await run(dir, [...argv, "--json"]);
    refusedNoIo(r, "gate-disabled", /read-only latch is set/);
    assert.equal(existsSync(join(dir, ".write-enabled")), false, `${argv[0]}: no flag raised`);
    assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), before, `${argv[0]}: allowlist untouched`);
    const e = outcome(dir)!;
    assert.equal(e.command, argv[0]); assert.equal(e.result, "refused");
  }
  // prompt/archive use a pre-raised .write-enabled: the latch still wins, and the flag is left as found.
  for (const mk of [cases[1], cases[2]]) {
    const dir = home({ readOnly: true, allow: [S1] });
    writeFileSync(join(dir, ".write-enabled"), "", { mode: 0o600 });
    refusedNoIo(await run(dir, [...mk(dir), "--json"]), "gate-disabled", /read-only latch is set/);
    assert.equal(existsSync(join(dir, ".write-enabled")), true);
  }
});

test("latch: reads and dry-runs are unaffected; latch removed → the same live send works", async () => {
  const dir = home({ tokens: true, readOnly: true });
  for (const argv of [["probe", ...D()], ["read", ...D(), "--session", S1], ["gates", ...D(), "--session", S1], ["models", ...T()]]) {
    const r = await run(dir, [...argv, "--json"]);
    assert.equal(r.exitCode, undefined, `${argv[0]}: ${r.err}`);
  }
  const f = tmpFiles({ "text.md": BODY });
  const dry = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--dry-run", "--json"]);
  assert.equal(dry.exitCode, undefined, dry.err); assert.equal(dry.writes, 0);
  rmSync(join(dir, READ_ONLY_FILE));
  const live = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", jsonOf(dry).ticket as string, "--json"]);
  assert.equal(live.exitCode, undefined, live.err); assert.equal(live.writes, 1);
});

test("latch: the gate helpers and loadWriteGate refuse on their own (backstop for any caller)", async () => {
  const dir = home({ readOnly: true });
  writeFileSync(join(dir, ".write-enabled"), "");
  assert.equal(loadWriteGate(dir).gate.enabled, false, "a latched dir never yields an enabled gate");
  rmSync(join(dir, ".write-enabled"));
  let ran = false;
  await assert.rejects(withWriteFlag(dir, async () => { ran = true; }), (e: unknown) => e instanceof GateFilesError && /read-only latch/.test((e as Error).message));
  await assert.rejects(withWriteGateFiles(dir, S1, async () => { ran = true; }), GateFilesError);
  assert.equal(ran, false); assert.equal(existsSync(join(dir, ".write-enabled")), false); assert.equal(existsSync(join(dir, ".write-sessions")), false);
  rmSync(join(dir, READ_ONLY_FILE));
  assert.equal(await withWriteFlag(dir, async () => "ok"), "ok");
});

// ---- property 4: host-bound tickets ----

test("tickets under a policy: send without --confirm-sha256 or with a wrong-scope ticket is refused pre-dispatch; the right one passes", async () => {
  const f = tmpFiles({ "text.md": BODY });
  const dir = home({ policy: POLICY_OURS() });
  const base = ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", await dryMintSend(dir, D(), f["text.md"])];
  refusedNoIo(await run(dir, [...base, "--json"]), "usage", /requires --confirm-sha256/);
  // Same command + payload, but bound to another host (tunnel scope, other URL), or another command.
  for (const wrong of [
    mintHostBound(dir, TUNNEL_SCOPE, { command: "send", sessionUri: S1, text: BODY }),
    mintHostBound(dir, "wss://other-host.example:9443/", { command: "send", sessionUri: S1, text: BODY }),
    mintHostBound(dir, NURL(), { command: "send", sessionUri: "ahp-session:/other", text: BODY }),
    mintHostBound(dir, NURL(), { command: "spawn-send", spec: {}, text: BODY }),
  ]) {
    refusedNoIo(await run(dir, [...base, "--confirm-sha256", wrong, "--json"]), "sha-mismatch", /host-bound ticket: ticket mismatch/);
  }
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
  // --dry-run mints the host-bound ticket (and needs no confirm).
  const dry = await run(dir, [...base, "--dry-run", "--json"]);
  assert.equal(dry.exitCode, undefined, dry.err);
  const good = jsonOf(dry).confirmSha256 as string;
  assert.match(good, /^v1\./); assert.equal(jsonOf(dry).hostScope, NURL());
  const ok = await run(dir, [...base, "--confirm-sha256", good, "--json"]);
  assert.equal(ok.exitCode, undefined, ok.err); assert.equal(ok.writes, 1);
  assert.equal(outcome(dir)?.ticket, good);
});

test("tickets under a policy: host declarations on entries do not disturb other commands (send passes unchanged)", async () => {
  const f = tmpFiles({ "text.md": BODY });
  const dir = home({ policy: { targets: [{ tunnel: TUNNEL, host: { label: "mac-spike", class: "mac" } }, { url: URL_(), host: { label: "loop-box", class: "linux" } }] } });
  const base = ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", await dryMintSend(dir, D(), f["text.md"])];
  const good = mintHostBound(dir, NURL(), { command: "send", sessionUri: S1, text: BODY });
  const ok = await run(dir, [...base, "--confirm-sha256", good, "--json"]);
  assert.equal(ok.exitCode, undefined, ok.err); assert.equal(ok.writes, 1);
});

test("tickets under a policy: spawn and spawn-send need the host-bound ticket; dry-run prints it before connecting", async () => {
  const f = tmpFiles({ "text.md": BODY, "spec.json": SPEC });
  const dir = home({ tokens: true, policy: POLICY_OURS() });
  const spawn = ["spawn", ...T(), "--spec-file", f["spec.json"], "--ticket-sha256", mintTicket(dir, "spawn", SPEC)];
  const ss = ["spawn-send", ...T(), "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", mintTicket(dir, "spawn-send", `${SPEC}\n${BODY}`)];
  refusedNoIo(await run(dir, [...spawn, "--json"]), "usage", /requires --confirm-sha256/);
  refusedNoIo(await run(dir, [...ss, "--json"]), "usage", /requires --confirm-sha256/);
  refusedNoIo(await run(dir, [...spawn, "--confirm-sha256", mintHostBound(dir, NURL(), { command: "spawn", spec: SPEC_OBJ }), "--json"]), "sha-mismatch");
  refusedNoIo(await run(dir, [...ss, "--confirm-sha256", mintHostBound(dir, TUNNEL_SCOPE, { command: "spawn", spec: SPEC_OBJ }), "--json"]), "sha-mismatch");
  // Dry-run against an unreachable listed host: the ticket is printed before the connection fails.
  const deadUrl = "ws://127.0.0.1:1";
  const dead = home({ policy: { targets: [{ url: deadUrl }] } });
  const r = await run(dead, ["spawn", "--url", deadUrl, "--token-file", TOKEN_FILE, "--spec-file", f["spec.json"], "--dry-run"]);
  assert.equal(r.exitCode, 1);
  assert.match(r.out, /^host-bound ticket: hostScope=ws:\/\/127\.0\.0\.1:1\/ confirmSha256=v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/m);
  // The right ticket creates the session.
  const good = mintHostBound(dir, TUNNEL_SCOPE, { command: "spawn", spec: SPEC_OBJ });
  const ok = await run(dir, [...spawn, "--confirm-sha256", good, "--json"]);
  assert.equal(ok.exitCode, undefined, ok.err); assert.equal(ok.writes, 1);
  const e = outcome(dir)!;
  assert.equal(e.result, "ok"); assert.equal(e.certainty, "verified"); assert.equal(e.ticket, good);
  assert.match(String(e.session), /^ahp-session:\//);
});

test("tickets under a policy: archive's ticket becomes host-bound; live prompt is refused (use send)", async () => {
  const dir = home({ allow: [S1], policy: POLICY_OURS() });
  writeFileSync(join(dir, ".write-enabled"), "", { mode: 0o600 });
  // A plain-domain archive ticket does not verify under a policy (the
  // ticket must be host-bound there).
  const wrongDomain = await run(dir, ["archive", ...D(), "--session", S1, "--confirm-sha256", mintArchiveTicket(dir, S1, true), "--json"]);
  refusedNoIo(wrongDomain, "sha-mismatch", /archive ticket: ticket mismatch/);
  const dry = await run(dir, ["archive", ...D(), "--session", S1, "--dry-run", "--json"]);
  const bound = jsonOf(dry).ticketSha256 as string;
  assert.match(bound, /^v1\./); assert.equal(jsonOf(dry).hostScope, NURL());
  const ok = await run(dir, ["archive", ...D(), "--session", S1, "--confirm-sha256", bound, "--json"]);
  assert.equal(ok.exitCode, undefined, ok.err); assert.equal(ok.writes, 1);
  assert.deepEqual([outcome(dir)?.result, outcome(dir)?.certainty, outcome(dir)?.ticket], ["ok", "verified", bound]);
  const f = tmpFiles({ "text.md": BODY });
  refusedNoIo(await run(dir, ["prompt", ...D(), "--session", S1, "--text-file", f["text.md"], "--confirm-sha256", sha256Hex(BODY), "--json"]), "usage", /use send with --confirm-sha256/);
  assert.equal((await run(dir, ["prompt", ...D(), "--session", S1, "--text-file", f["text.md"], "--dry-run", "--json"])).exitCode, undefined);
});

test("tickets without a policy: --confirm-sha256 stays optional; when given it must match", async () => {
  const f = tmpFiles({ "text.md": BODY });
  const dir = home();
  const plain = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", await dryMintSend(dir, D(), f["text.md"]), "--json"]);
  assert.equal(plain.exitCode, undefined, plain.err); assert.equal(plain.writes, 1);
  refusedNoIo(await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", await dryMintSend(dir, D(), f["text.md"]), "--confirm-sha256", "0".repeat(64), "--json"]), "sha-mismatch");
  const good = mintHostBound(dir, NURL(), { command: "send", sessionUri: S1, text: BODY });
  assert.equal((await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", await dryMintSend(dir, D(), f["text.md"]), "--confirm-sha256", good, "--json"])).writes, 1);
  // archive without a policy: the dry-run mints a keyed ticket in the
  // plain archive domain (no hostScope fact).
  const adir = home({ allow: [S1] });
  const dry = await run(adir, ["archive", ...D(), "--session", S1, "--dry-run", "--json"]);
  assert.match(jsonOf(dry).ticketSha256 as string, /^v1\./); assert.equal("hostScope" in jsonOf(dry), false);
});

// ---- property 5: the legacy .disconnected kill switch ----

test("disconnect: per-client state dirs are independent; the switch is target-agnostic within a dir", async () => {
  const a = home(); const b = home();
  assert.equal((await run(a, ["disconnect"])).exitCode, undefined);
  const ra = await run(a, ["probe", ...D(), "--json"]);
  assert.equal(jsonOf(ra).error, "disconnected"); assert.equal(ra.conns, 0);
  const rb = await run(b, ["probe", ...D(), "--json"]);
  assert.equal(rb.exitCode, undefined, rb.err);
  // A flag whose contents name some other target still blocks every target in that dir.
  writeFileSync(join(a, ".disconnected"), `${OTHER_URL}\n`);
  for (const target of [D(), T()]) {
    const r = await run(a, ["probe", ...target, "--json"]);
    assert.equal(jsonOf(r).error, "disconnected"); assert.equal(r.conns + r.fetches, 0);
  }
});

test("disconnect: the default (shared) state dir is one switch for every client and target", async () => {
  const xdg = mkdtempSync(join(ROOT_TMP, "xdg-"));
  const env = { XDG_DATA_HOME: xdg };
  assert.equal((await run(undefined, ["disconnect"], env)).exitCode, undefined);
  assert.equal(isDisconnected(undefined, { env: { XDG_DATA_HOME: xdg } }), true);
  for (const target of [D(), ["--url", OTHER_URL, "--token-file", TOKEN_FILE], T()]) {
    const r = await run(undefined, ["probe", ...target, "--json"], env);
    assert.equal(jsonOf(r).error, "disconnected", JSON.stringify(target)); assert.equal(r.conns + r.fetches, 0);
  }
  // A wrapper-selected per-client dir is not affected by the shared default dir's flag.
  const client = home();
  assert.equal((await run(client, ["probe", ...D(), "--json"], env)).exitCode, undefined);
  assert.equal((await run(undefined, ["connect"], env)).exitCode, undefined);
});

// ---- intent + outcome log ----

test("log: entry shape for a verified live send (intent + outcome pair), file mode 0600", async () => {
  const f = tmpFiles({ "text.md": BODY });
  const dir = home();
  const flags = ["--mode", "immediate", "--model", "m-fast", "--effort", "high", "--expect-title", TITLE];
  const ticket = await dryMintSend(dir, D(), f["text.md"], flags);
  const r = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", ticket, ...flags, "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const [intent, done] = logOf(dir);
  assert.deepEqual(Object.keys(done).sort(), ["attempt", "certainty", "command", "host", "params", "phase", "result", "session", "ticket", "ts"]);
  assert.equal(intent.phase, "intent"); assert.equal(intent.result, null); assert.equal(intent.certainty, "UNKNOWN");
  assert.equal(intent.attempt, done.attempt);
  assert.deepEqual({ ...done, ts: "", attempt: "" }, {
    ts: "", attempt: "", command: "send", host: NURL(), session: S1, ticket, phase: "outcome", result: "ok", certainty: "verified",
    params: { mode: "immediate", model: "m-fast", effort: "high", agent: null, expectTitle: TITLE, attachSha256: null },
  });
  assert.ok(!Number.isNaN(Date.parse(done.ts)));
  assert.equal(statSync(join(dir, ACTION_LOG_FILE)).mode & 0o777, 0o600);
  // Dry-runs and reads are not mutation attempts: nothing appended.
  await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--dry-run"]);
  await run(dir, ["probe", ...D()]);
  assert.equal(logOf(dir).length, 2);
});

test("log: append-only across runs; a pre-existing wider-mode log is tightened to 0600, never widened", async () => {
  const f = tmpFiles({ "text.md": BODY });
  const dir = home();
  const p = join(dir, ACTION_LOG_FILE);
  writeFileSync(p, ""); chmodSync(p, 0o644);
  await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", "0".repeat(64)]);
  const first = readFileSync(p, "utf8");
  assert.equal(statSync(p).mode & 0o777, 0o600);
  await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", await dryMintSend(dir, D(), f["text.md"])]);
  await run(dir, ["spawn", ...D(), "--spec-file", tmpFiles({ "s.json": SPEC })["s.json"], "--ticket-sha256", mintTicket(dir, "spawn", SPEC)]);
  const after = readFileSync(p, "utf8");
  assert.ok(after.startsWith(first), "earlier lines untouched");
  const entries = logOf(dir);
  assert.deepEqual(entries.map((e) => `${e.command}:${e.phase}:${e.result}`), ["send:outcome:refused", "send:intent:null", "send:outcome:ok", "spawn:intent:null", "spawn:outcome:ok"]);
  assert.equal(entries[0].certainty, "verified"); // refused before dispatch: nothing reached the host
});

test("log: UNKNOWN on a post-dispatch verify timeout and on a connection lost mid-command; reported when accepted but not read back", async () => {
  const f = tmpFiles({ "text.md": BODY, "spec.json": SPEC });
  const dir = home();
  const sendTicket = await dryMintSend(dir, D(), f["text.md"]);
  host.blackHole = true;
  const r = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sendTicket, "--json"]);
  assert.equal(r.writes, 1); assert.equal(jsonOf(r).error, "timeout");
  let [intent, done] = logOf(dir).slice(-2);
  assert.equal(intent.phase, "intent"); assert.equal(done.attempt, intent.attempt);
  assert.equal(done.result, "error"); assert.equal(done.certainty, "UNKNOWN");

  host.dropOnCreate = true;
  const lost = await run(dir, ["spawn", ...D(), "--spec-file", f["spec.json"], "--ticket-sha256", mintTicket(dir, "spawn", SPEC), "--json"]);
  assert.equal(lost.exitCode, 1); assert.equal(lost.writes, 1);
  [intent, done] = logOf(dir).slice(-2);
  assert.equal(intent.command, "spawn"); assert.equal(intent.phase, "intent");
  assert.equal(done.result, "error"); assert.equal(done.certainty, "UNKNOWN"); assert.equal(done.session, intent.session);

  host.noSnapshotAfterCreate = true;
  const rep = await run(dir, ["spawn", ...D(), "--spec-file", f["spec.json"], "--ticket-sha256", mintTicket(dir, "spawn", SPEC), "--json"]);
  assert.equal(rep.exitCode, 1);
  done = logOf(dir).at(-1)!;
  assert.equal(done.result, "error"); assert.equal(done.certainty, "reported");
});

test("folder read-back: spawn and spawn-send pass when the record carries the spec's workingDirectories", async () => {
  const f = tmpFiles({ "text.md": BODY, "spec.json": SPEC });
  const dir = home();
  const sp = await run(dir, ["spawn", ...D(), "--spec-file", f["spec.json"], "--ticket-sha256", mintTicket(dir, "spawn", SPEC), "--json"]);
  assert.equal(sp.exitCode, undefined, sp.err);
  // This host serves no created chat, so spawn-send ends later; what
  // matters is that it got past the read-back and created its chat.
  const ss = await run(dir, ["spawn-send", ...D(), "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", mintTicket(dir, "spawn-send", `${SPEC}\n${BODY}`), "--json"]);
  assert.ok(ss.frames.some((x) => x.method === "createChat"), ss.err);
  assert.doesNotMatch(ss.err, /does not carry the spec's workingDirectories/);
});

test("folder read-back: a dropped folder stops spawn and spawn-send with an error naming the created session; no chat, no turn", async () => {
  const f = tmpFiles({ "text.md": BODY, "spec.json": SPEC });
  for (const command of ["spawn", "spawn-send"] as const) {
    const dir = home();
    const args = command === "spawn"
      ? ["--ticket-sha256", mintTicket(dir, "spawn", SPEC)]
      : ["--text-file", f["text.md"], "--ticket-sha256", mintTicket(dir, "spawn-send", `${SPEC}\n${BODY}`)];
    host.dropFolders = true;
    const r = await run(dir, [command, ...D(), "--spec-file", f["spec.json"], ...args, "--json"]);
    assert.equal(r.exitCode, 1, command);
    const session = r.frames.find((x) => x.method === "createSession")!.channel;
    const v = jsonOf(r);
    assert.equal(v.error, "host-error", command); assert.equal(v.session, session, command);
    assert.deepEqual(v.workingDirectories, { requested: SPEC_OBJ.workingDirectories, recorded: [] });
    for (const text of [r.err, String(v.message)]) {
      assert.ok(text.includes(session), `${command}: the error names the created session`);
      assert.match(text, /WAS CREATED but its record does not carry the spec's workingDirectories/);
    }
    assert.equal(/first turn was NOT sent/.test(r.err), command === "spawn-send");
    assert.equal(r.writes, 1, `${command}: only createSession reached the host`);
    const e = outcome(dir)!;
    assert.equal(e.result, "error"); assert.equal(e.certainty, "verified"); assert.equal(e.session, session);
  }
});

test("log: an intent line is on disk before the outcome is known (a run killed mid-dispatch still leaves its record)", async () => {
  const dir = home();
  const a = new ActionAttempt("send", () => dir, () => {});
  a.host = NURL(); a.session = S1;
  a.intent();
  const lines = logOf(dir);
  assert.equal(lines.length, 1); assert.equal(lines[0].phase, "intent"); assert.equal(lines[0].certainty, "UNKNOWN");
  a.finish("ok");
  assert.equal(logOf(dir).at(-1)!.certainty, "UNKNOWN", "dispatched without read-back stays UNKNOWN even on ok");
  // A second write in the same attempt (spawn-send's first turn after an accepted create) resets to UNKNOWN.
  const b = new ActionAttempt("spawn-send", () => dir, () => {});
  b.intent(); b.accepted(); b.dispatchAgain(); b.finish("error");
  assert.equal(logOf(dir).at(-1)!.certainty, "UNKNOWN");
  const c = new ActionAttempt("spawn-send", () => dir, () => {});
  c.intent(); c.accepted(); c.dispatchAgain(); c.verified(); c.finish("ok");
  assert.equal(logOf(dir).at(-1)!.certainty, "verified");
});

test("log: no body text, file contents, or token material in a produced log", async () => {
  const f = tmpFiles({ "text.md": BODY, "spec.json": SPEC, "att.md": "ATTACH-MARKER-5530 body\n" });
  const dir = home({ tokens: true, allow: [S1] });
  const attachFlags = ["--attach-file", f["att.md"], "--attach-sha256", sha256Hex("ATTACH-MARKER-5530 body\n")];
  await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", await dryMintSend(dir, D(), f["text.md"], attachFlags), ...attachFlags, "--json"]);
  await run(dir, ["spawn", ...T(), "--spec-file", f["spec.json"], "--ticket-sha256", mintTicket(dir, "spawn", SPEC), "--json"]);
  await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", "1".repeat(64), "--json"]);
  writeFileSync(join(dir, READ_ONLY_FILE), "");
  await run(dir, ["spawn-send", ...T(), "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(`${SPEC}\n${BODY}`), "--json"]);
  const raw = readFileSync(join(dir, ACTION_LOG_FILE), "utf8");
  assert.ok(raw.split("\n").filter(Boolean).length >= 6, raw);
  for (const needle of ["BODY-MARKER", "SPEC-MARKER", "ATTACH-MARKER", TOKEN, "fake-access", "fake-connect", "Bearer", "copilotcli"]) {
    assert.equal(raw.includes(needle), false, `log contains ${needle}`);
  }
});

test("log: a failed log write never fails the mutation; a failed REFUSAL write warns loudly", async () => {
  const f = tmpFiles({ "text.md": BODY });
  const dir = home();
  const ticket = await dryMintSend(dir, D(), f["text.md"]);
  mkdirSync(join(dir, ACTION_LOG_FILE)); // the log path is a directory: every append fails
  const ok = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", ticket, "--json"]);
  assert.equal(ok.exitCode, undefined, ok.err); assert.equal(ok.writes, 1);
  assert.match(ok.err, /warning: action log write failed .* send intent is not recorded/);
  assert.match(ok.err, /warning: action log write failed .* send outcome is not recorded/);
  writeFileSync(join(dir, READ_ONLY_FILE), "");
  const refused = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(BODY), "--json"]);
  assert.equal(jsonOf(refused).error, "gate-disabled", "the refusal stands");
  assert.match(refused.err, /WARNING: ACTION LOG WRITE FAILED for a REFUSAL of send/);
});

// ---- re-review required edits (2026-12-10) ----

test("disconnect: a legacy package-root flag neither stops nor is removed by a home-pinned client dir", () => {
  const legacy = mkdtempSync(join(ROOT_TMP, "legacy-"));
  writeFileSync(join(legacy, ".disconnected"), "disconnected at an earlier install\n");
  const pinned = { env: { AHP_DEVTUNNEL_HOME: home() }, legacyDir: legacy };
  assert.equal(isDisconnected(undefined, pinned), false);
  setConnected(undefined, pinned);
  assert.equal(existsSync(join(legacy, ".disconnected")), true);
  // Unpinned, the same legacy flag still fails closed (unchanged behaviour).
  assert.equal(isDisconnected(undefined, { env: {}, legacyDir: legacy }), true);
  // …and an unpinned connect still clears it.
  setConnected(undefined, { env: {}, legacyDir: legacy, home: mkdtempSync(join(ROOT_TMP, "home-")) });
  assert.equal(existsSync(join(legacy, ".disconnected")), false);
});

test("log: under a policy, an unrecordable intent refuses the mutation before dispatch (fail closed)", async () => {
  const f = tmpFiles({ "text.md": BODY });
  const baseFor = async (dir: string): Promise<string[]> => ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", await dryMintSend(dir, D(), f["text.md"]), "--confirm-sha256", mintHostBound(dir, NURL(), { command: "send", sessionUri: S1, text: BODY }), "--json"];
  // Log path is a directory: the intent append fails (EISDIR).
  const dirA = home({ allow: [S1], policy: POLICY_OURS() });
  const baseA = await baseFor(dirA);
  mkdirSync(join(dirA, ACTION_LOG_FILE));
  const ra = await run(dirA, baseA);
  assert.equal(jsonOf(ra).error, "gate-disabled", ra.err); assert.equal(ra.writes, 0);
  // Log path is a planted symlink: O_NOFOLLOW refuses the append (ELOOP).
  const dirB = home({ allow: [S1], policy: POLICY_OURS() });
  const baseB = await baseFor(dirB);
  symlinkSync(join(dirB, "elsewhere.jsonl"), join(dirB, ACTION_LOG_FILE));
  const rb = await run(dirB, baseB);
  assert.equal(jsonOf(rb).error, "gate-disabled", rb.err); assert.equal(rb.writes, 0);
  // Without a policy the same sabotage stays warn-only: the send proceeds.
  const dirC = home();
  const ticketC = await dryMintSend(dirC, D(), f["text.md"]);
  mkdirSync(join(dirC, ACTION_LOG_FILE));
  const rc = await run(dirC, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", ticketC, "--json"]);
  assert.equal(rc.exitCode, undefined, rc.err); assert.equal(rc.writes, 1);
});

// ---- latch resolution (state-dir selection) + dispatch-time re-check ----

test("latch: latchedDir honours the resolved dir; the legacy latch counts only when unpinned", () => {
  const legacy = mkdtempSync(join(ROOT_TMP, "latch-legacy-"));
  const xdg = mkdtempSync(join(ROOT_TMP, "latch-xdg-"));
  const viaXdg = join(xdg, "ahp-devtunnel-cli");
  const pinned = mkdtempSync(join(ROOT_TMP, "latch-pinned-"));
  // No latch anywhere.
  assert.equal(latchedDir({ env: { XDG_DATA_HOME: xdg }, legacyDir: legacy }), null);
  // Legacy latch only, unpinned → the legacy dir holds (mirrors the kill switch).
  writeFileSync(join(legacy, READ_ONLY_FILE), "");
  assert.equal(latchedDir({ env: { XDG_DATA_HOME: xdg }, legacyDir: legacy }), legacy);
  // Pinned: the legacy latch is invisible — a pinned dir is self-contained.
  assert.equal(latchedDir({ env: { AHP_DEVTUNNEL_HOME: pinned }, legacyDir: legacy }), null);
  // Pinned + latch in the pinned dir → the pinned dir.
  writeFileSync(join(pinned, READ_ONLY_FILE), "");
  assert.equal(latchedDir({ env: { AHP_DEVTUNNEL_HOME: pinned }, legacyDir: legacy }), pinned);
  // Unpinned + latch in the resolved dir → the resolved dir.
  mkdirSync(viaXdg, { recursive: true });
  writeFileSync(join(viaXdg, READ_ONLY_FILE), "");
  assert.equal(latchedDir({ env: { XDG_DATA_HOME: xdg }, legacyDir: legacy }), viaXdg);
});

test("latch: intent() re-checks the latch at dispatch time (check-to-use)", () => {
  const dir = home();
  const a = new ActionAttempt("send", () => dir, () => {}, () => false);
  writeFileSync(join(dir, READ_ONLY_FILE), "");
  assert.throws(() => a.intent(), (e: unknown) => e instanceof EnvelopeRefusal && e.code === "gate-disabled");
  assert.equal(a.stage, "pre", "a latch refusal leaves the attempt undispatched");
  rmSync(join(dir, READ_ONLY_FILE));
  a.intent();
  assert.equal(a.stage, "dispatched");
  // A latch dropped after intent still stops the next dispatch point.
  writeFileSync(join(dir, READ_ONLY_FILE), "");
  assert.throws(() => a.dispatchAgain(), EnvelopeRefusal);
});

test("preflight: a spent primary ticket refuses spawn before the host-bound confirm is consumed", async () => {
  const f = tmpFiles({ "spec.json": SPEC });
  const dir = home();
  const primary = mintTicket(dir, "spawn", SPEC);
  const confirm = mintHostBound(dir, NURL(), { command: "spawn", spec: SPEC_OBJ });
  consumeTicket(dir, primary); // the primary is already spent (a replay)
  const r = await run(dir, ["spawn", ...D(), "--spec-file", f["spec.json"], "--ticket-sha256", primary, "--confirm-sha256", confirm, "--json"]);
  refusedNoIo(r, "sha-mismatch", /already used/);
  // The confirm was checked (verified) but NOT consumed: it still
  // verifies, and consuming it now succeeds — the pair is not
  // half-burned by a primary that refused.
  assert.doesNotThrow(() => verifyTicket(dir, confirm, "host-bound", hostBoundPreimage(NURL(), { command: "spawn", spec: SPEC_OBJ })));
  assert.doesNotThrow(() => consumeTicket(dir, confirm));
});

test("preflight: a spent host-bound confirm refuses spawn before the primary ticket is consumed", async () => {
  const f = tmpFiles({ "spec.json": SPEC });
  const dir = home();
  const primary = mintTicket(dir, "spawn", SPEC);
  const confirm = mintHostBound(dir, NURL(), { command: "spawn", spec: SPEC_OBJ });
  consumeTicket(dir, confirm); // the confirm was spent after its verification (the pair replayed by another run)
  const r = await run(dir, ["spawn", ...D(), "--spec-file", f["spec.json"], "--ticket-sha256", primary, "--confirm-sha256", confirm, "--json"]);
  refusedNoIo(r, "sha-mismatch", /host-bound ticket: ticket already used/);
  // The primary was NOT burned for the dead pair: it still consumes.
  assert.doesNotThrow(() => consumeTicket(dir, primary));
});

test("preflight: a spent host-bound confirm refuses spawn-send before the primary ticket is consumed", async () => {
  const f = tmpFiles({ "spec.json": SPEC, "text.md": BODY });
  const dir = home();
  const primary = mintTicket(dir, "spawn-send", `${SPEC}\n${BODY}`);
  const confirm = mintHostBound(dir, NURL(), { command: "spawn-send", spec: SPEC_OBJ, text: BODY });
  consumeTicket(dir, confirm);
  const r = await run(dir, ["spawn-send", ...D(), "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", primary, "--confirm-sha256", confirm, "--json"]);
  refusedNoIo(r, "sha-mismatch", /host-bound ticket: ticket already used/);
  assert.doesNotThrow(() => consumeTicket(dir, primary));
});

test("latch: intent()'s re-check is resolution-aware (the legacy latch counts when unpinned)", () => {
  const legacy = mkdtempSync(join(ROOT_TMP, "latch-legacy-att-"));
  const xdg = mkdtempSync(join(ROOT_TMP, "latch-xdg-att-"));
  const resolved = join(xdg, "ahp-devtunnel-cli");
  mkdirSync(resolved, { recursive: true });
  writeFileSync(join(legacy, READ_ONLY_FILE), "");
  // Unpinned: the attempt's own dir carries no latch, but the legacy
  // package-root latch applies — the re-check must refuse, exactly as
  // the front door would. (Before the fix, intent() consulted only the
  // attempt's dir and dispatched past a legacy latch dropped late.)
  const a = new ActionAttempt("send", () => resolved, () => {}, () => false, { env: { XDG_DATA_HOME: xdg }, legacyDir: legacy });
  assert.throws(() => a.intent(), (e: unknown) => e instanceof EnvelopeRefusal && e.code === "gate-disabled");
  assert.equal(a.stage, "pre", "a latch refusal leaves the attempt undispatched");
  // Pinned: the legacy latch is invisible — a pinned dir is
  // self-contained, at the re-check just as at the front door.
  const pinned = mkdtempSync(join(ROOT_TMP, "latch-pinned-att-"));
  const b = new ActionAttempt("send", () => pinned, () => {}, () => false, { env: { AHP_DEVTUNNEL_HOME: pinned }, legacyDir: legacy });
  b.intent();
  assert.equal(b.stage, "dispatched");
});
