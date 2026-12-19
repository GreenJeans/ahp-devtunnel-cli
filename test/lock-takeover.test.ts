/** D-0393 / DP-14: stale `.write-enabled` takeover. An empty flag or one
 *  naming a dead pid on this host is taken over with a `lock-takeover`
 *  line (stderr + action log); a live pid's flag is never taken, nor is a
 *  flag whose liveness cannot be checked (no pid / another host). */
import { test } from "node:test"; import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os"; import { join } from "node:path";
import { GateFilesError, classifyFlag, flagContent, pidAlive, withWriteFlag, withWriteGateFiles, type TakeoverEvent } from "../src/gate-files.js";
import { ACTION_LOG_FILE } from "../src/action-log.js";

const SESSION_URI = "ahp-session:/3702c2a9-1071-4730-b12e-249236646373";
const tmp = () => mkdtempSync(join(tmpdir(), "ahp-takeover-"));
const flag = (dir: string) => join(dir, ".write-enabled");
/** A pid that existed and has exited (reaped): kill(pid, 0) → ESRCH. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(r.pid && !pidAlive(r.pid), "child pid is gone after exit");
  return r.pid;
}
const actionLog = (dir: string) => existsSync(join(dir, ACTION_LOG_FILE))
  ? readFileSync(join(dir, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { command: string; params: Record<string, unknown> })
  : [];

test("classifyFlag: empty / dead / live / legacy / foreign-host", () => {
  const alive = (p: number) => p === 42;
  assert.deepEqual(classifyFlag("", alive), { kind: "empty" });
  assert.deepEqual(classifyFlag("  \n", alive), { kind: "empty" });
  assert.equal(classifyFlag(flagContent("o", 7, hostname()), alive).kind, "dead-pid");
  assert.equal(classifyFlag(flagContent("o", 42, hostname()), alive).kind, "live-pid");
  assert.equal(classifyFlag("0b3c-uuid-only\n", alive).kind, "legacy");
  assert.equal(classifyFlag(flagContent("o", 7, "some-other-host"), alive, "this-host").kind, "foreign-host");
});

test("takeover: an empty .write-enabled is taken over, logged, and released after", async () => {
  const dir = tmp();
  writeFileSync(flag(dir), "");
  const warn: string[] = [];
  const inside = await withWriteFlag(dir, async () => readFileSync(flag(dir), "utf8"), { warn: (s) => warn.push(s) });
  assert.match(inside, new RegExp(` pid=${process.pid} host=`), "the flag now names this process");
  assert.equal(existsSync(flag(dir)), false, "released after fn");
  assert.equal(warn.length, 1); assert.match(warn[0], /^lock-takeover: .*\.write-enabled prior=empty newPid=\d+$/);
  const lines = actionLog(dir).filter((l) => l.command === "lock-takeover");
  assert.equal(lines.length, 1); assert.equal(lines[0].params.prior, "empty"); assert.equal(lines[0].params.priorPid, null);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".stale-") || f.includes(".new-")), [], "no sidecars left");
});

test("takeover: a flag naming a dead pid is taken over (send gate) and logged with that pid", async () => {
  const dir = tmp();
  const pid = deadPid();
  writeFileSync(flag(dir), flagContent("dead-owner", pid));
  const events: TakeoverEvent[] = [];
  const ran = await withWriteGateFiles(dir, SESSION_URI, async () => true, { onTakeover: (e) => events.push(e) });
  assert.equal(ran, true);
  assert.equal(events.length, 1);
  assert.deepEqual({ prior: events[0].prior, priorPid: events[0].priorPid, priorOwner: events[0].priorOwner }, { prior: "dead-pid", priorPid: pid, priorOwner: "dead-owner" });
  assert.equal(existsSync(flag(dir)), false); assert.equal(existsSync(join(dir, ".write-sessions")), false, "sessions restored");
});

test("takeover: the default sink writes the lock-takeover stderr line + action-log line for a dead pid", async () => {
  const dir = tmp();
  const pid = deadPid();
  writeFileSync(flag(dir), flagContent("dead-owner", pid));
  const warn: string[] = [];
  await withWriteFlag(dir, async () => {}, { warn: (s) => warn.push(s) });
  assert.match(warn[0], new RegExp(`^lock-takeover: .* prior=dead-pid pid=${pid} newPid=${process.pid}$`));
  const l = actionLog(dir).find((x) => x.command === "lock-takeover");
  assert.ok(l); assert.equal(l.params.prior, "dead-pid"); assert.equal(l.params.priorPid, pid);
});

test("refusal: a live pid's flag is never taken — fn never runs, flag untouched", async () => {
  const dir = tmp();
  const content = flagContent("live-owner", process.pid);
  writeFileSync(flag(dir), content);
  let ran = false; const events: TakeoverEvent[] = [];
  await assert.rejects(withWriteFlag(dir, async () => { ran = true; }, { onTakeover: (e) => events.push(e) }),
    (e: unknown) => e instanceof GateFilesError && new RegExp(`live pid ${process.pid}`).test((e as Error).message));
  await assert.rejects(withWriteGateFiles(dir, SESSION_URI, async () => { ran = true; }, { onTakeover: (e) => events.push(e) }), GateFilesError);
  assert.equal(ran, false); assert.deepEqual(events, []);
  assert.equal(readFileSync(flag(dir), "utf8"), content, "byte-identical");
  assert.equal(existsSync(join(dir, ".write-sessions")), false);
});

test("refusal: a legacy token-only flag and a foreign-host flag are not taken (liveness unknowable)", async () => {
  for (const content of ["8f1d-legacy-token\n", flagContent("o", deadPid(), "definitely-not-this-host")]) {
    const dir = tmp();
    writeFileSync(flag(dir), content);
    await assert.rejects(withWriteFlag(dir, async () => {}, { onTakeover: () => assert.fail("no takeover") }), GateFilesError);
    assert.equal(readFileSync(flag(dir), "utf8"), content);
  }
});

test("own flag: the created flag carries this pid, and cleanup still removes it by owner token", async () => {
  const dir = tmp();
  await withWriteFlag(dir, async () => {
    const st = classifyFlag(readFileSync(flag(dir), "utf8"));
    assert.equal(st.kind, "live-pid");
    assert.equal((st as { pid: number }).pid, process.pid);
  });
  assert.equal(existsSync(flag(dir)), false);
});
