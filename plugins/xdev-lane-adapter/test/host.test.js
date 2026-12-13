// @ts-check
// The plugin as the host loads it (see harness.js), with events raised by the SDK's own `raise`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { raise } from '@ahpd/sdk';
import { GATES_ALERT_REF } from '../src/adapter.js';
import { load } from './harness.js';
import { makeWorkspace } from './fixture.js';

const SESSION = 'copilot:/resident';
const CHAT = 'copilot:/resident/chat/1';

const until = async (/** @type {() => boolean} */ ok, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); }
};

test('XH-1 shape: one tool, the lifecycle and input events, and no channel, method, route or tunnel kind', () => {
  const w = makeWorkspace();
  const { rec } = load({ workspace: w.root, residentSession: SESSION, residentChat: CHAT }, ['chat:send']);
  const c = /** @type {any} */ (rec.contribution);
  assert.deepEqual(c.tools.map((/** @type {any} */ t) => t.definition.name), ['xdev_gate_ask']);
  assert.deepEqual(Object.keys(c.events).sort(), ['input_needed_removed', 'input_needed_set', 'listening', 'stopping']);
  assert.deepEqual(Object.keys(c.channels), []);
  assert.deepEqual(Object.keys(c.methods), []);
  assert.deepEqual(Object.keys(c.tunnelKinds ?? {}), []);
  assert.deepEqual(c.routes ?? [], []);
});

test('XH-2 missing options: a problem line, nothing registered, nothing surfaced', () => {
  const { rec, problems } = load({ workspace: '/nowhere' }, ['chat:send']);
  assert.match(problems.join('\n'), /needs options\.workspace, options\.residentSession and options\.residentChat/);
  assert.deepEqual(/** @type {any} */ (rec.contribution).tools, []);
});

test('XH-3 delivery through the real connection: initialize, then one chat/turnStarted on the resident chat per doorbell line', async () => {
  const w = makeWorkspace();
  const a = w.entry({ render: true, body: 'arrival one' });
  const refused = w.entry({ code: 'refused-signature', body: 'NEVER' });
  w.ring([a, refused]);
  w.gates([{}]);
  const h = load({ workspace: w.root, residentSession: SESSION, residentChat: CHAT, pollMs: 60_000 }, ['chat:send']);
  await raise(/** @type {any} */ (h.rec.contribution).events, /** @type {any} */ ({ type: 'listening' }));
  await until(() => h.frames.some((f) => f.method === 'dispatchAction'));
  await until(() => h.alerts.length > 0);
  await raise(/** @type {any} */ (h.rec.contribution).events, /** @type {any} */ ({ type: 'stopping' }));
  assert.deepEqual(h.frames.map((f) => f.method), ['initialize', 'dispatchAction']);
  const d = h.frames[1];
  assert.equal(d?.params.channel, CHAT);
  assert.equal(d?.params.action.type, 'chat/turnStarted');
  assert.match(d?.params.action.message.text, /arrival one/);
  assert.ok(!d?.params.action.message.text.includes('NEVER'));
  assert.deepEqual(d?.needs, ['chat:send']);
  assert.ok(h.frames.every((f) => f.held));
  assert.equal(h.alerts.at(-1).ref, GATES_ALERT_REF);
});

test('XH-4 an entry granted nothing delivers nothing: the host refuses the one command, the gate surface still works', async () => {
  const w = makeWorkspace();
  w.ring([w.entry({ render: true })]);
  w.gates([{}]);
  const h = load({ workspace: w.root, residentSession: SESSION, residentChat: CHAT, pollMs: 60_000 }, []);
  await raise(/** @type {any} */ (h.rec.contribution).events, /** @type {any} */ ({ type: 'listening' }));
  await until(() => h.frames.some((f) => f.method === 'dispatchAction'));
  await until(() => h.alerts.length > 0);
  await raise(/** @type {any} */ (h.rec.contribution).events, /** @type {any} */ ({ type: 'stopping' }));
  const d = h.frames.find((f) => f.method === 'dispatchAction');
  assert.equal(d?.held, false, 'the daemon refuses chat/turnStarted without chat:send');
  assert.equal(h.alerts.at(-1).ref, GATES_ALERT_REF);
});

test('XH-5 the gate tool through the recorded contribution, and input_needed_set raised by the SDK twice, is one surface', async () => {
  const w = makeWorkspace();
  w.gates([{}]);
  const h = load({ workspace: w.root, residentSession: SESSION, residentChat: CHAT }, ['chat:send']);
  const c = /** @type {any} */ (h.rec.contribution);
  const tool = c.tools[0];
  let asks = 0;
  /** @type {((v: any) => void) | undefined} */
  let answer;
  const at = {
    session: SESSION, chat: CHAT,
    ask: async () => {
      asks += 1;
      const ev = { type: 'input_needed_set', session: SESSION, chat: CHAT, id: 'req-1', kind: 'questions' };
      await raise(c.events, /** @type {any} */ (ev));
      await raise(c.events, /** @type {any} */ (ev));
      return new Promise((r) => { answer = r; });
    },
  };
  const first = tool.run({ proposal_id: 'prop-1' }, at);
  await until(() => answer !== undefined);
  const second = JSON.parse(await tool.run({ proposal_id: 'prop-1' }, at));
  assert.equal(second.ok, false);
  assert.equal(second.input_id, 'req-1');
  assert.equal(asks, 1);
  answer?.({ response: 'accept', answers: { decision: 'Decline' } });
  assert.equal(JSON.parse(await first).decision.answer, 'Decline');
  await raise(c.events, /** @type {any} */ ({ type: 'input_needed_removed', session: SESSION, id: 'req-1' }));
  const gateAlerts = h.alerts.filter((a) => a.ref === GATES_ALERT_REF);
  assert.equal(new Set(h.alerts.map((a) => a.ref)).size, 1, 'one alert surface');
  assert.match(gateAlerts.at(-1).text, /decided: Decline; not asked again/, "an answered gate is shown as decided, not as askable");
});
