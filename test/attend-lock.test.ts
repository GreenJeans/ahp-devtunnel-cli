/** The attend lock: a pid in a lock file is honored only while it is a live
 *  attend for the same target. Dead pid, a pid now held by something else, a
 *  pid now held by an attend for another target, this process's own pid from
 *  an earlier life, and a real second attend. */
import { test, mock, after } from "node:test"; import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { main, setAttendAnswerRunner } from "../src/cli.js";
import { ATTEND_POLICY_ENV, ATTEND_POLICY_FILE, acquireLock, assertHeartbeatFree, lockFileFor } from "../src/attend.js";
import { identifyPid, isAttendArgs, processArgs, splitCommandLine } from "../src/attend-process.js";
import { TOKEN_ENV, parseDirectUrl } from "../src/direct.js";
import { SlowHost, TOKEN, until } from "./slow-host.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-attend-lock-"));
delete process.env[TOKEN_ENV]; delete process.env[ATTEND_POLICY_ENV];
const kids: ChildProcess[] = [];
after(() => { for (const k of kids) k.kill("SIGKILL"); rmSync(ROOT_TMP, { recursive: true, force: true }); });

const TARGET = "ws://127.0.0.1:9:/".replace(":/", "/");
const lockIn = (dir: string, target: string, pid: number) => writeFileSync(join(dir, lockFileFor(target)), JSON.stringify({ pid, target, startedAt: "2026-12-20T00:00:00.000Z" }) + "\n");
const pidIn = (dir: string, target: string) => (JSON.parse(readFileSync(join(dir, lockFileFor(target)), "utf8")) as { pid: number }).pid;
/** A live process that is not an attend. */
const bystander = (): number => { const k = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); kids.push(k); return k.pid as number; };
const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid as number;

function home(cadenceS = 1): string {
  const h = mkdtempSync(join(ROOT_TMP, "home-"));
  writeFileSync(join(h, ".host-label"), "lock-box\n");
  writeFileSync(join(h, ATTEND_POLICY_FILE), JSON.stringify({ sessions: {}, cadenceS }));
  writeFileSync(join(h, "token"), `${TOKEN}\n`);
  return h;
}
async function attend(h: string, url: string): Promise<{ exitCode: unknown; out: string; err: string }> {
  const out: string[] = [], err: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); }); mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const priorHome = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = h;
  setAttendAnswerRunner(undefined);
  try { await main(["attend", "--url", url, "--token-file", join(h, "token"), "--max-cycles", "1"]); return { exitCode: process.exitCode, out: out.join("\n"), err: err.join("\n") }; }
  finally { process.exitCode = prior; mock.restoreAll(); if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome; }
}

test("attend starts over a lock naming a dead pid, and over one naming a live process that is not an attend", { timeout: 60_000 }, async () => {
  const host = new SlowHost(); await host.start(); host.add("ahp-session:/a");
  try {
    const target = parseDirectUrl(host.url).url;
    for (const [pid, why] of [[deadPid(), "not running"], [bystander(), "running, but not an attend for this target"]] as const) {
      const h = home(); lockIn(h, target, pid);
      const r = await attend(h, host.url);
      assert.equal(r.exitCode, undefined, r.err);
      assert.ok(r.err.includes(`replaced a stale lock (pid ${pid} ${why})`), r.err);
      assert.match(r.out, /attend: stopped after 1 cycle\(s\)/);
      assert.ok(!existsSync(join(h, lockFileFor(target))), "released on exit");
    }
  } finally { await host.stop(); }
});

test("a second attend stands down while a real one is running, and leaves its lock alone", { timeout: 60_000 }, async () => {
  const host = new SlowHost(); await host.start(); host.add("ahp-session:/a");
  try {
    const target = parseDirectUrl(host.url).url; const h = home();
    const first = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "src", "cli.ts"), "attend", "--url", host.url, "--token-file", join(h, "token")], { cwd: join(import.meta.dirname, ".."), env: { ...process.env, AHP_DEVTUNNEL_HOME: h }, stdio: "ignore" });
    kids.push(first);
    await until(() => existsSync(join(h, "attend-heartbeat.json")), 30_000);
    assert.equal(pidIn(h, target), first.pid);
    assert.equal(identifyPid(first.pid as number, target), "attend");
    const asked = host.conns.length;
    const second = await attend(h, host.url);
    assert.equal(second.exitCode, 1);
    assert.match(second.err, new RegExp(`another attend \\(pid ${first.pid}\\) already holds .* one attend per target; refusing to start`));
    assert.doesNotMatch(second.out, /attend: target=/, "it never got as far as watching");
    assert.ok(host.conns.length >= asked);
    assert.equal(pidIn(h, target), first.pid, "the running attend still holds its lock");
    assert.equal(first.exitCode, null, "and is still running");
    // The same live attend holds no other target's lock: there, its pid is a reused one.
    assert.equal(identifyPid(first.pid as number, "ws://127.0.0.1:1/"), "other");
    assert.throws(() => assertHeartbeatFree(join(h, "attend-heartbeat.json"), "ws://127.0.0.1:1/"), /belongs to a live attend/);
  } finally { await host.stop(); }
});

test("this process's own pid in a lock it does not hold is a reused pid; in one it holds, it is itself", () => {
  const dir = mkdtempSync(join(ROOT_TMP, "own-"));
  lockIn(dir, TARGET, process.pid);
  const lock = acquireLock(dir, TARGET);
  assert.deepEqual([lock.replacedStale, lock.staleReason], [process.pid, "running, but not an attend for this target"]);
  assert.throws(() => acquireLock(dir, TARGET), /another attend \(pid \d+\) already holds/);
  lock.release();
  const again = acquireLock(dir, TARGET); assert.equal(again.replacedStale, null); again.release();
});

test("a live process that cannot be identified is not run over; an unreadable lock still refuses", () => {
  const dir = mkdtempSync(join(ROOT_TMP, "unk-")); const pid = bystander();
  lockIn(dir, TARGET, pid);
  assert.throws(() => acquireLock(dir, TARGET, () => "unknown"), (e: any) => e.code === "usage" && new RegExp(`names pid ${pid}, which is running but cannot be identified`).test(e.message));
  assert.equal(pidIn(dir, TARGET), pid, "the lock is untouched");
  writeFileSync(join(dir, lockFileFor(TARGET)), "garbage");
  assert.throws(() => acquireLock(dir, TARGET), /exists but is unreadable/);
});

test("a lock taken by another starter while the old one was being judged is not removed", () => {
  const dir = mkdtempSync(join(ROOT_TMP, "race-")); const winner = bystander();
  lockIn(dir, TARGET, 1_999_999_999);
  // While the dead pid is judged, another starter replaces the lock; that one is live.
  assert.throws(() => acquireLock(dir, TARGET, (pid) => { if (pid !== winner) { lockIn(dir, TARGET, winner); return "dead"; } return "attend"; }), new RegExp(`another attend \\(pid ${winner}\\)`));
  assert.equal(pidIn(dir, TARGET), winner);
});

test("a crashed attend's heartbeat naming a reused pid does not block another target", () => {
  const dir = mkdtempSync(join(ROOT_TMP, "hb-")); const p = join(dir, "hb.json");
  writeFileSync(p, JSON.stringify({ state: "running", target: "ws://127.0.0.1:1/", pid: bystander() }));
  assert.doesNotThrow(() => assertHeartbeatFree(p, TARGET));
});

test("isAttendArgs: Node running the attend command against this target, however it is installed", () => {
  const t = "ws://127.0.0.1:9191/";
  const table: [string, boolean][] = [
    ["node /usr/bin/ahp-devtunnel-cli attend --url ws://127.0.0.1:9191 --follow", true],
    ["/usr/bin/node /opt/cli/dist/cli.js attend --follow --url ws://127.0.0.1:9191/", true],
    [String.raw`"C:\Program Files\nodejs\node.exe" --import tsx "C:\my cli\src\cli.ts" attend --url ws://127.0.0.1:9191`, true],
    ["node /usr/bin/ahp-devtunnel-cli attend --url ws://127.0.0.1:9192 --follow", false],
    ["node /usr/bin/ahp-devtunnel-cli attend --tunnel abc", false],
    ["node /usr/bin/ahp-devtunnel-cli sessions --url ws://127.0.0.1:9191", false],
    ["node /srv/attend/server.js --url ws://127.0.0.1:9191", false],
    ["vim attend --url", false],
    ["", false],
  ];
  for (const [line, want] of table) assert.equal(isAttendArgs(splitCommandLine(line), t), want, line);
  assert.equal(isAttendArgs(["node", "cli.js", "attend", "--tunnel", "abc"], "tunnel:abc"), true);
  const own = processArgs(process.pid);
  assert.ok(own && own.length > 1, "the real process table answers for a live process");
  assert.equal(identifyPid(deadPid(), t), "dead");
});
