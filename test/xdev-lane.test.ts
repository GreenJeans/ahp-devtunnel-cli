// Lane verbs (the operator surface over the vendored lane library). SYNTHETIC ONLY (see xdev-world.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUDIT_CODES } from "../src/xdev/core/xdev/codes.js";
import { laneFiles } from "../src/xdev/core/xdev/lane.js";
import { createKeys, keyFile, KeyExistsError } from "../src/xdev/mesh-keys.js";
import { laneAttestationPost } from "../src/xdev/carry.js";
import { laneAudit, laneInit, laneLeg, laneOpen, lanePost, lanePropose, laneStatus, laneSync, XdevRefusal } from "../src/xdev/verbs.js";
import { parseConfig } from "../src/xdev/workspace.js";
import { ROOT, as, asAsync, cli, configOf, makeWorld, registrar, ws } from "./xdev-world.js";

const PRESENCE = { action_class: "presence", body_type: "mesh.presence", body: Buffer.from('{"state":"online"}') };
const refusal = (reason: string) => (e: unknown) => e instanceof XdevRefusal && e.reason === reason;
const openBoth = (w: ReturnType<typeof makeWorld>) => { as(w.a, () => laneOpen(ws(w.a))); as(w.b, () => laneOpen(ws(w.b))); };

test("XS-1 lane-init: strict config, private dirs 0700, keys 0600 in the CLI state dir, never re-initialised", () => {
  const w = makeWorld();
  try {
    const { a } = w;
    assert.equal(statSync(join(a.root, "private")).mode & 0o777, 0o700);
    for (const d of ["state", "audit", "inbox"]) assert.equal(statSync(join(a.root, "private", d)).mode & 0o777, 0o700);
    const kf = as(a, () => keyFile(a.domain, a.agent));
    assert.ok(kf.startsWith(a.home), "keys live in this side's own state dir");
    assert.equal(statSync(kf).mode & 0o777, 0o600);
    const stored = readFileSync(kf, "utf8");
    assert.ok(!JSON.stringify(a.init).includes(JSON.parse(stored).mesh.pkcs8), "init output never carries a private key");
    // re-init refused; existing keys never overwritten
    const cfg = JSON.stringify(configOf(a, w.b));
    assert.throws(() => as(a, () => laneInit(a.root, cfg)), refusal("workspace-exists"));
    assert.throws(() => as(a, () => createKeys(a.domain, a.agent, a.login)), KeyExistsError);
    assert.equal(readFileSync(kf, "utf8"), stored);
    // strict schema
    assert.throws(() => parseConfig({ ...configOf(a, w.b), extra: 1 }), /unknown config key: extra/);
    assert.throws(() => parseConfig({ ...configOf(a, w.b), inbound_lane: "relative/path" }), /absolute/);
    assert.throws(() => parseConfig({ ...configOf(a, w.b), classes: ["presence", "money"] }), /subset/);
    assert.throws(() => parseConfig({ ...configOf(a, w.b), counterparty: { domain: a.domain, agent_id: "x" } }), /must differ/);
  } finally { w.cleanup(); }
});

test("XS-2 charter gate closed: lane-open refused at lane creation, nothing written; propose files nothing", () => {
  const w = makeWorld({ gate: false });
  try {
    assert.throws(() => as(w.a, () => laneOpen(ws(w.a))), (e: unknown) => e instanceof XdevRefusal && e.reason === "charter-gate-closed" && e.extra.stage === "lane-creation");
    assert.equal(existsSync(join(w.a.root, "lanes", "lane-a1-to-b1")), false);
    const st = as(w.a, () => laneStatus(ws(w.a)));
    assert.ok(st.charter.gates.every((g) => !g.outbound && !g.inbound));
  } finally { w.cleanup(); }
});

test("XS-3 Registrar fail-closed: an unanswered gate read reads as exited; an unanswered register read denies", async () => {
  const w = makeWorld();
  try {
    openBoth(w);
    writeFileSync(join(w.a.store, "fail-gate-read"), "");
    const W = ws(w.a);
    assert.equal(W.registrar.exited(), true);
    assert.equal(W.registrar.recordFor({ from_domain: w.a.domain, from_agent: w.a.agent, to_domain: w.b.domain, to_agent: w.b.agent, action_class: "presence" }), undefined);
    assert.throws(() => as(w.a, () => lanePost(W, PRESENCE)), refusal("charter-gate-closed"));
    assert.ok(W.registrar.faults.some((f) => f.verb === "gate-read exited"));
    rmSync(join(w.a.store, "fail-gate-read"));
    as(w.a, () => lanePost(ws(w.a), PRESENCE));
    writeFileSync(join(w.b.store, "fail-register-read"), "");
    const B = ws(w.b);
    const r = await asAsync(w.b, () => laneSync(B, { audit: true }));
    assert.deepEqual(r.entries.map((e) => e.outcome), ["refused"]);
    assert.ok(B.registrar.faults.some((f) => f.verb.startsWith("register-read")));
  } finally { w.cleanup(); }
});

test("XS-4 no authority cache: a revocation at the Registrar is effective at the very next sync (every read is a spawn)", async () => {
  const w = makeWorld();
  try {
    openBoth(w);
    as(w.a, () => lanePost(ws(w.a), PRESENCE));
    const firstB = ws(w.b);
    const r1 = await asAsync(w.b, () => laneSync(firstB, { audit: true }));
    assert.deepEqual(r1.entries.map((e) => [e.outcome, e.code]), [["admitted", "admitted"]]);
    const spawns1 = firstB.registrar.spawns;
    assert.ok(spawns1 > 0);
    const ack = registrar(w.b, ["fx-revoke", "--endorsement-id", "end-a1-by-b"]);
    assert.equal(ack.ok, true);
    as(w.a, () => lanePost(ws(w.a), PRESENCE));
    const secondB = ws(w.b);
    const r2 = await asAsync(w.b, () => laneSync(secondB, { audit: true }));
    assert.deepEqual(r2.entries.map((e) => [e.outcome, e.code]), [["refused", "endorsement-stale:revoked"]]);
    assert.ok(secondB.registrar.spawns > 0);
  } finally { w.cleanup(); }
});

test("XS-5 refusal externality: CLI output is exactly `refused` + corr_id; the code appears only with --audit and matches the audit log", () => {
  const w = makeWorld({ inboundClasses: ["presence"] });
  try {
    const { a, b } = w;
    for (const s of [a, b]) assert.equal(cli(s, ["lane-open", "--root", s.root]).status, 0);
    const body = join(w.tmp, "n.json");
    writeFileSync(body, '{"note":"not endorsed for notify"}');
    assert.equal(cli(a, ["lane-post", "--root", a.root, "--class", "notify", "--body-type", "mesh.notify", "--body-file", body]).status, 0);
    const human = cli(b, ["lane-sync", "--root", b.root]);
    assert.equal(human.status, 0, human.stderr);
    const lines = human.stdout.trim().split("\n");
    assert.match(lines[1] ?? "", /^ {2}seq 1 refused [0-9A-Z]{26}$/, "human: exactly `refused` + corr_id");
    const corr = (lines[1] ?? "").trim().split(" ")[3] as string;
    for (const c of AUDIT_CODES) assert.ok(!human.stdout.includes(c) && !human.stderr.includes(c), `no audit code (${c}) without --audit`);
    // --json without --audit: entry keys are exactly seq/outcome/corr_id (same corr_id re-read, nothing new processed)
    const audit = cli(b, ["lane-audit", "--root", b.root, "--corr-id", corr, "--json"]);
    assert.equal(audit.status, 0, audit.stderr);
    assert.equal(audit.json.records[0].corr_id, corr);
    assert.equal(audit.json.records[0].code, "class-not-endorsed");
    // a second refused entry, synced with --audit: the code is shown and matches the audit log's record for that corr_id
    assert.equal(cli(a, ["lane-post", "--root", a.root, "--class", "notify", "--body-type", "mesh.notify", "--body-file", body]).status, 0);
    const withAudit = cli(b, ["lane-sync", "--root", b.root, "--audit", "--json"]);
    const refusedEntry = withAudit.json.entries.find((e: any) => e.outcome === "refused");
    assert.equal(refusedEntry.code, "class-not-endorsed");
    const rec = cli(b, ["lane-audit", "--root", b.root, "--corr-id", refusedEntry.corr_id, "--json"]).json.records[0];
    assert.equal(rec.code, refusedEntry.code);
    assert.equal(rec.corr_id, refusedEntry.corr_id);
    const plain = cli(b, ["lane-sync", "--root", b.root, "--json"]);
    for (const e of plain.json.entries) assert.deepEqual(Object.keys(e).sort(), ["corr_id", "outcome", "seq"]);
    // and no audit code was written to any lane artifact
    const hits: string[] = [];
    for (const dir of [join(a.root, "lanes"), join(b.root, "lanes")]) for (const f of laneFiles(dir)) for (const c of AUDIT_CODES) if (readFileSync(f, "utf8").includes(c)) hits.push(`${f}: ${c}`);
    assert.deepEqual(hits, []);
  } finally { w.cleanup(); }
});

test("XS-6 lane-post composes only presence/notify/AHP bodies; dedicated types, classes and out-of-range expiry are refused", () => {
  const w = makeWorld();
  try {
    assert.throws(() => as(w.a, () => lanePost(ws(w.a), PRESENCE)), refusal("lane-not-open"));
    openBoth(w);
    const W = ws(w.a);
    for (const t of ["mesh.proposal", "mesh.leg", "mesh.receipt", "mesh.revocation", "mesh.attestation", "mesh.checkpoint"]) {
      assert.throws(() => as(w.a, () => lanePost(W, { ...PRESENCE, action_class: "notify", body_type: t })), refusal("body-type-dedicated"), t);
    }
    assert.throws(() => as(w.a, () => lanePost(W, { ...PRESENCE, action_class: "propose", body_type: "mesh.notify" })), refusal("class-dedicated"));
    assert.throws(() => as(w.a, () => lanePost(W, { ...PRESENCE, expires_in_s: 3601 })), refusal("expiry-out-of-range"));
    assert.throws(() => as(w.a, () => lanePost(W, { ...PRESENCE, action_class: "money" })), refusal("class-unknown"));
    const r = as(w.a, () => lanePost(W, { ...PRESENCE, expires_in_s: 600 }));
    assert.equal(r.seq, 1);
  } finally { w.cleanup(); }
});

test("XS-7 emission stops: the read-only latch and the kill switch refuse every lane-writing verb; reads still work", () => {
  const w = makeWorld();
  try {
    const { a } = w;
    assert.equal(cli(a, ["lane-open", "--root", a.root]).status, 0);
    const body = join(w.tmp, "p.json");
    writeFileSync(body, "{}");
    writeFileSync(join(a.home, ".read-only"), "");
    const ro = cli(a, ["lane-post", "--root", a.root, "--class", "presence", "--body-type", "mesh.presence", "--body-file", body, "--json"]);
    assert.notEqual(ro.status, 0);
    assert.equal(ro.json.error, "gate-disabled");
    rmSync(join(a.home, ".read-only"));
    writeFileSync(join(a.home, ".disconnected"), "");
    for (const args of [["lane-sync"], ["lane-post", "--class", "presence", "--body-type", "mesh.presence", "--body-file", body]]) {
      const r = cli(a, [args[0] as string, "--root", a.root, ...args.slice(1), "--json"]);
      assert.equal(r.json?.error, "disconnected", `${args[0]} refused while disconnected`);
    }
    assert.equal(cli(a, ["lane-status", "--root", a.root, "--json"]).status, 0, "a read verb is not an emission");
    assert.equal(existsSync(join(a.root, "lanes", "lane-a1-to-b1", "entries")), false, "nothing was emitted");
  } finally { w.cleanup(); }
});

test("XS-8 attestation carry: only this domain's Registrar-signed attestation of this agent is carried", () => {
  const w = makeWorld();
  try {
    openBoth(w);
    const W = ws(w.a);
    const good = registrar(w.a, ["fx-attest"]);
    assert.throws(() => as(w.a, () => laneAttestationPost(W, JSON.stringify({ ...good, sig: null }))), refusal("attestation-unsigned"));
    assert.throws(() => as(w.a, () => laneAttestationPost(W, JSON.stringify(registrar(w.a, ["fx-attest", "--wrong-key"])))), refusal("attestation-signature-invalid"));
    assert.throws(() => as(w.a, () => laneAttestationPost(W, JSON.stringify(registrar(w.b, ["fx-attest"])))), refusal("attestation-foreign-issuer"));
    assert.throws(() => as(w.a, () => laneAttestationPost(W, "{")), refusal("attestation-malformed"));
    const r = as(w.a, () => laneAttestationPost(W, JSON.stringify(good)));
    assert.equal(r.kind, "attestation");
    assert.equal(r.seq, 1);
  } finally { w.cleanup(); }
});

test("XS-9 leg and propose: no own leg endorsement refuses the leg; a refused proposal is never posted", async () => {
  const w = makeWorld();
  try {
    openBoth(w);
    assert.throws(() => as(w.a, () => laneLeg(ws(w.a), "nope")), refusal("proposal-unknown"));
    assert.throws(() => as(w.a, () => lanePropose(ws(w.a), { proposal_id: "p-bad", action: {}, action_class: "money" })), refusal("proposal-not-filed"));
    assert.equal(existsSync(join(w.a.root, "lanes", "lane-a1-to-b1", "entries")), false, "nothing posted");
    const p = as(w.a, () => lanePropose(ws(w.a), { proposal_id: "p-1", action: {}, action_class: "notify" }));
    assert.equal(p.proposal_version, 1);
    registrar(w.a, ["fx-revoke", "--endorsement-id", "end-a1-self"]);
    assert.throws(() => as(w.a, () => laneLeg(ws(w.a), "p-1")), refusal("leg-unendorsed"));
    // B without the counterparty's attestation: the proposal is refused (T3 needs a fresh reciprocal attestation)
    const r = await asAsync(w.b, () => laneSync(ws(w.b), { audit: true }));
    assert.deepEqual(r.entries.map((e) => [e.outcome, e.code]), [["refused", "denied-attestation-missing"]]);
    assert.deepEqual(r.pending_gates, []);
  } finally { w.cleanup(); }
});

test("XS-10 lane-audit is local and keyed by corr_id; an unknown corr_id is refused", async () => {
  const w = makeWorld();
  try {
    openBoth(w);
    as(w.a, () => lanePost(ws(w.a), PRESENCE));
    const r = await asAsync(w.b, () => laneSync(ws(w.b), { audit: false }));
    const corr = r.entries[0]!.corr_id;
    const one = as(w.b, () => laneAudit(ws(w.b), corr));
    assert.equal(one.records[0]!.code, "admitted");
    assert.throws(() => as(w.b, () => laneAudit(ws(w.b), "01ZZZZZZZZZZZZZZZZZZZZZZZZ")), refusal("corr-id-unknown"));
  } finally { w.cleanup(); }
});

test("XS-11 vendored lane library: every file matches its provenance hash; no unlisted file; no hand edits", () => {
  const dir = join(ROOT, "src", "xdev", "core");
  const prov = JSON.parse(readFileSync(join(dir, "PROVENANCE.json"), "utf8")) as { upstream: { commit: string; files: Record<string, string> }; files: Record<string, string> };
  assert.match(prov.upstream.commit, /^[0-9a-f]{40}$/);
  const listed = Object.keys(prov.files).sort();
  const onDisk = [...readdirSync(dir).filter((f) => f.endsWith(".ts")), ...readdirSync(join(dir, "xdev")).filter((f) => f.endsWith(".ts")).map((f) => `xdev/${f}`)].sort();
  assert.deepEqual(onDisk, listed);
  for (const f of listed) {
    const text = readFileSync(join(dir, f), "utf8");
    assert.equal(createHash("sha256").update(text).digest("hex"), prov.files[f], `${f} matches PROVENANCE`);
    assert.ok(text.startsWith(`// VENDORED, DO NOT EDIT. Upstream ${f} @ ${prov.upstream.commit}`));
  }
});
