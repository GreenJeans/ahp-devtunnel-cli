/** D-0393 / DP-15a: opening-turn host preflight + bounded open/subscribe
 *  retry. Units for the retry/classifier/checks; end to end against a
 *  fake host (test/fixtures/opening-host.ts) for spawn-send and send. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { main } from "../src/cli.js";
import { mintTicket } from "../src/tickets.js";
import { TOKEN_ENV } from "../src/direct.js";
import { ACTION_LOG_FILE } from "../src/action-log.js";
import { BUILDS_DIR_ENV, HOST_LABEL_ENV } from "../src/build-registry.js";
import { GatewayTimeout } from "../src/tunnel-gateway.js";
import { CliError } from "../src/json-output.js";
import { BACKOFF_BASE_MS, OPEN_ATTEMPTS, checkCwd, checkEndpointUrl, isTransientOpenError, isTransientSubscribeError, preflightOk, withRetry } from "../src/opening.js";
import { startOpeningHost, type OpeningHost } from "./fixtures/opening-host.js";

const ROOT = mkdtempSync(join(tmpdir(), "ahp-opening-"));
delete process.env[TOKEN_ENV];
let host: OpeningHost;
before(async () => { host = await startOpeningHost(); });
after(async () => { await host.close(); rmSync(ROOT, { recursive: true, force: true }); });

// ---- units ----

test("withRetry: 3 attempts, backoff 500ms then 1000ms, then the last error with openAttempts", async () => {
  assert.equal(OPEN_ATTEMPTS, 3); assert.equal(BACKOFF_BASE_MS, 500);
  const waits: number[] = []; let calls = 0;
  const err = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  await assert.rejects(withRetry(async () => { calls++; throw err; }, { sleep: async (ms) => { waits.push(ms); } }),
    (e: unknown) => e === err && (e as { openAttempts?: number }).openAttempts === 3);
  assert.equal(calls, 3); assert.deepEqual(waits, [500, 1000]);
});

test("withRetry: success on a later attempt reports the attempt count; non-transient fails at once", async () => {
  let calls = 0;
  const r = await withRetry(async () => { if (++calls < 3) throw new GatewayTimeout("websocket open"); return "up"; }, { sleep: async () => {} });
  assert.deepEqual(r, { value: "up", attempts: 3 });
  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new CliError("usage", "bad"); }, { sleep: async () => {} }), CliError);
  assert.equal(calls, 1);
});

test("isTransientOpenError / isTransientSubscribeError: only transport-level faults", () => {
  const sys = (code: string) => Object.assign(new Error(code), { code });
  for (const c of ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH"]) assert.equal(isTransientOpenError(sys(c)), true, c);
  assert.equal(isTransientOpenError(new GatewayTimeout("x")), true);
  assert.equal(isTransientOpenError(new Error("Unexpected server response: 503")), true);
  assert.equal(isTransientOpenError(new Error("Unexpected server response: 401")), false, "auth is not transient");
  assert.equal(isTransientOpenError(new CliError("host-error", "tunnel offline")), false);
  assert.equal(isTransientOpenError("string"), false);
  class RpcTimeoutError extends Error {} class RpcError extends Error {}
  assert.equal(isTransientSubscribeError(new RpcTimeoutError("t")), true);
  assert.equal(isTransientSubscribeError(new RpcError("unknown channel")), false, "a host answer is not retried");
});

test("checkCwd: ok / bad cwd / bad local spec dir / remote spec dirs unchecked", () => {
  const ok = mkdtempSync(join(ROOT, "cwd-"));
  assert.equal(checkCwd({ cwd: ok, local: true }), "ok");
  assert.match(checkCwd({ cwd: join(ROOT, "nope"), local: true }), /^bad:.*nope:ENOENT$/);
  assert.match(checkCwd({ cwd: ok, specDirs: [ok, join(ROOT, "gone")], local: true }), /^bad:.*gone:ENOENT$/);
  assert.equal(checkCwd({ cwd: ok, specDirs: ["/remote/only"], local: false }), "ok+remote-unchecked");
  assert.equal(preflightOk({ endpoint: "ok", registered: "pending:writable", cwd: "ok+remote-unchecked" }), true);
  assert.equal(preflightOk({ endpoint: "unreachable:ECONNREFUSED", registered: "ok", cwd: "ok" }), false);
});

test("checkEndpointUrl: a closed loopback port is unreachable:ECONNREFUSED; the fake host is ok", async () => {
  const port = await closedPort();
  assert.equal(await checkEndpointUrl(`ws://127.0.0.1:${port}`), "unreachable:ECONNREFUSED");
  assert.equal(await checkEndpointUrl(host.url), "ok");
});

// ---- end to end ----

async function closedPort(): Promise<number> {
  const s = createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as { port: number }).port; await new Promise<void>((r) => s.close(() => r()));
  return p;
}
let n = 0;
function env(): { home: string; builds: string; files: string } {
  const home = join(ROOT, `home-${++n}`); mkdirSync(home, { mode: 0o700 });
  const files = join(ROOT, `files-${n}`); mkdirSync(files);
  writeFileSync(join(files, "token"), `${host.token}\n`);
  return { home, builds: join(ROOT, `builds-${n}`), files };
}
interface Run { exitCode: number | undefined; out: string; err: string; conns: number; frames: OpeningHost["frames"] }
async function run(e: ReturnType<typeof env>, argv: string[]): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  const c0 = host.conns, f0 = host.frames.length;
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const keys = { AHP_DEVTUNNEL_HOME: e.home, [BUILDS_DIR_ENV]: e.builds, [HOST_LABEL_ENV]: "vm-test" };
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(keys)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), conns: host.conns - c0, frames: host.frames.slice(f0) };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const SPEC = JSON.stringify({ provider: "copilotcli" }) + "\n";
const TEXT = "opening turn\n";
function spawnSend(e: ReturnType<typeof env>, url = host.url, spec = SPEC): string[] {
  writeFileSync(join(e.files, "spec.json"), spec); writeFileSync(join(e.files, "text.md"), TEXT);
  return ["spawn-send", "--url", url, "--token-file", join(e.files, "token"), "--spec-file", join(e.files, "spec.json"), "--text-file", join(e.files, "text.md"),
    "--ticket-sha256", mintTicket(e.home, "spawn-send", `${spec}\n${TEXT}`), "--timeout-ms", "3000", "--json"];
}
const outcome = (home: string) => readFileSync(join(home, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { phase: string; command: string; params: Record<string, unknown> }).filter((l) => l.phase === "outcome" && l.command !== "lock-takeover").at(-1)!;

test("spawn-send: preflight recorded in the opening record; a clean open is 1 attempt", async () => {
  const e = env();
  const r = await run(e, spawnSend(e));
  assert.equal(r.exitCode, undefined, r.err);
  assert.match(r.err, /^preflight: endpoint=ok registered=pending:writable cwd=ok$/m);
  const o = outcome(e.home);
  assert.deepEqual({ ep: o.params.preflightEndpoint, reg: o.params.preflightRegistered, cwd: o.params.preflightCwd, ok: o.params.preflightOk, at: o.params.openAttempts },
    { ep: "ok", reg: "pending:writable", cwd: "ok", ok: true, at: 1 });
});

test("spawn-send: two transient 503s are retried — the opening succeeds on attempt 3", async () => {
  const e = env();
  host.refuseNext = 2;
  const r = await run(e, spawnSend(e));
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.conns, 3);
  assert.equal((r.err.match(/^open: attempt \d failed .*503.* retrying in \d+ms$/gm) ?? []).length, 2, r.err);
  assert.equal(outcome(e.home).params.openAttempts, 3);
  assert.equal(r.frames.filter((f) => f.method === "createSession").length, 1);
});

test("spawn-send: persistent 503 surfaces after 3 attempts, naming the attempts and the preflight; nothing created", async () => {
  const e = env();
  host.refuseNext = 3;
  const r = await run(e, spawnSend(e));
  assert.equal(r.exitCode, 1);
  assert.equal(r.conns, 3);
  assert.match(r.out, /open failed after 3 attempts; preflight: endpoint=ok registered=pending:writable cwd=ok/);
  assert.equal(r.frames.filter((f) => f.method === "createSession").length, 0);
});

test("spawn-send: unreachable endpoint — preflight names it, the failure carries it", async () => {
  const e = env();
  const url = `ws://127.0.0.1:${await closedPort()}`;
  const r = await run(e, spawnSend(e, url));
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /^preflight: endpoint=unreachable:ECONNREFUSED /m);
  assert.match(r.out, /open failed after 3 attempts; preflight: endpoint=unreachable:ECONNREFUSED/);
  assert.equal(outcome(e.home).params.preflightOk, false);
});

test("spawn-send: a bad local working directory is attributed by preflight (host still decides)", async () => {
  const e = env();
  const r = await run(e, spawnSend(e, host.url, JSON.stringify({ provider: "copilotcli", workingDirectories: [join(ROOT, "no-such-dir")] }) + "\n"));
  assert.match(r.err, /^preflight: .* cwd=bad:.*no-such-dir:ENOENT$/m);
  assert.match(String(outcome(e.home).params.preflightCwd), /^bad:.*no-such-dir:ENOENT$/);
});

test("auth refusal (401) is not retried: one upgrade attempt", async () => {
  const e = env();
  host.unauthorizedNext = 1;
  const r = await run(e, spawnSend(e));
  assert.equal(r.exitCode, 1);
  assert.equal(r.conns, 1);
});

test("writes are never retried: a socket dropped on createSession fails with exactly one createSession frame", async () => {
  const e = env();
  host.dropOnCreate = true;
  try {
    const r = await run(e, spawnSend(e));
    assert.equal(r.exitCode, 1);
    assert.equal(r.frames.filter((f) => f.method === "createSession").length, 1);
    assert.equal(r.conns, 1, "no reconnect after a write was dispatched");
  } finally { host.dropOnCreate = false; }
});

test("send: registered=ok for a session in the spawn ledger, missing otherwise", async () => {
  const e = env();
  const r1 = await run(e, spawnSend(e));
  assert.equal(r1.exitCode, undefined, r1.err);
  const session = JSON.parse(r1.out).session as string;
  writeFileSync(join(e.files, "t2.md"), "second\n");
  const base = ["send", "--url", host.url, "--token-file", join(e.files, "token"), "--text-file", join(e.files, "t2.md")];
  const dry = await run(e, [...base, "--session", session, "--dry-run", "--json"]);
  assert.equal(dry.exitCode, undefined, dry.err);
  assert.doesNotMatch(dry.err, /preflight:/, "dry-run is not an opening turn");
  const ticket = JSON.parse(dry.out).ticket as string;
  const live = await run(e, [...base, "--session", session, "--ticket-sha256", ticket, "--json"]);
  assert.match(live.err, /^preflight: endpoint=ok registered=ok cwd=ok$/m);
  assert.equal(outcome(e.home).params.preflightRegistered, "ok");
  const other = await run(e, [...base, "--session", "ahp-session:/99999999-9999-4999-8999-999999999999", "--ticket-sha256", "0".repeat(64), "--json"]);
  assert.match(other.err, /^preflight: endpoint=ok registered=missing cwd=ok$/m);
});
