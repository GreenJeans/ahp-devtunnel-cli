// @ts-check
// The plugin as the host loads it: the SDK's own recording host (`pluginHost`) and its own connection pair (`host.connect()`), with
// a stand-in for the daemon's `accept` that answers the two frames the plugin may send and gates every command against the plugin's
// real principal exactly as the daemon's gate tables say.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { loggerOf, pluginHost } from '@ahpd/sdk';
import * as plugin from '../src/index.js';

const require = createRequire(import.meta.url);
const sdkDir = join(require.resolve('@ahpd/sdk').replace(/[/\\]dist[/\\]index\.js$/, ''), 'dist');
/** The daemon's own gate tables (not exported from the package root, so read from the installed file). */
export const GATE = (await import(pathToFileURL(join(sdkDir, 'host', 'gate.js')).href)).GATE;

/** What one frame needs, by the daemon's tables: nothing for a greeting, the action's grant for a dispatched action. */
export function needsOf(/** @type {{ method: string, params: any }} */ f) {
  if (GATE.UNGATED.has(f.method) && f.method !== 'dispatchAction') return [];
  if (f.method === 'dispatchAction') {
    return [GATE.ACTION_NEEDS[f.params?.action?.type], GATE.dispatchNeeds(f.params?.channel, 'chat', f.params?.action)].filter(Boolean);
  }
  return [GATE.NEEDS[f.method] ?? `unclassified:${f.method}`];
}

/** Loads the plugin into the SDK's recording host, with the daemon's `accept` stood in for. */
export function load(/** @type {Record<string, unknown>} */ options, /** @type {string[]} */ grants) {
  const alerts = /** @type {any[]} */ ([]);
  const cleared = /** @type {string[]} */ ([]);
  const problems = /** @type {string[]} */ ([]); // host.problem lands on the alert sink with no ref
  const lines = /** @type {string[]} */ ([]);
  const configDir = mkdtempSync(join(tmpdir(), 'xdev-adapter-config-'));
  const rec = pluginHost(plugin.name, {
    path: configDir, paths: [configDir], version: '0.16.0', hostName: 'synthetic-host', configDir,
    log: loggerOf((level, line) => { lines.push(`${level} ${line}`); }), say: () => {},
  }, { grants, alert: (a) => { if (a.ref === undefined) problems.push(a.text); else alerts.push(a); }, clearAlert: (r) => cleared.push(r) });
  /** Every frame that reached the host on the plugin's connection, with whether the principal held what it needs. */
  const frames = /** @type {{ method: string, params: any, needs: string[], held: boolean }[]} */ ([]);
  /** @type {any} */ (rec.contribution.connects).host = {
    accept(/** @type {any} */ _peer, /** @type {any} */ principal) {
      return {
        async handle(/** @type {any} */ request) {
          const needs = needsOf(request);
          const held = needs.every((g) => principal.can(g));
          frames.push({ method: request.method, params: request.params, needs, held });
          if (!held) throw new Error(`${principal.id} may not ${needs.join(', ')} here`);
          if (request.method === 'initialize') return { protocolVersion: '1.1.0', serverSeq: 0, snapshots: [] };
          return undefined;
        },
        close() {},
        silent: 'drop',
      };
    },
  };
  plugin.apply(rec.host, options);
  rec.seal();
  return { rec, alerts, cleared, problems, lines, frames };
}

