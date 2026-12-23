/** Per-chat reads of one session.
 *
 *  A session is a set of chats: the default chat, plus any subagent / tool /
 *  fork / side chats the host lists in `SessionState.chats`. A gate (an open
 *  input request or a tool call pending confirmation) can sit on ANY of
 *  them. The earlier reads looked at the default chat only, so a gate
 *  parked on a subagent chat was invisible to `gates`, `sessions --blocked`
 *  and attend while the host itself already aggregated it into
 *  `SessionState.inputNeeded`.
 *
 *  This module collects per chat: the chat set is the union of the default
 *  chat, every `chats[]` catalog entry, and every chat a host `inputNeeded`
 *  entry names (so a chat the catalog forgot is still read when the host
 *  says it blocks the session). Each gate carries its chat URI; the answer
 *  path dispatches to that chat. */
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { collectPendingGates, type PendingGate } from "./gates.js";
import { subscribeTracker, type ChannelTracker } from "./tracker.js";

/** Every chat URI of a session, default chat first, de-duplicated. */
export function chatUrisOf(s: Pick<SessionState, "defaultChat" | "chats" | "inputNeeded">): string[] {
  const seen = new Set<string>();
  const add = (u: unknown) => { if (typeof u === "string" && u) seen.add(u); };
  add(s.defaultChat);
  for (const c of s.chats ?? []) add(c.resource);
  for (const i of s.inputNeeded ?? []) add((i as { chat?: unknown }).chat);
  return [...seen];
}

export interface ChatFacts {
  uri: string;
  isDefault: boolean;
  title: string | null;
  /** ChatOrigin kind (`user` | `fork` | `sideChat` | `tool`) when the host says. */
  origin: string | null;
  activeTurnId: string | null;
  activeTurnStartedAt: string | null;
  /** Last retained (completed) turn. */
  lastTurn: { id: string; state: string | null; startedAt: string | null; duration: number | null } | null;
  gates: PendingGate[];
}

/** Pure: the facts of one chat state. */
export function chatFactsOf(uri: string, st: ChatState, isDefault: boolean): ChatFacts {
  const at = st.activeTurn as { id?: unknown; startedAt?: unknown } | undefined;
  const last = (st.turns ?? []).at(-1) as { id?: unknown; state?: unknown; startedAt?: unknown; duration?: unknown } | undefined;
  const origin = (st.origin as { kind?: unknown } | undefined)?.kind;
  return {
    uri, isDefault, title: typeof st.title === "string" ? st.title : null,
    origin: typeof origin === "string" ? origin : null,
    activeTurnId: at && typeof at.id === "string" ? at.id : null,
    activeTurnStartedAt: at && typeof at.startedAt === "string" ? at.startedAt : null,
    lastTurn: last && typeof last.id === "string"
      ? { id: last.id, state: typeof last.state === "string" ? last.state : null, startedAt: typeof last.startedAt === "string" ? last.startedAt : null, duration: typeof last.duration === "number" ? last.duration : null }
      : null,
    gates: collectPendingGates(st, uri),
  };
}

export interface SessionChats {
  sessionUri: string;
  session: SessionState;
  chats: ChatFacts[];
  /** URIs the host named but returned no snapshot for (a read gap, never a silent miss). */
  unreadable: string[];
  /** Live trackers by chat URI, for callers that go on to dispatch. */
  trackers: Map<string, ChannelTracker<ChatState>>;
  sessionTracker: ChannelTracker<SessionState>;
  close(): Promise<void>;
}

/** Subscribe to the session and every one of its chats (READ tier). The
 *  caller MUST `close()`. Throws when the host returns no session snapshot. */
export async function openSessionChats(client: AhpClient, sessionUri: string, opts: { only?: (uri: string, s: SessionState) => boolean; subscribeTimeoutMs?: number } = {}): Promise<SessionChats> {
  const sessionTracker = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never), undefined, opts.subscribeTimeoutMs);
  if (!sessionTracker) throw new Error(`no session snapshot for ${sessionUri}`);
  const session = sessionTracker.state;
  const trackers = new Map<string, ChannelTracker<ChatState>>();
  const unreadable: string[] = [];
  const chats: ChatFacts[] = [];
  const close = async () => {
    for (const t of trackers.values()) await t.close().catch(() => {});
    await sessionTracker.close().catch(() => {});
  };
  try {
    for (const uri of chatUrisOf(session)) {
      if (opts.only && !opts.only(uri, session)) continue;
      try {
        const t = await subscribeTracker<ChatState>(client, uri, (s, a) => chatReducer(s, a as never), undefined, opts.subscribeTimeoutMs);
        if (!t) { unreadable.push(uri); continue; }
        trackers.set(uri, t);
        chats.push(chatFactsOf(uri, t.state, uri === (session.defaultChat ?? session.chats?.[0]?.resource)));
      } catch { unreadable.push(uri); }
    }
  } catch (e) { await close(); throw e; }
  return { sessionUri, session, chats, unreadable, trackers, sessionTracker, close };
}

/** Every open gate across a session's chats, each tagged with its chat
 *  (stream order within a chat, default chat first). */
export function gatesOf(chats: ChatFacts[]): PendingGate[] {
  return chats.flatMap((c) => c.gates);
}
