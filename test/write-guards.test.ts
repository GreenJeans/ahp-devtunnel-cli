/** Module-level write-path guards: verify-timeout reporting,
 *  withWriteFlag lifecycle, ambiguous custom-agent abort, token file 0600. */
import { test } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdtempSync, statSync, writeFileSync, chmodSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import type { SessionState } from "@microsoft/agent-host-protocol";
import { createTunnelTransportFactory } from "../src/tunnel-transport.js";
import type { WriteGate } from "../src/capability.js";
import { CanaryError, dispatchPrompt, planPrompt, resolveAgentSelection } from "../src/prompt.js";
import { GateFilesError, flagContent, withWriteFlag } from "../src/gate-files.js";
import { loadTokens, saveTokens } from "../src/token-store.js";
import { Secret } from "../src/github-device-auth.js";
import type { ConnectTarget } from "../src/devtunnels-client.js";

const SESSION_URI = "ahp-session:/3702c2a9-1071-4730-b12e-249236646373";
const CHAT_URI = "ahp-chat:/c1";
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

/** Mock host that accepts dispatchAction but never echoes the action back,
 *  so the turn never lands in chat state (verify must time out). */
async function silentHost(customizations: unknown[] = []) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  const port = (wss.address() as { port: number }).port;
  const dispatched: unknown[] = [];
  const sessionState = { resource: SESSION_URI, provider: "copilot", title: "t", lifecycle: "ready", activeClients: [], chats: [{ resource: CHAT_URI, title: "Chat", status: 1, modifiedAt: "2026-12-02T16:35:22.996Z" }], defaultChat: CHAT_URI, customizations };
  const chatState = { resource: CHAT_URI, title: "Chat", turns: [] };
  wss.on("connection", (ws: WebSocket) => {
    ws.send(JSON.stringify({ userDataPath: "/u", endpoints: [{ type: "editor", pid: 42, instanceId: "i1", endpointKind: "tcp", endpointLabel: "127.0.0.1:1" }] }));
    ws.on("message", (data) => {
      const text = data.toString();
      const frame = JSON.parse(text) as { method?: string; id?: number; params?: { channel?: string } };
      if (!frame.method && text.includes("instanceId")) { ws.send(JSON.stringify({ ok: true, selected: { type: "editor", instanceId: "i1", role: "primary", lifecycle: "external" } })); return; }
      if (frame.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] } }));
      else if (frame.method === "subscribe") {
        const state = frame.params?.channel === SESSION_URI ? sessionState : chatState;
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { snapshot: { state, serverSeq: 1 } } }));
      } else if (frame.method === "dispatchAction") dispatched.push(frame.params); // swallowed: no echo
    });
  });
  const target: ConnectTarget = { tunnel: { tunnelId: "test-tunnel-1", clusterId: "usw2", name: "dev-box", protocolVersion: 6, hostConnectionCount: 1, ports: [31546] }, portUriFormat: "http://127.0.0.1:{port}/", connectToken: new Secret("connect-token-value") };
  return { wss, port, target, dispatched };
}

async function connect(port: number, target: ConnectTarget, gate: WriteGate): Promise<AhpClient> {
  const factory = createTunnelTransportFactory(async () => target, { agentHostPort: port, timeoutMs: 5000, writeGate: gate, flagPath: join(tmp("ahp-flag-"), ".disconnected") });
  const client = new AhpClient(await factory("dev-box", new AbortController().signal));
  client.connect();
  await client.initialize({ clientId: "test-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS, initialSubscriptions: ["ahp-root://"] });
  return client;
}

test("verify-timeout path: dispatch sent exactly once, verified=false when the turn never lands", async () => {
  const { wss, port, target, dispatched } = await silentHost();
  try {
    const gate: WriteGate = { enabled: true, channels: new Set<string>() };
    const client = await connect(port, target, gate);
    const planned = await planPrompt(client, { sessionUri: SESSION_URI, text: "x", turnId: "turn-timeout" });
    gate.channels.add(planned.plan.chatUri);
    const started = Date.now();
    const result = await dispatchPrompt(client, planned, 300);
    assert.equal(result.verified, false);
    assert.equal(result.turnId, "turn-timeout");
    assert.ok(Date.now() - started >= 250, "waited out the verify window");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(dispatched.length, 1, "write-ahead: exactly one dispatch, never retried");
    await planned.chatTracker.close(); await planned.sessionTracker.close();
    await client.shutdown();
  } finally { wss.close(); }
});

const agent = (name: string, uri: string, id?: string) => ({ type: "agent", name, uri, ...(id ? { id } : {}) });

test("ambiguous-agent abort: same name on two distinct uris throws CanaryError", () => {
  const state = { customizations: [agent("builder", "file:///a/builder.agent.md"), { type: "folder", children: [agent("builder", "file:///b/builder.agent.md")] }] } as unknown as SessionState;
  assert.throws(() => resolveAgentSelection(state, "builder"), (e: unknown) => e instanceof CanaryError && /ambiguous \(2 distinct uris\) — pass the full uri/.test(e.message));
  // Full uri disambiguates.
  assert.equal(resolveAgentSelection(state, "file:///b/builder.agent.md").selection.uri, "file:///b/builder.agent.md");
  // Same uri listed twice is not ambiguous.
  const dup = { customizations: [agent("builder", "file:///a/builder.agent.md"), agent("builder", "file:///a/builder.agent.md")] } as unknown as SessionState;
  assert.equal(resolveAgentSelection(dup, "builder").selection.uri, "file:///a/builder.agent.md");
});

test("ambiguous-agent abort: planPrompt aborts before any dispatch", async () => {
  const { wss, port, target, dispatched } = await silentHost([agent("builder", "file:///a/builder.agent.md"), agent("builder", "file:///b/builder.agent.md")]);
  try {
    const client = await connect(port, target, { enabled: true, channels: new Set<string>() });
    await assert.rejects(planPrompt(client, { sessionUri: SESSION_URI, text: "x", agent: "builder" }), /ambiguous/);
    assert.equal(dispatched.length, 0);
    await client.shutdown();
  } finally { wss.close(); }
});

test("withWriteFlag: flag up during fn, removed after", async () => {
  const dir = tmp("ahp-flag-");
  const inside = await withWriteFlag(dir, async () => existsSync(join(dir, ".write-enabled")));
  assert.equal(inside, true);
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
  assert.equal(existsSync(join(dir, ".write-sessions")), false, "spawn flag never touches the prompt allowlist");
});

test("withWriteFlag: fn throw still removes the flag", async () => {
  const dir = tmp("ahp-flag-");
  await assert.rejects(withWriteFlag(dir, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
});

test("withWriteFlag: refuses to stomp an existing live-pid flag and never runs fn", async () => {
  const dir = tmp("ahp-flag-");
  writeFileSync(join(dir, ".write-enabled"), flagContent("live-owner", process.pid));
  let ran = false;
  await assert.rejects(withWriteFlag(dir, async () => { ran = true; }), GateFilesError);
  assert.equal(ran, false);
  assert.equal(existsSync(join(dir, ".write-enabled")), true, "pre-existing flag untouched");
});

test("token-store: saved file is mode 0600, including over a pre-existing 0644 file", async () => {
  const dir = tmp("ahp-tok-");
  const path = join(dir, ".tokens.json");
  const token = { access: new Secret("a-token"), refresh: new Secret("r-token"), expiresAt: new Date("2030-01-01T00:00:00.000Z") };
  await saveTokens(path, token);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const p2 = join(dir, "existing.json");
  writeFileSync(p2, "{}"); chmodSync(p2, 0o644);
  await saveTokens(p2, token);
  assert.equal(statSync(p2).mode & 0o777, 0o600);
  const loaded = await loadTokens(p2);
  assert.equal(loaded?.access.reveal(), "a-token");
  assert.equal(loaded?.refresh?.reveal(), "r-token");
});
