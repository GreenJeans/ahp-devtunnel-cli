import { test } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import { RpcError, type AhpClient } from "@microsoft/agent-host-protocol/client";
import { McpCore } from "../src/mcp/core.js";
import { McpContext, type HostConnection } from "../src/mcp/context.js";
import { buildTools } from "../src/mcp/tools.js";
import { loadBundle } from "../src/publish.js";
import {
  checkStandingEnvelope, envelopeLive, envelopeSpendCount, envelopeStatus, listEnvelopeIds,
  mintStandingEnvelope, readStandingEnvelope, revokeStandingEnvelope, spendStandingEnvelope,
  StandingEnvelopeError, uriCoveredBy,
} from "../src/standing-envelope.js";
import { CliError } from "../src/json-output.js";

const SCOPE = "ws://127.0.0.1:19331";
const SESSION = "ahp-session:/11111111-1111-4111-8111-111111111111";
const CHAT = "ahp-chat:/c1";
const SEAT = "seat-test";
type AnyRec = Record<string, any>;

// ---- FakeHost (the H1 harness shape, trimmed to what H2 drives) -------------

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
  completeTurns = true;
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
        if (host.rejectNextDispatch) {
          const reason = host.rejectNextDispatch; host.rejectNextDispatch = undefined;
          setTimeout(() => host.push(channel, action, reason, clientSeq), 1);
          return { clientSeq };
        }
        host.apply(channel, action);
        setTimeout(() => host.push(channel, action), 1);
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
          case "createSession": host.sessions.set(params.channel, host.sessionState(params.channel, "Created")); return null;
          case "createChat": {
            host.chats.set(params.chat, host.chatState(params.chat));
            const s = host.sessions.get(params.channel)!; s.chats = [{ resource: params.chat }]; s.defaultChat = params.chat;
            return null;
          }
          case "disposeSession": host.sessions.delete(params.channel); return null;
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

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "ahp-h2-env-"));
  writeFileSync(join(dir, ".write-enabled"), "", { mode: 0o600 });
  writeFileSync(join(dir, ".write-sessions"), `${SESSION}\n`, { mode: 0o600 });
  const host = new FakeHost();
  const ctx = new McpContext({
    seat: SEAT, stateDir: dir, policyActive: false, lifecyclePollMs: 10,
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
  async function call(name: string, args: AnyRec = {}): Promise<AnyRec> {
    const myId = ++id;
    core.handle({ jsonrpc: "2.0", id: myId, method: "tools/call", params: { name, arguments: args } });
    for (let i = 0; i < 6000; i++) {
      const r = sent.find((m) => m.id === myId);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 5));
    }
    throw new Error(`tool ${name} did not answer`);
  }
  const log = () => existsSync(join(dir, ".action-log.jsonl")) ? readFileSync(join(dir, ".action-log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { dir, host, ctx, core, call, log, cleanup: async () => { await ctx.closeAll(); rmSync(dir, { recursive: true, force: true }); } };
}
const structured = (r: AnyRec) => r.result.structuredContent;
const isError = (r: AnyRec) => r.result.isError === true;
const mint = (dir: string, over: Partial<Parameters<typeof mintStandingEnvelope>[1]> = {}) =>
  mintStandingEnvelope(dir, { seat: SEAT, hostScope: SCOPE, actions: ["mark_read", "set_draft"], ...over });

// ---- module level -----------------------------------------------------------

test("module: first mint creates a private nested state dir and later mints reuse the secret", () => {
  const root = mkdtempSync(join(tmpdir(), "ahp-h2-mod-"));
  try {
    const dir = join(root, "fresh", "state");
    const first = mint(dir);
    const path = join(dir, ".ticket-secret");
    const secret = readFileSync(path);
    if (process.platform !== "win32") {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    const second = mint(dir);
    assert.deepEqual(readFileSync(path), secret);
    for (const m of [first, second]) assert.deepEqual(readStandingEnvelope(dir, m.id), m);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cli: envelope mint succeeds when the state home does not exist yet", () => {
  const root = mkdtempSync(join(tmpdir(), "ahp-h2-cli-"));
  try {
    const home = join(root, "nested", "state-home");
    const run = spawnSync(process.execPath,
      ["--import", "tsx", join(ROOT, "src", "cli.ts"), "envelope", "mint",
       "--seat", "dirfix", "--url", "ws://127.0.0.1:19331", "--actions", "mark_read"],
      { cwd: ROOT, encoding: "utf8", timeout: 30_000,
        env: { ...process.env, AHP_DEVTUNNEL_HOME: home } });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.ok(existsSync(join(home, ".ticket-secret")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("module: mint defaults, id shape, signed round-trip, tamper refuses as forged", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-h2-mod-"));
  try {
    const m = mint(dir);
    assert.match(m.id, /^env\.\d+\.[0-9a-f]{16}$/);
    assert.equal(m.budget, 200);
    assert.equal(m.expiresAtMs - m.issuedAtMs, 24 * 60 * 60 * 1000);
    assert.deepEqual(listEnvelopeIds(dir), [m.id]);
    const back = readStandingEnvelope(dir, m.id);
    assert.equal(back.mac, m.mac);
    assert.equal(envelopeStatus(dir, back), "active");
    // Tamper: raise the budget in the file — verification must fail.
    const path = join(dir, "envelopes", `${m.id}.json`);
    const stored = JSON.parse(readFileSync(path, "utf8"));
    stored.budget = 999999;
    writeFileSync(path, JSON.stringify(stored));
    assert.throws(() => readStandingEnvelope(dir, m.id), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-forged");
    // A path-shaped id is not an id.
    assert.throws(() => readStandingEnvelope(dir, "../secret"), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-not-found");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("module: mint refuses never-enveloped and unknown actions, and files coverage without a URI allowlist", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-h2-mod-"));
  try {
    for (const bad of ["new_session", "dispose_session", "dispose_chat", "files_delete"]) {
      assert.throws(
        () => mintStandingEnvelope(dir, { seat: SEAT, hostScope: SCOPE, actions: [bad] }),
        (e: unknown) => e instanceof CliError && /never covered/.test(e.message), bad,
      );
    }
    assert.throws(() => mintStandingEnvelope(dir, { seat: SEAT, hostScope: SCOPE, actions: ["explode"] }), /unknown or non-envelopable/);
    assert.throws(() => mintStandingEnvelope(dir, { seat: SEAT, hostScope: SCOPE, actions: ["files_write"] }), /no --uri allowlist/);
    assert.throws(() => mintStandingEnvelope(dir, { seat: SEAT, hostScope: SCOPE, actions: ["mark_read"], budget: 0 }), /--budget/);
    assert.deepEqual(listEnvelopeIds(dir), [], "a refused mint writes nothing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("module: check matrix — seat, host, revoked, expired, action, budget; spend counts and persists", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-h2-mod-"));
  try {
    const t0 = 1_700_000_000_000;
    const m = mintStandingEnvelope(dir, { seat: SEAT, hostScope: SCOPE, actions: ["mark_read"], budget: 2, expiresInMs: 60_000 }, t0);
    const ok = { seat: SEAT, hostScope: SCOPE, action: "mark_read", now: t0 + 1000 };
    assert.equal(checkStandingEnvelope(dir, m.id, ok).remaining, 2);
    assert.throws(() => checkStandingEnvelope(dir, m.id, { ...ok, seat: "other-seat" }), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-seat-mismatch");
    assert.throws(() => checkStandingEnvelope(dir, m.id, { ...ok, hostScope: "ws://127.0.0.1:9999" }), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-host-mismatch");
    assert.throws(() => checkStandingEnvelope(dir, m.id, { ...ok, action: "set_draft" }), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-action-not-covered");
    assert.throws(() => checkStandingEnvelope(dir, m.id, { ...ok, now: t0 + 60_000 }), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-expired");
    // Spends: two recorded, third admission refuses exhausted; the
    // count is claim files on disk, so it survives any restart.
    assert.deepEqual(spendStandingEnvelope(dir, m.id, { action: "mark_read", target: SESSION, seat: SEAT, server: "srv" }), { spent: 1, remaining: 1 });
    assert.deepEqual(spendStandingEnvelope(dir, m.id, { action: "mark_read", target: SESSION, seat: SEAT, server: "srv" }), { spent: 2, remaining: 0 });
    assert.equal(envelopeSpendCount(dir, m.id), 2);
    assert.equal(envelopeStatus(dir, readStandingEnvelope(dir, m.id), t0 + 1000), "exhausted");
    assert.throws(() => checkStandingEnvelope(dir, m.id, ok), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-exhausted");
    assert.throws(() => spendStandingEnvelope(dir, m.id, { action: "mark_read", target: SESSION, seat: SEAT, server: "srv" }), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-exhausted");
    // Revocation outranks everything else.
    revokeStandingEnvelope(dir, m.id);
    assert.equal(envelopeStatus(dir, readStandingEnvelope(dir, m.id), t0 + 1000), "revoked");
    assert.equal(envelopeLive(dir, m.id, t0 + 1000), false);
    assert.throws(() => checkStandingEnvelope(dir, m.id, ok), (e: unknown) => e instanceof StandingEnvelopeError && e.problem === "envelope-revoked");
    // The spend claims carry the audit record.
    const claims = readdirSync(join(dir, "envelopes", `${m.id}.spends`)).filter((f) => f.startsWith("spend-"));
    assert.equal(claims.length, 2);
    const rec = JSON.parse(readFileSync(join(dir, "envelopes", `${m.id}.spends`, claims[0]), "utf8"));
    assert.equal(rec.envelope, m.id); assert.equal(rec.action, "mark_read"); assert.equal(rec.seat, SEAT);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("module: URI coverage is exact-or-under at a path boundary", () => {
  const allow = ["file:///ws", "ahp-session:/abc"];
  assert.equal(uriCoveredBy(allow, "file:///ws"), true);
  assert.equal(uriCoveredBy(allow, "file:///ws/deep/file.txt"), true);
  assert.equal(uriCoveredBy(allow, "file:///ws2/file.txt"), false, "a sibling sharing a string prefix is NOT covered");
  assert.equal(uriCoveredBy(allow, "file:///other"), false);
  assert.equal(uriCoveredBy(allow, "ahp-session:/abc"), true);
  assert.equal(uriCoveredBy([], "file:///ws"), false);
});

// ---- tool level ---------------------------------------------------------------

test("enveloped mark_read + set_draft succeed with no ticket; spends recorded; action log carries the envelope id", async () => {
  const h = harness();
  try {
    const m = mint(h.dir);
    const r1 = await h.call("mark_read", { session: SESSION, isRead: true, envelope: m.id });
    assert.equal(isError(r1), false, JSON.stringify(r1));
    const r2 = await h.call("set_draft", { session: SESSION, text: "draft one", envelope: m.id });
    assert.equal(isError(r2), false, JSON.stringify(r2));
    assert.equal(envelopeSpendCount(h.dir, m.id), 2);
    const lines = h.log().filter((l: AnyRec) => l.envelope === m.id);
    assert.ok(lines.some((l: AnyRec) => l.command === "mcp:mark_read" && l.phase === "outcome" && l.result === "ok"));
    assert.ok(lines.some((l: AnyRec) => l.command === "mcp:set_draft"));
    assert.ok(lines.every((l: AnyRec) => l.seat === SEAT && l.ticket === null), "enveloped lines carry the envelope, not a ticket");
  } finally { await h.cleanup(); }
});

test("enveloped send_turn completes a turn and spends once", async () => {
  const h = harness();
  try {
    const m = mint(h.dir, { actions: ["send_turn"] });
    // Generous turn timeout: under full-suite load the host starves
    // timers; the fake host completes in ~15ms when scheduled.
    const r = await h.call("send_turn", { session: SESSION, text: "hello under envelope", envelope: m.id, timeoutSeconds: 60 });
    assert.equal(isError(r), false, JSON.stringify(r));
    assert.equal(structured(r).completed, true);
    assert.equal(structured(r).reply, "scripted reply");
    assert.equal(envelopeSpendCount(h.dir, m.id), 1);
  } finally { await h.cleanup(); }
});

test("admission matrix: neither, both, never-enveloped tool, action not covered, wrong seat", async () => {
  const h = harness();
  try {
    const neither = await h.call("mark_read", { session: SESSION, isRead: true });
    assert.equal(isError(neither), true);
    const m = mint(h.dir, { actions: ["mark_read"] });
    const both = await h.call("mark_read", { session: SESSION, isRead: true, envelope: m.id, ticket: "v1.whatever" });
    assert.equal(isError(both), true);
    assert.match(structured(both).message, /not both/);
    const dispose = await h.call("dispose_session", { session: SESSION, envelope: m.id });
    assert.equal(isError(dispose), true);
    assert.match(structured(dispose).message, /never covered by a standing envelope/);
    assert.equal(h.host.sessions.has(SESSION), true, "nothing was disposed");
    const notCovered = await h.call("set_draft", { session: SESSION, text: "x", envelope: m.id });
    assert.equal(isError(notCovered), true);
    assert.equal(structured(notCovered).error, "envelope-action-not-covered");
    const foreign = mint(h.dir, { seat: "another-seat", actions: ["set_draft"] });
    const wrongSeat = await h.call("set_draft", { session: SESSION, text: "x", envelope: foreign.id });
    assert.equal(isError(wrongSeat), true);
    assert.equal(structured(wrongSeat).error, "envelope-seat-mismatch");
    assert.equal(envelopeSpendCount(h.dir, m.id), 0, "refusals spend nothing");
    assert.equal(envelopeSpendCount(h.dir, foreign.id), 0);
    assert.equal(h.host.dispatched.length, 0, "no refusal dispatched anything");
  } finally { await h.cleanup(); }
});

test("budget countdown at the tool layer; exhaustion refuses with envelope-exhausted and no ticketless fallback", async () => {
  const h = harness();
  try {
    const m = mint(h.dir, { actions: ["set_draft"], budget: 2 });
    for (const text of ["one", "two"]) {
      const r = await h.call("set_draft", { session: SESSION, text, envelope: m.id });
      assert.equal(isError(r), false, JSON.stringify(r));
    }
    const third = await h.call("set_draft", { session: SESSION, text: "three", envelope: m.id });
    assert.equal(isError(third), true);
    assert.equal(structured(third).error, "envelope-exhausted");
    assert.equal(envelopeSpendCount(h.dir, m.id), 2);
  } finally { await h.cleanup(); }
});

test("a host refusal under an envelope spends nothing (non-burn)", async () => {
  const h = harness();
  try {
    const m = mint(h.dir, { actions: ["archive_session"] });
    h.host.rejectNextDispatch = "archiving is disabled on this host";
    const r = await h.call("archive_session", { session: SESSION, archived: true, envelope: m.id });
    assert.equal(isError(r), true);
    assert.equal(structured(r).error, "host-refused");
    assert.equal(envelopeSpendCount(h.dir, m.id), 0);
    const ok = await h.call("archive_session", { session: SESSION, archived: true, envelope: m.id });
    assert.equal(isError(ok), false, JSON.stringify(ok));
    assert.equal(envelopeSpendCount(h.dir, m.id), 1);
  } finally { await h.cleanup(); }
});

test("expiry and revocation refuse at the tool layer with their own classes", async () => {
  const h = harness();
  try {
    const short = mint(h.dir, { actions: ["mark_read"], expiresInMs: 60 });
    await new Promise((res) => setTimeout(res, 90));
    const expired = await h.call("mark_read", { session: SESSION, isRead: true, envelope: short.id });
    assert.equal(isError(expired), true);
    assert.equal(structured(expired).error, "envelope-expired");
    const m = mint(h.dir, { actions: ["mark_read"] });
    revokeStandingEnvelope(h.dir, m.id);
    const revoked = await h.call("mark_read", { session: SESSION, isRead: true, envelope: m.id });
    assert.equal(isError(revoked), true);
    assert.equal(structured(revoked).error, "envelope-revoked");
    const ghost = await h.call("mark_read", { session: SESSION, isRead: true, envelope: "env.1700000000000.0123456789abcdef" });
    assert.equal(isError(ghost), true);
    assert.equal(structured(ghost).error, "envelope-not-found");
  } finally { await h.cleanup(); }
});

test("one active envelope per (seat, host): a second refuses while the first is live; revoking the first releases the binding", async () => {
  const h = harness();
  try {
    const first = mint(h.dir, { actions: ["mark_read"] });
    const second = mint(h.dir, { actions: ["mark_read"] });
    const r1 = await h.call("mark_read", { session: SESSION, isRead: true, envelope: first.id });
    assert.equal(isError(r1), false, JSON.stringify(r1));
    const clash = await h.call("mark_read", { session: SESSION, isRead: false, envelope: second.id });
    assert.equal(isError(clash), true);
    assert.equal(structured(clash).error, "envelope-binding");
    assert.equal(envelopeSpendCount(h.dir, second.id), 0);
    revokeStandingEnvelope(h.dir, first.id);
    const r2 = await h.call("mark_read", { session: SESSION, isRead: false, envelope: second.id });
    assert.equal(isError(r2), false, JSON.stringify(r2));
    assert.equal(envelopeSpendCount(h.dir, second.id), 1);
  } finally { await h.cleanup(); }
});

test("files under envelope: allowlist enforced per target, move checks both ends, delete refuses an envelope", async () => {
  const h = harness();
  try {
    const m = mint(h.dir, { actions: ["files_write", "files_move"], uriAllowlist: ["file:///ws"] });
    const data = Buffer.from("enveloped bytes\n");
    const inside = await h.call("files_write", { uri: "file:///ws/env.txt", dataBase64: data.toString("base64"), envelope: m.id });
    assert.equal(isError(inside), false, JSON.stringify(inside));
    assert.equal(h.host.files.get("file:///ws/env.txt")?.data?.toString(), "enveloped bytes\n");
    const outside = await h.call("files_write", { uri: "file:///elsewhere/x.txt", dataBase64: data.toString("base64"), envelope: m.id });
    assert.equal(isError(outside), true);
    assert.equal(structured(outside).error, "envelope-uri-not-allowed");
    assert.equal(h.host.files.has("file:///elsewhere/x.txt"), false);
    const sibling = await h.call("files_write", { uri: "file:///ws2/x.txt", dataBase64: data.toString("base64"), envelope: m.id });
    assert.equal(isError(sibling), true, "string-prefix sibling must not pass the boundary check");
    const mv = await h.call("files_move", { source: "file:///ws/env.txt", destination: "file:///elsewhere/y.txt", envelope: m.id });
    assert.equal(isError(mv), true);
    assert.equal(structured(mv).error, "envelope-uri-not-allowed");
    assert.equal(h.host.files.has("file:///ws/env.txt"), true, "the refused move moved nothing");
    const del = await h.call("files_delete", { uri: "file:///ws/env.txt", envelope: m.id });
    assert.equal(isError(del), true);
    assert.match(structured(del).message, /never covered/);
    assert.equal(envelopeSpendCount(h.dir, m.id), 1, "only the verified write spent");
  } finally { await h.cleanup(); }
});

test("answer_question under an envelope still refuses a tool-confirmation payload, before admission, spending nothing", async () => {
  const h = harness();
  try {
    const m = mint(h.dir, { actions: ["answer_question"] });
    const r = await h.call("answer_question", { session: SESSION, gateId: "tool-1", payloadText: JSON.stringify({ approve: true }), envelope: m.id });
    assert.equal(isError(r), true);
    assert.match(structured(r).message, /never exposed/);
    assert.equal(h.host.dispatched.length, 0);
    assert.equal(envelopeSpendCount(h.dir, m.id), 0);
  } finally { await h.cleanup(); }
});

test("enveloped publish logs the bundle sha256 in the action log", async () => {
  const h = harness();
  const bundleDir = mkdtempSync(join(tmpdir(), "ahp-h2-bundle-"));
  try {
    mkdirSync(join(bundleDir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(bundleDir, "skills/surveyor"), { recursive: true });
    writeFileSync(join(bundleDir, ".claude-plugin/plugin.json"), JSON.stringify({ name: "reader-set", version: "1.0.0" }));
    writeFileSync(join(bundleDir, "skills/surveyor/SKILL.md"), "# surveyor\n");
    const bundle = loadBundle(bundleDir);
    const m = mint(h.dir, { actions: ["publish_bundle"] });
    const r = await h.call("publish_bundle", { session: SESSION, bundleDir, envelope: m.id });
    assert.equal(isError(r), false, JSON.stringify(r));
    assert.equal(envelopeSpendCount(h.dir, m.id), 1);
    const line = h.log().find((l: AnyRec) => l.command === "mcp:publish_bundle" && l.phase === "intent");
    assert.equal(line.envelope, m.id);
    assert.equal(line.params.bundleSha256, bundle.nonce, "the bundle content sha256 rides the action log on enveloped publishes");
  } finally { rmSync(bundleDir, { recursive: true, force: true }); await h.cleanup(); }
});
