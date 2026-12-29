/** Attend's follow input (B1b, D-0052): one long-lived connection to the
 *  target host, consuming the root channel's push notifications, feeding
 *  attend's loop through a FollowInbox (src/attend.ts).
 *
 *  - Wakes: `root/sessionSummaryChanged` wakes its session (any summary
 *    change: a gate opening or clearing moves the session's status, and a
 *    second gate on an already-waiting session still changes its summary);
 *    `root/sessionAdded` wakes the new session; `root/sessionRemoved`
 *    wakes the whole catalog (a full read is what tells attend a session
 *    is gone). Root actions (`root/activeSessionsChanged`, …) are ignored.
 *  - Liveness: the connection is up once `initialize` (with the root
 *    channel as an initial subscription) succeeds. It is down when the
 *    event stream ends (socket closed), errors, or a protocol `ping` gets
 *    no answer within `pingTimeoutMs` (a half-open socket). A JSON-RPC
 *    error reply to `ping` still proves the host is answering.
 *  - Down/up are reported once per transition: `down` when an up stream
 *    drops, or when the first connect fails / times out (bounded by
 *    `connectTimeoutMs`, so `connecting` can never last silently);
 *    reconnects back off (`backoffMs`) and report `up` on success.
 *  READ tier: initialize + ping only; no subscriptions beyond root, no
 *  writes. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import type { FollowInbox } from "./attend.js";

/** A connected, initialized client (root subscribed) and how to close it. */
export interface FollowConnection { client: AhpClient; close: () => Promise<void> }

export interface RootFollowerOptions {
  /** Open + initialize one connection (the CLI supplies direct or tunnel). */
  connect: () => Promise<FollowConnection>;
  connectTimeoutMs?: number;
  pingMs?: number;
  pingTimeoutMs?: number;
  /** Reconnect delays; the last repeats. */
  backoffMs?: number[];
  log?: (line: string) => void;
  now?: () => number;
}

export const FOLLOW_DEFAULTS = { connectTimeoutMs: 10_000, pingMs: 5_000, pingTimeoutMs: 5_000, backoffMs: [1_000, 2_000, 5_000, 10_000] } as const;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms); })]).finally(() => clearTimeout(t));
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
  if (signal.aborted) return r();
  const t = setTimeout(() => { signal.removeEventListener("abort", done); r(); }, ms);
  const done = () => { clearTimeout(t); r(); };
  signal.addEventListener("abort", done, { once: true });
});

/** Route one client event into the inbox. Exported for tests. */
export function routeRootEvent(ev: { channel?: string; event: { type: string; params?: unknown } }, inbox: FollowInbox, atMs: number): void {
  const e = ev.event;
  const p = (e.params ?? {}) as { session?: unknown; summary?: { resource?: unknown } };
  if (e.type === "sessionSummaryChanged") { if (typeof p.session === "string") inbox.wake(p.session, atMs); return; }
  if (e.type === "sessionAdded") {
    const uri = typeof p.summary?.resource === "string" ? p.summary.resource : typeof p.session === "string" ? p.session : null;
    inbox.wake(uri, atMs); // unknown shape: a catalog wake (full read) rather than a miss
    return;
  }
  if (e.type === "sessionRemoved") { inbox.wake(null, atMs); return; }
}

/** Run the follower until `signal` aborts. Resolves after the last
 *  connection is closed. */
export async function runRootFollower(inbox: FollowInbox, opts: RootFollowerOptions, signal: AbortSignal): Promise<void> {
  const o = { ...FOLLOW_DEFAULTS, ...opts };
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  let up = false; let reportedDown = false; let attempt = 0;
  const down = (reason: string) => {
    if (up || !reportedDown) { inbox.down(reason); log(`attend follow: stream down — ${reason}`); }
    up = false; reportedDown = true;
  };
  while (!signal.aborted) {
    let conn: FollowConnection;
    try {
      const opening = o.connect();
      let late = false;
      // A connect given up on can still succeed later: close it, or it stays open for good.
      opening.then((c) => { if (late) void c.close().catch(() => {}); }, () => {});
      conn = await withTimeout(opening, o.connectTimeoutMs, "follow connect").catch((e: unknown) => { late = true; throw e; });
    } catch (e) {
      down(`connect failed: ${errMsg(e)}`);
      await sleep(o.backoffMs[Math.min(attempt++, o.backoffMs.length - 1)], signal);
      continue;
    }
    if (signal.aborted) { await conn.close().catch(() => {}); break; }
    attempt = 0; up = true; reportedDown = false;
    inbox.up();
    log("attend follow: stream up (root channel)");
    const reason = await new Promise<string>((resolve) => {
      let done = false;
      const finish = (r: string) => { if (!done) { done = true; clearInterval(pinger); signal.removeEventListener("abort", onAbort); resolve(r); } };
      const onAbort = () => finish("stopped");
      signal.addEventListener("abort", onAbort, { once: true });
      (async () => {
        try {
          for await (const ev of conn.client.events() as AsyncIterable<{ channel?: string; event: { type: string; params?: unknown } }>) {
            if (done) break;
            routeRootEvent(ev, inbox, now());
          }
          finish("stream ended (connection closed)");
        } catch (e) { finish(`stream error: ${errMsg(e)}`); }
      })();
      let inFlight = false;
      const pinger = setInterval(() => {
        if (inFlight || done) return;
        inFlight = true;
        withTimeout(conn.client.ping(), o.pingTimeoutMs, "ping")
          .catch((e: unknown) => {
            // A JSON-RPC error reply is still an answer: the host is alive.
            const code = (e as { code?: unknown }).code;
            if (typeof code === "number") return;
            finish(`ping failed: ${errMsg(e)}`);
          })
          .finally(() => { inFlight = false; });
      }, o.pingMs);
    });
    await conn.close().catch(() => {});
    if (signal.aborted) break;
    down(reason);
    await sleep(o.backoffMs[0], signal);
  }
}
