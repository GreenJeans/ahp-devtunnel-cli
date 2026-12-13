/** Spawn-side build registration: the optional spec `build` block, the
 *  registry record written in the same action as createSession, host-label
 *  derivation precedence, artifact-family refusal before any session, the
 *  `build: null` spawn-ledger entry, spawn-send parity, and the loud
 *  record-write failure.
 *
 *  Fake host: a local WebSocketServer (Bearer auth for direct mode,
 *  X-Tunnel-Authorization for tunnel mode via a stubbed Dev Tunnels REST
 *  fetch), as in safety-envelope.test.ts. Every scenario gets its own state
 *  dir and builds dir. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { main } from "../src/cli.js";
import { sha256Hex } from "../src/prompt.js";
import { mintTicket } from "../src/tickets.js";
import { TOKEN_ENV } from "../src/direct.js";
import { CliError } from "../src/json-output.js";
import { BUILDS_DIR_ENV, HOST_LABEL_ENV, HOST_LABEL_FILE, REGISTRY_LANE, SPAWN_LEDGER_FILE, deriveAhpdHost, hostClassOf, isoLocal, parseBuildBlock } from "../src/build-registry.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-buildreg-"));
delete process.env[TOKEN_ENV];
delete process.env[HOST_LABEL_ENV];
delete process.env[BUILDS_DIR_ENV];

const TOKEN = "buildreg-token-7731";
const TUNNEL = "fake-tunnel-1"; const TUNNEL_NAME = "fake-box";
const created = new Map<string, unknown>();

let wss: WebSocketServer; let port = 0;
let conns = 0;
const frames: { method: string; channel: string }[] = [];
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
      conns++;
      const h = info.req.headers;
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
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; action?: unknown; clientSeq?: number; provider?: string } };
      const ch = f.params?.channel ?? "";
      if (f.method && f.method !== "initialize") frames.push({ method: f.method, channel: ch });
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "subscribe": {
          const state = created.get(ch);
          return reply(f.id, state ? { snapshot: { state, serverSeq: 1 } } : {});
        }
        case "createSession": {
          // A daemon-style session that comes with its default chat.
          const chat = `ahp-chat:/default-${created.size}`;
          created.set(chat, { resource: chat, turns: [] });
          created.set(ch, { resource: ch, provider: f.params?.provider ?? "copilotcli", title: "", status: 1, lifecycle: "ready", activeClients: [], chats: [{ resource: chat }], defaultChat: chat, customizations: [] });
          return reply(f.id, {});
        }
        case "dispatchAction":
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: ch, action: f.params!.action, serverSeq: ++serverSeq, origin: { clientId: "x", clientSeq: f.params!.clientSeq } } }));
          return;
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => { wss.close(); rmSync(ROOT_TMP, { recursive: true, force: true }); });

let fetches = 0;
const tunnelRec = (id: string, name: string) => ({ tunnelId: id, clusterId: "usw2", labels: ["vscode-server-launcher", "protocolv5", name], status: { hostConnectionCount: 1 }, ports: [{ portNumber: 31546 }] });
async function fakeFetch(url: string | URL): Promise<Response> {
  fetches++;
  const u = new URL(String(url));
  const tunnel = tunnelRec(TUNNEL, TUNNEL_NAME);
  if (u.pathname === "/tunnels") return new Response(JSON.stringify({ value: [{ value: [tunnel] }] }), { status: 200 });
  if (u.pathname === `/tunnels/${TUNNEL}`) return new Response(JSON.stringify({ ...tunnel, endpoints: [{ portUriFormat: `http://127.0.0.1:${port}/p{port}` }], accessTokens: { connect: "fake-connect" } }), { status: 200 });
  return new Response("{}", { status: 404 });
}

let n = 0;
function tmpFiles(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(ROOT_TMP, "files-"));
  const paths: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) { paths[k] = join(dir, k); writeFileSync(paths[k], v); }
  return paths;
}
const TOKEN_FILE = tmpFiles({ token: `${TOKEN}\n` }).token;
const D = () => ["--url", `ws://127.0.0.1:${port}`, "--token-file", TOKEN_FILE];
const T = () => ["--tunnel", TUNNEL];
const TARGET_D = () => `ws://127.0.0.1:${port}/`;

/** A fresh state dir (with a tunnel sign-in) + a fresh builds dir. */
function env(o: { hostLabelFile?: string } = {}): { home: string; builds: string } {
  const home = join(ROOT_TMP, `home-${++n}`);
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, ".tokens.json"), JSON.stringify({ access: "fake-access", refresh: null, expiresAt: null }), { mode: 0o600 });
  if (o.hostLabelFile !== undefined) writeFileSync(join(home, HOST_LABEL_FILE), o.hostLabelFile);
  return { home, builds: join(ROOT_TMP, `builds-${n}`) };
}

interface Run { exitCode: number | undefined; out: string; err: string; fetches: number; conns: number; frames: typeof frames; writes: number }
const WRITE_METHODS = new Set(["dispatchAction", "createSession", "createChat"]);
async function run(e: { home: string; builds: string }, argv: string[], extraEnv: Record<string, string | undefined> = {}): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  fetches = 0; const connStart = conns; const frameStart = frames.length;
  mock.method(globalThis, "fetch", fakeFetch);
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const allEnv: Record<string, string | undefined> = { AHP_DEVTUNNEL_HOME: e.home, [BUILDS_DIR_ENV]: e.builds, [HOST_LABEL_ENV]: undefined, ...extraEnv };
  const priorEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(allEnv)) { priorEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try {
    await main(argv);
    const fs = frames.slice(frameStart);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), fetches, conns: conns - connStart, frames: fs, writes: fs.filter((f) => WRITE_METHODS.has(f.method)).length };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const jsonOf = (r: Run) => JSON.parse(r.out) as Record<string, any>;
const ledgerOf = (home: string) => readFileSync(join(home, SPAWN_LEDGER_FILE), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
const recordOf = (builds: string, name: string) => JSON.parse(readFileSync(join(builds, `${name}.json`), "utf8")) as Record<string, any>;

const TEXT = "first turn text\n";
const BUILD = { name: "demo-build", room: "room-1234", artifact: "/home/builder/work/demo-DONE.md", expectedMin: 45, doneCondition: "DONE file exists and tests pass" };
const specOf = (build?: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ provider: "copilotcli", ...extra, ...(build === undefined ? {} : { build }) }, null, 2) + "\n";
function spawnArgs(home: string, target: string[], spec: string, more: string[] = []): string[] {
  const f = tmpFiles({ "spec.json": spec });
  return ["spawn", ...target, "--spec-file", f["spec.json"], "--ticket-sha256", mintTicket(home, "spawn", spec), ...more];
}
function spawnSendArgs(home: string, target: string[], spec: string, more: string[] = []): string[] {
  const f = tmpFiles({ "spec.json": spec, "text.md": TEXT });
  return ["spawn-send", ...target, "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", mintTicket(home, "spawn-send", `${spec}\n${TEXT}`), ...more];
}
/** Refused before any session: no socket, no write frame, no record. */
function refusedNoSession(r: Run, e: { builds: string }, re: RegExp): void {
  assert.equal(r.exitCode, 1, r.err);
  assert.equal(jsonOf(r).error, "usage", r.out);
  assert.match(r.err, re);
  assert.equal(r.conns, 0, "no socket opened");
  assert.equal(r.writes, 0, "no session created");
  assert.equal(existsSync(e.builds) && readdirSync(e.builds).some((f) => f.endsWith(".json")), false, "no record written");
}

// ---- unit ----

test("hostClassOf: exactly 'mac' or a '-mac' suffix is mac-class; all else linux", () => {
  for (const l of ["mac", "MAC", "studio-mac", "build-Mac"]) assert.equal(hostClassOf(l), "mac", l);
  for (const l of ["vm", "mac-mini", "macbook", "fake-box", "machine", ""]) assert.equal(hostClassOf(l), "linux", l);
});

test("deriveAhpdHost precedence: override → tunnel → env → state-dir config → hostname", () => {
  const e = env({ hostLabelFile: "cfg-label\nignored\n" });
  assert.deepEqual(deriveAhpdHost({ override: "mac", tunnelName: "t", stateDir: e.home, env: { [HOST_LABEL_ENV]: "env-l" } }), { label: "mac", source: "override" });
  assert.deepEqual(deriveAhpdHost({ tunnelName: "t", stateDir: e.home, env: { [HOST_LABEL_ENV]: "env-l" } }), { label: "t", source: "tunnel" });
  assert.deepEqual(deriveAhpdHost({ stateDir: e.home, env: { [HOST_LABEL_ENV]: "env-l" } }), { label: "env-l", source: "env" });
  assert.deepEqual(deriveAhpdHost({ stateDir: e.home, env: {} }), { label: "cfg-label", source: "config" });
  assert.deepEqual(deriveAhpdHost({ stateDir: env().home, env: {} }), { label: hostname(), source: "hostname" });
});

test("parseBuildBlock: shape rules (doneCondition required, 'none' accepted, unknown keys refused)", () => {
  const bad = (what: string) => new CliError("usage", what);
  const U = (re: RegExp) => (e: unknown) => e instanceof CliError && e.code === "usage" && re.test(e.message);
  assert.equal(parseBuildBlock(undefined, bad), undefined);
  assert.deepEqual(parseBuildBlock({ ...BUILD, doneCondition: "none" }, bad), { ...BUILD, doneCondition: "none" });
  const { doneCondition: _d, ...noDone } = BUILD;
  for (const b of [noDone, { ...BUILD, doneCondition: "" }, { ...BUILD, doneCondition: "  " }, { ...BUILD, doneCondition: 1 }]) assert.throws(() => parseBuildBlock(b, bad), U(/doneCondition" is required/), JSON.stringify(b));
  assert.throws(() => parseBuildBlock({ ...BUILD, done_condition: "x" }, bad), U(/unknown key "done_condition"/));
  assert.throws(() => parseBuildBlock([], bad), U(/must be a JSON object/));
  for (const name of ["", "../x", "a/b", ".hidden", "a..b"]) assert.throws(() => parseBuildBlock({ ...BUILD, name }, bad), U(/build\.name/), name);
  assert.throws(() => parseBuildBlock({ ...BUILD, room: "" }, bad), U(/build\.room/));
  assert.throws(() => parseBuildBlock({ ...BUILD, artifact: "rel/DONE.md" }, bad), U(/absolute path/));
  for (const m of [0, -5, 1.5, "60"]) assert.throws(() => parseBuildBlock({ ...BUILD, expectedMin: m }, bad), U(/expectedMin/), String(m));
  assert.throws(() => parseBuildBlock({ ...BUILD, ahpdHost: "" }, bad), U(/ahpdHost/));
});

test("isoLocal: local time with a ±HH:MM offset, seconds precision", () => {
  assert.match(isoLocal(new Date()), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
});

// ---- spawn with a build block ----

test("spawn + build block: record written in the registry schema, same action; --json carries the record path", async () => {
  const e = env();
  const r = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(r.exitCode, undefined, r.err);
  const v = jsonOf(r);
  const session = v.created.session as string;
  const path = join(e.builds, "demo-build.json");
  assert.deepEqual(v.build, { name: "demo-build", record: path, written: true, ahpdHost: "vm-test", ahpdHostSource: "env", hostClass: "linux", expectedMin: 45, estimated: true, unconditioned: false });
  const rec = recordOf(e.builds, "demo-build");
  assert.deepEqual({ ...rec, started_at: "", last_progress_at: "" }, {
    name: "demo-build", lane: REGISTRY_LANE, room_chat_id: "room-1234", label: "demo-build", workdir: "",
    log: `${REGISTRY_LANE} session ${session} on vm-test (${TARGET_D()}); artifact /home/builder/work/demo-DONE.md`,
    session_name: "demo-build", state: "running", started_at: "", finished_at: null, exit_code: null, wrapper_pid: null,
    expected_min: 45, estimated: true, last_progress_at: "", last_signal: "registered", reported: false,
    done_condition: "DONE file exists and tests pass", unconditioned: false, note: "",
    ahpd_session: session, artifact: "/home/builder/work/demo-DONE.md", ahpd_host: "vm-test", ahpd_host_source: "env",
    ahpd_target: TARGET_D(), registered_by: "ahp-devtunnel-cli spawn",
  });
  assert.match(rec.started_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  assert.equal(rec.last_progress_at, rec.started_at);
  // Ledger line for the same spawn points at the record.
  const [l] = ledgerOf(e.home);
  assert.deepEqual({ ...l, spawnedAt: "" }, { sessionUri: session, build: { name: "demo-build", record: path }, host: "vm-test", hostSource: "env", target: TARGET_D(), command: "spawn", spawnedAt: "" });
  assert.equal(statSync(join(e.home, SPAWN_LEDGER_FILE)).mode & 0o777, 0o600);
  assert.equal(v.ledger, join(e.home, SPAWN_LEDGER_FILE));
  // The block is never sent to the host.
  assert.equal(JSON.stringify(v.create).includes("demo-build"), false);
});

test("spawn + build block: expectedMin absent is stamped 60 with estimated:false", async () => {
  const e = env();
  const { expectedMin: _m, ...b } = BUILD;
  const r = await run(e, spawnArgs(e.home, D(), specOf(b), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(r.exitCode, undefined, r.err);
  const rec = recordOf(e.builds, "demo-build");
  assert.equal(rec.expected_min, 60); assert.equal(rec.estimated, false);
});

test("host precedence end-to-end: tunnel name when via a tunnel; override beats it; config and hostname in direct mode", async () => {
  let e = env();
  let r = await run(e, spawnArgs(e.home, T(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "env-ignored" });
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host, TUNNEL_NAME);
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host_source, "tunnel");
  assert.equal(recordOf(e.builds, "demo-build").ahpd_target, `tunnel:${TUNNEL}`);

  e = env();
  r = await run(e, spawnArgs(e.home, T(), specOf({ ...BUILD, ahpdHost: "mac", artifact: "/Users/someone/work/DONE.md" }), ["--json"]));
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host, "mac");
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host_source, "override");
  assert.equal(jsonOf(r).build.hostClass, "mac");

  e = env({ hostLabelFile: "box-from-config\n" });
  r = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--json"]));
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host, "box-from-config");
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host_source, "config");

  e = env();
  r = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--json"]));
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host, hostname());
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host_source, "hostname");
});

test("an unrecognized host label is not an error (stamped as derived)", async () => {
  const e = env();
  const r = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "some-unknown-rig-42" });
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(recordOf(e.builds, "demo-build").ahpd_host, "some-unknown-rig-42");
});

// ---- no build block ----

test("spawn without a build block: build:null in --json and a positive build:null ledger entry; no registry file", async () => {
  const e = env();
  const r = await run(e, spawnArgs(e.home, D(), specOf(), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(r.exitCode, undefined, r.err);
  const v = jsonOf(r);
  assert.equal(v.build, null);
  assert.ok("build" in v);
  const [l] = ledgerOf(e.home);
  assert.equal(l.sessionUri, v.created.session);
  assert.equal(l.build, null); assert.ok("build" in l);
  assert.equal(l.host, "vm-test");
  assert.ok(!Number.isNaN(Date.parse(l.spawnedAt)));
  assert.equal(existsSync(e.builds), false);
});

// ---- refusals before any session ----

test("artifact-family mismatch refuses the spawn before any session (both directions, direct and tunnel)", async () => {
  let e = env();
  refusedNoSession(await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "mac" }), e, /artifact \/home\/builder\/work\/demo-DONE\.md is not a Mac path .*host "mac" \(env\) is mac-class/);
  e = env();
  refusedNoSession(await run(e, spawnArgs(e.home, D(), specOf({ ...BUILD, artifact: "/Users/x/DONE.md" }), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" }), e, /artifact \/Users\/x\/DONE\.md is a Mac path .*host "vm-test" \(env\) is linux-class/);
  e = env();
  refusedNoSession(await run(e, spawnArgs(e.home, D(), specOf({ ...BUILD, ahpdHost: "studio-mac" }), ["--json"])), e, /host "studio-mac" \(override\) is mac-class/);
  // Tunnel mode: the label comes from the picked tunnel, checked before any socket opens.
  e = env();
  refusedNoSession(await run(e, spawnArgs(e.home, T(), specOf({ ...BUILD, artifact: "/Users/x/DONE.md" }), ["--json"])), e, new RegExp(`host "${TUNNEL_NAME}" \\(tunnel\\) is linux-class`));
  assert.equal(existsSync(join(e.home, ".write-enabled")), false, "gates off after the refusal");
});

test("missing / empty doneCondition with a build block refuses before any I/O; explicit 'none' is accepted and stamped", async () => {
  const { doneCondition: _d, ...noDone } = BUILD;
  for (const b of [noDone, { ...BUILD, doneCondition: "" }]) {
    const e = env();
    const r = await run(e, spawnArgs(e.home, D(), specOf(b), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" });
    refusedNoSession(r, e, /doneCondition" is required/);
    assert.equal(r.fetches, 0);
  }
  const e = env();
  const r = await run(e, spawnArgs(e.home, D(), specOf({ ...BUILD, doneCondition: "none" }), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(r.exitCode, undefined, r.err);
  const rec = recordOf(e.builds, "demo-build");
  assert.equal(rec.done_condition, "none"); assert.equal(rec.unconditioned, true);
  assert.equal(jsonOf(r).build.unconditioned, true);
});

test("a registry name already running refuses before any session; a finished entry is replaced", async () => {
  const e = env();
  mkdirSync(e.builds, { recursive: true });
  writeFileSync(join(e.builds, "demo-build.json"), JSON.stringify({ name: "demo-build", state: "running" }));
  const r = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(r.exitCode, 1); assert.equal(jsonOf(r).error, "usage");
  assert.match(r.err, /already registered and running/);
  assert.equal(r.conns, 0); assert.equal(r.writes, 0);
  writeFileSync(join(e.builds, "demo-build.json"), JSON.stringify({ name: "demo-build", state: "done" }));
  const ok = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(ok.exitCode, undefined, ok.err);
  assert.equal(recordOf(e.builds, "demo-build").state, "running");
});

test("dry-run previews the registration (derived host, record path) and writes nothing", async () => {
  const e = env();
  const r = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--dry-run", "--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(r.exitCode, undefined, r.err);
  assert.deepEqual(jsonOf(r).build, { name: "demo-build", record: join(e.builds, "demo-build.json"), ahpdHost: "vm-test", ahpdHostSource: "env", hostClass: "linux", written: false });
  assert.equal(r.writes, 0);
  assert.equal(existsSync(e.builds), false);
  assert.equal(existsSync(join(e.home, SPAWN_LEDGER_FILE)), false);
  // A family mismatch is refused in dry-run too.
  const bad = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--dry-run", "--json"]), { [HOST_LABEL_ENV]: "mac" });
  assert.equal(bad.exitCode, 1); assert.equal(jsonOf(bad).error, "usage");
});

// ---- record-write failure ----

test("record-write failure after the session exists: exit non-zero with the session URI AND the write failure", async () => {
  const e = env();
  const blocker = tmpFiles({ "not-a-dir": "x" })["not-a-dir"]; // builds dir path is a file: mkdir/write fails
  const r = await run(e, spawnArgs(e.home, D(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "vm-test", [BUILDS_DIR_ENV]: blocker });
  assert.equal(r.exitCode, 1);
  assert.equal(r.writes, 1, "the session WAS created");
  const v = jsonOf(r);
  assert.equal(v.error, "registration-failed");
  const created = r.frames.find((f) => f.method === "createSession")!.channel;
  assert.equal(v.session, created);
  assert.equal(v.build.written, false); assert.equal(v.build.record, join(blocker, "demo-build.json"));
  assert.ok(v.build.error);
  assert.match(r.err, new RegExp(`session ${created.replace(/[/]/g, "\\/")} WAS CREATED but its build record could not be written`));
  assert.match(r.err, /UNREGISTERED/);
  // Human mode: same facts on stderr, non-zero exit.
  const eh = env();
  const h = await run(eh, spawnArgs(eh.home, D(), specOf(BUILD)), { [HOST_LABEL_ENV]: "vm-test", [BUILDS_DIR_ENV]: blocker });
  assert.equal(h.exitCode, 1);
  assert.match(h.err, /WAS CREATED but its build record could not be written/);
});

// ---- spawn-send parity ----

test("spawn-send parity: record written before the first turn; build/ledger ride the result (settle timeout here)", async () => {
  const e = env();
  const r = await run(e, spawnSendArgs(e.home, D(), specOf(BUILD), ["--timeout-ms", "700", "--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  // The fake host never settles the turn: exit 2 timeout, facts still carried.
  assert.equal(r.exitCode, 2, r.err);
  const v = jsonOf(r);
  assert.equal(v.error, "timeout");
  const rec = recordOf(e.builds, "demo-build");
  assert.equal(rec.ahpd_session, v.session);
  assert.equal(rec.registered_by, "ahp-devtunnel-cli spawn-send");
  assert.equal(v.build.record, join(e.builds, "demo-build.json"));
  assert.ok(r.frames.some((f) => f.method === "dispatchAction"), "first turn sent after registration");
  assert.equal(ledgerOf(e.home)[0].command, "spawn-send");
});

test("spawn-send parity: build:null ledger entry without a block", async () => {
  const e = env();
  const r = await run(e, spawnSendArgs(e.home, D(), specOf(), ["--timeout-ms", "700", "--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(r.exitCode, 2, r.err);
  assert.equal(jsonOf(r).build, null);
  const [l] = ledgerOf(e.home);
  assert.equal(l.build, null); assert.equal(l.sessionUri, jsonOf(r).session);
});

test("spawn-send parity: doneCondition and artifact-family refusals create no session", async () => {
  const { doneCondition: _d, ...noDone } = BUILD;
  let e = env();
  refusedNoSession(await run(e, spawnSendArgs(e.home, D(), specOf(noDone), ["--json"]), { [HOST_LABEL_ENV]: "vm-test" }), e, /doneCondition" is required/);
  e = env();
  refusedNoSession(await run(e, spawnSendArgs(e.home, D(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "mac" }), e, /is mac-class/);
  e = env();
  const ok = await run(e, spawnSendArgs(e.home, D(), specOf({ ...BUILD, doneCondition: "none" }), ["--timeout-ms", "700", "--json"]), { [HOST_LABEL_ENV]: "vm-test" });
  assert.equal(ok.exitCode, 2, ok.err);
  assert.equal(recordOf(e.builds, "demo-build").unconditioned, true);
});

test("spawn-send parity: record-write failure stops before the first turn and reports both facts", async () => {
  const e = env();
  const blocker = tmpFiles({ "not-a-dir": "x" })["not-a-dir"];
  const r = await run(e, spawnSendArgs(e.home, D(), specOf(BUILD), ["--json"]), { [HOST_LABEL_ENV]: "vm-test", [BUILDS_DIR_ENV]: blocker });
  assert.equal(r.exitCode, 1);
  const v = jsonOf(r);
  assert.equal(v.error, "registration-failed");
  assert.equal(v.session, r.frames.find((f) => f.method === "createSession")!.channel);
  assert.equal(r.frames.some((f) => f.method === "dispatchAction"), false, "first turn NOT sent");
  assert.match(r.err, /WAS CREATED .* The first turn was NOT sent\./);
});
