// Fixture Registrar for the lane tests. SYNTHETIC ONLY: `.test` domains, invented agents, a Registrar key derived from a fixed seed
// written into the fixture store, no network. It implements the Registrar verb contract the lane surface reads through
// (src/xdev/registrar.ts) against a JSON register store, plus fixture-only write verbs (`fx-*`) that stand in for the Registrar's
// own write class so a test can drive grant / attest / revoke without a real Registrar. The rule-of-two book runs here, with the
// Registrar's key, so settlement records are Registrar-signed at write and the lane surface never holds the key.
//
//   node --import tsx test/fixtures/xdev-registrar.mjs --store <dir> <verb> [flags]   (book verbs read JSON on stdin)
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const si = argv.indexOf("--store");
if (si < 0) fail("--store required");
const store = argv[si + 1];
const rest = argv.filter((_, i) => i !== si && i !== si + 1);
const flag = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
const [verb, sub] = rest;

function fail(msg) { process.stderr.write(`${msg}\n`); process.exit(2); }
const out = (v) => process.stdout.write(JSON.stringify(v) + "\n");
const readJson = (f, dflt) => { try { return JSON.parse(readFileSync(join(store, f), "utf8")); } catch { return dflt; } };
const writeJson = (f, v) => { const p = join(store, f); const t = `${p}.${process.pid}.tmp`; writeFileSync(t, JSON.stringify(v, null, 2)); renameSync(t, p); };
const stdin = () => { try { return JSON.parse(readFileSync(0, "utf8")); } catch { return {}; } };
// Fault injection for the fail-closed tests: a file named `fail-<verb>` in the store makes that verb exit nonzero.
if (existsSync(join(store, `fail-${verb}`))) fail(`injected failure for ${verb}`);

const register = () => readJson("register.json", { epoch: 0, records: [], bindings: [] });

// ---------------------------------------------------------------- read verbs (pure JSON)
if (verb === "register-read") {
  const r = register();
  if (sub === "epoch") out({ epoch: r.epoch });
  else if (sub === "endorsements") out({ epoch: r.epoch, records: r.records.filter((e) => e.subject_domain === flag("--domain") && e.subject.agent_id === flag("--agent")) });
  else if (sub === "bindings") out({ bindings: r.bindings.filter((b) => b.domain === flag("--domain") && b.agent_id === flag("--agent")) });
  else fail(`unknown register-read ${sub}`);
  process.exit(0);
}
if (verb === "gate-read") {
  const g = readJson("gate.json", { exited: false, records: [] });
  if (sub === "exited") out({ exited: g.exited === true });
  else if (sub === "pin") out({ registrar_key: readJson("pins.json", {})[flag("--domain")] ?? null });
  else if (sub === "record") {
    const q = { fd: flag("--from-domain"), fa: flag("--from-agent"), td: flag("--to-domain"), ta: flag("--to-agent"), c: flag("--class") };
    const rec = g.records.find((r) => r.endorsement.subject_domain === q.fd && r.endorsement.agent_id === q.fa && r.endorsement.counterparty.domain === q.td && r.endorsement.counterparty.agent_id === q.ta && r.endorsement.action_classes.includes(q.c));
    out({ record: rec ?? null });
  } else fail(`unknown gate-read ${sub}`);
  process.exit(0);
}

// ---------------------------------------------------------------- verbs that need the lane library (run under tsx)
// The lane core is resolved and pin-verified at runtime exactly as the CLI does it (the fixture Registrar spawns with the CLI's env).
const { loadXdevCore } = await import("../../src/xdev/core-loader.js");
const x = (await loadXdevCore()).module;
const meta = readJson("registrar.json", null);
if (!meta) fail("store has no registrar.json");
const key = x.keyPairFromSeed(meta.seed_hex);
const pins = { registrarKey: (d) => readJson("pins.json", {})[d] ?? undefined };
const fileRegister = {
  domain: meta.domain,
  epoch: () => register().epoch,
  endorsementsFor: (d, a) => register().records.filter((e) => e.subject_domain === d && e.subject.agent_id === a),
  bindingsFor: (d, a) => register().bindings.filter((b) => b.domain === d && b.agent_id === a),
};

// The own lane's charter gate, read from the same gate.json as `gate-read`, live on every call. The core's rule-of-two book writes its
// Registrar records (settlement, refused-expired) only through the core's single gated append (xdev-core 0.2.0), so it is given the
// gate explicitly. Without one, the core defaults to a closed gate and the book writes no record at all.
const gate = {
  recordFor: (q) => readJson("gate.json", { exited: false, records: [] }).records.find((r) => r.endorsement.subject_domain === q.from_domain && r.endorsement.agent_id === q.from_agent && r.endorsement.counterparty.domain === q.to_domain && r.endorsement.counterparty.agent_id === q.to_agent && r.endorsement.action_classes.includes(q.action_class)),
  exited: () => readJson("gate.json", { exited: false, records: [] }).exited === true,
};

function book(input) {
  mkdirSync(join(store, "book"), { recursive: true });
  return new x.ProposalBook({
    domain: meta.domain, agent_id: meta.agent_id, counterpartyDomain: meta.counterparty_domain, ticketDomain: meta.ticket_domain,
    register: fileRegister, attestations: new x.AttestationBook(pins, input.attestations_dir), tickets: x.NO_TICKETS,
    ownLaneDir: input.own_lane, registrar: key, gate, stateDir: join(store, "book"), clock: () => input.now,
  });
}

function view(b, id) {
  const e = b.get(id);
  return {
    proposal_id: id, proposal_hash: e.proposal.proposal_hash, proposal_version: e.proposal.proposal_version, action_class: e.proposal.action_class,
    proposer_domain: e.proposer_domain, status: e.status, expires_at: e.proposal.expires_at, leg_domains: e.legs.map((l) => l.leg.leg_domain).sort(),
    may_act: b.mayAct(id), settlement: e.settlement ?? null,
  };
}

if (verb === "book-handle") {
  const i = stdin();
  out(book(i).handle({ action_class: i.action_class, header: i.header, body: Buffer.from(i.body_b64, "base64"), now: i.now }));
} else if (verb === "book-after-batch") {
  const i = stdin();
  const b = book(i);
  b.afterBatch(i.now);
  b.sweep(i.now);
  const raw = readJson(join("book", "proposals.json"), {});
  out({ settled: Object.keys(raw).filter((id) => raw[id].status === "settled").map((id) => raw[id].settlement) });
} else if (verb === "book-create") {
  const i = stdin();
  out(book(i).create(i.proposal, i.proposer_domain, i.now));
} else if (verb === "book-legs") {
  const i = stdin();
  out({ verdicts: book(i).submitLegs(i.legs, i.now) });
} else if (verb === "book-list") {
  const i = stdin();
  const b = book(i);
  const raw = readJson(join("book", "proposals.json"), {});
  out({ proposals: Object.keys(raw).sort().map((id) => view(b, id)) });
}

// ---------------------------------------------------------------- fixture-only Registrar writes (stand-ins for the write class)
else if (verb === "fx-attest") {
  // A reciprocal attestation of this domain's own agent for the named counterparty, from the agent's current endorsement.
  const agent = flag("--agent") ?? meta.agent_id;
  const recs = fileRegister.endorsementsFor(meta.domain, agent);
  const e = recs.reduce((a, b) => (b.serial > a.serial ? b : a));
  const now = Date.now();
  const a = {
    attestation_id: `att-${meta.domain}-${now}`, issuer_domain: meta.domain, registrar_key_fpr: key.fpr,
    endorsement_id: e.endorsement_id, endorsement_serial: e.serial, subject: e.subject,
    counterparty: { domain: e.counterparty.domain, agent_id: e.counterparty.agent_id }, action_classes: e.action_classes, accept_set: e.accept_set,
    issued_at: new Date(now - 60_000).toISOString(), expires_at: new Date(now + 12 * 3_600_000).toISOString(),
  };
  out({ attestation: a, sig: x.signCanonical(rest.includes("--wrong-key") ? x.keyPairFromSeed("ee".repeat(32)) : key, a) });
} else if (verb === "fx-revoke") {
  // Revoke: status revoked, epoch bumped (the revocation is effective locally at the write), and the ack's `extra` carries the
  // mesh.revocation payload — signed at write here, or unsigned (signature: null + unsigned_reason) with --unsigned, the shape the
  // Registrar ships while its signing key is not wired.
  const id = flag("--endorsement-id");
  const r = register();
  const rec = r.records.find((e) => e.endorsement_id === id);
  if (!rec) fail(`no endorsement ${id}`);
  r.epoch += 1;
  const now = new Date().toISOString();
  Object.assign(rec, { status: "revoked", revoked_reason: flag("--reason") ?? "stop-signal", revoked_at: now, register_epoch: r.epoch });
  writeJson("register.json", r);
  const revocation = { revocation_id: `rev-${id}-${r.epoch}`, issuer_domain: meta.domain, endorsement_id: id, endorsement_serial: rec.serial, revoked_at: now, reason: rec.revoked_reason };
  const payload = rest.includes("--unsigned")
    ? { revocation, signature: null, unsigned_reason: "registrar signing key not wired" }
    : { revocation, sig: x.signCanonical(rest.includes("--wrong-key") ? x.keyPairFromSeed("ee".repeat(32)) : key, revocation) };
  out({ ok: true, op: "revoke", endorsement_id: id, register_epoch: r.epoch, extra: { "mesh.revocation": payload } });
} else {
  fail(`unknown verb ${verb}`);
}
