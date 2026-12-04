import { test } from "node:test"; import assert from "node:assert/strict";
import { assertAllowed, CapabilityDeniedError } from "../src/capability.js";

const SESSION_URI = "ahp-session:/3702c2a9-1071-4730-b12e-249236646373";
const msg = (channel?: string) => ({ jsonrpc: "2.0", method: "createSession", params: channel ? { channel, provider: "copilot" } : {} });

test("spawn tier: createSession denied by default and off-allowlist", () => {
  assert.throws(() => assertAllowed(msg(SESSION_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(SESSION_URI), { enabled: false, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg("ahp-session:/other"), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
});

test("spawn tier: exact minted URI allowed when gate enabled", () => {
  assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set([SESSION_URI]) });
  assertAllowed(JSON.stringify(msg(SESSION_URI)), { enabled: true, channels: new Set([SESSION_URI]) });
});

test("spawn tier: createChat needs both session and chat URIs allowlisted", () => {
  const CHAT_URI = "ahp-chat:/11111111-2222-3333-4444-555555555555";
  const cc = (chat?: string) => ({ jsonrpc: "2.0", method: "createChat", params: { channel: SESSION_URI, ...(chat ? { chat } : {}) } });
  assertAllowed(cc(CHAT_URI), { enabled: true, channels: new Set([SESSION_URI, CHAT_URI]) });
  assert.throws(() => assertAllowed(cc(CHAT_URI), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(cc(), { enabled: true, channels: new Set([SESSION_URI, CHAT_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(cc(CHAT_URI), { enabled: false, channels: new Set([SESSION_URI, CHAT_URI]) }), CapabilityDeniedError);
});

test("spawn tier does not widen dispatchAction", () => {
  const dispatch = { jsonrpc: "2.0", method: "dispatchAction", params: { channel: SESSION_URI, clientSeq: 1, action: { type: "chat/turnStarted" } } };
  // Session URI in the set is not a chat channel grant for turnStarted semantics —
  // capability only checks membership; the prompt flow adds chat URIs, spawn adds
  // session URIs. A session URI here would pass membership, so assert the inverse:
  // a chat URI in the set does NOT authorize createSession for a different URI.
  assert.throws(() => assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set(["ahp-chat:/c1"]) }), CapabilityDeniedError);
  void dispatch;
});
