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
import type { ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { subscribeTracker, waitForDispatch, type ChannelTracker } from "./tracker.js";
import { answerWatch, attributeClosures, canAbortGate, chatLabels, closedGates, collectOpenGates, describeGates, gateLabels, gatesAtRisk, guardsMode, type GatePolicy, type OpenGate, type SendIdentity, type UnattributedGate } from "./gate-guard.js";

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

export { subscribeTracker, ChannelTracker } from "./tracker.js";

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
  /** Open gates this send would abort (guarded modes only; see
   *  src/gate-guard.ts). Non-empty only under gatePolicy report/abort:
   *  under "refuse" the plan throws GateOpenError instead. */
  openGates?: OpenGate[];
  /** Chats the guard could not read and the host lists no gate on. Like
   *  openGates, non-empty only under gatePolicy report/abort. */
  unreadableChats?: string[];
  gatePolicy?: GatePolicy;
  /** Gates on the target chat some client answered since the plan (live;
   *  see answerWatch). Modes --abort-gate applies to only. */
  clientAnswered?: ReadonlySet<string>;
  /** How each gate that closed on the target chat was closed (live, same
   *  watch), and this send's own dispatches (recorded by dispatchPrompt when
   *  its caller names the client): what attributeClosures decides on. */
  gateClosures?: SendIdentity["gateClosures"];
  dispatches?: NonNullable<SendIdentity["dispatches"]>[number][];
  /** Named gates that closed without evidence that this send closed them. */
  unattributedGates?: UnattributedGate[];
}

export class CanaryError extends Error {
  constructor(message: string) { super(message); this.name = "CanaryError"; }
}
/** Canary abort because --expect-title did not match (its own --json error
 *  code, `title-mismatch`). Still a CanaryError. */
export class TitleMismatchError extends CanaryError {}
/** The gate guard's refusal (its own --json error code, `gate-open`): the
 *  send would abort an open gate, or could — a chat of the session is
 *  unreadable and nothing shows it has none. Thrown before any ticket is
 *  consumed and before any dispatch. Still a CanaryError. */
export class GateOpenError extends CanaryError {
  constructor(readonly sessionUri: string, readonly mode: SendMode, readonly gates: OpenGate[], readonly unreadable: string[] = []) {
    const why = [
      gates.length ? `has ${gates.length} open gate(s) that a ${mode} send would abort: ${describeGates(gates)}` : "",
      unreadable.length ? `has ${unreadable.length} chat(s) that could not be read, so a gate a ${mode} send would abort cannot be ruled out: ${chatLabels(unreadable)}` : "",
    ].filter(Boolean).join("; and ");
    const first = [
      gates.length ? `answer the gate first${gates.some((g) => g.kind === "result-confirmation") ? " (a result confirmation in the host's own UI, not with this CLI)" : ""}` : "",
      unreadable.length ? "retry once the chat can be read" : "",
    ].filter(Boolean).join(" and ");
    const way = mode === "immediate"
      ? `${first}, or use --mode queue (immediate never proceeds over a running turn)`
      : `${first}, use --mode queue, or have the operator ${gates.length ? "abort it" : "proceed"} deliberately from the CLI with --abort-gate`;
    super(`${sessionUri} ${why} — refused, nothing sent, no ticket spent; ${way}`);
    this.name = "GateOpenError";
  }
  /** What the action log records of the refusal. */
  logParams(): Record<string, string> {
    return { ...(this.gates.length ? { refusedGate: gateLabels(this.gates) } : {}), ...(this.unreadable.length ? { unreadableChats: chatLabels(this.unreadable) } : {}) };
  }
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on any mismatch (caller aborts). */
export async function planPrompt(
  client: AhpClient,
  args: { sessionUri: string; text: string; expectTitle?: string; turnId?: string; startedAt?: string; attachments?: SimpleAttachment[]; model?: ModelSelection; agent?: string; mode?: SendMode; /** Gate guard (default "refuse"): see src/gate-guard.ts. */ gatePolicy?: GatePolicy },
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
  const watch = canAbortGate(mode) ? answerWatch() : undefined;
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, watch?.reduce ?? ((s, a) => chatReducer(s, a as never)), watch?.hooks);
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  // Gate guard: on by default for every caller, so a new sender is
  // covered without asking. Read before the active turn is taken below —
  // reading the sibling chats awaits, and the turn may move meanwhile.
  const gatePolicy: GatePolicy = args.gatePolicy ?? "refuse";
  let openGates: OpenGate[] = [];
  let unreadableChats: string[] = [];
  if (guardsMode(mode)) {
    const risk = await gatesAtRisk(client, mode, sessionTracker, chatUri, chatTracker);
    openGates = risk.gates; unreadableChats = risk.unreadable;
    if ((openGates.length || unreadableChats.length) && (gatePolicy === "refuse" || mode === "immediate")) {
      await chatTracker.close(); await sessionTracker.close();
      throw new GateOpenError(args.sessionUri, mode, openGates, unreadableChats);
    }
  }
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
      ...(openGates.length ? { openGates } : {}),
      ...(unreadableChats.length ? { unreadableChats } : {}),
      gatePolicy,
      ...(watch ? { clientAnswered: watch.answered, gateClosures: watch.closures } : {}),
    },
    chatTracker, sessionTracker,
  };
}

/** The guard's second look, from the live chat tracker, with no await:
 *  callers run it immediately before the ticket is consumed, so a gate
 *  raised between the plan's read and that point still refuses with
 *  nothing spent. Under "abort" it refreshes plan.openGates instead, so
 *  the action log names every gate the send is about to abort.
 *
 *  What stays open is the race the host alone can close: a gate the host
 *  raises after its last frame reached us and before our dispatch reaches
 *  it. The protocol has no conditional dispatch, so such a gate is
 *  aborted without a refusal. */
export function recheckGates(planned: { plan: PromptPlan; chatTracker: ChannelTracker<ChatState> }): void {
  const { plan, chatTracker } = planned;
  if (!guardsMode(plan.mode)) return;
  const elsewhere = (plan.openGates ?? []).filter((g) => g.chat !== plan.chatUri);
  const now = [...collectOpenGates(chatTracker.state, plan.chatUri), ...elsewhere];
  const unreadable = plan.unreadableChats ?? [];
  if ((now.length || unreadable.length) && plan.gatePolicy !== "abort") throw new GateOpenError(plan.sessionUri, plan.mode, now, unreadable);
  if (now.length) plan.openGates = now; else delete plan.openGates;
}

/** After an --abort-gate dispatch: which of the named gates it closed,
 *  which a client answered instead, which are still open, and which sit on
 *  a chat that could not be read back. */
export async function observeAbortedGates(client: AhpClient, planned: { plan: PromptPlan; chatTracker: ChannelTracker<ChatState> }, timeoutMs = 5000): Promise<{ closed: OpenGate[]; answered: OpenGate[]; open: OpenGate[]; unknown: OpenGate[] }> {
  return closedGates(client, planned.plan.openGates ?? [], planned.plan.chatUri, planned.chatTracker, timeoutMs, planned.plan.clientAnswered);
}

/** The CLI's verify window for one send. Mutable so a test need not wait it out. */
export const SEND_TIMING = { verifyMs: 15_000 };

/** observeAbortedGates, with `closed` narrowed to the gates this send is
 *  shown to have aborted. The rest go to plan.unattributedGates. */
export async function observeOwnAborts(client: AhpClient, planned: { plan: PromptPlan; chatTracker: ChannelTracker<ChatState> }, timeoutMs?: number): ReturnType<typeof observeAbortedGates> {
  const seen = await observeAbortedGates(client, planned, timeoutMs);
  const { aborted, unattributed } = attributeClosures(seen.closed, planned.plan);
  planned.plan.unattributedGates = unattributed;
  return { ...seen, closed: aborted };
}

/** Does the action log's own record settle a dispatch the verify window did
 *  not? A steer's message can be taken without ever showing in chat state,
 *  but the gate it aborted is on record (`abortedGate`, which holds only
 *  closures traced to this send: attributeClosures): the host acted on
 *  the dispatch, so its outcome is not unknown (D-0808). Steer only: under
 *  stop-and-send our own cancel closes the gate, which says nothing about
 *  the message sent after it. A refusal by the host always stands. */
export function settledByAbort(result: DispatchResult, abortedGate: unknown): boolean {
  return result.mode === "steer" && result.sent && !result.verified && result.rejection === undefined && typeof abortedGate === "string" && abortedGate !== "";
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
  /** The host's stated reason when it refused a dispatch (the message
   *  dispatch, or stop-and-send's cancel): settled from the echo's
   *  rejectionReason instead of a verify timeout. */
  rejection?: string;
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
 *  A host refusal of any of these dispatches settles immediately as
 *  `rejection` (the echo's rejectionReason, origin-matched) instead of
 *  burning the verify window. Returns verified=false on timeout
 *  (outcome unknown; do not retry). */
export async function dispatchPrompt(
  client: AhpClient,
  planned: { plan: PromptPlan; chatTracker: ChannelTracker<ChatState> },
  verifyTimeoutMs = 15000,
  clientId?: string,
): Promise<DispatchResult> {
  const { plan, chatTracker } = planned;
  const mode = plan.mode ?? "immediate";
  const own = (clientSeq: number): void => { if (clientId !== undefined) (plan.dispatches ??= []).push({ clientId, clientSeq }); };
  let cancel: { cancelledTurnId: string; cancelCleared: boolean } | undefined;
  if (mode === "stop-and-send") {
    if (!plan.cancelTurnId) throw new CanaryError("stop-and-send plan has no turn to cancel");
    const cancelHandle = client.dispatch(plan.chatUri, buildTurnCancelledAction(plan.cancelTurnId, plan.cancelDurationMs ?? 0) as never);
    own(cancelHandle.clientSeq);
    const cancelOutcome = await waitForDispatch(chatTracker, (s) => !s.activeTurn, { clientSeq: cancelHandle.clientSeq, clientId, timeoutMs: verifyTimeoutMs });
    const cleared = cancelOutcome.verified;
    cancel = { cancelledTurnId: plan.cancelTurnId, cancelCleared: cleared };
    const turnId = (plan.action as TurnStartedAction).turnId;
    if (!cleared) return { mode, turnId, clientSeq: -1, verified: false, sent: false, ...(cancelOutcome.rejection !== undefined ? { rejection: cancelOutcome.rejection } : {}), ...cancel };
  }
  if (mode === "queue" || mode === "steer") {
    const action = plan.action as PendingMessageSetAction;
    const pid = action.id;
    // Baseline: turns that existed before dispatch can't count as ours.
    const before = new Set((chatTracker.state.turns ?? []).map((t) => t.id));
    if (chatTracker.state.activeTurn) before.add(chatTracker.state.activeTurn.id);
    const isOurTurn = (t: { id: string; message?: { text?: string } } | undefined) => Boolean(t && !before.has(t.id) && t.message?.text === action.message.text);
    const handle = client.dispatch(plan.chatUri, action as never);
    own(handle.clientSeq);
    const outcome = await waitForDispatch(chatTracker,
      (s) => (s.queuedMessages ?? []).some((m) => m.id === pid)
        || s.steeringMessage?.id === pid
        || (s.turns ?? []).some((t) => isOurTurn(t))
        || isOurTurn(s.activeTurn),
      { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs },
    );
    return { mode, turnId: pid, clientSeq: handle.clientSeq, verified: outcome.verified, sent: true, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}) };
  }
  const turnId = (plan.action as TurnStartedAction).turnId;
  const handle = client.dispatch(plan.chatUri, plan.action as never);
  const outcome = await waitForDispatch(chatTracker,
    (s) => (s.turns ?? []).some((t) => t.id === turnId) || s.activeTurn?.id === turnId,
    { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs },
  );
  return { mode, turnId, clientSeq: handle.clientSeq, verified: outcome.verified, sent: true, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}), ...(cancel ?? {}) };
}
