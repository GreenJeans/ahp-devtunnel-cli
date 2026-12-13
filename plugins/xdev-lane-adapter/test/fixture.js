// @ts-check
// A synthetic lane workspace laid out the way the lane CLI writes it, for the adapter's unit tests. The cross-suite test in the CLI
// repository (test/xdev-adapter-seam.test.ts) runs the same adapter over a workspace the real receiver wrote.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const LANE = 'lane-b-to-a';
const sha = (/** @type {Buffer} */ b) => createHash('sha256').update(b).digest('hex');
let n = 0;
export const corr = () => `01JXDEV${String(++n).padStart(19, '0')}`;

export function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-adapter-'));
  for (const d of ['private/inbox', 'private/audit', 'private/state/lanes']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'xdev.json'), '{}');
  /** @type {string[]} */
  const admitted = [];
  const writeState = () => writeFileSync(join(root, 'private/state/lanes', `${LANE}.json`), JSON.stringify({ admitted }));
  writeState();
  let seq = 0;
  return {
    root,
    /**
     * One entry as the CLI records it. `code` other than admitted writes only the audit record (a refusal); `forge` writes an
     * inbox record with no admission behind it.
     * @param {{ body?: string, code?: string, forge?: boolean, render?: boolean | string, tamper?: boolean }} [o]
     */
    entry(o = {}) {
      const id = corr();
      seq += 1;
      const msg = `msg-${seq}`;
      const body = Buffer.from(o.body ?? `hello ${seq}`);
      const h = sha(body);
      const header = { from_domain: 'domain-b.test', from_agent: 'agent-b1', body_type: 'text/plain', action_class: 'notify', body_sha256: h };
      const code = o.code ?? 'admitted';
      if (!o.forge) writeFileSync(join(root, 'private/audit', `${id}.json`), JSON.stringify({ corr_id: id, code, msg_id: msg, lane_id: LANE, seq }));
      if (code === 'admitted' || o.forge) {
        const rec = {
          v: 1, corr_id: id, msg_id: msg, lane_id: LANE, seq, header,
          body_b64: (o.tamper ? Buffer.from('tampered') : body).toString('base64'), body_sha256: h,
          ...(o.render ? { render: { text: typeof o.render === 'string' ? o.render : `[provenance] domain-b.test/agent-b1 · T2 unattested · corr ${id}\n${body}`, flags: [], body_sha256: h } } : {}),
        };
        writeFileSync(join(root, 'private/inbox', `${id}.json`), JSON.stringify(rec));
      }
      if (code === 'admitted' && !o.forge) { admitted.push(msg); writeState(); }
      return id;
    },
    /** @param {string[]} ids */
    ring(ids, lane = LANE) {
      appendFileSync(join(root, 'private/doorbell.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), corr_ids: ids, count: ids.length, lane_id: lane, type: 'xdev.doorbell', v: 1 })}\n`);
    },
    /** @param {Array<Partial<import('../src/adapter.js').PendingGate>>} gates */
    gates(gates) {
      writeFileSync(join(root, 'private/gates.json'), JSON.stringify({ gates: gates.map((g, i) => ({ proposal_id: `prop-${i + 1}`, proposal_hash: `hash-${i + 1}`, proposal_version: 1, action_class: 'deploy', expires_at: '2099-01-01T00:00:00Z', proposer_domain: 'domain-b.test', awaiting: 'domain-a.test', ...g })) }));
    },
  };
}

/** Recording ports: what the host would have been asked to show. */
export function recordingPorts() {
  /** @type {{ delivered: string[], alerts: any[], cleared: string[], logs: string[] }} */
  const seen = { delivered: [], alerts: [], cleared: [], logs: [] };
  return {
    seen,
    ports: {
      deliver: async (/** @type {string} */ t) => { seen.delivered.push(t); },
      alert: (/** @type {any} */ a) => { seen.alerts.push(a); },
      clearAlert: (/** @type {string} */ r) => { seen.cleared.push(r); },
      log: (/** @type {string} */ l) => { seen.logs.push(l); },
    },
  };
}

export const stateDir = () => mkdtempSync(join(tmpdir(), 'xdev-adapter-state-'));
