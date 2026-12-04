import { test } from "node:test"; import assert from "node:assert/strict";
import { WebSocketServer, WebSocket } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { createTunnelTransportFactory, TunnelTransport } from "../src/tunnel-transport.js";
import { CapabilityDeniedError } from "../src/capability.js";
import { Secret } from "../src/github-device-auth.js";
import { mapSession } from "../src/map-session.js";
import type { ConnectTarget } from "../src/devtunnels-client.js";

const CANNED = [
  { resource: "ahp-session:/s1", provider: "claude", title: "Canned One", status: 24, createdAt: "2026-10-20T09:00:00.000Z", modifiedAt: "2026-10-20T10:00:00.000Z", workingDirectories: ["file:///work/a"] },
  { resource: "ahp-session:/s2", provider: "copilotcli", title: "Canned Two", status: 1, createdAt: "2026-10-20T09:00:00.000Z", modifiedAt: "2026-10-20T11:00:00.000Z" },
];
test("end-to-end mock: gateway select -> AhpClient initialize/listSessions through tunnel transport", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  const port = (wss.address() as { port: number }).port;
  const seenAuth: (string | string[] | undefined)[] = []; const seenPaths: string[] = []; const seenFrames: string[] = [];
  wss.on("connection", (ws: WebSocket, req) => {
    seenAuth.push(req.headers["x-tunnel-authorization"]); seenPaths.push(req.url ?? "");
    ws.send(JSON.stringify({ userDataPath: "/u", endpoints: [{ type: "editor", pid: 42, instanceId: "i1", endpointKind: "tcp", endpointLabel: "127.0.0.1:1" }] }));
    ws.on("message", (data) => {
      const text = data.toString(); seenFrames.push(text);
      const frame = JSON.parse(text) as { method?: string; id?: number; params?: unknown };
      if (!frame.method && text.includes("instanceId")) { ws.send(JSON.stringify({ ok: true, selected: { type: "editor", instanceId: "i1", role: "primary", lifecycle: "external" } })); return; }
      if (frame.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] } }));
      else if (frame.method === "listSessions") ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { items: CANNED } }));
    });
  });
  try {
    const target: ConnectTarget = { tunnel: { tunnelId: "test-tunnel-1", clusterId: "usw2", name: "dev-box", protocolVersion: 6, hostConnectionCount: 1, ports: [31546] }, portUriFormat: "http://127.0.0.1:{port}/", connectToken: new Secret("connect-token-value") };
    const factory = createTunnelTransportFactory(async () => target, { agentHostPort: port, timeoutMs: 5000 });
    const transport = await factory("dev-box", new AbortController().signal);
    const client = new AhpClient(transport);
    client.connect();
    const init = await client.initialize({ clientId: "test-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS, initialSubscriptions: ["ahp-root://"] });
    assert.equal((init as { protocolVersion: string }).protocolVersion, "1.0.0");
    const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100 } as never);
    const items = (page as { items: typeof CANNED }).items;
    assert.equal(items.length, 2);
    const mapped = items.map((s) => mapSession({ tunnelId: "test-tunnel-1", name: "dev-box" }, s as never));
    assert.equal(mapped[0].ahp_status, "input_needed"); assert.equal(mapped[1].ahp_status, "idle");
    assert.equal(mapped[0].externalKey, "test-tunnel-1::ahp-session:/s1");
    await client.shutdown();
    assert.equal(seenPaths[0], "/agent-host/select");
    assert.equal(seenAuth[0], "tunnel connect-token-value");
    assert.ok(seenFrames.some((f) => f === JSON.stringify({ instanceId: "i1" })));
    assert.ok(!seenFrames.some((f) => f.includes("newDedicated")), "must never send newDedicated");
  } finally { wss.close(); }
});
test("READ allowlist: write methods refused before bytes hit the socket", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  const port = (wss.address() as { port: number }).port;
  const received: string[] = [];
  wss.on("connection", (ws: WebSocket) => ws.on("message", (d) => received.push(d.toString())));
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((res, rej) => { ws.once("open", res); ws.once("error", rej); });
  try {
    const t = new TunnelTransport(ws);
    for (const m of ["dispatchAction", "createSession", "disposeSession", "createChat", "resourceWrite", "authenticate"]) {
      assert.throws(() => t.send({ jsonrpc: "2.0", id: 1, method: m, params: {} } as never), CapabilityDeniedError, m);
    }
    assert.throws(() => t.send(JSON.stringify({ jsonrpc: "2.0", method: "dispatchAction", params: {} })), CapabilityDeniedError);
    t.send({ jsonrpc: "2.0", id: 2, method: "listSessions", params: { channel: "ahp-root://" } } as never);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(received.length, 1); assert.match(received[0], /listSessions/);
    await t.close();
  } finally { wss.close(); }
});
