// Doorbell discipline. SYNTHETIC ONLY (see xdev-world.ts).
import { laneTest as test } from "./xdev-core.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOORBELL_KEYS, readSpool, ringDoorbell } from "../src/xdev/doorbell.js";
import { laneOpen, lanePost, laneSync } from "../src/xdev/verbs.js";
import { as, asAsync, cli, makeWorld, ws } from "./xdev-world.js";

const SENTINEL = "body-sentinel-7f3a";
const post = (w: ReturnType<typeof makeWorld>, action_class: string, body_type: string) =>
  as(w.a, () => lanePost(ws(w.a), { action_class, body_type, body: Buffer.from(JSON.stringify({ note: SENTINEL })) }));
const openBoth = (w: ReturnType<typeof makeWorld>) => { as(w.a, () => laneOpen(ws(w.a))); as(w.b, () => laneOpen(ws(w.b))); };
const syncB = (w: ReturnType<typeof makeWorld>) => asAsync(w.b, () => laneSync(ws(w.b), { audit: false }));
const spoolOf = (w: ReturnType<typeof makeWorld>) => join(w.b.root, "private", "doorbell.jsonl");

test("XD-1 fires on admitted arrivals: one line per lane, exactly {type, v, lane_id, count, corr_ids, at}, no body content", async () => {
  const w = makeWorld();
  try {
    openBoth(w);
    post(w, "presence", "mesh.presence");
    post(w, "notify", "mesh.notify");
    const r = await syncB(w);
    assert.deepEqual(r.entries.map((e) => e.outcome), ["admitted", "admitted"]);
    assert.equal(r.doorbell.length, 1);
    const line = r.doorbell[0]!;
    assert.deepEqual(Object.keys(line).sort(), [...DOORBELL_KEYS]);
    assert.equal(line.type, "xdev.doorbell");
    assert.equal(line.lane_id, "lane-a1-to-b1");
    assert.equal(line.count, 2);
    assert.deepEqual(line.corr_ids, r.entries.map((e) => e.corr_id));
    const raw = readFileSync(spoolOf(w), "utf8");
    assert.deepEqual(raw.trim().split("\n").map((l) => JSON.parse(l)), [line], "the spool holds exactly the rung line");
    for (const banned of [SENTINEL, "mesh.presence", "mesh.notify", "body", "msg_id", "header"]) assert.ok(!raw.includes(banned), `doorbell carries no ${banned}`);
    assert.equal(statSync(spoolOf(w)).mode & 0o777, 0o600);
  } finally { w.cleanup(); }
});

test("XD-2 a refused arrival is silent (no line, no spool)", async () => {
  const w = makeWorld({ inboundClasses: ["presence"] });
  try {
    openBoth(w);
    post(w, "notify", "mesh.notify");
    const r = await syncB(w);
    assert.deepEqual(r.entries.map((e) => e.outcome), ["refused"]);
    assert.deepEqual(r.doorbell, []);
    assert.equal(existsSync(spoolOf(w)), false);
  } finally { w.cleanup(); }
});

test("XD-3 never twice for the same entry: across polls, across a direct re-ring, and after a crash before the ring", async () => {
  const w = makeWorld();
  try {
    openBoth(w);
    post(w, "presence", "mesh.presence");
    const r1 = await syncB(w);
    assert.equal(r1.doorbell.length, 1);
    const r2 = await syncB(w);
    assert.deepEqual(r2.entries, [], "nothing new on the lane");
    assert.deepEqual(r2.doorbell, [], "second poll rings nothing");
    const paths = { inbox: join(w.b.root, "private", "inbox"), spool: spoolOf(w) };
    assert.deepEqual(ringDoorbell(paths), [], "a direct re-ring rings nothing");
    // crash between admission and ring: the entry is in the inbox, its line never reached the spool
    post(w, "notify", "mesh.notify");
    const r3 = await syncB(w);
    assert.equal(r3.doorbell.length, 1);
    const lines = readFileSync(spoolOf(w), "utf8").trim().split("\n");
    writeFileSync(spoolOf(w), lines.slice(0, -1).join("\n") + "\n");
    const recovered = ringDoorbell(paths);
    assert.equal(recovered.length, 1);
    assert.deepEqual(recovered[0]!.corr_ids, r3.doorbell[0]!.corr_ids, "the unrung entry rings once on recovery");
    assert.deepEqual(ringDoorbell(paths), []);
    const all = readSpool(spoolOf(w)).flatMap((l) => l.corr_ids);
    assert.equal(new Set(all).size, all.length, "no corr_id appears twice in the spool");
  } finally { w.cleanup(); }
});

test("XD-4 receipts are acknowledgements, not arrivals: an admitted receipt does not ring", async () => {
  const w = makeWorld();
  try {
    openBoth(w);
    post(w, "presence", "mesh.presence");
    await syncB(w); // B writes a receipt on its own lane
    const r = await asAsync(w.a, () => laneSync(ws(w.a), { audit: true }));
    assert.deepEqual(r.entries.map((e) => [e.outcome, e.code]), [["admitted", "admitted"]]);
    assert.deepEqual(r.admitted.map((x) => x.body_type), ["mesh.receipt"]);
    assert.deepEqual(r.doorbell, []);
  } finally { w.cleanup(); }
});

test("XD-5 no doorbell through a closed gate: a blocked poll rings nothing", async () => {
  const w = makeWorld();
  try {
    openBoth(w);
    post(w, "presence", "mesh.presence");
    writeFileSync(join(w.b.store, "gate.json"), JSON.stringify({ exited: false, records: [] }));
    const r = await syncB(w);
    assert.equal(r.status, "blocked");
    assert.deepEqual(r.doorbell, []);
    assert.equal(existsSync(spoolOf(w)), false);
  } finally { w.cleanup(); }
});

test("XD-6 the CLI names the doorbell in its sync output (human and --json)", () => {
  const w = makeWorld();
  try {
    for (const s of [w.a, w.b]) assert.equal(cli(s, ["lane-open", "--root", s.root]).status, 0);
    const body = join(w.tmp, "p.json");
    writeFileSync(body, "{}");
    assert.equal(cli(w.a, ["lane-post", "--root", w.a.root, "--class", "presence", "--body-type", "mesh.presence", "--body-file", body]).status, 0);
    const j = cli(w.b, ["lane-sync", "--root", w.b.root, "--json"]);
    assert.equal(j.json.doorbell.length, 1);
    assert.equal(j.json.doorbell[0].count, 1);
    const h = cli(w.b, ["lane-sync", "--root", w.b.root]);
    assert.ok(!h.stdout.includes("doorbell"), "nothing new: no doorbell line");
  } finally { w.cleanup(); }
});
