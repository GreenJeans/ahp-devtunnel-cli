import { test, mock, before, after, beforeEach } from "node:test"; import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { PROTOCOL_VERSIONS_OFFERED, rootActiveSessions, main } from "../src/cli.js";
import { formatResolution, renderResolution } from "../src/resolve.js";
import { formatAutomationEntry, formatAutomationRun, formatTriggerDefinition, fetchAutomationRuns, listTriggerDefinitions, subscribeAutomations } from "../src/automations.js";
import { buildQueuedMessagesReorderedAction, dispatchReorder, mintReorderTicket, pendingOrder, planReorder, reorderTicketPreimage, type ReorderTicketEnvelope } from "../src/reorder.js";
import { dispatchDisposeChat, disposeChatTicketPreimage, mintDisposeChatTicket, planDisposeChat, type DisposeChatTicketEnvelope } from "../src/dispose-chat.js";
import { assertAllowed, CapabilityDeniedError, READ_METHODS } from "../src/capability.js";
import { CanaryError } from "../src/prompt.js";
import { verifyTicket } from "../src/tickets.js";
import { COMMANDS, validateFlags } from "../src/flags.js";
import { MUTATING_COMMANDS } from "../src/envelope.js";
import { composeStatus, observeSession } from "../src/session-status.js";
import { parseDirectUrl, resolveDirectToken, TOKEN_ENV } from "../src/direct.js";
import { openDirectTransport } from "../src/direct-transport.js";
import { bundleResourceHandlers, loadBundle, unwrapClientUri, locateInBundle, type LoadedBundle } from "../src/publish.js";
import { flattenCustomizations } from "../src/customizations.js";
import { Secret } from "../src/github-device-auth.js";
import { CliError } from "../src/json-output.js";

const SESSION_URI = "ahp-session:/00000000-0000-4000-8000-0000000000b3";
const CHAT_URI = "ahp-chat:/c1";
const CLIENT_ID = "ahp-devtunnel-cli-test-0000";
const SCOPE = "ws://127.0.0.1:9191/";

// ---- item 5: negotiation breadth ----

test("negotiation: the offered list is the library derivation plus ahpc's older tail, pinned", () => {
  assert.deepEqual([...PROTOCOL_VERSIONS_OFFERED], ["1.1.0", "1.0.0", "0.10.0", "0.9.0", "0.8.0", "0.7.0"]);
});

// ---- item 1: spawn pre-flight rendering ----

const SCHEMA = {
  type: "object" as const,
  properties: {
    model: { type: "string" as const, title: "Model" },
    effort: { type: "string" as const, title: "Effort", enum: ["low", "high"] },
    baseBranch: { type: "string" as const, title: "Base Branch", enumDynamic: true },
  },
  required: ["baseBranch"],
};

test("resolve rendering: clean resolve — spec values and host defaults each named as such", () => {
  const r = renderResolution(
    { provider: "claude", config: { model: "opus" } },
    { schema: SCHEMA, values: { model: "opus", effort: "high" } },
  );
  assert.equal(r.provider.spec, "claude");
  assert.equal(r.provider.inherited, false);
  const byKey = new Map(r.rows.map((row) => [row.key, row]));
  assert.equal(byKey.get("model")?.source, "spec");
  assert.equal(byKey.get("model")?.value, "opus");
  assert.equal(byKey.get("effort")?.source, "host-default");
  assert.equal(byKey.get("effort")?.value, "high");
  assert.equal(byKey.get("baseBranch")?.source, "unresolved");
  assert.equal(byKey.get("baseBranch")?.enumDynamic, true);
  assert.deepEqual(r.unknownSpecKeys, []);
});

test("resolve rendering: a spec key the host's schema does not know is named, not dropped", () => {
  const r = renderResolution(
    { provider: "claude", config: { model: "opus", bogusField: 1 } },
    { schema: SCHEMA, values: { model: "opus" } },
  );
  assert.deepEqual(r.unknownSpecKeys, ["bogusField"]);
  const lines = formatResolution(r);
  assert.ok(lines.some((l) => l.includes("bogusField") && l.includes("NOT IN THE HOST'S SCHEMA")), lines.join("\n"));
});

test("resolve rendering: the Dec-18 inheritance case — no provider in spec renders as a HOST DEFAULT line", () => {
  // The 2026-12-18 failure: a spec with no provider silently inherited
  // the host default (then the folder-trust-broken antigravity lane).
  const r = renderResolution(
    { config: {} },
    { schema: SCHEMA, values: { provider: "antigravity-claude", effort: "low" } },
  );
  assert.equal(r.provider.inherited, true);
  assert.equal(r.provider.spec, null);
  assert.equal(r.provider.hostResolved, "antigravity-claude");
  const lines = formatResolution(r);
  assert.ok(lines[0].includes("antigravity-claude") && lines[0].includes("HOST DEFAULT"), lines[0]);
  assert.ok(lines.some((l) => l.includes("effort") && l.includes("HOST DEFAULT")), lines.join("\n"));
  // And when the host does not name its default either, the line still
  // says the inheritance happens — it never goes quiet.
  const r2 = renderResolution({ config: {} }, { schema: SCHEMA, values: {} });
  assert.ok(formatResolution(r2)[0].includes("inherits the host's default provider"), formatResolution(r2)[0]);
});

// ---- item 2: automations read half ----

test("automations: the read-half methods are READ tier; every automation write stays refused", () => {
  for (const m of ["listAutomationTriggerDefinitions", "fetchAutomationRuns"]) {
    assert.ok(READ_METHODS.has(m), m);
    assert.doesNotThrow(() => assertAllowed({ jsonrpc: "2.0", method: m, params: { channel: "ahp-root://" } }));
  }
  for (const m of ["runAutomation", "createAutomation", "updateAutomation", "removeAutomation"]) {
    assert.throws(() => assertAllowed({ jsonrpc: "2.0", method: m, params: { channel: "ahp-automations://" } }), CapabilityDeniedError, m);
  }
  // The catalogue actions a client could dispatch to mutate automations
  // are not in the WRITE action set either.
  assert.throws(() => assertAllowed(
    { jsonrpc: "2.0", method: "dispatchAction", params: { channel: "ahp-automations://", action: { type: "automation/createRequested" } } },
    { enabled: true, channels: new Set(["ahp-automations://"]) },
  ), CapabilityDeniedError);
});

test("automations: formatters render definitions, entries, and runs", () => {
  assert.match(formatTriggerDefinition({
    type: "github.pr", title: "GitHub PR", description: "Pull request events",
    events: [{ id: "opened" }, { id: "closed" }] as never,
    configSchema: { type: "object", properties: { repo: { type: "string", title: "Repo" } } },
  }), /trigger github\.pr title="GitHub PR" events=opened,closed config=repo/);
  const entry = {
    resource: "ahp-automation:/a1",
    definition: { title: "Nightly", message: { text: "go" }, session: {}, enabled: true, triggers: [{ id: "t1", kind: "schedule" }] },
    nextRunAt: "2026-12-22T09:00:00.000Z", runCount: 3,
    runs: [{ resource: "ahp-automation-run:/r1", automation: "ahp-automation:/a1", origin: { kind: "trigger" }, lifecycle: { status: "completed" }, sessionCount: 1, primarySession: "ahp-session:/s1" }],
  } as never;
  assert.match(formatAutomationEntry(entry), /automation ahp-automation:\/a1 title="Nightly" enabled=true triggers=schedule runs=3/);
  assert.match(formatAutomationRun((entry as { runs: unknown[] }).runs[0] as never), /run ahp-automation-run:\/r1 status=completed origin=trigger sessions=1 primary=ahp-session:\/s1/);
});

/** Fake automations host: catalogue snapshot with one entry holding a
 *  one-run window + cursor; fetchAutomationRuns pushes an automation/set
 *  with a second run and no cursor (the page landed). */
function fakeAutomationClient() {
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
  const entryWith = (runs: unknown[], cursor?: string) => ({
    resource: "ahp-automation:/a1",
    definition: { title: "Nightly", message: { text: "go" }, session: {}, enabled: true, triggers: [] },
    runs, ...(cursor ? { runsNextCursor: cursor } : {}),
    operations: [],
  });
  const run1 = { resource: "ahp-automation-run:/r1", automation: "ahp-automation:/a1", origin: { kind: "trigger" }, lifecycle: { status: "completed" }, sessionCount: 1 };
  const run2 = { resource: "ahp-automation-run:/r2", automation: "ahp-automation:/a1", origin: { kind: "manual" }, lifecycle: { status: "failed" }, sessionCount: 1 };
  const requests: { method: string; params: unknown }[] = [];
  const client = {
    async subscribe(uri: string) {
      assert.equal(uri, "ahp-automations://");
      return { result: { snapshot: { state: { entries: [entryWith([run1], "cur-1")] }, serverSeq: 1 } }, subscription };
    },
    async unsubscribe() { closed = true; wake?.(); },
    async request(method: string, params: unknown) {
      requests.push({ method, params });
      if (method === "fetchAutomationRuns") {
        setTimeout(() => push({ type: "action", params: { channel: "ahp-automations://", action: { type: "automation/set", automation: entryWith([run1, run2]) }, serverSeq: 2 } }), 10);
        return {};
      }
      if (method === "listAutomationTriggerDefinitions") return { items: [{ type: "t", title: "T", events: [] }] };
      throw new Error(`unexpected request ${method}`);
    },
  };
  return { client: client as unknown as AhpClient, requests };
}

test("automations: fetchAutomationRuns waits for the page to land on the channel", async () => {
  const fake = fakeAutomationClient();
  const tracker = await subscribeAutomations(fake.client);
  assert.ok(tracker);
  const defs = await listTriggerDefinitions(fake.client);
  assert.equal(defs.length, 1);
  const { entry, pageLanded } = await fetchAutomationRuns(fake.client, tracker, "ahp-automation:/a1", { settleMs: 2000 });
  assert.equal(pageLanded, true);
  assert.equal(entry?.runs.length, 2);
  assert.deepEqual(fake.requests.map((r) => r.method), ["listAutomationTriggerDefinitions", "fetchAutomationRuns"]);
  await tracker.close();
});

// ---- item 3: dispose-chat ----

const DC_ENV: DisposeChatTicketEnvelope = { v: 1, command: "dispose-chat", hostScope: SCOPE, sessionUri: SESSION_URI, chatUri: CHAT_URI, force: false };

test("dispose-chat ticket: mint/verify round trip; envelope tampering fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-b31-dc-"));
  try {
    const t = mintDisposeChatTicket(dir, DC_ENV);
    assert.doesNotThrow(() => verifyTicket(dir, t, "dispose-chat", disposeChatTicketPreimage(DC_ENV)));
    assert.throws(() => verifyTicket(dir, t, "dispose-chat", disposeChatTicketPreimage({ ...DC_ENV, force: true })));
    assert.throws(() => verifyTicket(dir, t, "dispose-chat", disposeChatTicketPreimage({ ...DC_ENV, chatUri: "ahp-chat:/other" })));
    assert.throws(() => verifyTicket(dir, t, "dispose", disposeChatTicketPreimage(DC_ENV))); // wrong domain
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Two-channel fake for dispose-chat: session state lists CHAT_URI (+
 *  optionally a second chat); disposeChat pushes session/chatRemoved. */
function fakeDisposeChatHost(opts: { activeTurn?: unknown; chats?: string[] } = {}) {
  const subs = new Map<string, { queue: unknown[]; wake?: () => void; closed: boolean }>();
  const subFor = (uri: string) => { let s = subs.get(uri); if (!s) { s = { queue: [], closed: false }; subs.set(uri, s); } return s; };
  const push = (uri: string, ev: unknown) => { const s = subFor(uri); s.queue.push(ev); s.wake?.(); };
  const chatUris = opts.chats ?? [CHAT_URI];
  const sessionState = {
    resource: SESSION_URI, provider: "copilot", title: "T", status: 1, lifecycle: "ready",
    activeClients: [], chats: chatUris.map((resource) => ({ resource })), defaultChat: CHAT_URI, customizations: [],
  };
  const chatState = { resource: CHAT_URI, title: "Chat", turns: [], queuedMessages: [], ...(opts.activeTurn !== undefined ? { activeTurn: opts.activeTurn } : {}) };
  const requests: { method: string; params: unknown }[] = [];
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
    async request(method: string, params: { channel?: string }) {
      requests.push({ method, params });
      if (method === "disposeChat") {
        setTimeout(() => push(SESSION_URI, { type: "action", params: { channel: SESSION_URI, action: { type: "session/chatRemoved", chat: params.channel }, serverSeq: 2 } }), 10);
        return {};
      }
      throw new Error(`unexpected request ${method}`);
    },
  };
  return { client: client as unknown as AhpClient, requests };
}

test("dispose-chat: plan resolves the default chat; a busy chat refuses without force", async () => {
  const busy = fakeDisposeChatHost({ activeTurn: { id: "t1", responseParts: [] } });
  await assert.rejects(planDisposeChat(busy.client, { sessionUri: SESSION_URI, chatUri: null, force: false }),
    (e: unknown) => e instanceof CanaryError && /turn in flight/.test((e as Error).message));
  const forced = fakeDisposeChatHost({ activeTurn: { id: "t1", responseParts: [] } });
  const planned = await planDisposeChat(forced.client, { sessionUri: SESSION_URI, chatUri: null, force: true });
  assert.equal(planned.plan.chatUri, CHAT_URI);
  assert.equal(planned.plan.isDefault, true);
  assert.equal(planned.plan.busy, true);
  await planned.chatTracker.close(); await planned.sessionTracker.close();
});

test("dispose-chat: an unknown chat refuses in the canary", async () => {
  const fake = fakeDisposeChatHost();
  await assert.rejects(planDisposeChat(fake.client, { sessionUri: SESSION_URI, chatUri: "ahp-chat:/nope", force: true }),
    (e: unknown) => e instanceof CanaryError && /not one of session/.test((e as Error).message));
});

test("dispose-chat: dispatch verifies by read-back — the chat leaves the session's list", async () => {
  const fake = fakeDisposeChatHost();
  const planned = await planDisposeChat(fake.client, { sessionUri: SESSION_URI, chatUri: null, force: false });
  const r = await dispatchDisposeChat(fake.client, planned, 3000);
  assert.equal(r.verified, true);
  assert.deepEqual(fake.requests, [{ method: "disposeChat", params: { channel: CHAT_URI } }]);
  await planned.chatTracker.close(); await planned.sessionTracker.close();
});

test("dispose-chat capability: the request method is WRITE-tier, exact channel only", () => {
  const msg = (channel: string) => ({ jsonrpc: "2.0", method: "disposeChat", params: { channel } });
  assert.throws(() => assertAllowed(msg(CHAT_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(CHAT_URI), { enabled: false, channels: new Set([CHAT_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(CHAT_URI), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assert.doesNotThrow(() => assertAllowed(msg(CHAT_URI), { enabled: true, channels: new Set([CHAT_URI]) }));
});

// ---- item 4: reorder ----

const RO_ENV: ReorderTicketEnvelope = { v: 1, command: "reorder", hostScope: SCOPE, sessionUri: SESSION_URI, order: ["b", "a"] };

test("reorder: action shape and ticket round trip", () => {
  assert.deepEqual(buildQueuedMessagesReorderedAction(["b", "a"]), { type: "chat/queuedMessagesReordered", order: ["b", "a"] });
  const dir = mkdtempSync(join(tmpdir(), "ahp-b31-ro-"));
  try {
    const t = mintReorderTicket(dir, RO_ENV);
    assert.doesNotThrow(() => verifyTicket(dir, t, "reorder", reorderTicketPreimage(RO_ENV)));
    assert.throws(() => verifyTicket(dir, t, "reorder", reorderTicketPreimage({ ...RO_ENV, order: ["a", "b"] })));
    assert.throws(() => verifyTicket(dir, t, "unqueue", reorderTicketPreimage(RO_ENV))); // wrong domain
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Two-channel fake with a two-message queue; dispatch echoes through
 *  the real chatReducer (which applies the reorder), or rejects. */
function fakeQueueHost(opts: { behaviour?: "echo" | "reject" | "silent"; ids?: string[] } = {}) {
  const subs = new Map<string, { queue: unknown[]; wake?: () => void; closed: boolean }>();
  const subFor = (uri: string) => { let s = subs.get(uri); if (!s) { s = { queue: [], closed: false }; subs.set(uri, s); } return s; };
  const push = (uri: string, ev: unknown) => { const s = subFor(uri); s.queue.push(ev); s.wake?.(); };
  let seq = 0;
  const ids = opts.ids ?? ["a", "b"];
  const sessionState = {
    resource: SESSION_URI, provider: "copilot", title: "T", status: 1, lifecycle: "ready",
    activeClients: [], chats: [{ resource: CHAT_URI }], defaultChat: CHAT_URI, customizations: [],
  };
  const chatState = {
    resource: CHAT_URI, title: "Chat", turns: [],
    queuedMessages: ids.map((id) => ({ id, kind: "queued", message: { text: `m-${id}` } })),
  };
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
      const mySeq = ++seq;
      const b = opts.behaviour ?? "echo";
      if (b === "echo") setTimeout(() => push(channel, { type: "action", params: { channel, action, serverSeq: 2 } }), 10);
      if (b === "reject") setTimeout(() => push(channel, {
        type: "action",
        params: { channel, action, serverSeq: 2, origin: { clientId: CLIENT_ID, clientSeq: mySeq }, rejectionReason: "queue is locked" },
      }), 10);
      return { clientSeq: mySeq };
    },
  };
  return { client: client as unknown as AhpClient };
}

test("reorder: canary accepts an exact permutation and refuses everything else, naming why", async () => {
  const ok = fakeQueueHost();
  const planned = await planReorder(ok.client, { sessionUri: SESSION_URI, order: ["b", "a"] });
  assert.deepEqual(planned.plan.current, ["a", "b"]);
  await planned.chatTracker.close(); await planned.sessionTracker.close();

  const cases: [string[], RegExp][] = [
    [["a", "b"], /already in the ticketed order/],
    [["b", "a", "x"], /not in the queue: x/],
    [["b"], /omits pending ids: a/],
    [["b", "b"], /more than once/],
  ];
  for (const [order, re] of cases) {
    const fake = fakeQueueHost();
    await assert.rejects(planReorder(fake.client, { sessionUri: SESSION_URI, order }),
      (e: unknown) => e instanceof CanaryError && re.test((e as Error).message), order.join(","));
  }
  const empty = fakeQueueHost({ ids: [] });
  await assert.rejects(planReorder(empty.client, { sessionUri: SESSION_URI, order: ["a"] }),
    (e: unknown) => e instanceof CanaryError && /no pending messages/.test((e as Error).message));
});

test("reorder: dispatch verifies by read-back; a host refusal settles with its reason", async () => {
  const fake = fakeQueueHost();
  const planned = await planReorder(fake.client, { sessionUri: SESSION_URI, order: ["b", "a"] });
  const r = await dispatchReorder(fake.client, planned, 5000, CLIENT_ID);
  assert.equal(r.verified, true);
  assert.deepEqual(pendingOrder(planned.chatTracker.state), ["b", "a"]);
  await planned.chatTracker.close(); await planned.sessionTracker.close();

  const rejecting = fakeQueueHost({ behaviour: "reject" });
  const planned2 = await planReorder(rejecting.client, { sessionUri: SESSION_URI, order: ["b", "a"] });
  const r2 = await dispatchReorder(rejecting.client, planned2, 5000, CLIENT_ID);
  assert.equal(r2.verified, false);
  assert.equal(r2.rejection, "queue is locked");
  await planned2.chatTracker.close(); await planned2.sessionTracker.close();
});

// ---- registration census ----

test("the four new verbs are registered; the two writes are mutating, the two reads are not", () => {
  for (const cmd of ["resolve", "automations", "dispose-chat", "reorder"]) {
    assert.ok(COMMANDS[cmd], `${cmd} in COMMANDS`);
    assert.ok(COMMANDS[cmd].bools.includes("--json"), `${cmd} --json`);
  }
  assert.ok(MUTATING_COMMANDS.has("dispose-chat"));
  assert.ok(MUTATING_COMMANDS.has("reorder"));
  assert.ok(!MUTATING_COMMANDS.has("resolve"));
  assert.ok(!MUTATING_COMMANDS.has("automations"));
  validateFlags("dispose-chat", ["--url", "ws://127.0.0.1:9191", "--session", SESSION_URI, "--dry-run"]);
  validateFlags("reorder", ["--url", "ws://127.0.0.1:9191", "--session", SESSION_URI, "--order", "a,b", "--confirm-sha256", "v1.x"]);
  validateFlags("resolve", ["--url", "ws://127.0.0.1:9191", "--spec-file", "s.json"]);
  validateFlags("automations", ["--url", "ws://127.0.0.1:9191", "runs", "--automation", "ahp-automation:/a1"]);
  validateFlags("spawn", ["--url", "ws://127.0.0.1:9191", "--spec-file", "s.json", "--check"]);
  assert.throws(() => validateFlags("automations", ["--url", "ws://127.0.0.1:9191", "list", "extra"]));
  assert.throws(() => validateFlags("resolve", ["--url", "ws://127.0.0.1:9191", "--bogus"]));
});

// ---- item 7 (F2): agents root-form shape ----

test("rootActiveSessions: array as-is; the SDK host's map shape contributes its values; garbage is empty", () => {
  const a = { resource: "ahp-session:/a", modifiedAt: "2026-12-21T00:00:02.000Z" };
  const b = { resource: "ahp-session:/b", modifiedAt: "2026-12-21T00:00:01.000Z" };
  assert.deepEqual(rootActiveSessions({ activeSessions: [a, b] }), [a, b]);
  // The demo host's root state carries activeSessions as a keyed map.
  assert.deepEqual(rootActiveSessions({ activeSessions: { "ahp-session:/a": a, "ahp-session:/b": b } }), [a, b]);
  assert.deepEqual(rootActiveSessions({ activeSessions: { x: { nope: 1 }, y: null } }), []);
  assert.deepEqual(rootActiveSessions({ activeSessions: "nope" }), []);
  assert.deepEqual(rootActiveSessions({}), []);
  assert.deepEqual(rootActiveSessions(null), []);
});

// ---- item 8 (F3): host-gone reconciliation ----
// The mark comes from the host's own signals only: listSessions is a
// SUBSET on real hosts (the sessions fixture's ad-hoc spawn is live,
// gate-blocked, and unlisted), so listing absence proves nothing. A
// snapshot lifecycle of "disposed" is the host declaring the session
// let go; observeSession/composeStatus carry it through for the row.

test("host-gone signal: observeSession + composeStatus carry the host's lifecycle word through", async () => {
  const fakeFor = (lifecycle: string) => {
    const state = { resource: SESSION_URI, provider: "demo", title: "T", status: 1, lifecycle, activeClients: [], chats: [], customizations: [] };
    const client = {
      async subscribe() {
        const subscription = { async *[Symbol.asyncIterator]() { /* snapshot only */ } };
        return { result: { snapshot: { state, serverSeq: 1 } }, subscription };
      },
      async unsubscribe() { /* noop */ },
    };
    return client as unknown as AhpClient;
  };
  const disposed = composeStatus(await observeSession(await fakeFor("disposed"), SESSION_URI), undefined).composed;
  assert.equal(disposed.lifecycle, "disposed");
  assert.equal(disposed.status, "idle"); // the tombstone still composes a live-looking status — the mark is what saves the list
  const ready = composeStatus(await observeSession(await fakeFor("ready"), SESSION_URI), undefined).composed;
  assert.equal(ready.lifecycle, "ready");
});

// ---- items 12 + 13: tokenless decision and ?tkn= transport ----

test("parseDirectUrl: a lone ?tkn= is extracted; label/url stay token-free; every other query refuses", () => {
  const t = parseDirectUrl("ws://127.0.0.1:58265/?tkn=sekrit-token-1");
  assert.equal(t.label, "ws://127.0.0.1:58265");
  assert.equal(t.url, "ws://127.0.0.1:58265/");
  assert.ok(!t.url.includes("sekrit"), "the token never enters the scope/log form of the URL");
  assert.equal(t.socketUrl, "ws://127.0.0.1:58265/?tkn=sekrit-token-1");
  assert.equal(t.queryToken?.reveal(), "sekrit-token-1");
  for (const raw of [
    "ws://127.0.0.1:58265/?token=sekrit-token-1",
    "ws://127.0.0.1:58265/?tkn=sekrit-token-1&x=1",
    "ws://127.0.0.1:58265/?tkn=",
    "ws://127.0.0.1:58265/?tkn=a&tkn=b",
    "wss://host.example/?",
  ]) {
    assert.throws(() => parseDirectUrl(raw), (e: unknown) => e instanceof CliError && e.code === "usage" && /query string/.test((e as Error).message) && !(e as Error).message.includes("sekrit"), raw);
  }
});

test("resolveDirectToken: a missing token is a usage error (tokenless is --no-token's explicit opt-in, never an omission)", async () => {
  await assert.rejects(resolveDirectToken(undefined, {}), /--no-token for a tokenless loopback host/);
  const env = await resolveDirectToken(undefined, { [TOKEN_ENV]: "from-env" });
  assert.equal(env.source, "env");
  assert.equal(env.token.reveal(), "from-env");
});

// ---- mock direct host for the F1 + transport tests ----

const HOME = mkdtempSync(join(tmpdir(), "ahp-b31-state-"));
process.env.AHP_DEVTUNNEL_HOME = HOME;

let wss: WebSocketServer; let port = 0;
let sessionStatus = 8; // InProgress
let flipOnSecondSubscribe = false;
let subscribeCount = 0;
let lastUpgrade: { url?: string; authorization?: string } = {};

const WS_SESSION = "ahp-session:/00000000-0000-4000-8000-0000000000f1";
const sessionState = () => ({
  resource: WS_SESSION, provider: "demo", title: "F1 session", status: sessionStatus,
  lifecycle: "ready", activeClients: [], chats: [], customizations: [],
});

before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket, req) => {
    lastUpgrade = { url: req.url, authorization: req.headers.authorization };
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string } };
      const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result }));
      if (f.method === "initialize") return reply({ protocolVersion: "1.1.0", serverSeq: 1, snapshots: [] });
      if (f.method === "subscribe" && f.params?.channel === WS_SESSION) {
        subscribeCount++;
        if (flipOnSecondSubscribe && subscribeCount >= 2) sessionStatus = 1; // Idle
        return reply({ snapshot: { state: sessionState(), serverSeq: 1 } });
      }
      if (f.id !== undefined) return reply({});
    });
  });
});
after(() => { wss.close(); rmSync(HOME, { recursive: true, force: true }); });
beforeEach(() => { sessionStatus = 8; flipOnSecondSubscribe = false; subscribeCount = 0; lastUpgrade = {}; delete process.env[TOKEN_ENV]; });

interface Run { exitCode: number | undefined; lines: string[]; err: string }
async function runMain(argv: string[]): Promise<Run> {
  const lines: string[] = []; const errs: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => { lines.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { errs.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  try { await main(argv); return { exitCode: process.exitCode, lines, err: errs.join("\n") }; }
  finally { mock.restoreAll(); process.exitCode = prior; }
}

// ---- item 6 (F1): wait converges on snapshot truth, not the event shape ----

test("wait (F1): a host that never emits the flip as an action still converges — the snapshot refresh sees it", async () => {
  flipOnSecondSubscribe = true; // the demo-host shape: state moves, no action carries it
  const r = await runMain(["wait", "--url", `ws://127.0.0.1:${port}`, "--no-token", "--session", WS_SESSION, "--until", "idle", "--timeout", "8"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.ok(r.lines.some((l) => l.startsWith("reached status=idle")), r.lines.join("\n"));
  assert.ok(subscribeCount >= 2, "wait re-read the snapshot");
});

test("wait (F1 control): a status that never flips still times out honestly", async () => {
  const r = await runMain(["wait", "--url", `ws://127.0.0.1:${port}`, "--no-token", "--session", WS_SESSION, "--until", "idle", "--timeout", "1"]);
  assert.equal(r.exitCode, 2, r.err);
  assert.ok(r.lines.some((l) => l.startsWith("TIMEOUT status=in_progress")), r.lines.join("\n"));
});

// ---- item 13 live: the socket presents ?tkn=, not Bearer ----

test("direct transport: a ?tkn= target opens with the token in the query and no Bearer header", async () => {
  const transport = await openDirectTransport(parseDirectUrl(`ws://127.0.0.1:${port}/?tkn=query-token-9`), {});
  assert.match(lastUpgrade.url ?? "", /\?tkn=query-token-9$/);
  assert.equal(lastUpgrade.authorization, undefined);
  // A file/env token still rides as Bearer, and the URL stays clean.
  const t2 = await openDirectTransport(parseDirectUrl(`ws://127.0.0.1:${port}/`), { token: new Secret("bearer-token-9") });
  assert.equal(lastUpgrade.url, "/");
  assert.equal(lastUpgrade.authorization, "Bearer bearer-token-9");
  await transport.close?.().catch(() => {});
  await t2.close?.().catch(() => {});
});

test("item 12 at the CLI surface: --no-token opts in explicitly; omission and contradiction both refuse", async () => {
  sessionStatus = 1; // Idle: the wait below reaches at once when the connect works
  const ok = await runMain(["wait", "--url", `ws://127.0.0.1:${port}`, "--no-token", "--session", WS_SESSION, "--until", "idle", "--timeout", "3"]);
  assert.equal(ok.exitCode, undefined, ok.err);
  assert.equal(lastUpgrade.authorization, undefined);
  // No flag, no token anywhere: the historical fail-fast refusal, by name.
  const omitted = await runMain(["wait", "--url", `ws://127.0.0.1:${port}`, "--session", WS_SESSION, "--until", "idle", "--timeout", "3"]);
  assert.equal(omitted.exitCode, 1);
  assert.match(omitted.err + omitted.lines.join("\n"), /--no-token for a tokenless loopback host/);
  // --no-token plus an ambient env token is contradictory input.
  process.env[TOKEN_ENV] = "ambient-token";
  const contra = await runMain(["wait", "--url", `ws://127.0.0.1:${port}`, "--no-token", "--session", WS_SESSION, "--until", "idle", "--timeout", "3"]);
  assert.equal(contra.exitCode, 1);
  assert.match(contra.err + contra.lines.join("\n"), /--no-token contradicts another token source/);
});

test("direct transport (item 12): tokenless reaches loopback only; non-loopback refuses before any socket", async () => {
  const t = await openDirectTransport(parseDirectUrl(`ws://127.0.0.1:${port}/`), {});
  assert.equal(lastUpgrade.authorization, undefined);
  assert.equal(lastUpgrade.url, "/");
  await t.close?.().catch(() => {});
  await assert.rejects(openDirectTransport(parseDirectUrl("wss://8.8.8.8:9191/"), {}),
    (e: unknown) => e instanceof CliError && e.code === "usage" && /loopback IP literal/.test((e as Error).message));
});

// ---- item 14: resourceResolve — the method the VS Code host sends first ----

test("publish handlers: resourceResolve stats the bundle root and files; misses refuse NotFound", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-b31-bundle-"));
  try {
    mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(dir, "skills", "marker"), { recursive: true });
    writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "b31probe", version: "1.0.0" }));
    writeFileSync(join(dir, "skills", "marker", "SKILL.md"), "# marker\n");
    const bundle = loadBundle(dir);
    const h = bundleResourceHandlers(bundle, CLIENT_ID);
    assert.ok(h.resourceResolve, "the resolve handler exists (its absence was the interop failure)");
    const root = await h.resourceResolve!({ channel: "ahp-root://", uri: bundle.uri } as never);
    assert.equal(root.type, "directory");
    assert.equal(root.uri, bundle.uri);
    const file = await h.resourceResolve!({ channel: "ahp-root://", uri: `${bundle.uri}/skills/marker/SKILL.md` } as never);
    assert.equal(file.type, "file");
    assert.equal(file.size, 9);
    assert.match(String(file.etag), /^W\/"9-\d+"$/);
    // The VS Code host's wrapped form resolves too.
    const wrapped = await h.resourceResolve!({ channel: "ahp-root://", uri: `vscode-agent-client://${CLIENT_ID}/ahp-devtunnel-cli/bundle/b31probe` } as never);
    assert.equal(wrapped.type, "directory");
    const grab = async (fn: () => unknown): Promise<unknown> => { try { await fn(); } catch (e) { return e; } throw new Error("expected a throw"); };
    const miss = await grab(() => h.resourceResolve!({ channel: "ahp-root://", uri: `${bundle.uri}/nope.md` } as never)) as { code?: number };
    assert.equal((miss as { code: number }).code, -32008);
    const outside = await grab(() => h.resourceResolve!({ channel: "ahp-root://", uri: "file:///etc/passwd" } as never)) as { code?: number };
    assert.equal((outside as { code: number }).code, -32008);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- item 14: the read-back shape — VS Code plugins carry no `id` ----

test("flattenCustomizations: an id-less plugin (the VS Code host's shape) stays visible, children parented by its uri", () => {
  // Verbatim shape from the live wire capture: the
  // plugin entry has uri + nonce + load + children, and NO id. The
  // pre-fix flatten skipped it entirely, so publish's read-back
  // reported pluginId=null children=0 for a sync the host completed.
  const rows = flattenCustomizations([
    {
      type: "plugin", uri: "ahp-devtunnel-cli://bundle/b31probe", name: "b31probe", version: "1.0.0",
      nonce: "b150f7dad644", load: { kind: "loaded" }, enablement: [{ kind: "global", enabled: true }],
      children: [{ type: "skill", id: "file:///x/skills/b31marker/SKILL.md", uri: "file:///x/skills/b31marker/SKILL.md", name: "b31marker" }],
    },
    { type: "directory", id: "file:///c:/skills", uri: "file:///c:/skills", name: "skills", children: [] },
  ]);
  const plugin = rows.find((r) => r.type === "plugin");
  assert.ok(plugin, "the plugin row exists");
  assert.equal(plugin.id, "ahp-devtunnel-cli://bundle/b31probe");
  assert.equal(plugin.load, "loaded");
  const child = rows.find((r) => r.type === "skill");
  assert.equal(child?.parentId, plugin.id);
  // Entries with neither id nor uri are still skipped.
  assert.equal(flattenCustomizations([{ type: "skill", name: "ghost" }]).length, 0);
});

// ---- item 14 (pre-diagnosis pin): the VS Code host's wrapped URI shape ----

test("publish unwrap: the VS Code standalone host's wrapped bundle URI maps back into the bundle", () => {
  // From VSCODE-SPAWN-RETEST-DONE-2026-12-21: the host's plugin
  // manager addressed the bundle as
  // vscode-agent-client://<clientId>/ahp-devtunnel-cli/bundle/<name>
  // (clientId in the authority, no "!" marker — unlike the reference host's shape).
  const bundle = { uri: "ahp-devtunnel-cli://bundle/spawnprobe-zq7" } as LoadedBundle;
  const wrapped = `vscode-agent-client://${CLIENT_ID}/ahp-devtunnel-cli/bundle/spawnprobe-zq7`;
  assert.equal(unwrapClientUri(wrapped, CLIENT_ID), "ahp-devtunnel-cli://bundle/spawnprobe-zq7");
  assert.deepEqual(locateInBundle(wrapped, bundle, CLIENT_ID), { rel: "" });
  assert.deepEqual(locateInBundle(`${wrapped}/skills/marker/SKILL.md`, bundle, CLIENT_ID), { rel: "skills/marker/SKILL.md" });
  // The reference host's shape keeps working.
  const ahpdWrapped = `vscode-agent-client://${CLIENT_ID}/ahp-devtunnel-cli!/bundle/spawnprobe-zq7`;
  assert.equal(unwrapClientUri(ahpdWrapped, CLIENT_ID), "ahp-devtunnel-cli://bundle/spawnprobe-zq7");
});
