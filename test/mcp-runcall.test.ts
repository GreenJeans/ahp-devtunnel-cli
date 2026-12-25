/** One serve-mcp call failing with host-error while another is in flight on
 *  the same host connection (finding serve-mcp-runcall-close-cuts-verify).
 *
 *  The other MCP tests hand the server a fake client whose close() does
 *  nothing, so they cannot show what closing the connection does. Here the
 *  host is a WebSocket server on loopback and the connection is built as
 *  `serve-mcp` builds it: the real transport with its write gate, the real
 *  AhpClient, close = shutdown. */
import { test } from "node:test"; import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { chatReducer } from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { openDirectTransport } from "../src/direct-transport.js";
import { parseDirectUrl } from "../src/direct.js";
import { buildSendTicketEnvelope, sendTicketPreimage } from "../src/envelope.js";
import { ToolRefusal } from "../src/mcp/core.js";
import { McpContext, type HostConnection } from "../src/mcp/context.js";
import { buildTools } from "../src/mcp/tools.js";
import { sha256Hex, type SendMode } from "../src/prompt.js";
import { mintTicket } from "../src/tickets.js";

type AnyRec = Record<string, any>;
const SESSION = "ahp-session:/33333333-3333-4333-8333-333333333333";
const CHAT = "ahp-chat:/r1";
const TEXT = "delivered exactly once";
const until = async (what: string, ok: () => boolean, ms = 4000): Promise<void> => {
  for (const end = Date.now() + ms; !ok();) { assert.ok(Date.now() < end, `timed out waiting for: ${what}`); await new Promise((r) => setTimeout(r, 5)); }
};

/** Applies every dispatch the moment it arrives; echoes it when released. */
class Host {
  chat: AnyRec = { resource: CHAT, title: "Chat", turns: [], queuedMessages: [] };
  /** Every connection ever accepted, in order; `open` turns false when it closes. */
  conns: { open: boolean; ws: WebSocket; subs: Set<string>; clientId: string }[] = [];
  taken: AnyRec[] = [];
  holdEchoes = false;
  private held: (() => void)[] = [];
  private seq = 0;
  private constructor(private readonly wss: WebSocketServer) {
    wss.on("connection", (ws) => {
      const c = { open: true, ws, subs: new Set<string>(), clientId: "" };
      this.conns.push(c);
      ws.on("close", () => { c.open = false; });
      ws.on("message", (d) => this.frame(c, JSON.parse(d.toString()) as AnyRec));
    });
  }
  static async start(): Promise<Host> {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    return new Host(wss);
  }
  get url(): string { return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}`; }
  get open(): boolean[] { return this.conns.map((c) => c.open); }
  release(): void { this.holdEchoes = false; for (const echo of this.held.splice(0)) echo(); }
  /** The host's own action: applied and echoed at once. */
  act(action: AnyRec, origin?: AnyRec): void {
    this.chat = chatReducer(this.chat as never, action as never) as AnyRec;
    this.echo(action, origin);
  }
  private echo(action: AnyRec, origin?: AnyRec): void {
    const params = { channel: CHAT, action, serverSeq: ++this.seq, ...(origin ? { origin } : {}) };
    for (const c of this.conns) if (c.open && c.subs.has(CHAT)) c.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params }));
  }
  private frame(c: Host["conns"][number], m: AnyRec): void {
    const p = m.params ?? {};
    const reply = (result: unknown) => c.ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    if (m.method === "initialize") { c.clientId = p.clientId; reply({}); return; }
    if (m.method === "subscribe") {
      const state = p.channel === SESSION
        ? { resource: SESSION, provider: "scripted", title: "Session", status: 1, lifecycle: "ready", activeClients: [], chats: [{ resource: CHAT }], defaultChat: CHAT, customizations: [], inputNeeded: [] }
        : p.channel === CHAT ? this.chat : undefined;
      if (state) c.subs.add(p.channel);
      reply(state ? { snapshot: { resource: p.channel, state, fromSeq: this.seq } } : {});
      return;
    }
    if (m.method === "unsubscribe") { c.subs.delete(p.channel); return; }
    if (m.method === "listSessions") { reply({ items: [] }); return; }
    if (m.method === "dispatchAction") {
      this.taken.push(p.action);
      this.chat = chatReducer(this.chat as never, p.action as never) as AnyRec;
      const echo = () => this.echo(p.action, { clientId: c.clientId, clientSeq: p.clientSeq });
      if (this.holdEchoes) this.held.push(echo); else echo();
    }
    // resourceList is never answered: that request times out on the client.
  }
  async stop(): Promise<void> { for (const c of this.conns) c.ws.terminate(); await new Promise<void>((r) => this.wss.close(() => r())); }
}

interface Rig { host: Host; ctx: McpContext; call(name: string, args?: AnyRec): Promise<AnyRec>; send(mode: SendMode, args?: AnyRec): Promise<AnyRec> }
async function rig(fn: (r: Rig) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ahp-runcall-"));
  writeFileSync(join(dir, ".write-enabled"), "", { mode: 0o600 });
  writeFileSync(join(dir, ".write-sessions"), `${SESSION}\n`, { mode: 0o600 });
  const host = await Host.start();
  const scope = host.url;
  const ctx = new McpContext({
    seat: "seat-test", stateDir: dir, policyActive: false, lifecyclePollMs: 60_000, warn: () => {},
    hosts: [{
      name: "loop", scope,
      connect: async (gate): Promise<HostConnection> => {
        const client = new AhpClient(await openDirectTransport(parseDirectUrl(host.url), { writeGate: gate }), { requestTimeoutMs: 300 });
        client.connect();
        const clientId = `mcp-${host.conns.length}`;
        await client.request("initialize", { channel: "ahp-root://", clientId, protocolVersions: ["1.0.0"] } as never);
        return { client, clientId, label: scope, tunnelId: "", scope, gate, close: async () => { await client.shutdown().catch(() => {}); } };
      },
    }],
  });
  const tools = new Map(buildTools(ctx).map((t) => [t.name, t]));
  /** The tool's structured result, or its refusal in the same shape core.ts sends. */
  const call = async (name: string, args: AnyRec = {}): Promise<AnyRec> => {
    try { return (await tools.get(name)!.run(args, { signal: new AbortController().signal, progress: { report: () => {} } })).structured; }
    catch (e) { if (e instanceof ToolRefusal) return { error: e.errorClass, message: e.message, ...e.extra }; throw e; }
  };
  const send = (mode: SendMode, args: AnyRec = {}): Promise<AnyRec> => {
    const cancelTurnId = mode === "stop-and-send" ? (host.chat.activeTurn as AnyRec).id as string : undefined;
    const env = buildSendTicketEnvelope({ hostScope: scope, sessionUri: SESSION, textSha256: sha256Hex(TEXT), attachments: [], mode, agent: undefined, model: undefined, cancelTurnId });
    return call(mode === "queue" || mode === "steer" ? "queue_turn" : "send_turn", { session: SESSION, text: TEXT, mode, ticket: mintTicket(dir, "send", sendTicketPreimage(env)), ...args });
  };
  try { await fn({ host, ctx, call, send }); }
  finally { await ctx.closeAll(); await host.stop(); rmSync(dir, { recursive: true, force: true }); }
}
const runningTurn = (id: string): AnyRec => ({ type: "chat/turnStarted", turnId: id, startedAt: new Date().toISOString(), message: { text: "earlier", origin: { kind: "user" } } });

const ABSENT = "a read of a session the host does not have";
const SLOW = "a request the host never answers";
/** Two ordinary ways a call fails with host-error over a healthy connection. */
const FAILURES: Record<string, { tool: string; args: AnyRec; message: RegExp }> = {
  [ABSENT]: { tool: "show_session", args: { session: "ahp-session:/absent" }, message: /no session snapshot/ },
  [SLOW]: { tool: "files_list", args: { uri: "file:///slow" }, message: /timed out/ },
};
const fail = async (r: Rig, kind: string): Promise<void> => {
  const f = FAILURES[kind];
  const out = await r.call(f.tool, f.args);
  assert.equal(out.error, "host-error", JSON.stringify(out)); assert.match(out.message, f.message);
};

// Each case waits out a 15 s verify window when it fails, so they run together.
test("another call failing with host-error does not cut off a send in flight", { concurrency: true }, async (t) => {
  const cases: [SendMode, string | undefined][] = [
    ["queue", undefined], ["stop-and-send", undefined], // control: the same held echo, nothing failing
    ...(["queue", "steer", "immediate", "stop-and-send"] as const).map((m): [SendMode, string] => [m, ABSENT]),
    ["queue", SLOW],
  ];
  await Promise.all(cases.map(([mode, kind]) => t.test(`${mode}: verified, not UNKNOWN, across ${kind ?? "no failure (control)"}`, () => rig(async (r) => {
    if (mode === "steer" || mode === "stop-and-send") r.host.act(runningTurn("turn-running"));
    r.host.holdEchoes = true;
    const sending = r.send(mode, mode === "queue" || mode === "steer" ? {} : { timeoutSeconds: 1 });
    // The host has taken the dispatch (under stop-and-send, the cancel that
    // goes ahead of the message) and has not echoed it: mid-verify.
    await until("the host to take the dispatch", () => r.host.taken.length === 1);
    if (kind) await fail(r, kind);
    r.host.release();
    const out = await sending;
    assert.equal(r.host.taken.filter((a) => a.message?.text === TEXT).length, 1, `the host took the message, once: ${JSON.stringify(out)}`);
    assert.equal(out.error, undefined, JSON.stringify(out));
    assert.equal(out.dispatch.verified, true);
  }))));

  await t.test("send_turn already waiting on its turn still returns the reply", () => rig(async (r) => {
    const sending = r.send("immediate", { timeoutSeconds: 3 });
    await until("the turn to start", () => r.host.taken.length === 1);
    // The turn wait is the second reader; the verify's own closes with the call.
    await new Promise((res) => setTimeout(res, 100));
    await fail(r, ABSENT);
    const { turnId } = r.host.taken[0];
    r.host.act({ type: "chat/responsePart", turnId, part: { kind: "markdown", id: "p1", content: "the reply" } });
    r.host.act({ type: "chat/turnComplete", turnId, duration: 5 });
    const out = await sending;
    assert.equal(out.completed, true, JSON.stringify(out)); assert.equal(out.reply, "the reply");
  }));
});

test("a failed call's connection is replaced on the next call, and closes when the last call on it settles", () => rig(async (r) => {
  r.host.holdEchoes = true;
  const sending = r.send("queue");
  await until("the host to take the dispatch", () => r.host.taken.length === 1);
  await fail(r, ABSENT);
  assert.equal((await r.call("list_sessions")).error, undefined);
  assert.deepEqual(r.host.open, [true, true], "the next call reconnected; the send kept its connection");
  r.host.release();
  assert.equal((await sending).dispatch?.verified, true);
  await until("the first connection to close", () => !r.host.open[0]);
  assert.deepEqual(r.host.open, [false, true]);
  // With nothing else on it, a failed call's connection closes at once.
  await fail(r, ABSENT);
  await until("the second connection to close", () => !r.host.open[1]);
}));

test("a call that fails on a connection already replaced leaves the new one in use", () => rig(async (r) => {
  const slow = fail(r, SLOW); // on the first connection, for 300 ms
  await until("the first connection", () => r.host.conns.length === 1);
  await new Promise((res) => setTimeout(res, 50));
  await fail(r, ABSENT);
  assert.equal((await r.call("list_sessions")).error, undefined);
  await slow;
  assert.equal((await r.call("list_sessions")).error, undefined);
  await until("the first connection to close", () => !r.host.open[0]);
  assert.deepEqual(r.host.open, [false, true]);
}));

test("closeAll closes a failed call's connection too, without waiting for the calls on it", () => rig(async (r) => {
  const waiting = r.call("wait_for_attention", { session: SESSION, until: "input-needed", timeoutSeconds: 1 });
  await until("the wait to subscribe", () => r.host.conns[0]?.subs.has(SESSION) === true);
  await fail(r, ABSENT);
  await r.call("list_sessions");
  assert.deepEqual(r.host.open, [true, true]);
  await r.ctx.closeAll();
  await until("both to close", () => r.host.open.every((o) => !o), 500);
  await waiting;
}));
