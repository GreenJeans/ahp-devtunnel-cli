/** Attend's reads when the host is too slow to read in full: what a failed or
 *  short read does to the next one, cancelling at the bound, partial results,
 *  and the alarm. The first half drives the loop with injected reads; the
 *  second runs `attend --follow` against a host double that cannot finish a
 *  full read inside the bound (test/slow-host.ts). */
import { test, mock, after } from "node:test"; import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { main, setAttendAnswerRunner, setAttendReadTimeout } from "../src/cli.js";
import { ATTEND_ACTIONS_FILE, ATTEND_POLICY_ENV, ATTEND_POLICY_FILE, FollowInbox, READ_ALARM, READ_TIMEOUT_MS, parseAttendPolicy, runAttendLoop, type AnswerRequest, type AttendDeps, type CycleRead, type GateStreamEvent, type Heartbeat, type ObservedGate } from "../src/attend.js";
import { BACKLOG_CHUNK, OwedReads, UNREADABLE_TRIES, boundedRead, readNothing } from "../src/attend-reads.js";
import { TOKEN_ENV } from "../src/direct.js";
import { SlowHost, TOKEN, chatOf, until } from "./slow-host.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-attend-reads-"));
delete process.env[TOKEN_ENV]; delete process.env[ATTEND_POLICY_ENV];
after(() => rmSync(ROOT_TMP, { recursive: true, force: true }));

const A = "ahp-session:/a", B = "ahp-session:/b", C = "ahp-session:/c";
const gate = (id: string): ObservedGate => ({ kind: "tool-confirmation", id, turnId: "t1", commandShape: null });
const readOf = (sessions: Record<string, ObservedGate[]>, o: Partial<CycleRead> & { unreadable?: string[] } = {}): CycleRead => {
  const { unreadable = [], ...rest } = o; const uris = Object.keys(sessions);
  return { sessions: uris.length + unreadable.length, waiting: uris.filter((u) => sessions[u].length).map((u) => ({ uri: u, gates: sessions[u] })), presence: { readable: uris, unreadable, complete: !rest.scope }, ...rest };
};
const cutShort = (sessions: Record<string, ObservedGate[]>, unread: string[], o: Partial<CycleRead> = {}) => readOf(sessions, { unread, unreadable: unread, ...o });

type Step = (c: { kind: "full" | "single"; uris: string[]; inbox: FollowInbox; hb: () => Heartbeat; signal: AbortSignal }) => CycleRead | Promise<CycleRead>;
async function drive(script: Step[], over: Partial<AttendDeps> & { poll?: boolean } = {}) {
  const { poll, ...deps } = over;
  const dir = mkdtempSync(join(ROOT_TMP, "loop-"));
  const policy = parseAttendPolicy(JSON.stringify({ cadenceS: 1, sessions: { "*": { answer: ["tool-confirmation"] } } }), join(dir, "p.json"), dir);
  const inbox = new FollowInbox(); const reads: [string, string[]][] = []; const answered: string[] = []; const logs: string[] = []; const events: GateStreamEvent[] = [];
  const hb = () => JSON.parse(readFileSync(policy.heartbeat, "utf8")) as Heartbeat;
  let i = 0;
  const step = async (kind: "full" | "single", uris: string[], signal: AbortSignal) => { reads.push([kind, uris]); return script[i++]({ kind, uris, inbox, hb, signal }); };
  const readSessions = (uris: string[], signal: AbortSignal) => step("single", uris, signal);
  const summary = await runAttendLoop({
    policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: script.length, read: (signal) => step("full", [], signal),
    ...(poll ? { readSessions, sleep: async () => {} } : { follow: { inbox, readSessions } }),
    ticketFor: () => "t", answer: async (r: AnswerRequest) => { answered.push(r.gateId); return { result: "ok", code: null, exitCode: 0, verified: true, resolution: "running", message: null, ticketSha256: "t" }; },
    host: { label: "box", source: "config" }, log: (l) => logs.push(l), gateEvents: { emit: (e) => { events.push(e); }, flush: async () => {} }, ...deps,
  });
  return { reads, answered, logs, events, summary, hb: hb() };
}
const fail = (): never => { throw new Error("read timed out after 30000ms"); };

// ---- what is read after a read that failed ------------------------------------

test("a failed full read does not take single-session reads away: a woken session is read by itself at once, and its gate answered", async () => {
  const r = await drive([
    ({ inbox }) => { inbox.up(); return fail(); },
    ({ inbox }) => { inbox.wake(A, 1000); return fail(); },                    // reconcile after up fails too; A changes meanwhile
    ({ inbox }) => { inbox.wake(B, 2000); return readOf({ [A]: [gate("ga")] }, { scope: [A] }); },
    () => readOf({ [B]: [gate("gb")] }, { scope: [B] }),
  ]);
  assert.deepEqual(r.reads, [["full", []], ["full", []], ["single", [A]], ["single", [B]]]);
  assert.deepEqual(r.answered, ["ga", "gb"]);
  assert.equal(r.summary.failedCycles, 2);
  const opened = r.events.find((e) => e.type === "gate_opened") as any;
  assert.deepEqual([opened.observed_via, opened.wake_ts], ["stream", new Date(1000).toISOString()]);
});

test("wakes a full read was meant to cover are read one by one when it fails, with their own wake time", async () => {
  const r = await drive([
    ({ inbox }) => { inbox.wake(A, 5000); inbox.wake(null); return readOf({}); }, // A changed, then the catalogue did
    () => fail(),                                                               // the full read for both
    () => readOf({ [A]: [gate("ga")] }, { scope: [A] }),
  ]);
  assert.deepEqual(r.reads, [["full", []], ["full", []], ["single", [A]]]);
  assert.equal((r.events.find((e) => e.type === "gate_opened") as any).wake_ts, new Date(5000).toISOString());
});

test("a full read that failed is tried again later, without holding up wakes", async () => {
  const t0 = Date.now();
  const r = await drive([
    ({ inbox }) => { inbox.up(); return readOf({ [A]: [] }); },
    () => fail(),
    () => readOf({ [A]: [] }), // one cadence later
  ]);
  assert.deepEqual(r.reads.map(([k]) => k), ["full", "full", "full"]);
  assert.ok(Date.now() - t0 >= 900, "not at once: a host that just failed gets a cadence of rest");
});

test("a busy stream cannot starve a read that is owed", async () => {
  let n = 0;
  const wake: Step = ({ inbox, uris, kind }) => { inbox.wake(A, ++n); return kind === "full" ? readOf({ [A]: [] }) : readOf(Object.fromEntries(uris.map((u) => [u, []])), { scope: uris }); };
  const r = await drive([({ inbox }) => { inbox.wake(A, ++n); return cutShort({ [A]: [] }, [B, C]); }, wake, wake, wake]);
  assert.deepEqual(r.reads.slice(1), [["single", [A]], ["single", [B, C]], ["single", [A]]]);
});

test("a catalogue change while a full read is still being worked through waits for it, then gets one full read", async () => {
  const r = await drive([
    ({ inbox }) => { inbox.wake(null); return cutShort({ [A]: [] }, [B, C]); },
    ({ inbox, uris }) => { inbox.wake(null); return readOf(Object.fromEntries(uris.map((u) => [u, []])), { scope: uris }); },
    () => readOf({ [A]: [], [B]: [], [C]: [] }),
  ]);
  assert.deepEqual(r.reads, [["full", []], ["single", [B, C]], ["full", []]]);
});

test("the stream coming up during a first full read that falls short: that read is finished, then one full read reconciles", async () => {
  const r = await drive([
    ({ inbox }) => { inbox.up(); return cutShort({ [A]: [] }, [B, C]); },
    ({ uris }) => readOf(Object.fromEntries(uris.map((u) => [u, []])), { scope: uris }),
    () => readOf({ [A]: [], [B]: [], [C]: [] }),
  ]);
  assert.deepEqual(r.reads, [["full", []], ["single", [B, C]], ["full", []]]);
  assert.equal(r.hb.driverMode, "follow");
});

// ---- partial results ----------------------------------------------------------

test("a full read cut short is used: what it read is decided, the rest is read next, and an unread session's open gate is left alone", async () => {
  const r = await drive([
    ({ inbox }) => { inbox.up(); return readOf({ [A]: [], [B]: [gate("gb")] }); },
    () => cutShort({ [A]: [gate("ga")] }, [B, C]),
    ({ hb }) => { assert.deepEqual([hb().lastCycle?.ok, hb().lastCycle?.unread], [true, 2]); return readOf({ [B]: [gate("gb")], [C]: [gate("gc")] }, { scope: [B, C] }); },
  ]);
  assert.deepEqual(r.reads, [["full", []], ["full", []], ["single", [B, C]]]);
  assert.deepEqual(r.answered, ["gb", "ga", "gc"]);
  assert.equal(r.events.filter((e) => e.type === "gate_resolved").length, 0, "B was not read: its gate is not resolved");
  assert.equal(r.summary.failedCycles, 0);
  assert.equal(r.hb.lastCycle?.unread, undefined, "nothing left");
  assert.ok(r.logs.some((l) => /cycle 2: partial read: 1 session\(s\) read, 2 not reached/.test(l)));
});

test("poll mode finishes a cut-short read before it starts over", async () => {
  const r = await drive([() => cutShort({ [A]: [] }, [B]), () => readOf({ [B]: [gate("gb")] }, { scope: [B] }), () => readOf({ [A]: [], [B]: [gate("gb")] })], { poll: true });
  assert.deepEqual(r.reads, [["full", []], ["single", [B]], ["full", []]]);
  assert.deepEqual(r.answered, ["gb"]);
});

test("sessions the host no longer has fail nothing and are not read again", async () => {
  const r = await drive([
    ({ inbox }) => { inbox.up(); return readOf({ [A]: [] }, { gone: [B, C], unreadable: [B, C] }); },
    ({ inbox }) => { setTimeout(() => inbox.wake(B, 1), 1_300); return readOf({ [A]: [] }, { gone: [B, C], unreadable: [B, C] }); },
    () => readOf({}, { gone: [B], unreadable: [B], scope: [B] }), // even alone, a gone session is an answer
  ]);
  assert.deepEqual(r.reads, [["full", []], ["full", []], ["single", [B]]]);
  assert.equal(r.summary.failedCycles, 0);
});

// ---- cancelling -----------------------------------------------------------------

test("boundedRead: the signal aborts at the bound; what the read then returns is the result; silence or an error is a timeout", async () => {
  let aborted = 0;
  const partial = await boundedRead((s) => new Promise((res) => s.addEventListener("abort", () => { aborted++; res(readOf({ [A]: [] })); })), 30);
  assert.deepEqual([aborted, partial.presence?.readable], [1, [A]]);
  await assert.rejects(boundedRead((s) => new Promise((_, rej) => s.addEventListener("abort", () => rej(new Error("client closed")))), 30), /^Error: read timed out after 30ms$/);
  await assert.rejects(boundedRead(() => new Promise(() => {}), 30), /^Error: read timed out after 30ms$/);
  await assert.rejects(boundedRead(async () => { throw new Error("socket hang up"); }, 5_000), /socket hang up/);
  assert.equal(READ_TIMEOUT_MS, 30_000, "the bound itself is unchanged");
});

// ---- the alarm --------------------------------------------------------------------

test("three failed cycles in a row raise READ-FAILING once, on the log and the heartbeat; a good read clears it; no gate event carries it", async () => {
  const seen: (string | null)[] = [];
  const look = (hb: () => Heartbeat) => { const h = hb(); assert.equal(h.alert, h.readAlarm); seen.push(h.readAlarm); };
  const r = await drive([fail, ({ hb }) => { look(hb); return fail(); }, ({ hb }) => { look(hb); return fail(); }, ({ hb }) => { look(hb); return fail(); }, ({ hb }) => { look(hb); return readOf({ [A]: [] }); }], { poll: true });
  assert.deepEqual(seen, [null, null, READ_ALARM, READ_ALARM]);
  assert.deepEqual([r.hb.readAlarm, r.hb.alert, r.hb.failedInARow], [null, null, 0]);
  assert.equal(r.logs.filter((l) => l.startsWith(`error ${READ_ALARM}: 3 failed cycles in a row`)).length, 1);
  assert.equal(r.logs.filter((l) => l.startsWith(`${READ_ALARM} cleared`)).length, 1);
  assert.deepEqual(r.events, []);
  const two = await drive([fail, fail, () => readOf({ [A]: [] }), fail, fail], { poll: true });
  assert.ok(!two.logs.some((l) => l.includes(READ_ALARM)), "two in a row, twice, is not three in a row");
});

test("full reads that never get through the listing raise the alarm even while single-session reads succeed between them", async () => {
  const one: Step = ({ uris }) => readOf(Object.fromEntries(uris.map((u) => [u, []])), { scope: uris });
  // While it fails, A changes and a session is removed (a catalogue change).
  const full: Step = ({ inbox }) => { inbox.wake(A, 1); inbox.wake(null); return fail(); };
  const r = await drive([full, one, full, one, full, one]);
  assert.deepEqual(r.reads.map(([k]) => k), ["full", "single", "full", "single", "full", "single"], "a catalogue change does not start another full read at once");
  assert.equal(r.hb.failedInARow, 0);
  assert.equal(r.hb.readAlarm, READ_ALARM);
  assert.ok(r.logs.some((l) => /3 full reads in a row never got through the host's session listing/.test(l)));
});

// ---- the queue of owed reads --------------------------------------------------------

test("owed reads: chunks, back-off, giving up on an unchanged unreadable session but never on a woken one", () => {
  let t = 0; const o = new OwedReads(1_000, () => t);
  const many = Array.from({ length: BACKLOG_CHUNK + 5 }, (_, i) => `ahp-session:/n${i}`);
  o.settle({ full: true, wanted: new Map(), read: cutShort({}, many), failed: false, polling: false });
  const first = o.next(true); assert.ok(first && first !== "full"); assert.equal(first.sessions.size, BACKLOG_CHUNK);
  o.settle({ full: false, wanted: first.sessions, read: null, failed: true, polling: false });
  assert.equal(o.next(true), null); assert.equal(o.dueIn(true), 1_000, "no progress: rest a cadence");
  t = 1_000; o.settle({ full: false, wanted: first.sessions, read: null, failed: true, polling: false }); assert.equal(o.dueIn(true), 2_000, "then two");
  t = 3_000; o.settle({ full: false, wanted: first.sessions, read: readOf(Object.fromEntries([...first.sessions.keys()].map((u) => [u, []])), { scope: [] }), failed: false, polling: false });
  assert.equal(o.unread, 5); assert.equal(o.dueIn(true), 0, "progress: go on at once");
  // A stuck session: B only failed to read, C had been woken.
  const p = new OwedReads(1_000, () => t);
  const stuck = (u: string) => readOf({}, { unreadable: [u], scope: [u] });
  p.settle({ full: true, wanted: new Map(), read: readOf({ [A]: [] }, { unreadable: [B] }), failed: false, polling: false });
  for (let i = 1; i < UNREADABLE_TRIES; i++) { t += 10_000; assert.ok(p.next(true)); p.settle({ full: false, wanted: new Map([[B, null]]), read: stuck(B), failed: true, polling: false }); }
  assert.equal(p.dueIn(true), Infinity, "B is left until it changes");
  for (let i = 0; i < 20; i++) { p.settle({ full: false, wanted: new Map([[C, 7]]), read: stuck(C), failed: true, polling: false }); assert.ok(p.dueIn(true) <= 8_000); t += 8_000; }
  assert.deepEqual(p.next(true), { sessions: new Map([[C, 7]]) });
  // A complete listing without C: the host dropped it, so nothing is owed.
  p.settle({ full: true, wanted: new Map(), read: readOf({ [A]: [] }), failed: false, polling: false });
  assert.equal(p.dueIn(true), Infinity);
});

test("readNothing: a listed host with every session still to read is progress; a single read that got nothing is not", () => {
  assert.equal(readNothing(cutShort({}, [A, B])), false);
  assert.equal(readNothing(cutShort({}, [A], { scope: [A] })), true);
  assert.equal(readNothing(readOf({}, { unreadable: [A] })), true);
  assert.equal(readNothing(readOf({}, { gone: [A], unreadable: [A], scope: [A] })), false);
  assert.equal(readNothing(readOf({})), false, "an empty host is a good read");
  assert.equal(readNothing({ ...readOf({}, { unreadable: [A], scope: [A] }), waiting: [{ uri: A, gates: [gate("g")] }] }), false, "a gate it did show is to be decided");
  assert.equal(readNothing(readOf({}, { listingCut: true, scope: [], unread: [] })), true);
});

// ---- attend --follow against a host too slow for a full read ---------------------------

async function follow(host: SlowHost, o: { boundMs: number; cadenceS?: number; stopWhen: (home: string) => boolean; during?: (home: string) => Promise<void> }) {
  const h = mkdtempSync(join(ROOT_TMP, "home-")); mkdirSync(h, { recursive: true });
  writeFileSync(join(h, ".host-label"), "slow-box\n");
  writeFileSync(join(h, ATTEND_POLICY_FILE), JSON.stringify({ sessions: { "*": { answer: ["tool-confirmation"] } }, cadenceS: o.cadenceS ?? 1 }));
  const tokenFile = join(h, "token"); writeFileSync(tokenFile, `${TOKEN}\n`);
  const answered: AnswerRequest[] = []; const out: string[] = [];
  setAttendAnswerRunner(() => async (req) => { answered.push(req); return { result: "ok", code: null, exitCode: 0, verified: true, resolution: "running", message: null, ticketSha256: req.ticketSha256 }; });
  setAttendReadTimeout(o.boundMs);
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); }); mock.method(console, "error", () => {});
  const prior = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = h;
  const heartbeat = () => JSON.parse(readFileSync(join(h, "attend-heartbeat.json"), "utf8")) as Heartbeat;
  try {
    const run = main(["attend", "--url", host.url, "--token-file", tokenFile, "--follow"]);
    try { await o.during?.(h); await until(() => o.stopWhen(h), 20_000); }
    finally { process.emit("SIGTERM", "SIGTERM"); await run; }
  } finally {
    setAttendAnswerRunner(undefined); setAttendReadTimeout(undefined); mock.restoreAll();
    if (prior === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = prior;
  }
  const lines = (f: string) => { try { return readFileSync(join(h, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>); } catch { return []; } };
  return { answered, out, heartbeat: heartbeat(), actions: lines(ATTEND_ACTIONS_FILE).filter((l) => l.decision) };
}
const acted = (h: string, gateId: string) => { try { return readFileSync(join(h, ATTEND_ACTIONS_FILE), "utf8").includes(`"gateId":"${gateId}"`); } catch { return false; } };

test("slow host, listing never answers: no full read ever completes, yet a new gate is seen through its own session and answered by policy", { timeout: 60_000 }, async () => {
  const host = new SlowHost(); await host.start();
  try {
    for (const u of [A, B, C]) host.add(u);
    host.listHangsFromPage = 1;
    let raised = 0;
    const r = await follow(host, {
      boundMs: 400,
      // Raised only once a full read has already failed.
      during: async () => { await until(() => host.reads.length >= 2 && !host.reads[0].open); raised = Date.now(); host.raiseGate(B, "g-new"); },
      stopWhen: (h) => acted(h, "g-new"),
    });
    assert.ok(Date.now() - raised < 5_000, "seen promptly, not after another round of full reads");
    assert.deepEqual(r.answered.map((a) => [a.sessionUri, a.gateId]), [[B, "g-new"]]);
    assert.deepEqual(r.actions.map((a) => [a.gateId, a.decision, a.basis]), [["g-new", "answered", "policy-covered"]]);
    const subscribed = new Set(host.reads.flatMap((c) => c.asked).filter((a) => a.method === "subscribe").map((a) => a.channel));
    assert.deepEqual([...subscribed].sort(), ["ahp-chat:/b", B], "only the woken session was read");
    assert.ok(r.out.some((l) => /read failed: read timed out after 400ms/.test(l)), r.out.join("\n"));
  } finally { await host.stop(); }
});

test("slow host, listing answers but the sessions take longer than the bound: gates are found, the rest follows, and no cancelled read stays open", { timeout: 60_000 }, async () => {
  const host = new SlowHost(); await host.start();
  try {
    const uris = Array.from({ length: 60 }, (_, i) => `ahp-session:/s${String(i).padStart(2, "0")}`);
    for (const u of uris) host.add(u);
    for (const u of uris.slice(3, 7)) host.gone.add(u);
    host.raiseGate(uris[59], "g-last"); // open before attend starts, on the last session listed
    host.subscribeMs = 15; // 56 readable sessions x 2 subscribes x 15ms = 1.7s of work, bound 600ms
    const openReads: number[] = [];
    const r = await follow(host, {
      boundMs: 600,
      during: async () => { await until(() => host.reads.length >= 2); host.raiseGate(uris[40], "g-new"); },
      stopWhen: (h) => { openReads.push(host.reads.filter((c) => c.open).length); return acted(h, "g-new") && acted(h, "g-last") && uris.every((u) => host.gone.has(u) || host.reads.some((c) => c.asked.some((a) => a.channel === u))) && JSON.parse(readFileSync(join(h, "attend-heartbeat.json"), "utf8")).lastCycle?.unread === undefined; },
    });
    assert.deepEqual(r.answered.map((a) => a.gateId).sort(), ["g-last", "g-new"]);
    const firstAsked = host.reads[0].asked.filter((a) => a.method === "subscribe").map((a) => a.channel);
    assert.equal(firstAsked[0], uris[59], "the session listed as waiting for input is read first");
    assert.ok(r.out.some((l) => /cycle 1: partial read: \d+ session\(s\) read, \d+ not reached/.test(l)), r.out.join("\n"));
    assert.ok(Math.max(...openReads) <= 1, "never two reads open: a cancelled one is closed, not abandoned");
    await until(() => host.reads.every((c) => !c.open), 2_000);
    for (const u of uris.slice(3, 7)) assert.equal(host.reads.flatMap((c) => c.asked).filter((a) => a.channel === u).length <= 2, true, "a gone session is not read over and over");
    assert.equal(r.heartbeat.readAlarm, null);
  } finally { await host.stop(); }
});

test("a woken session whose chat does not answer is read again until it does; its gate is not missed", { timeout: 60_000 }, async () => {
  const host = new SlowHost(); await host.start();
  try {
    for (const u of [A, B]) host.add(u);
    const r = await follow(host, {
      boundMs: 300,
      during: async () => {
        await until(() => host.reads.some((c) => !c.open)); // the first full read is done
        const before = host.reads.length;
        host.stuck.add(chatOf(B)); host.raiseGate(B, "g-chat");
        await until(() => host.reads.length > before && host.reads.slice(before).some((c) => !c.open && c.asked.some((a) => a.channel === chatOf(B))));
        host.stuck.clear();
      },
      stopWhen: (h) => acted(h, "g-chat"),
    });
    assert.deepEqual(r.answered.map((a) => a.gateId), ["g-chat"]);
    assert.ok(r.out.some((l) => /read failed: read timed out after 300ms/.test(l)), r.out.join("\n"));
  } finally { await host.stop(); }
});

test("cancelling drops the connection of a host that answers nothing, at the bound", { timeout: 60_000 }, async () => {
  const host = new SlowHost(); await host.start();
  try {
    host.add(A); host.listHangsFromPage = 1;
    let closedAfter = 0;
    await follow(host, {
      boundMs: 300,
      during: async () => { await until(() => host.reads.length === 1); const t = Date.now(); await until(() => !host.reads[0].open, 5_000); closedAfter = Date.now() - t; },
      stopWhen: () => true,
    });
    assert.ok(closedAfter < 900, `closed ${closedAfter}ms after it opened (bound 300ms)`);
  } finally { await host.stop(); }
});
