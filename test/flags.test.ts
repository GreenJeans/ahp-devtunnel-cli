import { test } from "node:test"; import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url"; import { dirname, join } from "node:path";
import { COMMANDS, FlagError, validateFlags } from "../src/flags.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SEND = ["--tunnel", "t1", "--session", "ahp-session:/s1", "--text-file", "msg.txt", "--ticket-sha256", "abc"];
const SPAWN_SEND = ["--tunnel", "t1", "--spec-file", "spec.json", "--text-file", "msg.txt", "--ticket-sha256", "abc"];

const rejects = (cmd: string, rest: string[], re: RegExp) =>
  assert.throws(() => validateFlags(cmd, rest), (e: unknown) => e instanceof FlagError && re.test(e.message) && e.usage === COMMANDS[cmd].usage);

test("flags: valid send/spawn-send/prompt argv passes", () => {
  validateFlags("send", [...SEND, "--model", "m1", "--effort", "high", "--agent", "builder", "--dry-run"]);
  validateFlags("spawn-send", [...SPAWN_SEND, "--model", "m1", "--timeout-ms", "1000", "--dry-run"]);
  validateFlags("prompt", ["--tunnel", "t", "--session", "s", "--text-file", "f", "--dry-run", "--agent", "a"]);
  validateFlags("connection", []);
});

test("flags: trailing valueless --model aborts (no silent host default)", () => {
  rejects("send", [...SEND, "--model"], /--model requires a value/);
  rejects("prompt", ["--tunnel", "t", "--model"], /--model requires a value/);
  rejects("spawn-send", [...SPAWN_SEND, "--model"], /--model requires a value/);
});

test("flags: value flag followed by another flag aborts", () => {
  rejects("send", [...SEND, "--model", "--dry-run"], /--model requires a value/);
  rejects("send", [...SEND, "--agent"], /--agent requires a value/);
  rejects("send", [...SEND, "--agent", "--dry-run"], /--agent requires a value/);
});

test("flags: --agent on spawn-send aborts (agent belongs in the ticketed spec)", () => {
  rejects("spawn-send", [...SPAWN_SEND, "--agent", "builder"], /unknown or unsupported flag for spawn-send: --agent/);
});

test("flags: unknown flag aborts", () => {
  rejects("send", [...SEND, "--modle", "m1"], /unknown or unsupported flag for send: --modle/);
  rejects("spawn", ["--tunnel", "t", "--model", "m1"], /unsupported flag for spawn: --model/);
  rejects("hosts", ["--tunnel", "t"], /unsupported flag for hosts: --tunnel/);
});

test("flags: --effort without --model, repeats, stray args, --k=v abort", () => {
  rejects("send", [...SEND, "--effort", "high"], /--effort requires --model/);
  rejects("send", [...SEND, "--model", "a", "--model", "b"], /--model given more than once/);
  rejects("send", [...SEND, "stray"], /unexpected argument/);
  rejects("send", [...SEND, "--model=m1"], /use "--model <value>"/);
});

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "src", "cli.ts"), ...args], { cwd: ROOT, encoding: "utf8", timeout: 20_000 });
}

test("cli: valueless --model aborts nonzero with usage, before any I/O", () => {
  const r = cli("send", ...SEND, "--model");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--model requires a value/);
  assert.match(r.stderr, /Usage: ahp-devtunnel-cli send /);
  assert.equal(r.stdout, "");
});

test("cli: --agent on spawn-send aborts nonzero with usage", () => {
  const r = cli("spawn-send", ...SPAWN_SEND, "--agent", "builder");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unsupported flag for spawn-send: --agent/);
  assert.match(r.stderr, /Usage: ahp-devtunnel-cli spawn-send /);
});

test("cli: unknown flag aborts nonzero with usage", () => {
  const r = cli("probe", "--bogus");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown or unsupported flag for probe: --bogus/);
  assert.match(r.stderr, /Usage: ahp-devtunnel-cli probe/);
});

test("flags: --mode accepted on send/prompt, rejected on spawn-send", () => {
  validateFlags("send", [...SEND, "--mode", "queue"]);
  validateFlags("prompt", ["--tunnel", "t", "--session", "s", "--text-file", "f", "--dry-run", "--mode", "steer"]);
  assert.match(COMMANDS["send"].usage, /\[--mode immediate\|queue\|steer\|stop-and-send\]/);
  assert.match(COMMANDS["prompt"].usage, /\[--mode immediate\|queue\|steer\|stop-and-send\]/);
  rejects("send", [...SEND, "--mode"], /--mode requires a value/);
  rejects("spawn-send", [...SPAWN_SEND, "--mode", "queue"], /unsupported flag for spawn-send: --mode/);
});
