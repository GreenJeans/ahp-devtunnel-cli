/** Full-turn read (READ tier): fetch a session's chat turns and render
 *  complete user/agent text for grading. Unlike enrich (signals +
 *  excerpts), this returns whole turns. Callers own retention: grade,
 *  then delete the capture. */
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { subscribeTracker, type ChannelTracker } from "./tracker.js";
import { collectTurnTexts, type TurnText } from "./enrich.js";
import { collectPendingGates, type PendingGate } from "./gates.js";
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
    return { sessionUri, title: sessionState.title ?? null, chatUri, turns, customizations: ctx.customizations, mcpServers: ctx.mcpServers };
  } finally {
    await chatTracker?.close().catch(() => {});
    await sessionTracker.close().catch(() => {});
  }
}

export interface GatesRead {
  sessionUri: string;
  title: string | null;
  chatUri: string | null;
  /** The active turn's id, or null when no turn is in flight. */
  activeTurnId: string | null;
  gates: PendingGate[];
}

/** Read a session's open gates (READ tier): the active turn's
 *  `responseParts` that block it — unanswered input requests and tool calls
 *  pending confirmation. Same subscribe pattern as fetchSessionTurns, but
 *  reads `activeTurn` instead of the retained `turns`. Throws on no session
 *  snapshot. */
export async function fetchPendingGates(client: AhpClient, sessionUri: string): Promise<GatesRead> {
  const sessionTracker = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new Error(`no session snapshot for ${sessionUri}`);
  let chatTracker: ChannelTracker<ChatState> | null = null;
  try {
    const sessionState = sessionTracker.state;
    const chatUri = sessionState.defaultChat ?? sessionState.chats?.[0]?.resource ?? null;
    let gates: PendingGate[] = []; let activeTurnId: string | null = null;
    if (chatUri) {
      chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
      if (chatTracker) {
        activeTurnId = chatTracker.state.activeTurn?.id ?? null;
        gates = collectPendingGates(chatTracker.state);
      }
    }
    return { sessionUri, title: sessionState.title ?? null, chatUri, activeTurnId, gates };
  } finally {
    await chatTracker?.close().catch(() => {});
    await sessionTracker.close().catch(() => {});
  }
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
