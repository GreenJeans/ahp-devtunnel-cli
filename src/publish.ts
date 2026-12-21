/** Publish a customization bundle into one session (WRITE tier).
 *
 *  Protocol: client-dispatchable `session/activeClientSet` — the client
 *  joins the session as an active client carrying one plugin
 *  customization (Open Plugins container shape) whose files the host
 *  then pulls from this client over the symmetrical `resourceList` /
 *  `resourceRead` requests. The host expands the plugin into concrete
 *  children inside the session's customization list; that expansion,
 *  read back from session state, is the verification.
 *
 *  The bundle is a directory on disk: an Open Plugins tree
 *  (`.claude-plugin/plugin.json` when present supplies name/version;
 *  skills/, agents/, .mcp.json, … are whatever the host discovers).
 *  The local descriptor is deliberately minimal — name, version, and a
 *  content `nonce` (sha256 over the sorted file list + contents): the
 *  protocol's own change token for a published plugin. No manifest
 *  format, no set identity: those wait on the axes design (R53); this
 *  verb is plain publication only.
 *
 *  Holding semantics are the protocol's, stated plainly: a publication
 *  lives while a client holds it — the host removes an active client
 *  that disconnects (after its grace). `--hold <secs>` keeps this run
 *  connected, serving the bundle, for a bounded window after the
 *  verified publish; with no hold the run publishes, verifies, and
 *  exits, and the host reaps the entry on its own schedule. A host
 *  refusal of the dispatch settles immediately as `rejection` (the
 *  echo's rejectionReason), not as a verify timeout.
 *
 *  Ticket: a keyed ticket (src/tickets.ts) in the `publish` domain over
 *  the canonical-JSON envelope below (host scope, session, bundle URI,
 *  name, nonce, target enablement, hold) — host-bound by construction,
 *  exactly like toggle's. Gate discipline is toggle's too: the write
 *  flag + the session allowlist, canary-checked before dispatch
 *  (unknown session, or the same bundle content already published,
 *  refuses), verified by read-back — a mismatch fails the run. */
import type { AhpClient, ResourceRequestHandlers } from "@microsoft/agent-host-protocol/client";
import { RpcError } from "@microsoft/agent-host-protocol/client";
import { AhpErrorCodes, sessionReducer, type SessionState } from "@microsoft/agent-host-protocol";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { canonicalJson } from "./envelope.js";
import { flattenCustomizations } from "./customizations.js";
import { CliError } from "./json-output.js";
import { CanaryError, subscribeTracker } from "./prompt.js";
import { mintTicket } from "./tickets.js";
import { waitForDispatch } from "./tracker.js";
import type { SessionTracker } from "./archive.js";

/** Sanity bounds for a bundle directory: a plugin tree is small; a
 *  runaway path (a home dir, a repo root) is a caller mistake. */
export const MAX_BUNDLE_FILES = 2000;
export const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const MANIFEST_REL = join(".claude-plugin", "plugin.json");

export interface BundleFile { rel: string; size: number }

export interface LoadedBundle {
  /** Absolute bundle root. */
  dir: string;
  name: string;
  version?: string;
  description?: string;
  /** The plugin URI the host will know this bundle by. */
  uri: string;
  /** Content token: sha256 over the sorted (path, size, content-hash)
   *  listing. Any content change changes the nonce. */
  nonce: string;
  files: BundleFile[];
  /** True when the bundle carries anything beyond its manifest —
   *  i.e. the host has children to discover, so verification requires
   *  at least one expanded child in the read-back. */
  childrenExpected: boolean;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Load + describe a bundle directory. Pure local I/O; throws
 *  CliError("usage") on a missing/unreadable/malformed bundle (the
 *  caller's mistake, never a host fact). */
export function loadBundle(dirArg: string, nameOverride?: string): LoadedBundle {
  const dir = resolve(dirArg);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new CliError("usage", `--bundle ${dirArg}: not a directory`);
  }
  let manifest: { name?: unknown; version?: unknown; description?: unknown } = {};
  const manifestPath = join(dir, MANIFEST_REL);
  if (existsSync(manifestPath)) {
    try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof manifest; }
    catch (e) { throw new CliError("usage", `--bundle ${dirArg}: ${MANIFEST_REL} is not valid JSON (${(e as Error).message})`); }
  }
  const name = nameOverride ?? (typeof manifest.name === "string" ? manifest.name : basename(dir));
  if (!NAME_RE.test(name)) {
    throw new CliError("usage", `bundle name ${JSON.stringify(name)} is not usable in a bundle URI (letters, digits, '.', '_' and '-' only) — pass --name`);
  }
  const files: BundleFile[] = [];
  let total = 0;
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const childRel = rel ? join(rel, e.name) : e.name;
      if (e.isDirectory()) { walk(childRel); continue; }
      if (!e.isFile()) continue;
      const size = statSync(join(dir, childRel)).size;
      total += size;
      files.push({ rel: childRel.split(sep).join("/"), size });
      if (files.length > MAX_BUNDLE_FILES || total > MAX_BUNDLE_BYTES) {
        throw new CliError("usage", `--bundle ${dirArg}: bundle too large (>${MAX_BUNDLE_FILES} files or >${MAX_BUNDLE_BYTES} bytes) — a bundle is a plugin tree, not a directory dump`);
      }
    }
  };
  walk("");
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash("sha256");
  for (const f of files) {
    const bytes = readFileSync(join(dir, f.rel));
    hash.update(`${f.rel}\0${f.size}\0${createHash("sha256").update(bytes).digest("hex")}\n`, "utf8");
  }
  return {
    dir, name,
    ...(typeof manifest.version === "string" ? { version: manifest.version } : {}),
    ...(typeof manifest.description === "string" ? { description: manifest.description } : {}),
    uri: `ahp-devtunnel-cli://bundle/${name}`,
    nonce: hash.digest("hex"),
    files,
    childrenExpected: files.some((f) => f.rel !== ".claude-plugin/plugin.json"),
  };
}

export interface SessionActiveClientSetAction {
  type: "session/activeClientSet";
  activeClient: {
    clientId: string;
    displayName: string;
    tools: never[];
    customizations: Array<{
      type: "plugin";
      uri: string;
      name: string;
      version?: string;
      nonce: string;
      enablement: Array<{ kind: "global"; enabled: boolean }>;
    }>;
  };
}

export function buildPublishAction(clientId: string, bundle: LoadedBundle, enabled: boolean): SessionActiveClientSetAction {
  return {
    type: "session/activeClientSet",
    activeClient: {
      clientId,
      displayName: "ahp-devtunnel-cli",
      tools: [],
      customizations: [{
        type: "plugin", uri: bundle.uri, name: bundle.name,
        ...(bundle.version ? { version: bundle.version } : {}),
        nonce: bundle.nonce,
        enablement: [{ kind: "global", enabled }],
      }],
    },
  };
}

/** The publish ticket envelope: everything the run will do, as one
 *  canonical-JSON payload the keyed ticket is an HMAC over. */
export interface PublishTicketEnvelope {
  v: 1;
  command: "publish";
  hostScope: string;
  sessionUri: string;
  bundleUri: string;
  bundleName: string;
  nonce: string;
  enabled: boolean;
  holdMs: number;
}

export function publishTicketPreimage(e: PublishTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintPublishTicket(dir: string, e: PublishTicketEnvelope): string {
  return mintTicket(dir, "publish", publishTicketPreimage(e));
}

/** Undo the host's client-URI wrapping, if present: the host rewrites a
 *  published bundle URI as
 *  `vscode-agent-client://<clientId>/<scheme>!/<authority-or-"-">/<path>`
 *  when it asks the client for the bundle's files. Returns the unwrapped URI, or the input unchanged. */
export function unwrapClientUri(uri: string, clientId: string): string {
  const prefix = `vscode-agent-client://${clientId}/`;
  if (!uri.startsWith(prefix)) return uri;
  const parts = uri.slice(prefix.length).split("/");
  const scheme = parts[0].endsWith("!") ? parts[0].slice(0, -1) : parts[0];
  const authority = parts[1] === "-" ? "" : (parts[1] ?? "");
  const path = "/" + parts.slice(2).join("/");
  return `${scheme}://${authority}${path}`;
}

/** Map a (possibly wrapped) resource URI to a path inside the bundle:
 *  `{ root, rel }` with rel "" for the bundle root itself, or undefined
 *  when the URI is not this bundle's. */
export function locateInBundle(uri: string, bundle: LoadedBundle, clientId: string): { rel: string } | undefined {
  const plain = unwrapClientUri(uri, clientId);
  if (plain === bundle.uri || plain === bundle.uri + "/") return { rel: "" };
  if (plain.startsWith(bundle.uri + "/")) return { rel: decodeURIComponent(plain.slice(bundle.uri.length + 1)) };
  return undefined;
}

/** A serving refusal the host can act on. The package client answers
 *  a handler throw by its type: an RpcError keeps its code, anything
 *  else becomes -32603 InternalError with the semantics discarded
 *  (dist/client/client.js, handleServerRequest) — so every refusal
 *  below throws RpcError with the resource family's own codes:
 *  NotFound (-32008) for what is not this bundle's / not there / not
 *  a file, PermissionDenied (-32009) for a path escaping the bundle
 *  root. The message is reset to the bare sentence after
 *  construction: the RpcError constructor prefixes it ("RPC error
 *  <code>: …") and the client puts err.message on the wire verbatim,
 *  so without the reset the host's own RpcError would prefix it a
 *  second time (ahpc's seam fix, its CONFORMANCE.md). */
export function bundleRefusal(code: number, message: string): RpcError {
  const err = new RpcError(code, message);
  err.message = message;
  return err;
}

function safeJoin(root: string, rel: string): string {
  const p = resolve(join(root, rel));
  if (p !== root && !p.startsWith(root + sep)) throw bundleRefusal(AhpErrorCodes.PermissionDenied, `path escapes bundle root: ${rel}`);
  return p;
}

/** Serve the bundle's files to the host for the life of the publish
 *  run: `resourceList` enumerates one directory level, `resourceRead`
 *  returns one file (utf-8 for text, base64 for binary or when the
 *  host asked for base64), and `resourceResolve` stats a path (the
 *  protocol's stat+realpath). Anything outside the bundle URI is
 *  refused.
 *
 *  resourceResolve is load-bearing, not decorative (diagnosed live against the VS Code standalone host): that host's
 *  plugin manager resolves the bundle ROOT with resourceResolve
 *  before it ever lists or reads, and a MethodNotFound answer makes
 *  it report the bundle "nonexistent" and abandon the sync — the reference
 *  host never sends resolve (it lists first), which is why publish worked
 *  there and silently never landed here. The reference client's publish handlers
 *  answer resolve the same way this does. */
export function bundleResourceHandlers(bundle: LoadedBundle, clientId: string): ResourceRequestHandlers {
  type ReadResult = Awaited<ReturnType<NonNullable<ResourceRequestHandlers["resourceRead"]>>>;
  type ResolveResult = Awaited<ReturnType<NonNullable<ResourceRequestHandlers["resourceResolve"]>>>;
  return {
    resourceResolve: (params) => {
      const loc = locateInBundle(String(params.uri), bundle, clientId);
      if (!loc) throw bundleRefusal(AhpErrorCodes.NotFound, `not a bundle URI: ${params.uri}`);
      const path = safeJoin(bundle.dir, loc.rel);
      const follow = params.followSymlinks !== false;
      let st;
      try { st = follow ? statSync(path) : lstatSync(path); }
      catch { throw bundleRefusal(AhpErrorCodes.NotFound, `not in the bundle: ${params.uri}`); }
      const type = !follow && st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : "file";
      const canonical = loc.rel ? `${bundle.uri}/${loc.rel}` : bundle.uri;
      return {
        uri: canonical,
        type,
        size: st.size,
        mtime: st.mtime.toISOString(),
        ...(type === "file" ? { etag: `W/"${st.size}-${Math.floor(st.mtimeMs)}"` } : {}),
      } as ResolveResult;
    },
    resourceList: (params) => {
      const loc = locateInBundle(String(params.uri), bundle, clientId);
      if (!loc) throw bundleRefusal(AhpErrorCodes.NotFound, `not a bundle URI: ${params.uri}`);
      const dir = safeJoin(bundle.dir, loc.rel);
      let dirents;
      try { dirents = readdirSync(dir, { withFileTypes: true }); }
      catch { throw bundleRefusal(AhpErrorCodes.NotFound, `not a listable bundle path: ${params.uri}`); }
      const entries = dirents.map((e) => ({
        name: e.name,
        type: e.isDirectory() ? ("directory" as const) : ("file" as const),
      }));
      return { entries };
    },
    resourceRead: (params) => {
      const loc = locateInBundle(String(params.uri), bundle, clientId);
      if (!loc) throw bundleRefusal(AhpErrorCodes.NotFound, `not a bundle URI: ${params.uri}`);
      const file = safeJoin(bundle.dir, loc.rel);
      let isFile = false;
      try { isFile = statSync(file).isFile(); } catch { isFile = false; }
      if (!isFile) throw bundleRefusal(AhpErrorCodes.NotFound, `not a file: ${params.uri}`);
      const bytes = readFileSync(file);
      const binary = bytes.subarray(0, 8192).includes(0);
      // The encoding literal is asserted to the SDK's ContentEncoding
      // (a const enum in the .d.ts): the wire values are exactly these.
      if (params.encoding === "base64" || binary) return { data: bytes.toString("base64"), encoding: "base64" } as ReadResult;
      return { data: bytes.toString("utf8"), encoding: "utf-8" } as ReadResult;
    },
  };
}

export interface PublishPlan {
  sessionUri: string;
  bundle: LoadedBundle;
  /** The nonce of the same-URI plugin already in the session, if any. */
  existingNonce: string | null;
}

/** Resolve + canary-check the target. Reads only; dispatches nothing.
 *  Throws CanaryError on missing session state, or when this exact
 *  bundle content (same URI, same nonce) is already published — a
 *  re-publish of changed content (new nonce) is the update path and
 *  passes. */
export async function planPublish(
  client: AhpClient,
  args: { sessionUri: string; bundle: LoadedBundle },
): Promise<{ plan: PublishPlan; tracker: SessionTracker }> {
  const tracker = await subscribeTracker<SessionState>(client, args.sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!tracker) throw new CanaryError(`no session state for ${args.sessionUri}`);
  let existingNonce: string | null = null;
  for (const c of (tracker.state as { customizations?: unknown[] }).customizations ?? []) {
    const e = c as { type?: unknown; uri?: unknown; nonce?: unknown };
    if (e.type === "plugin" && e.uri === args.bundle.uri) {
      existingNonce = typeof e.nonce === "string" ? e.nonce : null;
      break;
    }
  }
  if (existingNonce === args.bundle.nonce) {
    await tracker.close();
    throw new CanaryError(`bundle ${args.bundle.uri} is already published in session ${args.sessionUri} with this exact content (nonce ${args.bundle.nonce.slice(0, 12)}…) — nothing to do; changed content mints a new nonce`);
  }
  return { plan: { sessionUri: args.sessionUri, bundle: args.bundle, existingNonce }, tracker };
}

/** Dispatch the publication and verify by read-back: the session's
 *  customization list must gain the plugin (matched by URI), expanded
 *  to at least one child when the bundle carries discoverable content.
 *  Caller MUST have added plan.sessionUri to the transport WriteGate
 *  first. With holdMs > 0 the run stays connected (handlers live,
 *  tracker pumping) for that long after verification. Returns
 *  verified=false on timeout or mismatch (do not retry blindly). */
export async function dispatchPublish(
  client: AhpClient,
  planned: { plan: PublishPlan; tracker: SessionTracker },
  args: { clientId: string; enabled: boolean; verifyTimeoutMs?: number; holdMs?: number },
): Promise<{ clientSeq: number; verified: boolean; rejection?: string; pluginId: string | null; children: number }> {
  const { plan, tracker } = planned;
  client.setResourceRequestHandlers(bundleResourceHandlers(plan.bundle, args.clientId));
  try {
    const handle = client.dispatch(plan.sessionUri, buildPublishAction(args.clientId, plan.bundle, args.enabled) as never);
    const readback = (s: SessionState): { id: string; children: number } | null => {
      const rows = flattenCustomizations((s as { customizations?: unknown[] }).customizations);
      const row = rows.find((r) => r.type === "plugin" && r.uri === plan.bundle.uri);
      if (!row) return null;
      return { id: row.id, children: rows.filter((r) => r.parentId === row.id).length };
    };
    const outcome = await waitForDispatch(tracker, (s) => {
      const rb = readback(s);
      return rb !== null && (!plan.bundle.childrenExpected || rb.children > 0);
    }, { clientSeq: handle.clientSeq, clientId: args.clientId, timeoutMs: args.verifyTimeoutMs ?? 30000 });
    const verified = outcome.verified;
    const rb = readback(tracker.state);
    if (verified && (args.holdMs ?? 0) > 0) {
      await new Promise((r) => setTimeout(r, args.holdMs));
    }
    return { clientSeq: handle.clientSeq, verified, ...(outcome.rejection !== undefined ? { rejection: outcome.rejection } : {}), pluginId: rb?.id ?? null, children: rb?.children ?? 0 };
  } finally {
    client.setResourceRequestHandlers(null);
  }
}
