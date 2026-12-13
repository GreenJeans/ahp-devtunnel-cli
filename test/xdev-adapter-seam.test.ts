// The host adapter (plugins/xdev-lane-adapter) over a workspace the real receiver wrote: admission outcomes are enforced at the
// seam. The adapter is plain JavaScript loaded by path, so this suite needs nothing the plugin installs. SYNTHETIC ONLY.
import { laneTest as test } from "./xdev-core.js";
import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { laneOpen, lanePost, laneSync } from "../src/xdev/verbs.js";
import { as, asAsync, makeWorld, ws } from "./xdev-world.js";
import { loadAdapter, recordingPorts } from "./xdev-adapter-helpers.js";

const ADMITTED = "admitted-body-1c9e";
const REFUSED = "refused-body-88d2";

test("XAS-1 a refused entry never becomes host-visible, even when its corr_id is forced onto the doorbell", async () => {
  const w = makeWorld({ inboundClasses: ["presence"] });
  try {
    as(w.a, () => laneOpen(ws(w.a)));
    as(w.b, () => laneOpen(ws(w.b)));
    as(w.a, () => lanePost(ws(w.a), { action_class: "presence", body_type: "mesh.presence", body: Buffer.from(JSON.stringify({ note: ADMITTED })) }));
    as(w.a, () => lanePost(ws(w.a), { action_class: "notify", body_type: "mesh.notify", body: Buffer.from(JSON.stringify({ note: REFUSED })) }));
    const r = await asAsync(w.b, () => laneSync(ws(w.b), { audit: false }));
    assert.deepEqual(r.entries.map((e) => e.outcome), ["admitted", "refused"]);
    const [good, bad] = r.entries.map((e) => e.corr_id);
    assert.deepEqual(r.doorbell.map((l) => l.corr_ids), [[good]], "the CLI rings only the admitted entry");
    // Something that can write the spool names the refused entry anyway.
    const spool = join(w.b.root, "private", "doorbell.jsonl");
    appendFileSync(spool, `${JSON.stringify({ at: new Date().toISOString(), corr_ids: [bad], count: 1, lane_id: "lane-a1-to-b1", type: "xdev.doorbell", v: 1 })}\n`);
    const listing = () => readdirSync(join(w.b.root, "private"), { recursive: true }).map(String).sort();
    const before = listing();
    const spoolBefore = readFileSync(spool, "utf8");
    const { Adapter, GATES_ALERT_REF } = await loadAdapter();
    const { seen, ports } = recordingPorts();
    const adapter = new Adapter({ workspace: w.b.root, residentSession: "copilot:/b", residentChat: "copilot:/b/chat/1", stateDir: join(w.tmp, "adapter-b"), ports });
    const out = await adapter.tick();
    assert.deepEqual(out.delivered, [good]);
    assert.equal(seen.delivered.length, 1, "one turn, for the admitted entry");
    const surfaces = JSON.stringify({ delivered: seen.delivered, alerts: seen.alerts });
    assert.ok(!surfaces.includes(REFUSED) && !surfaces.includes(bad!), "nothing of the refused entry reached any host surface");
    assert.ok(!seen.logs.join("\n").includes(REFUSED), "the daemon log names the dropped corr_id (external form), never its body");
    assert.deepEqual(adapter.state.dropped, [{ corr_id: bad, reason: "no admitted inbox record" }]);
    assert.deepEqual(seen.alerts, [], "a refusal raises no alert");
    assert.ok(seen.cleared.every((ref) => ref === GATES_ALERT_REF));
    // The adapter wrote nothing into the workspace: it consumes verdicts, it does not record any.
    assert.deepEqual(listing(), before);
    assert.equal(readFileSync(spool, "utf8"), spoolBefore);
  } finally { w.cleanup(); }
});
