/** Gate guard (D-0808): a send that would abort an open gate is refused
 *  unless the operator passes --abort-gate.
 *
 *  What each mode does to an open gate:
 *  - steer: the backend takes the message at once and drops the request in
 *    flight, and the held confirmation goes with it (three gates lost on
 *    one session; reproduced on the D-0808 drill);
 *  - stop-and-send: its chat/turnCancelled ends the turn, and the protocol
 *    reducer forces every unfinished tool call of that turn to cancelled;
 *  - immediate: a chat/turnStarted over a running turn replaces the active
 *    turn, gate included. The CLI never sends one (its canary requires an
 *    idle chat); the guard names the gate in that refusal;
 *  - queue: waits for the turn to end. Aborts nothing, so not guarded.
 *
 *  Steer and stop-and-send are checked against every chat of the session: a
 *  subagent's gate hangs off the turn they interrupt. Immediate is checked
 *  against the chat it sends to, the only gate it could displace.
 *
 *  A chat that cannot be read proves nothing, in either direction: with no
 *  gate listed on it by the host the send is refused all the same (SG-1),
 *  and a gate on it is never reported closed.
 *
 *  `planPrompt` applies the guard for every caller. */
import { chatReducer } from "@microsoft/agent-host-protocol";
import type { ActionEnvelope, ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { escapeGateText, formatGates, gateFromPart, plainText, type PendingGate } from "./gates.js";
import type { SendMode } from "./prompt.js";
import { chatUrisOf } from "./session-chats.js";
import { subscribeTracker, type ChannelTracker, type Reducer, type TrackerHooks } from "./tracker.js";

/** A finished tool call whose RESULT awaits confirmation (SG-3). Ending the
 *  turn cancels it like any other gate, so the guard counts it. It is known
 *  to the guard only: the shared reader (gates.ts) feeds `answer` and
 *  `attend`, which reply with chat/toolCallConfirmed — the wrong action for
 *  a result, and one an auto-answerer must not start sending. */
export interface ResultGate {
  kind: "result-confirmation";
  id: string;
  turnId: string;
  toolName: string;
  chat?: string;
}
/** Every gate the guard protects. */
export type OpenGate = PendingGate | ResultGate;

const RESULT_PENDING = "pending-result-confirmation";
type AnyToolCall = { status?: string; toolCallId?: string; toolName?: string; confirmed?: string; reason?: string };

function resultGateFromPart(part: unknown, turnId: string, chat?: string): ResultGate | undefined {
  const p = part as { kind?: string; toolCall?: AnyToolCall } | null;
  if (p?.kind !== "toolCall" || p.toolCall?.status !== RESULT_PENDING || typeof p.toolCall.toolCallId !== "string") return undefined;
  return { kind: "result-confirmation", id: p.toolCall.toolCallId, turnId, toolName: p.toolCall.toolName ?? "", ...(chat ? { chat } : {}) };
}

/** The guard's reader: every open gate on the chat's active turn, in stream
 *  order — the shared reader's gates plus result confirmations. */
export function collectOpenGates(chat: Pick<ChatState, "activeTurn"> | undefined, chatUri?: string): OpenGate[] {
  const turn = chat?.activeTurn as { id?: unknown; responseParts?: unknown } | undefined;
  if (!turn || typeof turn.id !== "string" || !Array.isArray(turn.responseParts)) return [];
  const turnId = turn.id;
  return turn.responseParts.map((p) => gateFromPart(p, turnId, chatUri) ?? resultGateFromPart(p, turnId, chatUri)).filter((g): g is OpenGate => !!g);
}

/** refuse: throw on an open gate (live default). report: plan anyway and
 *  carry the gates (dry-run). abort: proceed over them (--abort-gate). */
export type GatePolicy = "refuse" | "report" | "abort";

export function guardsMode(mode: SendMode): boolean { return mode !== "queue"; }
/** Modes --abort-gate applies to: the ones that can proceed over a gate. */
export function canAbortGate(mode: SendMode): boolean { return mode === "steer" || mode === "stop-and-send"; }

/** One gate's identity as `<kind>:<id>@<chat>` (host text escaped). */
export function gateLabel(g: OpenGate): string {
  return escapeGateText(`${g.kind}:${g.id}${g.chat ? `@${g.chat}` : ""}`);
}
export function gateLabels(gates: readonly OpenGate[]): string { return gates.map(gateLabel).join(","); }
/** Chat URIs for a message or the log (host text escaped). */
export function chatLabels(uris: readonly string[]): string { return uris.map(escapeGateText).join(","); }

/** Identity plus what is being asked, for a refusal message. */
export function describeGates(gates: readonly OpenGate[]): string {
  return gates.map((g) => `${gateLabel(g)}${g.kind !== "input" && g.toolName ? ` (tool ${escapeGateText(g.toolName)})` : ""}`).join(", ");
}

/** Human lines for a dry-run. A result's content is never printed. */
export function formatOpenGates(gates: readonly OpenGate[]): string[] {
  return gates.flatMap((g) => (g.kind === "result-confirmation"
    ? [`gate kind=result-confirmation id=${escapeGateText(g.id)} turn=${escapeGateText(g.turnId)} tool=${escapeGateText(g.toolName)}`]
    : formatGates([g])));
}

/** JSON form: identity only, never the tool input, result, or question text. */
export function gateRefs(gates: readonly OpenGate[]): Record<string, unknown>[] {
  return gates.map((g) => ({
    kind: g.kind, id: g.id, turn: g.turnId, ...(g.chat ? { chat: g.chat } : {}),
    ...(g.kind !== "input" ? { tool: g.toolName } : {}),
    ...(g.kind === "tool-confirmation" && g.confirmationTitle !== undefined ? { title: plainText(g.confirmationTitle) } : {}),
  }));
}

/** Gates the host itself lists for one chat (`SessionState.inputNeeded`),
 *  for a chat that cannot be read directly. */
function hostReported(session: SessionState, chat: string): OpenGate[] {
  const out: OpenGate[] = [];
  for (const entry of session.inputNeeded ?? []) {
    const e = entry as unknown as { kind?: string; chat?: string; turnId?: string; request?: { id?: string }; toolCall?: AnyToolCall & { displayName?: string } };
    if (e.chat !== chat) continue;
    const turnId = e.turnId ?? "";
    if (e.request?.id !== undefined) out.push({ kind: "input", id: e.request.id, turnId, questions: [], fingerprint: "", chat });
    else if (e.kind === "toolConfirmation" && e.toolCall?.toolCallId !== undefined) {
      if (e.toolCall.status === RESULT_PENDING) out.push({ kind: "result-confirmation", id: e.toolCall.toolCallId, turnId, toolName: e.toolCall.toolName ?? "", chat });
      else out.push({ kind: "tool-confirmation", id: e.toolCall.toolCallId, turnId, toolName: e.toolCall.toolName ?? "", displayName: e.toolCall.displayName ?? "", fingerprint: "", chat });
    }
  }
  return out;
}

async function readChat(client: AhpClient, chat: string): Promise<ChatState | null> {
  try {
    const t = await subscribeTracker<ChatState>(client, chat, (s, a) => chatReducer(s, a as never));
    if (!t) return null;
    const state = t.state;
    await t.close().catch(() => {});
    return state;
  } catch { return null; }
}

/** The open gates a send in `mode` would abort (READ tier). The target chat
 *  is read from its live tracker, last, so its answer is the freshest. A
 *  sibling chat that cannot be read falls back to the host's own
 *  inputNeeded list; with nothing listed there it is returned in
 *  `unreadable`, which refuses the send just as an open gate does. */
export async function gatesAtRisk(client: AhpClient, mode: SendMode, session: ChannelTracker<SessionState>, chatUri: string, chat: ChannelTracker<ChatState>): Promise<{ gates: OpenGate[]; unreadable: string[] }> {
  const siblings = mode === "immediate" ? [] : chatUrisOf(session.state).filter((u) => u !== chatUri);
  const read = await Promise.all(siblings.map((u) => readChat(client, u)));
  const elsewhere: OpenGate[] = [];
  const unreadable: string[] = [];
  siblings.forEach((u, i) => {
    const state = read[i];
    if (state) { elsewhere.push(...collectOpenGates(state, u)); return; }
    const listed = hostReported(session.state, u);
    if (listed.length) elsewhere.push(...listed); else unreadable.push(u);
  });
  return { gates: [...collectOpenGates(chat.state, chatUri), ...elsewhere], unreadable };
}

const gateKey = (kind: string, id: unknown): string => `${kind}:${String(id)}`;
const ANSWERS: Record<string, (a: { toolCallId?: string; requestId?: string }) => string> = {
  "chat/toolCallConfirmed": (a) => gateKey("tool-confirmation", a.toolCallId),
  "chat/toolCallResultConfirmed": (a) => gateKey("result-confirmation", a.toolCallId),
  "chat/inputCompleted": (a) => gateKey("input", a.requestId),
};

type Origin = NonNullable<ActionEnvelope["origin"]>;
/** How one gate on the watched chat closed. */
export interface GateClosure {
  /** The client whose dispatch closed it; absent when the host acted itself. */
  origin?: Origin;
  /** The action drops the gate (turn cancelled, call denied, question
   *  cancelled) rather than letting it through or ending the turn normally. */
  aborts: boolean;
  /** Ids of the steering messages the host had accepted by then. */
  steers: readonly string[];
}

function abortsGate(action: unknown): boolean {
  const a = action as { type: string; approved?: boolean; response?: string };
  if (a.type === "chat/toolCallConfirmed" || a.type === "chat/toolCallResultConfirmed") return a.approved === false;
  return a.type === "chat/turnCancelled" || (a.type === "chat/inputCompleted" && a.response !== "accept");
}

/** Chat reducer + hook that note which open gates some client ANSWERED, and
 *  how every gate that closed was closed. An envelope's `origin` names the
 *  dispatching client and is absent on the host's own actions, so an answer
 *  with one is a person (or another tool) settling the gate, not our send
 *  aborting it. The host echoes a steer it accepts, so its id here means
 *  accepted; the tracker drops refused dispatches before this hook. */
export function answerWatch(): { answered: Set<string>; closures: Map<string, GateClosure>; reduce: Reducer<ChatState>; hooks: TrackerHooks } {
  const answered = new Set<string>();
  const closures = new Map<string, GateClosure>();
  const steers = new Set<string>();
  let prior: ChatState | undefined, next: ChatState | undefined;
  return {
    answered, closures,
    reduce: (s, a) => { prior = s; next = chatReducer(s, a as never); return next; },
    hooks: {
      onAction: (env) => {
        const key = env.origin ? ANSWERS[env.action.type]?.(env.action as { toolCallId?: string; requestId?: string }) : undefined;
        if (key !== undefined && collectOpenGates(prior).some((g) => gateKey(g.kind, g.id) === key)) answered.add(key);
        const a = env.action as { type: string; kind?: string; id?: string };
        if (a.type === "chat/pendingMessageSet" && a.kind === "steering") steers.add(String(a.id));
        // The host removes a steer it takes; a client removing one withdraws it.
        if (a.type === "chat/pendingMessageRemoved" && env.origin) steers.delete(String(a.id));
        if (prior?.activeTurn === next?.activeTurn) return;
        const open = new Set(collectOpenGates(next).map((g) => gateKey(g.kind, g.id)));
        for (const g of collectOpenGates(prior)) {
          const k = gateKey(g.kind, g.id);
          if (!open.has(k)) closures.set(k, { ...(env.origin ? { origin: env.origin } : {}), aborts: abortsGate(env.action), steers: [...steers] });
        }
      },
    },
  };
}

/** What identifies one send on the wire. */
export interface SendIdentity {
  chatUri: string;
  /** A steer's message id. */
  pendingId?: string;
  /** The send's own dispatches, as an envelope's origin names them. */
  dispatches?: readonly Origin[];
  gateClosures?: ReadonlyMap<string, GateClosure>;
}
/** A closed gate with nothing tying it to the send. `cause` is who closed it
 *  as far as was seen; `unseen` covers every gate on another chat, which is
 *  read only as a snapshot. */
export interface UnattributedGate { gate: OpenGate; cause: "another-client" | "host" | "unseen" }

/** Split closed gates into those this send aborted and the rest. A gate that
 *  is merely gone proves nothing: another client may have cancelled the turn
 *  while our message was lost. Evidence is one of:
 *  - the closing action carries the origin of one of our own dispatches;
 *  - the host aborted the gate itself, having accepted our steer and no
 *    other (another client's steer drops a gate in exactly the same way). */
export function attributeClosures(closed: readonly OpenGate[], send: SendIdentity): { aborted: OpenGate[]; unattributed: UnattributedGate[] } {
  const aborted: OpenGate[] = [];
  const unattributed: UnattributedGate[] = [];
  for (const gate of closed) {
    const c = gate.chat === send.chatUri ? send.gateClosures?.get(gateKey(gate.kind, gate.id)) : undefined;
    const by = c?.origin;
    const ours = c !== undefined && c.aborts && (by
      ? (send.dispatches ?? []).some((d) => d.clientId === by.clientId && d.clientSeq === by.clientSeq)
      : c.steers.length === 1 && c.steers[0] === send.pendingId);
    if (ours) aborted.push(gate); else unattributed.push({ gate, cause: !c ? "unseen" : by ? "another-client" : "host" });
  }
  return { aborted, unattributed };
}

/** The same question for a chat read only as a snapshot, where no origin is
 *  visible: does the gate's own record say it was answered? A denial reads
 *  as an answer, so a doubtful case is not called an abort. */
function answeredInState(chat: ChatState, g: OpenGate): boolean {
  const turns = [...(chat.turns ?? []), ...(chat.activeTurn ? [chat.activeTurn] : [])] as unknown as { responseParts?: { kind?: string; response?: unknown; request?: { id?: string }; toolCall?: AnyToolCall }[] }[];
  for (const p of turns.flatMap((t) => t.responseParts ?? [])) {
    if (g.kind === "input") { if (p.kind === "inputRequest" && p.request?.id === g.id) return p.response !== undefined; continue; }
    if (p.kind !== "toolCall" || p.toolCall?.toolCallId !== g.id) continue;
    const { status, confirmed, reason } = p.toolCall;
    if (status === "cancelled") return reason === "denied" || reason === "result-denied";
    return g.kind === "result-confirmation" ? status === "completed" : confirmed === "user-action";
  }
  return false;
}

/** Split `gates` into those closed without an answer (aborted), those some
 *  client answered meanwhile, those still open, and those whose chat could
 *  not be read back (`unknown`: neither open nor closed is claimed),
 *  waiting (bounded) for the target chat's to clear. `answeredHere` is the target chat's
 *  answerWatch record. */
export async function closedGates(client: AhpClient, gates: readonly OpenGate[], chatUri: string, chat: ChannelTracker<ChatState>, timeoutMs: number, answeredHere: ReadonlySet<string> = new Set()): Promise<{ closed: OpenGate[]; answered: OpenGate[]; open: OpenGate[]; unknown: OpenGate[] }> {
  const here = gates.filter((g) => g.chat === chatUri);
  const isOpen = (s: ChatState, g: OpenGate) => collectOpenGates(s).some((n) => n.id === g.id && n.kind === g.kind);
  if (here.length) await chat.waitFor((s) => !here.some((g) => isOpen(s, g)), timeoutMs);
  const open = here.filter((g) => isOpen(chat.state, g));
  const answered = here.filter((g) => !open.includes(g) && answeredHere.has(gateKey(g.kind, g.id)));
  const unknown: OpenGate[] = [];
  for (const uri of new Set(gates.filter((g) => g.chat !== chatUri).map((g) => g.chat as string))) {
    const now = await readChat(client, uri);
    for (const g of gates.filter((x) => x.chat === uri)) {
      // An unreadable chat proves nothing, in either direction.
      if (now === null) unknown.push(g);
      else if (isOpen(now, g)) open.push(g);
      else if (answeredInState(now, g)) answered.push(g);
    }
  }
  return { closed: gates.filter((g) => !open.includes(g) && !answered.includes(g) && !unknown.includes(g)), answered, open, unknown };
}
