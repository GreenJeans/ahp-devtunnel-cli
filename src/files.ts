/** The file channel: host-side resources by URI, as a client.
 *
 *  Until this verb every file effect went through an agent's turn
 *  (a hand-off was an export pasted into a prompt) and harvest could
 *  `resourceRead` a file whose name was already known but could not
 *  discover what a session made. The `resource*` family is
 *  symmetrical and URI-targeted: every request rides the constant
 *  channel `ahp-root://` and names its target by `uri` (or
 *  `source`/`destination`). That shape is the build's load-bearing
 *  gate problem, solved in src/capability.ts: resource writes are
 *  admitted on the exact target URI(s) in the gate's allowlist,
 *  never on the channel.
 *
 *  Read half (READ tier): list / resolve / read. Write half (WRITE
 *  tier): write / mkdir / move / copy / delete — one `files` ticket
 *  domain, the operation and every conditional guard
 *  (createOnly / ifMatch / failIfExists / recursive) inside the
 *  envelope, so operations and guards are non-substitutable: a
 *  ticket minted for a guarded write cannot execute unguarded, and
 *  a move ticket cannot verify as a copy. Each write is
 *  canary-checked against the host's current state and verified by
 *  readback; the request's ack alone is never the success.
 *
 *  Host-side authorization is a second, independent refusal
 *  surface (the host: per-scheme grants, `fileAccess: controlled`
 *  folder bounds, refusal -32009 naming the path). Our ticket is
 *  our authorization; the host's refusal surfaces as host-refused
 *  with its reason and is never retried around. There is
 *  deliberately no `resourceRequest` verb (decided on
 *  the record): on the reference host it grants nothing (it logs and
 *  returns {} for non-client schemes, and its -32009s never
 *  carry the `data.request` unlock payload), so shipping it would
 *  be theatre that looks like an unlock; and a silent
 *  refusal→grant→retry loop is exactly what this client's gate
 *  discipline exists to prevent. The method is absent from every
 *  capability set, so the transport refuses it outright.
 *
 *  Serving side is not here: publish's bundle handlers stay
 *  list/read/resolve for the bundle's life. */
import { createHash } from "node:crypto";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { RpcError } from "@microsoft/agent-host-protocol/client";
import { canonicalJson } from "./envelope.js";
import { CanaryError } from "./prompt.js";
import { mintTicket } from "./tickets.js";

export const FILES_READ_SUBCOMMANDS = ["list", "resolve", "read", "watch"] as const;
export const FILES_WRITE_SUBCOMMANDS = ["write", "mkdir", "move", "copy", "delete"] as const;
export type FilesOperation = (typeof FILES_WRITE_SUBCOMMANDS)[number];

/** The ticket envelope for every files write. One domain (`files`),
 *  the operation inside, conditional fields always present (null /
 *  false when not chosen) so the guard choice itself is bound:
 *  flipping a guard changes the preimage and fails verification. */
export interface FilesTicketEnvelope {
  v: 1;
  command: "files";
  operation: FilesOperation;
  hostScope: string;
  uri: string | null;
  source: string | null;
  destination: string | null;
  /** write only: sha256 of the exact content bytes. Content itself
   *  rides in a local file and is never printed. */
  contentSha256: string | null;
  bytes: number | null;
  /** write only: the wire encoding + mode this client sends. Bound
   *  so a ticket cannot be executed under a different write shape. */
  encoding: "base64" | null;
  mode: "truncate" | null;
  createOnly: boolean | null;
  ifMatch: string | null;
  failIfExists: boolean | null;
  recursive: boolean | null;
}

export function filesTicketPreimage(e: FilesTicketEnvelope): string {
  return canonicalJson(e);
}

export function mintFilesTicket(dir: string, e: FilesTicketEnvelope): string {
  return mintTicket(dir, "files", filesTicketPreimage(e));
}

/** The exact URIs a files operation may target — what the caller
 *  adds to the gate's resourceUris allowlist after the canary. */
export function filesTargetUris(e: FilesTicketEnvelope): string[] {
  return e.operation === "move" || e.operation === "copy"
    ? [e.source as string, e.destination as string]
    : [e.uri as string];
}

export interface FileEntry {
  name: string;
  kind: string;
  /** Hand-back-able URI for a read/resolve of this entry. */
  uri: string;
  size: number | null;
}

export interface ResolvedResource {
  uri: string;
  type: string;
  size: number | null;
  mtime: string | null;
  ctime: string | null;
  contentType: string | null;
  etag: string | null;
}

/** Derive an entry's URI from its parent's. The protocol's
 *  DirectoryEntry carries only a name, so the URI is constructed —
 *  and the root case is a trap already paid for upstream (ahpc
 *  live.ts): naïvely trimming trailing slashes from `file:///`
 *  yields `file:` and entries like `file:/name`, which no host
 *  lists or reads back. A root parent keeps its `//`. Names are
 *  percent-encoded so a name with a space (or `#`, `?`) still
 *  hand-backs as the same resource. */
export function entryUri(parentUri: string, name: string, hostUri?: string): string {
  if (hostUri) return hostUri;
  const isRoot = /^[a-z][\w+.-]*:\/*$/i.test(parentUri);
  const base = isRoot ? parentUri.replace(/\/*$/, "//") : parentUri.replace(/\/+$/, "");
  return `${base}/${encodeURIComponent(name)}`;
}

const ROOT = "ahp-root://";

/** List a directory URI. A host that does not serve the scheme
 *  answers -32601/-32008 and the RpcError propagates (host-refused)
 *  — never rendered as an empty directory, which would read as a
 *  directory that is empty. */
export async function listResources(client: AhpClient, uri: string): Promise<FileEntry[]> {
  const r = await client.request("resourceList", { channel: ROOT, uri } as never) as {
    entries?: Array<{ name?: string; type?: string; kind?: string; uri?: string; size?: number }>;
  };
  return (r.entries ?? [])
    .filter((e) => typeof e.name === "string" && e.name !== "")
    .map((e) => ({
      name: e.name as string,
      kind: e.kind ?? e.type ?? "file",
      uri: entryUri(uri, e.name as string, e.uri),
      size: typeof e.size === "number" ? e.size : null,
    }));
}

/** Resolve a URI, or null when the host says it does not exist
 *  (-32008 NotFound is resolve's exists-check answer, never a
 *  sentinel result). Any other refusal (-32009 above all)
 *  propagates: "not permitted to know" is not "absent". */
export async function resolveResource(client: AhpClient, uri: string): Promise<ResolvedResource | null> {
  try {
    const r = await client.request("resourceResolve", { channel: ROOT, uri } as never) as {
      uri?: string; type?: string; size?: number; mtime?: string; ctime?: string; contentType?: string; etag?: string;
    };
    return {
      uri: r.uri ?? uri,
      type: r.type ?? "file",
      size: typeof r.size === "number" ? r.size : null,
      mtime: r.mtime ?? null,
      ctime: r.ctime ?? null,
      contentType: r.contentType ?? null,
      etag: r.etag ?? null,
    };
  } catch (e) {
    if (e instanceof RpcError && e.code === -32008) return null;
    throw e;
  }
}

export interface ReadResource {
  bytes: Buffer;
  encoding: string;
  contentType: string | null;
  size: number | null;
  sha256: string;
}

/** Read a resource's exact bytes. The host chooses the wire
 *  encoding (the host decides by content, whatever was requested), so
 *  decoding follows the RESULT's encoding field: base64 decodes,
 *  utf-8 re-encodes — byte-exact either way for content the host
 *  judged valid UTF-8. */
export async function readResource(client: AhpClient, uri: string): Promise<ReadResource> {
  const r = await client.request("resourceRead", { channel: ROOT, uri, encoding: "base64" } as never) as {
    data: string; encoding?: string; contentType?: string; size?: number;
  };
  const encoding = r.encoding ?? "utf-8";
  const bytes = encoding === "base64" ? Buffer.from(r.data, "base64") : Buffer.from(r.data, "utf8");
  return {
    bytes,
    encoding,
    contentType: r.contentType ?? null,
    size: typeof r.size === "number" ? r.size : null,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export interface ResourceChange { uri: string; type: string }

export interface WatchResult {
  channel: string;
  /** Snapshot state the host returned on subscribe ({root, recursive}). */
  rootState: unknown;
  changes: ResourceChange[];
  timedOut: boolean;
}

/** Watch a host resource for one change batch (probe-
 *  first: semantics verified live against the reference host before this
 *  verb shipped — allocation returns an `ahp-resource-watch:`
 *  channel, subscribe snapshots {root, recursive}, batches arrive
 *  as `resourceWatch/changed` actions with exact URIs, unsubscribe
 *  releases the watcher; outside-folders and no-grant refusals are
 *  -32009, a missing root -32008). Waits for the first batch or
 *  the timeout, whichever first; always unsubscribes. The caller
 *  verifies the batch by readback (resolve each changed URI). */
export async function watchResource(
  client: AhpClient,
  args: { uri: string; recursive: boolean; timeoutMs: number },
): Promise<WatchResult> {
  const created = await client.request("createResourceWatch", {
    channel: ROOT,
    uri: args.uri,
    ...(args.recursive ? { recursive: true } : {}),
  } as never) as { channel: string };
  const channel = created.channel;
  const { result, subscription } = await client.subscribe(channel);
  const rootState = (result as { snapshot?: { state?: unknown } } | undefined)?.snapshot?.state ?? null;
  const iterator = (subscription as AsyncIterable<unknown>)[Symbol.asyncIterator]();
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = Date.now() + args.timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { channel, rootState, changes: [], timedOut: true };
      const ev = await Promise.race([
        iterator.next(),
        new Promise<null>((res) => { timer = setTimeout(() => res(null), remaining); }),
      ]);
      clearTimeout(timer);
      if (ev === null) return { channel, rootState, changes: [], timedOut: true };
      if (ev.done) return { channel, rootState, changes: [], timedOut: true };
      const value = ev.value as { type?: string; params?: { action?: { type?: string; changes?: { items?: ResourceChange[] } } } };
      if (value.type !== "action") continue;
      const action = value.params?.action;
      if (action?.type !== "resourceWatch/changed") continue;
      const changes = (action.changes?.items ?? []).filter((c) => typeof c?.uri === "string");
      if (changes.length === 0) continue;
      return { channel, rootState, changes, timedOut: false };
    }
  } finally {
    clearTimeout(timer);
    await client.unsubscribe(channel).catch(() => {});
    void iterator.return?.().catch(() => {});
  }
}

export function formatEntry(e: FileEntry): string {
  return `  ${e.kind} ${e.name}${e.size !== null ? ` size=${e.size}` : ""} uri=${e.uri}`;
}

export function formatResolved(r: ResolvedResource): string {
  return `${r.type} ${r.uri}${r.size !== null ? ` size=${r.size}` : ""}${r.mtime ? ` mtime=${r.mtime}` : ""}${r.etag ? ` etag=${r.etag}` : ""}${r.contentType ? ` contentType=${r.contentType}` : ""}`;
}

// ---- write plans (canaries; reads only, send nothing) ----

export interface FilesWritePlan { existing: ResolvedResource | null }

/** Canary for `files write`: resolve the target first. Writing
 *  over a directory refuses naming what is there; a createOnly
 *  ticket against an existing file refuses here (the host would
 *  answer AlreadyExists — the canary names it before the ticket
 *  is spent on the wire); an ifMatch ticket whose etag no longer
 *  matches refuses naming both etags. */
export async function planFilesWrite(
  client: AhpClient,
  args: { uri: string; createOnly: boolean; ifMatch: string | null },
): Promise<FilesWritePlan> {
  const existing = await resolveResource(client, args.uri);
  if (existing && existing.type !== "file") {
    throw new CanaryError(`${args.uri} is a ${existing.type} — refusing to write over it`);
  }
  if (existing && args.createOnly) {
    throw new CanaryError(`${args.uri} already exists (size=${existing.size ?? "?"}) — a --create-only write refuses; re-mint without it (or with --if-match) if replacing is deliberate`);
  }
  if (args.ifMatch !== null) {
    if (!existing) throw new CanaryError(`${args.uri} does not exist — an --if-match write has nothing to match; re-mint with --create-only for a new file`);
    if (existing.etag !== args.ifMatch) {
      throw new CanaryError(`${args.uri} etag is ${existing.etag ?? "(none)"}, ticket carries --if-match ${args.ifMatch} — the host copy moved since the ticket was minted; re-resolve and re-mint`);
    }
  }
  return { existing };
}

export interface FilesMkdirPlan { existing: ResolvedResource | null }

/** Canary for `files mkdir`: already-a-directory refuses (the host
 *  would no-op succeed; an already-in-state write is not a write
 *  worth a ticket), an existing non-directory refuses naming it. */
export async function planFilesMkdir(client: AhpClient, args: { uri: string }): Promise<FilesMkdirPlan> {
  const existing = await resolveResource(client, args.uri);
  if (existing?.type === "directory") throw new CanaryError(`${args.uri} is already a directory — nothing to create`);
  if (existing) throw new CanaryError(`${args.uri} already exists as a ${existing.type} — refusing to mkdir over it`);
  return { existing };
}

export interface FilesMoveCopyPlan {
  source: ResolvedResource;
  destination: ResolvedResource | null;
}

/** Canary for `files move|copy`: the source must exist; source and
 *  destination must differ; an existing destination under
 *  --fail-if-exists refuses naming what is there (without the
 *  guard the plan records the overwrite so the dry-run rendering
 *  names it — move/copy overwrite by default in the protocol). */
export async function planFilesMoveCopy(
  client: AhpClient,
  args: { operation: "move" | "copy"; source: string; destination: string; failIfExists: boolean },
): Promise<FilesMoveCopyPlan> {
  if (args.source === args.destination) throw new CanaryError(`source and destination are the same URI (${args.source}) — refusing a ${args.operation} onto itself`);
  const source = await resolveResource(client, args.source);
  if (!source) throw new CanaryError(`source ${args.source} does not exist — nothing to ${args.operation}`);
  const destination = await resolveResource(client, args.destination);
  if (destination && args.failIfExists) {
    throw new CanaryError(`destination ${args.destination} already exists (${destination.type}${destination.size !== null ? ` size=${destination.size}` : ""}) — a --fail-if-exists ${args.operation} refuses; re-mint without it if overwriting is deliberate`);
  }
  if (destination && destination.type === "directory" && source.type !== "directory") {
    throw new CanaryError(`destination ${args.destination} is a directory and source ${args.source} is a ${source.type} — refusing to ${args.operation} a ${source.type} over a directory`);
  }
  return { source, destination };
}

export interface FilesDeletePlan {
  target: ResolvedResource;
  /** Direct entries when the target is a directory (the contents
   *  the dry-run names); null for a file/symlink. */
  entries: FileEntry[] | null;
  recursive: boolean;
}

/** Canary for `files delete` — the destructive one. Resolves the
 *  target and, for a directory, lists it: the plan carries the
 *  actual contents so the ticket decision is made from them, not
 *  the path alone. A non-empty directory without `recursive` in
 *  the envelope refuses here, naming the entry count. */
export async function planFilesDelete(
  client: AhpClient,
  args: { uri: string; recursive: boolean },
): Promise<FilesDeletePlan> {
  const target = await resolveResource(client, args.uri);
  if (!target) throw new CanaryError(`${args.uri} does not exist — nothing to delete (an absent resource is a read result, not a deletion)`);
  let entries: FileEntry[] | null = null;
  if (target.type === "directory") {
    entries = await listResources(client, args.uri);
    if (entries.length > 0 && !args.recursive) {
      throw new CanaryError(`${args.uri} is a non-empty directory (${entries.length} direct entries: ${entries.slice(0, 10).map((e) => e.name).join(", ")}${entries.length > 10 ? ", …" : ""}) — refusing without --recursive in the ticket`);
    }
  }
  return { target, entries, recursive: args.recursive };
}

/** The delete dry-run rendering: what will be removed, named.
 *  Names cap at 50; the count is always exact. Direct entries
 *  only — nested contents ride under their directory's name, and
 *  the rendering says so rather than implying a full tree walk. */
export function formatDeletePlan(plan: FilesDeletePlan, uri: string): string[] {
  if (plan.entries === null) {
    return [`delete ${plan.target.type} ${uri}${plan.target.size !== null ? ` size=${plan.target.size}` : ""}`];
  }
  const lines = [`delete directory ${uri} recursive=${plan.recursive} directEntries=${plan.entries.length}`];
  for (const e of plan.entries.slice(0, 50)) lines.push(formatEntry(e));
  if (plan.entries.length > 50) lines.push(`  … and ${plan.entries.length - 50} more direct entries`);
  if (plan.entries.some((e) => e.kind === "directory")) {
    lines.push("  (nested contents under the directories above are removed with them; only direct entries are named)");
  }
  return lines;
}

// ---- dispatches (send + verify by readback) ----
// Caller MUST have added the envelope's target URI(s) to the
// transport gate's resourceUris first. A host refusal (RpcError)
// propagates — host-refused, never retried around.

export async function dispatchFilesWrite(
  client: AhpClient,
  args: { uri: string; data: Buffer; contentSha256: string; createOnly: boolean; ifMatch: string | null },
): Promise<{ verified: boolean; resolved: ResolvedResource | null; readSha256: string | null }> {
  await client.request("resourceWrite", {
    channel: ROOT,
    uri: args.uri,
    data: args.data.toString("base64"),
    encoding: "base64",
    mode: "truncate",
    ...(args.createOnly ? { createOnly: true } : {}),
    ...(args.ifMatch !== null ? { ifMatch: args.ifMatch } : {}),
  } as never);
  const resolved = await resolveResource(client, args.uri);
  if (!resolved || resolved.type !== "file") return { verified: false, resolved, readSha256: null };
  const read = await readResource(client, args.uri);
  return { verified: read.sha256 === args.contentSha256, resolved, readSha256: read.sha256 };
}

export async function dispatchFilesMkdir(
  client: AhpClient,
  args: { uri: string },
): Promise<{ verified: boolean; resolved: ResolvedResource | null }> {
  await client.request("resourceMkdir", { channel: ROOT, uri: args.uri } as never);
  const resolved = await resolveResource(client, args.uri);
  return { verified: resolved?.type === "directory", resolved };
}

export async function dispatchFilesMoveCopy(
  client: AhpClient,
  args: { operation: "move" | "copy"; source: string; destination: string; failIfExists: boolean; plan: FilesMoveCopyPlan },
): Promise<{ verified: boolean; destination: ResolvedResource | null; sourceGone: boolean | null }> {
  await client.request(args.operation === "move" ? "resourceMove" : "resourceCopy", {
    channel: ROOT,
    source: args.source,
    destination: args.destination,
    ...(args.failIfExists ? { failIfExists: true } : {}),
  } as never);
  const destination = await resolveResource(client, args.destination);
  const destOk = destination !== null
    && destination.type === args.plan.source.type
    && (args.plan.source.type !== "file" || destination.size === args.plan.source.size);
  if (args.operation === "copy") return { verified: destOk, destination, sourceGone: null };
  const sourceAfter = await resolveResource(client, args.source);
  return { verified: destOk && sourceAfter === null, destination, sourceGone: sourceAfter === null };
}

export async function dispatchFilesDelete(
  client: AhpClient,
  args: { uri: string; recursive: boolean },
): Promise<{ verified: boolean }> {
  await client.request("resourceDelete", {
    channel: ROOT,
    uri: args.uri,
    ...(args.recursive ? { recursive: true } : {}),
  } as never);
  return { verified: (await resolveResource(client, args.uri)) === null };
}
