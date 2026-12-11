/** Direct connection mode: target an AHP host by WebSocket URL (`--url`)
 *  instead of a Dev Tunnel. No Dev Tunnels REST call, no GitHub sign-in,
 *  and no tunnel token derivation — the host's own connection token is
 *  given explicitly (`--token-file`, else env AHP_DEVTUNNEL_TOKEN) and sent
 *  as `Authorization: Bearer <token>`.
 *
 *  URL rules (checked before any gate file or network I/O):
 *  - scheme ws:// or wss:// only;
 *  - wss:// for host names; ws:// only to loopback, private-range
 *    (10/8, 172.16/12, 192.168/16, fc00::/7) or 100.64.0.0/10 IP literals;
 *  - no userinfo, query, or fragment;
 *  - the port comes from the URL (scheme default when omitted).
 *  The host is labelled by its normalized URL (scheme + host + port). */
import { BlockList, isIP } from "node:net";
import { readFile } from "node:fs/promises";
import { Secret } from "./github-device-auth.js";
import { CliError } from "./json-output.js";

export const TOKEN_ENV = "AHP_DEVTUNNEL_TOKEN";

export interface DirectTarget {
  /** Normalized `scheme://host:port` — the host's label in all output. */
  label: string;
  /** URL the socket opens: label + path. */
  url: string;
}

/** Addresses plain ws:// may reach. IPv4-mapped IPv6 forms match the IPv4
 *  rules (BlockList checks them against the IPv4 subnets). */
const PLAIN_WS_OK = new BlockList();
PLAIN_WS_OK.addSubnet("127.0.0.0", 8, "ipv4");
PLAIN_WS_OK.addSubnet("10.0.0.0", 8, "ipv4");
PLAIN_WS_OK.addSubnet("172.16.0.0", 12, "ipv4");
PLAIN_WS_OK.addSubnet("192.168.0.0", 16, "ipv4");
PLAIN_WS_OK.addSubnet("100.64.0.0", 10, "ipv4");
PLAIN_WS_OK.addAddress("::1", "ipv6");
PLAIN_WS_OK.addSubnet("fc00::", 7, "ipv6");

const DEFAULT_PORT: Record<string, string> = { "ws:": "80", "wss:": "443" };

/** Loopback IP literals (its own list, not the plain-ws:// list): an
 *  unauthenticated direct connection may go only here. IPv4-mapped IPv6
 *  forms match the IPv4 rule. */
const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

const unbracket = (hostname: string): string => (hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname);

/** True when `hostname` (as URL normalizes it: IPv6 in brackets) is a
 *  loopback IP literal — 127.0.0.0/8 or ::1. Names (including
 *  `localhost`), the unspecified addresses, and private ranges are not. */
export function isLoopbackLiteral(hostname: string): boolean {
  const h = unbracket(hostname);
  const v = isIP(h);
  if (v === 4) return LOOPBACK.check(h, "ipv4");
  if (v === 6) return LOOPBACK.check(h, "ipv6");
  return false;
}

/** True when plain ws:// is allowed to this hostname (as URL normalizes it:
 *  IPv6 in brackets). Names — including `localhost` — are never allowed. */
export function plainWsAllowed(hostname: string): boolean {
  const h = unbracket(hostname);
  const v = isIP(h);
  if (v === 4) return PLAIN_WS_OK.check(h, "ipv4");
  if (v === 6) return PLAIN_WS_OK.check(h, "ipv6");
  return false;
}

const bad = (msg: string) => new CliError("usage", `--url: ${msg}`);

/** Validate and normalize `--url`. Throws CliError("usage"). Never echoes
 *  the raw value back when it might carry credentials (userinfo). */
export function parseDirectUrl(raw: string): DirectTarget {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(raw.trim());
  if (!m) throw bad("expected ws://host:port or wss://host[:port]");
  if (m[2].includes("@")) throw bad("userinfo (user:password@) is not allowed — pass the token with --token-file or AHP_DEVTUNNEL_TOKEN");
  if (raw.includes("?")) throw bad("a query string is not allowed");
  if (raw.includes("#")) throw bad("a fragment is not allowed");
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw bad(`not a valid URL: ${raw}`); }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") throw bad(`scheme must be ws:// or wss:// (got ${u.protocol}//)`);
  if (!u.hostname) throw bad("missing host");
  const port = u.port || DEFAULT_PORT[u.protocol];
  if (port === "0") throw bad("port 0 is not a valid port");
  const label = `${u.protocol}//${u.hostname}:${port}`;
  if (u.protocol === "ws:" && !plainWsAllowed(u.hostname)) {
    throw bad(`plain ws:// is allowed only to loopback, private-range, or 100.64.0.0/10 IP literals — use wss:// for ${u.hostname}`);
  }
  return { label, url: `${label}${u.pathname}` };
}

/** Visible ASCII only: a token with whitespace/control characters could
 *  split or corrupt the Authorization header. */
const TOKEN_RE = /^[\x21-\x7e]+$/;

/** Resolve the direct host's connection token: `--token-file` first, then
 *  env AHP_DEVTUNNEL_TOKEN. Surrounding whitespace (a trailing newline) is
 *  trimmed. Errors name the source, never the value. */
export async function resolveDirectToken(tokenFile: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<{ token: Secret; source: "token-file" | "env" }> {
  let value: string; let source: "token-file" | "env"; let where: string;
  if (tokenFile !== undefined) {
    try { value = await readFile(tokenFile, "utf8"); }
    catch (e) {
      const errno = (e as { code?: unknown } | null)?.code;
      if (errno === "ENOENT" || errno === "EISDIR" || errno === "ENOTDIR") throw new CliError("usage", `--token-file ${tokenFile}: ${(e as Error).message}`);
      throw e;
    }
    source = "token-file"; where = `--token-file ${tokenFile}`;
  } else if (env[TOKEN_ENV] !== undefined) {
    value = env[TOKEN_ENV] as string; source = "env"; where = TOKEN_ENV;
  } else {
    throw new CliError("usage", `--url needs the host's connection token: pass --token-file <path> or set ${TOKEN_ENV}`);
  }
  const t = value.trim();
  if (!t) throw new CliError("usage", `${where}: token is empty`);
  if (!TOKEN_RE.test(t)) throw new CliError("usage", `${where}: token contains whitespace or control characters`);
  return { token: new Secret(t), source };
}
