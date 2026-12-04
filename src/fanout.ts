/** `cli fanout` (2026-12-03): anchor → children → PRs, READ tier only.
 *
 *  Research finding (live anchor captures): the
 *  VS Code host records NO machine-readable parent pointer on a child
 *  session. Child-side signals are `_meta["vscode.session.initiator"]`
 *  (the spawning tool's name for orchestrator-spawned sessions), title conventions
 *  ("work: AB#… · slug"), and `_meta.git.branchName`. The parent→child
 *  link lives in the ANCHOR's transcript: spawn tool results mention
 *  child `ahp-session:/…` URIs. So fanout scans the anchor's chat state
 *  (all turns, tool payloads included) for session URIs, then reads each
 *  child live. PR refs reuse enrich's extractors. Nothing is written. */
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ChatState, SessionState, SessionSummary } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { decodeStatus } from "./map-session.js";
import { collectTurnTexts, extractPrRefs, type PrRef } from "./enrich.js";

const SESSION_URI_RE = /ahp-session:\/[0-9a-fA-F-]{36}/g;

export function extractSessionUris(text: string, exclude?: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(SESSION_URI_RE)) {
    if (m[0] !== exclude) found.add(m[0]);
  }
  return [...found];
}

export function initiatorOf(state: SessionState): string | null {
  const meta = (state as { _meta?: Record<string, unknown> })._meta;
  const init = meta?.["vscode.session.initiator"] as { name?: string } | undefined;
  return init?.name ?? null;
}

export function branchOf(state: SessionState): string | null {
  const meta = (state as { _meta?: Record<string, unknown> })._meta;
  const git = meta?.["git"] as { branchName?: string } | undefined;
  return git?.branchName ?? null;
}

export interface FanoutChild {
  uri: string;
  title: string;
  status: string;
  archived: boolean;
  initiator: string | null;
  branch: string | null;
  prs: PrRef[];
  reachable: boolean;
}

export interface FanoutTree {
  anchor: { uri: string; title: string; status: string };
  children: FanoutChild[];
}

async function readChatTurns(client: AhpClient, chatUri: string): Promise<ChatState | null> {
  const { result, subscription } = await client.subscribe(chatUri);
  let state = (result as { snapshot: { state: ChatState } }).snapshot.state;
  const pump = (async () => {
    try {
      for await (const ev of subscription) {
        if (ev.type === "action") {
          try { state = chatReducer(state, ev.params.action as never); } catch { /* keep prior */ }
        }
      }
    } catch { /* closed */ }
  })();
  void pump;
  try {
    // Walk older turns in (bounded): host inserts them into subscribed
    // state via chat/turnsLoaded before answering fetchTurns.
    for (let i = 0; i < 10; i++) {
      const cursor = state.turnsNextCursor;
      if (!cursor) break;
      const before = state.turns.length;
      await client.request("fetchTurns", { channel: chatUri, cursor }).catch(() => undefined);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && state.turns.length === before && state.turnsNextCursor === cursor) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (state.turns.length === before && state.turnsNextCursor === cursor) break;
    }
    return state;
  } finally {
    try { await client.unsubscribe(chatUri); } catch { /* best effort */ }
  }
}

async function readSession(client: AhpClient, uri: string): Promise<SessionState | null> {
  try {
    const { result } = await client.subscribe(uri);
    const state = (result as { snapshot: { state: SessionState } }).snapshot.state;
    try { await client.unsubscribe(uri); } catch { /* best effort */ }
    return state;
  } catch {
    return null;
  }
}

export async function collectFanout(
  client: AhpClient,
  anchorUri: string,
  summaries: readonly SessionSummary[],
): Promise<FanoutTree> {
  const anchorState = await readSession(client, anchorUri);
  if (!anchorState) throw new Error(`anchor session not readable: ${anchorUri}`);
  const anchorChatUri = anchorState.defaultChat ?? anchorState.chats?.[0]?.resource;
  let childUris: string[] = [];
  if (anchorChatUri) {
    const chatState = await readChatTurns(client, anchorChatUri);
    if (chatState) childUris = extractSessionUris(JSON.stringify(chatState), anchorUri);
  }
  const summaryByUri = new Map(summaries.map((s) => [s.resource, s]));
  const children: FanoutChild[] = [];
  for (const uri of childUris) {
    const summary = summaryByUri.get(uri);
    const state = await readSession(client, uri);
    if (!state) {
      children.push({ uri, title: summary?.title ?? "", status: "unreachable", archived: summary ? decodeStatus(summary.status as unknown as number).isArchived : false, initiator: null, branch: null, prs: [], reachable: false });
      continue;
    }
    let prs: PrRef[] = [];
    const chatUri = state.defaultChat ?? state.chats?.[0]?.resource;
    if (chatUri) {
      const chatState = await readChatTurns(client, chatUri).catch(() => null);
      if (chatState) {
        const texts = collectTurnTexts(chatState.turns ?? []).flatMap((t) => [t.userText, t.agentText]);
        prs = extractPrRefs(texts);
      }
    }
    children.push({
      uri,
      title: state.title ?? summary?.title ?? "",
      status: decodeStatus(state.status as unknown as number).ahpStatus,
      archived: decodeStatus(state.status as unknown as number).isArchived,
      initiator: initiatorOf(state),
      branch: branchOf(state),
      prs,
      reachable: true,
    });
  }
  children.sort((a, b) => a.title.localeCompare(b.title));
  return {
    anchor: { uri: anchorUri, title: anchorState.title ?? "", status: decodeStatus(anchorState.status as unknown as number).ahpStatus },
    children,
  };
}

export function formatFanout(tree: FanoutTree): string {
  const lines: string[] = [];
  lines.push(`anchor ${tree.anchor.uri} "${tree.anchor.title}" status=${tree.anchor.status}`);
  lines.push(`children: ${tree.children.length}`);
  for (const c of tree.children) {
    const prText = c.prs.length ? ` prs=[${c.prs.map((p) => p.ref).join(", ")}]` : "";
    const branchText = c.branch ? ` branch=${c.branch}` : "";
    const initText = c.initiator ? ` via=${c.initiator}` : "";
    lines.push(`  ${c.uri} "${c.title}" status=${c.status}${c.archived ? " archived" : ""}${initText}${branchText}${prText}${c.reachable ? "" : " UNREACHABLE"}`);
  }
  return lines.join("\n");
}
