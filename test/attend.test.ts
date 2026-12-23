/** Attend facility (stall-prevention item 2b): policy parsing + refusal,
 *  the escalate-default decision table (input never answered, even when a
 *  policy lists it; human-ticketed escalated; uncovered escalated), the
 *  human-ticketed marker in the composed read (answerer human / basis
 *  policy), answering via the ticketed `answer` path (stubbed runner: the
 *  call shape; default runner: the real `answer` verb as a child process
 *  against a fake host), dry-run, the action log, the heartbeat, and the
 *  one-instance-per-target lock. Fake host: a local WebSocketServer in
 *  direct mode, as in sessions.test.ts. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { main, packageVersion, setAttendAnswerRunner } from "../src/cli.js";
import { TOKEN_ENV, parseDirectUrl } from "../src/direct.js";
import { answerTicketPreimage } from "../src/gates.js";
import { verifyTicket } from "../src/tickets.js";
import { ACTION_LOG_FILE } from "../src/action-log.js";
import {
  ATTEND_ACTIONS_FILE, ATTEND_ANSWER_PAYLOAD, ATTEND_POLICY_ENV, ATTEND_POLICY_FILE, DEFAULT_CADENCE_S, DEFAULT_HEARTBEAT_FILE,
  READ_TIMEOUT_MS, STALE_TICKET_REGIME, acquireLock, answerArgv, decideGate, heartbeatDead, isHumanTicketed, lockFileFor, outcomeFromAnswerJson, parseAttendPolicy,
  resolvePolicyPath, runAttendLoop, type AnswerOutcome, type AnswerRequest, type AttendAction, type Heartbeat,
  COMMAND_SHAPE_MAX, DEFAULT_GATE_EVENT_FILE, classificationOf, commandShapeOf, resolutionOf, type GateEvent, type OpenGateFacts, type GateStreamEvent, type TurnEndedEvent, diesWithTurn, sessionSettled, turnReplaced, turnOver, appendGateEventLine,
} from "../src/attend.js";
import { composeStatus, deriveAnswerer } from "../src/session-status.js";
import { scrubCommandLine } from "../src/scrub.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-attend-"));
delete process.env[TOKEN_ENV];
delete process.env[ATTEND_POLICY_ENV];
after(() => rmSync(ROOT_TMP, { recursive: true, force: true }));

// ---- policy parsing ------------------------------------------------------

test("policy: parses the declared schema with defaults; heartbeat relative to the state dir", () => {
  const p = parseAttendPolicy(JSON.stringify({ sessions: { "ahp-session:/a": { answer: ["tool-confirmation"] }, "*": { humanTicketed: true } }, escalateDefault: true }), "/p.json", "/state");
  assert.deepEqual(p.sessions, { "ahp-session:/a": { answer: ["tool-confirmation"], humanTicketed: false }, "*": { answer: [], humanTicketed: true } });
  assert.equal(p.cadenceS, DEFAULT_CADENCE_S);
  assert.equal(p.cadenceS, 20);
  assert.equal(p.heartbeat, join("/state", DEFAULT_HEARTBEAT_FILE));
  assert.equal(p.escalateDefault, true);
  const q = parseAttendPolicy(JSON.stringify({ sessions: {}, cadenceS: 5, heartbeat: "/run/hb.json" }), "/p.json", "/state");
  assert.deepEqual([q.cadenceS, q.heartbeat, q.escalateDefault], [5, "/run/hb.json", true]);
});

test("policy: malformed shapes are refused loudly (usage), escalateDefault:false included", () => {
  const cases: [unknown, RegExp][] = [
    ["not json", /not valid JSON/],
    [[], /must be a JSON object/],
    [{}, /"sessions" must be an object/],
    [{ sessions: {}, escalateDefault: false }, /"escalateDefault" must be true/],
    [{ sessions: {}, answerDefault: true }, /unknown key "answerDefault"/],
    [{ sessions: { "*": { answer: "tool-confirmation" } } }, /answer must be an array/],
    [{ sessions: { "*": { humanTicketed: "yes" } } }, /humanTicketed must be true or false/],
    [{ sessions: { "*": { anwser: [] } } }, /unknown key "anwser"/],
    [{ sessions: {}, cadenceS: 0 }, /"cadenceS" must be a positive integer/],
    [{ sessions: {}, cadenceS: 2.5 }, /"cadenceS" must be a positive integer/],
    [{ sessions: {}, heartbeat: "" }, /"heartbeat" must be a non-empty path/],
  ];
  for (const [raw, re] of cases) {
    assert.throws(() => parseAttendPolicy(typeof raw === "string" ? raw : JSON.stringify(raw), "/p.json", "/s"), (e: any) => e.code === "usage" && re.test(e.message) && /no attend/.test(e.message), JSON.stringify(raw));
  }
});

test("policy path precedence: --policy flag → env → state-dir default", () => {
  assert.equal(resolvePolicyPath("/x/flag.json", "/state", { [ATTEND_POLICY_ENV]: "/x/env.json" }), "/x/flag.json");
  assert.equal(resolvePolicyPath(undefined, "/state", { [ATTEND_POLICY_ENV]: "/x/env.json" }), "/x/env.json");
  assert.equal(resolvePolicyPath(undefined, "/state", {}), join("/state", ATTEND_POLICY_FILE));
});

// ---- decision table --------------------------------------------------------

test("decideGate: escalate is the default; input/elicitation never answered even when listed; exact entry beats *", () => {
  const pol = parseAttendPolicy(JSON.stringify({ sessions: {
    "ahp-session:/cov": { answer: ["tool-confirmation", "input", "elicitation"] },
    "ahp-session:/human": { answer: ["tool-confirmation"], humanTicketed: true },
    "ahp-session:/none": { answer: [] },
    "*": { answer: ["tool-confirmation"] },
  } }), "/p", "/s");
  const strict = parseAttendPolicy(JSON.stringify({ sessions: { "ahp-session:/cov": { answer: ["tool-confirmation"] } } }), "/p", "/s");
  const table: [typeof pol, string, string, boolean, string, string | null][] = [
    [pol, "ahp-session:/cov", "tool-confirmation", true, "policy-covered", "ahp-session:/cov"],
    [pol, "ahp-session:/cov", "input", false, "kind-excluded", null],
    [pol, "ahp-session:/cov", "elicitation", false, "kind-excluded", null],
    [pol, "ahp-session:/human", "tool-confirmation", false, "human-ticketed", "ahp-session:/human"],
    [pol, "ahp-session:/none", "tool-confirmation", false, "kind-uncovered", "ahp-session:/none"],
    [pol, "ahp-session:/other", "tool-confirmation", true, "policy-covered", "*"],
    [pol, "ahp-session:/other", "input", false, "kind-excluded", null],
    [pol, "ahp-session:/other", "tool-client-execution", false, "kind-uncovered", "*"],
    [strict, "ahp-session:/other", "tool-confirmation", false, "session-uncovered", null],
  ];
  for (const [p, uri, kind, answer, basis, entry] of table) assert.deepEqual(decideGate(p, uri, kind), { answer, basis, policyEntry: entry }, `${uri} ${kind}`);
  assert.equal(isHumanTicketed(pol, "ahp-session:/human"), true);
  assert.equal(isHumanTicketed(pol, "ahp-session:/cov"), false);
  assert.equal(isHumanTicketed(null, "ahp-session:/human"), false);
});

test("composed answerer: human-ticketed sessions derive human with basis 'policy'; others by kind", () => {
  assert.deepEqual(deriveAnswerer("tool-confirmation", { humanTicketed: true }), { answerer: "human", basis: "policy" });
  assert.deepEqual(deriveAnswerer("tool-confirmation", { humanTicketed: false }), { answerer: "attend", basis: "kind" });
  assert.deepEqual(deriveAnswerer("tool-confirmation"), { answerer: "attend", basis: "kind" });
  const obs = { status: "input_needed" as const, lifecycle: null, title: null, activeTurn: { id: "t" }, lastTurn: null, gates: [{ kind: "tool-confirmation" as const, id: "g", turnId: "t" }] };
  assert.deepEqual([composeStatus(obs, undefined, new Date(), { humanTicketed: true }).composed.waiting?.answerer, composeStatus(obs, undefined, new Date(), { humanTicketed: true }).composed.waiting?.answererBasis], ["human", "policy"]);
  assert.equal(composeStatus(obs, undefined).composed.waiting?.answererBasis, "kind");
});

// ---- answer-verb plumbing (pure) -------------------------------------------

test("answerArgv: the answer verb with target flags, the gate, the answer file, the ticket, --json", () => {
  const req: AnswerRequest = { sessionUri: "ahp-session:/s", gateId: "tc-1", payloadText: ATTEND_ANSWER_PAYLOAD, ticketSha256: "ab".repeat(32) };
  assert.deepEqual(answerArgv("/pkg/dist/cli.js", ["--url", "ws://h:1"], req, "/tmp/a.json"),
    ["/pkg/dist/cli.js", "answer", "--url", "ws://h:1", "--session", "ahp-session:/s", "--gate", "tc-1", "--answer-file", "/tmp/a.json", "--ticket-sha256", "ab".repeat(32), "--json"]);
  assert.deepEqual(answerArgv("/pkg/src/cli.ts", [], req, "/a").slice(0, 3), ["--import", "tsx", "/pkg/src/cli.ts"]);
  assert.equal(ATTEND_ANSWER_PAYLOAD, '{"approve":true}'); // exact bytes: no option (never allow-always), no trailing newline
});

test("outcomeFromAnswerJson classifies the answer verb's result", () => {
  const t = "f".repeat(64);
  assert.deepEqual(outcomeFromAnswerJson(JSON.stringify({ dispatched: { verified: true, resolution: "running" } }), 0, t), { result: "ok", code: null, exitCode: 0, verified: true, resolution: "running", message: null, ticketSha256: t });
  assert.equal(outcomeFromAnswerJson(JSON.stringify({ error: "not-allowlisted", message: "m" }), 1, t).result, "refused");
  assert.equal(outcomeFromAnswerJson(JSON.stringify({ error: "timeout", message: "m" }), 1, t).result, "unknown");
  assert.equal(outcomeFromAnswerJson(JSON.stringify({ error: "host-error", message: "m" }), 1, t).result, "error");
  assert.equal(outcomeFromAnswerJson("", 1, t).result, "error");
  // The answer verb pretty-prints its one JSON value.
  assert.equal(outcomeFromAnswerJson(JSON.stringify({ dispatched: { verified: true } }, null, 2) + "\n", 0, t).result, "ok");
});

// ---- the loop (injected deps) ----------------------------------------------

test("runAttendLoop: heartbeat carries kind/host/target/cadenceS, lastBeat refreshed every cycle, stopped on exit; F-d dead rule", async () => {
  const dir = mkdtempSync(join(ROOT_TMP, "loop-"));
  const policy = parseAttendPolicy(JSON.stringify({ sessions: {}, cadenceS: 7 }), join(dir, "p.json"), dir);
  let clock = Date.parse("2026-12-10T21:00:00.000Z");
  const beats: Heartbeat[] = [];
  const summary = await runAttendLoop({
    policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: 3,
    read: async () => { beats.push(JSON.parse(readFileSync(policy.heartbeat, "utf8"))); clock += 7000; return { sessions: 0, waiting: [], host: { label: "box", source: "config" } }; },
    ticketFor: () => { throw new Error("no answers expected"); }, answer: async () => { throw new Error("no answers expected"); },
    host: { label: "box", source: "config" }, now: () => new Date(clock), sleep: async () => {},
  });
  assert.equal(summary.cycles, 3);
  const final = JSON.parse(readFileSync(policy.heartbeat, "utf8")) as Heartbeat;
  assert.equal(final.kind, "attend"); assert.equal(final.host, "box"); assert.equal(final.target, "ws://h:1");
  assert.equal(final.cadenceS, 7); assert.equal(final.state, "stopped"); assert.equal(final.cycles, 3); assert.equal(final.pid, process.pid);
  const seen = [...beats.map((b) => b.lastBeat), final.lastBeat].map((s) => Date.parse(s));
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] > seen[i - 1], `lastBeat refreshed (${i})`);
  assert.equal(statSync(policy.heartbeat).mode & 0o777, 0o600);
  assert.equal(heartbeatDead({ lastBeat: "2026-12-10T21:00:00.000Z", cadenceS: 7 }, new Date("2026-12-10T21:00:21.000Z")), false);
  assert.equal(heartbeatDead({ lastBeat: "2026-12-10T21:00:00.000Z", cadenceS: 7 }, new Date("2026-12-10T21:00:21.001Z")), true);
});

test("runAttendLoop: a gate is decided once per run; a failed answer is logged answered+outcome then escalated (answer-failed), never retried", async () => {
  const dir = mkdtempSync(join(ROOT_TMP, "loop-fail-"));
  const policy = parseAttendPolicy(JSON.stringify({ sessions: { "*": { answer: ["tool-confirmation"] } } }), join(dir, "p.json"), dir);
  const calls: AnswerRequest[] = [];
  const summary = await runAttendLoop({
    policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: 3, sleep: async () => {},
    read: async () => ({ sessions: 1, waiting: [{ uri: "ahp-session:/s", gates: [{ kind: "tool-confirmation", id: "tc", turnId: "t" }] }] }),
    ticketFor: (s, g, p) => `ticket:${s}:${g}:${p}`,
    answer: async (req) => { calls.push(req); return { result: "refused", code: "not-allowlisted", exitCode: 1, verified: null, resolution: null, message: "session not in .write-sessions allowlist", ticketSha256: req.ticketSha256 }; },
    host: { label: "box", source: "config" },
  });
  assert.equal(calls.length, 1);
  const lines = readFileSync(join(dir, ATTEND_ACTIONS_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as AttendAction);
  assert.deepEqual(lines.map((l) => [l.decision, l.basis, l.answerOutcome?.result]), [["answered", "policy-covered", "refused"], ["escalated", "answer-failed", "refused"]]);
  assert.deepEqual(summary.decisions, { answered: 1, escalated: 1, "would-answer": 0, "would-escalate": 0, deferred: 0 });
});

test("runAttendLoop: a gate-disabled refusal defers (no escalation) and the gate is retried on a later cycle", async () => {
  const dir = mkdtempSync(join(ROOT_TMP, "loop-defer-"));
  const policy = parseAttendPolicy(JSON.stringify({ sessions: { "*": { answer: ["tool-confirmation"] } } }), join(dir, "p.json"), dir);
  const calls: AnswerRequest[] = [];
  const summary = await runAttendLoop({
    policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: 3, sleep: async () => {},
    read: async () => ({ sessions: 1, waiting: [{ uri: "ahp-session:/s", gates: [{ kind: "tool-confirmation", id: "tc", turnId: "t" }] }] }),
    ticketFor: (s, g, p) => `ticket:${s}:${g}:${p}`,
    answer: async (req) => {
      calls.push(req);
      // Cycle 1: the shared write gate is held by another process (a
      // manual send in the same state dir) — the answer verb refuses
      // gate-disabled before any ticket is evaluated. Cycle 2: free.
      return calls.length === 1
        ? { result: "refused", code: "gate-disabled", exitCode: 1, verified: null, resolution: null, message: ".write-enabled already present", ticketSha256: req.ticketSha256 }
        : { result: "ok", code: null, exitCode: 0, verified: true, resolution: "running", message: null, ticketSha256: req.ticketSha256 };
    },
    host: { label: "box", source: "config" },
  });
  assert.equal(calls.length, 2, "the deferred gate is retried on the next cycle and answered");
  const lines = readFileSync(join(dir, ATTEND_ACTIONS_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as AttendAction);
  assert.deepEqual(lines.map((l) => [l.decision, l.basis, l.answerOutcome?.result, l.answerOutcome?.code]),
    [["deferred", "answer-deferred", "refused", "gate-disabled"], ["answered", "policy-covered", "ok", null]]);
  assert.deepEqual(summary.decisions, { answered: 1, escalated: 0, "would-answer": 0, "would-escalate": 0, deferred: 1 });
});

test("runAttendLoop: a read that never settles fails the cycle at the read bound; the loop lives, beats, and a later healthy read completes", async () => {
  assert.equal(READ_TIMEOUT_MS, 30_000);
  const dir = mkdtempSync(join(ROOT_TMP, "loop-read-timeout-"));
  const policy = parseAttendPolicy(JSON.stringify({ sessions: {} }), join(dir, "p.json"), dir);
  const logs: string[] = [];
  let calls = 0;
  const beatsAfterFailure: Heartbeat[] = [];
  const summary = await runAttendLoop({
    policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: 2, sleep: async () => {},
    readTimeoutMs: 60,
    read: async () => {
      calls++;
      if (calls === 1) return new Promise<never>(() => {}); // the wedged read: never settles
      // Cycle 2's read: the failed cycle must already have beaten the
      // heartbeat with the timeout as its error.
      beatsAfterFailure.push(JSON.parse(readFileSync(policy.heartbeat, "utf8")) as Heartbeat);
      return { sessions: 0, waiting: [] };
    },
    ticketFor: () => { throw new Error("no answers expected"); }, answer: async () => { throw new Error("no answers expected"); },
    host: { label: "box", source: "config" }, log: (l) => logs.push(l),
  });
  assert.equal(summary.cycles, 2);
  assert.equal(summary.failedCycles, 1);
  assert.ok(logs.some((l) => l === "cycle 1: read failed: read timed out after 60ms"), logs.join("\n"));
  assert.equal(beatsAfterFailure[0]?.lastCycle?.ok, false);
  assert.equal(beatsAfterFailure[0]?.lastCycle?.error, "read timed out after 60ms");
  const final = JSON.parse(readFileSync(policy.heartbeat, "utf8")) as Heartbeat;
  assert.equal(final.lastCycle?.ok, true);
  assert.equal(final.state, "stopped");
});

test("runAttendLoop: consecutive sha-mismatch refusals trip STALE-TICKET-REGIME (log + heartbeat); any other outcome resets the streak", async () => {
  const mk = async (kinds: ("sha-mismatch" | "ok")[]) => {
    const dir = mkdtempSync(join(ROOT_TMP, "loop-stale-"));
    const policy = parseAttendPolicy(JSON.stringify({ sessions: { "*": { answer: ["tool-confirmation"] } } }), join(dir, "p.json"), dir);
    const logs: string[] = [];
    let i = 0;
    const summary = await runAttendLoop({
      policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: 1, sleep: async () => {},
      version: "9.9.9-test",
      read: async () => ({ sessions: 1, waiting: [{ uri: "ahp-session:/s", gates: kinds.map((_, k) => ({ kind: "tool-confirmation", id: `g${k}`, turnId: "t" })) }] }),
      ticketFor: (s, g, p) => `ticket:${s}:${g}:${p}`,
      answer: async (req): Promise<AnswerOutcome> => kinds[i++] === "ok"
        ? { result: "ok", code: null, exitCode: 0, verified: true, resolution: "running", message: null, ticketSha256: req.ticketSha256 }
        : { result: "refused", code: "sha-mismatch", exitCode: 1, verified: null, resolution: null, message: "ticket mismatch", ticketSha256: req.ticketSha256 },
      host: { label: "box", source: "config" }, log: (l) => logs.push(l),
    });
    const hb = JSON.parse(readFileSync(policy.heartbeat, "utf8")) as Heartbeat;
    return { summary, hb, logs };
  };
  const tripped = await mk(["sha-mismatch", "sha-mismatch", "sha-mismatch"]);
  assert.equal(tripped.hb.alert, STALE_TICKET_REGIME);
  assert.equal(tripped.hb.version, "9.9.9-test", "the heartbeat carries the CLI version the loop was given");
  assert.equal(tripped.logs.filter((l) => l.includes(STALE_TICKET_REGIME)).length, 1, "the named error is logged once per episode");
  assert.equal(tripped.summary.decisions.escalated, 3, "per-gate escalation records keep today's shape");
  const reset = await mk(["sha-mismatch", "ok", "sha-mismatch", "sha-mismatch"]);
  assert.equal(reset.hb.alert, null, "a landed answer between mismatches resets the streak");
  assert.equal(reset.logs.some((l) => l.includes(STALE_TICKET_REGIME)), false);
});

// ---- gate events ---------------------------------------------------------------

type Read = Awaited<ReturnType<Parameters<typeof runAttendLoop>[0]["read"]>>;
const okOutcome = (req: AnswerRequest): AnswerOutcome => ({ result: "ok", code: null, exitCode: 0, verified: true, resolution: "running", message: null, ticketSha256: req.ticketSha256 });
/** Drive the loop over a fake tracker sequence (one read per cycle) and
 *  return the gate-event lines, the action lines, and the answer calls. */
async function runSequence(policyJson: unknown, seq: Read[], opts: { answer?: (req: AnswerRequest) => Promise<AnswerOutcome>; dryRun?: boolean; gateEventFile?: string; prepare?: (dir: string) => void } = {}) {
  const dir = mkdtempSync(join(ROOT_TMP, "ge-"));
  opts.prepare?.(dir);
  const policy = parseAttendPolicy(JSON.stringify({ ...(policyJson as object), ...(opts.gateEventFile ? { gateEventFile: opts.gateEventFile } : {}) }), join(dir, "p.json"), dir);
  let clock = Date.parse("2026-12-14T17:00:00.000Z");
  let i = 0;
  const calls: AnswerRequest[] = []; const logs: string[] = [];
  const summary = await runAttendLoop({
    policy, target: "ws://h:1", stateDir: dir, dryRun: opts.dryRun ?? false, maxCycles: seq.length, sleep: async () => { clock += 20_000; },
    read: async () => seq[i++],
    ticketFor: (s, g, p) => `ticket:${s}:${g}:${p}`,
    answer: async (req) => { calls.push(req); return (opts.answer ?? (async (r) => okOutcome(r)))(req); },
    host: { label: "box", source: "config" }, now: () => new Date(clock), log: (l) => logs.push(l),
  });
  const evFile = policy.gateEventFile;
  const events = existsSync(evFile) && lstatSync(evFile).isFile() ? readFileSync(evFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as GateEvent) : [];
  const actionsPath = join(dir, ATTEND_ACTIONS_FILE);
  const actions = existsSync(actionsPath) ? readFileSync(actionsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>) : [];
  return { dir, policy, events, actions, calls, logs, summary };
}
const COVER_ALL = { sessions: { "*": { answer: ["tool-confirmation"] } } };
const tc = (id: string, toolInput?: unknown) => ({ kind: "tool-confirmation", id, turnId: "t1", commandShape: commandShapeOf({ kind: "tool-confirmation", toolInput }) });
const sess = (uri: string, ...gates: ReturnType<typeof tc>[]): Read => ({ sessions: 1, waiting: gates.length ? [{ uri, gates }] : [], presence: { readable: [uri], unreadable: [], complete: true } });

test("gate events: policy gateEventFile — default in the state dir, relative override, confined to the state dir (P-1), empty refused", () => {
  assert.equal(parseAttendPolicy(JSON.stringify({ sessions: {} }), "/p", "/state").gateEventFile, join("/state", DEFAULT_GATE_EVENT_FILE));
  assert.equal(DEFAULT_GATE_EVENT_FILE, "gate-events.jsonl");
  assert.equal(parseAttendPolicy(JSON.stringify({ sessions: {}, gateEventFile: "ev/x.jsonl" }), "/p", "/state").gateEventFile, join("/state", "ev/x.jsonl"));
  assert.equal(parseAttendPolicy(JSON.stringify({ sessions: {}, gateEventFile: "/state/ev.jsonl" }), "/p", "/state").gateEventFile, "/state/ev.jsonl", "an absolute path inside the state dir is accepted");
  // Outside the state dir: refused at parse (no valid policy, no attend).
  for (const bad of ["/var/ev.jsonl", "../ev.jsonl", "ev/../../ev.jsonl", "/state-other/ev.jsonl", "/state", "."]) {
    assert.throws(() => parseAttendPolicy(JSON.stringify({ sessions: {}, gateEventFile: bad }), "/p", "/state"), /"gateEventFile" must be a path inside the state dir/, bad);
  }
  assert.throws(() => parseAttendPolicy(JSON.stringify({ sessions: {}, gateEventFile: "" }), "/p", "/s"), /"gateEventFile" must be a non-empty path/);
});

test("gate events (P-1): every append is confined — symlinked file, symlinked directory escape, group/other-writable file, non-regular file are refused before a byte is written", async () => {
  const outside = mkdtempSync(join(ROOT_TMP, "ge-outside-"));
  const victim = join(outside, "victim.txt");
  const run = (prepare: (dir: string) => void, gateEventFile = "gate-events.jsonl") => runSequence(COVER_ALL, [sess("ahp-session:/p1", tc("tc-p1", "ls")), sess("ahp-session:/p1")], { prepare, gateEventFile });
  // Symlink at the file path → O_NOFOLLOW refuses; the target is untouched.
  writeFileSync(victim, "orig\n");
  const link = await run((dir) => symlinkSync(victim, join(dir, "gate-events.jsonl")));
  assert.equal(readFileSync(victim, "utf8"), "orig\n", "symlink target never appended to");
  assert.deepEqual(link.actions.filter((a) => a.gateEventError).map((a) => a.gateEventError.type), ["gate_opened", "gate_resolved"]);
  assert.equal(link.calls.length, 1, "answering unaffected");
  // A subdirectory that is a symlink out of the state dir → refused (realpath check).
  const sub = await run((dir) => symlinkSync(outside, join(dir, "ev")), "ev/out.jsonl");
  assert.equal(existsSync(join(outside, "out.jsonl")), false, "nothing created outside the state dir");
  assert.match(sub.actions.find((a) => a.gateEventError)?.gateEventError.message, /outside the state dir/);
  // Group/other-writable existing file → refused, file unchanged.
  let gw = "";
  const wr = await run((dir) => { gw = join(dir, "gate-events.jsonl"); writeFileSync(gw, ""); chmodSync(gw, 0o666); });
  assert.equal(readFileSync(gw, "utf8"), "");
  assert.match(wr.actions.find((a) => a.gateEventError)?.gateEventError.message, /group\/other-writable/);
  // A FIFO / directory at the path → refused (not a regular file / EISDIR).
  const isdir = await run((dir) => mkdirSync(join(dir, "gate-events.jsonl")));
  assert.equal(isdir.actions.filter((a) => a.gateEventError).length, 2);
  // The happy path still works and the file is 0600, owned by us.
  const ok = await run(() => {});
  assert.deepEqual(ok.events.map((e) => e.type), ["gate_opened", "gate_resolved"]);
  const st = statSync(ok.policy.gateEventFile);
  assert.equal(st.mode & 0o777, 0o600);
  if (process.getuid) assert.equal(st.uid, process.getuid());
  // Direct: appendGateEventLine refuses a path whose directory is outside the state dir.
  await assert.rejects(appendGateEventLine(join(outside, "x.jsonl"), ok.dir, "{}\n"), /outside the state dir/);
  assert.equal(existsSync(join(outside, "x.jsonl")), false);
});

test("gate events (a): in-envelope tool-confirmation → gate_opened + gate_resolved answered-by-attend; answer payload unchanged", async () => {
  const r = await runSequence(COVER_ALL, [sess("ahp-session:/a", tc("tc-1", "npm test")), sess("ahp-session:/a")]);
  assert.deepEqual(r.events.map((e) => e.type), ["gate_opened", "gate_resolved"]);
  const [o, z] = r.events;
  assert.deepEqual(o, {
    v: 1, ts: "2026-12-14T17:00:00.000Z", type: "gate_opened",
    gate: { target: "ws://h:1", sessionUri: "ahp-session:/a", turnId: "t1", gateId: "tc-1", kind: "tool-confirmation" },
    command_shape: "npm test", classification: "in-envelope", answerer: "attend", wait_ms: null, how: null,
  });
  assert.deepEqual([z.how, z.answerer, z.classification, z.wait_ms, z.command_shape], ["answered-by-attend", "attend", "in-envelope", 20_000, "npm test"]);
  // Answering is untouched: one ticketed answer with the exact bytes.
  assert.deepEqual(r.calls, [{ sessionUri: "ahp-session:/a", gateId: "tc-1", payloadText: ATTEND_ANSWER_PAYLOAD, ticketSha256: `ticket:ahp-session:/a:tc-1:${ATTEND_ANSWER_PAYLOAD}` }]);
  assert.deepEqual(r.actions.map((a) => [a.decision, a.basis]), [["answered", "policy-covered"]]);
  assert.equal(statSync(r.policy.gateEventFile).mode & 0o777, 0o600);
});

test("gate events (b): out-of-envelope gate → gate_opened + gate_escalated (escalated:<basis>), not answered; resolves as escalated via the session surface", async () => {
  const strict = { sessions: { "ahp-session:/other": { answer: ["tool-confirmation"] } } };
  const r = await runSequence(strict, [sess("ahp-session:/b", tc("tc-2", "rm -rf build")), sess("ahp-session:/b")]);
  assert.equal(r.calls.length, 0);
  assert.deepEqual(r.events.map((e) => [e.type, e.classification, e.answerer, e.how]), [
    ["gate_opened", "escalated:session-uncovered", null, null],
    ["gate_escalated", "escalated:session-uncovered", null, null],
    ["gate_resolved", "escalated:session-uncovered", "session-surface", "escalated"],
  ]);
  assert.equal(r.events[0].ts, r.events[1].ts, "the opened/escalated pair is appended at the same moment");
  const kindUnc = await runSequence({ sessions: { "*": { answer: [] } } }, [sess("ahp-session:/b", tc("tc-3", "ls"))]);
  assert.deepEqual(kindUnc.events.map((e) => [e.type, e.classification]), [["gate_opened", "escalated:kind-uncovered"], ["gate_escalated", "escalated:kind-uncovered"]]);
  const human = await runSequence({ sessions: { "*": { answer: ["tool-confirmation"], humanTicketed: true } } }, [sess("ahp-session:/b", tc("tc-4", "ls"))]);
  assert.deepEqual(human.events.map((e) => [e.type, e.classification]), [["gate_opened", "human-ticketed"], ["gate_escalated", "human-ticketed"]]);
  assert.equal(human.calls.length, 0);
});

test("gate events (c): input-kind gate → gate_opened + gate_escalated (kind-excluded), command_shape null, never answered — even when the policy lists input", async () => {
  const pol = { sessions: { "*": { answer: ["tool-confirmation", "input"] } } };
  const r = await runSequence(pol, [{ sessions: 1, waiting: [{ uri: "ahp-session:/c", gates: [{ kind: "input", id: "rq-1", turnId: "t1", commandShape: commandShapeOf({ kind: "input", toolInput: "x" }) }] }] }]);
  assert.equal(r.calls.length, 0);
  assert.deepEqual(r.events.map((e) => [e.type, e.classification, e.command_shape, e.gate.kind]), [
    ["gate_opened", "kind-excluded", null, "input"],
    ["gate_escalated", "kind-excluded", null, "input"],
  ]);
});

test("gate events (d): the same gate across 3 polls → exactly one gate_opened (and one gate_escalated)", async () => {
  const seen = sess("ahp-session:/d", tc("tc-5", "make"));
  const r = await runSequence({ sessions: {} }, [seen, seen, seen]);
  assert.equal(r.events.filter((e) => e.type === "gate_opened").length, 1);
  assert.equal(r.events.filter((e) => e.type === "gate_escalated").length, 1);
  assert.equal(r.events.filter((e) => e.type === "gate_resolved").length, 0, "still open: no resolve");
  // A gate-disabled deferral re-decides the gate on later cycles: still one gate_opened.
  let n = 0;
  const deferred = await runSequence(COVER_ALL, [sess("ahp-session:/d", tc("tc-6", "make")), sess("ahp-session:/d", tc("tc-6", "make")), sess("ahp-session:/d", tc("tc-6", "make")), sess("ahp-session:/d")], {
    answer: async (req) => (++n < 3 ? { result: "refused", code: "gate-disabled", exitCode: 1, verified: null, resolution: null, message: "held", ticketSha256: req.ticketSha256 } : okOutcome(req)),
  });
  assert.equal(deferred.calls.length, 3);
  assert.deepEqual(deferred.events.map((e) => [e.type, e.how]), [["gate_opened", null], ["gate_resolved", "answered-by-attend"]]);
  assert.equal(deferred.events[1].wait_ms, 60_000);
});

test("gate events: a failed in-envelope answer emits gate_escalated (escalated:answer-failed) at the escalation", async () => {
  const r = await runSequence(COVER_ALL, [sess("ahp-session:/f", tc("tc-7", "git push")), sess("ahp-session:/f")], {
    answer: async (req) => ({ result: "refused", code: "not-allowlisted", exitCode: 1, verified: null, resolution: null, message: "m", ticketSha256: req.ticketSha256 }),
  });
  assert.deepEqual(r.events.map((e) => [e.type, e.classification, e.answerer, e.how]), [
    ["gate_opened", "in-envelope", "attend", null],
    ["gate_escalated", "escalated:answer-failed", null, null],
    ["gate_resolved", "escalated:answer-failed", "session-surface", "escalated"],
  ]);
});

test("gate events: resolve attribution is best-known, never guessed (resolutionOf table + presence from the read)", async () => {
  const table: [OpenGateFacts, boolean | null, string, string][] = [
    [{ answered: "ok", escalated: false }, true, "answered-by-attend", "attend"],
    [{ answered: "ok", escalated: false }, null, "answered-by-attend", "attend"],
    [{ answered: null, escalated: true }, false, "session-gone", "unknown"],
    [{ answered: "unknown", escalated: true }, true, "unknown", "unknown"],
    [{ answered: "error", escalated: true }, true, "unknown", "unknown"],
    [{ answered: "refused", escalated: true }, true, "escalated", "session-surface"],
    [{ answered: null, escalated: true }, null, "unknown", "unknown"],
    [{ answered: null, escalated: false }, true, "session-surface", "session-surface"],
  ];
  for (const [f, p, how, answerer] of table) assert.deepEqual(resolutionOf(f, p), { how, answerer }, JSON.stringify([f, p]));
  const g = tc("tc-8", "ls");
  // Session absent from a complete listing → session-gone.
  const gone = await runSequence({ sessions: {} }, [sess("ahp-session:/g", g), { sessions: 0, waiting: [], presence: { readable: [], unreadable: [], complete: true } }]);
  assert.deepEqual(gone.events.at(-1)?.how, "session-gone");
  // Unreadable this cycle → not resolved; listing failed → unknown.
  const unread = await runSequence({ sessions: {} }, [sess("ahp-session:/g", g), { sessions: 1, waiting: [], presence: { readable: [], unreadable: ["ahp-session:/g"], complete: true } }, { sessions: 0, waiting: [], presence: { readable: [], unreadable: [], complete: false } }]);
  assert.deepEqual(unread.events.map((e) => [e.type, e.how, e.wait_ms]), [["gate_opened", null, null], ["gate_escalated", null, null], ["gate_resolved", "unknown", 40_000]]);
  // No presence facts at all → unknown.
  const nopres = await runSequence({ sessions: {} }, [sess("ahp-session:/g", g), { sessions: 1, waiting: [] }]);
  assert.equal(nopres.events.at(-1)?.how, "unknown");
  // A failed read cycle resolves nothing.
  const dir = mkdtempSync(join(ROOT_TMP, "ge-fail-"));
  const policy = parseAttendPolicy(JSON.stringify({ sessions: {} }), join(dir, "p.json"), dir);
  let i = 0;
  await runAttendLoop({ policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: 2, sleep: async () => {}, read: async () => { if (i++ === 1) throw new Error("socket closed"); return sess("ahp-session:/g", g); }, ticketFor: () => "t", answer: async () => { throw new Error("no"); }, host: { label: null, source: "x" } });
  assert.deepEqual(readFileSync(policy.gateEventFile, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as GateEvent).type), ["gate_opened", "gate_escalated"]);
});

/** A read with settle facts: `st` is the session's status + active turn. */
const withState = (uri: string, st: { status: string; activeTurnId: string | null }, ...gates: ReturnType<typeof tc>[]): Read => ({ ...sess(uri, ...gates), sessionStates: { [uri]: st } });
const SETTLED = { status: "idle", activeTurnId: null };
const PARKED = { status: "input_needed", activeTurnId: "t1" };
const RUNNING = { status: "in_progress", activeTurnId: "t1" };
const asStream = (evs: GateEvent[]) => evs as unknown as GateStreamEvent[];

test("gate_died: escalated gate + session settles without the gate clearing → exactly one gate_died; answered and still-open gates emit none", async () => {
  const U = "ahp-session:/dead";
  const r = await runSequence({ sessions: {} }, [withState(U, PARKED, tc("tc-d1", "git push")), withState(U, SETTLED), withState(U, SETTLED), withState(U, SETTLED)]);
  assert.equal(r.calls.length, 0, "answering unchanged: nothing sent");
  const died = r.events.filter((e) => e.type === "gate_died");
  assert.equal(died.length, 1);
  assert.deepEqual(died[0], {
    v: 1, ts: "2026-12-14T17:00:20.000Z", type: "gate_died",
    gate: { target: "ws://h:1", sessionUri: U, turnId: "t1", gateId: "tc-d1", kind: "tool-confirmation" },
    command_shape: "git push", classification: "escalated:session-uncovered", answerer: null, wait_ms: 20_000, how: null,
  });
  assert.equal(r.events.filter((e) => e.type === "gate_resolved").length, 0, "gate_died is the gate's closing event, in place of gate_resolved");
  // Answered by attend, then settled: resolved, never died.
  const ans = await runSequence(COVER_ALL, [withState(U, PARKED, tc("tc-d2", "npm test")), withState(U, SETTLED)]);
  assert.deepEqual(ans.events.filter((e) => (e.type as string) !== "turn_ended").map((e) => [e.type, e.how]), [["gate_opened", null], ["gate_resolved", "answered-by-attend"]]);
  // Escalated and still open (session parked on it) across reads: none.
  const still = await runSequence({ sessions: {} }, [withState(U, PARKED, tc("tc-d3", "make")), withState(U, PARKED, tc("tc-d3", "make")), withState(U, PARKED, tc("tc-d3", "make"))]);
  assert.deepEqual(still.events.map((e) => e.type), ["gate_opened", "gate_escalated"]);
  // Escalated, then cleared while the turn keeps running (answered on the session surface): resolved, not died.
  const cont = await runSequence({ sessions: {} }, [withState(U, PARKED, tc("tc-d4", "make")), withState(U, RUNNING), withState(U, SETTLED)]);
  assert.deepEqual(cont.events.filter((e) => (e.type as string) !== "turn_ended").map((e) => [e.type, e.how]), [["gate_opened", null], ["gate_escalated", null], ["gate_resolved", "escalated"]]);
  // input (kind-excluded) dies the same way; classification is the gate's own.
  const inp = await runSequence({ sessions: {} }, [{ ...withState(U, PARKED), waiting: [{ uri: U, gates: [{ kind: "input", id: "rq-9", turnId: "t1", commandShape: null }] }] }, withState(U, SETTLED)]);
  assert.deepEqual(inp.events.filter((e) => e.type === "gate_died").map((e) => e.classification), ["kind-excluded"]);
  // No settle facts on the read (older read shape): no death, no turn end — prior behavior.
  const legacy = await runSequence({ sessions: {} }, [sess(U, tc("tc-d5", "make")), sess(U)]);
  assert.deepEqual(legacy.events.map((e) => e.type), ["gate_opened", "gate_escalated", "gate_resolved"]);
  // Rules, directly.
  assert.equal(sessionSettled({ status: "idle", activeTurnId: null }), true);
  assert.equal(sessionSettled({ status: "error", activeTurnId: null }), true);
  assert.equal(sessionSettled({ status: "idle", activeTurnId: "t1" }), false);
  assert.equal(sessionSettled({ status: "unknown", activeTurnId: null }), false);
  assert.equal(sessionSettled(undefined), false);
  assert.equal(diesWithTurn({ answered: null, escalated: true }), true);
  assert.equal(diesWithTurn({ answered: "refused", escalated: true }), true);
  assert.equal(diesWithTurn({ answered: "unknown", escalated: true }), false, "an unverified dispatch may be what cleared it");
  assert.equal(diesWithTurn({ answered: "ok", escalated: false }), false);
  assert.equal(diesWithTurn({ answered: null, escalated: false }), false);
});

test("turn_ended: an answered gate followed by the session settling with no further activity → turn_ended with the answered resolution in its history", async () => {
  const U = "ahp-session:/turn";
  const r = await runSequence(COVER_ALL, [withState(U, PARKED, tc("tc-t1", "npm test")), withState(U, SETTLED), withState(U, SETTLED)]);
  const ended = asStream(r.events).filter((e): e is TurnEndedEvent => e.type === "turn_ended");
  assert.equal(ended.length, 1, "one turn_ended per turn identity");
  assert.deepEqual(ended[0], {
    v: 1, ts: "2026-12-14T17:00:20.000Z", type: "turn_ended",
    gate: { target: "ws://h:1", sessionUri: U, turnId: "t1", gateId: null, kind: null },
    command_shape: null, classification: null, answerer: null, wait_ms: null, how: null,
    turn: { status: "idle", firstGateOpenedAt: "2026-12-14T17:00:00.000Z", lastGateClosedAt: "2026-12-14T17:00:20.000Z", activeReadsAfterLastGate: 0, activeTurnIdsAfterLastGate: [] },
    history: [{ gateId: "tc-t1", kind: "tool-confirmation", classification: "in-envelope", end: "gate_resolved", how: "answered-by-attend", answerer: "attend", wait_ms: 20_000, closedAt: "2026-12-14T17:00:20.000Z" }],
  });
  assert.deepEqual(r.events.map((e) => e.type), ["gate_opened", "gate_resolved", "turn_ended"], "turn_ended follows the closing event");
  assert.equal(r.calls.length, 1, "answering unchanged: one ticketed answer");
});

test("turn_ended: a gate answered and the turn CONTINUING emits turn_ended only at the turn's actual end, the continuation in the record; a died gate is in the history", async () => {
  const U = "ahp-session:/cont";
  const r = await runSequence(COVER_ALL, [withState(U, PARKED, tc("tc-c1", "npm test")), withState(U, RUNNING), withState(U, RUNNING), withState(U, SETTLED)]);
  const ended = asStream(r.events).filter((e): e is TurnEndedEvent => e.type === "turn_ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].ts, "2026-12-14T17:01:00.000Z", "emitted at the read that shows the session settled");
  assert.deepEqual(ended[0].turn, { status: "idle", firstGateOpenedAt: "2026-12-14T17:00:00.000Z", lastGateClosedAt: "2026-12-14T17:00:20.000Z", activeReadsAfterLastGate: 2, activeTurnIdsAfterLastGate: ["t1"] });
  // Two gates on one turn: the turn waits for both; the history carries both closings.
  const two = await runSequence({ sessions: { "*": { answer: ["tool-confirmation"] } } }, [
    { ...withState(U, PARKED), waiting: [{ uri: U, gates: [tc("tc-c2", "npm test"), { kind: "input", id: "rq-c3", turnId: "t1", commandShape: null }] }] },
    { ...withState(U, PARKED), waiting: [{ uri: U, gates: [{ kind: "input", id: "rq-c3", turnId: "t1", commandShape: null }] }] },
    withState(U, SETTLED),
  ]);
  assert.deepEqual(two.events.map((e) => e.type), ["gate_opened", "gate_opened", "gate_escalated", "gate_resolved", "gate_died", "turn_ended"]);
  const h = (asStream(two.events).at(-1) as TurnEndedEvent).history;
  assert.deepEqual(h.map((x) => [x.gateId, x.end, x.how]), [["tc-c2", "gate_resolved", "answered-by-attend"], ["rq-c3", "gate_died", null]]);
  // Session gone from a complete listing: no turn_ended (gate_resolved session-gone says it).
  const gone = await runSequence(COVER_ALL, [withState(U, PARKED, tc("tc-c4", "ls")), { sessions: 0, waiting: [], presence: { readable: [], unreadable: [], complete: true }, sessionStates: {} }]);
  assert.equal(gone.events.filter((e) => (e.type as string) === "turn_ended").length, 0);
});

test("gate_died (P-3/R1-1): a NEW turn starts within one poll of an escalated, unanswered gate → gate_died, no gate_resolved; the old turn ends by replacement", async () => {
  const U = "ahp-session:/replaced";
  const NEXT = { status: "in_progress", activeTurnId: "t2" };
  const r = await runSequence({ sessions: {} }, [withState(U, PARKED, tc("tc-r1", "git push")), withState(U, NEXT), withState(U, NEXT)]);
  assert.equal(r.calls.length, 0, "nothing answered by attend");
  assert.deepEqual(r.events.map((e) => e.type), ["gate_opened", "gate_escalated", "gate_died", "turn_ended"]);
  assert.equal(r.events.filter((e) => e.type === "gate_resolved").length, 0, "an unanswered gate never reads as resolved how=escalated/answerer=session-surface");
  const died = r.events.find((e) => e.type === "gate_died")!;
  assert.deepEqual([died.answerer, died.how, died.wait_ms, died.gate.turnId], [null, null, 20_000, "t1"]);
  const ended = asStream(r.events).filter((e): e is TurnEndedEvent => e.type === "turn_ended");
  assert.equal(ended.length, 1, "once per turn identity");
  assert.deepEqual(ended[0].turn, { status: "in_progress", firstGateOpenedAt: "2026-12-14T17:00:00.000Z", lastGateClosedAt: "2026-12-14T17:00:20.000Z", activeReadsAfterLastGate: 1, activeTurnIdsAfterLastGate: ["t2"] });
  assert.deepEqual(ended[0].history.map((h) => [h.gateId, h.end]), [["tc-r1", "gate_died"]]);
  // Answered by attend, then a new turn: resolved (attend answered), turn ended by replacement.
  const ans = await runSequence(COVER_ALL, [withState(U, PARKED, tc("tc-r2", "npm test")), withState(U, NEXT)]);
  assert.deepEqual(ans.events.map((e) => [e.type, e.how]), [["gate_opened", null], ["gate_resolved", "answered-by-attend"], ["turn_ended", null]]);
  // The SAME turn still active after the gate cleared: resolved via the surface, not died, no turn end yet.
  const same = await runSequence({ sessions: {} }, [withState(U, PARKED, tc("tc-r3", "make")), withState(U, RUNNING)]);
  assert.deepEqual(same.events.map((e) => [e.type, e.how]), [["gate_opened", null], ["gate_escalated", null], ["gate_resolved", "escalated"]]);
  // Rules, directly.
  assert.equal(turnReplaced({ activeTurnId: "t2" }, "t1"), true);
  assert.equal(turnReplaced({ activeTurnId: "t1" }, "t1"), false);
  assert.equal(turnReplaced({ activeTurnId: null }, "t1"), false);
  assert.equal(turnReplaced(undefined, "t1"), false);
  assert.equal(turnOver({ status: "unknown", activeTurnId: "t9" }, "t1"), true, "replacement ends the turn whatever the status");
  assert.equal(turnOver({ status: "unknown", activeTurnId: null }, "t1"), false);
  assert.equal(turnOver(SETTLED, "t1"), true);
});

test("turn_ended (P-4): sequential gates on one turn — the after-last-gate count resets on each gate open/close, so a silent death after gate 2 reads as no continuation", async () => {
  const U = "ahp-session:/seq";
  const g1 = tc("tc-s1", "npm test"), g2 = tc("tc-s2", "npm run build");
  // gate 1 answered → two active reads → gate 2 answered → the session settles at once (silent after gate 2).
  const r = await runSequence(COVER_ALL, [withState(U, PARKED, g1), withState(U, RUNNING), withState(U, RUNNING), withState(U, PARKED, g2), withState(U, SETTLED)]);
  assert.deepEqual(r.events.map((e) => e.type), ["gate_opened", "gate_resolved", "gate_opened", "gate_resolved", "turn_ended"]);
  const ended = asStream(r.events).at(-1) as TurnEndedEvent;
  assert.deepEqual(ended.turn, { status: "idle", firstGateOpenedAt: "2026-12-14T17:00:00.000Z", lastGateClosedAt: "2026-12-14T17:01:20.000Z", activeReadsAfterLastGate: 0, activeTurnIdsAfterLastGate: [] }, "shape (b) — answered, never continued — stays visible");
  assert.deepEqual(ended.history.map((h) => h.gateId), ["tc-s1", "tc-s2"]);
  // Same sequence, but the turn DOES continue after gate 2: only the post-gate-2 reads count.
  const c = await runSequence(COVER_ALL, [withState(U, PARKED, g1), withState(U, RUNNING), withState(U, RUNNING), withState(U, PARKED, g2), withState(U, RUNNING), withState(U, SETTLED)]);
  assert.equal((asStream(c.events).at(-1) as TurnEndedEvent).turn.activeReadsAfterLastGate, 1);
});

test("gate events (W3): dry-run emissions carry dry_run: true; non-dry-run events omit the field", async () => {
  const U = "ahp-session:/dry";
  const dry = await runSequence(COVER_ALL, [withState(U, PARKED, tc("tc-w1", "ls"), { kind: "input", id: "rq-w2", turnId: "t1", commandShape: null }), withState(U, SETTLED)], { dryRun: true });
  assert.equal(dry.calls.length, 0, "dry-run answers nothing");
  assert.deepEqual(dry.events.map((e) => e.type), ["gate_opened", "gate_opened", "gate_escalated", "gate_resolved", "gate_died", "turn_ended"]);
  for (const e of asStream(dry.events)) assert.equal(e.dry_run, true, `${e.type} carries dry_run`);
  const live = await runSequence(COVER_ALL, [withState(U, PARKED, tc("tc-w3", "ls")), withState(U, SETTLED)]);
  for (const e of asStream(live.events)) assert.equal(Object.hasOwn(e, "dry_run"), false, `${e.type} omits dry_run`);
});

test("gate events (P-6): the heartbeat and the loop summary name the gate event file (non-default path visible to collectors)", async () => {
  const r = await runSequence({ ...COVER_ALL, gateEventFile: "ev/custom.jsonl" }, [sess("ahp-session:/p6")], { prepare: (dir) => mkdirSync(join(dir, "ev")) });
  assert.equal(r.summary.gateEventFile, join(r.dir, "ev/custom.jsonl"));
  const hb = JSON.parse(readFileSync(r.policy.heartbeat, "utf8")) as Heartbeat;
  assert.equal(hb.gateEventFile, join(r.dir, "ev/custom.jsonl"));
});

test("gate events: emission failure is isolated — answers proceed byte-identically, the error lands in the action log", async () => {
  // A directory at the event path (inside the state dir): every append fails (EISDIR).
  const r = await runSequence(COVER_ALL, [sess("ahp-session:/e", tc("tc-9", "npm test")), sess("ahp-session:/e")], { gateEventFile: "blocker", prepare: (dir) => mkdirSync(join(dir, "blocker")) });
  assert.deepEqual(r.calls, [{ sessionUri: "ahp-session:/e", gateId: "tc-9", payloadText: ATTEND_ANSWER_PAYLOAD, ticketSha256: `ticket:ahp-session:/e:tc-9:${ATTEND_ANSWER_PAYLOAD}` }]);
  assert.deepEqual(r.summary.decisions, { answered: 1, escalated: 0, "would-answer": 0, "would-escalate": 0, deferred: 0 });
  const errs = r.actions.filter((a) => a.gateEventError).map((a) => a.gateEventError.type);
  assert.deepEqual(errs, ["gate_opened", "gate_resolved"]);
  assert.deepEqual(r.actions.filter((a) => a.decision).map((a) => [a.decision, a.basis, a.answerOutcome?.result]), [["answered", "policy-covered", "ok"]]);
  assert.equal(r.logs.filter((l) => l.startsWith("gate-event: ")).length, 2);
  // A sink that throws synchronously is isolated too.
  const dir = mkdtempSync(join(ROOT_TMP, "ge-throw-"));
  const policy = parseAttendPolicy(JSON.stringify(COVER_ALL), join(dir, "p.json"), dir);
  const calls: AnswerRequest[] = [];
  await runAttendLoop({ policy, target: "ws://h:1", stateDir: dir, dryRun: false, maxCycles: 1, sleep: async () => {}, read: async () => sess("ahp-session:/e", tc("tc-10")), ticketFor: () => "t", answer: async (req) => { calls.push(req); return okOutcome(req); }, host: { label: null, source: "x" }, gateEvents: { emit: () => { throw new Error("boom"); }, flush: async () => {} } });
  assert.equal(calls.length, 1);
});

test("gate events: command_shape — tool input string or .command, secret-scrubbed, truncated at 500; null for other kinds", () => {
  assert.equal(commandShapeOf({ kind: "tool-confirmation", toolInput: "ls -la" }), "ls -la");
  assert.equal(commandShapeOf({ kind: "tool-confirmation", toolInput: { command: "git status", cwd: "/x" } }), "git status");
  assert.equal(commandShapeOf({ kind: "tool-confirmation", toolInput: { path: "/x" } }), '{"path":"/x"}');
  assert.equal(commandShapeOf({ kind: "tool-confirmation" }), null);
  assert.equal(commandShapeOf({ kind: "input", toolInput: "ls" }), null);
  assert.equal(commandShapeOf({ kind: "tool-confirmation", toolInput: "x".repeat(900) })?.length, COMMAND_SHAPE_MAX);
  assert.equal(commandShapeOf({ kind: "tool-confirmation", toolInput: "curl -H 'Authorization: Bearer abcdef123456' https://x" }), "curl -H 'Authorization: Bearer [REDACTED]' https://x");
  assert.equal(classificationOf({ answer: true, basis: "policy-covered" }), "in-envelope");
});

test("gate events (P-2): command_shape redaction boundary — space-separated secret flags and URI userinfo are redacted; the named boundary is kept", () => {
  const cs = (t: string) => commandShapeOf({ kind: "tool-confirmation", toolInput: t });
  // Space-separated secret-named flags.
  assert.equal(cs("deploy --token abc123 --env prod"), "deploy --token [REDACTED] --env prod");
  assert.equal(cs("mysql --password hunter2 -h db"), "mysql --password [REDACTED] -h db");
  assert.equal(cs("tool --api-key  k-1 x"), "tool --api-key  [REDACTED] x");
  assert.equal(cs("tool --client-secret 'a b c' next"), "tool --client-secret '[REDACTED]' next");
  assert.equal(cs('tool --auth-token "x y"'), 'tool --auth-token "[REDACTED]"');
  assert.equal(cs("tool -password p"), "tool -password [REDACTED]");
  assert.equal(cs("tool --token=abc --password:xyz"), "tool --token=[REDACTED] --password:[REDACTED]", "= / : forms, as before");
  // URI userinfo.
  assert.equal(cs("git clone https://user:s3cret@github.com/o/r.git"), "git clone https://user:[REDACTED]@github.com/o/r.git");
  assert.equal(cs("psql postgres://app:pw@db:5432/x"), "psql postgres://app:[REDACTED]@db:5432/x");
  assert.equal(cs("curl https://tok3n@api.test/x"), "curl https://[REDACTED]@api.test/x", "a bare userinfo on http(s) is a credential");
  assert.equal(cs("git clone ssh://git@github.com/o/r.git"), "git clone ssh://git@github.com/o/r.git", "ssh login name kept");
  // Kept: not a secret value, or outside the boundary.
  assert.equal(cs("tool --token-file ./t --max-tokens 5"), "tool --token-file ./t --max-tokens 5");
  assert.equal(cs("tool --token --verbose"), "tool --token --verbose", "a following flag is not a value");
  assert.equal(cs("mysql -pSECRET"), "mysql -pSECRET", "boundary: attached short-flag values are not redacted");
  assert.equal(cs("scp f git@host:path"), "scp f git@host:path", "boundary: scheme-less user@host");
  // Idempotent.
  const once = scrubCommandLine("x --token a https://u:p@h --password 'q r'");
  assert.equal(scrubCommandLine(once), once);
});

// ---- end to end against a fake host ------------------------------------------

const TOKEN = "attend-token-5521";
const IDLE = 1, INPUT = 24;
const states = new Map<string, any>();
const listedUris: string[] = [];
const frames: { method: string; channel: string; action?: Record<string, unknown> }[] = [];

function addSession(uri: string, status: number, chat: Record<string, unknown>, title = ""): void {
  const chatUri = `ahp-chat:/${uri.split("/").pop()}`;
  states.set(uri, { resource: uri, provider: "copilotcli", title, status, lifecycle: "ready", activeClients: [], chats: [{ resource: chatUri }], defaultChat: chatUri, customizations: [] });
  states.set(chatUri, { resource: chatUri, turns: [], ...chat });
  listedUris.push(uri);
}
const toolGate = (turnId: string, id: string) => ({ activeTurn: { id: turnId, startedAt: "2026-12-10T11:00:00.000Z", message: {}, responseParts: [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: id, toolName: "bash", displayName: "Bash", toolInput: `echo ${id}`, options: [{ id: "allow-once", label: "Allow once", kind: "approve" }, { id: "allow-always", label: "Always", kind: "approve" }] } }], usage: undefined } });
const inputGate = (turnId: string, id: string) => ({ activeTurn: { id: turnId, startedAt: "2026-12-10T11:05:00.000Z", message: {}, responseParts: [{ kind: "inputRequest", request: { id, questions: [] } }], usage: undefined } });

const S = { covered: "ahp-session:/covered", human: "ahp-session:/human", input: "ahp-session:/input", uncovered: "ahp-session:/uncovered", idle: "ahp-session:/idle" };
addSession(S.covered, INPUT, toolGate("turn-c", "tc-cov"), "Covered");
addSession(S.human, INPUT, toolGate("turn-h", "tc-hum"), "Human");
addSession(S.input, INPUT, inputGate("turn-i", "rq-in"), "Input");
addSession(S.uncovered, INPUT, toolGate("turn-u", "tc-unc"), "Uncovered");
addSession(S.idle, IDLE, { turns: [] }, "Idle");

let wss: WebSocketServer; let port = 0;
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => cb(info.req.headers.authorization === `Bearer ${TOKEN}`, 401),
  });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let serverSeq = 1;
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; action?: Record<string, unknown>; clientSeq?: number } };
      const ch = f.params?.channel ?? "";
      if (f.method && f.method !== "initialize") frames.push({ method: f.method, channel: ch, ...(f.params?.action ? { action: f.params.action } : {}) });
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "listSessions": return reply(f.id, { items: listedUris.map((u) => ({ resource: u, provider: "copilotcli", title: states.get(u).title, status: states.get(u).status, createdAt: "2026-12-10T08:00:00.000Z", modifiedAt: "2026-12-10T12:00:00.000Z" })) });
        case "subscribe": {
          const state = states.get(ch);
          return reply(f.id, state ? { snapshot: { state: structuredClone(state), serverSeq: 1 } } : {});
        }
        case "dispatchAction":
          // Echo (the client reducer applies it → the gate clears → verify passes).
          return ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: ch, action: f.params!.action, serverSeq: ++serverSeq, origin: { clientId: "x", clientSeq: f.params!.clientSeq } } }));
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => wss.close());

let n = 0;
const TOKEN_FILE = (() => { const p = join(ROOT_TMP, "token"); writeFileSync(p, `${TOKEN}\n`); return p; })();
const URL_ = () => `ws://127.0.0.1:${port}`;
const SCOPE = () => parseDirectUrl(URL_()).url;
const D = () => ["--url", URL_(), "--token-file", TOKEN_FILE];
const POLICY = (over: Record<string, unknown> = {}) => ({
  sessions: {
    [S.covered]: { answer: ["tool-confirmation"] },
    [S.human]: { answer: ["tool-confirmation"], humanTicketed: true },
    [S.input]: { answer: ["tool-confirmation", "input"] }, // input listed: still never answered
    [S.idle]: { answer: ["tool-confirmation"] },
  },
  escalateDefault: true, cadenceS: 1, ...over,
});

/** A fresh state dir with a policy (null = none), a host label, and an allowlist. */
function home(policy: Record<string, unknown> | null, allow: string[] = []): string {
  const h = join(ROOT_TMP, `home-${++n}`);
  mkdirSync(h, { mode: 0o700 });
  writeFileSync(join(h, ".host-label"), "attend-box\n");
  if (policy) writeFileSync(join(h, ATTEND_POLICY_FILE), JSON.stringify(policy));
  if (allow.length) writeFileSync(join(h, ".write-sessions"), allow.join("\n") + "\n", { mode: 0o600 });
  return h;
}

interface Run { exitCode: number | undefined; out: string; err: string; frames: typeof frames }
async function run(h: string, argv: string[]): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  const start = frames.length;
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const priorHome = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = h;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n"), frames: frames.slice(start) };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome;
  }
}
const jsonOf = (r: Run) => JSON.parse(r.out) as Record<string, any>;
const actions = (h: string) => readFileSync(join(h, ATTEND_ACTIONS_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as AttendAction);
const byGate = (h: string) => Object.fromEntries(actions(h).map((a) => [a.gateId, a]));

/** Stub runner: records the answer calls (shape) and reports success. */
function stubRunner() {
  const calls: { targetArgs: string[]; req: AnswerRequest }[] = [];
  setAttendAnswerRunner((targetArgs) => async (req) => { calls.push({ targetArgs, req }); return { result: "ok", code: null, exitCode: 0, verified: true, resolution: "running", message: null, ticketSha256: req.ticketSha256 }; });
  return calls;
}

test("attend refuses to start without a policy file: usage, no host contacted, no lock, no heartbeat", async () => {
  setAttendAnswerRunner(undefined);
  const h = home(null);
  const r = await run(h, ["attend", ...D(), "--max-cycles", "1", "--json"]);
  assert.equal(r.exitCode, 1);
  assert.equal(jsonOf(r).error, "usage");
  assert.match(jsonOf(r).message, /no policy file at .*attend-policy\.json — no policy = no attend/);
  assert.equal(r.frames.length, 0);
  assert.ok(!existsSync(join(h, DEFAULT_HEARTBEAT_FILE)));
  assert.ok(!existsSync(join(h, lockFileFor(SCOPE()))));
  // A malformed policy is refused the same way; so is a missing --policy path.
  const bad = home({ sessions: {}, escalateDefault: false });
  assert.match(jsonOf(await run(bad, ["attend", ...D(), "--max-cycles", "1", "--json"])).message, /"escalateDefault" must be true/);
  assert.match(jsonOf(await run(h, ["attend", ...D(), "--policy", join(h, "nope.json"), "--max-cycles", "1", "--json"])).message, /no policy file at .*nope\.json/);
  // No target: usage before anything.
  assert.equal(jsonOf(await run(h, ["attend", "--max-cycles", "1", "--json"])).error, "usage");
});

test("attend: covered tool gate answered via the ticket path; input (even listed), human-ticketed and uncovered gates escalated; every decision logged", async () => {
  const calls = stubRunner();
  try {
    const h = home(POLICY());
    const r = await run(h, ["attend", ...D(), "--max-cycles", "1", "--json"]);
    assert.equal(r.exitCode, undefined, r.err);
    // Exactly one answer call, the covered gate, shaped as the manual answer verb takes it.
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].targetArgs, D());
    assert.deepEqual([calls[0].req.sessionUri, calls[0].req.gateId, calls[0].req.payloadText], [S.covered, "tc-cov", '{"approve":true}']);
    // The ticket is a keyed ticket attend minted for exactly this gate.
    assert.match(calls[0].req.ticketSha256, /^v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
    assert.doesNotThrow(() => verifyTicket(h, calls[0].req.ticketSha256, "answer", answerTicketPreimage(SCOPE(), S.covered, "tc-cov", '{"approve":true}')));
    // attend itself is read-tier on the wire: no dispatch from its own connection.
    assert.deepEqual([...new Set(r.frames.map((f) => f.method))].sort(), ["listSessions", "subscribe", "unsubscribe"]);
    const g = byGate(h);
    assert.deepEqual(Object.keys(g).sort(), ["rq-in", "tc-cov", "tc-hum", "tc-unc"]);
    assert.deepEqual([g["tc-cov"].decision, g["tc-cov"].basis, g["tc-cov"].policyEntry, g["tc-cov"].answerOutcome?.result], ["answered", "policy-covered", S.covered, "ok"]);
    assert.deepEqual([g["rq-in"].decision, g["rq-in"].basis, g["rq-in"].kind, g["rq-in"].answerOutcome], ["escalated", "kind-excluded", "input", null]);
    assert.deepEqual([g["tc-hum"].decision, g["tc-hum"].basis], ["escalated", "human-ticketed"]);
    assert.deepEqual([g["tc-unc"].decision, g["tc-unc"].basis], ["escalated", "session-uncovered"]);
    for (const a of actions(h)) {
      assert.equal(a.target, SCOPE());
      assert.ok(Number.isFinite(Date.parse(a.at)));
      assert.deepEqual(Object.keys(a).sort(), ["answerOutcome", "at", "basis", "decision", "gateId", "kind", "policyEntry", "sessionUri", "target", "turnId"]);
    }
    assert.equal(statSync(join(h, ATTEND_ACTIONS_FILE)).mode & 0o777, 0o600);
    assert.match(r.err, /warning: policy lists input — attend NEVER answers input gates/);
    const j = jsonOf(r);
    assert.deepEqual(j.decisions, { answered: 1, escalated: 3, "would-answer": 0, "would-escalate": 0, deferred: 0 });
    // Heartbeat contract.
    const hb = JSON.parse(readFileSync(join(h, DEFAULT_HEARTBEAT_FILE), "utf8")) as Heartbeat;
    assert.deepEqual([hb.kind, hb.host, hb.hostSource, hb.target, hb.cadenceS, hb.state, hb.dryRun, hb.cycles], ["attend", "attend-box", "config", SCOPE(), 1, "stopped", false, 1]);
    assert.ok(Number.isFinite(Date.parse(hb.lastBeat)));
    assert.deepEqual(hb.lastCycle && { ok: hb.lastCycle.ok, sessions: hb.lastCycle.sessions, waiting: hb.lastCycle.waiting, decisions: hb.lastCycle.decisions }, { ok: true, sessions: 5, waiting: 4, decisions: 4 });
    // The lock is released on a clean stop.
    assert.ok(!existsSync(join(h, lockFileFor(SCOPE()))));
    // Gate events through the real read path: one gate_opened per gate,
    // gate_escalated for each escalation, command_shape from the tool input.
    const evs = readFileSync(join(h, DEFAULT_GATE_EVENT_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as GateEvent);
    assert.deepEqual(evs.map((e) => [e.type, e.gate.gateId, e.classification]).sort(), [
      ["gate_escalated", "rq-in", "kind-excluded"], ["gate_escalated", "tc-hum", "human-ticketed"], ["gate_escalated", "tc-unc", "escalated:session-uncovered"],
      ["gate_opened", "rq-in", "kind-excluded"], ["gate_opened", "tc-cov", "in-envelope"], ["gate_opened", "tc-hum", "human-ticketed"], ["gate_opened", "tc-unc", "escalated:session-uncovered"],
    ].sort());
    assert.ok(evs.every((e) => e.gate.target === SCOPE()));
    assert.equal(evs.find((e) => e.gate.gateId === "tc-cov")?.command_shape, "echo tc-cov");
    assert.equal(evs.find((e) => e.gate.gateId === "rq-in")?.command_shape, null);
  } finally { setAttendAnswerRunner(undefined); }
});

test("attend: a gate already decided is not re-decided on later cycles; heartbeat lastBeat refreshed across cycles", async () => {
  const calls = stubRunner();
  try {
    const h = home(POLICY());
    const r = await run(h, ["attend", ...D(), "--max-cycles", "2", "--json"]);
    assert.equal(r.exitCode, undefined, r.err);
    assert.equal(calls.length, 1);
    assert.equal(actions(h).length, 4);
    const hb = JSON.parse(readFileSync(join(h, DEFAULT_HEARTBEAT_FILE), "utf8")) as Heartbeat;
    assert.equal(hb.cycles, 2);
    assert.ok(Date.parse(hb.lastBeat) - Date.parse(hb.startedAt) >= 900, "a beat after the cadence sleep");
  } finally { setAttendAnswerRunner(undefined); }
});

test("attend --dry-run: decisions logged as would-answer / would-escalate, nothing answered; allowed under the read-only latch", async () => {
  const calls = stubRunner();
  try {
    const h = home(POLICY());
    writeFileSync(join(h, ".read-only"), "");
    const r = await run(h, ["attend", ...D(), "--dry-run", "--max-cycles", "1", "--json"]);
    assert.equal(r.exitCode, undefined, r.err);
    assert.equal(calls.length, 0);
    assert.ok(!r.frames.some((f) => f.method === "dispatchAction"));
    const g = byGate(h);
    assert.deepEqual([g["tc-cov"].decision, g["rq-in"].decision, g["tc-hum"].decision, g["tc-unc"].decision], ["would-answer", "would-escalate", "would-escalate", "would-escalate"]);
    assert.equal(JSON.parse(readFileSync(join(h, DEFAULT_HEARTBEAT_FILE), "utf8")).dryRun, true);
    // Live attend under the latch is refused before any I/O.
    const live = await run(h, ["attend", ...D(), "--max-cycles", "1", "--json"]);
    assert.equal(jsonOf(live).error, "gate-disabled");
    assert.equal(live.frames.length, 0);
  } finally { setAttendAnswerRunner(undefined); }
});

test("attend: the start line and the heartbeat carry the CLI version", async () => {
  stubRunner();
  try {
    const h = home(POLICY());
    const r = await run(h, ["attend", ...D(), "--max-cycles", "1"]);
    assert.equal(r.exitCode, undefined, r.err);
    assert.match(r.out, new RegExp(`^attend: target=\\S+ version=${packageVersion().replaceAll(".", "\\.")} policy=`, "m"));
    assert.ok(r.out.includes(` gateEvents=${join(h, DEFAULT_GATE_EVENT_FILE)} `), "the start line names the gate event file");
    const hb = JSON.parse(readFileSync(join(h, DEFAULT_HEARTBEAT_FILE), "utf8")) as Heartbeat;
    assert.equal(hb.version, packageVersion());
    assert.equal(hb.alert, null);
  } finally { setAttendAnswerRunner(undefined); }
});

test("attend: one instance per target — a live lock refuses; a stale lock (dead pid) is replaced", async () => {
  const calls = stubRunner();
  try {
    const h = home(POLICY());
    const lock = acquireLock(h, SCOPE()); // held by this (live) process
    const r = await run(h, ["attend", ...D(), "--max-cycles", "1", "--json"]);
    assert.equal(jsonOf(r).error, "usage");
    assert.match(jsonOf(r).message, /another attend \(pid \d+\) already holds .* one attend per target/);
    assert.equal(r.frames.length, 0);
    assert.equal(calls.length, 0);
    lock.release();
    const dead = spawnSync(process.execPath, ["-e", ""]).pid as number;
    writeFileSync(join(h, lockFileFor(SCOPE())), JSON.stringify({ pid: dead, target: SCOPE(), startedAt: "x" }));
    const ok = await run(h, ["attend", ...D(), "--max-cycles", "1"]);
    assert.equal(ok.exitCode, undefined, ok.err);
    assert.match(ok.err, new RegExp(`replaced a stale lock \\(pid ${dead} not running\\)`));
    assert.ok(!existsSync(join(h, lockFileFor(SCOPE()))));
  } finally { setAttendAnswerRunner(undefined); }
});

test("sessions reads the policy marker: human-ticketed session → answerer human / basis policy; covered → attend / kind", async () => {
  const h = home(POLICY());
  const j = jsonOf(await run(h, ["sessions", ...D(), "--blocked", "--json"]));
  const w = (uri: string) => j.blocked.find((b: any) => b.uri === uri).waiting;
  assert.deepEqual([w(S.human).answerer, w(S.human).answererBasis], ["human", "policy"]);
  assert.deepEqual([w(S.covered).answerer, w(S.covered).answererBasis], ["attend", "kind"]);
  assert.deepEqual([w(S.input).answerer, w(S.input).answererBasis], ["human", "kind"]);
  assert.deepEqual(j.answererPolicy, { path: join(h, ATTEND_POLICY_FILE), loaded: true });
  // No policy file: no marker, derivation by kind, no answererPolicy fact.
  const bare = jsonOf(await run(home(null), ["sessions", ...D(), "--session", S.human, "--json"]));
  assert.deepEqual([bare.session.waiting.answerer, bare.session.waiting.answererBasis], ["attend", "kind"]);
  assert.equal(bare.answererPolicy, undefined);
});

test("attend (default runner): the covered gate is answered by the real ticketed answer verb — allowlist, ticket, single dispatch, verify", { timeout: 60_000 }, async () => {
  setAttendAnswerRunner(undefined);
  const h = home(POLICY({ sessions: { [S.covered]: { answer: ["tool-confirmation"] } } }), [S.covered]);
  const r = await run(h, ["attend", ...D(), "--max-cycles", "1", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const sent = r.frames.filter((f) => f.method === "dispatchAction");
  assert.equal(sent.length, 1, JSON.stringify(actions(h).filter((a) => a.gateId === "tc-cov")));
  assert.equal(sent[0].channel, "ahp-chat:/covered");
  // Plain approve: no server-offered option selected (never "allow always").
  assert.deepEqual(sent[0].action, { type: "chat/toolCallConfirmed", turnId: "turn-c", toolCallId: "tc-cov", approved: true, confirmed: "user-action" });
  const g = byGate(h);
  assert.equal(g["tc-cov"].decision, "answered", JSON.stringify(g["tc-cov"]));
  assert.equal(g["tc-cov"].answerOutcome?.result, "ok");
  assert.equal(g["tc-cov"].answerOutcome?.verified, true);
  const ticket = g["tc-cov"].answerOutcome?.ticketSha256 as string;
  assert.match(ticket, /^v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
  // The answer verb logged its own intent/outcome under that ticket; gates are down.
  const log = readFileSync(join(h, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(log.map((l: any) => [l.command, l.phase, l.ticket, l.result]), [["answer", "intent", ticket, null], ["answer", "outcome", ticket, "ok"]]);
  assert.ok(!existsSync(join(h, ".write-enabled")));
  // Uncovered (no wildcard): escalated, never answered.
  assert.equal(g["tc-unc"].basis, "session-uncovered");
  assert.equal(g["tc-hum"].basis, "session-uncovered");
  // Not allowlisted → the answer verb refuses; attend logs it and escalates.
  const h2 = home(POLICY({ sessions: { [S.covered]: { answer: ["tool-confirmation"] } } }));
  const r2 = await run(h2, ["attend", ...D(), "--max-cycles", "1", "--json"]);
  assert.equal(r2.frames.filter((f) => f.method === "dispatchAction").length, 0);
  const cov = actions(h2).filter((a) => a.gateId === "tc-cov");
  assert.deepEqual(cov.map((a) => [a.decision, a.basis, a.answerOutcome?.result, a.answerOutcome?.code]), [["answered", "policy-covered", "refused", "not-allowlisted"], ["escalated", "answer-failed", "refused", "not-allowlisted"]]);
});
