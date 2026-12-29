import { test, type TestContext } from "node:test"; import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path"; import { fileURLToPath } from "node:url";
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import { RpcError, type AhpClient } from "@microsoft/agent-host-protocol/client";
import { mintArchiveTicket } from "../src/archive.js";
import { mintCancelTicket } from "../src/cancel.js";
import { buildSendTicketEnvelope, sendTicketPreimage } from "../src/envelope.js";
import { mintFilesTicket } from "../src/files.js";
import { McpCore } from "../src/mcp/core.js";
import { McpContext, type HostConnection } from "../src/mcp/context.js";
import { buildTools } from "../src/mcp/tools.js";
import { loadBundle, mintPublishTicket } from "../src/publish.js";
import { sha256Hex } from "../src/prompt.js";
import { envelopeSpendCount, mintStandingEnvelope } from "../src/standing-envelope.js";
import { mintTicket, verifyTicket } from "../src/tickets.js";
import { mintDisposeTicket } from "../src/dispose.js";

const SCOPE = "ws://127.0.0.1:19331";
const SESSION = "ahp-session:/11111111-1111-4111-8111-111111111111";
const CHAT = "ahp-chat:/c1";
type AnyRec = Record<string, any>;

class FakeHost {
  root: AnyRec = { agents: [{ provider: "scripted", displayName: "Scripted", models: [{ id: "model-a", name: "Model A" }], customizations: [] }], activeSessions: [] };
  sessions = new Map<string, AnyRec>();
  chats = new Map<string, AnyRec>();
  files = new Map<string, { type: string; data?: Buffer }>([
    ["file:///ws", { type: "directory" }],
    ["file:///ws/hello.txt", { type: "file", data: Buffer.from("hello\n") }],
  ]);
  dispatched: { channel: string; action: AnyRec }[] = [];
  requests: { method: string; params: AnyRec }[] = [];
  handlers: any = null;
  rejectNextDispatch: string | undefined;
  refuseDispose: RpcError | undefined;
  completeTurns = true;
  /** createSession succeeds, but the record loses its workingDirectories. */
  dropFolders = false;
  /** Action type the host receives and never acts on, and what runs once
   *  the sender has begun waiting for it. */
  ignore: { type: string; then: () => void } | undefined;
  /** Runs after a dispatch is applied and before its echo goes out. */
  beforeEcho: (() => Promise<void>) | undefined;
  private seq = 0;
  private subs = new Map<string, Set<{ queue: unknown[]; wake?: () => void; closed: boolean }>>();

  constructor() {
    this.sessions.set(SESSION, this.sessionState(SESSION, "Existing", CHAT));
    this.chats.set(CHAT, this.chatState(CHAT));
  }
  sessionState(uri: string, title: string, chat?: string): AnyRec {
    return { resource: uri, provider: "scripted", title, status: 1, lifecycle: "ready", activeClients: [], chats: chat ? [{ resource: chat }] : [], ...(chat ? { defaultChat: chat } : {}), customizations: [], inputNeeded: [] };
  }
  chatState(uri: string): AnyRec { return { resource: uri, title: "Chat", turns: [], queuedMessages: [] }; }
  stateOf(uri: string): AnyRec | undefined {
    if (uri === "ahp-root://") return this.root;
    if (uri === "ahp-automations://") return { entries: [] };
    return this.sessions.get(uri) ?? this.chats.get(uri);
  }
  push(channel: string, action: AnyRec, rejectionReason?: string, clientSeq?: number) {
    const ev = { type: "action", params: { channel, action, serverSeq: ++this.seq, ...(rejectionReason ? { rejectionReason, origin: { clientId: "mcp-test-client", clientSeq } } : {}) } };
    for (const sub of this.subs.get(channel) ?? []) { sub.queue.push(ev); sub.wake?.(); }
  }
  apply(channel: string, action: AnyRec) {
    const st = this.stateOf(channel);
    if (!st) return;
    try {
      const next = channel.startsWith("ahp-session:") ? sessionReducer(st as never, action as never) : channel.startsWith("ahp-chat:") ? chatReducer(st as never, action as never) : st;
      if (this.sessions.has(channel)) this.sessions.set(channel, next as AnyRec);
      if (this.chats.has(channel)) this.chats.set(channel, next as AnyRec);
    } catch { /* canned states are intentionally partial */ }
  }
  client(): AhpClient {
    const host = this;
    const client = {
      async subscribe(uri: string) {
        const state = host.stateOf(uri);
        const sub = { queue: [] as unknown[], wake: undefined as (() => void) | undefined, closed: false };
        if (!host.subs.has(uri)) host.subs.set(uri, new Set());
        host.subs.get(uri)!.add(sub);
        const subscription = {
          async *[Symbol.asyncIterator]() {
            while (!sub.closed) {
              if (sub.queue.length) { yield sub.queue.shift(); continue; }
              await new Promise<void>((r) => { sub.wake = r; });
            }
          },
        };
        return { result: { snapshot: state ? { state: structuredClone(state), serverSeq: 1 } : undefined }, subscription };
      },
      async unsubscribe(uri: string) {
        for (const sub of host.subs.get(uri) ?? []) { sub.closed = true; sub.wake?.(); }
        host.subs.delete(uri);
      },
      dispatch(channel: string, action: AnyRec) {
        const clientSeq = ++host.seq;
        host.dispatched.push({ channel, action });
        const ignore = host.ignore;
        if (ignore && ignore.type === action.type) { setImmediate(ignore.then); return { clientSeq }; }
        if (host.rejectNextDispatch) {
          const reason = host.rejectNextDispatch; host.rejectNextDispatch = undefined;
          setTimeout(() => host.push(channel, action, reason, clientSeq), 1);
          return { clientSeq };
        }
        host.apply(channel, action);
        if (host.beforeEcho) void host.beforeEcho().then(() => host.push(channel, action));
        else setTimeout(() => host.push(channel, action), 1);
        if (action.type === "chat/turnStarted" && host.completeTurns) {
          setTimeout(() => {
            const chat = host.chats.get(channel)!;
            const turn = { id: action.turnId, startedAt: action.startedAt, duration: 10, state: "complete", message: action.message, responseParts: [{ kind: "markdown", content: "scripted reply" }] };
            chat.turns = [...(chat.turns ?? []).filter((t: AnyRec) => t.id !== action.turnId), turn];
            delete chat.activeTurn;
            host.push(channel, { type: "chat/turnCompleted", turnId: action.turnId, duration: 10 });
          }, 15);
        }
        if (action.type === "session/activeClientSet") {
          const pub = action.activeClient.customizations[0];
          const expanded = [{ id: "plug-pub", type: "plugin", uri: pub.uri, name: pub.name, nonce: pub.nonce, enablement: [{ kind: "global", enabled: true }], children: [{ id: "skill-pub", type: "skill", uri: `${pub.uri}/skills/surveyor`, name: "surveyor" }] }];
          setTimeout(() => { const s = host.sessions.get(channel)!; s.customizations = expanded; host.push(channel, { type: "session/customizationsChanged", customizations: expanded }); }, 5);
        }
        return { clientSeq };
      },
      async request(method: string, params: AnyRec) {
        host.requests.push({ method, params });
        switch (method) {
          case "listSessions": return { items: [...host.sessions.values()].map((s) => ({ resource: s.resource, provider: s.provider, title: s.title, status: s.status, modifiedAt: "2026-12-21T00:00:00.000Z" })) };
          case "createSession": host.sessions.set(params.channel, { ...host.sessionState(params.channel, "Created"), ...(params.workingDirectories && !host.dropFolders ? { workingDirectories: params.workingDirectories } : {}) }); return null;
          case "createChat": {
            host.chats.set(params.chat, host.chatState(params.chat));
            const s = host.sessions.get(params.channel)!; s.chats = [{ resource: params.chat }]; s.defaultChat = params.chat;
            return null;
          }
          case "disposeSession": if (host.refuseDispose) throw host.refuseDispose; host.sessions.delete(params.channel); return null;
          case "disposeChat": {
            host.chats.delete(params.channel);
            for (const s of host.sessions.values()) { s.chats = (s.chats ?? []).filter((c: AnyRec) => c.resource !== params.channel); if (s.defaultChat === params.channel) delete s.defaultChat; }
            return null;
          }
          case "listAutomationTriggerDefinitions": return { items: [] };
          case "fetchAutomationRuns": return null;
          case "resolveSessionConfig": return { provider: params.provider ?? "scripted", config: params.config ?? {}, schema: { properties: {} } };
          case "sessionConfigCompletions": return { items: [] };
          case "resourceList": {
            const uri = String(params.uri).replace(/\/$/, "");
            const entries = [...host.files.entries()].filter(([u]) => u.startsWith(`${uri}/`) && !u.slice(uri.length + 1).includes("/")).map(([u, f]) => ({ name: u.slice(uri.length + 1), type: f.type, uri: u, size: f.data?.length }));
            return { entries };
          }
          case "resourceResolve": {
            const f = host.files.get(params.uri);
            if (!f) throw new RpcError(-32008, `not found: ${params.uri}`);
            return { uri: params.uri, type: f.type, size: f.data?.length ?? 0, mtime: "2026-12-21T00:00:00.000Z", etag: `W/"${f.data?.length ?? 0}-1"` };
          }
          case "resourceRead": {
            const f = host.files.get(params.uri);
            if (!f?.data) throw new RpcError(-32008, `not found: ${params.uri}`);
            return { data: f.data.toString("base64"), encoding: "base64", contentType: "text/plain", size: f.data.length };
          }
          case "resourceWrite": host.files.set(params.uri, { type: "file", data: Buffer.from(params.data, "base64") }); return null;
          case "resourceMkdir": host.files.set(params.uri, { type: "directory" }); return null;
          case "resourceMove": case "resourceCopy": {
            const f = host.files.get(params.source); if (!f) throw new RpcError(-32008, "source missing");
            host.files.set(params.destination, f); if (method === "resourceMove") host.files.delete(params.source); return null;
          }
          case "resourceDelete": host.files.delete(params.uri); return null;
          default: throw new Error(`unexpected request ${method}`);
        }
      },
      setResourceRequestHandlers(h: unknown) { host.handlers = h; },
    };
    return client as unknown as AhpClient;
  }
}

function harness(opts: { policyActive?: boolean; writeFiles?: boolean; allow?: string[]; pollMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahp-h1-mcp-"));
  if (opts.writeFiles !== false) writeFileSync(join(dir, ".write-enabled"), "", { mode: 0o600 });
  writeFileSync(join(dir, ".write-sessions"), (opts.allow ?? [SESSION]).join("\n") + "\n", { mode: 0o600 });
  const host = new FakeHost();
  const ctx = new McpContext({
    seat: "seat-test", stateDir: dir, policyActive: opts.policyActive ?? false, lifecyclePollMs: opts.pollMs ?? 10,
    warn: () => {},
    hosts: [{
      name: "fake", scope: SCOPE,
      connect: async (gate): Promise<HostConnection> => ({
        client: host.client(), clientId: "mcp-test-client", label: SCOPE, tunnelId: "", scope: SCOPE, gate,
        close: async () => {},
      }),
    }],
  });
  const sent: AnyRec[] = [];
  const core = new McpCore(buildTools(ctx), { name: "test", version: "0" }, (m) => sent.push(m));
  let id = 0;
  async function call(name: string, args: AnyRec = {}, meta?: AnyRec, waitMs = 5000): Promise<AnyRec> {
    const myId = ++id;
    core.handle({ jsonrpc: "2.0", id: myId, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
    for (const until = Date.now() + waitMs; Date.now() < until;) {
      const r = sent.find((m) => m.id === myId);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 5));
    }
    throw new Error(`tool ${name} did not answer`);
  }
  const log = () => existsSync(join(dir, ".action-log.jsonl")) ? readFileSync(join(dir, ".action-log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const lifecycle = () => existsSync(join(dir, ".mcp-lifecycle.jsonl")) ? readFileSync(join(dir, ".mcp-lifecycle.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { dir, host, ctx, core, sent, call, log, lifecycle, cleanup: async () => { await ctx.closeAll(); rmSync(dir, { recursive: true, force: true }); } };
}
const structured = (r: AnyRec) => r.result.structuredContent;
const isError = (r: AnyRec) => r.result.isError === true;

test("tool table: exact slice-1 surface, forbidden tools absent, #414 vocabulary absent", async () => {
  const h = harness();
  try {
    const tools = buildTools(h.ctx);
    assert.deepEqual(tools.map((t) => t.name), [
      "list_sessions", "show_session", "list_agents", "session_history", "show_changes", "customizations", "export_session", "wait_for_attention", "list_automations", "fetch_automation_runs", "spawn_preflight", "files_list", "files_resolve", "files_read",
      "send_turn", "queue_turn", "unqueue", "cancel_turn", "answer_question", "set_draft", "mark_read",
      "new_session", "archive_session", "dispose_session", "dispose_chat", "toggle_customization", "reorder_queue", "publish_bundle",
      "files_write", "files_mkdir", "files_move", "files_copy", "files_delete",
    ]);
    const names = tools.map((t) => t.name).join(" ");
    for (const forbidden of ["mint", "dry_run", "confirm_tool", "tool_call", "changeset", "set_title", "terminal", "create_automation", "run_automation", "update_automation", "delete_automation", "config_changed"]) {
      assert.ok(!names.includes(forbidden), `forbidden tool fragment present: ${forbidden}`);
    }
    const table = JSON.stringify(h.core.toolTable());
    for (const vocab of ["D1", "D2", "D3", "A2A", "axis", "manifest"]) {
      assert.ok(!new RegExp(`\\b${vocab}\\b`, "i").test(table), `#414 vocabulary in tool table: ${vocab}`);
    }
    // H2 contract change (recorded in the H2 DONE): the envelopable
    // tools take a ticket OR a standing envelope (anyOf; ticket leaves
    // `required`); the never-enveloped tools still require a ticket.
    const ENVELOPABLE = new Set(["send_turn", "queue_turn", "unqueue", "cancel_turn", "answer_question", "set_draft", "mark_read", "archive_session", "publish_bundle", "toggle_customization", "reorder_queue", "files_write", "files_mkdir", "files_move", "files_copy"]);
    for (const t of tools.filter((x) => x.write)) {
      if (ENVELOPABLE.has(t.name)) {
        assert.ok(Array.isArray(t.inputSchema.anyOf), `${t.name} must accept ticket-or-envelope`);
        assert.deepEqual((t.inputSchema.anyOf as AnyRec[]).map((x) => x.required), [["ticket"], ["envelope"]], `${t.name} anyOf must be ticket|envelope`);
        assert.ok((t.inputSchema.properties as AnyRec).envelope, `${t.name} must carry the envelope property`);
      } else {
        assert.ok((t.inputSchema.required as string[]).includes("ticket"), `${t.name} must require ticket`);
      }
    }
  } finally { await h.cleanup(); }
});

test("no-mint structural property: src/mcp has no mint import or call", () => {
  const dir = fileURLToPath(new URL("../src/mcp/", import.meta.url));
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const text = readFileSync(join(dir, f), "utf8");
    assert.ok(!/from\s+["'][^"']*tickets\.js["'][^;]*\bmint/i.test(text), `${f} imports a mint function`);
    assert.ok(!/\bmint[A-Z]\w*\s*\(/.test(text), `${f} calls a mint function`);
    assert.ok(!/\bmintTicket\s*\(/.test(text), `${f} calls mintTicket`);
  }
});

test("protocol core: initialize, ping, tools/list, unknown method/tool, cancelled notification", async () => {
  const h = harness();
  try {
    h.core.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    h.core.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
    h.core.handle({ jsonrpc: "2.0", id: 2, method: "ping" });
    h.core.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    h.core.handle({ jsonrpc: "2.0", id: 4, method: "nope" });
    h.core.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "mint_ticket", arguments: {} } });
    const byId = new Map(h.sent.map((m) => [m.id, m]));
    assert.equal(byId.get(1)!.result.protocolVersion, "2025-03-26");
    assert.deepEqual(byId.get(2)!.result, {});
    assert.equal(byId.get(3)!.result.tools.length, 33);
    assert.equal(byId.get(4)!.error.code, -32601);
    assert.equal(byId.get(5)!.error.code, -32602);
  } finally { await h.cleanup(); }
});

test("read tool is free and action-logged with seat/server", async () => {
  const h = harness({ writeFiles: false });
  try {
    const r = await h.call("list_sessions");
    assert.equal(isError(r), false, JSON.stringify(r));
    assert.equal(structured(r).sessions.length, 1);
    const lines = h.log();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].command, "mcp:list_sessions");
    assert.equal(lines[0].seat, "seat-test");
    assert.equal(lines[0].server, h.ctx.serverId);
    assert.equal(lines[0].result, "ok");
  } finally { await h.cleanup(); }
});

test("write without ticket and with wrong-action ticket refused, nothing dispatched, ticket unspent", async () => {
  const h = harness();
  try {
    const noTicket = await h.call("archive_session", { session: SESSION, archived: true });
    assert.equal(isError(noTicket), true);
    assert.match(structured(noTicket).message, /no mint operation/);
    const wrong = mintDisposeTicket(h.dir, { v: 1, command: "dispose", hostScope: SCOPE, sessionUri: SESSION, force: false });
    const wrongAction = await h.call("archive_session", { session: SESSION, archived: true, ticket: wrong });
    assert.equal(isError(wrongAction), true);
    assert.equal(h.host.dispatched.length, 0);
    // The wrong-action ticket was not consumed by the refusal.
    verifyTicket(h.dir, wrong, "dispose", JSON.stringify({ command: "dispose", force: false, hostScope: SCOPE, sessionUri: SESSION, v: 1 }), { what: "dispose ticket" });
    const lines = h.log().filter((l: AnyRec) => l.command === "mcp:archive_session");
    assert.ok(lines.every((l: AnyRec) => l.seat === "seat-test" && l.server === h.ctx.serverId));
    assert.ok(!JSON.stringify(lines).includes(wrong), "presented ticket value must never be logged");
  } finally { await h.cleanup(); }
});

test("correct ticket verifies and consumes once; replay refused; digest logged", async () => {
  const h = harness();
  try {
    const ticket = mintArchiveTicket(h.dir, SESSION, true);
    const r = await h.call("archive_session", { session: SESSION, archived: true, ticket });
    assert.equal(isError(r), false, JSON.stringify(r));
    assert.equal(h.host.dispatched.length, 1);
    const replay = await h.call("archive_session", { session: SESSION, archived: false, ticket });
    assert.equal(isError(replay), true);
    const digest = createHash("sha256").update(ticket).digest("hex");
    assert.ok(h.log().some((l: AnyRec) => l.ticket === digest && l.phase === "intent"));
    assert.ok(!JSON.stringify(h.log()).includes(ticket));
  } finally { await h.cleanup(); }
});

test("answer_question refuses tool-confirmation payload before dispatch", async () => {
  const h = harness();
  try {
    const ticket = mintTicket(h.dir, "answer", "whatever");
    const r = await h.call("answer_question", { session: SESSION, gateId: "tool-1", payloadText: JSON.stringify({ approve: true }), ticket });
    assert.equal(isError(r), true);
    assert.match(structured(r).message, /never exposed/);
    assert.equal(h.host.dispatched.length, 0);
  } finally { await h.cleanup(); }
});

test("send_turn blocks with progress and returns the reply; lifecycle tracks the driven session", async () => {
  const h = harness();
  try {
    const text = "hello scripted host";
    const env = buildSendTicketEnvelope({ hostScope: SCOPE, sessionUri: SESSION, textSha256: sha256Hex(text), attachments: [], mode: "immediate", agent: undefined, model: undefined, cancelTurnId: undefined });
    const ticket = mintTicket(h.dir, "send", sendTicketPreimage(env));
    const r = await h.call("send_turn", { session: SESSION, text, ticket, timeoutSeconds: 5 }, { progressToken: "p1" });
    assert.equal(isError(r), false, JSON.stringify(r));
    assert.equal(structured(r).completed, true);
    assert.equal(structured(r).reply, "scripted reply");
    assert.ok(h.sent.some((m) => m.method === "notifications/progress"), "progress notification emitted");
    await new Promise((res) => setTimeout(res, 60));
    assert.ok(h.lifecycle().some((l: AnyRec) => l.kind === "turn-completed" && l.seat === "seat-test" && l.runner === "serve-mcp"), JSON.stringify(h.lifecycle()));
  } finally { await h.cleanup(); }
});

test("send_turn caller cancellation stops the turn it started", async () => {
  const h = harness();
  try {
    h.host.completeTurns = false;
    const text = "long task";
    const env = buildSendTicketEnvelope({ hostScope: SCOPE, sessionUri: SESSION, textSha256: sha256Hex(text), attachments: [], mode: "immediate", agent: undefined, model: undefined, cancelTurnId: undefined });
    const ticket = mintTicket(h.dir, "send", sendTicketPreimage(env));
    const p = h.call("send_turn", { session: SESSION, text, ticket, timeoutSeconds: 30 });
    await new Promise((res) => setTimeout(res, 80));
    h.core.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    const r = await p;
    assert.equal(structured(r).cancelled, true, JSON.stringify(r));
    assert.ok(h.host.dispatched.some((d) => d.action.type === "chat/turnCancelled"));
    assert.ok(h.log().some((l: AnyRec) => l.command === "mcp:send_turn:cancel-on-abort" && l.seat === "seat-test"));
  } finally { await h.cleanup(); }
});

// The lifecycle poll reads the session and its chats on the send's own
// connection and unsubscribes when done. Here that whole cycle runs between
// the host taking the dispatch and its echo, so the send is mid-verify.
for (const [tool, mode] of [["queue_turn", "queue"], ["queue_turn", "steer"], ["send_turn", "immediate"], ["send_turn", "stop-and-send"]] as const) {
  test(`a status poll that unsubscribes during the verify does not cut it off: ${tool} ${mode} is verified, not UNKNOWN`, async () => {
    const h = harness({ pollMs: 60_000 });
    try {
      h.host.completeTurns = false;
      const cancelTurnId = mode === "stop-and-send" ? "turn-running" : undefined;
      if (cancelTurnId) h.host.chats.get(CHAT)!.activeTurn = { id: cancelTurnId, startedAt: new Date().toISOString(), message: { text: "x", origin: { kind: "user" } }, responseParts: [] };
      let polls = 0;
      h.host.beforeEcho = async () => { await h.ctx.lifecycle.pollOnce("fake", SCOPE, SESSION); polls++; };
      const text = "delivered exactly once";
      const env = buildSendTicketEnvelope({ hostScope: SCOPE, sessionUri: SESSION, textSha256: sha256Hex(text), attachments: [], mode, agent: undefined, model: undefined, cancelTurnId });
      const ticket = mintTicket(h.dir, "send", sendTicketPreimage(env));
      // Longer than the 15 s verify window, so a cut-off verify is reported as such.
      const r = await h.call(tool, { session: SESSION, text, mode, ticket, ...(tool === "send_turn" ? { timeoutSeconds: 1 } : {}) }, undefined, 25_000);
      assert.equal(isError(r), false, JSON.stringify(r));
      assert.equal(structured(r).dispatch.verified, true);
      assert.equal(polls, cancelTurnId ? 2 : 1, "the poll ran while the verify was in flight");
      assert.equal(h.lifecycle().some((l: AnyRec) => l.kind === "error"), false, "and read the session");
      assert.equal(h.host.dispatched.filter((d) => d.action.message?.text === text).length, 1, "the host took the message, once");
    } finally { await h.cleanup(); }
  });
}

// A send the host never settles. The clock is frozen and jumps past the
// verify window only once the sender is waiting on the ignored action, so
// these do not depend on timing (and do not wait the 15 s out).
type SendRun = { h: ReturnType<typeof harness>; send: () => Promise<AnyRec>; messages: () => number };
async function unsettledSend(t: TestContext, o: { mode: "immediate" | "stop-and-send"; auth?: "ticket" | "envelope"; ignore?: string; reject?: string }, check: (r: SendRun) => Promise<void>): Promise<void> {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = harness({ pollMs: 60_000 });
  try {
    h.host.completeTurns = false;
    const cancelTurnId = o.mode === "stop-and-send" ? "turn-running" : undefined;
    if (cancelTurnId) h.host.chats.get(CHAT)!.activeTurn = { id: cancelTurnId, startedAt: new Date().toISOString(), message: { text: "x", origin: { kind: "user" } }, responseParts: [] };
    if (o.ignore) h.host.ignore = { type: o.ignore, then: () => t.mock.timers.setTime(Date.now() + 16_000) };
    h.host.rejectNextDispatch = o.reject;
    const text = "sent or not sent";
    const env = buildSendTicketEnvelope({ hostScope: SCOPE, sessionUri: SESSION, textSha256: sha256Hex(text), attachments: [], mode: o.mode, agent: undefined, model: undefined, cancelTurnId });
    const auth = o.auth === "envelope" ? { envelope: mintStandingEnvelope(h.dir, { seat: "seat-test", hostScope: SCOPE, actions: ["send_turn"] }).id } : { ticket: mintTicket(h.dir, "send", sendTicketPreimage(env)) };
    await check({
      h, send: () => h.call("send_turn", { session: SESSION, text, mode: o.mode, ...auth }, undefined, 120_000),
      messages: () => h.host.dispatched.filter((d) => d.action.message?.text === text).length,
    });
    if (auth.envelope) assert.equal(envelopeSpendCount(h.dir, auth.envelope), 0, "no envelope unit is spent");
  } finally { await h.cleanup(); }
}

for (const auth of ["ticket", "envelope"] as const) {
  test(`send_turn stop-and-send whose cancel never clears is NOT-SENT, not UNKNOWN (${auth})`, { timeout: 30_000 }, (t) =>
    unsettledSend(t, { mode: "stop-and-send", auth, ignore: "chat/turnCancelled" }, async ({ h, send, messages }) => {
      const r = await send();
      assert.equal(isError(r), true); assert.equal(messages(), 0, "the host never got the message");
      const s = structured(r);
      assert.equal(s.outcome, "NOT-SENT", JSON.stringify(s)); assert.equal(s.error, "not-sent");
      assert.match(s.message, /NOT SENT: the cancel of turn turn-running did not clear in time/); assert.match(s.reason, /did not clear in time/);
      assert.ok(!JSON.stringify(s).includes("UNKNOWN"));
      assert.equal(s.dispatch.sent, false); assert.equal(s.dispatch.cancelCleared, false);
      if (auth === "ticket") {
        h.host.ignore = undefined;
        const again = structured(await send());
        assert.equal(again.error, "sha-mismatch", "the ticket is spent, as the message says"); assert.equal(messages(), 0);
      }
    }));
}

test("send_turn stop-and-send whose cancel the host refuses is NOT-SENT and names the host's reason", { timeout: 30_000 }, (t) =>
  unsettledSend(t, { mode: "stop-and-send", reject: "turn is not cancellable" }, async ({ send, messages }) => {
    const s = structured(await send());
    assert.equal(messages(), 0, "the host never got the message");
    assert.equal(s.outcome, "NOT-SENT", JSON.stringify(s)); assert.equal(s.error, "host-refused");
    assert.match(s.message, /host refused the cancel of turn turn-running: turn is not cancellable/); assert.equal(s.dispatch.sent, false);
  }));

for (const mode of ["immediate", "stop-and-send"] as const) {
  test(`send_turn ${mode} dispatched and never read back stays UNKNOWN, never NOT-SENT`, { timeout: 30_000 }, (t) =>
    unsettledSend(t, { mode, ignore: "chat/turnStarted" }, async ({ send, messages }) => {
      const s = structured(await send());
      assert.equal(messages(), 1, "the host did get the message");
      assert.equal(s.error, "timeout"); assert.match(s.message, /outcome UNKNOWN/); assert.ok(!/NOT.SENT/i.test(JSON.stringify(s)));
    }));
}

test("new_session emits created lifecycle, dispose emits disposed; ledger written", async () => {
  const h = harness();
  try {
    const specText = JSON.stringify({ title: "Spawned", provider: "scripted" });
    const ticket = mintTicket(h.dir, "spawn", specText);
    const r = await h.call("new_session", { specText, ticket });
    assert.equal(isError(r), false, JSON.stringify(r));
    const session = structured(r).session as string;
    assert.ok(structured(r).createdChat);
    assert.equal(structured(r).labelled, true);
    assert.ok(existsSync(join(h.dir, ".spawn-ledger.jsonl")));
    let lines = h.lifecycle();
    assert.ok(lines.some((l: AnyRec) => l.kind === "created" && l.session === session && l.runner === "serve-mcp" && l.seat === "seat-test" && l.server === h.ctx.serverId), JSON.stringify(lines));
    // Allowlist the spawned session, then dispose it with its ticket.
    writeFileSync(join(h.dir, ".write-sessions"), `${SESSION}\n${session}\n`, { mode: 0o600 });
    const dt = mintDisposeTicket(h.dir, { v: 1, command: "dispose", hostScope: SCOPE, sessionUri: session, force: false });
    const d = await h.call("dispose_session", { session, ticket: dt });
    assert.equal(isError(d), false, JSON.stringify(d));
    lines = h.lifecycle();
    assert.ok(lines.some((l: AnyRec) => l.kind === "disposed" && l.session === session), JSON.stringify(lines));
  } finally { await h.cleanup(); }
});

test("new_session: an unknown spec key is refused by name before anything reaches the host; ticket unspent", async () => {
  const h = harness();
  try {
    const specText = JSON.stringify({ provider: "scripted", cwd: "/ws" });
    const ticket = mintTicket(h.dir, "spawn", specText);
    const r = await h.call("new_session", { specText, ticket });
    assert.equal(isError(r), true);
    assert.equal(structured(r).error, "usage");
    assert.match(structured(r).message, /unknown top-level key "cwd" \(accepted: title, provider, workingDirectories, agent, config, build\)/);
    assert.deepEqual(h.host.requests, []); assert.deepEqual(h.host.dispatched, []);
    assert.doesNotThrow(() => verifyTicket(h.dir, ticket, "spawn", specText, { what: "spawn ticket" }));
  } finally { await h.cleanup(); }
});

test("new_session folder read-back: a matching record passes; a dropped folder errors naming the session, before any chat", async () => {
  const h = harness();
  try {
    const specText = JSON.stringify({ title: "Foldered", provider: "scripted", workingDirectories: ["file:///ws"] });
    const ok = await h.call("new_session", { specText, ticket: mintTicket(h.dir, "spawn", specText) });
    assert.equal(isError(ok), false, JSON.stringify(ok));
    h.host.dropFolders = true; h.host.requests.length = 0; h.host.dispatched.length = 0;
    const r = await h.call("new_session", { specText, ticket: mintTicket(h.dir, "spawn", specText) });
    assert.equal(isError(r), true);
    const session = h.host.requests.find((x) => x.method === "createSession")!.params.channel as string;
    assert.equal(structured(r).error, "host-error"); assert.equal(structured(r).session, session);
    assert.ok(structured(r).message.includes(session));
    assert.match(structured(r).message, /does not carry the spec's workingDirectories/);
    assert.ok(!h.host.requests.some((x) => x.method === "createChat")); assert.deepEqual(h.host.dispatched, []);
    const last = h.log().at(-1);
    assert.equal(last.result, "error"); assert.equal(last.certainty, "verified"); assert.equal(last.session, session);
  } finally { await h.cleanup(); }
});

test("host refusal preserves host-refused class and rpcCode; dispatch rejection preserves reason", async () => {
  const h = harness();
  try {
    h.host.refuseDispose = new RpcError(-32009, "Only the session owner can delete it.");
    const dt = mintDisposeTicket(h.dir, { v: 1, command: "dispose", hostScope: SCOPE, sessionUri: SESSION, force: false });
    const r = await h.call("dispose_session", { session: SESSION, ticket: dt });
    assert.equal(isError(r), true);
    assert.equal(structured(r).error, "host-refused");
    assert.equal(structured(r).rpcCode, -32009);
    assert.match(structured(r).message, /owner/);
    h.host.rejectNextDispatch = "archiving is disabled on this host";
    const at = mintArchiveTicket(h.dir, SESSION, true);
    const a = await h.call("archive_session", { session: SESSION, archived: true, ticket: at });
    assert.equal(isError(a), true);
    assert.equal(structured(a).error, "host-refused");
    assert.match(structured(a).message, /archiving is disabled/);
  } finally { await h.cleanup(); }
});

test("files_write exact URI gate: ticket for another URI refused; correct ticket writes", async () => {
  const h = harness();
  try {
    const data = Buffer.from("new bytes\n");
    const envFor = (uri: string) => ({ v: 1 as const, command: "files" as const, operation: "write" as const, hostScope: SCOPE, uri, source: null, destination: null, contentSha256: createHash("sha256").update(data).digest("hex"), bytes: data.length, encoding: "base64" as const, mode: "truncate" as const, createOnly: false, ifMatch: null, failIfExists: null, recursive: null });
    const wrong = mintFilesTicket(h.dir, envFor("file:///ws/other.txt"));
    const bad = await h.call("files_write", { uri: "file:///ws/new.txt", dataBase64: data.toString("base64"), ticket: wrong });
    assert.equal(isError(bad), true);
    assert.equal(h.host.files.has("file:///ws/new.txt"), false);
    const good = mintFilesTicket(h.dir, envFor("file:///ws/new.txt"));
    const r = await h.call("files_write", { uri: "file:///ws/new.txt", dataBase64: data.toString("base64"), ticket: good });
    assert.equal(isError(r), false, JSON.stringify(r));
    assert.equal(h.host.files.get("file:///ws/new.txt")?.data?.toString(), "new bytes\n");
  } finally { await h.cleanup(); }
});

test("publish_bundle leaves composite resource handlers installed after dispatch", async () => {
  const h = harness();
  const bundleDir = mkdtempSync(join(tmpdir(), "ahp-h1-bundle-"));
  try {
    mkdirSync(join(bundleDir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(bundleDir, "skills/surveyor"), { recursive: true });
    writeFileSync(join(bundleDir, ".claude-plugin/plugin.json"), JSON.stringify({ name: "reader-set", version: "1.0.0" }));
    writeFileSync(join(bundleDir, "skills/surveyor/SKILL.md"), "# surveyor\n");
    const bundle = loadBundle(bundleDir);
    const ticket = mintPublishTicket(h.dir, { v: 1, command: "publish", hostScope: SCOPE, sessionUri: SESSION, bundleUri: bundle.uri, bundleName: bundle.name, nonce: bundle.nonce, enabled: true, holdMs: 0 });
    const r = await h.call("publish_bundle", { session: SESSION, bundleDir, ticket });
    assert.equal(isError(r), false, JSON.stringify(r));
    assert.ok(h.host.handlers, "handlers must remain installed for the long-lived server");
    const read = await h.host.handlers.resourceRead({ channel: "ahp-root://", uri: `${bundle.uri}/skills/surveyor/SKILL.md` });
    assert.equal(read.data, "# surveyor\n");
  } finally { rmSync(bundleDir, { recursive: true, force: true }); await h.cleanup(); }
});

test("cancel_turn with presented ticket cancels the named active turn", async () => {
  const h = harness();
  try {
    const chat = h.host.chats.get(CHAT)!;
    chat.activeTurn = { id: "turn-9", startedAt: new Date(Date.now() - 1000).toISOString(), message: { text: "x", origin: { kind: "user" } }, responseParts: [] };
    const ticket = mintCancelTicket(h.dir, { v: 1, command: "cancel", hostScope: SCOPE, sessionUri: SESSION, turnId: "turn-9" });
    const r = await h.call("cancel_turn", { session: SESSION, turnId: "turn-9", ticket });
    assert.equal(isError(r), false, JSON.stringify(r));
    assert.ok(h.host.dispatched.some((d) => d.action.type === "chat/turnCancelled" && d.action.turnId === "turn-9"));
  } finally { await h.cleanup(); }
});
