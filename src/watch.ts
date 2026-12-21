/** `watch`: stream one session's host actions as they arrive (READ tier:
 *  subscribe/unsubscribe only — no gate files, no new methods).
 *
 *  Action forwarding, not snapshot diffing: every action the host pushes on
 *  the session channel or its chat channel is reduced into the shared
 *  trackers (so the reduced status, the open gates and `--until` stay
 *  accurate), then forwarded as one line with its normalized type, the ids
 *  needed to follow it, and the reduced status as context.
 *
 *  Line sequence: one `snapshot`, then `action` lines, then exactly one
 *  terminal line — `end` (clean finish) or `error` (fixed error codes,
 *  nonzero exit; rendered by main()'s reportError).
 *
 *  - Delta flood filter: `chat/delta`, `chat/reasoning` and
 *    `chat/toolCallDelta` arrive in bulk; they are reduced but not emitted
 *    unless `includeDeltas` is set.
 *  - Bounds: `until` (wait's targets), `timeoutMs`, `maxEvents` (counts
 *    emitted action lines, i.e. after the delta filter). 0 = unbounded,
 *    which the CLI only allows with `--follow`.
 *  - Timeout: with `until` it is an error (`timeout`, exit 2); without, a
 *    clean end (reason `timeout`).
 *  - Single connection, no reconnect: a subscription ending (socket drop)
 *    or a reducer throw is a `host-error`; the caller restarts. */
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ActionEnvelope, ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { subscribeTracker, type ChannelTracker, type TrackerHooks } from "./tracker.js";
import { resolveChatUri } from "./prompt.js";
import { decodeStatus, type AhpStatus } from "./map-session.js";
import { collectPendingGates } from "./gates.js";
import { statusMatches, type WaitTarget } from "./wait.js";
import { CliError } from "./json-output.js";
import { projectSessionContext, projectUsage } from "./projections.js";

/** Incremental frames hosts push in bulk (hundreds per turn). */
export const DELTA_ACTION_TYPES: ReadonlySet<string> = new Set(["chat/delta", "chat/reasoning", "chat/toolCallDelta"]);
/** Ids lifted from an action onto its line when present (strings only). */
const ID_KEYS = ["turnId", "partId", "toolCallId", "requestId", "questionId", "queuedMessageId", "commandId"] as const;

export type WatchLine = { type: string } & Record<string, unknown>;
export type WatchEndReason = "until" | "timeout" | "max-events" | "signal" | "stdout-closed";

export interface WatchOptions {
  sessionUri: string;
  until?: WaitTarget;
  /** 0 = no timeout. */
  timeoutMs: number;
  /** 0 = no cap. Counts emitted action lines (post-filter). */
  maxEvents: number;
  includeDeltas: boolean;
  emit: (line: WatchLine) => void;
  /** Install SIGINT/SIGTERM + stdout EPIPE handlers (default true). */
  handleProcessEvents?: boolean;
}

export interface WatchEnd {
  reason: WatchEndReason;
  /** Action lines emitted (post-filter — what `events` has always meant). */
  events: number;
  /** Action envelopes the host actually sent, counted BEFORE the delta
   *  filter: during a streaming turn the host emits a delta
   *  every second, and a watch that reported `events: 0` for that
   *  window read as a dead session. `received` is the liveness truth;
   *  `events` stays the emitted-line count maxEvents bounds. */
  received: number;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function runWatch(client: AhpClient, opts: WatchOptions): Promise<WatchEnd> {
  const { sessionUri } = opts;
  let settled = false;
  let resolveDone!: (end: WatchEnd) => void; let rejectDone!: (e: unknown) => void;
  const done = new Promise<WatchEnd>((res, rej) => { resolveDone = res; rejectDone = rej; });
  let emitted = 0;
  let received = 0;
  const finish = (reason: WatchEndReason) => { if (!settled) { settled = true; resolveDone({ reason, events: emitted, received }); } };
  const fail = (e: unknown) => { if (!settled) { settled = true; rejectDone(e); } };

  let session: ChannelTracker<SessionState> | null = null;
  let chat = null as ChannelTracker<ChatState> | null; // assigned in ensureChat (closure)
  let chatSubscribing = false;
  let snapshotSent = false;
  const buffered: WatchLine[] = [];

  const status = (): AhpStatus => (session ? decodeStatus(session.state.status as unknown as number).ahpStatus : "unknown");
  const gates = () => collectPendingGates(chat?.state);
  const context = () => ({
    status: status(),
    activeTurn: chat?.state.activeTurn?.id ?? null,
    gates: gates().map((g) => ({ kind: g.kind, id: g.id })),
  });

  const untilReached = (): boolean => {
    if (!opts.until) return false;
    if (opts.until === "gate") return gates().length > 0;
    return statusMatches(status(), opts.until);
  };

  const emitAction = (line: WatchLine) => {
    if (settled) return;
    opts.emit(line);
    emitted++;
    if (opts.maxEvents > 0 && emitted >= opts.maxEvents) finish("max-events");
  };

  const onEnvelope = (env: ActionEnvelope) => {
    if (settled) return;
    received++;
    const a = env.action as unknown as Record<string, unknown> & { type: string };
    if (!DELTA_ACTION_TYPES.has(a.type) || opts.includeDeltas) {
      const ids: Record<string, string> = {};
      for (const k of ID_KEYS) if (typeof a[k] === "string") ids[k] = a[k] as string;
      // Nested ids: chat/inputRequested carries request.id, chat/responsePart part.id.
      const nestedId = (v: unknown): string | undefined => (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : undefined);
      if (!ids.requestId && nestedId(a.request)) ids.requestId = nestedId(a.request)!;
      if (!ids.partId && nestedId(a.part)) ids.partId = nestedId(a.part)!;
      const usage = a.type === "chat/usage" ? projectUsage(a.usage) : undefined;
      const line: WatchLine = {
        type: "action", action: a.type, channel: env.channel,
        ...(typeof env.serverSeq === "number" ? { serverSeq: env.serverSeq } : {}),
        ...ids,
        ...(usage ? { usage } : {}),
        ...(env.rejectionReason ? { rejected: env.rejectionReason } : {}),
        ...context(),
      };
      if (snapshotSent) emitAction(line); else buffered.push(line);
    }
    if (snapshotSent && untilReached()) finish("until");
    if (!chat && !chatSubscribing && session) void ensureChat();
  };

  const hooksFor = (uri: string): TrackerHooks => ({
    onAction: onEnvelope,
    onReducerError: (e, env) => fail(new CliError("host-error", `reducer rejected ${env.action.type} on ${uri}: ${errMsg(e)} — state may be stale; restart watch`)),
    onEnd: (e) => fail(new CliError("host-error", `connection lost: subscription to ${uri} ended${e ? ` (${errMsg(e)})` : ""} — restart watch`)),
  });

  async function ensureChat(): Promise<void> {
    if (chat || chatSubscribing || !session) return;
    const uri = resolveChatUri(session.state);
    if (!uri) return;
    chatSubscribing = true;
    try {
      chat = await subscribeTracker<ChatState>(client, uri, (s, a) => chatReducer(s, a as never), hooksFor(uri));
      if (snapshotSent && untilReached()) finish("until");
    } catch (e) { fail(new CliError("host-error", `chat subscribe failed for ${uri}: ${errMsg(e)}`)); }
    finally { chatSubscribing = false; }
  }

  // Process events: signals end cleanly, a closed stdout ends quietly.
  const cleanups: Array<() => void> = [];
  if (opts.handleProcessEvents !== false) {
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      const h = () => finish("signal");
      process.on(sig, h);
      cleanups.push(() => process.off(sig, h));
    }
    const onStdoutError = (e: NodeJS.ErrnoException) => { if (e?.code === "EPIPE") finish("stdout-closed"); };
    process.stdout.on("error", onStdoutError);
    cleanups.push(() => process.stdout.off("error", onStdoutError));
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    session = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never), hooksFor(sessionUri));
    if (!session) throw new CliError("host-error", `no session snapshot for ${sessionUri}`);
    await ensureChat();
    if (settled) return await done; // failed (or signalled) while subscribing
    const s = session.state;
    const turns = chat?.state.turns ?? [];
    const usage = projectUsage(chat?.state.activeTurn?.usage) ?? projectUsage(turns[turns.length - 1]?.usage);
    const ctx = projectSessionContext(s);
    opts.emit({
      type: "snapshot", session: sessionUri, title: s.title ?? null, status: status(),
      chat: chat?.uri ?? null, activeTurn: chat?.state.activeTurn?.id ?? null, turns: turns.length,
      gates: gates(), ...(usage ? { usage } : {}),
      customizations: ctx.customizations, mcpServers: ctx.mcpServers,
    });
    snapshotSent = true;
    for (const line of buffered.splice(0)) emitAction(line);
    if (untilReached()) finish("until");
    if (opts.timeoutMs > 0 && !settled) {
      timer = setTimeout(() => {
        if (opts.until) fail(new CliError("timeout", `session did not reach ${opts.until} within ${opts.timeoutMs / 1000}s (status=${status()}, actions received=${received}, emitted=${emitted})`, { exitCode: 2, extra: { session: sessionUri, until: opts.until, status: status(), events: emitted, received } }));
        else finish("timeout");
      }, opts.timeoutMs);
    }
    return await done;
  } finally {
    if (timer) clearTimeout(timer);
    settled = true;
    await chat?.close().catch(() => {});
    await session?.close().catch(() => {});
    for (const c of cleanups) c();
  }
}

/** Human rendering of one watch line (without --jsonl). */
export function formatWatchLine(line: WatchLine): string {
  const { type, ...rest } = line;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(rest)) {
    if (v === null || v === undefined) continue;
    if (k === "action") { parts.unshift(String(v)); continue; }
    if (Array.isArray(v)) {
      if (k === "gates") parts.push(`gates=${v.length}${v.length ? ` (${v.map((g) => `${(g as { kind: string }).kind}:${(g as { id: string }).id}`).join(", ")})` : ""}`);
      else parts.push(`${k}=${v.length}`);
      continue;
    }
    parts.push(`${k}=${typeof v === "object" ? JSON.stringify(v) : typeof v === "string" && /\s/.test(v) ? JSON.stringify(v) : String(v)}`);
  }
  return `${type} ${parts.join(" ")}`.trimEnd();
}
