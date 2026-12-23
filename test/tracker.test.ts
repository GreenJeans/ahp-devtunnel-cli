/** subscribeTracker subscribe bound:
 *  the read path had no timeout at any layer, so a host channel whose
 *  subscribe is never answered stalled the reader forever. The bound
 *  settles it as the existing snapshot-less outcome — null from
 *  subscribeTracker, `no session snapshot` from observeSession, the
 *  unreadable list for a chat — never as a hang. Fake clients are plain
 *  stubs: the tracker touches only subscribe/unsubscribe. */
import { test } from "node:test"; import assert from "node:assert/strict";
import type { SessionState } from "@microsoft/agent-host-protocol";
import { sessionReducer } from "@microsoft/agent-host-protocol";
import type { AhpClient, Subscription } from "@microsoft/agent-host-protocol/client";
import { SUBSCRIBE_TIMEOUT_MS, subscribeTracker } from "../src/tracker.js";
import { openSessionChats } from "../src/session-chats.js";
import { observeSession } from "../src/session-status.js";

const SESSION = "ahp-session:/mute";
const CHAT = "ahp-chat:/main";

/** A subscription that never yields and never ends. */
const silentSubscription = () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }) }) as unknown as Subscription;

/** A client whose subscribe never settles — the wedged host channel. */
function muteClient(unsubscribed: string[]): AhpClient {
  return {
    subscribe: () => new Promise<never>(() => {}),
    unsubscribe: async (uri: string) => { unsubscribed.push(uri); },
  } as unknown as AhpClient;
}

test("subscribeTracker: the bound is the follow connect precedent (10s)", () => {
  assert.equal(SUBSCRIBE_TIMEOUT_MS, 10_000);
});

test("subscribeTracker: a subscribe the host never answers settles as null at the bound, with a best-effort unsubscribe", async () => {
  const unsubscribed: string[] = [];
  const started = Date.now();
  const tracker = await subscribeTracker(muteClient(unsubscribed), SESSION, (s: unknown) => s, undefined, 60);
  const elapsed = Date.now() - started;
  assert.equal(tracker, null);
  assert.deepEqual(unsubscribed, [SESSION]);
  assert.ok(elapsed >= 40 && elapsed < 5_000, `settled at the bound, not instantly and not never (${elapsed}ms)`);
});

test("subscribeTracker: a snapshot inside the bound still tracks (no behavior change)", async () => {
  const state = { marker: 1 };
  const client = {
    subscribe: async () => ({ result: { snapshot: { state } }, subscription: silentSubscription() }),
    unsubscribe: async () => {},
  } as unknown as AhpClient;
  const tracker = await subscribeTracker(client, SESSION, (s: typeof state) => s, undefined, 60);
  assert.ok(tracker);
  assert.equal(tracker.uri, SESSION);
  assert.deepEqual(tracker.state, state);
});

test("observeSession: a mute session channel is a read failure (no session snapshot), settled within the bound", async () => {
  const started = Date.now();
  await assert.rejects(observeSession(muteClient([]), SESSION, { subscribeTimeoutMs: 60 }), /no session snapshot for ahp-session:\/mute/);
  assert.ok(Date.now() - started < 5_000, "settled within the bound");
});

test("openSessionChats: a mute chat channel lands on the unreadable list", async () => {
  const sessionState = { status: 1, title: "t", lifecycle: null, defaultChat: CHAT, chats: [{ resource: CHAT }], inputNeeded: [] } as unknown as SessionState;
  const client = {
    subscribe: async (uri: string) => {
      if (uri === SESSION) return { result: { snapshot: { state: sessionState } }, subscription: silentSubscription() };
      return new Promise<never>(() => {}); // the chat channel never answers
    },
    unsubscribe: async () => {},
  } as unknown as AhpClient;
  const sc = await openSessionChats(client, SESSION, { subscribeTimeoutMs: 60 });
  try {
    assert.deepEqual(sc.unreadable, [CHAT]);
    assert.deepEqual(sc.chats, []);
    assert.equal(sc.session.title, "t");
  } finally { await sc.close(); }
});

test("subscribeTracker: a subscribe rejection still propagates (only the timeout becomes null)", async () => {
  const client = {
    subscribe: async () => { throw new Error("host refused"); },
    unsubscribe: async () => {},
  } as unknown as AhpClient;
  await assert.rejects(subscribeTracker(client, SESSION, (s: unknown) => s, undefined, 60), /host refused/);
  // And through the session reducer path observeSession uses:
  await assert.rejects(subscribeTracker<SessionState>(client, SESSION, (s, a) => sessionReducer(s, a as never), undefined, 60), /host refused/);
});
