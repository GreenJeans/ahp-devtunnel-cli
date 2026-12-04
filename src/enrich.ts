/** Session-content enrichment: subscribe to a session's chat + changeset
 *  channels and distill deterministic signals (open question, outstanding
 *  items, PR / work-item refs, uncommitted files) so a board's
 *  suggestion scan can reason about what is actually IN a session, not
 *  just its listSessions summary. No LLM calls — heuristics only.
 *
 *  Channel addressing (AHP 1.1.0, see README "Enrichment" for citations):
 *  chat URIs are NOT derived from the session URI. Subscribe to the
 *  session channel first; `SessionState.chats[].resource` (prefer
 *  `SessionState.defaultChat`) gives the `ahp-chat:/…` URI. The subscribe
 *  result carries a snapshot whose `ChatState.turns` is the tail window;
 *  `fetchTurns` returns `{}` — older turns arrive as `chat/turnsLoaded`
 *  actions on the chat subscription, applied here with the package's own
 *  `chatReducer` (`AhpStateMirror` has no chat routing, so this module
 *  keeps its own per-channel trackers on the official reducers).
 *  Changesets come from the `SessionState.changesets` catalogue (fallback:
 *  `ChatState.changesets`): pick the `uncommitted` entry whose
 *  `uriTemplate` is static (no `{…}` variables) and subscribe to it.
 *
 *  READ tier only: every method used (subscribe / unsubscribe /
 *  fetchTurns / listSessions / initialize) is in the transport allowlist. */
import { chatReducer, changesetReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { Changeset, ChangesetState, ChatState, SessionState, SessionSummary, StateAction, Turn } from "@microsoft/agent-host-protocol";
import type { AhpClient, Subscription } from "@microsoft/agent-host-protocol/client";
import { fileUriToPath, mapSession, type HostRef, type MappedSession } from "./map-session.js";

export const MAX_TURN_TEXT_CHARS = 60_000;
const MAX_EXCERPT_CHARS = 240;
const MAX_DIGEST_CHARS = 280;
const MAX_NOTES_CHARS = 3000;
const MAX_CONTEXT_CHARS = 1000;
const MAX_UNADDRESSED = 5;
const MAX_PR_LINKS = 6;
const MAX_UNCOMMITTED_FILES = 8;

export type UncommittedFileStatus = "added" | "modified" | "deleted" | "renamed";
export interface UncommittedFile { path: string; status: UncommittedFileStatus; }
export interface UncommittedSummary {
  count: number; files: UncommittedFile[];
  source: "changeset" | "summary" | "none";
  additions: number | null; deletions: number | null;
}
export interface PrRef { ref: string; statedState: string | null; }
export interface EnrichmentSignals {
  lastSpeaker: "agent" | "user" | "none";
  lastAgentExcerpt: string;
  openQuestion: boolean;
  openQuestionText: string;
  unaddressedItems: string[];
  prLinks: string[];
  uncommittedFiles: UncommittedSummary;
}
export interface SessionContext { uncommitted: string; prs: string; open_items: string; }
export interface EnrichmentEntry {
  host: string; title: string; digestLine: string; notesBlock: string;
  context: SessionContext; signals: EnrichmentSignals;
}

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

export function collapseWs(s: string): string { return s.replace(/\s+/g, " ").trim(); }
export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}
export function splitSentences(text: string): string[] {
  // Newlines are sentence boundaries too: agent markdown puts list items
  // and closing questions on their own lines, often with no terminator.
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    for (const s of collapseWs(line).split(/(?<=[.!?])\s+/)) {
      const t = s.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Turn text extraction                                                */
/* ------------------------------------------------------------------ */

export interface TurnText { userText: string; agentText: string; openInputText: string | null; }
interface PartLike { kind: string; content?: unknown; request?: unknown; response?: unknown; }

/** Prompt text of an elicitation request: its message, else first question. */
export function inputRequestText(req: unknown): string | null {
  if (!req || typeof req !== "object") return null;
  const r = req as { message?: unknown; questions?: unknown };
  if (typeof r.message === "string" && r.message.trim()) return collapseWs(r.message);
  if (Array.isArray(r.questions)) {
    for (const q of r.questions) {
      const m = (q as { message?: unknown } | null)?.message;
      if (typeof m === "string" && m.trim()) return collapseWs(m);
    }
  }
  return null;
}

/** Flatten one turn: user text, agent markdown text, and the prompt of an
 *  unresolved input-request part (a protocol-native "waiting on you"). */
export function turnText(turn: Turn): TurnText {
  const parts = (turn.responseParts ?? []) as unknown as PartLike[];
  const md: string[] = [];
  let openInputText: string | null = null;
  for (const p of parts) {
    if (p.kind === "markdown" && typeof p.content === "string") md.push(p.content);
    else if (p.kind === "inputRequest" && p.response === undefined) {
      openInputText = inputRequestText(p.request) ?? "The agent is waiting on an input request.";
    }
  }
  return { userText: turn.message?.text ?? "", agentText: md.join("\n"), openInputText };
}

/** Newest-first walk under a total character budget. A single oversized
 *  newest turn keeps the TAIL of its agent text — the ending carries the
 *  summary and the ask. Returns texts in chronological order. */
export function collectTurnTexts(turns: readonly Turn[], capChars: number = MAX_TURN_TEXT_CHARS): TurnText[] {
  const picked: TurnText[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turnText(turns[i]);
    const len = t.userText.length + t.agentText.length;
    if (picked.length > 0 && used + len > capChars) break;
    if (len > capChars) {
      const room = Math.max(0, capChars - t.userText.length);
      t.agentText = t.agentText.slice(t.agentText.length - room);
      picked.unshift(t);
      break;
    }
    used += len;
    picked.unshift(t);
  }
  return picked;
}

/* ------------------------------------------------------------------ */
/* Signal heuristics                                                   */
/* ------------------------------------------------------------------ */

const QUESTION_PHRASES = [
  "should i", "would you like", "let me know", "waiting for",
  "please confirm", "please review", "please approve", "shall i",
  "do you want", "can you confirm", "need your input", "your approval",
];
/** Open question in the final agent message: an approval/decision phrase
 *  (searched from the end — the ask usually comes last) or a trailing "?". */
export function detectOpenQuestion(agentText: string): { open: boolean; text: string } {
  if (!agentText.trim()) return { open: false, text: "" };
  const sentences = splitSentences(agentText);
  for (let i = sentences.length - 1; i >= 0; i--) {
    const lower = sentences[i].toLowerCase();
    if (QUESTION_PHRASES.some((p) => lower.includes(p))) return { open: true, text: truncate(sentences[i], 300) };
  }
  const tail = collapseWs(agentText).replace(/[*_`#>\s]+$/, "");
  if (tail.endsWith("?") && sentences.length) return { open: true, text: truncate(sentences[sentences.length - 1], 300) };
  return { open: false, text: "" };
}

const TASK_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s*\[\s\]\s*(.+)$/;
const KEYWORD_RE = /\b(todo|to-do|remaining|next steps?|not yet|still needs?|follow[- ]?ups?)\b/i;
/** Outstanding items the agent left in its messages: unchecked task items
 *  plus TODO / remaining / next-steps / not-yet / still-need / follow-up
 *  lines. A keyword at the start of a line is a header — the item is what
 *  follows it; a bare header ("## Next steps") yields nothing. */
export function extractUnaddressedItems(agentTexts: readonly string[], max: number = MAX_UNADDRESSED): string[] {
  const out: string[] = []; const seen = new Set<string>();
  const push = (raw: string) => {
    const item = truncate(collapseWs(raw.replace(/^[-*+>]\s*/, "")), 180);
    const key = item.toLowerCase();
    if (item.length < 4 || seen.has(key) || out.length >= max) return;
    seen.add(key); out.push(item);
  };
  for (const text of agentTexts) {
    for (const line of text.split(/\r?\n/)) {
      const task = TASK_ITEM_RE.exec(line);
      if (task) { push(task[1]); continue; }
      const stripped = line.replace(/^[\s#>*+-]+/, "").replace(/^\d+[.)]\s*/, "");
      const m = KEYWORD_RE.exec(stripped);
      if (!m) continue;
      if (m.index <= 2) {
        const rest = stripped.slice(m.index + m[0].length).replace(/^[:\-–—]\s*/, "").trim();
        if (rest.length >= 3) push(rest);
      } else if (stripped.length >= 12) {
        push(stripped);
      }
    }
  }
  return out;
}

const URL_RE = /https?:\/\/[^\s<>"'()[\]{}]+/g;
const PR_URL_RE = /\/(pull\/\d+|pullrequest\/\d+)(\/|$|[?#])/i;
const PR_STATE_KEYWORDS: [RegExp, string][] = [
  [/\bmerged\b/i, "merged"], [/\bclosed\b/i, "closed"], [/\bdraft\b/i, "draft"],
  [/\bapproved\b/i, "approved"], [/\bopen(ed|s|ing)?\b/i, "open"],
];
function statedStateIn(text: string, ref: string): string | null {
  const sentence = splitSentences(text).find((s) => s.includes(ref)) ?? text;
  for (const [re, label] of PR_STATE_KEYWORDS) if (re.test(sentence)) return label;
  return null;
}
/** PR / work-item refs with any state the turns themselves state about
 *  them ("merged", "draft", …) taken from the sentence that mentions
 *  the ref. AHP carries no PR state of its own — unstated stays null. */
export function extractPrRefs(texts: readonly string[], max: number = MAX_PR_LINKS): PrRef[] {
  const out: PrRef[] = []; const seen = new Set<string>();
  const push = (ref: string, sourceText: string, raw: string = ref) => {
    const key = ref.toLowerCase();
    if (seen.has(key) || out.length >= max) return;
    seen.add(key); out.push({ ref, statedState: statedStateIn(sourceText, raw) });
  };
  for (const text of texts) {
    for (const m of text.matchAll(URL_RE)) {
      const url = m[0].replace(/[.,;:]+$/, "");
      if (PR_URL_RE.test(url)) push(url, text);
    }
    for (const m of text.matchAll(/\bPR\s+#(\d+)\b/gi)) push(`PR #${m[1]}`, text, m[0]);
    // ADO convention is the bare form ("PR 90541");
    // require 4+ digits so "PR 2024 roadmap"-style prose stays unlikely.
    for (const m of text.matchAll(/\bPR\s+(\d{4,})\b/g)) push(`PR #${m[1]}`, text, m[0]);
    for (const m of text.matchAll(/\bAB#(\d{4,})\b/g)) push(`AB#${m[1]}`, text);
  }
  return out;
}
export function extractPrLinks(texts: readonly string[], max: number = MAX_PR_LINKS): string[] {
  return extractPrRefs(texts, max).map((r) => r.ref);
}

/* ------------------------------------------------------------------ */
/* Changeset                                                           */
/* ------------------------------------------------------------------ */

/** Pick the subscribable changeset URI for uncommitted work: a static
 *  template (no `{…}` variables — per-turn templates are not expanded),
 *  preferring `uncommitted`, then `session`, then any static entry. */
export function pickChangesetUri(entries: readonly Changeset[] | undefined): string | null {
  if (!entries?.length) return null;
  const statik = entries.filter((e) => !e.uriTemplate.includes("{"));
  return statik.find((e) => e.changeKind === "uncommitted")?.uriTemplate
    ?? statik.find((e) => e.changeKind === "session")?.uriTemplate
    ?? statik[0]?.uriTemplate ?? null;
}

export function summarizeChangeset(state: ChangesetState): UncommittedSummary {
  const files: UncommittedFile[] = [];
  let additions = 0, deletions = 0, haveDiff = false;
  for (const f of state.files ?? []) {
    const before = f.edit?.before?.uri; const after = f.edit?.after?.uri;
    const path = fileUriToPath(after ?? before ?? f.id);
    const status: UncommittedFileStatus = !before && after ? "added"
      : before && !after ? "deleted"
      : before && after && before !== after ? "renamed" : "modified";
    files.push({ path, status });
    if (f.edit?.diff) { haveDiff = true; additions += f.edit.diff.added ?? 0; deletions += f.edit.diff.removed ?? 0; }
  }
  return {
    count: files.length, files: files.slice(0, MAX_UNCOMMITTED_FILES), source: "changeset",
    additions: haveDiff ? additions : null, deletions: haveDiff ? deletions : null,
  };
}

/** Fallback when no changeset channel is reachable: the summary counts. */
export function summarizeSummaryChanges(summary: SessionSummary): UncommittedSummary {
  const n = summary.changes?.files ?? 0;
  if (n <= 0) return { count: 0, files: [], source: "none", additions: null, deletions: null };
  return {
    count: n, files: [], source: "summary",
    additions: summary.changes?.additions ?? null, deletions: summary.changes?.deletions ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* Digest assembly                                                     */
/* ------------------------------------------------------------------ */

export function extractSignals(args: {
  turnTexts: readonly TurnText[];
  uncommitted: UncommittedSummary;
  sessionInputText: string | null;
}): { signals: EnrichmentSignals; prRefs: PrRef[] } {
  const { turnTexts } = args;
  const last = turnTexts[turnTexts.length - 1];
  let finalAgentText = "";
  for (let i = turnTexts.length - 1; i >= 0; i--) {
    if (turnTexts[i].agentText.trim()) { finalAgentText = turnTexts[i].agentText; break; }
  }
  let oq = detectOpenQuestion(finalAgentText);
  if (last?.openInputText) oq = { open: true, text: truncate(collapseWs(last.openInputText), 300) };
  if (args.sessionInputText) {
    oq = { open: true, text: oq.open ? oq.text : truncate(collapseWs(args.sessionInputText), 300) };
  }
  const scanTexts = turnTexts.flatMap((t) => [t.userText, t.agentText]);
  const prRefs = extractPrRefs(scanTexts);
  const signals: EnrichmentSignals = {
    lastSpeaker: !last ? "none" : last.agentText.trim() ? "agent" : "user",
    lastAgentExcerpt: truncate(collapseWs(finalAgentText), MAX_EXCERPT_CHARS),
    openQuestion: oq.open,
    openQuestionText: oq.open ? oq.text : "",
    unaddressedItems: extractUnaddressedItems(turnTexts.map((t) => t.agentText)),
    prLinks: prRefs.map((r) => r.ref),
    uncommittedFiles: args.uncommitted,
  };
  return { signals, prRefs };
}

export function buildDigestLine(args: { lastActivityAt: string; signals: EnrichmentSignals }): string {
  const s = args.signals;
  if (s.openQuestion) return truncate(`Waiting on you: ${s.openQuestionText}`, MAX_DIGEST_CHARS);
  if (s.unaddressedItems.length) return truncate(`${s.unaddressedItems.length} outstanding: ${s.unaddressedItems[0]}`, MAX_DIGEST_CHARS);
  if (s.uncommittedFiles.count > 0) {
    const paths = s.uncommittedFiles.files.slice(0, 3).map((f) => f.path).join(", ");
    return truncate(`${s.uncommittedFiles.count} uncommitted file${s.uncommittedFiles.count === 1 ? "" : "s"}${paths ? `: ${paths}` : ""}`, MAX_DIGEST_CHARS);
  }
  if (s.lastAgentExcerpt) return truncate(s.lastAgentExcerpt, MAX_DIGEST_CHARS);
  return truncate(`Last activity ${args.lastActivityAt}`, MAX_DIGEST_CHARS);
}

export function buildNotesBlock(args: { lastAgentMessage: string; signals: EnrichmentSignals }): string {
  const s = args.signals; const sections: string[] = [];
  if (args.lastAgentMessage.trim()) sections.push(`Last agent message:\n${truncate(args.lastAgentMessage.trim(), 1500)}`);
  if (s.openQuestion) sections.push(`Waiting on you:\n${s.openQuestionText}`);
  if (s.unaddressedItems.length) sections.push(`Outstanding:\n${s.unaddressedItems.map((i) => `- ${i}`).join("\n")}`);
  if (s.prLinks.length) sections.push(`PRs/work items:\n${s.prLinks.map((i) => `- ${i}`).join("\n")}`);
  if (s.uncommittedFiles.count > 0) {
    const u = s.uncommittedFiles;
    const counts = u.additions !== null && u.deletions !== null ? ` · +${u.additions} −${u.deletions}` : "";
    const head = `${u.count} file${u.count === 1 ? "" : "s"} (${u.source === "changeset" ? "changeset" : "session summary counts"}${counts})`;
    sections.push(`Uncommitted:\n${[head, ...u.files.map((f) => `- ${f.path} (${f.status})`)].join("\n")}`);
  }
  return truncate(sections.join("\n\n"), MAX_NOTES_CHARS);
}

/** Plain-text per-session context for a board session record. */
export function buildContext(signals: EnrichmentSignals, prRefs: readonly PrRef[]): SessionContext {
  const u = signals.uncommittedFiles;
  let uncommitted = "";
  if (u.count > 0) {
    const list = u.files.map((f) => `${f.path} (${f.status})`).join(", ");
    const more = u.count > u.files.length ? `, +${u.count - u.files.length} more` : "";
    const counts = u.additions !== null && u.deletions !== null ? ` — +${u.additions} −${u.deletions} uncommitted` : " — uncommitted";
    uncommitted = truncate(`${u.count} file${u.count === 1 ? "" : "s"} dirty${list ? `: ${list}${more}` : ""}${counts}`, MAX_CONTEXT_CHARS);
  }
  const prs = truncate(
    prRefs.map((r) => `${r.ref} (${r.statedState ?? "mentioned in session; state not stated"})`).join("; "),
    MAX_CONTEXT_CHARS,
  );
  const openLines: string[] = [];
  const seenOpen = new Set<string>();
  const pushLine = (raw: string) => {
    const line = truncate(collapseWs(raw), 200);
    const key = line.toLowerCase();
    if (line && !seenOpen.has(key)) { seenOpen.add(key); openLines.push(line); }
  };
  if (signals.openQuestion) pushLine(signals.openQuestionText);
  for (const item of signals.unaddressedItems) pushLine(item);
  return { uncommitted, prs, open_items: truncate(openLines.join("\n"), MAX_CONTEXT_CHARS) };
}

export function buildEnrichment(mapped: MappedSession, signals: EnrichmentSignals, prRefs: readonly PrRef[], lastAgentMessage: string): EnrichmentEntry {
  return {
    host: mapped.host, title: mapped.title,
    digestLine: buildDigestLine({ lastActivityAt: mapped.lastActivityAt, signals }),
    notesBlock: buildNotesBlock({ lastAgentMessage, signals }),
    context: buildContext(signals, prRefs),
    signals,
  };
}

/** Summary-only entry when the session's channels can't be read. */
export function fallbackEnrichment(mapped: MappedSession, summary: SessionSummary): EnrichmentEntry {
  const signals: EnrichmentSignals = {
    lastSpeaker: "none", lastAgentExcerpt: "", openQuestion: false, openQuestionText: "",
    unaddressedItems: [], prLinks: [], uncommittedFiles: summarizeSummaryChanges(summary),
  };
  return buildEnrichment(mapped, signals, [], "");
}

/** Prompt text of outstanding session-level input requests
 *  (`SessionState.inputNeeded`, excluding client-execution entries —
 *  those are delegated work, not a question for the operator). */
export function inputNeededPrompt(state: SessionState): string | null {
  const entries = (state.inputNeeded ?? []).filter(
    (e) => (e as { kind: string }).kind !== "toolClientExecution",
  );
  if (!entries.length) return null;
  for (const e of entries) {
    const t = inputRequestText((e as { request?: unknown }).request);
    if (t) return t;
  }
  return "The session is waiting on an input request.";
}

/* ------------------------------------------------------------------ */
/* Live enrichment (AhpClient subscriptions)                           */
/* ------------------------------------------------------------------ */

type Reducer<S> = (state: S, action: StateAction) => S;

/** Holds one channel's state: seeded from the subscribe snapshot, then
 *  kept current by pumping subscription action envelopes through the
 *  channel's official reducer. (`AhpStateMirror` cannot be used for
 *  chat channels — it has no `ahp-chat:` routing.) */
class ChannelTracker<S> {
  state!: S; // assigned in the constructor before the pump can observe it
  private pump: Promise<void>;
  constructor(private client: AhpClient, private uri: string, subscription: Subscription, initial: S, reduce: Reducer<S>) {
    this.state = initial;
    this.pump = (async () => {
      try {
        for await (const ev of subscription) {
          if (ev.type === "action") {
            try { this.state = reduce(this.state, ev.params.action); } catch { /* rejected action: keep prior state */ }
          }
        }
      } catch { /* subscription closed */ }
    })();
  }
  async waitFor(pred: (s: S) => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred(this.state)) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return pred(this.state);
  }
  async close(): Promise<void> {
    try { await this.client.unsubscribe(this.uri); } catch { /* best effort */ }
    await Promise.race([this.pump, new Promise((r) => setTimeout(r, 500))]);
  }
}

async function subscribeTracker<S>(client: AhpClient, uri: string, reduce: Reducer<S>): Promise<ChannelTracker<S> | null> {
  const { result, subscription } = await client.subscribe(uri);
  const snap = result.snapshot?.state as S | undefined;
  if (!snap) {
    try { await client.unsubscribe(uri); } catch { /* best effort */ }
    return null;
  }
  return new ChannelTracker(client, uri, subscription, snap, reduce);
}

export interface EnrichOutcome { entry: EnrichmentEntry; failed: boolean; }

export async function enrichSession(client: AhpClient, host: HostRef, summary: SessionSummary): Promise<EnrichOutcome> {
  const mapped = mapSession(host, summary);
  let sessionTracker: ChannelTracker<SessionState> | null = null;
  let chatTracker: ChannelTracker<ChatState> | null = null;
  let changesetTracker: ChannelTracker<ChangesetState> | null = null;
  try {
    sessionTracker = await subscribeTracker<SessionState>(client, summary.resource, (s, a) => sessionReducer(s, a as never));
    if (!sessionTracker) return { entry: fallbackEnrichment(mapped, summary), failed: true };
    const sessionState = sessionTracker.state;
    const sessionInputText = inputNeededPrompt(sessionState);
    const chatUri = sessionState.defaultChat ?? sessionState.chats?.[0]?.resource;
    let turnTexts: TurnText[] = [];
    let chatState: ChatState | null = null;
    if (chatUri) {
      chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never)).catch(() => null);
      if (chatTracker) {
        chatState = chatTracker.state;
        const cursor = chatState.turnsNextCursor;
        if (cursor) {
          // fetchTurns returns {} — the host inserts older turns into the
          // subscribed chat state (chat/turnsLoaded) BEFORE responding, so
          // wait until the tracker reflects the load, then read from it.
          const beforeCount = chatState.turns.length;
          await client.request("fetchTurns", { channel: chatUri, cursor }).catch(() => undefined);
          await chatTracker.waitFor((s) => s.turns.length !== beforeCount || s.turnsNextCursor !== cursor, 3000);
          chatState = chatTracker.state;
        }
        turnTexts = collectTurnTexts(chatState.turns ?? []);
      }
    }
    let uncommitted: UncommittedSummary | null = null;
    const csUri = pickChangesetUri(sessionState.changesets ?? chatState?.changesets);
    if (csUri) {
      changesetTracker = await subscribeTracker<ChangesetState>(client, csUri, (s, a) => changesetReducer(s, a as never)).catch(() => null);
      if (changesetTracker) {
        if (changesetTracker.state.status === "computing" || changesetTracker.state.status === "recomputing") {
          await changesetTracker.waitFor((s) => s.status === "ready" || s.status === "error", 3000);
        }
        if (changesetTracker.state.status !== "error") uncommitted = summarizeChangeset(changesetTracker.state);
      }
    }
    const { signals, prRefs } = extractSignals({
      turnTexts,
      uncommitted: uncommitted ?? summarizeSummaryChanges(summary),
      sessionInputText,
    });
    const lastAgentMessage = [...turnTexts].reverse().find((t) => t.agentText.trim())?.agentText ?? "";
    return { entry: buildEnrichment(mapped, signals, prRefs, lastAgentMessage), failed: false };
  } catch {
    return { entry: fallbackEnrichment(mapped, summary), failed: true };
  } finally {
    await changesetTracker?.close().catch(() => {});
    await chatTracker?.close().catch(() => {});
    await sessionTracker?.close().catch(() => {});
  }
}

export interface EnrichCounts { enriched: number; openQuestions: number; withPrLinks: number; withUnaddressed: number; failed: number; }

export interface EnrichOptions {
  /** When set, enrich exactly these externalKeys (archived or not) and
   *  skip everything else. Tier 2 targeted live-check (2026-12-02). */
  onlyExternalKeys?: ReadonlySet<string>;
}
export function shouldEnrich(mapped: MappedSession, opts: EnrichOptions = {}): boolean {
  if (opts.onlyExternalKeys) return opts.onlyExternalKeys.has(mapped.externalKey);
  return !mapped.isArchived;
}
export async function enrichSessions(
  client: AhpClient, host: HostRef, summaries: readonly SessionSummary[], opts: EnrichOptions = {},
): Promise<{ record: Record<string, EnrichmentEntry>; counts: EnrichCounts }> {
  const record: Record<string, EnrichmentEntry> = {};
  const counts: EnrichCounts = { enriched: 0, openQuestions: 0, withPrLinks: 0, withUnaddressed: 0, failed: 0 };
  for (const summary of summaries) {
    const mapped = mapSession(host, summary);
    if (!shouldEnrich(mapped, opts)) continue;
    const { entry, failed } = await enrichSession(client, host, summary);
    record[mapped.externalKey] = entry;
    counts.enriched++;
    if (failed) counts.failed++;
    if (entry.signals.openQuestion) counts.openQuestions++;
    if (entry.signals.prLinks.length) counts.withPrLinks++;
    if (entry.signals.unaddressedItems.length) counts.withUnaddressed++;
  }
  return { record, counts };
}
