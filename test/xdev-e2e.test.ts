// End-to-end synthetic exchange over two local domains, driven entirely through the CLI surface (the real binary, one process per
// step, one key store per domain): presence -> notify -> propose -> leg (A) -> leg (B) -> settlement record on both sides. The
// lane library's own conformance suite stays the semantic floor; this proves the surface. SYNTHETIC ONLY (see xdev-world.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keyPairFromSeed, sigFpr, verifyCanonical } from "../src/xdev/core/xdev/keys.js";
import { AUDIT_CODES } from "../src/xdev/core/xdev/codes.js";
import { laneFiles } from "../src/xdev/core/xdev/lane.js";
import { cli, makeWorld, registrar, type Side } from "./xdev-world.js";
import { loadAdapter, recordingPorts } from "./xdev-adapter-helpers.js";

const ok = (r: ReturnType<typeof cli>, what: string) => {
  assert.equal(r.status, 0, `${what} failed: ${r.stderr}`);
  return r.json;
};

test("E2E | presence -> notify -> propose -> leg(A) -> leg(B) -> settlement on both sides, all through the CLI", { timeout: 600_000 }, async () => {
  const w = makeWorld();
  try {
    const { a, b } = w;
    const sync = (s: Side) => ok(cli(s, ["lane-sync", "--root", s.root, "--json"]), `${s.name} lane-sync`);
    ok(cli(a, ["lane-open", "--root", a.root, "--json"]), "a lane-open");
    ok(cli(b, ["lane-open", "--root", b.root, "--json"]), "b lane-open");

    // presence (A -> B), admitted at T2
    const presence = join(w.tmp, "presence.json");
    writeFileSync(presence, '{"state":"online"}');
    ok(cli(a, ["lane-post", "--root", a.root, "--class", "presence", "--body-type", "mesh.presence", "--body-file", presence, "--json"]), "a presence");
    const s1 = sync(b);
    assert.deepEqual(s1.entries.map((e: any) => e.outcome), ["admitted"]);
    assert.deepEqual(Object.keys(s1.entries[0]).sort(), ["corr_id", "outcome", "seq"], "external form: outcome + corr_id only");

    // notify (B -> A), admitted at T2 (A also admits B's receipt for the presence)
    const notify = join(w.tmp, "notify.json");
    writeFileSync(notify, '{"note":"synthetic notify"}');
    ok(cli(b, ["lane-post", "--root", b.root, "--class", "notify", "--body-type", "mesh.notify", "--body-file", notify, "--json"]), "b notify");
    const s2 = sync(a);
    assert.ok(s2.entries.length >= 2 && s2.entries.every((e: any) => e.outcome === "admitted"), JSON.stringify(s2));

    // T3: each side carries its own Registrar's signed reciprocal attestation (the Registrar signs in its own process)
    for (const [me, other] of [[a, b], [b, a]] as const) {
      const att = join(w.tmp, `${me.name}-attestation.json`);
      writeFileSync(att, JSON.stringify(registrar(me, ["fx-attest"])));
      ok(cli(me, ["lane-attestation-post", "--root", me.root, "--payload-file", att, "--json"]), `${me.name} attestation-post`);
      void other;
    }
    sync(a);
    sync(b);

    // propose (A -> B): filed in A's book, admitted into B's book at T3; B now has a pending gate (its leg is owed)
    const prop = join(w.tmp, "proposal.json");
    writeFileSync(prop, JSON.stringify({ proposal_id: "prop-e2e-1", action: { kind: "notify-principals", note: "synthetic" }, action_class: "notify" }));
    const proposed = ok(cli(a, ["lane-propose", "--root", a.root, "--proposal-file", prop, "--json"]), "a propose");
    const s3 = sync(b);
    assert.ok(s3.entries.every((e: any) => e.outcome === "admitted"), JSON.stringify(s3));
    assert.deepEqual(s3.pending_gates.map((g: any) => g.proposal_id), ["prop-e2e-1"]);
    // Screening labels the proposal T3 (attested): it was admitted under A's verified reciprocal attestation. Its body is unedited.
    const propRec = readdirSync(join(b.root, "private", "inbox")).map((n) => JSON.parse(readFileSync(join(b.root, "private", "inbox", n), "utf8")))
      .find((r: any) => r.header.body_type === "mesh.proposal");
    assert.deepEqual([propRec.render.label.tier, propRec.render.label.attestation, propRec.render.label.from_domain], ["T3", "attested", a.domain]);
    assert.equal(propRec.render.body_sha256_after, propRec.body_sha256);

    // B's host adapter: the admitted arrivals become turns in B's resident chat; the pending gate becomes ONE host gate (one ask,
    // linked by input_needed_set, raised twice as the protocol upserts) and one aggregate alert. The tool posts nothing.
    const { Adapter, GATES_ALERT_REF } = await loadAdapter();
    const host = recordingPorts();
    const adapter = new Adapter({ workspace: b.root, residentSession: "copilot:/b", residentChat: "copilot:/b/chat/1", stateDir: join(w.tmp, "adapter-b"), ports: host.ports });
    await adapter.tick();
    assert.ok(host.seen.delivered.length >= 1 && host.seen.delivered.every((t) => t.startsWith("[xdev arrival]")));
    assert.deepEqual(adapter.state.dropped, [], "every rung entry was admitted at the seam");
    assert.match(host.seen.alerts.at(-1)!.text, /1 cross-domain gate awaiting your decision: prop-e2e-1 v1 from domain-a\.test/);
    let asks = 0;
    let asked0: any;
    let answer: ((v: unknown) => void) | undefined;
    const at = {
      session: "copilot:/b",
      ask: (q: unknown[]) => new Promise((resolve) => {
        asks += 1;
        answer = resolve;
        adapter.onInputNeededSet({ session: "copilot:/b", id: "req-1" });
        adapter.onInputNeededSet({ session: "copilot:/b", id: "req-1" });
        asked0 = q[0];
      }),
    };
    const laneB = join(b.root, "lanes", "lane-b1-to-a1");
    const laneBefore = readdirSync(join(laneB, "entries")).length;
    const asked = adapter.gateTool({ proposal_id: "prop-e2e-1" }, at);
    assert.equal(JSON.parse(await adapter.gateTool({ proposal_id: "prop-e2e-1" }, at)).reason, "this gate is already being asked");
    assert.equal(asks, 1, "one host gate for the pending gate");
    // The decision card carries the proposal's screened rendering: provenance label (T3, attested), flags, the body unedited.
    assert.ok(asked0.question.includes(`[provenance] from ${a.domain}/${a.agent} · tier T3 (attested) · mesh.proposal`), asked0.question);
    assert.ok(asked0.question.includes("[flags] none") && asked0.question.includes('"proposal_id":"prop-e2e-1"'), asked0.question);
    answer!({ response: "accept", answers: { decision: "Approve" } });
    assert.equal(JSON.parse(await asked).decision.answer, "Approve");
    assert.equal(new Set(host.seen.alerts.map((x) => x.ref)).size, 1);
    assert.equal(readdirSync(join(laneB, "entries")).length, laneBefore, "the gate tool wrote nothing to the lane (it never posts a leg)");

    // leg (A), then B syncs it in, then leg (B): B's book holds both legs and settles; then A syncs B's leg and settles
    const legA = ok(cli(a, ["lane-leg", "--root", a.root, "--proposal-id", "prop-e2e-1", "--json"]), "a leg");
    assert.equal(legA.settled, false);
    const s4 = sync(b);
    assert.ok(s4.entries.every((e: any) => e.outcome === "admitted"), JSON.stringify(s4));
    const legB = ok(cli(b, ["lane-leg", "--root", b.root, "--proposal-id", "prop-e2e-1", "--json"]), "b leg");
    assert.equal(legB.settled, true, "B settles once it holds both legs");
    assert.equal(legB.may_act, true);
    const s5 = sync(a);
    assert.ok(s5.entries.every((e: any) => e.outcome === "admitted"), JSON.stringify(s5));

    // Once settled, B's gate surface clears.
    const s6 = sync(b);
    assert.deepEqual(s6.pending_gates, []);
    await adapter.tick();
    assert.equal(host.seen.cleared.at(-1), GATES_ALERT_REF);
    assert.deepEqual(adapter.state.gates, {});

    // settlement record on both sides: identical deterministic record, each Registrar-signed by its own domain's Registrar key
    const records: Record<string, any> = {};
    for (const s of [a, b]) {
      const st = ok(cli(s, ["lane-status", "--root", s.root, "--json"]), `${s.name} status`);
      const p = st.proposals.find((x: any) => x.proposal_id === "prop-e2e-1");
      assert.equal(p.status, "settled", `${s.name} settled`);
      assert.equal(p.may_act, true, `${s.name} may act (signed settlement record present)`);
      assert.deepEqual(p.leg_domains, [a.domain, b.domain].sort());
      const laneDir = join(s.root, "lanes", s === a ? "lane-a1-to-b1" : "lane-b1-to-a1");
      const name = readdirSync(join(laneDir, "records")).find((n) => n.startsWith("settlement-"));
      assert.ok(name, `${s.name} has a settlement record on its own lane`);
      const rec = JSON.parse(readFileSync(join(laneDir, "records", name), "utf8"));
      assert.equal(rec.kind, "settlement");
      assert.equal(rec.record.proposal_hash, proposed.proposal_hash);
      assert.equal(sigFpr(rec.registrar_sig), keyPairFromSeed(s.regSeed).fpr, `${s.name} record signed by its own Registrar`);
      assert.ok(verifyCanonical({ kind: rec.kind, record: rec.record }, rec.registrar_sig));
      records[s.name] = rec.record;
    }
    assert.deepEqual(records.a.leg_hashes, records.b.leg_hashes, "both sides settle on the same two legs");

    // receipts: every entry A sent that B processed is receipted `admitted`
    const rcpt = ok(cli(a, ["lane-receipts", "--root", a.root, "--json"]), "a receipts");
    const presenceRow = rcpt.sent.find((r: any) => r.body_type === "mesh.presence");
    assert.equal(presenceRow.delivery, "admitted");
    assert.ok(rcpt.sent.find((r: any) => r.body_type === "mesh.proposal").delivery === "admitted");

    // the refusal oracle holds on every lane-written artifact of the exchange; the surface never writes a Registrar key anywhere
    const hits: string[] = [];
    for (const dir of [join(a.root, "lanes"), join(b.root, "lanes")]) {
      for (const f of laneFiles(dir)) { const t = readFileSync(f, "utf8"); for (const c of AUDIT_CODES) if (t.includes(c)) hits.push(`${f}: ${c}`); }
    }
    assert.deepEqual(hits, []);
    for (const s of [a, b]) {
      const keyFiles = laneFiles(s.home).concat(laneFiles(s.root));
      for (const f of keyFiles) assert.ok(!readFileSync(f, "utf8").includes(s.regSeed), `Registrar seed must not appear in ${f}`);
    }
    assert.ok(!existsSync(join(a.root, "private", "registrar.json")));
  } finally {
    w.cleanup();
  }
});
