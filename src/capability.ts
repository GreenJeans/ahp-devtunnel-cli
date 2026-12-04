/** Capability tiers, mirroring Hostline's CapabilityPolicy. The transport
 *  send path is the only way out, so the check lives there: a method outside
 *  the allowed set is refused before any bytes reach the socket.
 *
 *  READ tier (default, always on): the allowlist below.
 *  WRITE tier (gated direct-drive): `dispatchAction`
 *  carrying only `chat/turnStarted`, and only when a WriteGate is supplied
 *  with enabled=true and the exact chat channel in its channel set. The
 *  gate is constructed per-connection by the prompt command after canary
 *  checks; with no gate (every other command) writes stay denied. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const READ_METHODS = new Set([
  "initialize", "reconnect", "ping", "subscribe", "unsubscribe",
  "listSessions", "fetchTurns", "resourceRead",
]);
export const WRITE_METHODS = new Set(["dispatchAction"]);
export const WRITE_ACTION_TYPES = new Set(["chat/turnStarted"]);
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
}

export class CapabilityDeniedError extends Error {
  constructor(public method: string, detail?: string) {
    super(detail ? `Capability denied: ${method} (${detail})` : `Capability denied (READ tier): ${method}`);
    this.name = "CapabilityDeniedError";
  }
}

interface ParsedMessage { method?: string; params?: { channel?: string; action?: { type?: string } } }
function parseMessage(message: unknown): ParsedMessage | undefined {
  if (typeof message === "string") {
    try { return JSON.parse(message) as ParsedMessage; } catch { return undefined; }
  }
  if (message && typeof message === "object") return message as ParsedMessage;
  return undefined;
}

export function assertAllowed(message: unknown, gate?: WriteGate): void {
  const parsed = parseMessage(message);
  const method = parsed?.method;
  if (method === undefined) return;
  if (READ_METHODS.has(method)) return;
  if (WRITE_METHODS.has(method)) {
    if (!gate?.enabled) throw new CapabilityDeniedError(method, "WRITE tier disabled");
    const channel = parsed?.params?.channel;
    if (!channel || !gate.channels.has(channel)) throw new CapabilityDeniedError(method, `channel not in write allowlist: ${channel ?? "(none)"}`);
    const actionType = parsed?.params?.action?.type;
    if (!actionType || !WRITE_ACTION_TYPES.has(actionType)) throw new CapabilityDeniedError(method, `action type not allowed: ${actionType ?? "(none)"}`);
    return;
  }
  if (SPAWN_METHODS.has(method)) {
    if (!gate?.enabled) throw new CapabilityDeniedError(method, "spawn tier disabled");
    const channel = parsed?.params?.channel;
    if (!channel || !gate.channels.has(channel)) throw new CapabilityDeniedError(method, `session URI not in spawn allowlist: ${channel ?? "(none)"}`);
    if (method === "createChat") {
      const chat = (parsed?.params as { chat?: string } | undefined)?.chat;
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

/** Load write-gate files from the connector directory: `.write-enabled`
 *  (presence = enabled) and `.write-sessions` (one session URI per line,
 *  `#` comments allowed). Missing files = disabled, empty allowlist. */
export function loadWriteGate(dir: string): { gate: WriteGate; sessionUris: Set<string> } {
  const enabled = existsSync(join(dir, WRITE_FLAG_FILE));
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
