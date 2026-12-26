/** Capability tiers. The transport
 *  send path is the only way out, so the check lives there: a method outside
 *  the allowed set is refused before any bytes reach the socket.
 *
 *  READ tier (default, always on): the allowlist below.
 *  WRITE tier (gated direct-drive): `dispatchAction`
 *  carrying only the WRITE_ACTION_TYPES below, and only when a WriteGate is supplied
 *  with enabled=true and the exact target channel in its channel set. The
 *  gate is constructed per-connection by the prompt/archive commands after canary
 *  checks; with no gate (every other command) writes stay denied.
 *  Resource writes are the same tier keyed differently: their
 *  channel is the constant root, so the gate checks the exact target
 *  URI(s) against its `resourceUris` set instead (RESOURCE_WRITE_METHODS). */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const READ_METHODS = new Set([
  "initialize", "reconnect", "ping", "subscribe", "unsubscribe",
  "listSessions", "fetchTurns", "resourceRead",
  // The file channel's read half (src/files.ts). resourceList /
  // resourceResolve join resourceRead: listing and stat-ing a host
  // resource changes nothing on the host. The write half of the
  // family is RESOURCE_WRITE_METHODS below, URI-gated.
  "resourceList", "resourceResolve",
  // Watch leg: createResourceWatch allocates a watch channel
  // (subscribe/unsubscribe above carry its lifecycle; the watcher
  // releases on last unsubscribe). It mutates no file — the host's
  // file:watch grant + folder bounds refuse it host-side (-32009).
  "createResourceWatch",
  // Spawn pre-flight (resolve a spec against the host without
  // creating anything; src/resolve.ts) and the automations read half
  // (src/automations.ts). fetchAutomationRuns is a request whose
  // payload arrives as state on the automations channel; it creates
  // nothing and starts nothing — runAutomation stays refused (the
  // 2026-12-27 row-10 revisit owns the substrate question).
  "resolveSessionConfig", "sessionConfigCompletions",
  "listAutomationTriggerDefinitions", "fetchAutomationRuns",
]);
export const WRITE_METHODS = new Set(["dispatchAction"]);
/** Client-dispatchable actions the WRITE tier permits: turnStarted
 *  (immediate send), pendingMessageSet (queue/steer send modes),
 *  pendingMessageRemoved (unqueue a pending message; src/unqueue.ts),
 *  turnCancelled (stop-and-send), and session/isArchivedChanged
 *  (archive/unarchive), chat/inputCompleted (answer an input request) and
 *  chat/toolCallConfirmed (approve/deny a pending tool call) and
 *  session/titleChanged (the spawn label, on the just-created session) and
 *  session/customizationToggled (toggle one customization's enablement in
 *  a session; src/toggle.ts) and session/activeClientSet (publish this
 *  client's customization bundle into a session; src/publish.ts) and
 *  session/isReadChanged (mark a session read/unread; src/mark-read.ts)
 *  and chat/draftChanged (set/clear a chat's host-held draft;
 *  src/draft.ts) and chat/queuedMessagesReordered (reorder a chat's
 *  pending queue; src/reorder.ts) and chat/turnResume (run a chat's
 *  failed turn again; src/resume.ts). Same gate
 *  for all: flag + exact target channel allowlist, per connection. */
export const WRITE_ACTION_TYPES = new Set(["chat/turnStarted", "chat/pendingMessageSet", "chat/pendingMessageRemoved", "chat/turnCancelled", "session/isArchivedChanged", "chat/inputCompleted", "chat/toolCallConfirmed", "session/titleChanged", "session/customizationToggled", "session/activeClientSet", "session/isReadChanged", "chat/draftChanged", "chat/queuedMessagesReordered", "chat/turnResume"]);
/** Request methods (not dispatchAction) the WRITE tier permits, each
 *  gated exactly like a spawn: gate enabled + the exact target channel
 *  (params.channel) in the gate's channel set. `disposeSession` is the
 *  protocol's session DELETE — a request, not an action (archive is the
 *  state action; dispose is the removal). src/dispose.ts. `disposeChat`
 *  is the chat-level counterpart (src/dispose-chat.ts), same discipline. */
export const WRITE_REQUEST_METHODS = new Set(["disposeSession", "disposeChat"]);
/** Resource write requests (src/files.ts): the file channel's
 *  mutating half. These do NOT fit WRITE_REQUEST_METHODS' channel
 *  discipline — every resource request carries the constant channel
 *  `ahp-root://` and names its target by URI (`params.uri`, or
 *  `params.source` + `params.destination` for move/copy), so a gate
 *  keyed on the channel would admit any URI the moment it opened.
 *  The gate therefore keys on the exact target URI(s): a frame is
 *  admitted only when the gate is enabled, the channel is exactly
 *  the root, and EVERY target URI the frame names is in the gate's
 *  `resourceUris` allowlist (populated per-connection from the
 *  verified ticket envelope, after the canary). A ticket for one
 *  URI cannot write another — the refusal happens here, before
 *  bytes reach the socket. `resourceRequest` is deliberately NOT
 *  in this set (or any set): converting a host refusal into granted
 *  access is not a verb this client performs. */
export const RESOURCE_WRITE_METHODS = new Set([
  "resourceWrite", "resourceDelete", "resourceMkdir", "resourceMove", "resourceCopy",
]);
/** Spawn tier (2026-12-03, a one-off probe approval): `createSession` and
 *  `createChat`, only when the gate is enabled and the exact client-minted
 *  URIs are in the gate's channel set (createSession: params.channel;
 *  createChat: params.channel AND params.chat). Same per-connection,
 *  exact-target discipline as dispatchAction. Constructors: the spawn
 *  probe, `cli spawn`, `cli spawn-send`. */
export const SPAWN_METHODS = new Set(["createSession", "createChat"]);

export interface WriteGate {
  enabled: boolean;
  /** Exact chat channel URIs (`ahp-chat:/…`) a write may target. Mutable:
   *  the prompt command adds the one canary-verified chat URI after
   *  resolving it over the read path, before dispatching. */
  channels: Set<string>;
  /** Exact resource URIs a RESOURCE_WRITE_METHODS frame may target
   *  . Mutable the same way: the files verbs add exactly the
   *  ticket envelope's URI(s) after the canary, before sending.
   *  Absent = no resource write is admitted (every earlier gate
   *  construction stays exactly as strict as it was). */
  resourceUris?: Set<string>;
}

export class CapabilityDeniedError extends Error {
  constructor(public method: string, detail?: string) {
    super(detail ? `Capability denied: ${method} (${detail})` : `Capability denied (READ tier): ${method}`);
    this.name = "CapabilityDeniedError";
  }
}

interface ParsedMessage { method?: unknown; id?: unknown; result?: unknown; error?: unknown; params?: { channel?: string; uri?: string; source?: string; destination?: string; action?: { type?: string } } }

/** Fail-closed frame parse: unparseable strings, non-objects
 *  (null, primitives) and array batches are all rejected — the policy below
 *  can only reason about a single JSON-RPC object. */
function parseMessage(message: unknown): ParsedMessage {
  let value: unknown = message;
  if (typeof message === "string") {
    try { value = JSON.parse(message); } catch { throw new CapabilityDeniedError("(unparseable)", "frame is not valid JSON"); }
  }
  if (Array.isArray(value)) throw new CapabilityDeniedError("(batch)", "JSON-RPC batch frames are not allowed");
  if (value === null || typeof value !== "object") throw new CapabilityDeniedError("(non-object)", "frame is not a JSON-RPC object");
  return value as ParsedMessage;
}

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** A JSON-RPC 2.0 response: no `method`, an `id` (string | number | null),
 *  and exactly one of `result` / `error`. These are the only method-less
 *  frames the client may legitimately send (replies to server requests). */
function isJsonRpcResponse(m: ParsedMessage): boolean {
  if (has(m, "method") || !has(m, "id")) return false;
  const id = m.id;
  if (!(id === null || typeof id === "string" || typeof id === "number")) return false;
  return has(m, "result") !== has(m, "error");
}

export function assertAllowed(message: unknown, gate?: WriteGate): void {
  const parsed = parseMessage(message);
  if (!has(parsed, "method")) {
    if (isJsonRpcResponse(parsed)) return;
    throw new CapabilityDeniedError("(no method)", "method-less frame is not a valid JSON-RPC response");
  }
  const method = parsed.method;
  if (typeof method !== "string") throw new CapabilityDeniedError(String(method), "method is not a string");
  if (READ_METHODS.has(method)) return;
  if (WRITE_METHODS.has(method)) {
    if (!gate?.enabled) throw new CapabilityDeniedError(method, "WRITE tier disabled");
    const channel = parsed.params?.channel;
    if (!channel || !gate.channels.has(channel)) throw new CapabilityDeniedError(method, `channel not in write allowlist: ${channel ?? "(none)"}`);
    const actionType = parsed.params?.action?.type;
    if (!actionType || !WRITE_ACTION_TYPES.has(actionType)) throw new CapabilityDeniedError(method, `action type not allowed: ${actionType ?? "(none)"}`);
    return;
  }
  if (WRITE_REQUEST_METHODS.has(method)) {
    if (!gate?.enabled) throw new CapabilityDeniedError(method, "WRITE tier disabled");
    const channel = parsed.params?.channel;
    if (!channel || !gate.channels.has(channel)) throw new CapabilityDeniedError(method, `channel not in write allowlist: ${channel ?? "(none)"}`);
    return;
  }
  if (RESOURCE_WRITE_METHODS.has(method)) {
    if (!gate?.enabled) throw new CapabilityDeniedError(method, "WRITE tier disabled");
    // The channel is a constant for this family, not a target: it
    // must be exactly the root (anything else is a malformed frame,
    // not a wider grant), and admission turns on the URI(s).
    const channel = parsed.params?.channel;
    if (channel !== "ahp-root://") throw new CapabilityDeniedError(method, `resource writes ride the root channel, not: ${channel ?? "(none)"}`);
    const targets = method === "resourceMove" || method === "resourceCopy"
      ? [parsed.params?.source, parsed.params?.destination]
      : [parsed.params?.uri];
    for (const target of targets) {
      if (!target || !gate.resourceUris?.has(target)) {
        throw new CapabilityDeniedError(method, `resource URI not in write allowlist: ${target ?? "(none)"}`);
      }
    }
    return;
  }
  if (SPAWN_METHODS.has(method)) {
    if (!gate?.enabled) throw new CapabilityDeniedError(method, "spawn tier disabled");
    const channel = parsed.params?.channel;
    if (!channel || !gate.channels.has(channel)) throw new CapabilityDeniedError(method, `session URI not in spawn allowlist: ${channel ?? "(none)"}`);
    if (method === "createChat") {
      const chat = (parsed.params as { chat?: string } | undefined)?.chat;
      if (!chat || !gate.channels.has(chat)) throw new CapabilityDeniedError(method, `chat URI not in spawn allowlist: ${chat ?? "(none)"}`);
    }
    return;
  }
  throw new CapabilityDeniedError(method);
}

/** Back-compat: read-only assertion (no write gate). */
export function assertReadAllowed(message: unknown): void {
  assertAllowed(message, undefined);
}

export const WRITE_FLAG_FILE = ".write-enabled";
export const WRITE_SESSIONS_FILE = ".write-sessions";
/** The read-only latch (see envelope.ts): presence blocks every write gate. */
export const READ_ONLY_FILE = ".read-only";

/** Load write-gate files from the connector directory: `.write-enabled`
 *  (presence = enabled, unless `.read-only` is present) and `.write-sessions` (one session URI per line,
 *  `#` comments allowed). Missing files = disabled, empty allowlist. */
export function loadWriteGate(dir: string): { gate: WriteGate; sessionUris: Set<string> } {
  // The `.read-only` latch (envelope.ts) overrides the flag: a latched
  // state dir never yields an enabled gate.
  const enabled = existsSync(join(dir, WRITE_FLAG_FILE)) && !existsSync(join(dir, READ_ONLY_FILE));
  const sessionUris = new Set<string>();
  const sessionsPath = join(dir, WRITE_SESSIONS_FILE);
  if (existsSync(sessionsPath)) {
    for (const line of readFileSync(sessionsPath, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (t && !t.startsWith("#")) sessionUris.add(t);
    }
  }
  return { gate: { enabled, channels: new Set<string>() }, sessionUris };
}
