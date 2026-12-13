// Revocation posting: sign at write (the Registrar signs in its own process), the CLI only carries, and the counterparty's receiver
// verifies the revocation under the issuer's pinned Registrar key and applies it. SYNTHETIC ONLY (see xdev-world.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "../src/xdev/core/canonical.js";
import { keyPairFromSeed, signCanonical } from "../src/xdev/core/xdev/keys.js";
import { laneAttestationPost, laneRevocationPost } from "../src/xdev/carry.js";
import { laneOpen, laneSync, XdevRefusal, type InboxRecord } from "../src/xdev/verbs.js";
import { bodyPathFor } from "../src/xdev/core/xdev/lane.js";
import { as, asAsync, cli, makeWorld, registrar, ws, type Side } from "./xdev-world.js";

const LANE_A = "lane-a1-to-b1";
const refusal = (reason: string) => (e: unknown) => e instanceof XdevRefusal && e.reason === reason;
const inbox = (s: Side, corr: string): InboxRecord => JSON.parse(readFileSync(join(s.root, "private", "inbox", `${corr}.json`), "utf8"));
const entriesOf = (s: Side, lane: string) => { const d = join(s.root, "lanes", lane, "entries"); return existsSync(d) ? readdirSync(d).length : 0; };

/** B's attestation book answer for A's agent under the attestation A carried. */
function bookAnswer(b: Side, att: { attestation: Record<string, any> }) {
  const a = att.attestation;
  return as(b, () => ws(b).attestations().resolve({
    issuer_domain: a.issuer_domain, subject: { agent_id: a.subject.agent_id, mesh_key_fpr: a.subject.mesh_key_fpr },
    counterparty: { domain: a.counterparty.domain, agent_id: a.counterparty.agent_id }, action_class: "propose",
  }, Date.now()));
}

test("XR-1 a Registrar-signed revocation carried through the CLI verifies under the counterparty's receiver and is applied", async () => {
  const w = makeWorld();
  try {
    const { a, b } = w;
    as(a, () => laneOpen(ws(a)));
    as(b, () => laneOpen(ws(b)));
    const att = registrar(a, ["fx-attest"]);
    as(a, () => laneAttestationPost(ws(a), JSON.stringify(att)));
    await asAsync(b, () => laneSync(ws(b), { audit: false }));
    assert.deepEqual(bookAnswer(b, att).ok, true, "before: B resolves A's attestation");

    // A's Registrar revokes its endorsement of agent-a1 and signs the revocation in its own process; the CLI carries the ack as-is.
    const ack = registrar(a, ["fx-revoke", "--endorsement-id", "end-a1-self", "--reason", "stop-signal"]);
    const ackFile = join(w.tmp, "revoke-ack.json");
    writeFileSync(ackFile, JSON.stringify(ack));
    const posted = cli(a, ["lane-revocation-post", "--root", a.root, "--payload-file", ackFile, "--json"]);
    assert.equal(posted.status, 0, posted.stderr);
    assert.equal(posted.json.kind, "revocation");
    assert.equal(posted.json.carried_id, ack.extra["mesh.revocation"].revocation.revocation_id);
    // What went on the lane is the Registrar's payload byte-for-byte (canonical), not something the CLI re-signed.
    assert.equal(readFileSync(join(a.root, "lanes", LANE_A, bodyPathFor(posted.json.seq)), "utf8"), canonicalize(ack.extra["mesh.revocation"]));

    const r = await asAsync(b, () => laneSync(ws(b), { audit: true }));
    assert.deepEqual(r.entries.map((e) => [e.outcome, e.code]), [["admitted", "admitted"]]);
    const rec = inbox(b, r.entries[0]!.corr_id);
    assert.equal(rec.header.body_type, "mesh.revocation");
    assert.deepEqual(rec.routed, { kind: "revocation", accepted: true }, "the receiver's attestation book verified it under A's pinned Registrar key");

    // After: B denies A's attestation of that endorsement, and a fresh attestation of the same endorsement too.
    assert.deepEqual(bookAnswer(b, att), { ok: false, code: "denied-attestation-revoked" });
    const again = registrar(a, ["fx-attest"]);
    as(a, () => laneAttestationPost(ws(a), JSON.stringify(again)));
    await asAsync(b, () => laneSync(ws(b), { audit: false }));
    assert.deepEqual(bookAnswer(b, again), { ok: false, code: "denied-attestation-revoked" });
    // The revocation is a doorbell arrival (the principal should know), carrying no body.
    assert.equal(r.doorbell.length, 1);
    assert.ok(!JSON.stringify(r.doorbell).includes("stop-signal"));
  } finally { w.cleanup(); }
});

test("XR-2 refusals: unsigned (the not-yet-wired Registrar shape), wrong key, foreign issuer, malformed; nothing is carried", () => {
  const w = makeWorld();
  try {
    const { a, b } = w;
    as(a, () => laneOpen(ws(a)));
    const W = ws(a);
    const unsigned = registrar(a, ["fx-revoke", "--endorsement-id", "end-a1-self", "--unsigned"]);
    assert.equal(unsigned.extra["mesh.revocation"].signature, null);
    assert.throws(() => as(a, () => laneRevocationPost(W, JSON.stringify(unsigned))), refusal("revocation-unsigned"));
    const bare = unsigned.extra["mesh.revocation"].revocation;
    assert.throws(() => as(a, () => laneRevocationPost(W, JSON.stringify({ revocation: bare }))), refusal("revocation-unsigned"));
    assert.throws(() => as(a, () => laneRevocationPost(W, JSON.stringify({ revocation: bare, sig: null }))), refusal("revocation-unsigned"));
    assert.throws(() => as(a, () => laneRevocationPost(W, JSON.stringify(registrar(a, ["fx-revoke", "--endorsement-id", "end-b1-by-a", "--wrong-key"])))), refusal("revocation-signature-invalid"));
    assert.throws(() => as(a, () => laneRevocationPost(W, JSON.stringify(registrar(b, ["fx-revoke", "--endorsement-id", "end-b1-self"])))), refusal("revocation-foreign-issuer"));
    assert.throws(() => as(a, () => laneRevocationPost(W, "{")), refusal("revocation-malformed"));
    const signed = registrar(a, ["fx-revoke", "--endorsement-id", "end-a1-self"]).extra["mesh.revocation"];
    assert.throws(() => as(a, () => laneRevocationPost(W, JSON.stringify({ ...signed, revocation: { ...signed.revocation, extra: 1 } }))), refusal("revocation-malformed"));
    assert.throws(() => as(a, () => laneRevocationPost(W, JSON.stringify({ ...signed, revocation: { ...signed.revocation, reason: "edited" } }))), refusal("revocation-signature-invalid"), "an edited revocation no longer verifies");
    assert.throws(() => as(a, () => laneRevocationPost(W, JSON.stringify({ ...signed, note: "x" }))), refusal("revocation-malformed"));
    assert.equal(entriesOf(a, LANE_A), 0, "nothing reached the lane");
    // Through the CLI: the named code, behind the CLI's one error code.
    const f = join(w.tmp, "unsigned.json");
    writeFileSync(f, JSON.stringify(unsigned));
    const r = cli(a, ["lane-revocation-post", "--root", a.root, "--payload-file", f, "--json"]);
    assert.notEqual(r.status, 0);
    assert.equal(r.json.error, "xdev-refused");
    assert.equal(r.json.reason, "revocation-unsigned");
    assert.match(r.json.message, /registrar signing key not wired/);
    assert.equal(entriesOf(a, LANE_A), 0);
  } finally { w.cleanup(); }
});

test("XR-3 the counterparty does not trust the carrier: a revocation forced onto the lane under a wrong key is not applied", async () => {
  const w = makeWorld();
  try {
    const { a, b } = w;
    as(a, () => laneOpen(ws(a)));
    as(b, () => laneOpen(ws(b)));
    const att = registrar(a, ["fx-attest"]);
    as(a, () => laneAttestationPost(ws(a), JSON.stringify(att)));
    // Bypass the CLI's check: append a revocation signed by a key that is not A's pinned Registrar key straight onto the lane.
    const rev = { revocation_id: "rev-forged", issuer_domain: a.domain, endorsement_id: "end-a1-self", endorsement_serial: att.attestation.endorsement_serial, revoked_at: new Date().toISOString(), reason: "forged" };
    const forged = { revocation: rev, sig: signCanonical(keyPairFromSeed("ee".repeat(32)), rev) };
    const now = Date.now();
    as(a, () => ws(a).ownLane().append({
      action_class: "notify", body_type: "mesh.revocation", body: Buffer.from(canonicalize(forged), "utf8"), tier_claim: "T2",
      created_at: new Date(now).toISOString(), expires_at: new Date(now + 600_000).toISOString(), mesh_v: "1.0", proto: { ahp_v: "0.3", ext: [] },
    }));
    const r = await asAsync(b, () => laneSync(ws(b), { audit: false }));
    const recs = r.entries.filter((e) => e.outcome === "admitted").map((e) => inbox(b, e.corr_id));
    const revRec = recs.find((x) => x.header.body_type === "mesh.revocation")!;
    assert.deepEqual(revRec.routed, { kind: "revocation", accepted: false });
    assert.equal(bookAnswer(b, att).ok, true, "the forged revocation changed nothing");
  } finally { w.cleanup(); }
});
