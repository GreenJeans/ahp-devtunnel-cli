// @ts-check
// The grant set is a named design output. This check fails if the plugin asks for, uses or documents a grant the others do not.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { grantsRequiredBy, raise } from '@ahpd/sdk';
import { GRANTS } from '../src/index.js';
import { load } from './harness.js';
import { makeWorkspace } from './fixture.js';

const root = new URL('..', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const readme = readFileSync(new URL('README.md', root), 'utf8');

/** The README's grant table: one row per grant, each with a one-line justification. */
function readmeGrants() {
  const section = readme.split('## Grant set')[1]?.split('\n## ')[0] ?? '';
  const rows = section.split('\n').filter((l) => /^\| `[^`]+` \|/.test(l));
  return rows.map((r) => {
    const cells = r.split('|').map((c) => c.trim()).filter(Boolean);
    return { grant: (cells[0] ?? '').replace(/`/g, ''), why: cells[1] ?? '' };
  });
}

test('XG-1 manifest, export and README name the same grant set, each grant with a one-line justification', () => {
  const sorted = (/** @type {readonly string[]} */ a) => [...a].sort();
  assert.deepEqual(sorted(manifest.ahpd.grants), sorted(GRANTS));
  const table = readmeGrants();
  assert.deepEqual(sorted(table.map((r) => r.grant)), sorted(GRANTS));
  for (const r of table) {
    assert.ok(r.why.length > 0 && r.why.length <= 160, `${r.grant}: one line, not empty`);
    assert.ok(!r.why.includes('\n'));
  }
  // The operator example grants exactly the set.
  const example = JSON.parse(/** @type {string} */ (readme.split('```json')[1]?.split('```')[0]));
  assert.deepEqual(sorted(example.plugins[0].grants), sorted(GRANTS));
});

test('XG-2 nothing is asked of callers: callerGrants empty, and the registrations require no grant', () => {
  assert.deepEqual(manifest.ahpd.callerGrants, []);
  const w = makeWorkspace();
  const { rec } = load({ workspace: w.root, residentSession: 's:/r', residentChat: 's:/r/chat/1' }, [...GRANTS]);
  assert.deepEqual(grantsRequiredBy(rec.contribution), []);
});

test('XG-3 the connection uses exactly the grant set: every frame needs only listed grants, and every listed grant is used', async () => {
  const w = makeWorkspace();
  w.ring([w.entry({ render: true })]);
  w.ring([w.entry({ render: true })]);
  const h = load({ workspace: w.root, residentSession: 's:/r', residentChat: 's:/r/chat/1', pollMs: 60_000 }, [...GRANTS]);
  const events = /** @type {any} */ (h.rec.contribution).events;
  await raise(events, /** @type {any} */ ({ type: 'listening' }));
  const end = Date.now() + 3000;
  while (h.frames.filter((f) => f.method === 'dispatchAction').length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  await raise(events, /** @type {any} */ ({ type: 'stopping' }));
  assert.deepEqual(h.frames.map((f) => f.method), ['initialize', 'dispatchAction', 'dispatchAction']);
  const used = new Set(h.frames.flatMap((f) => f.needs));
  for (const g of used) assert.ok(GRANTS.includes(g), `frame needs undocumented grant ${g}`);
  for (const g of GRANTS) assert.ok(used.has(g), `grant ${g} is listed but never used`);
  assert.ok(h.frames.every((f) => f.method !== 'dispatchAction' || f.params.channel === 's:/r/chat/1'), 'pinned to the resident chat');
});

test('XG-4 the source reaches only ungated host surfaces besides its one connection', () => {
  const src = ['src/index.js', 'src/adapter.js'].map((f) => readFileSync(new URL(f, root), 'utf8')).join('\n');
  const calls = new Set([...src.matchAll(/\bhost\.([a-zA-Z]+)/g)].map((m) => m[1]));
  assert.deepEqual([...calls].sort(), ['alert', 'clearAlert', 'configDir', 'connect', 'log', 'on', 'problem', 'registerTool']);
  // The one connection sends exactly two kinds of frame.
  const methods = new Set([...src.matchAll(/\.(?:request|notify)\('([^']+)'/g)].map((m) => m[1]));
  assert.deepEqual([...methods].sort(), ['dispatchAction', 'initialize']);
  const actions = new Set([...src.matchAll(/type: '([a-z]+\/[a-zA-Z]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...actions], ['chat/turnStarted']);
});
