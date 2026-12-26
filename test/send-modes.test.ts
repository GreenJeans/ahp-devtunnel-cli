import { test } from "node:test"; import assert from "node:assert/strict";
import { WebSocketServer, WebSocket } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { createTunnelTransportFactory, type TunnelTransport } from "../src/tunnel-transport.js";
import { WRITE_ACTION_TYPES, assertAllowed, CapabilityDeniedError, type WriteGate } from "../src/capability.js";
import { buildPendingMessageSetAction, buildTurnCancelledAction, CanaryError, dispatchPrompt, isSendMode, modeGateReason, planPrompt, type SendMode } from "../src/prompt.js";
import { Secret } from "../src/github-device-auth.js";
import type { ConnectTarget } from "../src/devtunnels-client.js";

// ---- builders ----

test("pendingMessageSet builder: queued", () => {
  const a = buildPendingMessageSetAction("queued", "p1", "hello");
  assert.deepEqual(a, { type: "chat/pendingMessageSet", kind: "queued", id: "p1", message: { text: "hello", origin: { kind: "user" } } });
});

test("pendingMessageSet builder: steering with model + agent", () => {
  const a = buildPendingMessageSetAction("steering", "p2", "hi", undefined, { id: "m1" }, { uri: "file:///a" });
  assert.equal(a.kind, "steering");
  assert.deepEqual(a.message.model, { id: "m1" });
  assert.deepEqual(a.message.agent, { uri: "file:///a" });
  assert.equal("attachments" in a.message, false, "empty attachments are omitted");
});

test("turnCancelled builder", () => {
  assert.deepEqual(buildTurnCancelledAction("t1", 1234), { type: "chat/turnCancelled", turnId: "t1", duration: 1234 });
});

// ---- mode gating ----

test("isSendMode accepts exactly the four modes", () => {
  for (const m of ["immediate", "queue", "steer", "stop-and-send"]) assert.ok(isSendMode(m));
  for (const m of ["", "Queue", "stop", undefined, 1]) assert.equal(isSendMode(m), false);
});

test("modeGateReason: immediate requires idle", () => {
  assert.equal(modeGateReason("immediate", false), undefined);
  assert.match(modeGateReason("immediate", true)!, /turn in flight/);
});

test("modeGateReason: queue/steer allow either state", () => {
  for (const m of ["queue", "steer"] as const) {
    assert.equal(modeGateReason(m, true), undefined);
    assert.equal(modeGateReason(m, false), undefined);
  }
});

test("modeGateReason: stop-and-send requires a turn in flight", () => {
  assert.equal(modeGateReason("stop-and-send", true), undefined);
  assert.match(modeGateReason("stop-and-send", false)!, /needs a turn in flight/);
});

// ---- capability allow/deny ----

const dispatchMsg = (channel: string, type: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action: { type } } });

test("WRITE tier allows exactly the send, archive, gate-answer, toggle, publish, queue, and resume action types under gate", () => {
  assert.deepEqual([...WRITE_ACTION_TYPES].sort(), ["chat/draftChanged", "chat/inputCompleted", "chat/pendingMessageRemoved", "chat/pendingMessageSet", "chat/queuedMessagesReordered", "chat/toolCallConfirmed", "chat/turnCancelled", "chat/turnResume", "chat/turnStarted", "session/activeClientSet", "session/customizationToggled", "session/isArchivedChanged", "session/isReadChanged", "session/titleChanged"]);
  const gate: WriteGate = { enabled: true, channels: new Set(["ahp-chat:/c1"]) };
  for (const type of WRITE_ACTION_TYPES) assert.doesNotThrow(() => assertAllowed(dispatchMsg("ahp-chat:/c1", type), gate));
});

test("WRITE tier still denies unknown action types and ungated writes", () => {
  const gate: WriteGate = { enabled: true, channels: new Set(["ahp-chat:/c1"]) };
  assert.throws(() => assertAllowed(dispatchMsg("ahp-chat:/c1", "chat/turnCompleted"), gate), CapabilityDeniedError);
  // chat/isReadChanged (the chat-channel read mark) stays denied; only
  // session/isReadChanged is gated, by mark-read.
  assert.throws(() => assertAllowed(dispatchMsg("ahp-chat:/c1", "chat/isReadChanged"), gate), CapabilityDeniedError);
  // chat/queuedMessagesReordered was denied before reorder landed; the reorder
  // verb admitted it to the WRITE tier (gate + exact channel still apply).
  assert.doesNotThrow(() => assertAllowed(dispatchMsg("ahp-chat:/c1", "chat/queuedMessagesReordered"), gate));
  assert.throws(() => assertAllowed(dispatchMsg("ahp-chat:/c1", "chat/queuedMessagesReordered")), CapabilityDeniedError);
  for (const type of ["chat/pendingMessageSet", "chat/turnCancelled"]) {
    assert.throws(() => assertAllowed(dispatchMsg("ahp-chat:/c1", type)), CapabilityDeniedError);
    assert.throws(() => assertAllowed(dispatchMsg("ahp-chat:/c1", type), { enabled: false, channels: new Set(["ahp-chat:/c1"]) }), CapabilityDeniedError);
    assert.throws(() => assertAllowed(dispatchMsg("ahp-chat:/other", type), gate), CapabilityDeniedError);
  }
});

// ---- mock host: plan + dispatch per mode ----

const SESSION_URI = "ahp-session:/3702c2a9-1071-4730-b12e-249236646373";
const CHAT_URI = "ahp-chat:/c1";
const TEXT = "Follow-up instruction.";
const BUSY_TURN = "busy-1";

interface Dispatched { channel: string; action: { type: string; turnId?: string; id?: string; kind?: string; message?: { text?: string } } }

/** Mock AHP host. Echoes dispatched actions back as server actions (so the
 *  client's chatReducer applies them) unless `ignoreCancel` drops the
 *  turnCancelled echo — simulating a cancel that never clears. */
async function mockHost(opts: { activeTurn?: boolean; ignoreCancel?: boolean } = {}) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  const port = (wss.address() as { port: number }).port;
  const dispatched: Dispatched[] = [];
  let serverSeq = 1;
  const sessionState = { resource: SESSION_URI, provider: "copilot", title: "Busy session", lifecycle: "ready", activeClients: [], chats: [{ resource: CHAT_URI, title: "Chat", status: 1, modifiedAt: "2026-12-04T16:00:00.000Z" }], defaultChat: CHAT_URI };
  const chatState = { resource: CHAT_URI, title: "Chat", turns: [], ...(opts.activeTurn ? { activeTurn: { id: BUSY_TURN, startedAt: new Date(Date.now() - 5000).toISOString(), message: { text: "long task", origin: { kind: "user" } }, responseParts: [], usage: undefined } } : {}) };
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
      } else if (frame.method === "dispatchAction") {
        const p = frame.params as unknown as Dispatched;
        dispatched.push(p);
        if (opts.ignoreCancel && p.action.type === "chat/turnCancelled") return;
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: p.channel, action: p.action, serverSeq: ++serverSeq } }));
      }
    });
  });
  const target: ConnectTarget = { tunnel: { tunnelId: "test-tunnel-1", clusterId: "usw2", name: "dev-box", protocolVersion: 6, hostConnectionCount: 1, ports: [31546] }, portUriFormat: "http://127.0.0.1:{port}/", connectToken: new Secret("connect-token-value") };
  return { wss, port, target, dispatched };
}

async function withClient(opts: { activeTurn?: boolean; ignoreCancel?: boolean }, fn: (ctx: { client: AhpClient; gate: WriteGate; dispatched: Dispatched[]; transport: TunnelTransport }) => Promise<void>) {
  const { wss, port, target, dispatched } = await mockHost(opts);
  const gate: WriteGate = { enabled: true, channels: new Set<string>() };
  const factory = createTunnelTransportFactory(async () => target, { agentHostPort: port, timeoutMs: 5000, writeGate: gate });
  const transport = await factory("dev-box", new AbortController().signal) as TunnelTransport;
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({ clientId: "test-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS, initialSubscriptions: ["ahp-root://"] });
    await fn({ client, gate, dispatched, transport });
  } finally {
    await client.shutdown().catch(() => {});
    wss.close();
  }
}

test("mock e2e: default mode is immediate and still aborts on a busy chat", async () => {
  await withClient({ activeTurn: true }, async ({ client, dispatched }) => {
    await assert.rejects(planPrompt(client, { sessionUri: SESSION_URI, text: TEXT }), (e: unknown) => e instanceof CanaryError && /turn in flight/.test(e.message));
    assert.equal(dispatched.length, 0);
  });
});

test("mock e2e: stop-and-send aborts on an idle chat", async () => {
  await withClient({}, async ({ client, dispatched }) => {
    await assert.rejects(planPrompt(client, { sessionUri: SESSION_URI, text: TEXT, mode: "stop-and-send" }), (e: unknown) => e instanceof CanaryError && /needs a turn in flight/.test(e.message));
    assert.equal(dispatched.length, 0);
  });
});

for (const [mode, kind] of [["queue", "queued"], ["steer", "steering"]] as const) {
  test(`mock e2e: ${mode} on a busy chat plans a pending id, dispatches pendingMessageSet, verifies`, async () => {
    await withClient({ activeTurn: true }, async ({ client, gate, dispatched }) => {
      const planned = await planPrompt(client, { sessionUri: SESSION_URI, text: TEXT, mode });
      assert.equal(planned.plan.mode, mode);
      assert.ok(planned.plan.pendingId);
      assert.equal(planned.plan.cancelTurnId, undefined);
      assert.equal(planned.plan.action.type, "chat/pendingMessageSet");
      assert.equal(dispatched.length, 0, "plan dispatches nothing");
      gate.channels.add(planned.plan.chatUri);
      const result = await dispatchPrompt(client, planned, 3000);
      assert.equal(result.sent, true); assert.equal(result.verified, true);
      assert.equal(result.turnId, planned.plan.pendingId);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].action.type, "chat/pendingMessageSet");
      assert.equal(dispatched[0].action.kind, kind);
      assert.equal(dispatched[0].action.id, planned.plan.pendingId);
      assert.equal(dispatched[0].action.message?.text, TEXT);
      await planned.chatTracker.close(); await planned.sessionTracker.close();
    });
  });
}

test("mock e2e: queue on an idle chat is allowed (host may consume immediately)", async () => {
  await withClient({}, async ({ client, dispatched }) => {
    const planned = await planPrompt(client, { sessionUri: SESSION_URI, text: TEXT, mode: "queue" });
    assert.equal(planned.plan.mode, "queue");
    assert.equal(dispatched.length, 0);
    await planned.chatTracker.close(); await planned.sessionTracker.close();
  });
});

test("mock e2e: stop-and-send cancels the active turn, waits for clear, then sends", async () => {
  await withClient({ activeTurn: true }, async ({ client, gate, dispatched }) => {
    const planned = await planPrompt(client, { sessionUri: SESSION_URI, text: TEXT, mode: "stop-and-send", turnId: "turn-new" });
    assert.equal(planned.plan.cancelTurnId, BUSY_TURN);
    assert.ok((planned.plan.cancelDurationMs ?? 0) >= 4000, "duration derives from activeTurn.startedAt");
    assert.equal(planned.plan.action.type, "chat/turnStarted");
    gate.channels.add(planned.plan.chatUri);
    const result = await dispatchPrompt(client, planned, 3000);
    assert.deepEqual(dispatched.map((d) => d.action.type), ["chat/turnCancelled", "chat/turnStarted"]);
    assert.equal(dispatched[0].action.turnId, BUSY_TURN);
    assert.equal(result.cancelledTurnId, BUSY_TURN); assert.equal(result.cancelCleared, true);
    assert.equal(result.sent, true); assert.equal(result.verified, true); assert.equal(result.turnId, "turn-new");
    await planned.chatTracker.close(); await planned.sessionTracker.close();
  });
});

test("mock e2e: stop-and-send does NOT send when the cancel never clears", async () => {
  await withClient({ activeTurn: true, ignoreCancel: true }, async ({ client, gate, dispatched }) => {
    const planned = await planPrompt(client, { sessionUri: SESSION_URI, text: TEXT, mode: "stop-and-send" });
    gate.channels.add(planned.plan.chatUri);
    const result = await dispatchPrompt(client, planned, 300);
    assert.equal(result.sent, false); assert.equal(result.verified, false); assert.equal(result.cancelCleared, false);
    assert.equal(result.clientSeq, -1);
    assert.deepEqual(dispatched.map((d) => d.action.type), ["chat/turnCancelled"], "only the cancel went out");
    await planned.chatTracker.close(); await planned.sessionTracker.close();
  });
});

test("mock e2e: mode-specific writes are refused by the transport until the chat is gated", async () => {
  await withClient({ activeTurn: true }, async ({ client, gate, dispatched, transport }) => {
    for (const mode of ["queue", "steer", "stop-and-send"] satisfies SendMode[]) {
      const planned = await planPrompt(client, { sessionUri: SESSION_URI, text: TEXT, mode });
      const actions = mode === "stop-and-send" ? [buildTurnCancelledAction(planned.plan.cancelTurnId!, 0), planned.plan.action] : [planned.plan.action];
      for (const action of actions) {
        assert.throws(() => transport.send({ jsonrpc: "2.0", method: "dispatchAction", params: { channel: CHAT_URI, clientSeq: 1, action } } as never), CapabilityDeniedError);
      }
      await planned.chatTracker.close(); await planned.sessionTracker.close();
    }
    assert.equal(gate.channels.size, 0);
    assert.equal(dispatched.length, 0, "nothing reached the host");
  });
});
