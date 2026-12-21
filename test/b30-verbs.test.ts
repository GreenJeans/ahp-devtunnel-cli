import { test } from "node:test"; import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { RpcError } from "@microsoft/agent-host-protocol/client";
import { bundleResourceHandlers, dispatchPublish, loadBundle, planPublish } from "../src/publish.js";
import { bareRpcMessage, classifyError } from "../src/json-output.js";
import { buildToggleAction, dispatchToggle, planToggle } from "../src/toggle.js";
import { dispatchArchive, planArchive } from "../src/archive.js";
import { dispatchPrompt, planPrompt } from "../src/prompt.js";
import { buildPendingMessageRemovedAction, dispatchUnqueue, mintUnqueueTicket, planUnqueue, unqueueTicketPreimage, type UnqueueTicketEnvelope } from "../src/unqueue.js";
import { buildIsReadChangedAction, dispatchMarkRead, markReadTicketPreimage, mintMarkReadTicket, planMarkRead, type MarkReadTicketEnvelope } from "../src/mark-read.js";
import { buildDraftChangedAction, dispatchDraft, draftTicketPreimage, mintDraftTicket, planDraft, type DraftTicketEnvelope } from "../src/draft.js";
import { assertAllowed, CapabilityDeniedError } from "../src/capability.js";
import { CanaryError } from "../src/prompt.js";
import { verifyTicket } from "../src/tickets.js";
import { COMMANDS, validateFlags } from "../src/flags.js";
import { MUTATING_COMMANDS } from "../src/envelope.js";

const SESSION_URI = "ahp-session:/00000000-0000-4000-8000-0000000000cc";
const CHAT_URI = "ahp-chat:/c1";
const CLIENT_ID = "ahp-devtunnel-cli-test-0000";

/** The package client's own seam rule (dist/client/client.js,
 *  handleServerRequest): a handler throw keeps its code only when it
 *  is an RpcError; anything else is answered -32603. This is what a
 *  host probing the bundle actually receives. */
const wireCode = (e: unknown): number => (e instanceof RpcError ? e.code : -32603);

// ---- item 1: publish handler refusal codes ----

function tmpBundle(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ahp-bundle-b30-"));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  }
  return dir;
}
const BUNDLE_FILES = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "reader-set", version: "1.0.0" }),
  "skills/surveyor/SKILL.md": "# surveyor\n",
};

test("publish handlers: refusals are RpcErrors carrying the semantic resource codes", async () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    const b = loadBundle(dir);
    const h = bundleResourceHandlers(b, CLIENT_ID);
    const grab = async (fn: () => unknown): Promise<unknown> => { try { await fn(); } catch (e) { return e; } throw new Error("expected a throw"); };
    // Not this bundle's URI -> NotFound (-32008).
    let e = await grab(() => h.resourceRead!({ channel: "ahp-root://", uri: "other://bundle/x" } as never));
    assert.ok(e instanceof RpcError); assert.equal(wireCode(e), -32008);
    e = await grab(() => h.resourceList!({ channel: "ahp-root://", uri: "other://bundle/x" } as never));
    assert.ok(e instanceof RpcError); assert.equal(wireCode(e), -32008);
    // Missing file inside the bundle -> NotFound.
    e = await grab(() => h.resourceRead!({ channel: "ahp-root://", uri: `${b.uri}/skills/nope.md` } as never));
    assert.ok(e instanceof RpcError); assert.equal(wireCode(e), -32008);
    // A directory is not a readable file -> NotFound.
    e = await grab(() => h.resourceRead!({ channel: "ahp-root://", uri: `${b.uri}/skills` } as never));
    assert.ok(e instanceof RpcError); assert.equal(wireCode(e), -32008);
    // Listing a file as a directory -> NotFound.
    e = await grab(() => h.resourceList!({ channel: "ahp-root://", uri: `${b.uri}/skills/surveyor/SKILL.md` } as never));
    assert.ok(e instanceof RpcError); assert.equal(wireCode(e), -32008);
    // Path escape -> PermissionDenied (-32009), and the wire message is
    // the bare sentence (no "RPC error <code>:" prefix for the host's
    // own RpcError to double).
    e = await grab(() => h.resourceRead!({ channel: "ahp-root://", uri: `${b.uri}/../secret` } as never));
    assert.ok(e instanceof RpcError); assert.equal(wireCode(e), -32009);
    assert.ok(!(e as Error).message.startsWith("RPC error"), (e as Error).message);
    assert.match((e as Error).message, /escapes bundle root/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- item 2: RpcError bare-message restoration ----

test("bareRpcMessage: strips one or many stacked prefixes, leaves plain text alone", () => {
  assert.equal(bareRpcMessage("RPC error -32002: No agent provider registered"), "No agent provider registered");
  assert.equal(bareRpcMessage("RPC error -32009: RPC error -32009: hands off"), "hands off");
  assert.equal(bareRpcMessage("RPC error 500: boom"), "boom");
  assert.equal(bareRpcMessage("plain failure"), "plain failure");
});

test("classifyError: human text renders the bare host sentence; the JSON form stays exact", () => {
  const c = classifyError(new RpcError(-32002, "No agent provider registered"));
  assert.equal(c.code, "host-refused");
  assert.equal(c.extra?.rpcCode, -32002);
  // Human: no doubled prefix.
  assert.equal(c.message, "host refused the request (RPC error -32002): No agent provider registered");
  // JSON (jsonMessage): byte-identical to the pre-restoration form.
  assert.equal(c.jsonMessage, "host refused the request (RPC error -32002): RPC error -32002: No agent provider registered");
  // A message that already made a round trip sheds both wrappers for humans.
  const d = classifyError(new RpcError(-32009, "RPC error -32009: not your session"));
  assert.equal(d.message, "host refused the request (RPC error -32009): not your session");
});

// ---- shared fakes ----

/** One-channel fake (toggle/archive shape): canned session snapshot;
 *  dispatch behaviour per opts — echo the action back through the
 *  reducer, refuse it with an origin-matched rejection envelope, or
 *  stay silent. */
function fakeSessionClient(opts: {
  customizations?: unknown[]; status?: number;
  behaviour?: "echo" | "reject" | "silent" | "reject-foreign";
  reason?: string;
} = {}) {
  const dispatched: { channel: string; action: unknown }[] = [];
  const queue: unknown[] = [];
  let wake: (() => void) | undefined; let closed = false;
  const subscription = {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (queue.length) { yield queue.shift(); continue; }
        await new Promise<void>((r) => { wake = r; });
      }
    },
  };
  const push = (ev: unknown) => { queue.push(ev); wake?.(); };
  let seq = 0;
  const client = {
    async subscribe(uri: string) {
      const state = { resource: uri, provider: "copilot", title: "T", status: opts.status ?? 1, lifecycle: "ready", activeClients: [], chats: [], customizations: opts.customizations ?? [] };
      return { result: { snapshot: { state, serverSeq: 1 } }, subscription };
    },
    async unsubscribe() { closed = true; wake?.(); },
    setResourceRequestHandlers() { /* publish registers handlers here; the fake serves none */ },
    dispatch(channel: string, action: unknown) {
      dispatched.push({ channel, action });
      const mySeq = ++seq;
      const b = opts.behaviour ?? "echo";
      if (b === "echo") setTimeout(() => push({ type: "action", params: { channel, action, serverSeq: 2 } }), 10);
      if (b === "reject" || b === "reject-foreign") setTimeout(() => push({
        type: "action",
        params: {
          channel, action, serverSeq: 2,
          origin: { clientId: b === "reject" ? CLIENT_ID : "someone-else", clientSeq: mySeq },
          rejectionReason: opts.reason ?? "the host said no",
        },
      }), 10);
      return { clientSeq: mySeq };
    },
  };
  return { client: client as unknown as AhpClient, dispatched };
}

const PLUGIN = {
  id: "plug1", type: "plugin", uri: "ahp-customization:/plug1", name: "Plug One",
  enablement: [{ kind: "global", enabled: true }],
  children: [],
};

// ---- item 3: per-dispatch rejectionReason settlement ----

test("rejection settlement: a refused toggle settles at once with the host's reason, not a timeout", async () => {
  const fake = fakeSessionClient({ customizations: [PLUGIN], behaviour: "reject", reason: "session is archived" });
  const planned = await planToggle(fake.client, { sessionUri: SESSION_URI, customizationId: "plug1", enabled: false });
  const t0 = Date.now();
  const result = await dispatchToggle(fake.client, planned, 10000, CLIENT_ID);
  assert.ok(Date.now() - t0 < 3000, "settled from the echo, not the 10s verify window");
  assert.equal(result.verified, false);
  assert.equal(result.rejection, "session is archived");
  await planned.tracker.close();
});

test("rejection settlement: another client's refusal (same seq) is not ours", async () => {
  const fake = fakeSessionClient({ customizations: [PLUGIN], behaviour: "reject-foreign", reason: "not yours" });
  const planned = await planToggle(fake.client, { sessionUri: SESSION_URI, customizationId: "plug1", enabled: false });
  const result = await dispatchToggle(fake.client, planned, 400, CLIENT_ID);
  assert.equal(result.verified, false);
  assert.equal(result.rejection, undefined); // fell through to the plain verify timeout
  await planned.tracker.close();
});

test("rejection settlement: a refused archive dispatch surfaces the reason", async () => {
  const fake = fakeSessionClient({ behaviour: "reject", reason: "session has an active client" });
  const planned = await planArchive(fake.client, { sessionUri: SESSION_URI, isArchived: true });
  const result = await dispatchArchive(fake.client, planned, 10000, CLIENT_ID);
  assert.equal(result.verified, false);
  assert.equal(result.rejection, "session has an active client");
  await planned.tracker.close();
});

test("rejection settlement: a refused publish dispatch surfaces the reason", async () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    const bundle = loadBundle(dir);
    const fake = fakeSessionClient({ behaviour: "reject", reason: "active client limit reached" });
    const planned = await planPublish(fake.client, { sessionUri: SESSION_URI, bundle });
    const result = await dispatchPublish(fake.client, planned, { clientId: CLIENT_ID, enabled: true, verifyTimeoutMs: 10000 });
    assert.equal(result.verified, false);
    assert.equal(result.rejection, "active client limit reached");
    await planned.tracker.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- two-channel fake for the chat verbs (unqueue / draft / prompt) ----

function fakeChatHost(opts: {
  chat?: Record<string, unknown>;
  behaviour?: "echo" | "reject" | "silent";
  reason?: string;
} = {}) {
  const dispatched: { channel: string; action: unknown }[] = [];
  const subs = new Map<string, { queue: unknown[]; wake?: () => void; closed: boolean }>();
  const subFor = (uri: string) => {
    let s = subs.get(uri);
    if (!s) { s = { queue: [], closed: false }; subs.set(uri, s); }
    return s;
  };
  const push = (uri: string, ev: unknown) => { const s = subFor(uri); s.queue.push(ev); s.wake?.(); };
  let seq = 0;
  const sessionState = {
    resource: SESSION_URI, provider: "copilot", title: "T", status: 1, lifecycle: "ready",
    activeClients: [], chats: [{ resource: CHAT_URI }], defaultChat: CHAT_URI, customizations: [],
  };
  const chatState = { resource: CHAT_URI, title: "Chat", turns: [], queuedMessages: [], ...(opts.chat ?? {}) };
  const client = {
    async subscribe(uri: string) {
      const s = subFor(uri);
      const subscription = {
        async *[Symbol.asyncIterator]() {
          while (!s.closed) {
            if (s.queue.length) { yield s.queue.shift(); continue; }
            await new Promise<void>((r) => { s.wake = r; });
          }
        },
      };
      return { result: { snapshot: { state: uri === SESSION_URI ? sessionState : chatState, serverSeq: 1 } }, subscription };
    },
    async unsubscribe(uri: string) { const s = subFor(uri); s.closed = true; s.wake?.(); },
    dispatch(channel: string, action: unknown) {
      dispatched.push({ channel, action });
      const mySeq = ++seq;
      const b = opts.behaviour ?? "echo";
      if (b === "echo") setTimeout(() => push(channel, { type: "action", params: { channel, action, serverSeq: 2 } }), 10);
      if (b === "reject") setTimeout(() => push(channel, {
        type: "action",
        params: { channel, action, serverSeq: 2, origin: { clientId: CLIENT_ID, clientSeq: mySeq }, rejectionReason: opts.reason ?? "the host said no" },
      }), 10);
      return { clientSeq: mySeq };
    },
  };
  return { client: client as unknown as AhpClient, dispatched };
}

test("rejection settlement: a refused send (queue mode) surfaces the reason", async () => {
  const fake = fakeChatHost({ behaviour: "reject", reason: "chat is read-only" });
  const planned = await planPrompt(fake.client, { sessionUri: SESSION_URI, text: "hello", mode: "queue" });
  const result = await dispatchPrompt(fake.client, planned, 10000, CLIENT_ID);
  assert.equal(result.sent, true);
  assert.equal(result.verified, false);
  assert.equal(result.rejection, "chat is read-only");
  await planned.chatTracker.close(); await planned.sessionTracker.close();
});

// ---- item 4: unqueue ----

test("buildPendingMessageRemovedAction: exact protocol shape", () => {
  assert.deepEqual(buildPendingMessageRemovedAction("queued", "p1"), { type: "chat/pendingMessageRemoved", kind: "queued", id: "p1" });
  assert.deepEqual(buildPendingMessageRemovedAction("steering", "p2"), { type: "chat/pendingMessageRemoved", kind: "steering", id: "p2" });
});

test("capability: pendingMessageRemoved allowed only on the gated chat channel", () => {
  const action = buildPendingMessageRemovedAction("queued", "p1");
  const msg = (channel: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action } });
  assert.throws(() => assertAllowed(msg(CHAT_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(CHAT_URI), { enabled: false, channels: new Set([CHAT_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set([CHAT_URI]) }), CapabilityDeniedError);
  assertAllowed(msg(CHAT_URI), { enabled: true, channels: new Set([CHAT_URI]) });
});

const QUEUED = [{ id: "p1", kind: "queued", message: { text: "later", origin: { kind: "user" } } }];
const STEERING = { id: "s1", kind: "steering", message: { text: "now", origin: { kind: "user" } } };

test("unqueue: plan + dispatch removes the queued message, verified by read-back", async () => {
  const fake = fakeChatHost({ chat: { queuedMessages: QUEUED } });
  const planned = await planUnqueue(fake.client, { sessionUri: SESSION_URI, pendingId: "p1", kind: "queued" });
  assert.equal(planned.plan.chatUri, CHAT_URI);
  const result = await dispatchUnqueue(fake.client, planned, 5000, CLIENT_ID);
  assert.equal(result.verified, true);
  assert.deepEqual(fake.dispatched, [{ channel: CHAT_URI, action: { type: "chat/pendingMessageRemoved", kind: "queued", id: "p1" } }]);
  await planned.chatTracker.close(); await planned.sessionTracker.close();
});

test("unqueue: steering message removes under its own kind", async () => {
  const fake = fakeChatHost({ chat: { queuedMessages: [STEERING], steeringMessage: STEERING } });
  const planned = await planUnqueue(fake.client, { sessionUri: SESSION_URI, pendingId: "s1", kind: "steering" });
  const result = await dispatchUnqueue(fake.client, planned, 5000, CLIENT_ID);
  assert.equal(result.verified, true);
  await planned.chatTracker.close(); await planned.sessionTracker.close();
});

test("unqueue canaries: unknown id refuses; kind mismatch refuses naming the real kind", async () => {
  const fake = fakeChatHost({ chat: { queuedMessages: QUEUED } });
  await assert.rejects(planUnqueue(fake.client, { sessionUri: SESSION_URI, pendingId: "nope", kind: "queued" }), CanaryError);
  await assert.rejects(planUnqueue(fake.client, { sessionUri: SESSION_URI, pendingId: "p1", kind: "steering" }), /is a queued message, not steering/);
});

test("unqueue: a refused removal settles as rejection", async () => {
  const fake = fakeChatHost({ chat: { queuedMessages: QUEUED }, behaviour: "reject", reason: "pending messages are locked" });
  const planned = await planUnqueue(fake.client, { sessionUri: SESSION_URI, pendingId: "p1", kind: "queued" });
  const result = await dispatchUnqueue(fake.client, planned, 10000, CLIENT_ID);
  assert.equal(result.verified, false);
  assert.equal(result.rejection, "pending messages are locked");
  await planned.chatTracker.close(); await planned.sessionTracker.close();
});

test("unqueue ticket: keyed, unqueue domain, binds host scope + session + id + kind", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-unqueue-ticket-"));
  try {
    const env: UnqueueTicketEnvelope = { v: 1, command: "unqueue", hostScope: "tunnel:spike", sessionUri: SESSION_URI, pendingId: "p1", kind: "queued" };
    const ticket = mintUnqueueTicket(dir, env);
    verifyTicket(dir, ticket, "unqueue", unqueueTicketPreimage(env), { what: "unqueue ticket" });
    assert.throws(() => verifyTicket(dir, ticket, "unqueue", unqueueTicketPreimage({ ...env, kind: "steering" })));
    assert.throws(() => verifyTicket(dir, ticket, "unqueue", unqueueTicketPreimage({ ...env, pendingId: "p2" })));
    assert.throws(() => verifyTicket(dir, ticket, "prompt", unqueueTicketPreimage(env))); // wrong domain
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- item 5: mark-read ----

test("buildIsReadChangedAction: exact protocol shape; capability gates it to the session channel", () => {
  assert.deepEqual(buildIsReadChangedAction(true), { type: "session/isReadChanged", isRead: true });
  const msg = (channel: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action: buildIsReadChangedAction(true) } });
  assert.throws(() => assertAllowed(msg(SESSION_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(CHAT_URI), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set([SESSION_URI]) });
});

test("mark-read: plan + dispatch flips the flag, verified by read-back; already-read refuses", async () => {
  const fake = fakeSessionClient({ status: 1 }); // status 1: unread, unarchived
  const planned = await planMarkRead(fake.client, { sessionUri: SESSION_URI, isRead: true });
  const result = await dispatchMarkRead(fake.client, planned, 5000, CLIENT_ID);
  assert.equal(result.verified, true);
  await planned.tracker.close();
  const readFake = fakeSessionClient({ status: 1 | 32 }); // IsRead bit set (SessionStatus.IsRead = 32)
  await assert.rejects(planMarkRead(readFake.client, { sessionUri: SESSION_URI, isRead: true }), /already read/);
});

test("mark-read ticket: keyed, mark-read domain, binds host scope + session + target", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-markread-ticket-"));
  try {
    const env: MarkReadTicketEnvelope = { v: 1, command: "mark-read", hostScope: "tunnel:spike", sessionUri: SESSION_URI, isRead: true };
    const ticket = mintMarkReadTicket(dir, env);
    verifyTicket(dir, ticket, "mark-read", markReadTicketPreimage(env), { what: "mark-read ticket" });
    assert.throws(() => verifyTicket(dir, ticket, "mark-read", markReadTicketPreimage({ ...env, isRead: false })));
    assert.throws(() => verifyTicket(dir, ticket, "archive", markReadTicketPreimage(env))); // wrong domain
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- item 6: draft ----

test("buildDraftChangedAction: set carries the draft; clear omits the field", () => {
  assert.deepEqual(buildDraftChangedAction("draft text"), { type: "chat/draftChanged", draft: { text: "draft text", origin: { kind: "user" } } });
  const clear = buildDraftChangedAction(undefined);
  assert.deepEqual(clear, { type: "chat/draftChanged" });
  assert.ok(!("draft" in clear));
});

test("capability: draftChanged allowed only on the gated chat channel", () => {
  const msg = (channel: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action: buildDraftChangedAction("x") } });
  assert.throws(() => assertAllowed(msg(CHAT_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set([CHAT_URI]) }), CapabilityDeniedError);
  assertAllowed(msg(CHAT_URI), { enabled: true, channels: new Set([CHAT_URI]) });
});

test("draft: set verifies on the held draft; clear verifies on its absence", async () => {
  const fake = fakeChatHost();
  const planned = await planDraft(fake.client, { sessionUri: SESSION_URI, text: "half-written thought" });
  const set = await dispatchDraft(fake.client, planned, 5000, CLIENT_ID);
  assert.equal(set.verified, true);
  await planned.chatTracker.close(); await planned.sessionTracker.close();

  const fake2 = fakeChatHost({ chat: { draft: { text: "old draft", origin: { kind: "user" } } } });
  const planned2 = await planDraft(fake2.client, { sessionUri: SESSION_URI, text: undefined });
  const cleared = await dispatchDraft(fake2.client, planned2, 5000, CLIENT_ID);
  assert.equal(cleared.verified, true);
  await planned2.chatTracker.close(); await planned2.sessionTracker.close();
});

test("draft canaries: clearing an absent draft and re-setting the held text refuse", async () => {
  const fake = fakeChatHost();
  await assert.rejects(planDraft(fake.client, { sessionUri: SESSION_URI, text: undefined }), /holds no draft/);
  const fake2 = fakeChatHost({ chat: { draft: { text: "same", origin: { kind: "user" } } } });
  await assert.rejects(planDraft(fake2.client, { sessionUri: SESSION_URI, text: "same" }), /already holds this exact draft/);
});

test("draft ticket: keyed, draft domain, binds the text hash (null for a clear)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-draft-ticket-"));
  try {
    const env: DraftTicketEnvelope = { v: 1, command: "draft", hostScope: "tunnel:spike", sessionUri: SESSION_URI, textSha256: "a".repeat(64), clear: false };
    const ticket = mintDraftTicket(dir, env);
    verifyTicket(dir, ticket, "draft", draftTicketPreimage(env), { what: "draft ticket" });
    assert.throws(() => verifyTicket(dir, ticket, "draft", draftTicketPreimage({ ...env, textSha256: "b".repeat(64) })));
    assert.throws(() => verifyTicket(dir, ticket, "draft", draftTicketPreimage({ ...env, clear: true, textSha256: null })));
    assert.throws(() => verifyTicket(dir, ticket, "send", draftTicketPreimage(env))); // wrong domain
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- registration: the new verbs are flags-validated, grouped, mutating ----

test("the three new verbs are registered commands and mutating commands", () => {
  for (const cmd of ["unqueue", "mark-read", "draft"]) {
    assert.ok(COMMANDS[cmd], `${cmd} in COMMANDS`);
    assert.ok(COMMANDS[cmd].bools.includes("--json"), `${cmd} --json`);
    assert.ok(MUTATING_COMMANDS.has(cmd), `${cmd} mutating`);
  }
  validateFlags("unqueue", ["--url", "ws://127.0.0.1:9191", "--session", SESSION_URI, "--pending-id", "p1", "--dry-run"]);
  validateFlags("mark-read", ["--url", "ws://127.0.0.1:9191", "--session", SESSION_URI, "--unread", "--confirm-sha256", "v1.x"]);
  validateFlags("draft", ["--url", "ws://127.0.0.1:9191", "--session", SESSION_URI, "--clear", "--dry-run"]);
  assert.throws(() => validateFlags("draft", ["--url", "ws://127.0.0.1:9191", "--session", SESSION_URI, "--bogus"]));
});

test("buildToggleAction still exact (regression pin)", () => {
  assert.deepEqual(buildToggleAction("plug1", [{ kind: "session", enabled: false }]),
    { type: "session/customizationToggled", id: "plug1", enablement: [{ kind: "session", enabled: false }] });
});
