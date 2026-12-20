import { test } from "node:test"; import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { buildToggleAction, dispatchToggle, mintToggleTicket, planToggle, toggleTicketPreimage, type ToggleTicketEnvelope } from "../src/toggle.js";
import { assertAllowed, CapabilityDeniedError } from "../src/capability.js";
import { CanaryError } from "../src/prompt.js";
import { verifyTicket } from "../src/tickets.js";

const SESSION_URI = "ahp-session:/00000000-0000-4000-8000-0000000000aa";
const PLUGIN = {
  id: "plug1", type: "plugin", uri: "ahp-customization:/plug1", name: "Plug One",
  enablement: [{ kind: "global", enabled: true }],
  children: [{ id: "skill1", type: "skill", uri: "ahp-customization:/skill1", name: "Skill One" }],
};

/** Fake host: subscribe returns a canned session snapshot carrying the
 *  plugin; dispatch records and (echo=true) replays the action so the
 *  real session reducer applies it — the host's own semantics. */
function fakeClient(opts: { echo?: boolean; customizations?: unknown[] } = {}) {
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
      const state = { resource: uri, provider: "copilot", title: "T", status: 1, lifecycle: "ready", activeClients: [], chats: [], customizations: opts.customizations ?? [PLUGIN] };
      return { result: { snapshot: { state, serverSeq: 1 } }, subscription };
    },
    async unsubscribe() { closed = true; wake?.(); },
    dispatch(channel: string, action: unknown) {
      dispatched.push({ channel, action });
      if (opts.echo !== false) setTimeout(() => push({ type: "action", params: { channel, action, serverSeq: 2 } }), 10);
      return { clientSeq: ++seq };
    },
  };
  return { client: client as unknown as AhpClient, dispatched };
}

test("buildToggleAction: exact protocol shape", () => {
  assert.deepEqual(buildToggleAction("plug1", [{ kind: "session", enabled: false }]),
    { type: "session/customizationToggled", id: "plug1", enablement: [{ kind: "session", enabled: false }] });
});

test("capability: customizationToggled allowed only on the gated session channel", () => {
  const msg = (channel: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action: buildToggleAction("plug1", [{ kind: "session", enabled: false }]) } });
  assert.throws(() => assertAllowed(msg(SESSION_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(SESSION_URI), { enabled: false, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg("ahp-session:/other"), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set([SESSION_URI]) });
});

test("planToggle: computes the replacement from the current list; dispatches nothing", async () => {
  const { client, dispatched } = fakeClient();
  const planned = await planToggle(client, { sessionUri: SESSION_URI, customizationId: "plug1", enabled: false });
  assert.deepEqual(planned.plan.action, {
    type: "session/customizationToggled", id: "plug1",
    enablement: [{ kind: "session", enabled: false }, { kind: "global", enabled: true }],
  });
  assert.equal(dispatched.length, 0);
  await planned.tracker.close();
});

test("planToggle canaries: unknown id and already-in-target-state refuse", async () => {
  const { client } = fakeClient();
  await assert.rejects(planToggle(client, { sessionUri: SESSION_URI, customizationId: "nope", enabled: false }), CanaryError);
  await assert.rejects(planToggle(client, { sessionUri: SESSION_URI, customizationId: "plug1", enabled: true }), /already on/);
  // A child of an off container is effectively off: toggling it "off" is also a canary refusal.
  const offContainer = { ...PLUGIN, enablement: [{ kind: "global", enabled: false }] };
  const { client: c2 } = fakeClient({ customizations: [offContainer] });
  await assert.rejects(planToggle(c2, { sessionUri: SESSION_URI, customizationId: "skill1", enabled: false }), /already off/);
});

test("dispatchToggle: verified by read-back when the host applies the action", async () => {
  const { client, dispatched } = fakeClient();
  const planned = await planToggle(client, { sessionUri: SESSION_URI, customizationId: "plug1", enabled: false });
  const result = await dispatchToggle(client, planned, 3000);
  assert.equal(dispatched.length, 1);
  assert.equal(result.verified, true);
  assert.equal(result.effectiveAfter, false);
  await planned.tracker.close();
});

test("dispatchToggle: no host echo = unverified failure, not a warning", async () => {
  const { client } = fakeClient({ echo: false });
  const planned = await planToggle(client, { sessionUri: SESSION_URI, customizationId: "plug1", enabled: false });
  const result = await dispatchToggle(client, planned, 300);
  assert.equal(result.verified, false);
  assert.equal(result.effectiveAfter, true); // state unchanged
  await planned.tracker.close();
});

test("toggle ticket: keyed, toggle domain, binds host scope + session + id + target", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-toggle-ticket-"));
  try {
    const env: ToggleTicketEnvelope = { v: 1, command: "toggle", hostScope: "tunnel:spike", sessionUri: SESSION_URI, customizationId: "plug1", enabled: false };
    const ticket = mintToggleTicket(dir, env);
    verifyTicket(dir, ticket, "toggle", toggleTicketPreimage(env), { what: "toggle ticket" });
    // Any field change breaks it: target state, customization, host scope.
    assert.throws(() => verifyTicket(dir, ticket, "toggle", toggleTicketPreimage({ ...env, enabled: true })));
    assert.throws(() => verifyTicket(dir, ticket, "toggle", toggleTicketPreimage({ ...env, customizationId: "plug2" })));
    assert.throws(() => verifyTicket(dir, ticket, "toggle", toggleTicketPreimage({ ...env, hostScope: "tunnel:other" })));
    assert.throws(() => verifyTicket(dir, ticket, "archive", toggleTicketPreimage(env))); // wrong domain
    // The preimage is canonical JSON: key order in the literal is irrelevant.
    assert.equal(toggleTicketPreimage(env), toggleTicketPreimage({ enabled: false, customizationId: "plug1", sessionUri: SESSION_URI, hostScope: "tunnel:spike", command: "toggle", v: 1 } as ToggleTicketEnvelope));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
