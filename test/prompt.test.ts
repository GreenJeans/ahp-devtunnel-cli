import { test } from "node:test"; import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { createTunnelTransportFactory, TunnelTransport } from "../src/tunnel-transport.js";
import { assertAllowed, CapabilityDeniedError, loadWriteGate, type WriteGate } from "../src/capability.js";
import { buildTurnStartedAction, CanaryError, dispatchPrompt, planPrompt, sha256Hex } from "../src/prompt.js";
import { Secret } from "../src/github-device-auth.js";
import type { ConnectTarget } from "../src/devtunnels-client.js";

const SESSION_URI = "ahp-session:/3702c2a9-1071-4730-b12e-249236646373";
const CHAT_URI = "ahp-chat:/c1";
const TEXT = "Owner calls on flagged slots. Apply these.";

test("envelope + hash helpers", () => {
  const a = buildTurnStartedAction(TEXT, "turn-1", "2026-12-02T20:00:00.000Z");
  assert.deepEqual(a, { type: "chat/turnStarted", turnId: "turn-1", startedAt: "2026-12-02T20:00:00.000Z", message: { text: TEXT, origin: { kind: "user" } } });
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("write gate files: flag + session allowlist", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-gate-"));
  let loaded = loadWriteGate(dir);
  assert.equal(loaded.gate.enabled, false); assert.equal(loaded.sessionUris.size, 0);
  writeFileSync(join(dir, ".write-enabled"), "");
  writeFileSync(join(dir, ".write-sessions"), `# comment\n${SESSION_URI}\n\n`);
  loaded = loadWriteGate(dir);
  assert.equal(loaded.gate.enabled, true); assert.ok(loaded.sessionUris.has(SESSION_URI));
});

test("capability: dispatchAction denied by default, gated exactly", () => {
  const msg = (channel: string, type: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action: { type } } });
  assert.throws(() => assertAllowed(msg(CHAT_URI, "chat/turnStarted")), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(CHAT_URI, "chat/turnStarted"), { enabled: false, channels: new Set([CHAT_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg("ahp-chat:/other", "chat/turnStarted"), { enabled: true, channels: new Set([CHAT_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(CHAT_URI, "chat/delta"), { enabled: true, channels: new Set([CHAT_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed({ jsonrpc: "2.0", method: "createSession", params: {} }, { enabled: true, channels: new Set([CHAT_URI]) }), CapabilityDeniedError);
  assertAllowed(msg(CHAT_URI, "chat/turnStarted"), { enabled: true, channels: new Set([CHAT_URI]) });
  assertAllowed(JSON.stringify(msg(CHAT_URI, "chat/turnStarted")), { enabled: true, channels: new Set([CHAT_URI]) });
  assertAllowed({ jsonrpc: "2.0", method: "listSessions", params: {} });
});

async function mockHost(opts: { activeTurn?: boolean } = {}) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  const port = (wss.address() as { port: number }).port;
  const dispatched: { channel?: string; action?: { type?: string; turnId?: string; message?: { text?: string } } }[] = [];
  const sessionState = { resource: SESSION_URI, provider: "copilot", title: "Filling trust-boundary spec slots", lifecycle: "ready", activeClients: [], chats: [{ resource: CHAT_URI, title: "Chat", status: 1, modifiedAt: "2026-12-02T16:35:22.996Z" }], defaultChat: CHAT_URI };
  const chatState = { resource: CHAT_URI, title: "Chat", turns: [], ...(opts.activeTurn ? { activeTurn: { id: "busy-1", startedAt: "2026-12-02T19:00:00.000Z", message: { text: "x", origin: { kind: "user" } }, responseParts: [], usage: undefined } } : {}) };
  wss.on("connection", (ws: WebSocket) => {
    ws.send(JSON.stringify({ userDataPath: "/u", endpoints: [{ type: "editor", pid: 42, instanceId: "i1", endpointKind: "tcp", endpointLabel: "127.0.0.1:1" }] }));
    ws.on("message", (data) => {
      const text = data.toString();
      const frame = JSON.parse(text) as { method?: string; id?: number; params?: { channel?: string; action?: never } };
      if (!frame.method && text.includes("instanceId")) { ws.send(JSON.stringify({ ok: true, selected: { type: "editor", instanceId: "i1", role: "primary", lifecycle: "external" } })); return; }
      if (frame.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] } }));
      else if (frame.method === "subscribe") {
        const state = frame.params?.channel === SESSION_URI ? sessionState : chatState;
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { snapshot: { state, serverSeq: 1 } } }));
      } else if (frame.method === "dispatchAction") {
        const p = frame.params as unknown as { channel: string; action: { type: string; turnId: string; message: { text: string } } };
        dispatched.push(p);
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: p.channel, action: p.action, serverSeq: 2 } }));
      }
    });
  });
  const target: ConnectTarget = { tunnel: { tunnelId: "test-tunnel-1", clusterId: "usw2", name: "dev-box", protocolVersion: 6, hostConnectionCount: 1, ports: [31546] }, portUriFormat: "http://127.0.0.1:{port}/", connectToken: new Secret("connect-token-value") };
  return { wss, port, target, dispatched };
}

test("mock e2e: plan (dry-run) dispatches nothing; gated dispatch verifies", async () => {
  const { wss, port, target, dispatched } = await mockHost();
  try {
    const gate: WriteGate = { enabled: true, channels: new Set<string>() };
    const factory = createTunnelTransportFactory(async () => target, { agentHostPort: port, timeoutMs: 5000, writeGate: gate });
    const transport = await factory("dev-box", new AbortController().signal);
    const client = new AhpClient(transport);
    client.connect();
    await client.initialize({ clientId: "test-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const planned = await planPrompt(client, { sessionUri: SESSION_URI, text: TEXT, expectTitle: "Filling trust-boundary spec slots", turnId: "turn-9", startedAt: "2026-12-02T20:00:00.000Z" });
    assert.equal(planned.plan.chatUri, CHAT_URI);
    assert.equal(planned.plan.textSha256, sha256Hex(TEXT));
    assert.equal(dispatched.length, 0, "plan/dry-run must dispatch nothing");
    // Transport still denies until the canary-verified chat is added to the gate.
    assert.throws(() => transport.send({ jsonrpc: "2.0", method: "dispatchAction", params: { channel: CHAT_URI, clientSeq: 1, action: planned.plan.action } } as never), CapabilityDeniedError);
    gate.channels.add(planned.plan.chatUri);
    const result = await dispatchPrompt(client, planned, 5000);
    assert.equal(result.turnId, "turn-9"); assert.equal(result.verified, true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].channel, CHAT_URI);
    assert.equal(dispatched[0].action?.message?.text, TEXT);
    await planned.chatTracker.close(); await planned.sessionTracker.close();
    await client.shutdown();
  } finally { wss.close(); }
});

test("mock e2e: canary aborts on title mismatch and busy chat", async () => {
  for (const opts of [{}, { activeTurn: true }]) {
    const { wss, port, target, dispatched } = await mockHost(opts);
    try {
      const gate: WriteGate = { enabled: true, channels: new Set<string>() };
      const factory = createTunnelTransportFactory(async () => target, { agentHostPort: port, timeoutMs: 5000, writeGate: gate });
      const transport = await factory("dev-box", new AbortController().signal);
      const client = new AhpClient(transport);
      client.connect();
      await client.initialize({ clientId: "test-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS, initialSubscriptions: ["ahp-root://"] });
      await assert.rejects(
        planPrompt(client, { sessionUri: SESSION_URI, text: TEXT, expectTitle: opts.activeTurn ? "Filling trust-boundary spec slots" : "Wrong Title" }),
        CanaryError,
      );
      assert.equal(dispatched.length, 0);
      await client.shutdown();
    } finally { wss.close(); }
  }
});
