/** Per-state-dir safety envelope for operating against hosts the operator
 *  does not own. Everything here is a state-dir file, so a wrapper that
 *  points AHP_DEVTUNNEL_HOME at one directory per client gets one envelope
 *  per client; with none of the files present, behaviour is unchanged.
 *
 *  - `.target-policy.json` — the canonical list of targets this state dir
 *    may point at. When present, any host-connecting command whose target
 *    is not listed (or that names no target) is refused before any token
 *    load, socket, or Dev Tunnels API call. Malformed = fail closed.
 *  - `.read-only` — latch. While present, every live mutating command is
 *    refused before any write gate opens (presence only; contents ignored).
 *  - host-bound tickets — `--confirm-sha256` on send/spawn/spawn-send
 *    (and the archive ticket under a policy) binds the host scope, the
 *    command, and the exact payload. Optional without a policy; required
 *    with one.
 *
 *  Refusals use the existing error vocabulary (json-output ERROR_CODES):
 *  off-policy target / malformed policy → `not-allowlisted`; no target
 *  named under a policy, or a missing host-bound ticket → `usage`; latch →
 *  `gate-disabled`; wrong host-bound ticket → `sha-mismatch`. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, type ErrorCode } from "./json-output.js";
import { parseDirectUrl } from "./direct.js";
import { sha256Hex } from "./prompt.js";
import { READ_ONLY_FILE } from "./capability.js";

export const TARGET_POLICY_FILE = ".target-policy.json";
export { READ_ONLY_FILE };

/** Commands that can change host state. Each requires an explicit target,
 *  is refused (live) under the `.read-only` latch, and is logged. */
export const MUTATING_COMMANDS: ReadonlySet<string> = new Set(["prompt", "send", "archive", "answer", "spawn", "spawn-send"]);

/** A refusal made by the safety envelope. A CliError (so it renders like
 *  every other controlled failure); the class marks it for the action log. */
export class EnvelopeRefusal extends CliError {
  constructor(code: ErrorCode, message: string) {
    super(code, message);
    this.name = "EnvelopeRefusal";
  }
}

export interface TargetPolicy {
  /** Tunnel selectors (name or id), matched exactly against `--tunnel`. */
  tunnels: ReadonlySet<string>;
  /** Normalized direct URLs (parseDirectUrl().url: scheme://host:port/path). */
  urls: ReadonlySet<string>;
  path: string;
}

const malformed = (path: string, why: string) =>
  new EnvelopeRefusal("not-allowlisted", `target policy ${path} is malformed (${why}) — refusing every target until it is fixed`);

/** Load the target policy from the state dir. null = no policy file (the
 *  envelope is off). Any read/parse/shape problem fails closed. Shape:
 *  `{"targets": [{"tunnel": "<name or id>"}, {"url": "wss://host[:port]"}]}`. */
export function loadTargetPolicy(dir: string): TargetPolicy | null {
  const path = join(dir, TARGET_POLICY_FILE);
  if (!existsSync(path)) return null;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { throw malformed(path, e instanceof SyntaxError ? "not valid JSON" : "unreadable"); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw malformed(path, "not a JSON object");
  const targets = (raw as { targets?: unknown }).targets;
  if (!Array.isArray(targets)) throw malformed(path, `"targets" must be an array`);
  const tunnels = new Set<string>(); const urls = new Set<string>();
  targets.forEach((t, i) => {
    if (typeof t !== "object" || t === null || Array.isArray(t)) throw malformed(path, `targets[${i}] is not an object`);
    const keys = Object.keys(t);
    if (keys.length !== 1 || !["tunnel", "url"].includes(keys[0])) throw malformed(path, `targets[${i}] must have exactly one of "tunnel" or "url"`);
    const v = (t as Record<string, unknown>)[keys[0]];
    if (typeof v !== "string" || !v.trim()) throw malformed(path, `targets[${i}].${keys[0]} must be a non-empty string`);
    if (keys[0] === "tunnel") tunnels.add(v.trim());
    else {
      try { urls.add(parseDirectUrl(v).url); }
      catch { throw malformed(path, `targets[${i}].url is not a valid ws(s):// URL`); }
    }
  });
  return { tunnels, urls, path };
}

/** The target a command line names, before any I/O. */
export type TargetRef = { kind: "tunnel"; sel: string | undefined } | { kind: "direct"; url: string };

/** Host scope string — the host label used in host-bound tickets and the
 *  action log (same convention as `answer`): `tunnel:<--tunnel as typed>`
 *  or the normalized direct URL. null when no target was named. */
export function hostScopeOf(t: TargetRef): string | null {
  if (t.kind === "direct") return t.url;
  return t.sel === undefined ? null : `tunnel:${t.sel}`;
}

/** Property 1: refuse an off-policy (or unnamed) target. Pure — runs
 *  before any token, socket, or API call. No policy = always passes. */
export function assertTargetAllowed(policy: TargetPolicy | null, t: TargetRef, command: string): void {
  if (!policy) return;
  if (t.kind === "tunnel" && t.sel === undefined) {
    throw new EnvelopeRefusal("usage", `${command}: a target policy is in force (${policy.path}) — name the target with --tunnel or --url (no default-host discovery)`);
  }
  const ok = t.kind === "tunnel" ? policy.tunnels.has(t.sel as string) : policy.urls.has(t.url);
  if (!ok) throw new EnvelopeRefusal("not-allowlisted", `${command}: target ${hostScopeOf(t)} is not in the target policy (${policy.path}) — refused before any connection`);
}

/** After the tunnel list is fetched (tunnel mode, policy in force): the
 *  typed selector must match exactly one tunnel, by id or name. */
export function assertUnambiguousPick(list: readonly { tunnelId: string; name?: string }[], sel: string): void {
  const n = list.filter((x) => x.tunnelId === sel || x.name === sel).length;
  if (n > 1) throw new EnvelopeRefusal("not-allowlisted", `--tunnel ${sel} matches ${n} tunnels (by id or name) — refusing an ambiguous target under the target policy`);
}

/** Property 2: a mutating command never falls back to default-target
 *  resolution. */
export function assertExplicitTarget(command: string, t: TargetRef): void {
  if (MUTATING_COMMANDS.has(command) && t.kind === "tunnel" && t.sel === undefined) {
    throw new EnvelopeRefusal("usage", `${command} requires an explicit target (--tunnel or --url) — mutations never use default-host discovery`);
  }
}

/** Property 3: the read-only latch. */
export function isReadOnly(dir: string): boolean { return existsSync(join(dir, READ_ONLY_FILE)); }
export function readOnlyRefusal(dir: string, command: string): EnvelopeRefusal {
  return new EnvelopeRefusal("gate-disabled", `${command}: read-only latch is set (${join(dir, READ_ONLY_FILE)} present) — every mutating command is refused; remove the file to allow writes again`);
}
export function assertNotReadOnly(dir: string, command: string): void {
  if (isReadOnly(dir)) throw readOnlyRefusal(dir, command);
}

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Host-bound ticket preimages (all hashed as UTF-8):
 *  - send:       `<hostScope>\nsend\n<sessionUri>\n<text file>`
 *  - spawn:      `<hostScope>\nspawn\n<canonical spec>`
 *  - spawn-send: `<hostScope>\nspawn-send\n<canonical spec>\n<text file>`
 *  - archive:    `<hostScope>\n<archive|unarchive>\n<sessionUri>` (policy in force)
 *  The canonical spec is the parsed spec file re-serialized with keys
 *  sorted recursively and no whitespace (canonicalJson). */
export type HostBound =
  | { command: "send"; sessionUri: string; text: string }
  | { command: "spawn"; spec: unknown }
  | { command: "spawn-send"; spec: unknown; text: string }
  | { command: "archive" | "unarchive"; sessionUri: string };

export function hostBoundPreimage(hostScope: string, b: HostBound): string {
  switch (b.command) {
    case "send": return `${hostScope}\nsend\n${b.sessionUri}\n${b.text}`;
    case "spawn": return `${hostScope}\nspawn\n${canonicalJson(b.spec)}`;
    case "spawn-send": return `${hostScope}\nspawn-send\n${canonicalJson(b.spec)}\n${b.text}`;
    default: return `${hostScope}\n${b.command}\n${b.sessionUri}`;
  }
}
export function hostBoundTicketSha(hostScope: string, b: HostBound): string {
  return sha256Hex(hostBoundPreimage(hostScope, b));
}

/** Property 4 check for send/spawn/spawn-send. Returns the expected digest.
 *  - a given --confirm-sha256 must match (dry-run included);
 *  - under a policy, a live run without one is refused. */
export function checkHostBoundTicket(o: { command: string; policy: TargetPolicy | null; hostScope: string; expected: string; confirm: string | undefined; dryRun: boolean }): void {
  if (o.confirm !== undefined && o.confirm !== o.expected) {
    throw new EnvelopeRefusal("sha-mismatch", `${o.command}: host-bound ticket mismatch: --confirm-sha256 ${o.confirm} vs expected ${o.expected} (hostScope ${o.hostScope}) — aborting, nothing sent, no gate files touched`);
  }
  if (o.confirm === undefined && o.policy && !o.dryRun) {
    throw new EnvelopeRefusal("usage", `${o.command}: a target policy is in force — a live run requires --confirm-sha256 <host-bound ticket> (run with --dry-run to print it)`);
  }
}
