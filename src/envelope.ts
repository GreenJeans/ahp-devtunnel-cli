/** Per-state-dir safety envelope for operating against hosts the operator
 *  does not own. Everything here is a state-dir file, so a wrapper that
 *  points AHP_DEVTUNNEL_HOME at one directory per client gets one envelope
 *  per client; with none of the files present, behaviour is unchanged.
 *
 *  - `.target-policy.json` — the canonical list of targets this state dir
 *    may point at. When present, any host-connecting command whose target
 *    is not listed (or that names no target) is refused before any token
 *    load, socket, or Dev Tunnels API call. Malformed = fail closed.
 *    An entry may also declare its host (`"host": {"label", "class"}`) —
 *    the one declared label → class mapping build registration checks
 *    artifact families against (src/build-registry.ts). Bare entries
 *    without a host stay valid for every command; the declaration is
 *    required only of build-carrying spawn/spawn-send runs, which fail
 *    loud without one (a tunnel or non-loopback target whose class was
 *    guessed from its label's spelling is the failure this prevents).
 *  - `.read-only` — latch. While present, every live mutating command is
 *    refused before any write gate opens (presence only; contents ignored).
 *    Like the kill switch, an unpinned run also honours a latch in the
 *    legacy package root (latchedDir); the latch is re-checked at
 *    dispatch time (ActionAttempt.intent) so a latch dropped after the
 *    front-door check still refuses the mutation before its first frame.
 *  - host-bound tickets — `--confirm-sha256` on send/spawn/spawn-send
 *    (and the archive ticket under a policy) binds the host scope, the
 *    command, and the exact payload. Optional without a policy; required
 *    with one. The ticket is a keyed ticket (src/tickets.ts):
 *    an HMAC over the preimage below, single-use and expiring — the
 *    preimage functions here stay the canonical payload definitions.
 *
 *  Refusals use the existing error vocabulary (json-output ERROR_CODES):
 *  off-policy target / malformed policy → `not-allowlisted`; no target
 *  named under a policy, or a missing host-bound ticket → `usage`; latch →
 *  `gate-disabled`; wrong host-bound ticket → `sha-mismatch`. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LEGACY_DIR, resolveStateDir, type StateDirEnv } from "./state-dir.js";
import { CliError, type ErrorCode } from "./json-output.js";
import { parseDirectUrl } from "./direct.js";
import type { HostClass } from "./build-registry.js";
import type { ModelSelection, SendMode } from "./prompt.js";
import { READ_ONLY_FILE } from "./capability.js";
import { canAbortGate } from "./gate-guard.js";

export const TARGET_POLICY_FILE = ".target-policy.json";
export { READ_ONLY_FILE };

/** Commands that can change host state. Each requires an explicit target,
 *  is refused (live) under the `.read-only` latch, and is logged.
 *  `files` is the one mixed command: its read subcommands
 *  (list/resolve/read) mutate nothing and must stay usable under the
 *  latch, so the live/latch/explicit-target checks refine by
 *  subcommand via isMutatingCommand in cli.ts; this set records that
 *  the command CAN mutate. */
export const MUTATING_COMMANDS: ReadonlySet<string> = new Set(["prompt", "send", "archive", "answer", "spawn", "spawn-send", "steer", "toggle", "exec", "publish", "dispose", "unqueue", "mark-read", "draft", "dispose-chat", "reorder", "files", "cancel", "resume"]);

/** A refusal made by the safety envelope. A CliError (so it renders like
 *  every other controlled failure); the class marks it for the action log. */
export class EnvelopeRefusal extends CliError {
  constructor(code: ErrorCode, message: string) {
    super(code, message);
    this.name = "EnvelopeRefusal";
  }
}

/** A target's declared host: the label build registration stamps, and
 *  the class artifact families are checked against. Declared per target
 *  in the policy; never derived from the label's spelling. */
export interface DeclaredHost {
  label: string;
  class: HostClass;
}

export interface TargetPolicy {
  /** Tunnel selectors (name or id), matched exactly against `--tunnel`. */
  tunnels: ReadonlySet<string>;
  /** Normalized direct URLs (parseDirectUrl().url: scheme://host:port/path). */
  urls: ReadonlySet<string>;
  /** Every declared host label (lowercased) → its declared class. */
  hosts: ReadonlyMap<string, HostClass>;
  /** Declared hosts by tunnel selector (as typed in the entry). */
  tunnelHosts: ReadonlyMap<string, DeclaredHost>;
  /** Declared hosts by normalized direct URL. */
  urlHosts: ReadonlyMap<string, DeclaredHost>;
  path: string;
}

const malformed = (path: string, why: string) =>
  new EnvelopeRefusal("not-allowlisted", `target policy ${path} is malformed (${why}) — refusing every target until it is fixed`);

/** Load the target policy from the state dir. null = no policy file (the
 *  envelope is off). Any read/parse/shape problem fails closed. Shape:
 *  `{"targets": [{"tunnel": "<name or id>"}, {"url": "wss://host[:port]"}]}`;
 *  an entry may add `"host": {"label": "<host label>", "class": "mac"|"linux"}`
 *  declaring that target's host. The host block is validated when present
 *  (a malformed declaration is a malformed policy), but never required:
 *  bare entries stay valid for every command, and only build-carrying
 *  spawn/spawn-send runs demand a declaration (see declaredHostFor). */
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
  const hosts = new Map<string, HostClass>();
  const tunnelHosts = new Map<string, DeclaredHost>();
  const urlHosts = new Map<string, DeclaredHost>();
  targets.forEach((t, i) => {
    if (typeof t !== "object" || t === null || Array.isArray(t)) throw malformed(path, `targets[${i}] is not an object`);
    const rec = t as Record<string, unknown>;
    const keys = Object.keys(rec);
    const targetKeys = keys.filter((k) => k === "tunnel" || k === "url");
    if (targetKeys.length !== 1 || keys.some((k) => k !== "tunnel" && k !== "url" && k !== "host")) throw malformed(path, `targets[${i}] must have exactly one of "tunnel" or "url" (and optionally "host")`);
    const kind = targetKeys[0];
    const v = rec[kind];
    if (typeof v !== "string" || !v.trim()) throw malformed(path, `targets[${i}].${kind} must be a non-empty string`);
    let key: string;
    if (kind === "tunnel") { key = v.trim(); tunnels.add(key); }
    else {
      try { key = parseDirectUrl(v).url; }
      catch { throw malformed(path, `targets[${i}].url is not a valid ws(s):// URL`); }
      urls.add(key);
    }
    if (rec.host !== undefined) {
      const h = rec.host;
      if (typeof h !== "object" || h === null || Array.isArray(h)) throw malformed(path, `targets[${i}].host must be an object {"label", "class"}`);
      const hk = Object.keys(h);
      if (hk.length !== 2 || !hk.includes("label") || !hk.includes("class")) throw malformed(path, `targets[${i}].host must have exactly "label" and "class"`);
      const { label, class: cls } = h as { label?: unknown; class?: unknown };
      if (typeof label !== "string" || !label.trim()) throw malformed(path, `targets[${i}].host.label must be a non-empty string`);
      if (cls !== "mac" && cls !== "linux") throw malformed(path, `targets[${i}].host.class must be "mac" or "linux"`);
      const declared: DeclaredHost = { label: label.trim(), class: cls };
      const prev = hosts.get(declared.label.toLowerCase());
      if (prev !== undefined && prev !== declared.class) throw malformed(path, `host label "${declared.label}" is declared with conflicting classes ("${prev}" and "${declared.class}")`);
      hosts.set(declared.label.toLowerCase(), declared.class);
      (kind === "tunnel" ? tunnelHosts : urlHosts).set(key, declared);
    }
  });
  return { tunnels, urls, hosts, tunnelHosts, urlHosts, path };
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

/** The host declared for a target, if the policy declares one: tunnel
 *  targets by their selector as typed, direct targets by normalized
 *  URL. undefined when no policy is in force or the entry is bare. */
export function declaredHostFor(policy: TargetPolicy | null, t: TargetRef): DeclaredHost | undefined {
  if (!policy) return undefined;
  if (t.kind === "direct") return policy.urlHosts.get(t.url);
  return t.sel === undefined ? undefined : policy.tunnelHosts.get(t.sel);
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
 *  resolution. `mutating` refines the command-level set for mixed
 *  commands (`files` read subcommands); omitted = the set decides. */
export function assertExplicitTarget(command: string, t: TargetRef, mutating: boolean = MUTATING_COMMANDS.has(command)): void {
  if (mutating && t.kind === "tunnel" && t.sel === undefined) {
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

/** The legacy package-root latch location (pre-resolver state lived in
 *  the package root; see state-dir.ts). */
export function legacyLatchPath(o: StateDirEnv = {}): string {
  return join(o.legacyDir ?? LEGACY_DIR, READ_ONLY_FILE);
}

/** Which directory's latch, if any, holds for a run resolving its state
 *  dir from `o`: the resolved dir's latch, or — only when the state dir
 *  is NOT pinned by AHP_DEVTUNNEL_HOME — the legacy package-root latch.
 *  This mirrors the `.disconnected` kill switch's scoping exactly
 *  (connection.ts): a pinned dir is a self-contained client dir and
 *  never sees legacy files, while an unpinned run must not silently
 *  lose a latch an operator dropped in the pre-resolver location just
 *  because the platform dir now exists (state-dir selection must
 *  not bypass the latch). Pure resolution — creates nothing. */
export function latchedDir(o: StateDirEnv = {}): string | null {
  const env = o.env ?? process.env;
  const { dir } = resolveStateDir(o);
  if (isReadOnly(dir)) return dir;
  if (!env.AHP_DEVTUNNEL_HOME && existsSync(legacyLatchPath(o))) return o.legacyDir ?? LEGACY_DIR;
  return null;
}

/** Resolution-aware latch assertion for the CLI's front door: refuses
 *  when either latch location that applies to this run is set. */
export function assertNotLatched(command: string, o: StateDirEnv = {}): void {
  const dir = latchedDir(o);
  if (dir !== null) throw readOnlyRefusal(dir, command);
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

/** Property 4 check for send/spawn/spawn-send.
 *  - a given --confirm-sha256 must verify as a keyed ticket over the
 *    host-bound preimage (dry-run included) — `verify` throws the
 *    refusal (CliError sha-mismatch from src/tickets.ts);
 *  - under a policy, a live run without one is refused. */
export function checkHostBoundTicket(o: { command: string; policy: TargetPolicy | null; confirm: string | undefined; dryRun: boolean; verify: (confirm: string) => void }): void {
  if (o.confirm !== undefined) o.verify(o.confirm);
  if (o.confirm === undefined && o.policy && !o.dryRun) {
    throw new EnvelopeRefusal("usage", `${o.command}: a target policy is in force — a live run requires --confirm-sha256 <host-bound ticket> (run with --dry-run to print it)`);
  }
}

/** The full send envelope: everything a `send` will do, as one
 *  canonical-JSON payload the send ticket is an HMAC over. Fields the
 *  plan resolves (agent uri + model pin, the turn stop-and-send will
 *  cancel) come from the planned send, so the ticket is minted by the
 *  dry-run — which plans — and verified by the live run against its own
 *  plan, after the read-only canary and before any dispatch. A field
 *  that cannot be known at mint time is not in the envelope and cannot
 *  be varied by the ticket: the pending-message id and the new turn id
 *  are per-run randoms the protocol assigns no approval meaning. */
export interface SendTicketEnvelope {
  v: 1;
  command: "send";
  hostScope: string;
  sessionUri: string;
  /** sha256 of the exact message text. */
  textSha256: string;
  /** Attachments in send order: display label + sha256 of the content. */
  attachments: { label: string; sha256: string }[];
  mode: SendMode;
  /** Resolved custom agent (uri + the model its file pins), or null. */
  agent: { uri: string; modelPin: string | null } | null;
  /** Per-message model selection, or null for the host default. */
  model: { id: string; config: Record<string, string | number | boolean> | null } | null;
  /** stop-and-send only: the active turn the send cancels first. */
  cancelTurnId: string | null;
  /** Whether --abort-gate was given (SG-2). Present only for the modes it
   *  applies to, so queue and immediate envelopes are what they always were. */
  abortGate?: boolean;
}

/** `prompt` tickets cover the text alone, so --abort-gate is bound by the
 *  ticket class: one minted without the flag never verifies with it, nor
 *  the reverse, and no message text can be written to imitate it. */
export function promptTicketDomain(abortGate: boolean): string { return abortGate ? "prompt-abort-gate" : "prompt"; }

export function sendTicketPreimage(e: SendTicketEnvelope): string {
  return canonicalJson(e);
}

/** Build the send envelope from the pieces a run knows: the model
 *  selection as typed, and the plan-resolved agent / cancel turn. */
export function buildSendTicketEnvelope(o: {
  hostScope: string; sessionUri: string; textSha256: string;
  attachments: { label: string; sha256: string }[];
  mode: SendMode;
  agent: { uri: string; model?: string } | undefined;
  model: ModelSelection | undefined;
  cancelTurnId: string | undefined;
  /** Absent = the flag was not given. */
  abortGate?: boolean;
}): SendTicketEnvelope {
  return {
    v: 1, command: "send", hostScope: o.hostScope, sessionUri: o.sessionUri,
    textSha256: o.textSha256, attachments: o.attachments, mode: o.mode,
    agent: o.agent ? { uri: o.agent.uri, modelPin: o.agent.model ?? null } : null,
    model: o.model ? { id: o.model.id, config: o.model.config ?? null } : null,
    cancelTurnId: o.cancelTurnId ?? null,
    ...(canAbortGate(o.mode) ? { abortGate: o.abortGate ?? false } : {}),
  };
}
