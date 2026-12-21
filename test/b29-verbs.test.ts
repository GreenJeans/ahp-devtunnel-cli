import { test } from "node:test"; import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { RpcError } from "@microsoft/agent-host-protocol/client";
import { buildPublishAction, bundleResourceHandlers, dispatchPublish, loadBundle, locateInBundle, mintPublishTicket, planPublish, publishTicketPreimage, unwrapClientUri, type PublishTicketEnvelope } from "../src/publish.js";
import { dispatchDispose, disposeTicketPreimage, mintDisposeTicket, planDispose, sessionListed, type DisposeTicketEnvelope } from "../src/dispose.js";
import { assertAllowed, CapabilityDeniedError } from "../src/capability.js";
import { CanaryError } from "../src/prompt.js";
import { verifyTicket } from "../src/tickets.js";
import { classifyError } from "../src/json-output.js";
import { COMMANDS, validateFlags } from "../src/flags.js";
import { MUTATING_COMMANDS } from "../src/envelope.js";

const SESSION_URI = "ahp-session:/00000000-0000-4000-8000-0000000000bb";
const CLIENT_ID = "ahp-devtunnel-cli-test-0000";

function tmpBundle(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ahp-bundle-"));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  }
  return dir;
}
const BUNDLE_FILES = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "reader-set", version: "1.0.0", description: "reads things" }),
  "skills/surveyor/SKILL.md": "# surveyor\n",
  ".mcp.json": JSON.stringify({ mcpServers: {} }),
};

// ---- bundle loading ----

test("loadBundle: manifest name/version, derived URI, children expected", () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    const b = loadBundle(dir);
    assert.equal(b.name, "reader-set");
    assert.equal(b.version, "1.0.0");
    assert.equal(b.description, "reads things");
    assert.equal(b.uri, "ahp-devtunnel-cli://bundle/reader-set");
    assert.equal(b.files.length, 3);
    assert.equal(b.childrenExpected, true);
    assert.match(b.nonce, /^[0-9a-f]{64}$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadBundle: nonce is content-stable and change-sensitive; manifest-only bundle expects no children", () => {
  const dir = tmpBundle(BUNDLE_FILES);
  const manifestOnly = tmpBundle({ ".claude-plugin/plugin.json": JSON.stringify({ name: "bare" }) });
  try {
    const a = loadBundle(dir);
    assert.equal(loadBundle(dir).nonce, a.nonce);
    writeFileSync(join(dir, "skills/surveyor/SKILL.md"), "# surveyor v2\n");
    assert.notEqual(loadBundle(dir).nonce, a.nonce);
    const bare = loadBundle(manifestOnly);
    assert.equal(bare.childrenExpected, false);
    assert.equal(bare.version, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(manifestOnly, { recursive: true, force: true }); }
});

test("loadBundle: name override, unusable name, missing dir", () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    assert.equal(loadBundle(dir, "other-name").uri, "ahp-devtunnel-cli://bundle/other-name");
    assert.throws(() => loadBundle(dir, "bad/name"), /not usable in a bundle URI/);
    assert.throws(() => loadBundle(join(dir, "nope")), /not a directory/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- publish action + capability ----

test("buildPublishAction: exact protocol shape", () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    const b = loadBundle(dir);
    assert.deepEqual(buildPublishAction(CLIENT_ID, b, true), {
      type: "session/activeClientSet",
      activeClient: {
        clientId: CLIENT_ID, displayName: "ahp-devtunnel-cli", tools: [],
        customizations: [{ type: "plugin", uri: b.uri, name: "reader-set", version: "1.0.0", nonce: b.nonce, enablement: [{ kind: "global", enabled: true }] }],
      },
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("capability: activeClientSet allowed only on the gated session channel", () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    const action = buildPublishAction(CLIENT_ID, loadBundle(dir), true);
    const msg = (channel: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action } });
    assert.throws(() => assertAllowed(msg(SESSION_URI)), CapabilityDeniedError);
    assert.throws(() => assertAllowed(msg(SESSION_URI), { enabled: false, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
    assert.throws(() => assertAllowed(msg("ahp-session:/other"), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
    assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set([SESSION_URI]) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("capability: disposeSession is a WRITE-gated request method on the exact channel", () => {
  const msg = (channel: string) => ({ jsonrpc: "2.0", id: 7, method: "disposeSession", params: { channel } });
  assert.throws(() => assertAllowed(msg(SESSION_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(SESSION_URI), { enabled: false, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg("ahp-session:/other"), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set([SESSION_URI]) });
});

// ---- resource serving ----

test("bundle resources: list/read, wrapped URIs, escapes refused", async () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    const b = loadBundle(dir);
    const h = bundleResourceHandlers(b, CLIENT_ID);
    const root = await h.resourceList!({ channel: "ahp-root://", uri: b.uri } as never);
    assert.deepEqual(root.entries.map((e) => e.name).sort(), [".claude-plugin", ".mcp.json", "skills"]);
    const skill = await h.resourceRead!({ channel: "ahp-root://", uri: `${b.uri}/skills/surveyor/SKILL.md` } as never);
    assert.equal(skill.data, "# surveyor\n");
    assert.equal(skill.encoding, "utf-8");
    // The host's wrapped form unwraps to the same file.
    const wrapped = `vscode-agent-client://${CLIENT_ID}/ahp-devtunnel-cli!/bundle/reader-set/skills/surveyor/SKILL.md`;
    assert.equal(unwrapClientUri(wrapped, CLIENT_ID), `${b.uri}/skills/surveyor/SKILL.md`);
    const viaWrapped = await h.resourceRead!({ channel: "ahp-root://", uri: wrapped } as never);
    assert.equal(viaWrapped.data, "# surveyor\n");
    assert.equal(locateInBundle("ahp-devtunnel-cli://bundle/other/x", b, CLIENT_ID), undefined);
    assert.throws(() => h.resourceRead!({ channel: "ahp-root://", uri: `${b.uri}/../secret` } as never), /escapes bundle root|not a bundle URI/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- publish plan + dispatch against a fake host ----

/** Fake host: subscribe returns a canned session snapshot; on
 *  activeClientSet it "expands" the plugin (a customizationsChanged
 *  action carrying the plugin + one child) through the real reducer. */
function fakePublishClient(opts: { existing?: unknown[] } = {}) {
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
  let seq = 0; let handlers: unknown = null;
  const client = {
    async subscribe(uri: string) {
      const state = { resource: uri, provider: "copilot", title: "T", status: 1, lifecycle: "ready", activeClients: [], chats: [], customizations: opts.existing ?? [] };
      return { result: { snapshot: { state, serverSeq: 1 } }, subscription };
    },
    async unsubscribe() { closed = true; wake?.(); },
    setResourceRequestHandlers(h: unknown) { handlers = h; },
    dispatch(channel: string, action: { type: string; activeClient?: { customizations: Array<{ uri: string; name: string; nonce: string }> } }) {
      dispatched.push({ channel, action });
      if (action.type === "session/activeClientSet") {
        const pub = action.activeClient!.customizations[0];
        const expanded = [{
          id: "plug-pub", type: "plugin", uri: pub.uri, name: pub.name, nonce: pub.nonce,
          enablement: [{ kind: "global", enabled: true }],
          children: [{ id: "skill-pub", type: "skill", uri: `${pub.uri}/skills/surveyor`, name: "surveyor" }],
        }];
        setTimeout(() => push({ type: "action", params: { channel, action: { type: "session/customizationsChanged", customizations: expanded }, serverSeq: 2 } }), 10);
      }
      return { clientSeq: ++seq };
    },
  };
  return { client: client as unknown as AhpClient, dispatched, handlers: () => handlers };
}

test("publish: plan + dispatch verifies on the expanded read-back", async () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    const bundle = loadBundle(dir);
    const fake = fakePublishClient();
    const planned = await planPublish(fake.client, { sessionUri: SESSION_URI, bundle });
    assert.equal(planned.plan.existingNonce, null);
    const result = await dispatchPublish(fake.client, planned, { clientId: CLIENT_ID, enabled: true, verifyTimeoutMs: 5000 });
    assert.equal(result.verified, true);
    assert.equal(result.pluginId, "plug-pub");
    assert.equal(result.children, 1);
    assert.equal(fake.dispatched.length, 1);
    assert.equal(fake.handlers(), null); // handlers cleared on the way out
    await planned.tracker.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("publish: same content already published is a canary refusal; changed content passes", async () => {
  const dir = tmpBundle(BUNDLE_FILES);
  try {
    const bundle = loadBundle(dir);
    const existing = [{ id: "plug-pub", type: "plugin", uri: bundle.uri, name: bundle.name, nonce: bundle.nonce, enablement: [{ kind: "global", enabled: true }], children: [] }];
    await assert.rejects(planPublish(fakePublishClient({ existing }).client, { sessionUri: SESSION_URI, bundle }), CanaryError);
    const older = [{ ...existing[0], nonce: "f".repeat(64) }];
    const planned = await planPublish(fakePublishClient({ existing: older }).client, { sessionUri: SESSION_URI, bundle });
    assert.equal(planned.plan.existingNonce, "f".repeat(64));
    await planned.tracker.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- dispose plan + dispatch against a fake host ----

function fakeDisposeClient(opts: { status?: number; listed?: boolean; refuseWith?: RpcError } = {}) {
  const requests: { method: string; params: unknown }[] = [];
  const queue: unknown[] = [];
  let wake: (() => void) | undefined; let closed = false;
  let listed = opts.listed ?? true;
  const subscription = {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (queue.length) { yield queue.shift(); continue; }
        await new Promise<void>((r) => { wake = r; });
      }
    },
  };
  const client = {
    async subscribe(uri: string) {
      const state = { resource: uri, provider: "copilot", title: "Doomed", status: opts.status ?? 1, lifecycle: "ready", activeClients: [], chats: [], customizations: [] };
      return { result: { snapshot: { state, serverSeq: 1 } }, subscription };
    },
    async unsubscribe() { closed = true; wake?.(); },
    async request(method: string, params: unknown) {
      requests.push({ method, params });
      if (method === "disposeSession") {
        if (opts.refuseWith) throw opts.refuseWith;
        listed = false;
        return null;
      }
      if (method === "listSessions") return { items: listed ? [{ resource: SESSION_URI }] : [] };
      throw new Error(`unexpected request ${method}`);
    },
  };
  return { client: client as unknown as AhpClient, requests };
}

test("dispose: idle session plans, request verifies on catalogue absence", async () => {
  const fake = fakeDisposeClient({ status: 1 });
  const planned = await planDispose(fake.client, { sessionUri: SESSION_URI, force: false });
  assert.equal(planned.plan.busy, false);
  assert.equal(planned.plan.title, "Doomed");
  const result = await dispatchDispose(fake.client, planned, 5000);
  assert.equal(result.verified, true);
  assert.deepEqual(fake.requests.map((r) => r.method), ["disposeSession", "listSessions"]);
  assert.deepEqual(fake.requests[0].params, { channel: SESSION_URI });
  await planned.tracker.close();
});

test("dispose: busy session refuses without force (in-progress and input-needed), passes with it", async () => {
  for (const status of [8, 24]) {
    await assert.rejects(planDispose(fakeDisposeClient({ status }).client, { sessionUri: SESSION_URI, force: false }), /turn in flight/);
    const planned = await planDispose(fakeDisposeClient({ status }).client, { sessionUri: SESSION_URI, force: true });
    assert.equal(planned.plan.busy, true);
    await planned.tracker.close();
  }
});

test("dispose: host refusal propagates as RpcError and classifies host-refused", async () => {
  const fake = fakeDisposeClient({ refuseWith: new RpcError(-32009, "Only the session's owner can delete it.") });
  const planned = await planDispose(fake.client, { sessionUri: SESSION_URI, force: false });
  await assert.rejects(dispatchDispose(fake.client, planned, 1000), (e: unknown) => e instanceof RpcError && e.code === -32009);
  await planned.tracker.close();
  const c = classifyError(new RpcError(-32009, "Only the session's owner can delete it."));
  assert.equal(c.code, "host-refused");
  assert.equal(c.extra?.rpcCode, -32009);
  assert.match(c.message, /host refused the request/);
});

test("dispose: still-listed session is verified=false, not a success", async () => {
  const fake = fakeDisposeClient({ listed: true });
  // Host accepts the request but the row never leaves the catalogue.
  (fake.client as unknown as { request: unknown }).request = async (method: string) => {
    if (method === "disposeSession") return null;
    return { items: [{ resource: SESSION_URI }] };
  };
  const planned = await planDispose(fake.client, { sessionUri: SESSION_URI, force: false });
  const result = await dispatchDispose(fake.client, planned, 600);
  assert.equal(result.verified, false);
  await planned.tracker.close();
});

test("sessionListed: finds the row, pages, and reports absence", async () => {
  const fake = fakeDisposeClient({ listed: true });
  assert.equal(await sessionListed(fake.client, SESSION_URI), true);
  assert.equal(await sessionListed(fake.client, "ahp-session:/other"), false);
});

// ---- tickets: domain separation ----

test("publish/dispose tickets: keyed, domain-separated, host-bound by envelope", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-tickets-"));
  try {
    const pub: PublishTicketEnvelope = { v: 1, command: "publish", hostScope: "ws://127.0.0.1:9999", sessionUri: SESSION_URI, bundleUri: "ahp-devtunnel-cli://bundle/x", bundleName: "x", nonce: "a".repeat(64), enabled: true, holdMs: 0 };
    const pubTicket = mintPublishTicket(dir, pub);
    verifyTicket(dir, pubTicket, "publish", publishTicketPreimage(pub));
    assert.throws(() => verifyTicket(dir, pubTicket, "dispose", publishTicketPreimage(pub)), /ticket mismatch/);
    assert.throws(() => verifyTicket(dir, pubTicket, "publish", publishTicketPreimage({ ...pub, nonce: "b".repeat(64) })), /ticket mismatch/);
    const dis: DisposeTicketEnvelope = { v: 1, command: "dispose", hostScope: "ws://127.0.0.1:9999", sessionUri: SESSION_URI, force: false };
    const disTicket = mintDisposeTicket(dir, dis);
    verifyTicket(dir, disTicket, "dispose", disposeTicketPreimage(dis));
    assert.throws(() => verifyTicket(dir, disTicket, "publish", disposeTicketPreimage(dis)), /ticket mismatch/);
    assert.throws(() => verifyTicket(dir, disTicket, "dispose", disposeTicketPreimage({ ...dis, force: true })), /ticket mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- flags + envelope registration ----

test("flags: publish and dispose validate; both are mutating commands", () => {
  validateFlags("publish", ["--url", "ws://127.0.0.1:9191", "--session", SESSION_URI, "--bundle", "bdir", "--dry-run", "--json"]);
  validateFlags("publish", ["--tunnel", "spike", "--session", SESSION_URI, "--bundle", "bdir", "--hold", "30", "--confirm-sha256", "v1.x"]);
  assert.throws(() => validateFlags("publish", ["--tunnel", "spike", "--session", SESSION_URI, "stray", "--dry-run"]));
  validateFlags("dispose", ["--url", "ws://127.0.0.1:9191", "--session", SESSION_URI, "--force", "--confirm-sha256", "v1.x", "--json"]);
  assert.throws(() => validateFlags("dispose", ["--tunnel", "spike", "--session", SESSION_URI, "--hold", "3", "--dry-run"]));
  assert.ok(COMMANDS.publish.bools.includes("--json"));
  assert.ok(COMMANDS.dispose.bools.includes("--json"));
  assert.ok(MUTATING_COMMANDS.has("publish"));
  assert.ok(MUTATING_COMMANDS.has("dispose"));
});
