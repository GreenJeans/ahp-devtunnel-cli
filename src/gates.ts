/** Pending gates on a session's active turn, and answering one of them.
 *
 *  A gate is a response part on `activeTurn.responseParts` that blocks the
 *  turn until a client answers it:
 *  - an input request (elicitation) with no `response` yet — answered with
 *    `chat/inputCompleted` (accept / decline / cancel, optional choice
 *    answers);
 *  - a tool call in `pending-confirmation` — answered with
 *    `chat/toolCallConfirmed` (approve / deny, optional server-offered
 *    option id). Approval is binary: edited tool input is never sent.
 *
 *  Reading gates is READ tier. Answering is WRITE tier under the same
 *  discipline as `send`/`archive`: flag file, session allowlist, a keyed
 *  ticket (src/tickets.ts) over the exact answer payload (plus host
 *  scope, session, and gate id), a live canary that the gate is still open
 *  and unchanged, a single dispatch, and a bounded verify that the gate
 *  cleared. Never retried. */
import { createHash } from "node:crypto";
import { chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { CanaryError, subscribeTracker } from "./prompt.js";
import { waitForDispatch } from "./tracker.js";
import { chatUrisOf } from "./session-chats.js";
import { mintTicket } from "./tickets.js";
import { CliError } from "./json-output.js";

type Tracker<S> = NonNullable<Awaited<ReturnType<typeof subscribeTracker<S>>>>;

// ---- reading gates -------------------------------------------------------

export interface InputQuestionInfo {
  id: string;
  kind: string;
  title?: string;
  message: string;
  required?: boolean;
  options?: { id: string; label: string; description?: string; recommended?: boolean }[];
  allowFreeformInput?: boolean;
  min?: number;
  max?: number;
}

export interface InputGate {
  kind: "input";
  /** The input request id (`request.id`). */
  id: string;
  turnId: string;
  message?: string;
  url?: string;
  questions: InputQuestionInfo[];
  /** sha256 of the part as read; any change between reads changes it. */
  fingerprint: string;
  /** The chat channel this gate lives on (set by per-chat collection; the
   *  answer is dispatched to exactly this chat). */
  chat?: string;
}

export interface ToolGate {
  kind: "tool-confirmation";
  /** The tool call id (`toolCall.toolCallId`). */
  id: string;
  turnId: string;
  toolName: string;
  displayName: string;
  confirmationTitle?: unknown;
  intention?: string;
  invocationMessage?: unknown;
  toolInput?: unknown;
  edits?: unknown;
  options?: { id: string; label: string; kind: string; group?: number }[];
  fingerprint: string;
  /** The chat channel this gate lives on (see InputGate.chat). */
  chat?: string;
}

export type PendingGate = InputGate | ToolGate;
export type GateKind = PendingGate["kind"];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Stable JSON (sorted keys) so the fingerprint does not depend on the
 *  key order a host or reducer happened to emit. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
export function partFingerprint(part: unknown): string {
  return createHash("sha256").update(canonical(part), "utf8").digest("hex");
}

function questionInfo(q: unknown): InputQuestionInfo | undefined {
  if (!isObj(q) || typeof q.id !== "string" || typeof q.kind !== "string") return undefined;
  const options = Array.isArray(q.options)
    ? q.options.filter(isObj).filter((o) => typeof o.id === "string").map((o) => ({
      id: o.id as string, label: str(o.label) ?? (o.id as string),
      ...(typeof o.description === "string" ? { description: o.description } : {}),
      ...(typeof o.recommended === "boolean" ? { recommended: o.recommended } : {}),
    }))
    : undefined;
  return {
    id: q.id, kind: q.kind, message: str(q.message) ?? "",
    ...(typeof q.title === "string" ? { title: q.title } : {}),
    ...(typeof q.required === "boolean" ? { required: q.required } : {}),
    ...(options ? { options } : {}),
    ...(typeof q.allowFreeformInput === "boolean" ? { allowFreeformInput: q.allowFreeformInput } : {}),
    ...(typeof q.min === "number" ? { min: q.min } : {}),
    ...(typeof q.max === "number" ? { max: q.max } : {}),
  };
}

/** Parse one response part into a gate, or undefined when it is not an
 *  open gate (answered input request, tool call in any other status,
 *  markdown/reasoning/etc.). */
export function gateFromPart(part: unknown, turnId: string, chat?: string): PendingGate | undefined {
  if (!isObj(part)) return undefined;
  if (part.kind === "inputRequest") {
    if (part.response !== undefined) return undefined;
    const req = part.request;
    if (!isObj(req) || typeof req.id !== "string") return undefined;
    const questions = Array.isArray(req.questions) ? req.questions.map(questionInfo).filter((q): q is InputQuestionInfo => !!q) : [];
    return {
      kind: "input", id: req.id, turnId,
      ...(typeof req.message === "string" ? { message: req.message } : {}),
      ...(typeof req.url === "string" ? { url: req.url } : {}),
      questions, fingerprint: partFingerprint(part),
      ...(chat ? { chat } : {}),
    };
  }
  if (part.kind === "toolCall") {
    const tc = part.toolCall;
    if (!isObj(tc) || tc.status !== "pending-confirmation" || typeof tc.toolCallId !== "string") return undefined;
    const options = Array.isArray(tc.options)
      ? tc.options.filter(isObj).filter((o) => typeof o.id === "string").map((o) => ({
        id: o.id as string, label: str(o.label) ?? (o.id as string), kind: str(o.kind) ?? "",
        ...(typeof o.group === "number" ? { group: o.group } : {}),
      }))
      : undefined;
    return {
      kind: "tool-confirmation", id: tc.toolCallId, turnId,
      toolName: str(tc.toolName) ?? "", displayName: str(tc.displayName) ?? str(tc.toolName) ?? "",
      ...(tc.confirmationTitle !== undefined ? { confirmationTitle: tc.confirmationTitle } : {}),
      ...(typeof tc.intention === "string" ? { intention: tc.intention } : {}),
      ...(tc.invocationMessage !== undefined ? { invocationMessage: tc.invocationMessage } : {}),
      ...(tc.toolInput !== undefined ? { toolInput: tc.toolInput } : {}),
      ...(tc.edits !== undefined ? { edits: tc.edits } : {}),
      ...(options ? { options } : {}),
      fingerprint: partFingerprint(part),
      ...(chat ? { chat } : {}),
    };
  }
  return undefined;
}

/** Every open gate on the chat's active turn, in stream order. Completed
 *  turns never carry open gates (an unanswered input request left in a
 *  finished turn cannot be answered), so only `activeTurn` is read. */
export function collectPendingGates(chat: Pick<ChatState, "activeTurn"> | undefined, chatUri?: string): PendingGate[] {
  const turn = chat?.activeTurn as { id?: unknown; responseParts?: unknown } | undefined;
  if (!turn || typeof turn.id !== "string" || !Array.isArray(turn.responseParts)) return [];
  const turnId = turn.id;
  return turn.responseParts.map((p) => gateFromPart(p, turnId, chatUri)).filter((g): g is PendingGate => !!g);
}

export function findGate(chat: Pick<ChatState, "activeTurn"> | undefined, id: string, kind: GateKind, chatUri?: string): PendingGate | undefined {
  return collectPendingGates(chat, chatUri).find((g) => g.id === id && g.kind === kind);
}

/** Text for a StringOrMarkdown value (`string | {markdown}`). */
export function plainText(v: unknown): string {
  if (typeof v === "string") return v;
  if (isObj(v) && typeof v.markdown === "string") return v.markdown;
  return v === undefined ? "" : JSON.stringify(v);
}

/** Escape a host-supplied string for one-line human output. Gate
 *  text is untrusted: a tool name, invocation message, or tool input
 *  can carry terminal control sequences (ESC, CR, C1), embedded
 *  newlines that forge extra "gate" lines, or misleading operator
 *  text. Every control character is replaced with a visible escape
 *  (`\e`, `\n`, `\r`, `\t`, `\xHH`); printable text passes through
 *  unchanged. Fields rendered via JSON.stringify are already escaped
 *  by the encoder and do not need this. */
export function escapeGateText(s: string): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c === 0x1b) out += "\\e";
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) out += `\\x${c.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return out;
}

/** One human line per gate (plus indented detail). Raw interpolations
 *  (ids, tool name, invocation, string tool input) are host-supplied
 *  and pass through escapeGateText; JSON.stringify'd fields are
 *  escaped by the encoder already. */
export function formatGates(gates: PendingGate[]): string[] {
  const lines: string[] = [];
  for (const g of gates) {
    if (g.kind === "input") {
      lines.push(`gate kind=input id=${escapeGateText(g.id)} turn=${escapeGateText(g.turnId)} questions=${g.questions.length}${g.message ? ` message=${JSON.stringify(g.message)}` : ""}`);
      for (const q of g.questions) {
        lines.push(`  question id=${escapeGateText(q.id)} kind=${escapeGateText(q.kind)}${q.required ? " required" : ""} ${JSON.stringify(q.title ?? q.message)}`);
        for (const o of q.options ?? []) lines.push(`    option id=${escapeGateText(o.id)} ${JSON.stringify(o.label)}${o.recommended ? " (recommended)" : ""}`);
      }
    } else {
      lines.push(`gate kind=tool-confirmation id=${escapeGateText(g.id)} turn=${escapeGateText(g.turnId)} tool=${escapeGateText(g.toolName)}${g.confirmationTitle !== undefined ? ` title=${JSON.stringify(plainText(g.confirmationTitle))}` : ""}`);
      if (g.invocationMessage !== undefined) lines.push(`  invocation: ${escapeGateText(plainText(g.invocationMessage))}`);
      if (typeof g.toolInput === "string") lines.push(`  input: ${escapeGateText(g.toolInput)}`);
      else if (g.toolInput !== undefined) lines.push(`  input: ${JSON.stringify(g.toolInput)}`);
      for (const o of g.options ?? []) lines.push(`  option id=${escapeGateText(o.id)} kind=${escapeGateText(o.kind)} ${JSON.stringify(o.label)}`);
    }
  }
  return lines;
}

// ---- answer payload ------------------------------------------------------

/** Answer file shapes (JSON object, exactly one form):
 *  - tool confirmation: `{"approve": true|false, "option"?: "<option id>"}`
 *  - input request: `{"response": "accept"|"decline"|"cancel",
 *      "answers"?: {"<question id>": "<option id>" | ["<option id>", …] | true|false}}`
 *    (`answers` only with accept; single-select = one id, multi-select =
 *    an array of ids, boolean question = true/false). Choice answers only:
 *    no free text, no edited tool input. */
export type AnswerPayload =
  | { kind: "tool-confirmation"; approve: boolean; option?: string }
  | { kind: "input"; response: "accept" | "decline" | "cancel"; answers?: Record<string, string | string[] | boolean> };

const INPUT_RESPONSES = ["accept", "decline", "cancel"] as const;

export function parseAnswerPayload(text: string, file: string): AnswerPayload {
  const bad = (what: string) => new CliError("usage", `answer file ${file}: ${what} — aborting, nothing sent, no gate files touched`);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw bad("not valid JSON"); }
  if (!isObj(raw)) throw bad("must be a JSON object");
  if ("editedToolInput" in raw || "toolInput" in raw) throw bad("edited tool input is not supported — approval is approve/deny only");
  const hasApprove = "approve" in raw, hasResponse = "response" in raw;
  if (hasApprove === hasResponse) throw bad(`needs exactly one of "approve" (tool confirmation) or "response" (input request)`);
  if (hasApprove) {
    for (const k of Object.keys(raw)) if (k !== "approve" && k !== "option") throw bad(`unknown key "${k}" for a tool confirmation (allowed: approve, option)`);
    if (typeof raw.approve !== "boolean") throw bad(`"approve" must be true or false`);
    if (raw.option !== undefined && (typeof raw.option !== "string" || !raw.option)) throw bad(`"option" must be a non-empty option id string`);
    return { kind: "tool-confirmation", approve: raw.approve, ...(raw.option !== undefined ? { option: raw.option as string } : {}) };
  }
  for (const k of Object.keys(raw)) if (k !== "response" && k !== "answers") throw bad(`unknown key "${k}" for an input request (allowed: response, answers)`);
  const response = raw.response;
  if (typeof response !== "string" || !(INPUT_RESPONSES as readonly string[]).includes(response)) throw bad(`"response" must be one of ${INPUT_RESPONSES.join("|")}`);
  if (raw.answers === undefined) return { kind: "input", response: response as (typeof INPUT_RESPONSES)[number] };
  if (response !== "accept") throw bad(`"answers" is only allowed with "response": "accept"`);
  if (!isObj(raw.answers) || Object.keys(raw.answers).length === 0) throw bad(`"answers" must be a non-empty object keyed by question id`);
  const answers: Record<string, string | string[] | boolean> = {};
  for (const [qid, v] of Object.entries(raw.answers)) {
    const ok = (typeof v === "string" && v.length > 0) || typeof v === "boolean" || (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.length > 0));
    if (!ok) throw bad(`answer for "${qid}" must be an option id, a non-empty array of option ids, or true/false`);
    answers[qid] = v as string | string[] | boolean;
  }
  return { kind: "input", response: "accept", answers };
}

/** Host scope string covered by the answer ticket. Tunnel mode: the id as
 *  typed (`--tunnel` must be the tunnel id, not a name; checked after the
 *  host is picked). Direct mode: the normalized `--url`. */
export function tunnelHostScope(typedId: string): string { return `tunnel:${typedId}`; }

/** Ticket preimage: `<hostScope>\n<sessionUri>\n<gateId>\n<answer file
 *  UTF-8 string>`. The ticket itself is a keyed ticket (src/tickets.ts)
 *  over this preimage in the "answer" domain. */
export function answerTicketPreimage(hostScope: string, sessionUri: string, gateId: string, payloadText: string): string {
  return `${hostScope}\n${sessionUri}\n${gateId}\n${payloadText}`;
}
export function mintAnswerTicket(dir: string, hostScope: string, sessionUri: string, gateId: string, payloadText: string): string {
  return mintTicket(dir, "answer", answerTicketPreimage(hostScope, sessionUri, gateId, payloadText));
}

/** Tunnel mode targets by id only: after picking the host, abort unless
 *  the picked tunnel's id is exactly the id typed (a name, or anything
 *  else that resolves to a different tunnel, never reaches the host). */
export function assertTunnelIdMatch(picked: { tunnelId: string; name?: string }, typedId: string): void {
  if (picked.tunnelId !== typedId) {
    throw new CliError("usage", `answer targets tunnels by id only: --tunnel ${JSON.stringify(typedId)} resolved to tunnel id ${JSON.stringify(picked.tunnelId)}${picked.name ? ` (${picked.name})` : ""} — pass the tunnel id; aborting, nothing sent`);
  }
}

// ---- answer actions ------------------------------------------------------

export interface ToolCallConfirmedAction {
  type: "chat/toolCallConfirmed";
  turnId: string;
  toolCallId: string;
  approved: boolean;
  confirmed?: "user-action";
  reason?: "denied";
  selectedOptionId?: string;
}
export interface InputCompletedAction {
  type: "chat/inputCompleted";
  requestId: string;
  response: "accept" | "decline" | "cancel";
  answers?: Record<string, { state: "submitted"; value: { kind: "selected"; value: string } | { kind: "selected-many"; value: string[] } | { kind: "boolean"; value: boolean } }>;
}
export type AnswerAction = ToolCallConfirmedAction | InputCompletedAction;

/** Build the protocol action from the payload alone. `turnId` is null when
 *  it is not yet known (dry-run, which never contacts the host). */
export function buildAnswerAction(payload: AnswerPayload, gateId: string, turnId: string | null): AnswerAction {
  if (payload.kind === "tool-confirmation") {
    return {
      type: "chat/toolCallConfirmed", turnId: turnId as string, toolCallId: gateId, approved: payload.approve,
      ...(payload.approve ? { confirmed: "user-action" as const } : { reason: "denied" as const }),
      ...(payload.option ? { selectedOptionId: payload.option } : {}),
    };
  }
  const answers = payload.answers
    ? Object.fromEntries(Object.entries(payload.answers).map(([qid, v]) => [qid, {
      state: "submitted" as const,
      value: typeof v === "boolean" ? { kind: "boolean" as const, value: v }
        : Array.isArray(v) ? { kind: "selected-many" as const, value: v }
          : { kind: "selected" as const, value: v },
    }]))
    : undefined;
  return { type: "chat/inputCompleted", requestId: gateId, response: payload.response, ...(answers ? { answers } : {}) };
}

/** Check the payload against the live gate: right kind, options and
 *  question ids exist, answer shape fits each question. Throws CanaryError. */
export function checkPayloadAgainstGate(payload: AnswerPayload, gate: PendingGate): void {
  if (payload.kind !== gate.kind) throw new CanaryError(`gate ${gate.id} is ${gate.kind}, answer file is for ${payload.kind}`);
  if (payload.kind === "tool-confirmation" && gate.kind === "tool-confirmation") {
    if (payload.option === undefined) return;
    const opt = (gate.options ?? []).find((o) => o.id === payload.option);
    if (!opt) throw new CanaryError(`gate ${gate.id}: option "${payload.option}" is not offered (offered: ${(gate.options ?? []).map((o) => o.id).join(", ") || "none"})`);
    const want = payload.approve ? "approve" : "deny";
    if (opt.kind !== want) throw new CanaryError(`gate ${gate.id}: option "${opt.id}" is a ${opt.kind} option but the answer is ${want}`);
    return;
  }
  if (payload.kind === "input" && gate.kind === "input") {
    for (const [qid, v] of Object.entries(payload.answers ?? {})) {
      const q = gate.questions.find((x) => x.id === qid);
      if (!q) throw new CanaryError(`gate ${gate.id}: no question "${qid}"`);
      const ids = new Set((q.options ?? []).map((o) => o.id));
      if (q.kind === "boolean") {
        if (typeof v !== "boolean") throw new CanaryError(`gate ${gate.id}: question "${qid}" is boolean; answer true or false`);
      } else if (q.kind === "single-select") {
        if (typeof v !== "string") throw new CanaryError(`gate ${gate.id}: question "${qid}" is single-select; answer one option id`);
        if (!ids.has(v)) throw new CanaryError(`gate ${gate.id}: question "${qid}" has no option "${v}"`);
      } else if (q.kind === "multi-select") {
        if (!Array.isArray(v)) throw new CanaryError(`gate ${gate.id}: question "${qid}" is multi-select; answer an array of option ids`);
        for (const x of v) if (!ids.has(x)) throw new CanaryError(`gate ${gate.id}: question "${qid}" has no option "${x}"`);
        if (new Set(v).size !== v.length) throw new CanaryError(`gate ${gate.id}: question "${qid}" answer repeats an option`);
        if (q.min !== undefined && v.length < q.min) throw new CanaryError(`gate ${gate.id}: question "${qid}" needs at least ${q.min} options`);
        if (q.max !== undefined && v.length > q.max) throw new CanaryError(`gate ${gate.id}: question "${qid}" allows at most ${q.max} options`);
      } else {
        throw new CanaryError(`gate ${gate.id}: question "${qid}" is ${q.kind}; only choice answers (single-select, multi-select, boolean) are supported`);
      }
    }
    if (payload.response === "accept") {
      for (const q of gate.questions) {
        if (q.required && !(payload.answers && q.id in payload.answers)) {
          throw new CanaryError(`gate ${gate.id}: required question "${q.id}" is unanswered — an accept must answer every required question`);
        }
      }
    }
  }
}

// ---- plan / dispatch -----------------------------------------------------

export interface AnswerPlan {
  sessionUri: string;
  chatUri: string;
  gate: PendingGate;
  action: AnswerAction;
}

export interface PlannedAnswer {
  plan: AnswerPlan;
  chatTracker: Tracker<ChatState>;
  sessionTracker: Tracker<SessionState>;
}

async function closeAll(...ts: (Tracker<unknown> | undefined)[]): Promise<void> {
  for (const t of ts) await t?.close().catch(() => {});
}

/** Live canary (reads only): resolve the session's chat, find the gate by
 *  id on the active turn, require it still open, and check the payload
 *  fits it. Throws CanaryError when the gate is gone or does not fit. */
export async function planAnswer(client: AhpClient, args: { sessionUri: string; gateId: string; payload: AnswerPayload; /** Optional disambiguator when two chats carry the same gate id. */ chat?: string }): Promise<PlannedAnswer> {
  const sessionTracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!sessionTracker) throw new CanaryError(`no session snapshot for ${args.sessionUri}`);
  // the gate may live on ANY chat of the session; find it there and
  // dispatch to ITS chat, never assume the default chat.
  const uris = chatUrisOf(sessionTracker.state);
  if (!uris.length) { await closeAll(sessionTracker); throw new CanaryError(`session ${args.sessionUri} has no chat`); }
  const trackers = new Map<string, Tracker<ChatState>>();
  const closeChats = async (except?: string) => { for (const [u, t] of trackers) if (u !== except) await t.close().catch(() => {}); };
  const unreadable: string[] = [];
  for (const uri of uris) {
    if (args.chat !== undefined && uri !== args.chat) continue;
    try {
      const t = await subscribeTracker<ChatState>(client, uri, (s, a) => chatReducer(s, a as never));
      if (t) trackers.set(uri, t); else unreadable.push(uri);
    } catch { unreadable.push(uri); }
  }
  try {
    const hits = [...trackers].map(([uri, t]) => ({ uri, t, gate: findGate(t.state, args.gateId, args.payload.kind, uri) })).filter((h) => h.gate);
    if (hits.length > 1) throw new CanaryError(`gate ${args.gateId} is open on ${hits.length} chats (${hits.map((h) => h.uri).join(", ")}) — pass --chat <chat URI> to choose`);
    if (hits.length === 0) {
      const open = [...trackers].flatMap(([uri, t]) => collectPendingGates(t.state, uri));
      throw new CanaryError(`no open ${args.payload.kind} gate ${args.gateId} on the active turn of any of ${trackers.size} chat(s) of ${args.sessionUri}${args.chat ? ` (restricted to ${args.chat})` : ""} (${open.length} open gate(s)${open.length ? `: ${open.map((g) => `${g.kind}:${g.id}@${g.chat}`).join(", ")}` : ""}${unreadable.length ? `; unreadable chats: ${unreadable.join(", ")}` : ""})`);
    }
    const { uri: chatUri, t: chatTracker, gate } = hits[0] as { uri: string; t: Tracker<ChatState>; gate: PendingGate };
    checkPayloadAgainstGate(args.payload, gate);
    await closeChats(chatUri);
    return { plan: { sessionUri: args.sessionUri, chatUri, gate, action: buildAnswerAction(args.payload, gate.id, gate.turnId) }, chatTracker, sessionTracker };
  } catch (e) {
    await closeChats();
    await closeAll(sessionTracker);
    throw e;
  }
}

/** Re-read right before dispatch: the gate must still be open and
 *  byte-for-byte (fingerprint) what the canary saw. Throws CanaryError. */
export function recheckGate(planned: PlannedAnswer): void {
  const { gate } = planned.plan;
  const now = findGate(planned.chatTracker.state, gate.id, gate.kind, planned.plan.chatUri);
  if (!now) throw new CanaryError(`gate ${gate.id} is no longer open — nothing sent`);
  if (now.fingerprint !== gate.fingerprint || now.turnId !== gate.turnId) throw new CanaryError(`gate ${gate.id} changed since the canary read — nothing sent`);
}

export interface AnswerDispatchResult {
  clientSeq: number;
  verified: boolean;
  /** The host's stated reason when it refused the answer dispatch
   *  (settled from the echo's rejectionReason, not a timeout). */
  rejection?: string;
  /** How the gate cleared, when it did: the input response recorded, the
   *  tool call's new status, or "turn-ended" if the active turn moved on. */
  resolution: string | null;
}

/** How the gate stands now: null while still open. */
function resolutionOf(chat: ChatState, gate: PendingGate): string | null {
  if (findGate(chat, gate.id, gate.kind, gate.chat)) return null;
  const turn = chat.activeTurn as { id?: string; responseParts?: unknown[] } | undefined;
  if (!turn || turn.id !== gate.turnId) return "turn-ended";
  for (const p of turn.responseParts ?? []) {
    if (!isObj(p)) continue;
    if (gate.kind === "input" && p.kind === "inputRequest" && isObj(p.request) && p.request.id === gate.id) return String(p.response ?? "cleared");
    if (gate.kind === "tool-confirmation" && p.kind === "toolCall" && isObj(p.toolCall) && p.toolCall.toolCallId === gate.id) return String(p.toolCall.status ?? "cleared");
  }
  return "cleared";
}

/** Dispatch the answer once, then watch (bounded) for the gate to clear.
 *  Caller MUST have added plan.chatUri to the transport WriteGate first.
 *  verified=false on timeout: outcome unknown — never retried. A host
 *  refusal settles immediately as `rejection`. */
export async function dispatchAnswer(client: AhpClient, planned: PlannedAnswer, verifyTimeoutMs = 15000, clientId?: string): Promise<AnswerDispatchResult> {
  const { plan, chatTracker } = planned;
  const handle = client.dispatch(plan.chatUri, plan.action as never);
  const outcome = await waitForDispatch(chatTracker, (s) => resolutionOf(s, plan.gate) !== null, { clientSeq: handle.clientSeq, clientId, timeoutMs: verifyTimeoutMs });
  const verified = outcome.verified;
  return { clientSeq: handle.clientSeq, verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}), resolution: verified ? resolutionOf(chatTracker.state, plan.gate) : null };
}
