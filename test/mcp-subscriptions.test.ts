/** Subscription leases (src/mcp/subscriptions.ts) over the real AhpClient
 *  and an in-memory transport, so the unsubscribe semantics under test are
 *  the client's own. */
import { test } from "node:test"; import assert from "node:assert/strict";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { SubscriptionHub } from "../src/mcp/subscriptions.js";
import { subscribeTracker } from "../src/tracker.js";

type AnyRec = Record<string, any>;
const CH = "ahp-chat:/leases";
const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));

function rig() {
  const inbox: AnyRec[] = []; let wake: (() => void) | undefined; let open = true;
  const frames: AnyRec[] = [];
  const deliver = (m: AnyRec) => { inbox.push({ jsonrpc: "2.0", ...m }); wake?.(); };
  const r = {
    frames, seq: 0, log: [] as string[],
    /** Replaces the default subscribe answer. */
    onSubscribe: undefined as ((f: AnyRec) => void) | undefined,
    reply: (f: AnyRec, extra: AnyRec = {}) => deliver({ id: f.id, result: { snapshot: { resource: f.params.channel, state: { log: [...r.log] }, fromSeq: r.seq, ...extra } } }),
    fail: (f: AnyRec) => deliver({ id: f.id, error: { code: -32000, message: "no" } }),
    emit: (word: string, extra: AnyRec = {}) => { r.log.push(word); deliver({ method: "action", params: { channel: CH, action: { type: "say", word }, serverSeq: ++r.seq, ...extra } }); },
    refuse: (clientSeq: number) => deliver({ method: "action", params: { channel: CH, action: { type: "say", word: "refused" }, serverSeq: r.seq, rejectionReason: "not allowed", origin: { clientId: "c", clientSeq } } }),
    count: (method: string) => frames.filter((f) => f.method === method).length,
  };
  const client = new AhpClient({
    async send(m: AnyRec) { frames.push(m); if (m.method === "subscribe") (r.onSubscribe ?? r.reply)(m); },
    async recv() { while (!inbox.length) { if (!open) return null; await new Promise<void>((res) => { wake = res; }); } return { kind: "parsed", message: inbox.shift() }; },
    async close() { open = false; wake?.(); },
  } as never);
  client.connect();
  return { r, client, hub: new SubscriptionHub(client) };
}
interface S { log: string[] }
const track = (c: AhpClient, timeoutMs?: number) => subscribeTracker<S>(c, CH, (s, a) => ({ log: [...s.log, (a as unknown as { word: string }).word] }), undefined, timeoutMs);

test("one lease closing its reader leaves another lease's reader live; the host hears one unsubscribe, from the last", async () => {
  const { r, client, hub } = rig();
  const send = hub.lease(), poll = hub.lease();
  const a = (await track(send.client))!, b = (await track(poll.client))!;
  const t0 = Date.now(); await b.close();
  assert.ok(Date.now() - t0 < 400, "the closed reader ends at once, not on tracker.close's 500 ms fallback");
  assert.equal(r.count("unsubscribe"), 0);
  r.emit("late"); await tick();
  assert.deepEqual(a.state.log, ["late"]); assert.deepEqual(b.state.log, [], "a closed reader stays closed");
  await a.close(); assert.equal(r.count("unsubscribe"), 1);
  await client.shutdown();
});

test("release closes what the lease left open, only that, once; a released lease cannot subscribe", async () => {
  const { r, client, hub } = rig();
  const left = hub.lease(), other = hub.lease();
  await track(left.client); await track(left.client); const live = (await track(other.client))!;
  left.release(); left.release();
  assert.equal(r.count("unsubscribe"), 0);
  r.emit("x"); await tick(); assert.deepEqual(live.state.log, ["x"]);
  await assert.rejects(left.client.subscribe(CH), /already released/);
  other.release(); assert.equal(r.count("unsubscribe"), 1);
  await client.shutdown();
});

test("a lease whose subscribe is still in flight holds the channel", async () => {
  const { r, client, hub } = rig();
  const first = hub.lease(), second = hub.lease();
  const a = (await track(first.client))!;
  let held: AnyRec | undefined; r.onSubscribe = (f) => { held = f; };
  const pending = track(second.client); await tick();
  await a.close(); assert.equal(r.count("unsubscribe"), 0);
  r.reply(held!); const b = (await pending)!;
  r.emit("y"); await tick(); assert.deepEqual(b.state.log, ["y"]);
  second.release(); await client.shutdown();
});

test("a subscribe that fails or times out gives its hold back", async () => {
  const { r, client, hub } = rig();
  const keep = hub.lease(), bad = hub.lease();
  const a = (await track(keep.client))!;
  r.onSubscribe = r.fail; await assert.rejects(track(bad.client));
  let late: AnyRec | undefined; r.onSubscribe = (f) => { late = f; };
  assert.equal(await track(bad.client, 20), null);
  r.reply(late!); await tick();
  assert.equal(r.count("unsubscribe"), 0, "the other lease still reads the channel");
  r.emit("z"); await tick(); assert.deepEqual(a.state.log, ["z"]);
  await a.close(); assert.equal(r.count("unsubscribe"), 1);
  await client.shutdown();
});

test("an action already in the snapshot is not reduced twice; a refusal always gets through", async () => {
  const { r, client, hub } = rig();
  const first = hub.lease(), second = hub.lease();
  const a = (await track(first.client))!;
  // The channel is open, so this reaches the second reader ahead of the
  // snapshot that already includes it.
  r.onSubscribe = (f) => { r.emit("once"); r.reply(f); };
  const b = (await track(second.client))!;
  r.refuse(7); r.emit("next"); await tick();
  assert.deepEqual(a.state.log, ["once", "next"]); assert.deepEqual(b.state.log, ["once", "next"]);
  assert.equal(b.rejectionFor(7), "not allowed");
  first.release(); second.release(); await client.shutdown();
});

test("leases share the connection's counters", async () => {
  const { client, hub } = rig();
  const say = { type: "say" } as never;
  const seqs = [hub.lease().client.dispatch(CH, say), client.dispatch(CH, say), hub.lease().client.dispatch(CH, say)].map((h) => h.clientSeq);
  assert.equal(new Set(seqs).size, 3, String(seqs));
  await client.shutdown();
});

test("the connection closing ends every lease's readers", async () => {
  const { client, hub } = rig();
  const { subscription } = await hub.lease().client.subscribe(CH);
  const next = subscription.next();
  await client.shutdown(); assert.equal((await next).done, true);
});
