import { test } from "node:test"; import assert from "node:assert/strict";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { archiveTicketPreimage, buildArchiveAction, dispatchArchive, planArchive } from "../src/archive.js";
import { assertAllowed, CapabilityDeniedError } from "../src/capability.js";
import { CanaryError } from "../src/prompt.js";
import { SessionStatus } from "../src/map-session.js";

const SESSION_URI = "ahp-session:/00000000-0000-4000-8000-000000000001";
const TITLE = "Example session";

/** Minimal in-process AhpClient fake: subscribe returns a canned session
 *  snapshot plus a push-driven action stream; dispatch records the call
 *  and (when echo=true) replays the action to the subscription, as a host
 *  would on acceptance. */
function fakeClient(opts: { status: number; title?: string; echo?: boolean; noSnapshot?: boolean }) {
  const dispatched: { channel: string; action: { type: string; isArchived?: boolean } }[] = [];
  const unsubscribed: string[] = [];
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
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
      const state = { resource: uri, provider: "copilot", title: opts.title ?? TITLE, status: opts.status, lifecycle: "ready", activeClients: [], chats: [] };
      return { result: { snapshot: opts.noSnapshot ? undefined : { state, serverSeq: 1 } }, subscription };
    },
    async unsubscribe(uri: string) { unsubscribed.push(uri); closed = true; wake?.(); },
    dispatch(channel: string, action: { type: string; isArchived?: boolean }) {
      dispatched.push({ channel, action });
      if (opts.echo) setTimeout(() => push({ type: "action", params: { channel, action, serverSeq: 2 } }), 10);
      return { clientSeq: ++seq };
    },
  };
  return { client: client as unknown as AhpClient, dispatched, unsubscribed };
}

test("buildArchiveAction: exact protocol shape", () => {
  assert.deepEqual(buildArchiveAction(true), { type: "session/isArchivedChanged", isArchived: true });
  assert.deepEqual(buildArchiveAction(false), { type: "session/isArchivedChanged", isArchived: false });
});

test("archiveTicketPreimage: direction + newline + uri; directions and sessions differ", () => {
  assert.equal(archiveTicketPreimage(SESSION_URI, true), `archive\n${SESSION_URI}`);
  assert.equal(archiveTicketPreimage(SESSION_URI, false), `unarchive\n${SESSION_URI}`);
  assert.notEqual(archiveTicketPreimage(SESSION_URI, true), archiveTicketPreimage(SESSION_URI, false));
  assert.notEqual(archiveTicketPreimage(SESSION_URI, true), archiveTicketPreimage("ahp-session:/other", true));
});

test("capability: session/isArchivedChanged allowed only on the gated session channel", () => {
  const msg = (channel: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action: buildArchiveAction(true) } });
  assert.throws(() => assertAllowed(msg(SESSION_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg(SESSION_URI), { enabled: false, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed(msg("ahp-session:/other"), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assertAllowed(msg(SESSION_URI), { enabled: true, channels: new Set([SESSION_URI]) });
  // The sibling flag action (session/isReadChanged, the mark-read verb's action)
  // is its own gated write: denied ungated, allowed on its gated
  // session channel — never allowed merely because archive's is.
  const readMsg = (channel: string) => ({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 1, action: { type: "session/isReadChanged" } } });
  assert.throws(() => assertAllowed(readMsg(SESSION_URI)), CapabilityDeniedError);
  assert.throws(() => assertAllowed(readMsg("ahp-session:/other"), { enabled: true, channels: new Set([SESSION_URI]) }), CapabilityDeniedError);
  assertAllowed(readMsg(SESSION_URI), { enabled: true, channels: new Set([SESSION_URI]) });
});

test("planArchive: unarchived session plans archive; dispatches nothing", async () => {
  const { client, dispatched } = fakeClient({ status: SessionStatus.Idle });
  const planned = await planArchive(client, { sessionUri: SESSION_URI, isArchived: true, expectTitle: TITLE });
  assert.deepEqual(planned.plan, { sessionUri: SESSION_URI, title: TITLE, isArchived: true, action: { type: "session/isArchivedChanged", isArchived: true } });
  assert.equal(dispatched.length, 0);
  await planned.tracker.close();
});

test("planArchive: archived session plans unarchive", async () => {
  const { client, dispatched } = fakeClient({ status: SessionStatus.Idle | SessionStatus.IsArchived });
  const planned = await planArchive(client, { sessionUri: SESSION_URI, isArchived: false });
  assert.equal(planned.plan.isArchived, false);
  assert.deepEqual(planned.plan.action, { type: "session/isArchivedChanged", isArchived: false });
  assert.equal(dispatched.length, 0);
  await planned.tracker.close();
});

test("planArchive canary: already in target state aborts (both directions)", async () => {
  const a = fakeClient({ status: SessionStatus.Idle | SessionStatus.IsArchived });
  await assert.rejects(planArchive(a.client, { sessionUri: SESSION_URI, isArchived: true }), (e: unknown) => e instanceof CanaryError && /already archived/.test(e.message));
  assert.deepEqual(a.unsubscribed, [SESSION_URI]);
  const b = fakeClient({ status: SessionStatus.Idle });
  await assert.rejects(planArchive(b.client, { sessionUri: SESSION_URI, isArchived: false }), (e: unknown) => e instanceof CanaryError && /already unarchived/.test(e.message));
  assert.equal(a.dispatched.length + b.dispatched.length, 0);
});

test("planArchive canary: title mismatch and missing snapshot abort", async () => {
  const a = fakeClient({ status: SessionStatus.Idle });
  await assert.rejects(planArchive(a.client, { sessionUri: SESSION_URI, isArchived: true, expectTitle: "Something else" }), (e: unknown) => e instanceof CanaryError && /title mismatch/.test(e.message));
  const b = fakeClient({ status: SessionStatus.Idle, noSnapshot: true });
  await assert.rejects(planArchive(b.client, { sessionUri: SESSION_URI, isArchived: true }), CanaryError);
  assert.equal(a.dispatched.length + b.dispatched.length, 0);
});

test("dispatchArchive: flag flip observed -> verified", async () => {
  const { client, dispatched } = fakeClient({ status: SessionStatus.Idle, echo: true });
  const planned = await planArchive(client, { sessionUri: SESSION_URI, isArchived: true });
  const result = await dispatchArchive(client, planned, 2000);
  assert.deepEqual(result, { clientSeq: 1, verified: true });
  assert.deepEqual(dispatched, [{ channel: SESSION_URI, action: { type: "session/isArchivedChanged", isArchived: true } }]);
  assert.ok((planned.tracker.state.status as unknown as number) & SessionStatus.IsArchived);
  await planned.tracker.close();
});

test("dispatchArchive: unarchive flip observed -> verified", async () => {
  const { client } = fakeClient({ status: SessionStatus.Idle | SessionStatus.IsArchived, echo: true });
  const planned = await planArchive(client, { sessionUri: SESSION_URI, isArchived: false });
  const result = await dispatchArchive(client, planned, 2000);
  assert.equal(result.verified, true);
  assert.equal((planned.tracker.state.status as unknown as number) & SessionStatus.IsArchived, 0);
  await planned.tracker.close();
});

test("dispatchArchive: no flip within window -> unverified (unknown), single dispatch", async () => {
  const { client, dispatched } = fakeClient({ status: SessionStatus.Idle, echo: false });
  const planned = await planArchive(client, { sessionUri: SESSION_URI, isArchived: true });
  const result = await dispatchArchive(client, planned, 150);
  assert.equal(result.verified, false);
  assert.equal(dispatched.length, 1, "never retried");
  await planned.tracker.close();
});
