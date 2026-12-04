/** Tier 3 direct-drive: send one exact-text prompt to one existing session.
 *
 *  Flow (all reads until the single dispatch):
 *    subscribe session -> resolve chat URI (defaultChat ?? chats[0])
 *    subscribe chat -> canary (no active turn)
 *    caller adds chat URI to the transport WriteGate
 *    dispatch chat/turnStarted -> verify the turn lands in chat state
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

/** Simple attachment (protocol MessageAttachmentKind.Simple): the brief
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
 *  AGENT-SELECTION-DESIGN-2026-12-03.md for the task-class map. */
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

async function subscribeTracker<S>(client: AhpClient, uri: string, reduce: Reducer<S>): Promise<ChannelTracker<S> | null> {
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
  action: TurnStartedAction;
  textSha256: string;
  /** Resolved custom agent, when one was requested. */
  agent?: CustomAgent;
}

export class CanaryError extends Error {
  constructor(message: string) { super(message); this.name = "CanaryError"; }
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on any mismatch (caller aborts, §8). */
export async function planPrompt(
  client: AhpClient,
  args: { sessionUri: string; text: string; expectTitle?: string; turnId?: string; startedAt?: string; attachments?: SimpleAttachment[]; model?: ModelSelection; agent?: string },
): Promise<{ plan: PromptPlan; chatTracker: ChannelTracker<ChatState>; sessionTracker: ChannelTracker<SessionState> }> {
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
    throw new CanaryError(`session title mismatch: expected "${args.expectTitle}", got "${sessionState.title ?? "(none)"}"`);
  }
  const chatUri = resolveChatUri(sessionState);
  if (!chatUri) { await sessionTracker.close(); throw new CanaryError(`session ${args.sessionUri} has no chat`); }
  const chatTracker = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never));
  if (!chatTracker) { await sessionTracker.close(); throw new CanaryError(`no chat snapshot for ${chatUri}`); }
  if (chatTracker.state.activeTurn) {
    await chatTracker.close(); await sessionTracker.close();
    throw new CanaryError(`chat ${chatUri} has a turn in flight; aborting (queue/steer semantics unproven)`);
  }
  const action = buildTurnStartedAction(args.text, args.turnId, args.startedAt, args.attachments, args.model, agentSelection);
  return { plan: { sessionUri: args.sessionUri, chatUri, action, textSha256: sha256Hex(args.text), ...(resolvedAgent ? { agent: resolvedAgent } : {}) }, chatTracker, sessionTracker };
}

/** Dispatch the planned turnStarted and verify it lands in chat state.
 *  Caller MUST have added plan.chatUri to the transport WriteGate first.
 *  Returns verified=false on timeout (outcome unknown; do not retry). */
export async function dispatchPrompt(
  client: AhpClient,
  planned: { plan: PromptPlan; chatTracker: ChannelTracker<ChatState> },
  verifyTimeoutMs = 15000,
): Promise<{ turnId: string; clientSeq: number; verified: boolean }> {
  const { plan, chatTracker } = planned;
  const handle = client.dispatch(plan.chatUri, plan.action as never);
  const verified = await chatTracker.waitFor(
    (s) => (s.turns ?? []).some((t) => t.id === plan.action.turnId) || s.activeTurn?.id === plan.action.turnId,
    verifyTimeoutMs,
  );
  return { turnId: plan.action.turnId, clientSeq: handle.clientSeq, verified };
}
