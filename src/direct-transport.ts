/** AhpTransport over a plain WebSocket to a direct AHP host (`--url`).
 *  Same frame handling and capability check as the tunnel transport (the
 *  send path refuses anything outside the READ tier unless a WriteGate
 *  allows it), minus the Dev Tunnels parts: no gateway handshake, no
 *  tunnel auth header. The host's token rides as `Authorization: Bearer`;
 *  with no token, only a loopback IP literal may be reached.
 *  No proxy: the socket goes straight to the URL's host and port. */
import WebSocket from "ws";
import type { AhpTransport } from "@microsoft/agent-host-protocol/client";
import { TunnelTransport } from "./tunnel-transport.js";
import { GatewayTimeout } from "./tunnel-gateway.js";
import type { WriteGate } from "./capability.js";
import { assertConnected } from "./connection.js";
import type { Secret } from "./github-device-auth.js";
import { isLoopbackLiteral, TOKEN_ENV, type DirectTarget } from "./direct.js";
import { CliError } from "./json-output.js";
import { WireLog } from "./wire.js";

/** The tunnel transport's frame/queue/capability logic is transport-
 *  agnostic (it wraps an already-open `ws`); direct mode reuses it as-is. */
export class DirectTransport extends TunnelTransport implements AhpTransport {}

/** `token` omitted = an unauthenticated connection: allowed only to a
 *  loopback IP literal (checked here, before any socket), and sent with no
 *  Authorization header at all (never an empty Bearer). */
export interface DirectOpenOptions { token?: Secret; writeGate?: WriteGate; timeoutMs?: number; flagPath?: string; /** --wire <file>: append every frame (redacted, src/wire.ts) to this file. */ wireFile?: string; }

export async function openDirectTransport(target: DirectTarget, opts: DirectOpenOptions): Promise<DirectTransport> {
  // Kill-switch: refuse before any socket exists, exactly as tunnel mode does.
  assertConnected(opts.flagPath);
  if (!opts.token && !isLoopbackLiteral(new URL(target.url).hostname)) {
    throw new CliError("usage", `${target.label}: no connection token — an unauthenticated connection is allowed only to a loopback IP literal (127.0.0.0/8, ::1); pass --token-file <path> or set ${TOKEN_ENV}`);
  }
  const timeoutMs = opts.timeoutMs ?? 30000;
  const ws = new WebSocket(target.url, opts.token ? { headers: { Authorization: `Bearer ${opts.token.reveal()}` } } : {});
  const queued: string[] = [];
  ws.on("message", (data: WebSocket.RawData) => { queued.push(data.toString()); });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      new Promise<void>((res, rej) => { ws.once("open", res); ws.once("error", rej); }),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new GatewayTimeout("websocket open")), timeoutMs); }),
    ]);
  } catch (e) {
    ws.on("error", () => { /* aborting the handshake emits one more error */ });
    try { ws.terminate(); } catch { /* noop */ }
    throw e;
  } finally { clearTimeout(timer); }
  ws.removeAllListeners("message");
  return new DirectTransport(ws, queued, opts.writeGate, opts.wireFile ? new WireLog(opts.wireFile) : undefined);
}
