/** Full-turn read (READ tier): fetch a session's chat turns and render
 *  complete user/agent text for grading. Unlike enrich (signals +
 *  excerpts), this returns whole turns. Callers own retention: grade,
 *  then delete the capture. */
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { subscribeTracker, type ChannelTracker } from "./tracker.js";
import { collectTurnTexts, type TurnText } from "./enrich.js";
import type { PendingGate } from "./gates.js";
import { gatesOf, openSessionChats } from "./session-chats.js";
import { projectSessionContext, type ContextEntry } from "./projections.js";

export interface SessionRead {
  sessionUri: string;
  title: string | null;
  chatUri: string | null;
  /** Each turn carries `usage` when the host reported it. */
  turns: TurnText[];
  /** Allowlisted customization / MCP-server view (names + status only). */
  customizations: ContextEntry[];
  mcpServers: ContextEntry[];
  /** Config in force (P2): the session's config values + the config
   *  schema's keys, as the host reports them in session state; null
   *  when the host reported no config. Surfaced by `read --full`. */
  config: { values: Record<string, unknown>; schemaKeys: string[] } | null;
}

/** Fetch all retained turns for one session (fetchTurns pagination until
 *  the cursor stops moving). Throws on no session snapshot. */
export async function fetchSessionTurns(client: AhpClient, sessionUri: string): Promise<SessionRead> {
  const sessionTracker = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new Error(`no session snapshot for ${sessionUri}`);
  let chatTracker: ChannelTracker<ChatState> | null = null;
  try {
    const sessionState = sessionTracker.state;
    const chatUri = sessionState.defaultChat ?? sessionState.chats?.[0]?.resource ?? null;
    let turns: TurnText[] = [];
    if (chatUri) {
      chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
      if (chatTracker) {
        // Page older turns in until the cursor stops advancing.
        for (let page = 0; page < 20; page++) {
          const cursor = chatTracker.state.turnsNextCursor;
          if (!cursor) break;
          const beforeCount = chatTracker.state.turns.length;
          await client.request("fetchTurns", { channel: chatUri, cursor }).catch(() => undefined);
          const moved = await chatTracker.waitFor((s) => s.turns.length !== beforeCount || s.turnsNextCursor !== cursor, 3000);
          if (!moved) break;
        }
        turns = collectTurnTexts(chatTracker.state.turns ?? [], Number.MAX_SAFE_INTEGER);
      }
    }
    const ctx = projectSessionContext(sessionTracker.state);
    const cfg = (sessionState as { config?: { values?: Record<string, unknown>; schema?: { properties?: Record<string, unknown> } } }).config;
    const config = cfg ? { values: cfg.values ?? {}, schemaKeys: Object.keys(cfg.schema?.properties ?? {}).sort() } : null;
    return { sessionUri, title: sessionState.title ?? null, chatUri, turns, customizations: ctx.customizations, mcpServers: ctx.mcpServers, config };
  } finally {
    await chatTracker?.close().catch(() => {});
    await sessionTracker.close().catch(() => {});
  }
}

export interface GatesRead {
  sessionUri: string;
  title: string | null;
  /** The default chat (kept for the earlier output shape). */
  chatUri: string | null;
  /** The default chat's active turn id, or null when none is in flight. */
  activeTurnId: string | null;
  /** Every open gate across ALL of the session's chats; each carries `chat`. */
  gates: PendingGate[];
  /** Per-chat summary of what was read (default chat first). */
  chats: { chat: string; isDefault: boolean; origin: string | null; activeTurnId: string | null; gates: number }[];
  /** Chats the host named but returned no snapshot for. */
  unreadableChats: string[];
}

/** Read a session's open gates (READ tier) across ALL of its chats
 *  : the active turn's `responseParts` that block it — unanswered
 *  input requests and tool calls pending confirmation — on the default chat
 *  and on every subagent / tool / side chat. Each gate carries its chat
 *  URI. Throws on no session snapshot. */
export async function fetchPendingGates(client: AhpClient, sessionUri: string): Promise<GatesRead> {
  const sc = await openSessionChats(client, sessionUri);
  try {
    const def = sc.chats.find((c) => c.isDefault);
    return {
      sessionUri, title: sc.session.title ?? null,
      chatUri: def?.uri ?? sc.session.defaultChat ?? sc.session.chats?.[0]?.resource ?? null,
      activeTurnId: def?.activeTurnId ?? null,
      gates: gatesOf(sc.chats),
      chats: sc.chats.map((c) => ({ chat: c.uri, isDefault: c.isDefault, origin: c.origin, activeTurnId: c.activeTurnId, gates: c.gates.length })),
      unreadableChats: sc.unreadable,
    };
  } finally { await sc.close(); }
}

/** Render turns as plain text: one block per turn, user then agent. */
export function formatTurns(read: SessionRead, lastN?: number): string {
  const turns = lastN !== undefined && lastN > 0 ? read.turns.slice(-lastN) : read.turns;
  const lines: string[] = [
    `session: ${read.sessionUri}`,
    `title: ${read.title ?? "(none)"}`,
    `chat: ${read.chatUri ?? "(none)"}`,
    `turns: ${turns.length} of ${read.turns.length}`,
    "",
  ];
  turns.forEach((t, i) => {
    lines.push(`=== turn ${i + 1} ===`);
    if (t.userText.trim()) lines.push(`[user]\n${t.userText.trim()}`);
    if (t.agentText.trim()) lines.push(`[agent]\n${t.agentText.trim()}`);
    if (t.openInputText?.trim()) lines.push(`[input-requested]\n${t.openInputText.trim()}`);
    lines.push("");
  });
  return lines.join("\n");
}
