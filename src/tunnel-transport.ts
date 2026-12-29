/** AhpTransport on `ws` with the tunnel auth header, completing the gateway
 *  inventory/select exchange on the raw socket before AHP frames start.
 *  The official WebSocketTransport cannot set HTTP headers — hence this. */
import WebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { AhpTransport, TransportFrame, JsonRpcMessage } from "@microsoft/agent-host-protocol/client";
import type { HostTransportFactory } from "@microsoft/agent-host-protocol/hosts";
import { AGENT_HOST_PORT, type ConnectTarget } from "./devtunnels-client.js";
import { chooseInstanceId, gatewayOpenRequest, parseAck, parseInventory, GatewayTimeout, type SelectedEndpoint } from "./tunnel-gateway.js";
import { assertAllowed, type WriteGate } from "./capability.js";
import { assertConnected } from "./connection.js";
import { WireLog } from "./wire.js";

export type { HostTransportFactory };

export class TunnelTransport implements AhpTransport {
  private inbox: TransportFrame[] = [];
  private waiters: { resolve: (v: TransportFrame | null) => void; reject: (e: unknown) => void }[] = [];
  private error: Error | null = null; private closed = false;
  constructor(private ws: WebSocket, prequeued: string[] = [], private writeGate?: WriteGate, private wire?: WireLog) {
    for (const t of prequeued) this.deliver({ kind: "text", text: t });
    ws.on("message", (data: WebSocket.RawData) => this.deliver({ kind: "text", text: data.toString() }));
    ws.on("error", () => { this.error = new Error("websocket error"); this.drainErr(this.error); });
    ws.on("close", (code: number) => {
      this.closed = true;
      if (code === 1000 || code === 1001) this.drainNull();
      else { this.error = new Error(`websocket closed abnormally (code=${code})`); this.drainErr(this.error); }
    });
  }
  send(message: JsonRpcMessage | string): void {
    assertAllowed(message, this.writeGate); // capability tiers: refused before bytes hit the socket
    if (this.closed) throw new Error("transport closed");
    if (this.error) throw this.error;
    this.ws.send(typeof message === "string" ? message : JSON.stringify(message));
    this.wire?.log("out", message); // after the send: the log records frames that actually left
  }
  recv(): Promise<TransportFrame | null> {
    if (this.error) return Promise.reject(this.error);
    const f = this.inbox.shift(); if (f) return Promise.resolve(f);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
  close(): Promise<void> { try { this.ws.close(); } catch { /* best effort */ } return Promise.resolve(); }
  /** Drop the connection now, without the closing handshake: a cancelled
   *  read must not wait on a host that is not answering. */
  terminate(): void { try { this.ws.terminate(); } catch { /* best effort */ } }
  get bufferedAmount(): number { return this.ws.bufferedAmount; }
  private deliver(f: TransportFrame) { if (f.kind === "text") this.wire?.log("in", f.text); const w = this.waiters.shift(); if (w) w.resolve(f); else this.inbox.push(f); }
  private drainNull() { const w = this.waiters; this.waiters = []; w.forEach((x) => x.resolve(null)); }
  private drainErr(e: Error) { const w = this.waiters; this.waiters = []; w.forEach((x) => x.reject(e)); }
}

export interface OpenOptions { instanceId?: string; timeoutMs?: number; agentHostPort?: number; proxyUrl?: string | null; flagPath?: string; writeGate?: WriteGate; /** --wire <file>: append every frame (redacted, src/wire.ts) to this file. */ wireFile?: string; /** Aborting drops the socket, whatever step the open is at. */ signal?: AbortSignal; }
export function proxyAgentFor(url: string, override?: string | null): HttpsProxyAgent<string> | undefined {
  let host = "";
  try { host = new URL(url).hostname; } catch { /* fall through */ }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) return undefined;
  const proxyUrl = override === null ? undefined : (override ?? process.env.HTTPS_PROXY ?? process.env.https_proxy);
  return proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
}
export async function openTunnelTransport(target: ConnectTarget, opts: OpenOptions = {}): Promise<{ transport: TunnelTransport; selected: SelectedEndpoint | null }> {
  // Kill-switch choke point: every tunnel transport opens here (the factory
  // below delegates), so refuse before any socket exists when disconnected.
  assertConnected(opts.flagPath);
  const timeoutMs = opts.timeoutMs ?? 30000;
  opts.signal?.throwIfAborted();
  const { url, headers, usesGateway } = gatewayOpenRequest(target, opts.agentHostPort ?? AGENT_HOST_PORT);
  // Behind an egress proxy, direct TCP may be intercepted (plain-HTTP response to a TLS
  // ClientHello surfaces as EPROTO "wrong version number"). Node's fetch honours the env
  // proxy, but `ws` does not — route the socket through HTTPS_PROXY when it is set.
  // The proxy URL may carry credentials: read it from the env at runtime, never log it.
  // Loopback targets (local mock servers in tests) always bypass the proxy.
  const agent = proxyAgentFor(url, opts.proxyUrl);
  const ws = new WebSocket(url, { headers, agent });
  opts.signal?.addEventListener("abort", () => { ws.terminate(); }, { once: true });
  const queued: string[] = [];
  let phase: "open" | "inventory" | "ack" | "done" = usesGateway ? "inventory" : "open";
  let resolveInv!: (s: string) => void, resolveAck!: (s: string) => void, rejectPhase!: (e: unknown) => void;
  const invP = new Promise<string>((res, rej) => { resolveInv = res; rejectPhase = rej; });
  const ackP = new Promise<string>((res) => { resolveAck = res; });
  ws.on("message", (data: WebSocket.RawData) => {
    const text = data.toString();
    if (phase === "open") queued.push(text);
    else if (phase === "inventory") { phase = "ack"; resolveInv(text); }
    else if (phase === "ack") { phase = "done"; resolveAck(text); }
    else if (phase === "done") queued.push(text);
  });
  ws.on("error", (e) => { if (phase !== "done") rejectPhase(e); });
  await withTimeout(new Promise<void>((res, rej) => { ws.once("open", res); ws.once("error", rej); }), timeoutMs, "websocket open");
  if (!usesGateway) {
    // v5: no handshake; rewire — frames from now on must go to the transport, not the phase queue.
    // Messages already queued in `queued` (phase still "open") are captured below by switching phase.
    phase = "done";
    // Any message arriving between open and transport construction races the listeners:
    // TunnelTransport adds its own listener; the phase listener pushes post-done frames to `queued`,
    // but transport construction is synchronous next, and queued is drained via prequeued only for
    // frames captured before construction. To avoid a gap, remove the phase listener.
    ws.removeAllListeners("message");
    return { transport: new TunnelTransport(ws, queued, opts.writeGate, opts.wireFile ? new WireLog(opts.wireFile) : undefined), selected: null };
  }
  try {
    const invText = await withTimeout(invP, timeoutMs, "gateway inventory");
    const inventory = parseInventory(invText);
    const chosen = chooseInstanceId(inventory, opts.instanceId ?? null); // throws NoEndpoints; never sends newDedicated
    ws.send(JSON.stringify({ instanceId: chosen }));
    const ackText = await withTimeout(ackP, timeoutMs, "gateway selection acknowledgement");
    const selected = parseAck(ackText);
    ws.removeAllListeners("message");
    return { transport: new TunnelTransport(ws, queued, opts.writeGate, opts.wireFile ? new WireLog(opts.wireFile) : undefined), selected };
  } catch (e) { try { ws.close(); } catch { /* noop */ } throw e; }
}
function withTimeout<T>(p: Promise<T>, ms: number, step: string): Promise<T> {
  // Clear the timer once p settles: a dangling 30s timer kept the process
  // (and every one-shot CLI run) alive long after the command finished.
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => { timer = setTimeout(() => rej(new GatewayTimeout(step)), ms); })])
    .finally(() => clearTimeout(timer));
}
/** HostTransportFactory: getTarget is called fresh on every (re)connect attempt so connect tokens never go stale. */
export function createTunnelTransportFactory(getTarget: (hostId: string) => Promise<ConnectTarget>, opts: OpenOptions = {}): HostTransportFactory {
  return async (hostId: string, signal: AbortSignal) => {
    if (signal.aborted) throw new Error("aborted");
    const target = await getTarget(hostId);
    const { transport } = await openTunnelTransport(target, opts);
    signal.addEventListener("abort", () => { void transport.close(); }, { once: true });
    return transport;
  };
}
