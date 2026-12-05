/** Tier 3 direct-drive: send one exact-text prompt to one existing session.
 *
 *  Flow (all reads until dispatch):
 *    subscribe session -> resolve chat URI (defaultChat ?? chats[0])
 *    subscribe chat -> canary (mode gate on activeTurn; see SendMode)
 *    caller adds chat URI to the transport WriteGate
 *    dispatch per mode -> verify it lands in chat state
 *
 *  Dispatch is fire-and-forget write-ahead: NEVER blind-retry. A verify
 *  timeout means outcome unknown, reported as such. */
import { createHash, randomUUID } from "node:crypto";
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ChatState, SessionState, StateAction } from "@microsoft/agent-host-protocol";
import type { AhpClient, Subscription } from "@microsoft/agent-host-protocol/client";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Simple attachment (protocol MessageAttachmentKind.Simple): the document
 *  text rides in modelRepresentation; label is display-only. Host support
 *  at negotiated 1.0.0 is unverified until a live send (2026-12-03). */
export interface SimpleAttachment {
  type: "simple";
  label: string;
  displayKind: "document";
  modelRepresentation: string;
}

export function buildSimpleAttachment(label: string, text: string): SimpleAttachment {
  return { type: "simple", label, displayKind: "document", modelRepresentation: text };
}

/** Per-message model selection (protocol ModelSelection): model id plus
 *  model-specific config values from the model's configSchema (e.g.
 *  thinkingLevel / reasoningEffort for effort). Spawns without a model
 *  fail host-side until the UI supplies one (2026-12-03) — senders pick
 *  intentionally per task class. List ids/schemas via `cli models`. */
export interface ModelSelection {
  id: string;
  config?: Record<string, string | number | boolean>;
}

/** Per-message custom agent selection (protocol AgentSelection): the uri
 *  matches an AgentCustomization.uri from session state customizations.
 *  Absent = provider default. List agents via `cli agents`; selection is
 *  intentional per task class — see
 *  docs/agent-selection.md. */
export interface AgentSelection {
  uri: string;
}

export interface CustomAgent {
  id: string;
  name: string;
  uri: string;
  description?: string;
  /** Model the agent file pins (frontmatter `model`), if any. */
  model?: string;
  enabled: boolean;
}

/** Walk a session's customizations tree, collecting type=agent entries. */
export function listCustomAgents(state: SessionState): CustomAgent[] {
  const out: CustomAgent[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === "object") {
      const o = node as Record<string, unknown>;
      if (o.type === "agent" && typeof o.name === "string" && typeof o.uri === "string") {
        out.push({
          id: typeof o.id === "string" ? o.id : o.name,
          name: o.name,
          uri: o.uri,
          ...(typeof o.description === "string" ? { description: o.description } : {}),
          ...(typeof o.model === "string" ? { model: o.model } : {}),
          enabled: o.enabled !== false,
        });
      }
      if (Array.isArray(o.children)) walk(o.children);
    }
  };
  walk((state as { customizations?: unknown }).customizations ?? []);
  return out;
}

/** Resolve an agent name, id, or uri to its selection. Canary-aborts on
 *  no match or ambiguity — never silently send with the wrong agent. */
export function resolveAgentSelection(state: SessionState, nameOrIdOrUri: string): { selection: AgentSelection; agent: CustomAgent } {
  const agents = listCustomAgents(state);
  const matches = agents.filter((a) => a.name === nameOrIdOrUri || a.id === nameOrIdOrUri || a.uri === nameOrIdOrUri);
  if (matches.length === 0) throw new CanaryError(`custom agent not found on this session: "${nameOrIdOrUri}" (${agents.length} agents available; list via cli agents)`);
  const unique = [...new Map(matches.map((a) => [a.uri, a])).values()];
  if (unique.length > 1) throw new CanaryError(`custom agent "${nameOrIdOrUri}" is ambiguous (${unique.length} distinct uris) — pass the full uri`);
  const agent = unique[0];
  return { selection: { uri: agent.uri }, agent };
}

export interface TurnStartedAction {
  type: "chat/turnStarted";
  turnId: string;
  startedAt: string;
  message: { text: string; origin: { kind: "user" }; attachments?: SimpleAttachment[]; model?: ModelSelection; agent?: AgentSelection };
}

export function buildTurnStartedAction(text: string, turnId: string = randomUUID(), startedAt: string = new Date().toISOString(), attachments?: SimpleAttachment[], model?: ModelSelection, agent?: AgentSelection): TurnStartedAction {
  return { type: "chat/turnStarted", turnId, startedAt, message: { text, origin: { kind: "user" }, ...(attachments?.length ? { attachments } : {}), ...(model ? { model } : {}), ...(agent ? { agent } : {}) } };
}

/** Send modes: immediate = turnStarted now (canary requires no turn in
 *  flight; the default and the pre-modes behavior); queue/steer =
 *  chat/pendingMessageSet (queued runs after the current turn — or
 *  immediately if the chat is idle — steering is injected into the running
 *  turn); stop-and-send = chat/turnCancelled on the active turn, wait for
 *  it to clear, then turnStarted. stop-and-send cancels running work: the
 *  ticket must name the session and the turn being cancelled. */
export type SendMode = "immediate" | "queue" | "steer" | "stop-and-send";
export const SEND_MODES: readonly SendMode[] = ["immediate", "queue", "steer", "stop-and-send"];

export function isSendMode(v: unknown): v is SendMode {
  return typeof v === "string" && (SEND_MODES as readonly string[]).includes(v);
}

export interface PendingMessageSetAction {
  type: "chat/pendingMessageSet";
  kind: "queued" | "steering";
  id: string;
  message: { text: string; origin: { kind: "user" }; attachments?: SimpleAttachment[]; model?: ModelSelection; agent?: AgentSelection };
}

export function buildPendingMessageSetAction(kind: "queued" | "steering", id: string, text: string, attachments?: SimpleAttachment[], model?: ModelSelection, agent?: AgentSelection): PendingMessageSetAction {
  return { type: "chat/pendingMessageSet", kind, id, message: { text, origin: { kind: "user" }, ...(attachments?.length ? { attachments } : {}), ...(model ? { model } : {}), ...(agent ? { agent } : {}) } };
}

export interface TurnCancelledAction {
  type: "chat/turnCancelled";
  turnId: string;
  duration: number;
}

export function buildTurnCancelledAction(turnId: string, duration: number): TurnCancelledAction {
  return { type: "chat/turnCancelled", turnId, duration };
}

/** Pure mode gate: may this mode proceed given turn-in-flight state?
 *  Returns an abort reason, or undefined to proceed. */
export function modeGateReason(mode: SendMode, hasActiveTurn: boolean): string | undefined {
  if (mode === "immediate" && hasActiveTurn) return "chat has a turn in flight; immediate mode aborts (use --mode queue|steer|stop-and-send)";
  if (mode === "stop-and-send" && !hasActiveTurn) return "stop-and-send needs a turn in flight to cancel; chat is idle (use immediate)";
  return undefined;
}

export function resolveChatUri(state: SessionState): string | undefined {
  return state.defaultChat ?? state.chats?.[0]?.resource;
}

type Reducer<S> = (state: S, action: StateAction) => S;
class ChannelTracker<S> {
  state!: S;
  private pump: Promise<void>;
  constructor(private client: AhpClient, private uri: string, subscription: Subscription, initial: S, reduce: Reducer<S>) {
    this.state = initial;
    this.pump = (async () => {
      try {
        for await (const ev of subscription) {
          if (ev.type === "action") {
            try { this.state = reduce(this.state, ev.params.action); } catch { /* keep prior state */ }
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

export async function subscribeTracker<S>(client: AhpClient, uri: string, reduce: Reducer<S>): Promise<ChannelTracker<S> | null> {
  const { result, subscription } = await client.subscribe(uri);
  const snap = result.snapshot?.state as S | undefined;
  if (!snap) {
    try { await client.unsubscribe(uri); } catch { /* best effort */ }
    return null;
  }
  return new ChannelTracker(client, uri, subscription, snap, reduce);
}

export interface PromptPlan {
  sessionUri: string;
  chatUri: string;
  action: TurnStartedAction | PendingMessageSetAction;
  textSha256: string;
  /** Resolved custom agent, when one was requested. */
  agent?: CustomAgent;
  mode: SendMode;
  /** Pending message id (queue/steer modes). */
  pendingId?: string;
  /** Active turn to cancel first (stop-and-send mode). */
  cancelTurnId?: string;
  cancelDurationMs?: number;
}

export class CanaryError extends Error {
  constructor(message: string) { super(message); this.name = "CanaryError"; }
}
/** Canary abort because --expect-title did not match (its own --json error
 *  code, `title-mismatch`). Still a CanaryError. */
export class TitleMismatchError extends CanaryError {}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on any mismatch (caller aborts). */
export async function planPrompt(
  client: AhpClient,
  args: { sessionUri: string; text: string; expectTitle?: string; turnId?: string; startedAt?: string; attachments?: SimpleAttachment[]; model?: ModelSelection; agent?: string; mode?: SendMode },
): Promise<{ plan: PromptPlan; chatTracker: ChannelTracker<ChatState>; sessionTracker: ChannelTracker<SessionState> }> {
  const mode: SendMode = args.mode ?? "immediate";
  if (!isSendMode(mode)) throw new CanaryError(`invalid send mode: ${String(mode)}`);
  const sessionTracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new CanaryError(`no session snapshot for ${args.sessionUri}`);
  const sessionState = sessionTracker.state;
  let agentSelection: AgentSelection | undefined;
  let resolvedAgent: CustomAgent | undefined;
  if (args.agent) {
    try {
      const r = resolveAgentSelection(sessionState, args.agent);
      agentSelection = r.selection; resolvedAgent = r.agent;
    } catch (e) {
      await sessionTracker.close();
      throw e;
    }
  }
  if (args.expectTitle !== undefined && sessionState.title !== args.expectTitle) {
    await sessionTracker.close();
    throw new TitleMismatchError(`session title mismatch: expected "${args.expectTitle}", got "${sessionState.title ?? "(none)"}"`);
  }
  const chatUri = resolveChatUri(sessionState);
  if (!chatUri) { await sessionTracker.close(); throw new CanaryError(`session ${args.sessionUri} has no chat`); }
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  const activeTurn = chatTracker.state.activeTurn as { id: string; startedAt?: string } | undefined;
  const gateReason = modeGateReason(mode, Boolean(activeTurn));
  if (gateReason) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`chat ${chatUri}: ${gateReason}`);
  }
  let action: TurnStartedAction | PendingMessageSetAction;
  let pendingId: string | undefined;
  if (mode === "queue" || mode === "steer") {
    pendingId = randomUUID();
    action = buildPendingMessageSetAction(mode === "queue" ? "queued" : "steering", pendingId, args.text, args.attachments, args.model, agentSelection);
  } else {
    action = buildTurnStartedAction(args.text, args.turnId, args.startedAt, args.attachments, args.model, agentSelection);
  }
  const startedMs = activeTurn?.startedAt ? Date.parse(activeTurn.startedAt) : NaN;
  const cancelDurationMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
  return {
    plan: {
      sessionUri: args.sessionUri, chatUri, action, textSha256: sha256Hex(args.text), mode,
      ...(resolvedAgent ? { agent: resolvedAgent } : {}),
      ...(pendingId ? { pendingId } : {}),
      ...(mode === "stop-and-send" && activeTurn ? { cancelTurnId: activeTurn.id, cancelDurationMs } : {}),
    },
    chatTracker, sessionTracker,
  };
}

export interface DispatchResult {
  mode: SendMode;
  /** turnStarted turnId (immediate / stop-and-send) or pending id (queue/steer). */
  turnId: string;
  /** clientSeq of the message dispatch; -1 when it was never sent. */
  clientSeq: number;
  verified: boolean;
  /** False only when stop-and-send's cancel did not clear the active turn
   *  in time: the message was NOT dispatched. */
  sent: boolean;
  /** stop-and-send: the turn the cancel targeted, and whether it cleared. */
  cancelledTurnId?: string;
  cancelCleared?: boolean;
}

/** Dispatch the planned send per mode and verify it lands in chat state.
 *  Caller MUST have added plan.chatUri to the transport WriteGate first.
 *    immediate: turnStarted; verify the turn appears.
 *    queue/steer: pendingMessageSet; verify the id appears in
 *      queuedMessages / steeringMessage, or a new turn carrying our text
 *      starts (the host may consume a queued message on an idle chat
 *      before we observe the pending entry).
 *    stop-and-send: turnCancelled; wait (bounded) for activeTurn to clear;
 *      then turnStarted + immediate verify. If the cancel does not clear,
 *      stop and report — the message is NOT sent.
 *  Returns verified=false on timeout (outcome unknown; do not retry). */
export async function dispatchPrompt(
  client: AhpClient,
  planned: { plan: PromptPlan; chatTracker: ChannelTracker<ChatState> },
  verifyTimeoutMs = 15000,
): Promise<DispatchResult> {
  const { plan, chatTracker } = planned;
  const mode = plan.mode ?? "immediate";
  let cancel: { cancelledTurnId: string; cancelCleared: boolean } | undefined;
  if (mode === "stop-and-send") {
    if (!plan.cancelTurnId) throw new CanaryError("stop-and-send plan has no turn to cancel");
    client.dispatch(plan.chatUri, buildTurnCancelledAction(plan.cancelTurnId, plan.cancelDurationMs ?? 0) as never);
    const cleared = await chatTracker.waitFor((s) => !s.activeTurn, verifyTimeoutMs);
    cancel = { cancelledTurnId: plan.cancelTurnId, cancelCleared: cleared };
    const turnId = (plan.action as TurnStartedAction).turnId;
    if (!cleared) return { mode, turnId, clientSeq: -1, verified: false, sent: false, ...cancel };
  }
  if (mode === "queue" || mode === "steer") {
    const action = plan.action as PendingMessageSetAction;
    const pid = action.id;
    // Baseline: turns that existed before dispatch can't count as ours.
    const before = new Set((chatTracker.state.turns ?? []).map((t) => t.id));
    if (chatTracker.state.activeTurn) before.add(chatTracker.state.activeTurn.id);
    const isOurTurn = (t: { id: string; message?: { text?: string } } | undefined) => Boolean(t && !before.has(t.id) && t.message?.text === action.message.text);
    const handle = client.dispatch(plan.chatUri, action as never);
    const verified = await chatTracker.waitFor(
      (s) => (s.queuedMessages ?? []).some((m) => m.id === pid)
        || s.steeringMessage?.id === pid
        || (s.turns ?? []).some((t) => isOurTurn(t))
        || isOurTurn(s.activeTurn),
      verifyTimeoutMs,
    );
    return { mode, turnId: pid, clientSeq: handle.clientSeq, verified, sent: true };
  }
  const turnId = (plan.action as TurnStartedAction).turnId;
  const handle = client.dispatch(plan.chatUri, plan.action as never);
  const verified = await chatTracker.waitFor(
    (s) => (s.turns ?? []).some((t) => t.id === turnId) || s.activeTurn?.id === turnId,
    verifyTimeoutMs,
  );
  return { mode, turnId, clientSeq: handle.clientSeq, verified, sent: true, ...(cancel ?? {}) };
}
