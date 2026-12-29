/** `sessions` and `state` over a host that cannot be read whole: sessions the
 *  host has let go, a connection lost part-way, a listing that stops half-way.
 *  Each returns what it read and names what it did not; none fails outright. */
import { test, mock, after } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { main } from "../src/cli.js";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { TOKEN_ENV, parseDirectUrl } from "../src/direct.js";
import { openDirectTransport } from "../src/direct-transport.js";
import { Secret } from "../src/github-device-auth.js";
import { observeSession } from "../src/session-status.js";
import { PREVIOUSLY_SEEN_FILE } from "../src/previously-seen.js";
import { readEach, readRank } from "../src/session-read.js";
import { ARCHIVED, BUSY, IDLE, INPUT, SlowHost, TOKEN, chatOf, toolGate } from "./slow-host.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-partial-read-"));
delete process.env[TOKEN_ENV];
after(() => rmSync(ROOT_TMP, { recursive: true, force: true }));

async function run(host: SlowHost, verb: string, ...more: string[]) {
  const h = mkdtempSync(join(ROOT_TMP, "home-")); writeFileSync(join(h, "token"), `${TOKEN}\n`);
  const out: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); }); mock.method(console, "error", () => {});
  const prior = process.exitCode; process.exitCode = undefined;
  const priorHome = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = h;
  try { await main([verb, "--url", host.url, "--token-file", join(h, "token"), "--json", ...more]); return { exitCode: process.exitCode, json: JSON.parse(out.join("\n")) as Record<string, any>, home: h }; }
  finally { process.exitCode = prior; mock.restoreAll(); if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome; }
}
const uri = (i: number) => `ahp-session:/p${String(i).padStart(3, "0")}`;

test("sessions the host has let go do not fail the read: the others are all there", async () => {
  const host = new SlowHost(); await host.start();
  try {
    for (let i = 0; i < 40; i++) host.add(uri(i), IDLE);
    for (let i = 0; i < 16; i++) host.gone.add(uri(i * 2));
    const s = await run(host, "sessions");
    assert.equal(s.exitCode, undefined);
    assert.equal(s.json.sessions.length, 40);
    assert.equal(s.json.sessions.filter((r: any) => r.hostGone).length, 16);
    assert.equal(s.json.sessions.filter((r: any) => r.status === "idle").length, 24);
    const st = await run(host, "state");
    assert.equal(st.exitCode, undefined);
    assert.deepEqual([st.json.counts.listed, st.json.counts.unreadable], [40, 16]);
  } finally { await host.stop(); }
});

test("a connection lost part-way: rows read before it stand, the rest say they were not read; waiting sessions were read first", async () => {
  const host = new SlowHost(); await host.start();
  try {
    for (let i = 0; i < 30; i++) host.add(uri(i), IDLE);
    host.add(uri(30), INPUT, toolGate("t", "g-30"));
    host.add(uri(31), IDLE | ARCHIVED);
    host.dropAfterSubscribes = 20; host.subscribeMs = 5;
    const s = await run(host, "sessions");
    assert.equal(s.exitCode, undefined);
    const rows = s.json.sessions as any[];
    assert.deepEqual(rows.map((r) => r.uri), Array.from({ length: 31 }, (_, i) => uri(i)), "one row per live session, in listing order");
    const read = rows.filter((r) => !r.readError), not = rows.filter((r) => r.readError);
    assert.ok(read.length > 0 && not.length > 0, `${read.length} read, ${not.length} not`);
    assert.ok(not.every((r) => /^not read: the connection to the host was lost$/.test(r.readError) && r.status === null));
    assert.equal(rows[30].waiting?.gateId, "g-30", "last in the listing, read first");
    const st = await run(host, "state", "--include-archived");
    assert.equal(st.exitCode, undefined);
    assert.equal(st.json.sessions.length, 32);
    assert.ok(st.json.counts.unreadable > 0 && st.json.counts.unreadable < 31);
    assert.equal(st.json.sessions[31].readError, undefined, "an archived session needs only the listing");
    assert.equal(st.json.sessions[30].waiting.gatesOpenOnChats[0]?.gate, "g-30");
  } finally { await host.stop(); }
});

test("a listing cut off half-way: the pages that came are used, the output says there may be more, and it is not recorded as the host's catalogue", async () => {
  const host = new SlowHost(); await host.start();
  try {
    for (let i = 0; i < 25; i++) host.add(uri(i), IDLE);
    host.pageSize = 10; host.listHangsFromPage = 3;
    setTimeout(() => { for (const c of host.conns) c.ws.terminate(); }, 1_500);
    const s = await run(host, "sessions");
    assert.equal(s.exitCode, undefined);
    assert.equal(s.json.sessions.length, 20);
    assert.match(s.json.enumeration.limit, /^partial listing: .* cut off after 20 session\(s\)/);
    assert.ok(!existsSync(join(s.home, PREVIOUSLY_SEEN_FILE)) || !readFileSync(join(s.home, PREVIOUSLY_SEEN_FILE), "utf8").includes(uri(0)));
    setTimeout(() => { for (const c of host.conns) c.ws.terminate(); }, 1_500);
    const st = await run(host, "state");
    assert.equal(st.json.counts.listed, 20);
    assert.ok(st.json.listError, "state names the listing's failure");
  } finally { await host.stop(); }
});

test("a session that answers while one of its chats does not is reported incomplete, never as having no gates", async () => {
  const host = new SlowHost(); await host.start();
  try {
    host.add(uri(0), INPUT, toolGate("t", "g-0")); host.stuck.add(chatOf(uri(0)));
    const client = new AhpClient(await openDirectTransport(parseDirectUrl(host.url), { token: new Secret(TOKEN) })); client.connect();
    try { assert.deepEqual((await observeSession(client, uri(0), { subscribeTimeoutMs: 50 })).unreadableChats, [chatOf(uri(0))]); }
    finally { await client.shutdown(); }
    host.stuck.clear(); host.states.delete(chatOf(uri(0))); // now it answers, without a snapshot
    const s = await run(host, "sessions");
    assert.deepEqual([s.json.sessions[0].status, s.json.sessions[0].unreadableChats], ["input_needed", [chatOf(uri(0))]]);
  } finally { await host.stop(); }
});

test("readEach: order, limit, one failure among many, and an immediate return on abort with the rest unread", async () => {
  const seen: number[] = []; let running = 0, most = 0;
  const read = async (n: number) => { seen.push(n); most = Math.max(most, ++running); await new Promise((r) => setTimeout(r, 5)); running--; return { n, bad: n === 3 }; };
  const all = await readEach([5, 3, 1, 4], 2, read, { failed: (r) => r.bad, stopped: () => false, rank: (n) => n });
  assert.deepEqual(all.results.map((r) => r?.n), [5, 3, 1, 4], "results in item order");
  assert.deepEqual([seen, most, all.unread], [[1, 3, 4, 5], 2, 0]);
  const ac = new AbortController(); setTimeout(() => ac.abort(), 30);
  const t = Date.now();
  const cut = await readEach([1, 2, 3], 1, async (n) => { if (n > 1) await new Promise(() => {}); return { bad: false, n }; }, { failed: (r) => r.bad, stopped: () => ac.signal.aborted, signal: ac.signal });
  assert.deepEqual([cut.results.map((r) => r?.n), cut.unread], [[1, undefined, undefined], 2]);
  assert.ok(Date.now() - t < 1_000);
  assert.deepEqual([INPUT, BUSY, undefined, IDLE].map(readRank), [0, 1, 2, 3]);
});
