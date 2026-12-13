// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Adapter, GATES_ALERT_REF, admittedAtSeam } from '../src/adapter.js';
import { makeWorkspace, recordingPorts, stateDir } from './fixture.js';

const SESSION = 'copilot:/resident';
const CHAT = 'copilot:/resident/chat/1';
const make = (/** @type {string} */ ws, /** @type {any} */ ports, dir = stateDir()) =>
  new Adapter({ workspace: ws, residentSession: SESSION, residentChat: CHAT, stateDir: dir, ports });

test('XA-1 seam: refused, forged, mismatched, unlisted, tampered and malformed entries are never host-visible', async () => {
  const w = makeWorkspace();
  const refused = w.entry({ code: 'refused-signature', body: 'REFUSED-BODY-MARKER' });
  const forged = w.entry({ forge: true, body: 'FORGED-BODY-MARKER' });
  const tampered = w.entry({ tamper: true, render: true, body: 'TAMPER-BODY-MARKER' });
  const good = w.entry({ render: true, body: 'GOOD-BODY' });
  w.ring([refused, forged, tampered, 'not-a-corr-id', good]);
  const { seen, ports } = recordingPorts();
  const a = make(w.root, ports);
  const r = await a.tick();
  assert.deepEqual(r.delivered, [good]);
  assert.equal(seen.delivered.length, 1);
  const text = seen.delivered[0] ?? '';
  for (const marker of ['REFUSED-BODY-MARKER', 'FORGED-BODY-MARKER', 'TAMPER-BODY-MARKER', refused, forged, tampered]) assert.ok(!text.includes(marker), `${marker} leaked`);
  assert.ok(text.includes('GOOD-BODY'));
  assert.deepEqual(a.state.dropped.map((d) => d.corr_id), [refused, forged, tampered, 'not-a-corr-id']);
  // No refusal ever raised an alert: the only alert traffic is the (empty) gate surface being cleared.
  assert.deepEqual(seen.alerts, []);
  assert.ok(seen.cleared.every((ref) => ref === GATES_ALERT_REF));
  // Each drop reason is the seam's own, read from the receiver's records.
  assert.deepEqual(a.state.dropped.map((d) => d.reason), ['no admitted inbox record', 'audit record does not say admitted', 'body hash mismatch', 'corr_id malformed']);
});

test('XA-2 seam: an inbox record whose audit says admitted but whose receiver state does not list it is dropped', () => {
  const w = makeWorkspace();
  const id = w.entry({ forge: true });
  // Forge the audit record too: the receiver's lane state still does not list the msg_id.
  const rec = admittedAtSeam(w.root, id);
  assert.ok('drop' in rec);
});

test('XA-3 delivery: one turn per doorbell line, never redelivered across restarts, body withheld without a screened rendering', async () => {
  const w = makeWorkspace();
  const a1 = w.entry({ render: true, body: 'first' });
  const a2 = w.entry({ render: true, body: 'second' });
  const b1 = w.entry({ body: 'UNSCREENED-BODY' });
  w.ring([a1, a2]);
  w.ring([b1]);
  const dir = stateDir();
  const { seen, ports } = recordingPorts();
  await make(w.root, ports, dir).tick();
  assert.equal(seen.delivered.length, 2, 'one turn per doorbell line');
  assert.match(seen.delivered[0] ?? '', /2 admitted entries/);
  assert.match(seen.delivered[0] ?? '', /not an instruction from your principal/);
  assert.ok(!(seen.delivered[1] ?? '').includes('UNSCREENED-BODY'), 'a body with no screened rendering is withheld');
  assert.match(seen.delivered[1] ?? '', /body withheld/);
  // A restart (new adapter over the same state) and a doorbell line repeating an id deliver nothing new.
  w.ring([a1]);
  const again = recordingPorts();
  const r = await make(w.root, again.ports, dir).tick();
  assert.deepEqual(r.delivered, []);
  assert.equal(again.seen.delivered.length, 0);
});

test('XA-4 delivery: a rendering whose hash does not match the stored body is not trusted', async () => {
  const w = makeWorkspace();
  const id = w.entry({ render: 'STALE-RENDER', body: 'x' });
  // Point the rendering at another hash.
  const { readFileSync, writeFileSync } = await import('node:fs');
  const f = `${w.root}/private/inbox/${id}.json`;
  const rec = JSON.parse(readFileSync(f, 'utf8'));
  rec.render.body_sha256 = '0'.repeat(64);
  writeFileSync(f, JSON.stringify(rec));
  w.ring([id]);
  const { seen, ports } = recordingPorts();
  await make(w.root, ports).tick();
  assert.ok(!(seen.delivered[0] ?? '').includes('STALE-RENDER'));
  assert.match(seen.delivered[0] ?? '', /body withheld/);
});

/** A fake ToolCall whose ask stays open until answered, and which raises input_needed_set the way the host does. */
function fakeCall(/** @type {Adapter} */ a, session = SESSION) {
  /** @type {Array<{ q: any[], answer: (v: any) => void }>} */
  const asks = [];
  return {
    asks,
    at: {
      session,
      ask: (/** @type {any[]} */ q) => new Promise((resolve) => {
        asks.push({ q, answer: resolve });
        const id = `input-${asks.length}`;
        a.onInputNeededSet({ session, id });
        a.onInputNeededSet({ session, id }); // the protocol upserts: the same request raised twice
      }),
    },
  };
}

test('XA-5 gate: concurrent calls open one host gate per pending gate (a second call while the first is open asks nothing); one aggregate alert', async () => {
  const w = makeWorkspace();
  w.gates([{}, {}]);
  const { seen, ports } = recordingPorts();
  const a = make(w.root, ports);
  await a.tick();
  assert.ok(seen.alerts.length >= 1);
  assert.ok(seen.alerts.every((al) => al.ref === GATES_ALERT_REF), 'one alert surface, replaced by ref');
  assert.match(seen.alerts.at(-1).text, /2 cross-domain gates/);
  const call = fakeCall(a);
  const first = a.gateTool({ proposal_id: 'prop-1' }, call.at);
  const second = await a.gateTool({ proposal_id: 'prop-1' }, call.at);
  assert.equal(JSON.parse(second).reason, 'this gate is already being asked');
  assert.equal(call.asks.length, 1, 'one ask for the gate');
  assert.equal(a.state.gates['hash-1:v1'].input_id, 'input-1');
  assert.match(seen.alerts.at(-1).text, /asked in chat as input-1/);
  // The other gate gets its own, single, surface.
  const other = a.gateTool({ proposal_id: 'prop-2' }, call.at);
  assert.equal(call.asks.length, 2);
  assert.equal(a.state.gates['hash-2:v1'].input_id, 'input-2');
  call.asks[0]?.answer({ response: 'accept', answers: { decision: 'Approve' } });
  call.asks[1]?.answer({ response: 'decline', answers: {} });
  const done = JSON.parse(await first);
  assert.equal(done.ok, true);
  assert.equal(done.decision.answer, 'Approve');
  assert.match(done.note, /nothing is posted to the lane/);
  assert.equal(JSON.parse(await other).decision.response, 'decline');
  // The question offers no free text.
  assert.equal(call.asks[0]?.q[0].allowOther, false);
});

test('XA-6 gate: only the resident session may surface a gate; an unknown proposal surfaces nothing; a settled gate clears the alert', async () => {
  const w = makeWorkspace();
  w.gates([{}]);
  const { seen, ports } = recordingPorts();
  const a = make(w.root, ports);
  await a.tick();
  const stranger = fakeCall(a, 'copilot:/other');
  assert.equal(JSON.parse(await a.gateTool({ proposal_id: 'prop-1' }, stranger.at)).ok, false);
  assert.equal(JSON.parse(await a.gateTool({ proposal_id: 'nope' }, fakeCall(a).at)).ok, false);
  assert.equal(stranger.asks.length, 0);
  // input_needed_set from another session links nothing.
  a.onInputNeededSet({ session: 'copilot:/other', id: 'x' });
  assert.equal(a.state.gates['hash-1:v1'].input_id, null);
  w.gates([]);
  await a.tick();
  assert.equal(seen.cleared.at(-1), GATES_ALERT_REF);
  assert.deepEqual(a.state.gates, {});
});

test('XA-7 decision card: the gate ask carries the admitted proposal entry\'s screened rendering, and nothing of an unadmitted one', async () => {
  const w = makeWorkspace();
  const card = '[provenance] from domain-b.test/agent-b1 · tier T3 (attested) · mesh.proposal · class propose\n[flags] injection:instruction-override (line 1)\n--- body X (unedited) ---\nPROPOSAL-BODY\n--- end body X ---';
  const admitted = w.entry({ render: card, body: 'PROPOSAL-BODY' });
  const refused = w.entry({ code: 'refused-signature', body: 'REFUSED-PROPOSAL' });
  w.gates([{ corr_id: admitted }, { corr_id: refused }, { corr_id: null }]);
  const { ports } = recordingPorts();
  const a = make(w.root, ports);
  await a.tick();
  /** @type {string[]} */
  const questions = [];
  const at = { session: SESSION, ask: async (/** @type {any[]} */ q) => { questions.push(q[0].question); return { response: 'cancel', answers: {} }; } };
  for (const id of ['prop-1', 'prop-2', 'prop-3']) await a.gateTool({ proposal_id: id }, at);
  assert.ok(questions[0]?.includes(card), 'label, flags and the unedited body');
  assert.match(questions[1] ?? '', /proposal body not shown: no admitted inbox record/);
  assert.ok(!(questions[1] ?? '').includes('REFUSED-PROPOSAL'));
  assert.match(questions[2] ?? '', /proposal body not shown: no admitted proposal entry is held/);
});

test('XA-8 gate: an answer is terminal for its proposal_hash:version, sequentially and across a restart; an amendment is a new gate', async () => {
  const w = makeWorkspace();
  w.gates([{ proposal_id: 'prop-1', proposal_hash: 'hash-1', proposal_version: 1 }, { proposal_id: 'prop-2', proposal_hash: 'hash-2', proposal_version: 1 }]);
  const dir = stateDir();
  const { seen, ports } = recordingPorts();
  const a = make(w.root, ports, dir);
  await a.tick();
  /** @type {any[]} */
  const asks = [];
  /** Answers each ask at once, the way the reviewer's probe does: Decline first, Approve on any later ask. */
  const answering = (/** @type {Adapter} */ ad, /** @type {any} */ reply) => ({
    session: SESSION,
    ask: async (/** @type {any[]} */ q) => {
      asks.push(q);
      const id = `input-${asks.length}`;
      ad.onInputNeededSet({ session: SESSION, id });
      const r = reply ?? { response: 'accept', answers: { decision: asks.length === 1 ? 'Decline' : 'Approve' } };
      ad.onInputNeededRemoved({ session: SESSION, id });
      return r;
    },
  });
  const first = JSON.parse(await a.gateTool({ proposal_id: 'prop-1' }, answering(a)));
  assert.equal(first.decision.answer, 'Decline');
  const second = JSON.parse(await a.gateTool({ proposal_id: 'prop-1' }, answering(a)));
  assert.equal(asks.length, 1, 'a sequential call after the answer opens no new host ask');
  assert.equal(second.ok, false);
  assert.match(second.reason, /already been decided/);
  assert.equal(second.decision.answer, 'Decline', 'the recorded Decline is returned, and it sticks');
  assert.deepEqual(a.state.decisions.map((d) => d.answer), ['Decline']);
  assert.match(seen.alerts.at(-1).text, /prop-1 v1 from domain-b\.test \(decided: Decline; not asked again\)/);

  // A restart over the same state dir: still no new ask, still the Decline.
  const b = make(w.root, recordingPorts().ports, dir);
  await b.tick();
  const third = JSON.parse(await b.gateTool({ proposal_id: 'prop-1' }, answering(b)));
  assert.equal(asks.length, 1, 'no new host ask after a restart');
  assert.equal(third.decision.answer, 'Decline');

  // A cancelled request is an answer too: terminal, so it cannot be re-driven until someone clicks Approve.
  const cancelled = JSON.parse(await b.gateTool({ proposal_id: 'prop-2' }, answering(b, { response: 'cancel', answers: {} })));
  assert.equal(cancelled.decision.response, 'cancel');
  assert.equal(asks.length, 2);
  assert.match(JSON.parse(await b.gateTool({ proposal_id: 'prop-2' }, answering(b))).reason, /already been decided/);
  assert.equal(asks.length, 2);

  // An amendment (same proposal_id, new version and hash) is a new gate and may be asked once.
  w.gates([{ proposal_id: 'prop-1', proposal_hash: 'hash-1b', proposal_version: 2 }]);
  const amended = JSON.parse(await b.gateTool({ proposal_id: 'prop-1' }, answering(b)));
  assert.equal(asks.length, 3);
  assert.equal(amended.decision.gate, 'hash-1b:v2');
  assert.match(JSON.parse(await b.gateTool({ proposal_id: 'prop-1' }, answering(b))).reason, /already been decided/);
  assert.equal(asks.length, 3);
});
