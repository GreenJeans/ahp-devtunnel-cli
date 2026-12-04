/** Dev Tunnels management API client. Port of DevTunnelsClient.kt + TunnelInfo.kt. */
import { Secret } from "./github-device-auth.js";
export const TUNNEL_LAUNCHER_LABEL = "vscode-server-launcher";
export const AGENT_HOST_PORT = 31546;
export const MIN_PROTOCOL_VERSION = 5;
export const GATEWAY_MIN_PROTOCOL_VERSION = 6;
const API_VERSION = "2023-09-27-preview";

export class TunnelTags {
  protocolVersion: number; name: string | null;
  constructor(labels: string[]) {
    let version: number | null = null; let display: string | null = null;
    for (const label of labels) {
      if (label.startsWith("protocolv")) { const n = Number.parseInt(label.slice("protocolv".length), 10); if (!Number.isNaN(n)) version = n; }
      else if (!label.startsWith("_") && label !== TUNNEL_LAUNCHER_LABEL && display === null) display = label;
    }
    this.protocolVersion = version ?? 2; this.name = display;
  }
}
export interface TunnelInfo { tunnelId: string; clusterId: string; name: string; protocolVersion: number; hostConnectionCount: number; ports: number[]; }
export const isOnline = (t: TunnelInfo) => t.hostConnectionCount > 0;
export const usesGateway = (t: TunnelInfo) => t.protocolVersion >= GATEWAY_MIN_PROTOCOL_VERSION;
export interface ConnectTarget { tunnel: TunnelInfo; portUriFormat: string; connectToken: Secret; }

export class DevTunnelsError extends Error { name = "DevTunnelsError"; }
export class AuthExpiredError extends DevTunnelsError { name = "AuthExpiredError"; constructor() { super("Dev Tunnels rejected the token (HTTP 401); sign in again"); } }
export class ForbiddenError extends DevTunnelsError { name = "ForbiddenError"; constructor() { super("Dev Tunnels refused access (HTTP 403)"); } }
export class TunnelNotFoundError extends DevTunnelsError { name = "TunnelNotFoundError"; constructor(id: string) { super(`Tunnel '${id}' no longer exists`); } }
export class HttpError extends DevTunnelsError { name = "HttpError"; constructor(public code: number) { super(`Dev Tunnels returned HTTP ${code}`); } }
export class MalformedError extends DevTunnelsError { name = "MalformedError"; constructor(detail: string) { super(`Unexpected Dev Tunnels response: ${detail}`); } }

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
export class DevTunnelsClient {
  private fetchFn: FetchFn; private serviceUrl: string; private userAgent: string;
  constructor(opts: { fetchFn?: FetchFn; serviceUrl?: string; userAgent?: string } = {}) {
    this.fetchFn = opts.fetchFn ?? ((u, i) => fetch(u, i));
    this.serviceUrl = opts.serviceUrl ?? "https://global.rel.tunnels.api.visualstudio.com";
    this.userAgent = opts.userAgent ?? "ahp-devtunnel-connector/0.1";
  }
  async listAgentHostTunnels(token: Secret): Promise<TunnelInfo[]> {
    const url = buildUrl(this.serviceUrl, ["tunnels"], [["includePorts", "true"], ["tokenScopes", "connect"], ["labels", TUNNEL_LAUNCHER_LABEL], ["allLabels", "true"], ["global", "true"], ["api-version", API_VERSION]]);
    const body = await this.get(url, token, null);
    try {
      const regions = arr(body.value, "value");
      return regions.flatMap((r) => arr((r as Record<string, unknown>).value, "value")).map((t) => parseTunnel(t as Record<string, unknown>)).filter((t): t is TunnelInfo => t !== null).filter((t) => t.protocolVersion >= MIN_PROTOCOL_VERSION);
    } catch (e) { if (e instanceof DevTunnelsError) throw e; throw new MalformedError("tunnel list has an unexpected shape"); }
  }
  async resolveConnectTarget(token: Secret, tunnel: TunnelInfo): Promise<ConnectTarget> {
    const url = buildUrl(clusterUrlString(this.serviceUrl, tunnel.clusterId), ["tunnels", tunnel.tunnelId], [["includePorts", "true"], ["tokenScopes", "connect"], ["api-version", API_VERSION]]);
    const body = await this.get(url, token, tunnel.tunnelId);
    const info = parseTunnel(body); if (!info) throw new MalformedError("tunnel response has no tunnelId or clusterId");
    const endpoints = Array.isArray(body.endpoints) ? body.endpoints as Record<string, unknown>[] : [];
    const format = endpoints.map((e) => e.portUriFormat).find((v): v is string => typeof v === "string");
    if (!format) throw new MalformedError("tunnel has no web endpoint (portUriFormat)");
    const at = body.accessTokens as Record<string, unknown> | undefined;
    if (!at || typeof at.connect !== "string") throw new MalformedError("service returned no connect-scope token");
    return { tunnel: info, portUriFormat: format, connectToken: new Secret(at.connect) };
  }
  private async get(url: string, token: Secret, tunnelId: string | null): Promise<Record<string, unknown>> {
    const res = await this.fetchFn(url, { headers: { Authorization: `github ${token.reveal()}`, Accept: "application/json", "User-Agent": this.userAgent } });
    if (res.status === 401) throw new AuthExpiredError();
    if (res.status === 403) throw new ForbiddenError();
    if (res.status === 404) throw tunnelId ? new TunnelNotFoundError(tunnelId) : new HttpError(404);
    if (res.status < 200 || res.status >= 300) throw new HttpError(res.status);
    try { const j = JSON.parse(await res.text()) as unknown; if (j && typeof j === "object" && !Array.isArray(j)) return j as Record<string, unknown>; throw new Error("x"); }
    catch { throw new MalformedError("body is not a JSON object"); }
  }
  static clusterUrlString(baseUrl: string, clusterId: string): string {
    let u: URL; try { u = new URL(baseUrl); } catch { return baseUrl; }
    if (!u.hostname.startsWith("global.")) return baseUrl;
    u.hostname = clusterId + u.hostname.slice(u.hostname.indexOf("."));
    return u.toString().replace(/\/$/, "");
  }
}
export function clusterUrlString(baseUrl: string, clusterId: string): string { return DevTunnelsClient.clusterUrlString(baseUrl, clusterId); }
export function parseTunnel(t: Record<string, unknown>): TunnelInfo | null {
  if (typeof t.tunnelId !== "string" || typeof t.clusterId !== "string") return null;
  const labels = Array.isArray(t.labels) ? t.labels.filter((x): x is string => typeof x === "string") : [];
  const tags = new TunnelTags(labels);
  const status = (t.status ?? {}) as Record<string, unknown>;
  const raw = status.hostConnectionCount;
  const count = typeof raw === "number" ? raw : (raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).current === "number" ? (raw as Record<string, number>).current : 0);
  const ports = Array.isArray(t.ports) ? (t.ports as Record<string, unknown>[]).map((p) => p.portNumber).filter((n): n is number => typeof n === "number") : [];
  const name = [tags.name, typeof t.name === "string" ? t.name : null, typeof t.description === "string" ? t.description : null].find((v): v is string => !!v && v.trim() !== "") ?? t.tunnelId;
  return { tunnelId: t.tunnelId, clusterId: t.clusterId, name, protocolVersion: tags.protocolVersion, hostConnectionCount: count, ports };
}
function arr(v: unknown, name: string): unknown[] { if (!Array.isArray(v)) throw new MalformedError(`missing array '${name}'`); return v; }
function buildUrl(base: string, segments: string[], query: [string, string][]): string {
  const path = segments.map((s) => encodeURIComponent(s)).join("/");
  const qs = query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `${base.replace(/\/$/, "")}/${path}${qs ? `?${qs}` : ""}`;
}
