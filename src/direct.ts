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
 *  - no userinfo or fragment; the ONLY query allowed is a lone
 *    `?tkn=<token>` — the VS Code standalone host's connection-token
 *    transport (it refuses the Bearer header, 403). The
 *    query token is extracted at parse time into `queryToken` and the
 *    socket URL; it never enters the label, the ticket host scope, or
 *    any log line (the wire log redacts `tkn` keys in frames; the URL
 *    itself is never framed);
 *  - the port comes from the URL (scheme default when omitted).
 *  The host is labelled by its normalized URL (scheme + host + port).
 *
 *  Token-file binding: a token file may carry an expected-host
 *  binding in a sidecar (`<token-file>.binding`, written only by the
 *  `bind-token` command — never silently on first use). When it does, a
 *  direct connection whose target origin differs refuses unless the
 *  caller passes --allow-host-mismatch. With no binding, the token may
 *  be sent only to a loopback IP literal; a non-loopback target refuses
 *  and names the binding step. Env-sourced tokens have no file to bind
 *  and are out of this mechanism's scope. */
import { BlockList, isIP } from "node:net";
import { closeSync, constants, fchmodSync, openSync, writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Secret } from "./github-device-auth.js";
import { CliError } from "./json-output.js";
import { STATE_FILE_MODE } from "./state-dir.js";

export const TOKEN_ENV = "AHP_DEVTUNNEL_TOKEN";

export interface DirectTarget {
  /** Normalized `scheme://host:port` — the host's label in all output. */
  label: string;
  /** Token-free URL: label + path. This is the value that enters
   *  ticket host scopes, target policies, and log lines. */
  url: string;
  /** The URL the socket actually opens: `url`, plus `?tkn=<token>`
   *  when the target carries a query token. Never printed, never
   *  logged — it embeds a credential. */
  socketUrl: string;
  /** The connection token carried by a `?tkn=` query, when present.
   *  A query token and --token-file are mutually exclusive (resolveHost
   *  refuses the pair: two credential sources for one connection is an
   *  ambiguity, not a fallback). */
  queryToken?: Secret;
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
 *  the raw value back when it might carry credentials (userinfo, or the
 *  `?tkn=` token). */
export function parseDirectUrl(raw: string): DirectTarget {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(raw.trim());
  if (!m) throw bad("expected ws://host:port or wss://host[:port]");
  if (m[2].includes("@")) throw bad("userinfo (user:password@) is not allowed — pass the token with --token-file or AHP_DEVTUNNEL_TOKEN");
  if (raw.includes("#")) throw bad("a fragment is not allowed");
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw bad("not a valid URL"); }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") throw bad(`scheme must be ws:// or wss:// (got ${u.protocol}//)`);
  if (!u.hostname) throw bad("missing host");
  const port = u.port || DEFAULT_PORT[u.protocol];
  if (port === "0") throw bad("port 0 is not a valid port");
  const label = `${u.protocol}//${u.hostname}:${port}`;
  if (u.protocol === "ws:" && !plainWsAllowed(u.hostname)) {
    throw bad(`plain ws:// is allowed only to loopback, private-range, or 100.64.0.0/10 IP literals — use wss:// for ${u.hostname}`);
  }
  const url = `${label}${u.pathname}`;
  // The one permitted query: a lone ?tkn=<token> (the VS Code
  // standalone host's token transport). Anything else — other keys,
  // extra params, an empty tkn — is the blanket query refusal.
  if (raw.includes("?")) {
    const entries = [...u.searchParams.entries()];
    if (entries.length !== 1 || entries[0][0] !== "tkn" || entries[0][1] === "") {
      throw bad("a query string is not allowed — the only query a direct URL may carry is a standalone host's ?tkn=<token>");
    }
    const value = entries[0][1];
    if (!TOKEN_RE.test(value)) throw bad("the ?tkn= token contains whitespace or control characters");
    return { label, url, socketUrl: `${url}?tkn=${encodeURIComponent(value)}`, queryToken: new Secret(value) };
  }
  return { label, url, socketUrl: url };
}

/** Visible ASCII only: a token with whitespace/control characters could
 *  split or corrupt the Authorization header. */
const TOKEN_RE = /^[\x21-\x7e]+$/;

/** Resolve the direct host's connection token: `--token-file` first, then
 *  env AHP_DEVTUNNEL_TOKEN. Surrounding whitespace (a trailing newline) is
 *  trimmed. Errors name the source, never the value. A missing token is
 *  a usage error, never a silent unauthenticated connect — the one
 *  tokenless path is the explicit --no-token opt-in in cli.ts
 *  (the tokenless opt-in), which never reaches this function. */
export async function resolveDirectToken(tokenFile: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<{ token: Secret; source: "token-file" | "env" }> {
  let value: string; let source: "token-file" | "env"; let where: string;
  if (tokenFile !== undefined) {
    try { value = await readFile(tokenFile, "utf8"); }
    catch (e) {
      // Every read failure is a usage error naming the file — not just
      // the not-there family (ENOENT/EISDIR/ENOTDIR): a permissions
      // failure, a symlink loop, or any other errno is the caller's
      // bad input in exactly the same way, on every path that resolves
      // a token (direct, bind-token, health's rig token). Letting the
      // raw errno escape would classify it host-error downstream.
      throw new CliError("usage", `--token-file ${tokenFile}: ${(e as Error).message}`);
    }
    source = "token-file"; where = `--token-file ${tokenFile}`;
  } else if (env[TOKEN_ENV] !== undefined) {
    value = env[TOKEN_ENV] as string; source = "env"; where = TOKEN_ENV;
  } else {
    throw new CliError("usage", `--url needs the host's connection token: pass --token-file <path> or set ${TOKEN_ENV} (or --no-token for a tokenless loopback host)`);
  }
  const t = value.trim();
  if (!t) throw new CliError("usage", `${where}: token is empty`);
  if (!TOKEN_RE.test(t)) throw new CliError("usage", `${where}: token contains whitespace or control characters`);
  return { token: new Secret(t), source };
}

/** The binding sidecar for a token file: `<token-file>.binding`, holding
 *  one normalized origin label (`scheme://host:port`), mode 0600. */
export function tokenBindingPath(tokenFile: string): string {
  return `${tokenFile}.binding`;
}

/** Read a token file's binding: the bound origin label, or undefined when
 *  no sidecar exists. A sidecar that exists but does not parse as a
 *  direct URL is a usage error — a corrupt binding fails closed, never
 *  silently degrades to "unbound". */
export async function readTokenBinding(tokenFile: string): Promise<string | undefined> {
  const path = tokenBindingPath(tokenFile);
  let raw: string;
  try { raw = await readFile(path, "utf8"); }
  catch (e) {
    const errno = (e as { code?: unknown } | null)?.code;
    if (errno === "ENOENT") return undefined;
    if (errno === "EISDIR" || errno === "ENOTDIR") throw new CliError("usage", `${path}: ${(e as Error).message}`);
    throw e;
  }
  const text = raw.trim();
  if (!text) throw new CliError("usage", `${path}: binding file is empty — remove the file, then re-bind with \`bind-token\``);
  try { return parseDirectUrl(text).label; }
  catch { throw new CliError("usage", `${path}: does not hold a valid host origin — remove the file, then re-bind with \`bind-token\``); }
}

/** Write (or replace) a token file's binding with `target`'s origin.
 *  0600, no symlink following — the same posture as the action log. */
export function writeTokenBinding(tokenFile: string, target: DirectTarget): void {
  const path = tokenBindingPath(tokenFile);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), STATE_FILE_MODE);
  try {
    try { fchmodSync(fd, STATE_FILE_MODE); } catch { /* best effort */ }
    const buf = Buffer.from(`${target.label}\n`, "utf8");
    if (writeSync(fd, buf) !== buf.length) throw new CliError("host-error", `${path}: short write`);
  } finally { closeSync(fd); }
}

export type TokenBindingStatus = "bound-match" | "unbound-loopback" | "override-mismatch" | "override-unbound";
export interface TokenBindingResult { status: TokenBindingStatus; bound?: string; override: boolean }

/** The binding check, run before any socket: may this token file's token be
 *  sent to `target`? Bound + match → yes. Bound + mismatch → only with
 *  the override. Unbound → loopback IP literals only, else only with
 *  the override. Every refusal is a usage error naming the remedy; an
 *  override result is the caller's cue to record it in the audit log.
 *  Refusals name exactly what the token is bound to and exactly what
 *  was asked for: the default wording is the `--url` path's; a caller
 *  checking a different kind of target (health's rigs, which no --url
 *  named) passes `rig` so the message does not cite a flag the
 *  invocation never had. */
export async function assertTokenBinding(tokenFile: string, target: DirectTarget, allowMismatch: boolean, opts: { rig?: boolean } = {}): Promise<TokenBindingResult> {
  const bound = await readTokenBinding(tokenFile);
  const asked = opts.rig ? `the rig is ${target.label}` : `--url targets ${target.label}`;
  const askedNonLoopback = opts.rig ? `the rig ${target.label} is not a loopback IP literal` : `--url targets non-loopback ${target.label}`;
  if (bound !== undefined) {
    if (bound === target.label) return { status: "bound-match", bound, override: false };
    if (allowMismatch) return { status: "override-mismatch", bound, override: true };
    throw new CliError("usage", `--token-file ${tokenFile} is bound to ${bound} but ${asked} — refusing to send this token to a host it was not bound to. Re-bind it (ahp-devtunnel-cli bind-token --url ${target.label} --token-file ${tokenFile} --allow-host-mismatch) or pass --allow-host-mismatch to override for this run (overrides are recorded in the action log)`);
  }
  if (isLoopbackLiteral(new URL(target.url).hostname)) return { status: "unbound-loopback", override: false };
  if (allowMismatch) return { status: "override-unbound", override: true };
  throw new CliError("usage", `--token-file ${tokenFile} has no host binding (${tokenBindingPath(tokenFile)} is absent) and ${askedNonLoopback} — refusing to send this token to an unbound host. Bind it first: ahp-devtunnel-cli bind-token --url ${target.label} --token-file ${tokenFile} (or pass --allow-host-mismatch to override for this run; overrides are recorded in the action log)`);
}
