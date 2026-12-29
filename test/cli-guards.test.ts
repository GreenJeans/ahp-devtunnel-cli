/** CLI-level guard paths: drive the exported main() in-process and
 *  prove each refusal happens before any network I/O or gate-file write.
 *
 *  Hermetic: AHP_DEVTUNNEL_HOME points stateDir() at a fresh temp dir, and
 *  the state-dir flag files (.disconnected, .write-enabled,
 *  .write-sessions) are faked by stubbing node:fs in-process (ESM bindings
 *  re-synced via syncBuiltinESMExports), so the real repo-root files are
 *  never read or written and parallel test files are unaffected. fetch is
 *  stubbed to record calls — every guard below must make zero. */
import { test, mock } from "node:test"; import assert from "node:assert/strict";
import fs, { mkdtempSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { main } from "../src/cli.js";
import { sha256Hex } from "../src/prompt.js";
import { mintTicket } from "../src/tickets.js";
import { DISCONNECTED_MESSAGE } from "../src/connection.js";
import { LEGACY_DIR } from "../src/state-dir.js";

// Set before any stateDir() call; node --test runs each file in its own process.
const CONNECTOR_DIR = mkdtempSync(join(tmpdir(), "ahp-cli-guard-state-"));
process.env.AHP_DEVTUNNEL_HOME = CONNECTOR_DIR;
const FLAG = { disconnected: join(CONNECTOR_DIR, ".disconnected"), legacyDisconnected: join(LEGACY_DIR, ".disconnected"), writeEnabled: join(CONNECTOR_DIR, ".write-enabled"), writeSessions: join(CONNECTOR_DIR, ".write-sessions") };
const CONNECTOR_FILES = new Set(Object.values(FLAG));
const SESSION_URI = "ahp-session:/b4b4b4b4-0000-4000-8000-000000000001";

interface RunResult { exitCode: number | undefined; out: string; err: string; fetches: number; connectorWrites: string[] }

/** Run main(argv) with the connector-dir flag files faked: `present` lists
 *  which exist; `.write-sessions` reads return `sessions`, other flag files
 *  read empty. Writes/removes of those paths are recorded and swallowed. */
async function runCli(argv: string[], present: (keyof typeof FLAG)[] = [], sessions = ""): Promise<RunResult> {
  const presentPaths = new Set(present.map((k) => FLAG[k]));
  const connectorWrites: string[] = [];
  const out: string[] = []; const err: string[] = [];
  let fetches = 0;
  const realExists = fs.existsSync.bind(fs), realRead = fs.readFileSync.bind(fs), realWrite = fs.writeFileSync.bind(fs), realRm = fs.rmSync.bind(fs), realChmod = fs.chmodSync.bind(fs);
  mock.method(fs, "existsSync", (p: fs.PathLike) => (CONNECTOR_FILES.has(String(p)) ? presentPaths.has(String(p)) : realExists(p)));
  mock.method(fs, "readFileSync", ((p: fs.PathOrFileDescriptor, o?: unknown) => (CONNECTOR_FILES.has(String(p)) ? (String(p) === FLAG.writeSessions ? sessions : "") : realRead(p, o as never))) as typeof fs.readFileSync);
  mock.method(fs, "writeFileSync", ((p: fs.PathOrFileDescriptor, d: string, o?: unknown) => { if (CONNECTOR_FILES.has(String(p))) { connectorWrites.push(`write ${String(p)}`); return; } realWrite(p, d, o as never); }) as typeof fs.writeFileSync);
  mock.method(fs, "chmodSync", ((p: fs.PathLike, m: fs.Mode) => { if (CONNECTOR_FILES.has(String(p))) { connectorWrites.push(`chmod ${String(p)}`); return; } realChmod(p, m); }) as typeof fs.chmodSync);
  mock.method(fs, "rmSync", ((p: fs.PathLike, o?: fs.RmOptions) => { if (CONNECTOR_FILES.has(String(p))) { connectorWrites.push(`rm ${String(p)}`); return; } realRm(p, o); }) as typeof fs.rmSync);
  syncBuiltinESMExports();
  mock.method(globalThis, "fetch", async () => { fetches++; throw new Error("network disabled in guard tests"); });
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const priorExit = process.exitCode;
  process.exitCode = undefined;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), fetches, connectorWrites };
  } finally {
    process.exitCode = priorExit;
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}

function tmpFiles(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-guard-"));
  const paths: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) { paths[k] = join(dir, k); writeFileSync(paths[k], v); }
  return paths;
}

const TEXT = "Exact approved text.\n";
const SPEC = JSON.stringify({ provider: "copilot" });
const WRONG = "0".repeat(64);

test("cli is importable without running main", () => {
  assert.equal(typeof main, "function");
});

test("usage abort: send live without --ticket-sha256 refuses before gate files or network", async () => {
  const f = tmpFiles({ "text.md": TEXT });
  const r = await runCli(["send", "--tunnel", "t", "--session", SESSION_URI, "--text-file", f["text.md"]]);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /^Usage: ahp-devtunnel-cli send .* --ticket-sha256 <ticket>/);
  assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
  // A bad send ticket can no longer be refused pre-network: the keyed
  // ticket covers the planned send (agent, cancelled turn), so it is
  // verified after the read-only canary — covered end-to-end in
  // test/keyed-tickets.test.ts (nothing dispatches, gates restored).
});

test("allowlist refusal: prompt refuses a session not in .write-sessions (dry-run and live)", async () => {
  const f = tmpFiles({ "text.md": TEXT });
  for (const mode of [["--dry-run"], ["--confirm-sha256", sha256Hex(TEXT)]]) {
    const r = await runCli(["prompt", "--tunnel", "t", "--session", SESSION_URI, "--text-file", f["text.md"], ...mode], ["writeEnabled"]);
    assert.equal(r.exitCode, 1);
    assert.equal(r.err, `session not in .write-sessions allowlist: ${SESSION_URI}`);
    assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
  }
});

test("write-flag refusal: prompt live refuses when .write-enabled is absent", async () => {
  const f = tmpFiles({ "text.md": TEXT });
  const r = await runCli(["prompt", "--tunnel", "t", "--session", SESSION_URI, "--text-file", f["text.md"], "--confirm-sha256", sha256Hex(TEXT)], ["writeSessions"], `${SESSION_URI}\n`);
  assert.equal(r.exitCode, 1);
  assert.equal(r.err, "WRITE tier disabled: .write-enabled flag absent");
  assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
});

test("ticket abort: prompt live with allowlisted session + flag refuses an unkeyed legacy ticket", async () => {
  const f = tmpFiles({ "text.md": TEXT });
  const r = await runCli(["prompt", "--tunnel", "t", "--session", SESSION_URI, "--text-file", f["text.md"], "--confirm-sha256", WRONG], ["writeEnabled", "writeSessions"], `${SESSION_URI}\n`);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /^prompt ticket: unkeyed legacy ticket refused \(a bare sha256\) — tickets are now keyed; re-mint with --dry-run — aborting, nothing sent$/);
  assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
});

test("hash-mismatch abort: attachment ticket mismatch on send refuses before gate files", async () => {
  const f = tmpFiles({ "text.md": TEXT, "brief.md": "brief body" });
  const r = await runCli(["send", "--tunnel", "t", "--session", SESSION_URI, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(TEXT), "--attach-file", f["brief.md"], "--attach-sha256", WRONG]);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /attachment sha256 mismatch/);
  assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
});

test("spawn ticket: an unkeyed or wrongly-bound ticket aborts; a valid ticket passes the ticket check", async () => {
  const f = tmpFiles({ "spec.json": SPEC, "bad.json": "{not json" });
  let r = await runCli(["spawn", "--tunnel", "t", "--spec-file", f["spec.json"], "--ticket-sha256", WRONG]);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /spawn ticket: unkeyed legacy ticket refused/);
  assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
  // A keyed ticket over a different payload does not verify for this spec.
  r = await runCli(["spawn", "--tunnel", "t", "--spec-file", f["spec.json"], "--ticket-sha256", mintTicket(CONNECTOR_DIR, "spawn", "some other spec")]);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /spawn ticket: ticket mismatch/);
  assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
  // Valid ticket over an invalid spec: gets past the ticket check to the
  // JSON check — still no I/O.
  r = await runCli(["spawn", "--tunnel", "t", "--spec-file", f["bad.json"], "--ticket-sha256", mintTicket(CONNECTOR_DIR, "spawn", "{not json")]);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /spec file is not valid JSON/);
  assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
});

test("spawn ticket: spawn-send's ticket binds spec + \\n + text; legacy hashes and partial bindings refuse", async () => {
  const f = tmpFiles({ "spec.json": SPEC, "text.md": TEXT, "bad.json": "{not json" });
  for (const ticket of [WRONG, sha256Hex(SPEC), sha256Hex(TEXT), sha256Hex(`${SPEC}\n${TEXT}`)]) {
    const r = await runCli(["spawn-send", "--tunnel", "t", "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", ticket]);
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /spawn-send ticket: unkeyed legacy ticket refused/);
    assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
  }
  // Keyed, but bound to the spec alone (or the text alone): does not verify.
  for (const preimage of [SPEC, TEXT]) {
    const r = await runCli(["spawn-send", "--tunnel", "t", "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", mintTicket(CONNECTOR_DIR, "spawn-send", preimage)]);
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /spawn-send ticket: ticket mismatch/);
    assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
  }
  const r = await runCli(["spawn-send", "--tunnel", "t", "--spec-file", f["bad.json"], "--text-file", f["text.md"], "--ticket-sha256", mintTicket(CONNECTOR_DIR, "spawn-send", `{not json\n${TEXT}`)]);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /spec file is not valid JSON/);
  assert.equal(r.fetches, 0); assert.deepEqual(r.connectorWrites, []);
});

test("spawn spec shape: malformed specs refuse as usage errors after the ticket check, before gate files or network", async () => {
  const bad = { "null.json": "null", "arr.json": "[]", "cfg.json": JSON.stringify({ config: "autoApprove" }), "wd.json": JSON.stringify({ workingDirectories: "/x" }), "cwd.json": JSON.stringify({ cwd: "/x" }), "typo.json": JSON.stringify({ workingDirectory: "/x" }) };
  const f = tmpFiles({ ...bad, "text.md": TEXT });
  for (const [name, spec] of Object.entries(bad)) {
    for (const argv of [
      ["spawn", "--tunnel", "t", "--spec-file", f[name], "--ticket-sha256", mintTicket(CONNECTOR_DIR, "spawn", spec)],
      ["spawn-send", "--tunnel", "t", "--spec-file", f[name], "--text-file", f["text.md"], "--ticket-sha256", mintTicket(CONNECTOR_DIR, "spawn-send", `${spec}\n${TEXT}`)],
    ]) {
      const r = await runCli(argv, ["writeEnabled"]);
      assert.equal(r.exitCode, 1, `${argv[0]} ${name}`);
      assert.match(r.err, /spec file must be a JSON object|"config" must be a JSON object|"workingDirectories" must be an array of strings|unknown top-level key "(cwd|workingDirectory)" \(accepted: /, `${argv[0]} ${name}`);
      assert.equal(r.fetches, 0, `${argv[0]} ${name}`); assert.deepEqual(r.connectorWrites, [], `${argv[0]} ${name}`);
    }
  }
});

test("kill-switch gating: every host command refuses while disconnected, zero network, zero gate writes", async () => {
  const f = tmpFiles({ "text.md": TEXT, "spec.json": SPEC });
  const cmds: string[][] = [
    ["probe"], ["sync", "--dry-run"], ["enrich"],
    ["prompt", "--tunnel", "t", "--session", SESSION_URI, "--text-file", f["text.md"], "--dry-run"],
    ["send", "--tunnel", "t", "--session", SESSION_URI, "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(TEXT)],
    ["spawn", "--tunnel", "t", "--spec-file", f["spec.json"], "--ticket-sha256", sha256Hex(SPEC)],
    ["spawn-send", "--tunnel", "t", "--spec-file", f["spec.json"], "--text-file", f["text.md"], "--ticket-sha256", sha256Hex(`${SPEC}\n${TEXT}`)],
    ["models", "--tunnel", "t"], ["agents", "--tunnel", "t"],
    ["fanout", "--tunnel", "t", "--anchor", SESSION_URI], ["read", "--tunnel", "t", "--session", SESSION_URI],
    ["wait", "--tunnel", "t", "--session", SESSION_URI],
  ];
  for (const argv of cmds) {
    const r = await runCli(argv, ["disconnected"]);
    assert.equal(r.exitCode, 1, argv[0]);
    assert.equal(r.err, DISCONNECTED_MESSAGE, argv[0]);
    assert.equal(r.out, "", argv[0]);
    assert.equal(r.fetches, 0, argv[0]); assert.deepEqual(r.connectorWrites, [], argv[0]);
  }
  // health is the one exception to "empty stdout": it prints its state-dir
  // roll-up first (a local read), then refuses with the same message.
  const h = await runCli(["health"], ["disconnected"]);
  assert.equal(h.exitCode, 1);
  assert.match(h.out, /^state {4}.*\npolicy .*\nlatch .*\nswitch {3}DISCONNECTED \(state-dir flag\)\nlog /);
  assert.equal(h.err, DISCONNECTED_MESSAGE);
  assert.equal(h.fetches, 0); assert.deepEqual(h.connectorWrites, []);
});

test("kill-switch gating: connection reports state; connect/disconnect toggle the flag", async () => {
  let r = await runCli(["connection"], ["disconnected"]);
  assert.match(r.out, /^disconnected —/); assert.equal(r.exitCode, undefined);
  r = await runCli(["connect"], ["disconnected"]);
  // The harness pins the state dir via AHP_DEVTUNNEL_HOME, so connect
  // removes only that dir's flag — a pinned client dir never reaches
  // outside itself to delete the legacy package-root flag.
  assert.deepEqual(r.connectorWrites, [`rm ${FLAG.disconnected}`]);
  r = await runCli(["disconnect"], []);
  assert.deepEqual(r.connectorWrites, [`write ${FLAG.disconnected}`, `chmod ${FLAG.disconnected}`]);
  assert.equal(r.fetches, 0);
});
