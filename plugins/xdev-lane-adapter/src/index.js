// @ts-check
/**
 * xdev-lane-adapter — an ahpd plugin: the host-side half of a cross-developer lane (the agent-to-host leg).
 *
 * It is not the transport and not the trust layer: the lane CLI and its lane library decide admission; this plugin binds only its own
 * host, consumes the receiver's verdicts at the seam, and makes admitted arrivals and pending gates visible to the resident agent and
 * its principal. It registers no tunnel kind (mesh transport as a tunnel kind is out), no channel, no method, no route.
 *
 * Grants (the operator's plugin entry must hold exactly these; see README "Grant set"): GRANTS below. An entry with no `grants` holds
 * none, and the plugin then delivers nothing (its one connection command is refused) — it still surfaces gates, which need no grant.
 */
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { join } from 'node:path';
import { Adapter, workspaceExists } from './adapter.js';

export const name = 'xdev-lane-adapter';
export const title = 'Cross-developer lane adapter';
export const defaults = { pollMs: 5000 };

/** Every grant this plugin's own connection uses. A test holds the manifest, the README and the peer's traffic to this list. */
export const GRANTS = Object.freeze(['chat:send']);

/** The AHP versions this plugin's connection offers (the protocol package's supported set at 1.1.0). */
export const PROTOCOL_VERSIONS = ['1.1.0', '1.0.0'];

/**
 * The real delivery port: one in-process AHP client connection (the plugin's own, `host.connect()`), used for exactly one command —
 * `dispatchAction` carrying `chat/turnStarted` on the resident chat, which the host gates as `chat:send`. Nothing is subscribed and
 * nothing else is sent. `record` (optional) observes every frame for the grant audit.
 * @param {() => import('@ahpd/sdk').PluginPeer} connect
 * @param {string} chat
 * @param {(frame: { method: string, params: any }) => void} [record]
 */
export function peerDelivery(connect, chat, record) {
  /** @type {import('@ahpd/sdk').PluginPeer | undefined} */
  let peer;
  let seq = 0;
  /** @type {Promise<unknown> | undefined} */
  let ready;
  const open = () => {
    if (!peer) {
      peer = connect();
      const params = { channel: 'ahp-root://', clientId: `${name}-${randomUUID()}`, protocolVersions: PROTOCOL_VERSIONS, clientInfo: { name, version: '0.1.0', title } };
      record?.({ method: 'initialize', params });
      ready = peer.request('initialize', params, 15_000);
    }
    return /** @type {Promise<unknown>} */ (ready);
  };
  return {
    /** @param {string} text */
    async deliver(text) {
      await open();
      seq += 1;
      const params = { channel: chat, clientSeq: seq, action: { type: 'chat/turnStarted', turnId: randomUUID(), startedAt: Date.now(), message: { text, origin: { kind: 'user' } } } };
      record?.({ method: 'dispatchAction', params });
      /** @type {import('@ahpd/sdk').PluginPeer} */ (peer).notify('dispatchAction', params);
    },
    close() { peer?.close(); peer = undefined; ready = undefined; },
  };
}

/** @param {unknown} v */
const str = (v) => (typeof v === 'string' && v.length > 0 ? v : undefined);

/**
 * @param {import('@ahpd/sdk').PluginHost} host
 * @param {Record<string, unknown>} options
 */
export function apply(host, options) {
  const workspace = str(options.workspace);
  const residentSession = str(options.residentSession);
  const residentChat = str(options.residentChat);
  if (!workspace || !residentSession || !residentChat) {
    host.problem('xdev-lane-adapter needs options.workspace, options.residentSession and options.residentChat; nothing is surfaced');
    return;
  }
  if (!workspaceExists(workspace)) host.problem(`xdev-lane-adapter: ${workspace} holds no lane workspace (xdev.json) yet`);
  const stateDir = str(options.stateDir) ?? join(host.configDir, 'xdev-lane-adapter', createHash('sha256').update(workspace).digest('hex').slice(0, 16));
  const pollMs = typeof options.pollMs === 'number' && options.pollMs >= 250 ? options.pollMs : defaults.pollMs;
  const delivery = peerDelivery(() => host.connect(), residentChat);
  const adapter = new Adapter({
    workspace, residentSession, residentChat, stateDir,
    ports: {
      deliver: (text) => delivery.deliver(text),
      alert: (a) => host.alert(a),
      clearAlert: (ref) => host.clearAlert(ref),
      log: (line) => host.log.warn(line),
    },
  });

  host.registerTool({
    definition: {
      name: 'xdev_gate_ask',
      title: 'Ask your principal about a cross-domain gate',
      description: 'Surfaces one pending cross-domain proposal (from a lane arrival) as a question to your principal on this chat, and records the answer on this side only. Posts nothing to the lane.',
      inputSchema: { type: 'object', properties: { proposal_id: { type: 'string', description: 'The proposal_id named in the arrival.' } }, required: ['proposal_id'] },
    },
    effects: { reads: true, writes: true },
    run: (input, at) => adapter.gateTool(input, at),
  });

  host.on('input_needed_set', (ev) => adapter.onInputNeededSet(ev));
  host.on('input_needed_removed', (ev) => adapter.onInputNeededRemoved(ev));

  /** @type {ReturnType<typeof setInterval> | undefined} */
  let timer;
  /** @type {import('node:fs').FSWatcher | undefined} */
  let watcher;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await adapter.tick(); } catch (e) { host.log.warn(`xdev-lane-adapter: tick failed: ${e instanceof Error ? e.message : String(e)}`); } finally { running = false; }
  };
  host.on('listening', () => {
    timer = setInterval(tick, pollMs);
    timer.unref?.();
    try { watcher = watch(join(workspace, 'private'), () => void tick()); } catch { /* the interval is the floor */ }
    void tick();
  });
  host.on('stopping', () => {
    if (timer) clearInterval(timer);
    watcher?.close();
    delivery.close();
  });
}
