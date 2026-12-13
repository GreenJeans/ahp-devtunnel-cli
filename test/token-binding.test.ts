/** Direct token-file host binding. Unit level: the sidecar
 *  read/write and the assertTokenBinding decision matrix. CLI level,
 *  against an in-process WebSocket host: bind-token creates the
 *  binding, a bound token connects only to its origin, a mismatch
 *  refuses before any socket, --allow-host-mismatch connects and is
 *  recorded in the action log, an unbound token connects to loopback
 *  and refuses a remote target. State lives in a temp
 *  AHP_DEVTUNNEL_HOME; the token never appears in any output. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { main } from "../src/cli.js";
import { assertTokenBinding, parseDirectUrl, readTokenBinding, tokenBindingPath, writeTokenBinding, TOKEN_ENV } from "../src/direct.js";
import { CliError } from "../src/json-output.js";

const HOME = mkdtempSync(join(tmpdir(), "ahp-cli-binding-state-"));
process.env.AHP_DEVTUNNEL_HOME = HOME;
delete process.env[TOKEN_ENV];

const TOKEN = "bound-token-SENSITIVE-41d2";
const S1 = "ahp-session:/11111111-1111-4111-8111-111111111111";
const SUMMARIES = [{ resource: S1, provider: "copilotcli", title: "Bound One", status: 1, createdAt: "2026-12-01T09:00:00.000Z", modifiedAt: "2026-12-01T10:00:00.000Z" }];
const ROOT = { agents: [{ provider: "copilotcli", displayName: "Copilot", models: [] }], activeSessions: [] };

let wss: WebSocketServer; let port = 0;
const conns: string[] = [];
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
      conns.push(info.req.url ?? "");
      cb(info.req.headers.authorization === `Bearer ${TOKEN}`, 401);
    },
  });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string } };
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "listSessions": return reply(f.id, { items: SUMMARIES });
        case "subscribe": return reply(f.id, { snapshot: { state: ROOT, serverSeq: 1 } });
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => { wss.close(); rmSync(HOME, { recursive: true, force: true }); });

const URL_ = () => `ws://127.0.0.1:${port}`;
const OTHER_LOOPBACK = "ws://127.0.0.1:1";
const REMOTE = "wss://host.example:9187";

function tmpFiles(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-binding-files-"));
  const paths: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) { paths[k] = join(dir, k); writeFileSync(paths[k], v); }
  return paths;
}
const freshTokenFile = (): string => tmpFiles({ token: `${TOKEN}\n` }).token;

interface Run { exitCode: number | undefined; out: string; err: string; conns: number }
async function run(argv: string[]): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  const connStart = conns.length;
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), conns: conns.length - connStart };
  } finally { process.exitCode = prior; mock.restoreAll(); }
}
function noLeak(r: Run): void {
  assert.doesNotMatch(r.out, new RegExp(TOKEN), "token not on stdout");
  assert.doesNotMatch(r.err, new RegExp(TOKEN), "token not on stderr");
}

// ---- sidecar read/write ----

test("binding sidecar: write/read roundtrip, file mode 0600, holds the origin label only", async () => {
  const f = freshTokenFile();
  assert.equal(await readTokenBinding(f), undefined);
  writeTokenBinding(f, parseDirectUrl("wss://host.example:9187/some/path"));
  assert.equal(await readTokenBinding(f), "wss://host.example:9187");
  assert.equal(readFileSync(tokenBindingPath(f), "utf8"), "wss://host.example:9187\n");
  assert.equal(statSync(tokenBindingPath(f)).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(tokenBindingPath(f), "utf8"), new RegExp(TOKEN));
});

test("binding sidecar: a corrupt or empty sidecar fails closed (usage), never degrades to unbound", async () => {
  const f = freshTokenFile();
  writeFileSync(tokenBindingPath(f), "not a url at all\n");
  await assert.rejects(readTokenBinding(f), (e: unknown) => e instanceof CliError && e.code === "usage" && /does not hold a valid host origin — remove the file, then re-bind with `bind-token`/.test(e.message));
  writeFileSync(tokenBindingPath(f), "  \n");
  await assert.rejects(readTokenBinding(f), (e: unknown) => e instanceof CliError && e.code === "usage" && /binding file is empty — remove the file, then re-bind with `bind-token`/.test(e.message));
});

// ---- the decision matrix ----

test("assertTokenBinding: bound-match passes; bound-mismatch refuses; override passes as override-mismatch", async () => {
  const f = freshTokenFile();
  writeTokenBinding(f, parseDirectUrl(REMOTE));
  const match = await assertTokenBinding(f, parseDirectUrl(REMOTE), false);
  assert.deepEqual(match, { status: "bound-match", bound: REMOTE, override: false });
  await assert.rejects(assertTokenBinding(f, parseDirectUrl(URL_()), false),
    (e: unknown) => e instanceof CliError && e.code === "usage" && /bound to wss:\/\/host\.example:9187/.test(e.message) && /--allow-host-mismatch/.test(e.message));
  const over = await assertTokenBinding(f, parseDirectUrl(URL_()), true);
  assert.deepEqual(over, { status: "override-mismatch", bound: REMOTE, override: true });
});

test("assertTokenBinding: unbound passes on loopback only; remote refuses; override passes as override-unbound", async () => {
  const f = freshTokenFile();
  const lb = await assertTokenBinding(f, parseDirectUrl(URL_()), false);
  assert.deepEqual(lb, { status: "unbound-loopback", override: false });
  await assert.rejects(assertTokenBinding(f, parseDirectUrl(REMOTE), false),
    (e: unknown) => e instanceof CliError && e.code === "usage" && /no host binding/.test(e.message) && /bind-token/.test(e.message));
  const over = await assertTokenBinding(f, parseDirectUrl(REMOTE), true);
  assert.deepEqual(over, { status: "override-unbound", override: true });
  // A host *name* is not loopback for this rule (the codebase's literal-only stance): wss://localhost is non-loopback here.
  await assert.rejects(assertTokenBinding(f, parseDirectUrl("wss://localhost:9187"), false),
    (e: unknown) => e instanceof CliError && /no host binding/.test(e.message));
});

// ---- CLI: bind-token ----

test("cli: bind-token writes the sidecar and reports it; no socket, no token in output", async () => {
  const f = freshTokenFile();
  const r = await run(["bind-token", "--url", URL_(), "--token-file", f, "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.conns, 0);
  const j = JSON.parse(r.out) as Record<string, unknown>;
  assert.equal(j.boundTo, URL_()); assert.equal(j.changed, true); assert.equal(j.previous, null);
  assert.equal(await readTokenBinding(f), URL_());
  noLeak(r);
});

test("cli: bind-token is idempotent for the same origin; re-binding elsewhere needs the override", async () => {
  const f = freshTokenFile();
  await run(["bind-token", "--url", URL_(), "--token-file", f]);
  const again = await run(["bind-token", "--url", URL_(), "--token-file", f, "--json"]);
  assert.equal((JSON.parse(again.out) as Record<string, unknown>).changed, false);
  const rebind = await run(["bind-token", "--url", REMOTE, "--token-file", f]);
  assert.equal(rebind.exitCode, 1); assert.match(rebind.err, /already bound to /); assert.match(rebind.err, /--allow-host-mismatch/);
  assert.equal(await readTokenBinding(f), URL_(), "failed re-bind leaves the binding untouched");
  const forced = await run(["bind-token", "--url", REMOTE, "--token-file", f, "--allow-host-mismatch", "--json"]);
  assert.equal(forced.exitCode, undefined, forced.err);
  assert.equal((JSON.parse(forced.out) as Record<string, unknown>).boundTo, REMOTE);
  assert.equal(await readTokenBinding(f), REMOTE);
  noLeak(rebind); noLeak(forced);
});

test("cli: bind-token requires --url and --token-file", async () => {
  const f = freshTokenFile();
  const noUrl = await run(["bind-token", "--token-file", f]);
  assert.equal(noUrl.exitCode, 1); assert.match(noUrl.err, /bind-token requires --url/);
  const noFile = await run(["bind-token", "--url", URL_()]);
  assert.equal(noFile.exitCode, 1); assert.match(noFile.err, /bind-token requires --token-file/);
});

// ---- CLI: the check on connect ----

test("cli: bound-match connects (probe reaches the host)", async () => {
  const f = freshTokenFile();
  await run(["bind-token", "--url", URL_(), "--token-file", f]);
  const r = await run(["probe", "--url", URL_(), "--token-file", f]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.conns, 1);
  noLeak(r);
});

test("cli: bound-mismatch refuses before any socket", async () => {
  const f = freshTokenFile();
  await run(["bind-token", "--url", OTHER_LOOPBACK, "--token-file", f]);
  const r = await run(["probe", "--url", URL_(), "--token-file", f]);
  assert.equal(r.exitCode, 1, r.err);
  assert.match(r.err, /bound to ws:\/\/127\.0\.0\.1:1 but --url targets/);
  assert.equal(r.conns, 0, "no socket opened");
  noLeak(r);
});

test("cli: override connects and the override use is recorded in the action log", async () => {
  const f = freshTokenFile();
  await run(["bind-token", "--url", OTHER_LOOPBACK, "--token-file", f]);
  const logPath = join(HOME, ".action-log.jsonl");
  const beforeLog = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const r = await run(["probe", "--url", URL_(), "--token-file", f, "--allow-host-mismatch"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.conns, 1);
  const newLines = readFileSync(logPath, "utf8").slice(beforeLog.length);
  const entries = newLines.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const rec = entries.find((e) => (e.params as Record<string, unknown>)?.allowHostMismatch === true);
  assert.ok(rec, `override recorded in the action log; new lines were: ${newLines}`);
  assert.equal((rec!.params as Record<string, unknown>).tokenBinding, "override-mismatch");
  assert.equal(rec!.host, `${URL_()}/`, "host is the target URL, the action log's usual scope shape");
  noLeak(r);
});

test("cli: unbound token file connects to loopback", async () => {
  const f = freshTokenFile();
  const r = await run(["probe", "--url", URL_(), "--token-file", f]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.conns, 1);
  noLeak(r);
});

test("cli: unbound token file refuses a remote target, naming the binding step, before any socket", async () => {
  const f = freshTokenFile();
  const r = await run(["probe", "--url", REMOTE, "--token-file", f]);
  assert.equal(r.exitCode, 1, r.err);
  assert.match(r.err, /has no host binding/);
  assert.match(r.err, /bind-token --url wss:\/\/host\.example:9187 --token-file/);
  assert.equal(r.conns, 0, "no socket opened");
  noLeak(r);
});

test("cli: --allow-host-mismatch without --url is a usage error", async () => {
  const r = await run(["probe", "--tunnel", "some-tunnel", "--allow-host-mismatch"]);
  assert.equal(r.exitCode, 1, r.err);
  assert.match(r.err, /--allow-host-mismatch applies only with --url/);
  assert.equal(r.conns, 0);
});
