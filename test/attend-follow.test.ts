/** Attend follow mode (B1b, D-0052): the host stream as attend's primary
 *  input, poll as the alarmed fallback only.
 *  - FollowInbox: transitions are ordered and delivered before wakes;
 *    wakes coalesce per session keeping the earliest time.
 *  - The loop: a stream wake reads exactly the woken sessions (targeted,
 *    scoped — nothing else resolves), gate_opened carries observed_via +
 *    wake_ts; a quiet follow cadence beats the heartbeat without reading;
 *    stream down raises driver_mode_alarm (event + heartbeat) and polls;
 *    stream up clears it with driver_mode_cleared and reconciles.
 *  - Same decisions: one gate sequence, decided under poll and under
 *    follow, gets identical decision records.
 *  The root-stream follower itself (connect, ping, reconnect) is tested
 *  against a fake host in attend-follow-stream.test.ts. */
import { test, after } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import {
  ATTEND_ACTIONS_FILE, DRIVER_MODE_ALARM, FollowInbox, parseAttendPolicy, runAttendLoop, commandShapeOf,
  type AnswerOutcome, type AnswerRequest, type CycleRead, type GateStreamEvent, type Heartbeat,
} from "../src/attend.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-attend-follow-"));
after(() => rmSync(ROOT_TMP, { recursive: true, force: true }));

const okOutcome = (req: AnswerRequest): AnswerOutcome => ({ result: "ok", code: null, exitCode: 0, verified: true, resolution: "running", message: null, ticketSha256: req.ticketSha256 });
const tc = (id: string, turnId = "t1") => ({ kind: "tool-confirmation", id, turnId, commandShape: commandShapeOf({ kind: "tool-confirmation", toolInput: `echo ${id}` }) });
type G = ReturnType<typeof tc>;
/** A read of the given sessions (each with its open gates); `scope` set = targeted. */
const readOf = (sessions: Record<string, G[]>, scope?: string[]): CycleRead => {
  const uris = Object.keys(sessions);
  return {
    sessions: uris.length,
    waiting: uris.filter((u) => sessions[u].length).map((u) => ({ uri: u, gates: sessions[u] })),
    presence: { readable: uris, unreadable: [], complete: !scope },
    sessionStates: Object.fromEntries(uris.map((u) => [u, sessions[u].length ? { status: "input_needed", activeTurnId: "t1" } : { status: "in_progress", activeTurnId: "t1" }])),
    ...(scope ? { scope } : {}),
  };
};

/** Drive the loop in follow mode. `script[i]` runs after cycle i's read
 *  (it may push stream signals) and returns that read. */
async function runFollow(policyJson: object, script: Array<(ctx: { kind: "full" | "targeted"; uris: string[] | null; inbox: FollowInbox; hb: () => Heartbeat }) => CycleRead>, opts: { answer?: (r: AnswerRequest) => Promise<AnswerOutcome>; signal?: AbortSignal; maxCycles?: number; beforeStart?: (inbox: FollowInbox) => void } = {}) {
  const dir = mkdtempSync(join(ROOT_TMP, "f-"));
  const policy = parseAttendPolicy(JSON.stringify({ cadenceS: 1, ...policyJson }), join(dir, "p.json"), dir);
  const inbox = new FollowInbox();
  const reads: { kind: "full" | "targeted"; uris: string[] | null }[] = [];
  const logs: string[] = [];
  const hb = () => JSON.parse(readFileSync(policy.heartbeat, "utf8")) as Heartbeat;
  let i = 0;
  const step = (kind: "full" | "targeted", uris: string[] | null) => { reads.push({ kind, uris }); const f = script[i++]; return f({ kind, uris, inbox, hb }); };
  opts.beforeStart?.(inbox);
  const summary = await runAttendLoop({
    policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: opts.maxCycles ?? script.length, signal: opts.signal,
    read: async () => step("full", null),
    follow: { inbox, readSessions: async (uris) => step("targeted", uris) },
    ticketFor: (s, g) => `ticket:${s}:${g}`,
    answer: async (req) => (opts.answer ?? (async (r) => okOutcome(r)))(req),
    host: { label: "box", source: "config" }, log: (l) => logs.push(l),
  });
  const evFile = policy.gateEventFile;
  const events = existsSync(evFile) ? readFileSync(evFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as GateStreamEvent & Record<string, any>) : [];
  const ap = join(dir, ATTEND_ACTIONS_FILE);
  const actions = existsSync(ap) ? readFileSync(ap, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>) : [];
  return { reads, events, actions, logs, summary, heartbeat: hb(), dir };
}

const A = "ahp-session:/a"; const B = "ahp-session:/b";
const COVER_A = { sessions: { [A]: { answer: ["tool-confirmation"] } } };

// ---- FollowInbox ----------------------------------------------------------------

test("inbox: transitions are delivered in order before wakes; wakes coalesce per session keeping the earliest time", async () => {
  const ib = new FollowInbox(); const sig = new AbortController().signal;
  ib.wake(A, 100); ib.wake(B, 150); ib.wake(A, 200);
  ib.down("socket closed"); ib.up();
  assert.deepEqual(await ib.next(0, sig), { kind: "down", reason: "socket closed" });
  assert.deepEqual(await ib.next(0, sig), { kind: "up" });
  const w = await ib.next(0, sig);
  assert.equal(w?.kind, "wake");
  assert.deepEqual(w?.kind === "wake" && w.sessions !== "all" ? [...w.sessions] : null, [[A, 100], [B, 150]], "earliest wake per session kept");
  assert.equal(await ib.next(0, sig), null, "drained");
  ib.wake(A, 1); ib.wake(null, 2);
  assert.deepEqual(await ib.next(0, sig), { kind: "wake", sessions: "all" }, "a catalog wake subsumes the per-session wakes");
  assert.equal(await ib.next(0, sig), null);
});

test("inbox: next() wakes on a push, times out to null, and returns null on abort", async () => {
  const ib = new FollowInbox();
  const t0 = Date.now();
  setTimeout(() => ib.wake(A, 7), 30);
  const got = await ib.next(5_000, new AbortController().signal);
  assert.ok(Date.now() - t0 < 1_000, "woken by the push, not the timeout");
  assert.equal(got?.kind, "wake");
  assert.equal(await ib.next(20, new AbortController().signal), null, "timeout");
  const ac = new AbortController(); setTimeout(() => ac.abort(), 20);
  assert.equal(await ib.next(null, ac.signal), null, "abort");
});

// ---- the loop in follow mode ---------------------------------------------------------

test("follow: a stream wake reads only the woken session and decides its gate at once; gate_opened carries observed_via stream + wake_ts", async () => {
  const wakeAt = Date.parse("2026-12-17T08:00:00.000Z");
  const r = await runFollow(COVER_A, [
    // 1: start-of-run reconcile; B already has a gate open (escalated: not covered).
    ({ inbox }) => { inbox.up(); return readOf({ [A]: [], [B]: [tc("b1")] }); },
    // 2: the stream came up — reconcile; then A's summary changes on the stream.
    ({ inbox }) => { inbox.wake(A, wakeAt); return readOf({ [A]: [], [B]: [tc("b1")] }); },
    // 3: targeted read of A only: its gate is decided; B (not read) stays open.
    ({ kind, uris }) => { assert.deepEqual([kind, uris], ["targeted", [A]]); return readOf({ [A]: [tc("a1")] }, [A]); },
  ]);
  assert.deepEqual(r.reads.map((x) => x.kind), ["full", "full", "targeted"]);
  const opened = r.events.filter((e) => e.type === "gate_opened");
  assert.deepEqual(opened.map((e) => [e.gate.gateId, e.observed_via, e.wake_ts ?? null]), [
    ["b1", "reconcile", null],
    ["a1", "stream", "2026-12-17T08:00:00.000Z"],
  ]);
  assert.deepEqual(r.actions.map((a) => [a.gateId, a.decision, a.basis]), [["b1", "escalated", "session-uncovered"], ["a1", "answered", "policy-covered"]]);
  assert.ok(!r.events.some((e) => e.type === "gate_resolved" && e.gate.gateId === "b1"), "a targeted read of A resolves nothing in B");
  assert.ok(!r.events.some((e) => e.type === "driver_mode_alarm"), "connecting → follow raises no alarm");
  assert.deepEqual([r.heartbeat.driverMode, r.heartbeat.driverAlarm, r.heartbeat.lastCycle?.via], ["follow", null, "stream"]);
});

test("follow: a quiet cadence beats the heartbeat but never reads (follow mode does not poll)", async () => {
  const ac = new AbortController();
  let beatsSeen = 0;
  const r = await runFollow({ sessions: {} }, [
    ({ inbox }) => { inbox.up(); return readOf({ [A]: [] }); },
    ({ hb }) => {
      // No wake: after > 2 cadences the loop must still be waiting, having beaten.
      let first = "";
      setTimeout(() => { first = hb().lastBeat; }, 400); // after this cycle's own end beat
      setTimeout(() => { if (hb().lastBeat !== first) beatsSeen++; ac.abort(); }, 2_300);
      return readOf({ [A]: [] });
    },
  ], { signal: ac.signal, maxCycles: 10 });
  assert.equal(r.reads.length, 2, "no read after the reconcile: the stream was quiet");
  assert.equal(beatsSeen, 1, "the heartbeat advanced while waiting on the stream");
  assert.equal(r.heartbeat.state, "stopped");
});

test("follow: stream down raises driver_mode_alarm (event + heartbeat) and polls at once; recovery clears it with driver_mode_cleared and reconciles", async () => {
  const hbs: Heartbeat[] = [];
  const r = await runFollow(COVER_A, [
    ({ inbox }) => { inbox.up(); return readOf({ [A]: [] }); },                       // 1 start
    ({ inbox }) => { inbox.down("stream ended (connection closed)"); return readOf({ [A]: [] }); }, // 2 reconcile after up
    ({ kind, hb }) => { hbs.push(hb()); assert.equal(kind, "full"); return readOf({ [A]: [tc("a1")] }); },          // 3 fallback poll (immediate)
    ({ kind, inbox }) => { assert.equal(kind, "full"); inbox.up(); return readOf({ [A]: [tc("a1")] }); },          // 4 fallback poll (cadence)
    ({ kind, hb }) => { hbs.push(hb()); assert.equal(kind, "full"); return readOf({ [A]: [] }); },                 // 5 reconcile after recovery
  ]);
  const drv = r.events.filter((e) => e.type === "driver_mode_alarm" || e.type === "driver_mode_cleared");
  assert.deepEqual(drv.map((e) => [e.type, e.driver.mode, e.driver.previous, e.driver.alarm, e.driver.reason]), [
    ["driver_mode_alarm", "fallback", "follow", DRIVER_MODE_ALARM, "stream ended (connection closed)"],
    ["driver_mode_cleared", "follow", "fallback", null, "stream up"],
  ]);
  const cleared = drv[1];
  assert.equal(cleared.driver.alarmRaisedAt, drv[0].ts, "the clear names the alarm it clears");
  assert.ok(typeof cleared.driver.fallback_ms === "number" && cleared.driver.fallback_ms >= 900, "about one cadence in fallback");
  assert.equal(drv[0].gate.target, "ws://h:1"); assert.equal(drv[0].gate.sessionUri, null);
  assert.deepEqual([hbs[0].driverMode, hbs[0].driverAlarm], ["fallback", DRIVER_MODE_ALARM], "the heartbeat carries the alarm while in fallback");
  assert.deepEqual([hbs[1].driverMode, hbs[1].driverAlarm], ["follow", null], "and drops it on recovery");
  const opened = r.events.find((e) => e.type === "gate_opened");
  assert.equal(opened?.observed_via, "poll", "a gate seen in fallback says so");
  assert.equal(opened?.wake_ts, undefined);
  assert.deepEqual(r.actions.map((a) => [a.gateId, a.decision]), [["a1", "answered"]], "fallback still decides (once)");
  assert.ok(r.logs.some((l) => l.startsWith(`error ${DRIVER_MODE_ALARM}`)));
});

test("follow: a stream that never comes up raises the alarm from connecting (no silent poll)", async () => {
  const r = await runFollow({ sessions: {} }, [
    ({ inbox }) => { inbox.down("connect failed: ECONNREFUSED"); return readOf({ [A]: [] }); },
    ({ kind }) => { assert.equal(kind, "full"); return readOf({ [A]: [] }); },
  ]);
  const alarm = r.events.find((e) => e.type === "driver_mode_alarm");
  assert.deepEqual([alarm?.driver.previous, alarm?.driver.reason], ["connecting", "connect failed: ECONNREFUSED"]);
  assert.equal(r.heartbeat.driverAlarm, DRIVER_MODE_ALARM);
});

test("follow: a failed targeted read is retried as a targeted read of the same session, not as a full read", async () => {
  let n = 0;
  const r = await runFollow({ sessions: {} }, [
    ({ inbox }) => { inbox.up(); return readOf({ [A]: [] }); },
    ({ inbox }) => { inbox.wake(A); return readOf({ [A]: [] }); },
    () => { n++; throw new Error("socket hang up"); },
    ({ kind, uris }) => { assert.deepEqual([kind, uris], ["targeted", [A]]); return readOf({ [A]: [] }, [A]); },
  ]);
  assert.equal(n, 1);
  assert.deepEqual(r.reads.map((x) => x.kind), ["full", "full", "targeted", "targeted"]);
  assert.equal(r.summary.failedCycles, 1);
});

test("poll mode is unchanged: no driver events, no provenance fields, heartbeat names the poll mode", async () => {
  const dir = mkdtempSync(join(ROOT_TMP, "p-"));
  const policy = parseAttendPolicy(JSON.stringify({ ...COVER_A }), join(dir, "p.json"), dir);
  await runAttendLoop({
    policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: 2, sleep: async () => {},
    read: async () => readOf({ [A]: [tc("a1")] }), ticketFor: () => "t", answer: async (r) => okOutcome(r), host: { label: null, source: "x" },
  });
  const events = readFileSync(policy.gateEventFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(events.every((e) => !("observed_via" in e) && !("wake_ts" in e) && !String(e.type).startsWith("driver_")));
  const hb = JSON.parse(readFileSync(policy.heartbeat, "utf8")) as Heartbeat;
  assert.deepEqual([hb.driverMode, hb.driverAlarm], ["poll", null]);
  assert.equal(hb.lastCycle?.via, undefined);
});

test("same decisions: one gate sequence decided under poll and under follow gets identical decision records", async () => {
  const policyJson = { sessions: { [A]: { answer: ["tool-confirmation"] }, [B]: { answer: ["tool-confirmation"], humanTicketed: true }, "*": { answer: [] } } };
  const C = "ahp-session:/c";
  const input = { kind: "input", id: "i1", turnId: "t1" } as unknown as G;
  // The gates, as the host shows them over time.
  const states: Record<string, G[]>[] = [
    { [A]: [], [B]: [], [C]: [] },
    { [A]: [tc("a1")], [B]: [], [C]: [] },
    { [A]: [tc("a1")], [B]: [tc("b1")], [C]: [input] },
    { [A]: [], [B]: [tc("b1")], [C]: [tc("c1")] },
  ];
  const answers = (r: AnswerRequest): Promise<AnswerOutcome> => Promise.resolve(okOutcome(r));
  // Poll: one full read per state.
  const pdir = mkdtempSync(join(ROOT_TMP, "same-p-"));
  const ppolicy = parseAttendPolicy(JSON.stringify(policyJson), join(pdir, "p.json"), pdir);
  let i = 0;
  await runAttendLoop({ policy: ppolicy, target: "ws://h:1", stateDir: pdir, dryRun: false, maxCycles: states.length, sleep: async () => {}, read: async () => readOf(states[i++]), ticketFor: (s, g) => `t:${s}:${g}`, answer: answers, host: { label: null, source: "x" } });
  // Follow: the same states, reached through stream wakes and targeted reads.
  const changed = (k: number) => Object.keys(states[k]).filter((u) => JSON.stringify(states[k][u]) !== JSON.stringify(states[k - 1][u]));
  const sub = (k: number, uris: string[]) => Object.fromEntries(uris.map((u) => [u, states[k][u]]));
  const f = await runFollow(policyJson, [
    ({ inbox }) => { inbox.up(); return readOf(states[0]); },
    ({ inbox }) => { for (const u of changed(1)) inbox.wake(u); return readOf(states[0]); },
    ({ uris, inbox }) => { for (const u of changed(2)) inbox.wake(u); return readOf(sub(1, uris!), uris!); },
    ({ uris, inbox }) => { for (const u of changed(3)) inbox.wake(u); return readOf(sub(2, uris!), uris!); },
    ({ uris }) => readOf(sub(3, uris!), uris!),
  ], { answer: answers });
  const strip = (a: Record<string, any>) => [a.sessionUri, a.gateId, a.kind, a.decision, a.basis, a.policyEntry, a.answerOutcome?.result ?? null];
  const poll = readFileSync(join(pdir, ATTEND_ACTIONS_FILE), "utf8").trim().split("\n").map((l) => strip(JSON.parse(l)));
  assert.deepEqual(f.actions.map(strip), poll);
  assert.deepEqual(poll.map((p) => [p[1], p[3], p[4]]), [
    ["a1", "answered", "policy-covered"], ["b1", "escalated", "human-ticketed"], ["i1", "escalated", "kind-excluded"], ["c1", "escalated", "kind-uncovered"],
  ]);
});
