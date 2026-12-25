/** CL-0029 lifecycle emission for serve-mcp (fleet policy, separable
 *  from the publishable MCP core).
 *
 *  Sessions this server spawns — and sessions it drives — must be
 *  visible as lifecycle events with this server as runner of record:
 *  an MCP-created session invisible in the fleet surface is a
 *  violation by construction. Emission is a JSONL sink (default
 *  `.mcp-lifecycle.jsonl` in the state dir, mode 0600): one line per
 *  event in the session-events kind shape, plus `runner`, `seat`,
 *  `server`, `host`, and `via:"mcp"` attribution on every line.
 *
 *  Tracking: spawn registers the session and emits `created`
 *  immediately (the fact this process created it is known before any
 *  poll); a watcher then polls host facts (readSessionFacts) and
 *  diffs them (diffFacts) for turn/input/archive transitions until
 *  the session is disposed or closed. Dispose emits `disposed`
 *  explicitly and stops the watcher. Poll failures emit an `error`
 *  line once per failure streak and keep watching — a dead watcher
 *  must be visible, not silent. */
import { closeSync, constants, fchmodSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { diffFacts, readSessionFacts, type SessionFacts } from "../session-events.js";
import { STATE_FILE_MODE } from "../state-dir.js";

export const LIFECYCLE_FILE = ".mcp-lifecycle.jsonl";

export interface LifecycleLine {
  ts: string;
  session: string;
  kind: string;
  via: "mcp";
  runner: "serve-mcp";
  seat: string;
  server: string;
  host: string;
  [k: string]: unknown;
}

interface Tracked {
  hostKey: string;
  session: string;
  prev: SessionFacts | undefined;
  timer: NodeJS.Timeout | undefined;
  stopped: boolean;
  failing: boolean;
  since: string;
}

export class LifecycleEmitter {
  private tracked = new Map<string, Tracked>();
  constructor(
    readonly file: string,
    private readonly seat: string,
    private readonly server: string,
    /** Runs one read with a client whose subscriptions are the read's own. */
    private readonly withClient: <T>(hostKey: string, fn: (client: AhpClient) => Promise<T>) => Promise<T>,
    private readonly pollMs = 1000,
    private readonly warn: (s: string) => void = (s) => console.error(s),
  ) {}

  static defaultFile(stateDir: string): string { return join(stateDir, LIFECYCLE_FILE); }

  emit(host: string, session: string, kind: string, extra: Record<string, unknown> = {}): void {
    const line: LifecycleLine = {
      ts: new Date().toISOString(), session, kind, via: "mcp",
      runner: "serve-mcp", seat: this.seat, server: this.server, host, ...extra,
    };
    const buf = Buffer.from(JSON.stringify(line) + "\n", "utf8");
    let fd: number | undefined;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      fd = openSync(this.file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), STATE_FILE_MODE);
      try { fchmodSync(fd, STATE_FILE_MODE); } catch { /* best effort */ }
      const n = writeSync(fd, buf);
      if (n !== buf.length) this.warn(`serve-mcp: lifecycle short write (${n} of ${buf.length}) to ${this.file}`);
    } catch (e) {
      this.warn(`serve-mcp: lifecycle emission FAILED for ${kind} ${session} (${e instanceof Error ? e.message : String(e)}) — the event is NOT recorded in ${this.file}`);
    } finally {
      if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
    }
  }

  /** Register a session this server spawned: `created` now, watcher
   *  for everything after. Idempotent per host+session. */
  trackSpawned(hostKey: string, host: string, session: string, extra: Record<string, unknown> = {}): void {
    const key = `${hostKey}\n${session}`;
    if (this.tracked.has(key)) return;
    const t: Tracked = { hostKey, session, prev: undefined, timer: undefined, stopped: false, failing: false, since: new Date().toISOString() };
    this.tracked.set(key, t);
    this.emit(host, session, "created", extra);
    this.schedule(t, host);
  }

  /** Register a session this server drives but did not spawn: no
   *  `created` claim — the watcher baselines from host facts and
   *  emits transitions from there. */
  trackDriven(hostKey: string, host: string, session: string): void {
    const key = `${hostKey}\n${session}`;
    if (this.tracked.has(key)) return;
    const t: Tracked = { hostKey, session, prev: undefined, timer: undefined, stopped: false, failing: false, since: new Date().toISOString() };
    this.tracked.set(key, t);
    this.schedule(t, host);
  }

  /** The session is gone by this server's own act: emit `disposed`
   *  and stop watching. */
  disposed(hostKey: string, host: string, session: string): void {
    const key = `${hostKey}\n${session}`;
    const t = this.tracked.get(key);
    if (t) { t.stopped = true; if (t.timer) clearTimeout(t.timer); this.tracked.delete(key); }
    this.emit(host, session, "disposed", {});
  }

  stopAll(): void {
    for (const t of this.tracked.values()) { t.stopped = true; if (t.timer) clearTimeout(t.timer); }
    this.tracked.clear();
  }

  /** One poll cycle for a tracked session (also the test seam). */
  async pollOnce(hostKey: string, host: string, session: string): Promise<void> {
    const t = this.tracked.get(`${hostKey}\n${session}`);
    if (!t || t.stopped) return;
    try {
      const facts = await this.withClient(hostKey, (client) => readSessionFacts(client, session));
      // First poll diffs against a synthetic tracking-start baseline,
      // not an undefined prev: a turn that starts and completes before
      // the first poll (fast scripted turns do) must still emit
      // turn-started/turn-completed. The baseline is summary-basis so
      // diffFacts only infers a retained turn whose host start time is
      // at/after tracking began — an old turn on a driven session is
      // not re-reported as new.
      const prev = t.prev ?? { ...facts, activeTurns: [], inputNeeded: [], lastTurn: null, basis: "summary" as const };
      const events = diffFacts(prev, facts, { ts: new Date().toISOString(), via: "sweep", fresh: false, since: t.since });
      t.prev = facts;
      t.failing = false;
      for (const ev of events) {
        if (ev.kind === "snapshot" || ev.kind === "created") continue; // created is ours to emit at spawn; snapshot is baseline noise
        const { ts: _ts, session: _s, kind, via: _via, ...extra } = ev;
        this.emit(host, session, kind, extra);
        if (kind === "closed") { t.stopped = true; this.tracked.delete(`${hostKey}\n${session}`); }
      }
    } catch (e) {
      if (!t.failing) {
        t.failing = true;
        this.emit(host, session, "error", { message: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  private schedule(t: Tracked, host: string): void {
    const tick = () => {
      if (t.stopped) return;
      void this.pollOnce(t.hostKey, host, t.session).finally(() => {
        if (!t.stopped) { t.timer = setTimeout(tick, this.pollMs); t.timer.unref?.(); }
      });
    };
    t.timer = setTimeout(tick, this.pollMs);
    t.timer.unref?.();
  }
}
