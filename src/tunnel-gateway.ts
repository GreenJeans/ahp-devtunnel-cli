/** Gateway selection + v5 derived token. Port of TunnelGateway.kt / ConnectionToken.kt. */
import { createHash } from "node:crypto";
import { AGENT_HOST_PORT, type ConnectTarget } from "./devtunnels-client.js";
export const GATEWAY_SELECT_PATH = "/agent-host/select";
export const CONNECT_AUTH_HEADER = "X-Tunnel-Authorization";

export const ConnectionToken = {
  derive(tunnelId: string): string {
    const token = createHash("sha256").update(tunnelId, "utf8").digest("base64url");
    return token.startsWith("-") ? `a${token}` : token;
  },
};
export interface GatewayEndpoint { type: string; pid: number; instanceId: string; quality: string | null; tunnelName: string | null; endpointKind: string; endpointLabel: string; }
export interface GatewayInventory { userDataPath: string; endpoints: GatewayEndpoint[]; delegatedInstanceId: string | null; }
export interface SelectedEndpoint { type: string; instanceId: string; lifecycle: string; }
export class GatewayException extends Error { name = "GatewayException"; }
export class GatewayTimeout extends GatewayException { name = "GatewayTimeout"; constructor(step: string) { super(`Timed out waiting for ${step}`); } }
export class GatewayNoEndpoints extends GatewayException { name = "GatewayNoEndpoints"; constructor() { super("The tunnel lists no running agent host; start VS Code with Remote Tunnel Access on"); } }
export class GatewayRejected extends GatewayException { name = "GatewayRejected"; constructor(err: string) { super(`Gateway rejected the selection: ${err}`); } }
export class GatewayMalformed extends GatewayException { name = "GatewayMalformed"; constructor(d: string) { super(`Unexpected gateway message: ${d}`); } }

export function agentHostUrl(portUriFormat: string, port: number, path: string): string {
  if (!portUriFormat.includes("{port}")) throw new GatewayMalformed(`endpoint '${portUriFormat}' has no {port} placeholder`);
  const url = portUriFormat.replace("{port}", String(port));
  let ws: string;
  if (url.startsWith("https://")) ws = "wss://" + url.slice(8);
  else if (url.startsWith("http://")) ws = "ws://" + url.slice(7);
  else throw new GatewayMalformed(`endpoint '${portUriFormat}' is not an http(s) URL`);
  return ws.replace(/\/$/, "") + path;
}
const ENDPOINT_TYPES = new Set(["editor", "standalone"]); const LIFECYCLES = new Set(["external", "managed"]); const ENDPOINT_KINDS = new Set(["tcp", "socket"]);
function bad(d: string): never { throw new GatewayMalformed(d); }
function parseObject(json: string, what: string): Record<string, unknown> {
  try { const j = JSON.parse(json) as unknown; if (j && typeof j === "object" && !Array.isArray(j)) return j as Record<string, unknown>; return bad(`${what} is not a JSON object`); }
  catch (e) { if (e instanceof GatewayException) throw e; return bad(`${what} is not a JSON object`); }
}
const str = (o: Record<string, unknown>, k: string): string | null => typeof o[k] === "string" ? (o[k] as string) : null;
const nonEmpty = (o: Record<string, unknown>, k: string): string | null => { const v = str(o, k); return v ? v : null; };
export function parseInventory(json: string): GatewayInventory {
  const root = parseObject(json, "inventory");
  const userDataPath = nonEmpty(root, "userDataPath") ?? bad('inventory has an invalid "userDataPath"');
  if (!Array.isArray(root.endpoints)) bad('inventory has an invalid "endpoints"');
  const endpoints = (root.endpoints as unknown[]).map((el, i) => {
    if (!el || typeof el !== "object") bad(`endpoint at index ${i} is not an object`);
    const o = el as Record<string, unknown>;
    const type = str(o, "type"); if (!type || !ENDPOINT_TYPES.has(type)) bad(`endpoint at index ${i} has an invalid "type"`);
    if (typeof o.pid !== "number") bad(`endpoint at index ${i} has an invalid "pid"`);
    const instanceId = nonEmpty(o, "instanceId") ?? bad(`endpoint at index ${i} has an invalid "instanceId"`);
    const kind = str(o, "endpointKind"); if (!kind || !ENDPOINT_KINDS.has(kind)) bad(`endpoint at index ${i} has an invalid "endpointKind"`);
    const label = nonEmpty(o, "endpointLabel") ?? bad(`endpoint at index ${i} has an invalid "endpointLabel"`);
    return { type: type!, pid: o.pid as number, instanceId: instanceId!, quality: str(o, "quality"), tunnelName: str(o, "tunnelName"), endpointKind: kind!, endpointLabel: label! };
  });
  let delegated: string | null = null;
  if (root.delegatedInstanceId !== undefined && root.delegatedInstanceId !== null) delegated = nonEmpty(root, "delegatedInstanceId") ?? bad('inventory has an invalid "delegatedInstanceId"');
  return { userDataPath: userDataPath!, endpoints, delegatedInstanceId: delegated };
}
export function parseAck(json: string): SelectedEndpoint {
  const root = parseObject(json, "selection acknowledgement");
  if (typeof root.ok !== "boolean") bad("selection acknowledgement is not a valid response");
  if (!root.ok) throw new GatewayRejected(str(root, "error") ?? "Gateway selection failed");
  const sel = root.selected as Record<string, unknown> | undefined;
  const type = sel ? str(sel, "type") : null; const id = sel ? nonEmpty(sel, "instanceId") : null; const lifecycle = sel ? str(sel, "lifecycle") : null;
  if (!sel || !type || !ENDPOINT_TYPES.has(type) || !id || str(sel, "role") !== "primary" || !lifecycle || !LIFECYCLES.has(lifecycle)) bad('selection acknowledgement has an invalid "selected" payload');
  return { type: type!, instanceId: id!, lifecycle: lifecycle! };
}
export function chooseInstanceId(inv: GatewayInventory, explicit?: string | null): string {
  return explicit ?? inv.delegatedInstanceId ?? inv.endpoints.find((e) => e.type === "editor")?.instanceId ?? inv.endpoints[0]?.instanceId ?? (() => { throw new GatewayNoEndpoints(); })();
}
/** URL + headers to open for a target; gateway path for v6+, derived-token root for v5. Never sends newDedicated. */
export function gatewayOpenRequest(target: ConnectTarget, agentHostPort: number = AGENT_HOST_PORT): { url: string; headers: Record<string, string>; usesGateway: boolean } {
  const headers = { [CONNECT_AUTH_HEADER]: `tunnel ${target.connectToken.reveal()}` };
  if (target.tunnel.protocolVersion < 6) return { url: agentHostUrl(target.portUriFormat, agentHostPort, `/?tkn=${ConnectionToken.derive(target.tunnel.tunnelId)}`), headers, usesGateway: false };
  return { url: agentHostUrl(target.portUriFormat, agentHostPort, GATEWAY_SELECT_PATH), headers, usesGateway: true };
}
