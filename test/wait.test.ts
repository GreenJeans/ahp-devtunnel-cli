import { test } from "node:test"; import assert from "node:assert/strict";
import { WebSocketServer, WebSocket } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { createTunnelTransportFactory } from "../src/tunnel-transport.js";
import { statusMatches, waitForSessionStatus } from "../src/wait.js";
import { Secret } from "../src/github-device-auth.js";
import type { ConnectTarget } from "../src/devtunnels-client.js";

const SESSION_URI = "ahp-session:/3702c2a9-1071-4730-b12e-249236646373";

test("statusMatches", () => {
  assert.equal(statusMatches("idle", "idle"), true);
  assert.equal(statusMatches("in_progress", "idle"), false);
  assert.equal(statusMatches("input_needed", "input-needed"), true);
  assert.equal(statusMatches("idle", "input-needed"), false);
  assert.equal(statusMatches("error", "any"), true);
  assert.equal(statusMatches("unknown", "any"), false);
});

async function mockHostWithStatus(status: number) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  const port = (wss.address() as { port: number }).port;
  const sessionState = { resource: SESSION_URI, provider: "copilot", title: "Wait test session", status, lifecycle: "ready", activeClients: [], chats: [], defaultChat: "ahp-chat:/c1" };
  wss.on("connection", (ws: WebSocket) => {
    ws.send(JSON.stringify({ userDataPath: "/u", endpoints: [{ type: "editor", pid: 42, instanceId: "i1", endpointKind: "tcp", endpointLabel: "127.0.0.1:1" }] }));
    ws.on("message", (data) => {
      const text = data.toString();
      const frame = JSON.parse(text) as { method?: string; id?: number };
      if (!frame.method && text.includes("instanceId")) { ws.send(JSON.stringify({ ok: true, selected: { type: "editor", instanceId: "i1", role: "primary", lifecycle: "external" } })); return; }
      if (frame.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] } }));
      else if (frame.method === "subscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { snapshot: { state: sessionState, serverSeq: 1 } } }));
      else if (frame.method === "unsubscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }));
    });
  });
  const target: ConnectTarget = { tunnel: { tunnelId: "test-tunnel-1", clusterId: "usw2", name: "dev-box", protocolVersion: 6, hostConnectionCount: 1, ports: [31546] }, portUriFormat: "http://127.0.0.1:{port}/", connectToken: new Secret("connect-token-value") };
  return { wss, port, target };
}

async function connect(port: number, target: ConnectTarget) {
  const factory = createTunnelTransportFactory(async () => target, { agentHostPort: port, timeoutMs: 5000 });
  const transport = await factory("dev-box", new AbortController().signal);
  const client = new AhpClient(transport);
  client.connect();
  await client.initialize({ clientId: "test-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS, initialSubscriptions: ["ahp-root://"] });
  return client;
}

test("wait: resolves immediately when snapshot already matches", async () => {
  const { wss, port, target } = await mockHostWithStatus(24); // InputNeeded
  try {
    const client = await connect(port, target);
    const r = await waitForSessionStatus(client, SESSION_URI, { until: "input-needed", timeoutMs: 5000, pollMs: 10 });
    assert.equal(r.reached, true); assert.equal(r.status, "input_needed"); assert.equal(r.title, "Wait test session");
    await client.shutdown();
  } finally { wss.close(); }
});

test("wait: times out with last known status", async () => {
  const { wss, port, target } = await mockHostWithStatus(8); // InProgress
  try {
    const client = await connect(port, target);
    const r = await waitForSessionStatus(client, SESSION_URI, { until: "idle", timeoutMs: 300, pollMs: 10 });
    assert.equal(r.reached, false); assert.equal(r.status, "in_progress");
    await client.shutdown();
  } finally { wss.close(); }
});
