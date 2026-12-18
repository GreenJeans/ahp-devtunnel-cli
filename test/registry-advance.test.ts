/** Reference consumer: stream events advance build-registry entries keyed
 *  by the session URI each entry carries. */
import { test } from "node:test"; import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { RegistryAdvancer, applyToRecord, foldEvent, indexRegistry } from "../src/registry-advance.js";
import type { StreamLine } from "../src/session-events.js";
import type { StateRow } from "../src/state-read.js";

import { REGISTRY_LANE as LANE } from "../src/build-registry.js";
const S = "ahp-session:/11111111-1111-4111-8111-111111111111";
const OTHER = "ahp-session:/22222222-2222-4222-8222-222222222222";
const entry = (name: string, session: string, over: Record<string, unknown> = {}) => ({
  name, lane: LANE, state: "running", started_at: "2026-12-17T16:00:00-08:00", finished_at: null, exit_code: null,
  last_progress_at: "2026-12-17T16:00:00-08:00", last_signal: "registered", ahpd_session: session, artifact: "/x/DONE.md", ...over,
});
function registry(entries: Record<string, unknown>[]): string {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-registry-"));
  for (const e of entries) writeFileSync(join(dir, `${String(e.name)}.json`), JSON.stringify(e, null, 1) + "\n");
  return dir;
}
const read = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as Record<string, any>;
const ev = (kind: string, ts: string, extra: Record<string, unknown> = {}, session = S): StreamLine => ({ ts, session, kind, via: "push", ...extra });

test("entries are matched by session URI; other fields are untouched; events for unregistered sessions are no-ops", () => {
  const dir = registry([entry("b1", S), entry("b2", OTHER)]);
  try {
    const adv = new RegistryAdvancer(dir);
    adv.onEvent(ev("turn-started", "2026-12-17T16:01:00.000Z", { turnsInFlight: 1 }));
    const b1 = read(dir, "b1"), b2 = read(dir, "b2");
    assert.equal(b1.motion.live_state, "running"); assert.equal(b1.motion.last_event_kind, "turn-started"); assert.equal(b1.last_signal, "event:turn-started");
    assert.equal(b1.state, "running"); assert.equal(b1.artifact, "/x/DONE.md");
    assert.equal(b2.motion, undefined); assert.equal(b2.last_signal, "registered");
    assert.deepEqual(adv.onEvent(ev("turn-started", "2026-12-17T16:01:00.000Z", {}, "ahp-session:/unregistered")), []);
    assert.deepEqual(adv.onEvent({ ts: "t", session: null, kind: "heartbeat" }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the arc: running → waiting (input-needed) → running (cleared) → terminal on turn-completed terminal=true; state leaves `running`", () => {
  const dir = registry([entry("b1", S)]);
  try {
    const adv = new RegistryAdvancer(dir);
    adv.onEvent(ev("created", "2026-12-17T16:00:01.000Z"));
    assert.equal(read(dir, "b1").motion.live_state, "idle");
    adv.onEvent(ev("turn-started", "2026-12-17T16:00:02.000Z", { turnsInFlight: 1 }));
    adv.onEvent(ev("input-needed", "2026-12-17T16:00:03.000Z", { chat: "ahp-chat:/sub", waiting: 1 }));
    assert.deepEqual([read(dir, "b1").motion.live_state, read(dir, "b1").motion.waiting], ["waiting", 1]);
    adv.onEvent(ev("input-cleared", "2026-12-17T16:00:04.000Z", { waiting: 0 }));
    assert.equal(read(dir, "b1").motion.live_state, "running");
    // A subagent turn ending with the main turn still running is NOT terminal.
    adv.onEvent(ev("turn-completed", "2026-12-17T16:00:05.000Z", { chat: "ahp-chat:/sub", defaultChat: false, outcome: "complete", turnsInFlight: 1, terminal: false }));
    assert.equal(read(dir, "b1").state, "running");
    const r = adv.onEvent(ev("turn-completed", "2026-12-17T16:23:00.000Z", { defaultChat: true, outcome: "complete", turnsInFlight: 0, terminal: true }));
    const b1 = read(dir, "b1");
    assert.equal(r[0].closed, true);
    assert.deepEqual([b1.state, b1.motion.live_state, b1.motion.terminal, b1.motion.terminal_kind, b1.motion.outcome, b1.closed_by], ["done", "terminal", true, "turn-completed", "complete", "event-stream"]);
    assert.ok(b1.finished_at && b1.finished_at.startsWith("2026-12-17T"), "finished_at stamped from the event's own time");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("terminal outcomes: error/cancelled → failed; archived and closed → done; never `running` afterwards", () => {
  for (const [terminal, expected] of [[{ kind: "turn-completed", outcome: "error" }, "failed"], [{ kind: "turn-completed", outcome: "cancelled" }, "failed"], [{ kind: "archived" }, "done"], [{ kind: "closed" }, "done"]] as const) {
    const dir = registry([entry("b1", S)]);
    try {
      const adv = new RegistryAdvancer(dir);
      adv.onEvent(ev("turn-started", "2026-12-17T16:00:02.000Z", { turnsInFlight: 1 }));
      if (terminal.kind === "turn-completed") adv.onEvent(ev("turn-completed", "2026-12-17T16:10:00.000Z", { defaultChat: true, outcome: terminal.outcome, turnsInFlight: 0, terminal: true }));
      else { adv.onEvent(ev("turn-completed", "2026-12-17T16:10:00.000Z", { defaultChat: true, outcome: "complete", turnsInFlight: 0, terminal: true })); adv.onEvent(ev(terminal.kind, "2026-12-17T16:11:00.000Z")); }
      assert.equal(read(dir, "b1").state, expected, JSON.stringify(terminal));
      assert.notEqual(read(dir, "b1").state, "running");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("reopen: a new turn on an entry THIS consumer closed returns it to running; an entry closed by someone else is never reopened", () => {
  const dir = registry([entry("mine", S), entry("theirs", OTHER, { state: "done", finished_at: "2026-12-17T10:00:00-08:00" })]);
  try {
    const adv = new RegistryAdvancer(dir);
    adv.onEvent(ev("turn-completed", "2026-12-17T16:10:00.000Z", { defaultChat: true, outcome: "complete", turnsInFlight: 0, terminal: true }));
    assert.equal(read(dir, "mine").state, "done");
    const r = adv.onEvent(ev("turn-started", "2026-12-17T16:20:00.000Z", { turnsInFlight: 1 }));
    assert.equal(r[0].reopened, true);
    const m = read(dir, "mine");
    assert.deepEqual([m.state, m.finished_at, m.closed_by, m.motion.live_state], ["running", null, undefined, "running"]);
    assert.ok(m.reopened_at);
    adv.onEvent(ev("turn-started", "2026-12-17T16:20:00.000Z", { turnsInFlight: 1 }, OTHER));
    assert.equal(read(dir, "theirs").state, "done"); // closed by a watcher/human: untouched
    assert.equal(read(dir, "theirs").motion.live_state, "running"); // motion is still truthful
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("events seen before the entry exists are applied when it appears", () => {
  const dir = registry([]);
  try {
    const adv = new RegistryAdvancer(dir, { rescanMs: 0 });
    adv.onEvent(ev("turn-started", "2026-12-17T16:00:02.000Z", { turnsInFlight: 1 }));
    adv.onEvent(ev("turn-completed", "2026-12-17T16:05:00.000Z", { defaultChat: true, outcome: "complete", turnsInFlight: 0, terminal: true }));
    writeFileSync(join(dir, "late.json"), JSON.stringify(entry("late", S)));
    const r = adv.sweepLateEntries();
    assert.equal(r[0].closed, true);
    assert.equal(read(dir, "late").state, "done");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reconcile: sessions already finished when the stream began are closed from host state; a session with no turn yet is left alone", () => {
  const dir = registry([entry("old", S), entry("fresh", OTHER), entry("gone", "ahp-session:/3")]);
  try {
    const adv = new RegistryAdvancer(dir);
    const row = (session: string, over: Partial<StateRow>): StateRow => ({
      session, title: null, turnInFlight: false, turnsInFlight: [], activity: "idle", waiting: { count: 0, inputs: [], gatesOpenOnChats: [] },
      lastEvent: { kind: "turn-completed", at: "2026-12-17T16:23:00.000Z", atSource: "host-turn" }, lastTurnOutcome: "complete", lastEventAgeSec: 10,
      terminal: { archived: false, closed: false, archivedSource: "session", catalogArchived: false, disagree: false }, ...over,
    });
    const r = adv.reconcile([
      row(S, {}),
      row(OTHER, { lastEvent: { kind: "created", at: "2026-12-17T16:00:00.000Z", atSource: "catalog-modifiedAt" }, lastTurnOutcome: null }),
      row("ahp-session:/3", { lastTurnOutcome: "error", terminal: { archived: true, closed: false, archivedSource: "session", catalogArchived: true, disagree: false } }),
    ]);
    assert.equal(r.filter((x) => x.closed).length, 2);
    assert.equal(read(dir, "old").state, "done"); assert.equal(read(dir, "old").finished_at.slice(0, 10), "2026-12-17");
    assert.equal(read(dir, "fresh").state, "running"); assert.equal(read(dir, "fresh").motion.live_state, "idle");
    assert.equal(read(dir, "gone").state, "failed");
    // A row the host could not read is not evidence.
    const dir2 = registry([entry("unread", S)]);
    try { const a2 = new RegistryAdvancer(dir2); a2.reconcile([row(S, { readError: "boom", lastEvent: { kind: "none", at: null, atSource: "none" }, lastTurnOutcome: null })]); assert.equal(read(dir2, "unread").state, "running"); } finally { rmSync(dir2, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("writes are atomic and the registry directory holds only entries afterwards (no tmp litter)", () => {
  const dir = registry([entry("b1", S)]);
  try {
    new RegistryAdvancer(dir).onEvent(ev("turn-started", "2026-12-17T16:00:02.000Z", { turnsInFlight: 1 }));
    assert.deepEqual(readdirSync(dir), ["b1.json"]);
    assert.equal(indexRegistry(dir).get(S)?.length, 1);
    assert.equal(foldEvent(undefined, { ts: "t", session: S, kind: "title-changed" }), null, "a rename is not progress");
    const rec = entry("x", S) as Record<string, unknown>;
    applyToRecord(rec, foldEvent(undefined, ev("turn-started", "2026-12-17T16:00:02.000Z", { turnsInFlight: 1 }))!, "n");
    assert.equal((rec.motion as { source: string }).source, "ahp-event-stream");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- landing harvest ----
import { appendFileSync, existsSync, utimesSync, mkdirSync } from "node:fs";
const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>) : []);
function harvestRig(artifactName = "DONE.md", over: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahp-cli-harvest-"));
  const work = join(dir, "work"); mkdirSync(work);
  const artifact = join(work, artifactName);
  const reg = join(dir, "builds"); mkdirSync(reg);
  writeFileSync(join(reg, "b1.json"), JSON.stringify(entry("b1", S, { artifact, started_at: "2026-12-17T16:00:00-08:00", ...over })));
  const exceptionsFile = join(dir, "exceptions.jsonl");
  let t = Date.parse("2026-12-18T00:00:00Z");
  const adv = new RegistryAdvancer(reg, { now: () => t, rescanMs: 0, harvest: { graceMs: 120_000, exceptionsFile } });
  return { dir, reg, artifact, exceptionsFile, adv, tick: (ms: number) => { t += ms; }, clock: () => t };
}
const terminal = (adv: RegistryAdvancer) => adv.onEvent(ev("turn-completed", "2026-12-18T00:00:00.000Z", { defaultChat: true, outcome: "complete", turnsInFlight: 0, terminal: true }));

test("harvest: terminal + landing present → row closes done with landing evidence; no exception", () => {
  const r = harvestRig();
  try {
    writeFileSync(r.artifact, "COMPLETE\n"); utimesSync(r.artifact, new Date("2026-12-18T00:00:00Z"), new Date("2026-12-18T00:00:00Z"));
    terminal(r.adv);
    const b = read(r.reg, "b1");
    assert.deepEqual([b.state, b.landing_state, b.landing_evidence.exists, b.landing_evidence.size], ["done", "present", true, 9]);
    r.tick(600_000); assert.deepEqual(r.adv.harvest(), []); assert.deepEqual(lines(r.exceptionsFile), []);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test("harvest (a): terminal without landing → leaves running as failed, then raises terminal-without-landing after the grace, once, with the full evidence", () => {
  const r = harvestRig();
  try {
    terminal(r.adv);
    let b = read(r.reg, "b1");
    assert.deepEqual([b.state, b.landing_state], ["failed", "absent"]);
    r.tick(60_000); assert.deepEqual(r.adv.harvest(), [], "inside the grace");
    r.tick(61_000);
    const ex = r.adv.harvest();
    assert.equal(ex.length, 1);
    assert.deepEqual(r.adv.harvest(), [], "raised once");
    const x = lines(r.exceptionsFile)[0];
    assert.deepEqual([x.kind, x.session, x.dispatch_row, x.expected_landing.path, x.terminal_event_ts, x.evidence.exists], ["terminal-without-landing", S, "b1", r.artifact, "2026-12-18T00:00:00.000Z", false]);
    assert.ok(x.ts && x.detail);
    // The landing arrives late: row upgrades, late-landing noted.
    writeFileSync(r.artifact, "COMPLETE\n");
    r.tick(5_000); const late = r.adv.harvest();
    b = read(r.reg, "b1");
    assert.deepEqual([b.state, late[0]?.kind], ["done", "landing-appeared-late"]);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test("harvest (b): landing present while the row sat open past the grace → closed and landing-without-close raised; a fresh landing closes with no exception", () => {
  const r = harvestRig("DONE.md", { started_at: "2026-12-17T10:00:00-08:00" });
  try {
    // No events at all (the consumer was not running): the landing is 10 minutes old.
    writeFileSync(r.artifact, "COMPLETE\n"); const old = new Date(r.clock() - 600_000); utimesSync(r.artifact, old, old);
    const ex = r.adv.harvest();
    assert.deepEqual(ex.map((e) => e.kind), ["landing-without-close"]);
    const b = read(r.reg, "b1");
    assert.deepEqual([b.state, b.closed_by], ["done", "landing-harvest"]);
    assert.equal(lines(r.exceptionsFile).length, 1);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
  const r2 = harvestRig("DONE.md", { started_at: "2026-12-17T10:00:00-08:00" });
  try {
    writeFileSync(r2.artifact, "COMPLETE\n"); utimesSync(r2.artifact, new Date(r2.clock() - 5_000), new Date(r2.clock() - 5_000));
    assert.deepEqual(r2.adv.harvest(), []); assert.equal(read(r2.reg, "b1").state, "done");
  } finally { rmSync(r2.dir, { recursive: true, force: true }); }
});

test("harvest: a landing older than the row's start is not this build's landing; non-file landing types are reported unverifiable, never guessed", () => {
  const r = harvestRig();
  try {
    writeFileSync(r.artifact, "stale\n"); const ancient = new Date("2026-12-01T00:00:00Z"); utimesSync(r.artifact, ancient, ancient);
    terminal(r.adv);
    assert.equal(read(r.reg, "b1").landing_state, "absent");
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
  const r2 = harvestRig("x", { landing: { type: "pr", path: "https://example/pull/1" } });
  try {
    terminal(r2.adv);
    const b = read(r2.reg, "b1");
    assert.equal(b.landing_state, "unverifiable"); assert.equal(b.state, "done");
    r2.tick(900_000); assert.deepEqual(r2.adv.harvest(), []);
  } finally { rmSync(r2.dir, { recursive: true, force: true }); }
});

test("harvest (b) via a terminal reconcile: a row found running with an old landing and a finished session raises landing-without-close", () => {
  const r = harvestRig("DONE.md", { started_at: "2026-12-17T10:00:00-08:00" });
  try {
    writeFileSync(r.artifact, "COMPLETE\n"); const old = new Date(r.clock() - 600_000); utimesSync(r.artifact, old, old);
    terminal(r.adv);
    assert.equal(read(r.reg, "b1").state, "done");
    assert.deepEqual(lines(r.exceptionsFile).map((x) => x.kind), ["landing-without-close"]);
    assert.equal(lines(r.exceptionsFile)[0].dispatch_row, "b1");
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

// ---- D-0294: landing that appears mid-flight closes as landing-harvest ----
const mid = (r: ReturnType<typeof harvestRig>) => {
  r.adv.onEvent(ev("turn-started", "2026-12-17T23:50:00.000Z", { turnsInFlight: 1 }));
  r.adv.harvest(); // landing not there yet: row stays running
  assert.equal(read(r.reg, "b1").state, "running");
  writeFileSync(r.artifact, "COMPLETE\n"); // landing appears while the row is running
  utimesSync(r.artifact, new Date(r.clock()), new Date(r.clock()));
};

test("D-0294 race: landing appears mid-flight, terminal event lands before the next harvest pass → closed_by landing-harvest", () => {
  const r = harvestRig();
  try {
    mid(r); r.tick(7_000);
    terminal(r.adv); // the terminal event wins the race against the 2s harvest pass
    const b = read(r.reg, "b1");
    assert.deepEqual([b.state, b.closed_by, b.landing_state], ["done", "landing-harvest", "present"]);
    assert.equal(b.motion.terminal, true, "motion still records the stream's terminal");
    r.tick(60_000); assert.deepEqual(r.adv.harvest(), [], "no exception: it was closed promptly");
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test("D-0294 race: harvest pass first, then the terminal event → still landing-harvest (the event does not relabel it)", () => {
  const r = harvestRig();
  try {
    mid(r); r.tick(2_000); r.adv.harvest(); assert.equal(read(r.reg, "b1").closed_by, "landing-harvest");
    r.tick(5_000); terminal(r.adv);
    const b = read(r.reg, "b1"); assert.deepEqual([b.state, b.closed_by], ["done", "landing-harvest"]);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test("D-0294 race: startup reconcile of a finished session whose landing is present closes as landing-harvest; no landing → event-stream failed; errored turn stays event-stream", () => {
  const r = harvestRig("DONE.md", { started_at: "2026-12-17T10:00:00-08:00" });
  try {
    writeFileSync(r.artifact, "COMPLETE\n"); utimesSync(r.artifact, new Date(r.clock() - 600_000), new Date(r.clock() - 600_000));
    terminal(r.adv);
    const b = read(r.reg, "b1"); assert.deepEqual([b.state, b.closed_by], ["done", "landing-harvest"]);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
  const e = harvestRig();
  try {
    writeFileSync(e.artifact, "x\n"); utimesSync(e.artifact, new Date(e.clock()), new Date(e.clock()));
    e.adv.onEvent(ev("turn-completed", "2026-12-18T00:00:00.000Z", { defaultChat: true, outcome: "error", turnsInFlight: 0, terminal: true }));
    const b = read(e.reg, "b1"); assert.deepEqual([b.state, b.closed_by], ["failed", "event-stream"]);
  } finally { rmSync(e.dir, { recursive: true, force: true }); }
});

test("D-0294 race: no stale-cache overwrite — a record changed by another writer between index and write keeps that writer's fields", () => {
  const r = harvestRig();
  try {
    r.adv.onEvent(ev("turn-started", "2026-12-17T23:50:00.000Z", { turnsInFlight: 1 })); // indexes + caches the row
    const p = join(r.reg, "b1.json"); const rec = JSON.parse(readFileSync(p, "utf8")); rec.note = "other-writer"; writeFileSync(p, JSON.stringify(rec));
    r.tick(1000); r.adv.onEvent(ev("input-needed", "2026-12-17T23:50:01.000Z", { waiting: 1 })); r.adv.reconcile([]); r.adv.harvest();
    assert.equal(read(r.reg, "b1").note, "other-writer");
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});
