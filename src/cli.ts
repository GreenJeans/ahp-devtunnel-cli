#!/usr/bin/env node
/** CLI entry point. Commands, their flags, and usage lines are defined in src/flags.ts (COMMANDS); flags are validated there before dispatch. */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url"; import { basename, join } from "node:path";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import * as AhpTypes from "@microsoft/agent-host-protocol";
import { GitHubDeviceAuth, Secret } from "./github-device-auth.js";
import { DevTunnelsClient, isOnline, type TunnelInfo } from "./devtunnels-client.js";
import { openTunnelTransport } from "./tunnel-transport.js";
import { openDirectTransport } from "./direct-transport.js";
import { assertTokenBinding, isLoopbackLiteral, parseDirectUrl, readTokenBinding, resolveDirectToken, tokenBindingPath, writeTokenBinding, TOKEN_ENV, type DirectTarget, type TokenBindingResult } from "./direct.js";
import type { AhpTransport } from "@microsoft/agent-host-protocol/client";
import { decodeStatus, mapSession, statusBreakdown, statusGlyph, toSessionRecordArgs, type MappedSession } from "./map-session.js";
import type { SessionState } from "@microsoft/agent-host-protocol";
import { collectTurnTexts, enrichSessions, type EnrichmentEntry } from "./enrich.js";
import { flattenCustomizations, formatCustRow, mergeAgentCatalogues } from "./customizations.js";
import { dispatchToggle, mintToggleTicket, planToggle, toggleTicketPreimage, type ToggleTicketEnvelope } from "./toggle.js";
import { buildPublishAction, dispatchPublish, loadBundle, mintPublishTicket, planPublish, publishTicketPreimage, type LoadedBundle, type PublishTicketEnvelope } from "./publish.js";
import { dispatchDispose, mintDisposeTicket, planDispose, disposeTicketPreimage, type DisposeTicketEnvelope } from "./dispose.js";
import { dispatchUnqueue, mintUnqueueTicket, planUnqueue, unqueueTicketPreimage, type PendingKind, type UnqueueTicketEnvelope } from "./unqueue.js";
import { dispatchMarkRead, markReadTicketPreimage, mintMarkReadTicket, planMarkRead, type MarkReadTicketEnvelope } from "./mark-read.js";
import { dispatchDraft, draftTicketPreimage, mintDraftTicket, planDraft, type DraftTicketEnvelope } from "./draft.js";
import { dispatchDisposeChat, disposeChatTicketPreimage, mintDisposeChatTicket, planDisposeChat, type DisposeChatTicketEnvelope } from "./dispose-chat.js";
import { dispatchReorder, mintReorderTicket, planReorder, reorderTicketPreimage, type ReorderTicketEnvelope } from "./reorder.js";
import { fetchConfigCompletions, formatResolution, renderResolution, resolveConfig, type ResolveInput } from "./resolve.js";
import { fetchAutomationRuns, formatAutomationEntry, formatAutomationRun, formatTriggerDefinition, listTriggerDefinitions, subscribeAutomations } from "./automations.js";
import { dispatchFilesDelete, dispatchFilesMkdir, dispatchFilesMoveCopy, dispatchFilesWrite, FILES_READ_SUBCOMMANDS, FILES_WRITE_SUBCOMMANDS, filesTargetUris, filesTicketPreimage, formatDeletePlan, formatEntry, formatResolved, listResources, mintFilesTicket, planFilesDelete, planFilesMkdir, planFilesMoveCopy, planFilesWrite, readResource, resolveResource, watchResource, type FilesOperation, type FilesTicketEnvelope } from "./files.js";
import { RpcError } from "@microsoft/agent-host-protocol/client";
import { buildExport, renderExportMd } from "./export.js";
import { readChangeFile, readChanges } from "./changes.js";
import { loadTokens, saveTokens, freshAccessToken } from "./token-store.js";
import { assertConnected, isDisconnected, setConnected, setDisconnected } from "./connection.js";
import { loadWriteGate, type WriteGate } from "./capability.js";
import { buildSimpleAttachment, CanaryError, dispatchPrompt, GateOpenError, isSendMode, listCustomAgents, observeOwnAborts as observeAbortedGates, planPrompt, recheckGates, SEND_MODES, SEND_TIMING, settledByAbort, sha256Hex, type ModelSelection, type PromptPlan, type SendMode, type SimpleAttachment } from "./prompt.js";
import { sessionReducer } from "@microsoft/agent-host-protocol";
import { subscribeTracker } from "./tracker.js";
import { runEventStream } from "./session-events.js";
import { RegistryAdvancer } from "./registry-advance.js";
import { formatStateRow, nowViewOf, readState, resolveLabel } from "./state-read.js";
import { listSessionPages, orAbort, readEach, readRank, readStopped } from "./session-read.js";
import { fetchPendingGates, fetchSessionTurns, formatTurns } from "./read.js";
import { withSendGate, withSpawnGate, withWriteFlag } from "./gate-files.js";
import { answerTicketPreimage, assertTunnelIdMatch, buildAnswerAction, collectPendingGates, dispatchAnswer, formatGates, mintAnswerTicket, parseAnswerPayload, planAnswer, recheckGate, tunnelHostScope } from "./gates.js";
import { archiveTicketPreimage, dispatchArchive, mintArchiveTicket, planArchive } from "./archive.js";
import { consumeTicket, isTicketConsumed, mintTicket, verifyAndConsumeTicket, verifyTicket } from "./tickets.js";
import { envelopeRevoked, envelopeSpendCount, envelopeStatus, listEnvelopeIds, mintStandingEnvelope, readStandingEnvelope, revokeStandingEnvelope, StandingEnvelopeError } from "./standing-envelope.js";
import { WAIT_TARGETS, waitForGate, waitForSessionStatus, type WaitTarget } from "./wait.js";
import { collectFanout, formatFanout } from "./fanout.js";
import { formatProbeLine } from "./probe.js";
import { COMMAND_GROUPS, COMMANDS, FlagError, validateFlags } from "./flags.js";
import { checkCatalogue, formatHeldRows, hostScopes, type CatalogEntry, type HeldReport } from "./previously-seen.js";
import { resolveStateDir, stateDir, statePath, stateReadPath } from "./state-dir.js";
import { formatRollup, INVALID_RIG, resolveRigs, RIGS_ENV, stateRollup, type StateRollup } from "./health.js";
import { GatewayTimeout } from "./tunnel-gateway.js";
import { classifyError, CliError, closeJsonLines, emitJsonLine, Output, reportError, resetJsonWriter } from "./json-output.js";
import { formatWatchLine, runWatch, type WatchLine } from "./watch.js";
import { DEFAULT_TERM_BYTES, DEFAULT_TERM_LINES, fetchTerminal, isTerminalUri, renderTerminal } from "./terminal.js";
import type { EnrichCounts } from "./enrich.js";
import { LANE_COMMANDS, runLaneCommand } from "./xdev/cli-xdev.js";
import { assertExplicitTarget, assertNotLatched, assertTargetAllowed, assertUnambiguousPick, buildSendTicketEnvelope, canonicalJson, checkHostBoundTicket, declaredHostFor, EnvelopeRefusal, hostBoundPreimage, hostScopeOf, loadTargetPolicy, MUTATING_COMMANDS, promptTicketDomain, sendTicketPreimage, type DeclaredHost, type HostBound, type TargetPolicy, type TargetRef } from "./envelope.js";
import { ActionAttempt, appendActionLog, type ActionResult } from "./action-log.js";
import { canAbortGate, chatLabels, formatOpenGates, gateLabels, gateRefs, guardsMode } from "./gate-guard.js";
import { DisconnectedError } from "./connection.js";
import { CapabilityDeniedError } from "./capability.js";
import { GateFilesError } from "./gate-files.js";
import { appendSpawnLedger, assertArtifactFamily, assertNameFree, buildRecord, buildsDir, deriveAhpdHost, hostClassOf, isoLocal, localHostLabel, localOsClass, parseBuildBlock, readSpawnLedger, recordPathOf, writeBuildRecord, type BuildBlock, type DerivedHost, type LedgerEntry } from "./build-registry.js";
import { acquireLock, assertHeartbeatFree, ATTEND_ACTIONS_FILE, commandShapeOf, EXCLUDED_KINDS, FollowInbox, isHumanTicketed, loadAttendPolicy, readPolicyMarker, resolvePolicyPath, runAttendLoop, subprocessAnswerRunner, type AnswerRunner, type CycleRead, type ObservedGate } from "./attend.js";
import { runRootFollower, type FollowConnection } from "./attend-follow.js";
import { buildCreateSessionParams, labelOfSpec, parseSpawnSpec, workingDirectoriesMismatch, type SpawnSpec } from "./spawn-spec.js";
export { buildCreateSessionParams, labelOfSpec, parseSpawnSpec, type SpawnSpec } from "./spawn-spec.js";
import { composeStatus, formatDwell, loadTracking, mergeEnumeration, observeSession, saveTracking, trackingKey, type ComposedStatus, type EnumeratedSession, type TrackedSession } from "./session-status.js";
import { dispatchResume, mintResumeTicket, planResume, recheckResume, resumeTicketPreimage, type ResumeTicketEnvelope } from "./resume.js";
import { cancelTicketPreimage, dispatchCancel, mintCancelTicket, planCancel, type CancelTicketEnvelope } from "./cancel.js";
import { McpCore } from "./mcp/core.js";
import { McpContext, type HostConfig, type HostConnection } from "./mcp/context.js";
import { buildTools } from "./mcp/tools.js";
import { serveStdio } from "./mcp/stdio.js";

const auth = new GitHubDeviceAuth(); const tunnels = new DevTunnelsClient();
/** Offer the library's current PROTOCOL_VERSION first (AHP issue #756:
 *  SUPPORTED_PROTOCOL_VERSIONS lags at ["1.0.0","0.9.0"], so offering it
 *  verbatim negotiates 1.0.0 and the host never sends post-1.0 actions).
 *  Mirrors the mobile client's protocol-version ordering. After the
 *  library's own list, offer the older tail the reference client offers (0.10.0, 0.8.0,
 *  0.7.0): against the reference host the head of the list always wins, but a host
 *  whose supported set is older (a VS Code standalone host negotiating
 *  an older set) must still find a common version instead of failing
 *  initialize outright. Exported for the pinning test. */
export const PROTOCOL_VERSIONS_OFFERED: readonly string[] = (() => {
  const t = AhpTypes as { SUPPORTED_PROTOCOL_VERSIONS?: readonly string[]; PROTOCOL_VERSION?: string };
  const supported = t.SUPPORTED_PROTOCOL_VERSIONS ?? ["1.0.0", "0.9.0"];
  // ahpc's offered list, newest first (0.10.0 before 0.9.0 — version
  // order, not string order). The library's current version leads;
  // anything the library lists that ahpc's list predates is appended.
  const known = ["1.1.0", "1.0.0", "0.10.0", "0.9.0", "0.8.0", "0.7.0"];
  const out: string[] = [];
  const push = (v: string | undefined) => { if (v && !out.includes(v)) out.push(v); };
  push(t.PROTOCOL_VERSION);
  for (const v of known) push(v);
  for (const v of supported) push(v);
  return out;
})();
const VERSIONS = PROTOCOL_VERSIONS_OFFERED;
/** AHP initialize clientId prefix (a UUID or role suffix is appended). */
const CLIENT_ID_PREFIX = "ahp-devtunnel-cli";

/** Identity sent on initialize so hosts label our sessions correctly.
 * The SDK's initialize() helper drops clientInfo, so we send the raw
 * request. Without this, hosts fall back to a wrong client label
 * (observed: sessions tagged "Ahp-android-client", 2026-12-06). */
const CLIENT_INFO = { name: "ahp-devtunnel-cli", version: "0.15.0", title: "AHP DevTunnel CLI" };
/** The clientId of the most recent initialize on this run's
 *  connection. `publish` needs it: an activeClientSet must name the
 *  connection's own clientId (the host matches them). Set by
 *  initClient, read by cmdPublish inside its withHost callback. */
let currentClientId: string | undefined;
async function initClient(client: AhpClient, role?: string): Promise<unknown> {
  currentClientId = `${CLIENT_ID_PREFIX}-${role ? `${role}-` : ""}${randomUUID()}`;
  return client.request("initialize", {
    channel: "ahp-root://",
    clientId: currentClientId,
    protocolVersions: [...VERSIONS],
    clientInfo: CLIENT_INFO,
    initialSubscriptions: ["ahp-root://"],
  });
}

/** initClient with the clientId captured race-free (serve-mcp holds
 *  several host connections at once; the module-global currentClientId
 *  is one-shot-CLI state). */
async function initClientWithId(client: AhpClient, role: string): Promise<string> {
  const clientId = `${CLIENT_ID_PREFIX}-${role}-${randomUUID()}`;
  await client.request("initialize", {
    channel: "ahp-root://",
    clientId,
    protocolVersions: [...VERSIONS],
    clientInfo: { ...CLIENT_INFO, title: "AHP DevTunnel CLI (serve-mcp)" },
    initialSubscriptions: ["ahp-root://"],
  });
  return clientId;
}

async function cmdAuth(): Promise<void> {
  // Resolve (and create) the state dir before the device flow, so an
  // unwritable location fails before the user approves anything.
  const tokenPath = statePath(".tokens.json");
  const code = await auth.start();
  console.log(`\nGo to ${code.verificationUri} and enter code: ${code.userCode}\nWaiting for approval (expires in ${Math.round(code.expiresInSeconds / 60)} min)…`);
  const result = await auth.poll(code);
  if (result.kind === "success") { await saveTokens(tokenPath, result.token); console.log(`Signed in. Tokens stored in ${tokenPath} (0600).`); }
  else if (result.kind === "expired") { console.error("Device code expired — run auth again."); process.exitCode = 1; }
  else if (result.kind === "denied") { console.error("Sign-in was denied."); process.exitCode = 1; }
  else { console.error(`Sign-in failed: ${result.error}`); process.exitCode = 1; }
}
async function access(): Promise<Secret> { return freshAccessToken(statePath(".tokens.json"), auth); }
/** Kill-switch gate for the commands that open a tunnel transport to an AHP
 *  host. Runs before access() and any Dev Tunnels REST call, so a
 *  disconnected run does zero network I/O: throws DisconnectedError, which
 *  main() reports (one stderr line, or `{error:"disconnected"}` under
 *  --json) with a nonzero exit. auth and hosts are deliberately NOT gated —
 *  auth is GitHub sign-in only, hosts lists tunnels via REST; neither
 *  connects to a host. */
function gateHostCommands(): void { assertConnected(); }
function pick(list: TunnelInfo[], sel?: string): TunnelInfo {
  // Under a target policy the selector was checked before any I/O; here it
  // must also match exactly one tunnel (never the first of several).
  if (activePolicy && sel) assertUnambiguousPick(list, sel);
  const t = sel ? list.find((x) => x.tunnelId === sel || x.name === sel) : list.find(isOnline) ?? list[0];
  if (!t) throw new Error(sel ? `No tunnel matching '${sel}'` : "No agent-host tunnels found");
  return t;
}
/** Per-run envelope state: the target policy loaded by resolveHost (null =
 *  none), and the action-log record for this run (main() resets both). */
let activePolicy: TargetPolicy | null = null;
let attempt: ActionAttempt | undefined;
/** --wire <file> for this run (set in dispatch): every transport opened
 *  below appends its frames, redacted, to the file (src/wire.ts). */
let activeWire: string | undefined;
/** The target a command line names, without I/O; undefined when the
 *  targeting flags are invalid (resolveHost reports that). */
function targetRefOf(rest: string[]): TargetRef | undefined {
  const arg = argOf(rest);
  const url = arg("--url");
  if (url === undefined) return { kind: "tunnel", sel: arg("--tunnel") };
  try { return { kind: "direct", url: parseDirectUrl(url).url }; } catch { return undefined; }
}
/** Host scope of a resolved host (host-bound tickets, action log). */
function scopeOf(host: HostSel): string {
  return host.kind === "direct" ? host.target.url : `tunnel:${host.sel ?? ""}`;
}
const argOf = (rest: string[]) => (name: string): string | undefined => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
/** Usage error: the human text (the human-mode stderr line) stays
 *  stderr-only; the --json error message is the short reason. */
function usageError(humanText: string, reason: string): CliError {
  return new CliError("usage", humanText, { jsonMessage: reason });
}
/** Caller-supplied paths (--text-file, --spec-file, --sessions-file,
 *  --attach-file, --out): a missing file, a directory, or a bad parent path
 *  is the caller's mistake, so it maps to `usage`. Any other errno (EACCES,
 *  EIO, …) propagates unchanged and classifies as host-error. */
const CALLER_PATH_ERRNOS = new Set(["ENOENT", "EISDIR", "ENOTDIR"]);
function callerPathError(e: unknown, flag: string, path: string): unknown {
  const errno = (e as { code?: unknown } | null)?.code;
  if (typeof errno === "string" && CALLER_PATH_ERRNOS.has(errno)) return new CliError("usage", `${flag} ${path}: ${(e as Error).message}`);
  return e;
}
async function readCallerFile(flag: string, path: string): Promise<string> {
  try { return await readFile(path, "utf8"); } catch (e) { throw callerPathError(e, flag, path); }
}
async function writeCallerFile(flag: string, path: string, data: string): Promise<void> {
  try { await writeFile(path, data); } catch (e) { throw callerPathError(e, flag, path); }
}
async function listAllSessions(client: AhpClient): Promise<AhpTypes.SessionSummary[]> {
  const { items, error } = await listSessionPages(client);
  if (error) throw error;
  return items;
}
/** Which host a command talks to: a Dev Tunnel (`--tunnel`, or none =
 *  first online tunnel where the command allows it) or a direct WebSocket
 *  URL (`--url`). Direct mode makes no Dev Tunnels or GitHub call. */
type HostSel = { kind: "tunnel"; sel: string | undefined } | { kind: "direct"; target: DirectTarget; token?: Secret };
/** How a host is named in output. Direct hosts use their normalized URL
 *  (scheme + host + port) for both fields, so --json shapes stay the same. */
type HostLabel = { name: string; tunnelId: string };
const directLabel = (t: DirectTarget): HostLabel => ({ name: t.label, tunnelId: t.label });
/** True when the command line names a target (either mode). */
const hasTarget = (rest: string[]): boolean => rest.includes("--tunnel") || rest.includes("--url");
/** Parse the targeting flags: --tunnel and --url are mutually exclusive;
 *  --token-file only applies with --url. Direct mode validates the URL and
 *  resolves the token (--token-file, then env) here — before any gate file,
 *  token-store read, or network I/O. Tunnel mode does nothing new. */
async function resolveHost(rest: string[]): Promise<HostSel> {
  const arg = argOf(rest);
  const tunnel = arg("--tunnel"), url = arg("--url"), tokenFile = arg("--token-file");
  if (tunnel !== undefined && url !== undefined) throw new CliError("usage", "--tunnel and --url are mutually exclusive: target a Dev Tunnel or a direct host, not both");
  // An empty selector would fall through to the default pick (first online
  // tunnel) and silently target the wrong host: refuse it, before any I/O.
  if (tunnel === "") throw new CliError("usage", "--tunnel requires a non-empty tunnel name or id");
  if (url === undefined && tokenFile !== undefined) throw new CliError("usage", "--token-file applies only with --url (tunnel mode derives its own connect token)");
  const allowMismatch = rest.includes("--allow-host-mismatch");
  if (url === undefined && allowMismatch) throw new CliError("usage", "--allow-host-mismatch applies only with --url (it overrides a direct token file's host binding)");
  const target = url === undefined ? undefined : parseDirectUrl(url);
  // Safety envelope, still before any token load, socket, or API call:
  // mutations need an explicit target; a target policy (if present) must
  // list this one.
  const ref: TargetRef = target ? { kind: "direct", url: target.url } : { kind: "tunnel", sel: tunnel };
  const command = attempt?.command ?? "(command)";
  assertExplicitTarget(command, ref, isMutatingCommand(command, rest));
  activePolicy = loadTargetPolicy(resolveStateDir().dir);
  assertTargetAllowed(activePolicy, ref, command);
  if (!target) return { kind: "tunnel", sel: tunnel };
  // --no-token (assess-and-record): tokenless direct mode
  // is ALLOWED, but only as an explicit opt-in — never as the silent
  // result of a missing token file. Rationale: an absent token is far
  // more often an operator error than an intent to reach a tokenless
  // host, and loopback gateways that DO require a token would
  // otherwise fail later and stranger (a 401 at upgrade) instead of
  // here, by name. With the opt-in, the transport still confines the
  // connection to loopback IP literals (src/direct-transport.ts), so
  // a tokenless connection can never leave this machine — the shape
  // the upstream demo example ships. Combining --no-token with ANY
  // token source is contradictory input and refuses.
  const noToken = rest.includes("--no-token");
  if (url === undefined && noToken) throw new CliError("usage", "--no-token applies only with --url (tunnel mode derives its own connect token)");
  if (noToken && (tokenFile !== undefined || target.queryToken || process.env[TOKEN_ENV] !== undefined)) {
    throw new CliError("usage", "--no-token contradicts another token source (--token-file, a ?tkn= query token, or AHP_DEVTUNNEL_TOKEN) — pass exactly one credential instruction");
  }
  if (noToken) return { kind: "direct", target, token: undefined };
  // A ?tkn= query token and --token-file are two credential sources for
  // one connection: refuse the pair rather than pick one silently.
  if (target.queryToken && tokenFile !== undefined) {
    throw new CliError("usage", "--url carries a ?tkn= token and --token-file was also given — pass exactly one token source (the query token is the standalone host's form; a token file is ours)");
  }
  if (target.queryToken) return { kind: "direct", target, token: target.queryToken };
  const { token, source } = await resolveDirectToken(tokenFile, process.env);
  // A token file's host binding is checked before any socket exists.
  // Env tokens have no file to bind and skip the check (resolveHost is the
  // only --url path; health's rig token resolves separately and runs the
  // same check per rig).
  if (source === "token-file" && tokenFile !== undefined) {
    const check = await assertTokenBinding(tokenFile, target, allowMismatch);
    if (check.override) logHostMismatchOverride(command, target, check, rest);
    if (attempt) attempt.params.tokenBinding = check.status;
  }
  return { kind: "direct", target, token };
}
/** Record an override use in the action log: exactly one standalone
 *  outcome line per run, written at target resolution (the override —
 *  the security-relevant event — is a local, pre-dispatch fact, so its
 *  certainty is "verified" by construction). The run's own attempt lines
 *  (mutations) also carry params.tokenBinding. A write failure warns on
 *  stderr, louder than usual: an unrecorded override must not be silent. */
function logHostMismatchOverride(command: string, target: DirectTarget, check: TokenBindingResult, rest: string[]): void {
  const err = appendActionLog(stateDir(), {
    ts: new Date().toISOString(), command, host: target.url,
    session: argOf(rest)("--session") ?? null, ticket: null,
    params: { allowHostMismatch: true, tokenBinding: check.status, ...(check.bound !== undefined ? { boundTo: check.bound } : {}) },
    result: "ok", certainty: "verified", phase: "outcome", attempt: randomUUID(),
  });
  if (err !== undefined) console.error(`WARNING: --allow-host-mismatch override for ${target.label} could NOT be recorded in the action log (${err}) — the connection proceeds, but the override is unlogged`);
}
/** bind-token: the explicit operator action that creates (or replaces) a
 *  direct token file's host binding. Local file I/O only — no target
 *  policy, no gate files, no network. The token file must exist and hold
 *  a well-formed token (resolveDirectToken validates; the value is never
 *  printed). Re-binding to a different origin requires
 *  --allow-host-mismatch, the same override as a mismatched connect. */
async function cmdBindToken(rest: string[], out: Output): Promise<void> {
  const arg = argOf(rest);
  const url = arg("--url"), tokenFile = arg("--token-file");
  if (url === undefined) throw new CliError("usage", "bind-token requires --url <ws(s)://host:port> — the host origin to bind the token file to");
  if (tokenFile === undefined) throw new CliError("usage", `bind-token requires --token-file <path> — env ${TOKEN_ENV} tokens have no file to bind`);
  const target = parseDirectUrl(url);
  await resolveDirectToken(tokenFile);
  const existing = await readTokenBinding(tokenFile);
  const allowMismatch = rest.includes("--allow-host-mismatch");
  if (existing === target.label) {
    out.line(`${tokenFile} is already bound to ${target.label} (${tokenBindingPath(tokenFile)}) — nothing changed.`);
    out.result({ tokenFile, bindingFile: tokenBindingPath(tokenFile), boundTo: target.label, previous: existing, changed: false });
    return;
  }
  if (existing !== undefined && !allowMismatch) {
    throw new CliError("usage", `${tokenFile} is already bound to ${existing} — re-binding to ${target.label} requires --allow-host-mismatch`);
  }
  writeTokenBinding(tokenFile, target);
  out.line(existing !== undefined
    ? `Re-bound ${tokenFile} from ${existing} to ${target.label} (${tokenBindingPath(tokenFile)}). Direct uses of this token file now refuse any other host origin without --allow-host-mismatch.`
    : `Bound ${tokenFile} to ${target.label} (${tokenBindingPath(tokenFile)}). Direct uses of this token file now refuse any other host origin without --allow-host-mismatch.`);
  out.result({ tokenFile, bindingFile: tokenBindingPath(tokenFile), boundTo: target.label, previous: existing ?? null, changed: true });
}
/** Parse an --expires-in duration: a number with an optional s/m/h/d
 *  suffix (a bare number is hours). */
function parseDurationMs(flag: string, s: string): number {
  const m = /^(\d+(?:\.\d+)?)([smhd])?$/.exec(s.trim());
  if (!m) throw new CliError("usage", `${flag} must be a duration like 30m, 12h, 2d (got ${JSON.stringify(s)})`);
  const mult = ({ s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const)[(m[2] ?? "h") as "s" | "m" | "h" | "d"];
  return Number(m[1]) * mult;
}
/** envelope: the operator-side issuer/inspector for standing
 *  envelopes (Cluster H slice 2; src/standing-envelope.ts). State-dir
 *  only — no network, no gate files, no latch (the bind-token shape):
 *  mint IS the approval act, so there is no --dry-run. The MCP server
 *  only ever checks and spends what this command issues. */
async function cmdEnvelope(rest: string[], out: Output): Promise<void> {
  const [sub] = positionalsOf("envelope", rest);
  const arg = argOf(rest);
  const dir = resolveStateDir().dir;
  const usage = `Usage: ${COMMANDS["envelope"].usage}`;
  const csv = (v: string | undefined): string[] => (v === undefined ? [] : v.split(",").map((x) => x.trim()).filter(Boolean));
  if (sub === "mint") {
    const seat = arg("--seat");
    if (!seat) throw usageError(usage, "envelope mint requires --seat <seat> (the seat the envelope is minted for)");
    if (!hasTarget(rest) || (rest.includes("--tunnel") && rest.includes("--url"))) {
      throw usageError(usage, "envelope mint requires exactly one host target (--tunnel <name|id> or --url <ws(s)://host:port>) — an envelope covers exactly one host");
    }
    const ref = targetRefOf(rest);
    if (ref === undefined) throw usageError(usage, "envelope mint: the --url value is not a valid direct host URL");
    const hostScope = hostScopeOf(ref);
    if (hostScope === null) throw usageError(usage, "envelope mint requires a named host target (--tunnel <name|id> or --url <ws(s)://host:port>)");
    // A target policy in force must list this host, as for any mutation.
    assertTargetAllowed(loadTargetPolicy(dir), ref, "envelope mint");
    const budgetRaw = arg("--budget");
    const budget = budgetRaw === undefined ? undefined : Number(budgetRaw);
    if (budgetRaw !== undefined && (!Number.isSafeInteger(budget) || (budget as number) < 1)) {
      throw usageError(usage, `envelope mint: --budget must be a positive integer (got ${JSON.stringify(budgetRaw)})`);
    }
    const expiresRaw = arg("--expires-in");
    const stored = mintStandingEnvelope(dir, {
      seat, hostScope,
      actions: csv(arg("--actions")), uriAllowlist: csv(arg("--uri")),
      ...(budget !== undefined ? { budget } : {}),
      ...(expiresRaw !== undefined ? { expiresInMs: parseDurationMs("--expires-in", expiresRaw) } : {}),
    });
    out.line(`Standing envelope minted: ${stored.id}`);
    out.line(`  seat: ${stored.seat}   host: ${stored.hostScope}`);
    out.line(`  actions: ${stored.actions.join(", ")}`);
    if (stored.uriAllowlist.length) out.line(`  uri allowlist: ${stored.uriAllowlist.join(", ")}`);
    out.line(`  budget: ${stored.budget} actions   expires: ${new Date(stored.expiresAtMs).toISOString()}`);
    out.line("  Present the id as the `envelope` argument on covered serve-mcp tools. Revoke with: envelope revoke --id " + stored.id);
    out.result({ id: stored.id, seat: stored.seat, hostScope: stored.hostScope, actions: stored.actions, uriAllowlist: stored.uriAllowlist, budget: stored.budget, issuedAtMs: stored.issuedAtMs, expiresAtMs: stored.expiresAtMs });
    return;
  }
  if (sub === "show") {
    const only = arg("--id");
    const ids = only !== undefined ? [only] : listEnvelopeIds(dir);
    if (ids.length === 0) { out.line("No standing envelopes in this state dir."); out.result({ envelopes: [] }); return; }
    const rows: Record<string, unknown>[] = [];
    for (const id of ids) {
      try {
        const m = readStandingEnvelope(dir, id);
        const spent = envelopeSpendCount(dir, id);
        const status = envelopeStatus(dir, m);
        rows.push({ id, seat: m.seat, hostScope: m.hostScope, actions: m.actions, uriAllowlist: m.uriAllowlist, budget: m.budget, spent, remaining: m.budget - spent, status, expiresAtMs: m.expiresAtMs });
        out.line(`${id}  [${status}]  seat ${m.seat}  host ${m.hostScope}  spent ${spent}/${m.budget}  expires ${new Date(m.expiresAtMs).toISOString()}`);
        out.line(`    actions: ${m.actions.join(", ")}${m.uriAllowlist.length ? `   uri: ${m.uriAllowlist.join(", ")}` : ""}`);
      } catch (e) {
        if (!(e instanceof StandingEnvelopeError)) throw e;
        rows.push({ id, error: e.message });
        out.line(`${id}  [unreadable]  ${e.message}`);
      }
    }
    out.result({ envelopes: rows });
    return;
  }
  if (sub === "revoke") {
    const id = arg("--id");
    if (id === undefined) throw usageError(usage, "envelope revoke requires --id <envelope id>");
    try { readStandingEnvelope(dir, id); }
    catch (e) {
      if (e instanceof StandingEnvelopeError) throw usageError(usage, `envelope revoke: ${e.message}`);
      throw e;
    }
    const already = envelopeRevoked(dir, id);
    revokeStandingEnvelope(dir, id);
    out.line(already ? `Standing envelope ${id} was already revoked — nothing changed.` : `Standing envelope ${id} revoked. It authorizes nothing further; servers refuse it on the next call.`);
    out.result({ id, revoked: true, alreadyRevoked: already });
    return;
  }
  throw usageError(usage, "envelope requires a subcommand: mint | show | revoke");
}
/** Initialize over an open transport, run fn, always shut down.
 *  `initTimeoutMs` bounds the initialize round-trip (timeout error). */
async function runClient<T>(transport: AhpTransport, fn: (client: AhpClient, init: unknown) => Promise<T>, initTimeoutMs?: number, signal?: AbortSignal): Promise<T> {
  const client = new AhpClient(transport);
  let timer: NodeJS.Timeout | undefined;
  try {
    client.connect();
    cutOnAbort(client, transport, signal);
    const initP = initClient(client);
    const init = initTimeoutMs === undefined ? await initP
      : await Promise.race([initP, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new GatewayTimeout("initialize")), initTimeoutMs); })]);
    return await fn(client, init);
  } finally { clearTimeout(timer); await client.shutdown().catch(() => {}); }
}
/** Open a direct transport (kill-switch checked inside) and run fn. */
async function withDirect<T>(host: Extract<HostSel, { kind: "direct" }>, gate: WriteGate | undefined, fn: (client: AhpClient, init: unknown) => Promise<T>, signal?: AbortSignal): Promise<T> {
  return runClient(await openDirectTransport(host.target, { token: host.token, writeGate: gate, wireFile: activeWire, signal }), fn, undefined, signal);
}
/** Cancel a read: once `signal` aborts, every request still waiting on this
 *  connection rejects and the socket is dropped. The protocol has no
 *  "cancel request"; closing the connection is how a reader says it. */
function cutOnAbort(client: AhpClient, transport: AhpTransport, signal: AbortSignal | undefined): void {
  const cut = () => { void client.shutdown().catch(() => {}); (transport as { terminate?: () => void }).terminate?.(); };
  if (signal?.aborted) cut(); else signal?.addEventListener("abort", cut, { once: true });
}
/** Resolve one online tunnel (or the direct host), open a transport (with
 *  the given writeGate, if any), initialize, run fn, always shut down.
 *  Offline tunnel → host-error. `afterPick` (tunnel mode only) runs on the
 *  picked tunnel before its connect target is resolved or any socket
 *  opens; a throw there aborts without contacting the host. `signal`
 *  cancels the run at any step (cutOnAbort). */
async function withHost<T>(host: HostSel, gate: WriteGate | undefined, fn: (client: AhpClient, label: HostLabel) => Promise<T>, afterPick?: (tunnel: TunnelInfo) => void, signal?: AbortSignal): Promise<T> {
  if (host.kind === "direct") return withDirect(host, gate, (client) => fn(client, directLabel(host.target)), signal);
  const sel = host.sel;
  const token = await orAbort(access(), signal);
  const list = await orAbort(tunnels.listAgentHostTunnels(token), signal);
  const tunnel = pick(list, sel);
  afterPick?.(tunnel);
  if (!isOnline(tunnel)) throw new CliError("host-error", `tunnel offline: ${tunnel.name}`);
  const target = await orAbort(tunnels.resolveConnectTarget(token, tunnel), signal);
  const { transport } = await orAbort(openTunnelTransport(target, { writeGate: gate, wireFile: activeWire, signal }), signal);
  const client = new AhpClient(transport);
  try {
    client.connect();
    cutOnAbort(client, transport, signal);
    await initClient(client);
    return await fn(client, tunnel);
  } finally { await client.shutdown().catch(() => {}); }
}
/** attend --follow (B1b): open ONE long-lived, initialized connection with
 *  the root channel subscribed (clientId role `attend-follow`), for
 *  src/attend-follow.ts. READ tier: no write gate. The caller closes it. */
async function openFollowConnection(host: HostSel, role = "attend-follow"): Promise<FollowConnection> {
  let transport: AhpTransport;
  if (host.kind === "direct") transport = await openDirectTransport(host.target, { token: host.token, wireFile: activeWire });
  else {
    const token = await access();
    const tunnel = pick(await tunnels.listAgentHostTunnels(token), host.sel);
    if (!isOnline(tunnel)) throw new CliError("host-error", `tunnel offline: ${tunnel.name}`);
    transport = (await openTunnelTransport(await tunnels.resolveConnectTarget(token, tunnel), { wireFile: activeWire })).transport;
  }
  const client = new AhpClient(transport);
  const close = async () => { await client.shutdown().catch(() => {}); };
  try {
    client.connect();
    await initClient(client, role);
    return { client, close };
  } catch (e) { await close(); throw e; }
}
async function fetchSessions(host: HostSel): Promise<{ tunnel: HostLabel; sessions: MappedSession[]; protocolVersion: string | undefined }> {
  if (host.kind === "direct") {
    const label = directLabel(host.target);
    return withDirect(host, undefined, async (client, init) => {
      const items = await listAllSessions(client);
      return { tunnel: label, sessions: items.map((s) => mapSession(label, s)), protocolVersion: (init as { protocolVersion?: string } | undefined)?.protocolVersion };
    });
  }
  const token = await access();
  const tunnel = pick(await tunnels.listAgentHostTunnels(token), host.sel);
  return { tunnel, ...await tunnelSessions(token, tunnel) };
}
/** Sessions on one already-listed tunnel (no second list call). */
async function tunnelSessions(token: Secret, tunnel: TunnelInfo): Promise<{ sessions: MappedSession[]; protocolVersion: string | undefined }> {
  const target = await tunnels.resolveConnectTarget(token, tunnel); // fresh connect token per connect
  const { transport } = await openTunnelTransport(target, { wireFile: activeWire });
  const client = new AhpClient(transport);
  try {
    client.connect();
    const init = await initClient(client);
    const protocolVersion = (init as { protocolVersion?: string } | undefined)?.protocolVersion;
    const items = await listAllSessions(client);
    return { sessions: items.map((s) => mapSession({ tunnelId: tunnel.tunnelId, name: tunnel.name }, s)), protocolVersion };
  } finally { await client.shutdown().catch(() => {}); }
}
/** probe/sync JSON summary (same facts as formatProbeLine). */
function probeSummary(tunnel: HostLabel, sessions: MappedSession[], protocolVersion: string | undefined) {
  return { host: tunnel.name, tunnelId: tunnel.tunnelId, protocolVersion: protocolVersion ?? null, sessionCount: sessions.length, breakdown: statusBreakdown(sessions), archived: sessions.filter((s) => s.isArchived).length };
}
async function cmdProbeSync(cmd: "probe" | "sync", rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const { tunnel, sessions, protocolVersion } = await fetchSessions(await resolveHost(rest));
  out.line(formatProbeLine(tunnel, sessions, protocolVersion));
  if (cmd === "probe") { out.result(probeSummary(tunnel, sessions, protocolVersion)); return; }
  if (!rest.includes("--dry-run")) throw usageError("sync currently supports --dry-run only (no artifact calls yet)", "sync currently supports --dry-run only (no artifact calls yet)");
  const mapped = sessions.map((s) => ({ externalKey: s.externalKey, isArchived: s.isArchived, sessionRecord: toSessionRecordArgs(s, null) }));
  if (out.json) out.result({ ...probeSummary(tunnel, sessions, protocolVersion), dryRun: true, sessions: mapped });
  else console.log(JSON.stringify(mapped, null, 2));
}
async function cmdHosts(out: Output): Promise<void> {
  const list = await tunnels.listAgentHostTunnels(await access());
  if (!list.length) out.line("No agent-host tunnels (protocol >= 5) found.");
  for (const t of list) out.line(`${isOnline(t) ? "online " : "offline"}  ${t.name}  id=${t.tunnelId} cluster=${t.clusterId} protocolv${t.protocolVersion} connections=${t.hostConnectionCount}`);
  out.result({ tunnels: list.map((t) => ({ name: t.name, tunnelId: t.tunnelId, clusterId: t.clusterId, online: isOnline(t), protocolVersion: t.protocolVersion, hostConnectionCount: t.hostConnectionCount, ports: t.ports })) });
}
/** Enrich every unarchived session on each online tunnel (or one selected
 *  tunnel) with chat/changeset content signals and write
 *  captures/enrichment.json, keyed by the stable external key. Prints
 *  per-host counts only — never turn content. */
async function cmdEnrich(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionsFile = arg("--sessions-file"), outFile = arg("--out");
  // The sessions file is caller input: read and parse it BEFORE the
  // host is resolved, so a bad file is a usage error ahead of any
  // token load, sign-in read, or host work — not discovered after.
  let onlyExternalKeys: Set<string> | undefined;
  if (sessionsFile) {
    const sessionsText = await readCallerFile("--sessions-file", sessionsFile);
    let rows: unknown;
    try { rows = JSON.parse(sessionsText); } catch { throw new CliError("usage", `sessions file is not valid JSON: ${sessionsFile}`); }
    if (!Array.isArray(rows)) throw new CliError("usage", `sessions file must be a JSON array: ${sessionsFile}`);
    onlyExternalKeys = new Set((rows as ({ externalKey?: unknown } | null)[]).map((r) => r?.externalKey).filter((k): k is string => typeof k === "string" && !!k));
    if (!onlyExternalKeys.size) throw usageError(`no externalKeys in ${sessionsFile}`, `no externalKeys in ${sessionsFile}`);
    out.line(`targeted enrich: ${onlyExternalKeys.size} sessions from ${sessionsFile}`);
  }
  const host = await resolveHost(rest);
  let token: Secret | undefined; let targets: TunnelInfo[] = [];
  if (host.kind === "tunnel") {
    token = await access();
    const list = await tunnels.listAgentHostTunnels(token);
    targets = host.sel ? [pick(list, host.sel)] : list.filter(isOnline);
  }
  const record: Record<string, EnrichmentEntry> = {};
  const hosts: Array<{ host: string; tunnelId: string; online: boolean } & Partial<EnrichCounts>> = [];
  const enrichOne = async (client: AhpClient, tunnel: HostLabel): Promise<void> => {
    const items = await listAllSessions(client);
    const { record: hostRecord, counts } = await enrichSessions(client, { tunnelId: tunnel.tunnelId, name: tunnel.name }, items, { onlyExternalKeys });
    Object.assign(record, hostRecord);
    hosts.push({ host: tunnel.name, tunnelId: tunnel.tunnelId, online: true, ...counts });
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) — ${counts.enriched} sessions enriched: ${counts.openQuestions} open questions, ${counts.withPrLinks} with PRs/work items, ${counts.withUnaddressed} with unaddressed items${counts.failed ? `, ${counts.failed} summary-only (enrichment failed)` : ""}`);
  };
  if (host.kind === "direct") await withDirect(host, undefined, (client) => enrichOne(client, directLabel(host.target)));
  for (const tunnel of targets) {
    if (!isOnline(tunnel)) { out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) — offline, skipped`); hosts.push({ host: tunnel.name, tunnelId: tunnel.tunnelId, online: false }); continue; }
    const target = await tunnels.resolveConnectTarget(token!, tunnel); // fresh connect token per connect
    const { transport } = await openTunnelTransport(target, { wireFile: activeWire });
    const client = new AhpClient(transport);
    try {
      client.connect();
      await initClient(client);
      await enrichOne(client, tunnel);
    } finally { await client.shutdown().catch(() => {}); }
  }
  const dir = join(stateDir(), "captures");
  await mkdir(dir, { recursive: true });
  const outPath = outFile ?? join(dir, "enrichment.json");
  const enrichJson = JSON.stringify(record, null, 2) + "\n";
  if (outFile) await writeCallerFile("--out", outFile, enrichJson); // caller path: bad path = usage
  else await writeFile(outPath, enrichJson); // state dir: errors stay host-error
  out.line(`${outPath}: ${Object.keys(record).length} sessions total`);
  out.result({ ...(sessionsFile ? { targeted: { sessionsFile, sessions: onlyExternalKeys?.size ?? 0 } } : {}), hosts, out: outPath, total: Object.keys(record).length });
}
/** Full-turn read (READ tier): print or save a session's complete turn
 *  texts for grading. --turns N keeps only the last N. Default output is
 *  stdout; --out writes to a file (caller owns retention: grade, delete).
 *  --json: the turns as JSON on stdout (or, with --out, a summary — the
 *  file still gets the rendered text). */
async function cmdRead(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), outFile = arg("--out");
  const turnsArg = arg("--turns");
  const lastN = turnsArg !== undefined ? Number.parseInt(turnsArg, 10) : undefined;
  if (!hasTarget(rest) || !sessionUri || (turnsArg !== undefined && (!Number.isInteger(lastN) || (lastN as number) < 1))) {
    throw usageError("Usage: ahp-devtunnel-cli read (--tunnel <name|id> | --url <ws(s)://host:port>) --session <ahp-session:/…> [--turns <n>] [--out <path>]", "read requires --tunnel or --url, and --session; --turns must be a positive integer");
  }
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client) => {
    const read = await fetchSessionTurns(client, sessionUri);
    const rendered = formatTurns(read, lastN);
    const shown = lastN !== undefined && lastN > 0 ? read.turns.slice(-lastN) : read.turns;
    const full = rest.includes("--full");
    const summary = { session: read.sessionUri, title: read.title, chat: read.chatUri, totalTurns: read.turns.length, renderedTurns: shown.length, customizations: read.customizations, mcpServers: read.mcpServers, ...(full ? { config: read.config } : {}) };
    if (full && !out.json) out.line(read.config
      ? `config: values=[${Object.keys(read.config.values).sort().join(", ") || "none"}] schema=[${read.config.schemaKeys.join(", ") || "none"}]`
      : "config: (host reported none)");
    if (outFile) {
      await writeCallerFile("--out", outFile, rendered);
      out.line(`${outFile}: ${read.turns.length} turns total, ${lastN ?? read.turns.length} rendered`);
      out.result({ ...summary, out: outFile });
    } else if (out.json) {
      out.err(`session: ${read.sessionUri} — ${read.turns.length} turns total, ${shown.length} in JSON`);
      out.result({ ...summary, turns: shown });
    } else console.log(rendered);
  });
}
/** Anchor → children → PRs tree (READ tier). Children are found from the
 *  anchor's transcript (spawn tool results carry child URIs; the host
 *  records no parent pointer on children — see src/fanout.ts). */
async function cmdFanout(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const anchorUri = arg("--anchor");
  if (!hasTarget(rest) || !anchorUri) {
    throw usageError("Usage: ahp-devtunnel-cli fanout (--tunnel <name|id> | --url <ws(s)://host:port>) --anchor <ahp-session:/…> [--json]", "fanout requires --tunnel or --url, and --anchor");
  }
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client) => {
    const items = await listAllSessions(client);
    const tree = await collectFanout(client, anchorUri, items);
    out.line(formatFanout(tree));
    out.result(tree);
  });
}
/** Action-log params for prompt/send: the run's parameters, recorded for
 *  the operator's review (never the text, the attachment body, or a
 *  token). Send's keyed ticket covers mode/model/agent/attachment hash;
 *  prompt's covers the text only. */
function sendParams(rest: string[], mode: SendMode, model: ModelSelection | undefined, attachSha: string | undefined): Record<string, string | null> {
  const arg = argOf(rest);
  const effort = model?.config?.reasoningEffort;
  return { mode, model: model?.id ?? null, effort: typeof effort === "string" ? effort : null, agent: loadAgentArg(rest) ?? null, expectTitle: arg("--expect-title") ?? null, attachSha256: attachSha ?? null };
}
/** Host-bound ticket (send/spawn/spawn-send): verify --confirm-sha256 as
 *  a keyed ticket over the host-bound preimage (required live under a
 *  target policy), record it for the action log, and on --dry-run mint
 *  and print a fresh one before connecting. Returns the JSON facts
 *  dry-run results carry. Live verification consumes the ticket, unless
 *  the caller defers consumption (`consume: false` — send consumes its
 *  host-bound ticket together with the primary ticket, after the plan). */
function hostBoundTicket(out: Output, rest: string[], host: HostSel, b: HostBound, dryRun: boolean, opts: { consume?: boolean } = {}): { hostScope: string; confirmSha256: string } {
  const hostScope = scopeOf(host);
  const dir = stateDir();
  const preimage = hostBoundPreimage(hostScope, b);
  const confirm = argOf(rest)("--confirm-sha256");
  checkHostBoundTicket({
    command: b.command, policy: activePolicy, confirm, dryRun,
    verify: (c) => verifyTicket(dir, c, "host-bound", preimage, { what: "host-bound ticket" }),
  });
  if (confirm !== undefined && attempt) attempt.ticket = confirm;
  if (confirm !== undefined && !dryRun && opts.consume !== false) consumeTicket(dir, confirm);
  if (dryRun) {
    const minted = mintTicket(dir, "host-bound", preimage);
    out.line(`host-bound ticket: hostScope=${hostScope} confirmSha256=${minted}`);
    return { hostScope, confirmSha256: minted };
  }
  return { hostScope, confirmSha256: confirm ?? "" };
}
/** Recheck a deferred host-bound confirm immediately before the primary
 *  ticket is consumed: the confirm was verified earlier (pre-socket for
 *  spawn/spawn-send; before the plan for send) but is consumed only
 *  after the primary, so a confirm spent in between — the pair replayed
 *  by another run — would otherwise surface only after the primary was
 *  already burned, stranding a fresh primary on a dead pair. Refusing
 *  here burns neither ticket. */
function assertConfirmUnspent(dir: string, confirm: string): void {
  if (isTicketConsumed(dir, confirm)) {
    throw new CliError("sha-mismatch", "host-bound ticket: ticket already used — tickets are single-use; re-mint with --dry-run — aborting before the primary ticket is consumed, nothing sent");
  }
}
/** Optional document attachment for prompt/send: --attach-file <path> with
 *  --attach-sha256 <hex> (both or neither; live sends verify the hash,
 *  dry-run prints it). The file text rides as a simple attachment's
 *  modelRepresentation. Returns undefined when not attaching; throws
 *  CliError with a user-facing message on misuse/mismatch. */
async function loadAttachment(rest: string[], live: boolean): Promise<{ attachment: SimpleAttachment; attachSha: string } | undefined> {
  const arg = argOf(rest);
  const attachFile = arg("--attach-file"), attachShaArg = arg("--attach-sha256");
  if ((attachFile === undefined) !== (attachShaArg === undefined)) throw new CliError("usage", "--attach-file and --attach-sha256 must be given together");
  if (!attachFile || !attachShaArg) return undefined;
  const attachText = await readCallerFile("--attach-file", attachFile);
  const attachSha = sha256Hex(attachText);
  if (live && attachShaArg !== attachSha) throw new CliError("sha-mismatch", `attachment sha256 mismatch: ticket ${attachShaArg} vs file ${attachSha} — aborting, nothing sent`);
  return { attachment: buildSimpleAttachment(basename(attachFile), attachText), attachSha };
}

/** Tier 3 direct-drive: send one exact-text prompt to one allowlisted
 *  session. --dry-run resolves + canaries + prints the envelope and mints
 *  the ticket, sends nothing. Live requires --confirm-sha256 carrying a
 *  keyed ticket over the exact text and whether --abort-gate was given
 *  (src/tickets.ts), the .write-enabled flag, and the session URI in .write-sessions. Prints hashes/counts
 *  only, never the text. */
async function cmdPrompt(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), textFile = arg("--text-file");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256"), expectTitle = arg("--expect-title");
  if (!hasTarget(rest) || !sessionUri || !textFile || (dryRun === (confirmSha !== undefined))) {
    throw usageError("Usage: ahp-devtunnel-cli prompt (--tunnel <name|id> | --url <ws(s)://host:port>) --session <ahp-session:/…> --text-file <path> (--dry-run | --confirm-sha256 <ticket>) [--expect-title <title>] [--mode immediate|queue|steer|stop-and-send] [--abort-gate]", "prompt requires --tunnel or --url, --session, --text-file and exactly one of --dry-run / --confirm-sha256");
  }
  // prompt's ticket covers the text only; under a target policy every live
  // mutation must carry a host-bound ticket, which send has. Checked before
  // the host is resolved (no token read).
  if (!dryRun && loadTargetPolicy(resolveStateDir().dir)) throw new EnvelopeRefusal("usage", "prompt: a target policy is in force — prompt carries no host-bound ticket; use send with --confirm-sha256 (dry-run prints it)");
  const host = await resolveHost(rest);
  const mode = parseModeArg(rest);
  if (mode instanceof Error) throw new CliError("usage", mode.message);
  const abortGate = parseAbortGate(rest, mode);
  const connectorDir = stateDir();
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  const text = await readCallerFile("--text-file", textFile);
  const textSha = sha256Hex(text);
  // A guarded mode can still be refused by the gate guard, which reads the
  // host: check the ticket now, consume it once the plan has passed. Queue
  // is never guarded and consumes here.
  const deferConsume = guardsMode(mode);
  const ticketDomain = promptTicketDomain(abortGate);
  if (!dryRun && confirmSha !== undefined) {
    if (!deferConsume) verifyAndConsumeTicket(connectorDir, confirmSha, ticketDomain, text, { what: "prompt ticket" });
    else {
      verifyTicket(connectorDir, confirmSha, ticketDomain, text, { what: "prompt ticket" });
      if (isTicketConsumed(connectorDir, confirmSha)) throw new CliError("sha-mismatch", "ticket already used — tickets are single-use; re-mint with --dry-run — aborting, nothing sent");
    }
  }
  const ticketGate = (): { ticket?: string } => {
    if (!dryRun && deferConsume && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, ticketDomain, text, { what: "prompt ticket" });
    return {};
  };
  const loaded = await loadAttachment(rest, !dryRun);
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.params = sendParams(rest, mode, loadModelSelection(rest), loaded?.attachSha); }
  const result = await runPromptFlow(out, { host, sessionUri, text, textSha, expectTitle, dryRun, gate, attachments: loaded ? [loaded.attachment] : undefined, attachSha: loaded?.attachSha, model: loadModelSelection(rest), agent: loadAgentArg(rest), mode, abortGate, ticketGate });
  if (dryRun) {
    const ticket = mintTicket(connectorDir, ticketDomain, text);
    out.line(`ticket: ${ticket}`);
    out.result({ ...result, ticket });
  } else out.result(result);
}
/** Parse --mode immediate|queue|steer|stop-and-send (default immediate).
 *  Invalid values are an error (never silently fall back to immediate).
 *  The mode is part of the approved ticket surface and is printed in the
 *  dry-run envelope; stop-and-send cancels the session's running turn. */
function parseModeArg(rest: string[]): SendMode | Error {
  if (!rest.includes("--mode")) return "immediate";
  const v = rest[rest.indexOf("--mode") + 1];
  if (isSendMode(v)) return v;
  return new Error(`invalid --mode: ${v ?? "(missing)"} (expected ${SEND_MODES.join("|")})`);
}
/** --abort-gate: proceed over an open gate, aborting it. Only steer and
 *  stop-and-send can, so on any other mode it is an error rather than a
 *  flag that quietly does nothing (`steer` itself defaults to queue). */
function parseAbortGate(rest: string[], mode: SendMode): boolean {
  if (!rest.includes("--abort-gate")) return false;
  if (!canAbortGate(mode)) throw new CliError("usage", `--abort-gate applies to --mode steer or stop-and-send only; this run is --mode ${mode}, which ${mode === "queue" ? "never aborts a gate" : "never proceeds over a running turn"} — aborting, nothing sent`);
  return true;
}
/** Archive (or --unarchive) one existing session. Ticket hash =
 *  sha256("<archive|unarchive>\n<sessionUri>"). --dry-run resolves +
 *  canaries + prints the envelope, sends nothing. Live requires
 *  --confirm-sha256 matching the ticket, the .write-enabled flag, and the
 *  session URI in .write-sessions. Canary aborts if the session is already
 *  in the target state. Verified by reading the IsArchived flag back; a
 *  verify timeout is outcome UNKNOWN — never retried. */
async function cmdArchive(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256"), expectTitle = arg("--expect-title");
  const isArchived = !rest.includes("--unarchive");
  if (!hasTarget(rest) || !sessionUri || (dryRun === (confirmSha !== undefined))) {
    throw usageError("Usage: ahp-devtunnel-cli archive (--tunnel <name|id> | --url <ws(s)://host:port>) --session <ahp-session:/…> [--unarchive] (--dry-run | --confirm-sha256 <ticket>) [--expect-title <title>]", "archive requires --tunnel or --url, --session and exactly one of --dry-run / --confirm-sha256");
  }
  const host = await resolveHost(rest);
  const direction = isArchived ? "archive" : "unarchive";
  // Under a target policy the archive ticket is host-bound (a keyed
  // ticket over "<hostScope>\n<archive|unarchive>\n<sessionUri>");
  // otherwise a keyed ticket over the plain archive preimage. --dry-run
  // mints and prints whichever ticket is in force.
  const hostScope = activePolicy ? scopeOf(host) : undefined;
  const connectorDir = stateDir();
  const ticketDomain = hostScope !== undefined ? "host-bound" : "archive";
  const ticketPreimage = hostScope !== undefined ? hostBoundPreimage(hostScope, { command: direction, sessionUri }) : archiveTicketPreimage(sessionUri, isArchived);
  const mintedTicket = dryRun ? mintTicket(connectorDir, ticketDomain, ticketPreimage) : undefined;
  if (hostScope !== undefined && dryRun) out.line(`host-bound ticket: hostScope=${hostScope} ticketSha256=${mintedTicket}`);
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.params = { archived: isArchived, expectTitle: expectTitle ?? null }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, ticketDomain, ticketPreimage, { what: "archive ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planArchive(client, { sessionUri, isArchived, expectTitle });
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} title=${JSON.stringify(planned.plan.title)} direction=${direction} ticketSha256=${ticketSha}`);
    const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, title: planned.plan.title, direction, ticketSha256: ticketSha, ...(hostScope !== undefined ? { hostScope } : {}) };
    if (dryRun) {
      const envelope = { channel: planned.plan.sessionUri, action: planned.plan.action };
      if (!out.json) { console.log(JSON.stringify(envelope, null, 2)); console.log("dry-run: nothing dispatched"); }
      else out.err("dry-run: nothing dispatched");
      await planned.tracker.close();
      out.result({ ...head, envelope });
      return;
    }
    gate.channels.add(planned.plan.sessionUri); // canary passed: allow exactly this session, this connection
    attempt?.intent();
    const result = await dispatchArchive(client, planned, 15000, currentClientId);
    if (result.verified) attempt?.verified();
    out.line(`dispatched ${direction} clientSeq=${result.clientSeq} verified=${result.verified}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}`);
    await planned.tracker.close();
    const dispatched = { direction, clientSeq: result.clientSeq, verified: result.verified, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}) };
    if (!result.verified) throw result.rejection !== undefined
      ? new CliError("host-refused", `host refused the ${direction} dispatch: ${result.rejection}`, { extra: { ...head, dispatched } })
      : new CliError("timeout", "verify timeout: outcome UNKNOWN — do not retry without explicit approval", { extra: { ...head, dispatched } });
    out.result({ ...head, dispatched });
  });
}
/** Parse --model <id> [--effort <level>] into a ModelSelection. Effort maps
 *  to both thinkingLevel and reasoningEffort (schemas carry both keys;
 *  host ignores unknown keys per ModelSelection @preserveUnknownMembers).
 *  Pick intentionally per task: e.g. builds =
 *  a strong model at high effort; chores = a fast model at high effort. */
function loadModelSelection(rest: string[]): ModelSelection | undefined {
  const arg = argOf(rest);
  const id = arg("--model");
  if (!id) return undefined;
  const effort = arg("--effort");
  return { id, ...(effort ? { config: { thinkingLevel: effort, reasoningEffort: effort } } : {}) };
}
/** Dry-run/header fragment for the model selection. --model/--effort are
 *  covered by send's keyed ticket (the envelope binds them) but not
 *  by prompt's text-only ticket; printing them is how the operator sees
 *  and approves them (see README "What the ticket covers"). */
function modelNote(model?: ModelSelection): string {
  if (!model) return " model=(host default)";
  const effort = model.config?.reasoningEffort;
  return ` model=${model.id}${effort ? ` effort=${effort}` : ""}`;
}
/** JSON form of modelNote: null = host default. */
function modelJson(model?: ModelSelection): { id: string; effort?: string } | null {
  if (!model) return null;
  const effort = model.config?.reasoningEffort;
  return { id: model.id, ...(typeof effort === "string" ? { effort } : {}) };
}
/** Parse --agent <name|id|uri> (custom agent selection, resolved against
 *  the target session's customizations at plan time; unknown aborts).
 *  Pick intentionally per task. List via
 *  `cli agents`. */
function loadAgentArg(rest: string[]): string | undefined {
  return rest.includes("--agent") ? rest[rest.indexOf("--agent") + 1] : undefined;
}
/** Shared network half of prompt/send: connect, canary (planPrompt), then
 *  dry-run print or gated dispatch + verify. Gate files are the caller's
 *  job (cmdPrompt: pre-existing files; cmdSend: withWriteGateFiles).
 *  `ticketGate` (send only) runs against the finished plan: in dry-run it
 *  mints the send ticket over the planned envelope; live it verifies and
 *  consumes the supplied ticket — after the read-only canary, before any
 *  dispatch, so an unverified ticket never dispatches.
 *  Returns the --json result object; failures throw CliError/CanaryError. */
async function runPromptFlow(out: Output, opts: { host: HostSel; sessionUri: string; text: string; textSha: string; expectTitle?: string; dryRun: boolean; gate?: WriteGate; attachments?: SimpleAttachment[]; attachSha?: string; model?: ModelSelection; agent?: string; mode?: SendMode; abortGate?: boolean; ticketGate?: (plan: PromptPlan) => { ticket?: string } }): Promise<Record<string, unknown>> {
  const { host, sessionUri, text, textSha, expectTitle, dryRun, gate, attachments, attachSha, model, agent, mode, abortGate } = opts;
  const note = (params: Record<string, string>) => { if (attempt) attempt.params = { ...attempt.params, ...params }; };
  // A gate refusal is logged with what it protected.
  const noteRefusal = (e: unknown): void => { if (e instanceof GateOpenError) note(e.logParams()); };
  return withHost(host, gate, async (client, tunnel) => {
    const planned = await planPrompt(client, { sessionUri, text, expectTitle, attachments, model, agent, mode, gatePolicy: abortGate ? "abort" : dryRun ? "report" : "refuse" }).catch((e: unknown) => { noteRefusal(e); throw e; });
    const agentNote = planned.plan.agent ? ` agent=${planned.plan.agent.name} (${planned.plan.agent.uri})${planned.plan.agent.model ? ` agentModelPin=${planned.plan.agent.model}` : ""}` : "";
    const { plan } = planned;
    const modeNote = ` mode=${plan.mode}${plan.pendingId ? ` pendingId=${plan.pendingId}` : ""}${plan.cancelTurnId ? ` cancelsTurn=${plan.cancelTurnId}` : ""}`;
    const attachChars = attachments?.[0]?.modelRepresentation.length ?? 0;
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${planned.plan.chatUri} textSha256=${textSha} chars=${text.length}${modeNote}${modelNote(model)}${agentNote}${attachSha ? ` attachSha256=${attachSha} attachChars=${attachChars}` : ""}`);
    const head: Record<string, unknown> = {
      dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, chat: plan.chatUri, textSha256: textSha, chars: text.length,
      mode: plan.mode, ...(plan.pendingId ? { pendingId: plan.pendingId } : {}), ...(plan.cancelTurnId ? { cancelsTurn: plan.cancelTurnId } : {}),
      model: modelJson(model),
      ...(plan.agent ? { agent: { name: plan.agent.name, uri: plan.agent.uri, ...(plan.agent.model ? { modelPin: plan.agent.model } : {}) } } : {}),
      ...(attachSha ? { attachSha256: attachSha, attachChars } : {}),
      ...(plan.openGates ? { openGates: gateRefs(plan.openGates) } : {}),
      ...(plan.unreadableChats ? { unreadableChats: plan.unreadableChats } : {}),
      ...(plan.openGates || plan.unreadableChats ? { gateGuard: !abortGate ? "live-refuses" : plan.openGates ? "will-abort" : "may-abort" } : {}),
    };
    if (plan.unreadableChats) out.err(`gate guard could not read ${plan.unreadableChats.length} chat(s) of this session (${chatLabels(plan.unreadableChats)}), so a gate there cannot be ruled out: ${abortGate ? `--abort-gate proceeds and may abort one` : `a live ${plan.mode} will be REFUSED without --abort-gate`}`);
    if (dryRun && plan.openGates) {
      out.line(`OPEN GATE on this session (${plan.openGates.length}): ${abortGate ? `a live ${plan.mode} with --abort-gate WILL ABORT it` : `a live ${plan.mode} will be REFUSED without --abort-gate`}`);
      for (const l of formatOpenGates(plan.openGates)) out.line(l);
    }
    // Last look at the live chat before the ticket is spent (no await from
    // here to the dispatch).
    if (!dryRun) {
      try { recheckGates(planned); }
      catch (e) { noteRefusal(e); await planned.chatTracker.close(); await planned.sessionTracker.close(); throw e; }
    }
    // Send ticket gate: verify (live) or mint (dry-run) against the
    // planned envelope. A refusal throws here — after the read-only
    // canary, before any dispatch — and the gate files restore exactly
    // as they do for a canary abort.
    if (opts.ticketGate) {
      const gated = opts.ticketGate(plan);
      if (dryRun && gated.ticket) { head.ticket = gated.ticket; out.line(`ticket: ${gated.ticket}`); }
    }
    if (dryRun) {
      const action = planned.plan.action;
      const redacted = attachments?.length ? { ...action, message: { ...action.message, attachments: action.message.attachments?.map((a) => ({ ...a, modelRepresentation: `<redacted sha256=${attachSha} chars=${a.modelRepresentation.length}>` })) } } : action;
      const envelope = {
        channel: plan.chatUri, mode: plan.mode,
        ...(plan.pendingId ? { pendingId: plan.pendingId } : {}),
        ...(plan.cancelTurnId ? { cancelsTurn: plan.cancelTurnId, preAction: { type: "chat/turnCancelled", turnId: plan.cancelTurnId } } : {}),
        action: redacted,
      };
      if (!out.json) { console.log(JSON.stringify(envelope, null, 2)); console.log("dry-run: nothing dispatched"); }
      else out.err("dry-run: nothing dispatched");
      await planned.chatTracker.close(); await planned.sessionTracker.close();
      return { ...head, envelope };
    }
    if (!gate) throw new Error("internal: dispatch requested without a write gate");
    gate.channels.add(planned.plan.chatUri); // canary passed: allow exactly this chat, this connection
    if (abortGate) note({
      abortGate: gateLabels(plan.openGates ?? []) || (plan.unreadableChats ? "none seen" : "none open"),
      ...(plan.unreadableChats ? { unreadableChats: chatLabels(plan.unreadableChats) } : {}),
    });
    attempt?.intent();
    const result = await dispatchPrompt(client, planned, SEND_TIMING.verifyMs, currentClientId);
    if (result.sent && result.verified) attempt?.verified();
    // What became of the gates named above, whether or not the message
    // itself verified: the log must say a gate was aborted.
    if (abortGate && plan.openGates) {
      const { closed, answered, open, unknown } = await observeAbortedGates(client, planned);
      if (closed.length) note({ abortedGate: gateLabels(closed) });
      if (answered.length) note({ gateAnswered: gateLabels(answered) });
      if (open.length) note({ gateStillOpen: gateLabels(open) });
      if (unknown.length) note({ gateStateUnknown: gateLabels(unknown) });
      out.line(`gates: ${[closed.length ? `aborted ${gateLabels(closed)}` : "", answered.length ? `answered by another client ${gateLabels(answered)}` : "", open.length ? `still open ${gateLabels(open)}` : "", unknown.length ? `state unknown (chat could not be read) ${gateLabels(unknown)}` : ""].filter(Boolean).join("; ")}`);
      head.abortedGates = gateRefs(closed);
      if (answered.length) head.gatesAnswered = gateRefs(answered);
      if (open.length) head.gatesStillOpen = gateRefs(open);
      if (unknown.length) head.gatesStateUnknown = gateRefs(unknown);
    }
    // The window closed with no read-back: this dispatch's own log record
    // may still say what happened. If it does, the outcome is what it
    // records — dispatched, certainty "reported" — never UNKNOWN.
    const byAbort = settledByAbort(result, attempt?.params.abortedGate);
    if (byAbort) attempt?.accepted();
    // Gates that closed with nothing tying that to this send: a class of
    // their own, never `abortedGate`, so they cannot settle it above.
    if (plan.unattributedGates?.length) {
      const gone = plan.unattributedGates;
      note({ gateClosedUnattributed: gateLabels(gone.map((u) => u.gate)) });
      head.gatesClosedUnattributed = gone.map((u) => ({ ...gateRefs([u.gate])[0], cause: u.cause }));
      out.line(`gates closed, but not shown to be by this send: ${gone.map((u) => `${gateLabels([u.gate])} (${u.cause})`).join(", ")}`);
    }
    const cancel = result.cancelledTurnId ? { cancelledTurnId: result.cancelledTurnId, cancelCleared: result.cancelCleared } : {};
    if (result.cancelledTurnId) out.line(`cancel turnId=${result.cancelledTurnId} cleared=${result.cancelCleared}`);
    let failure: CliError | undefined;
    let dispatched: Record<string, unknown>;
    if (!result.sent) {
      dispatched = { mode: result.mode, sent: false, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}), ...cancel };
      failure = result.rejection !== undefined
        ? new CliError("host-refused", `host refused the cancel of turn ${result.cancelledTurnId}: ${result.rejection} — message NOT sent`)
        : new CliError("timeout", `stop-and-send: cancel of turn ${result.cancelledTurnId} did not clear in time — message NOT sent; cancel outcome UNKNOWN, do not retry without explicit approval`);
    } else {
      const idLabel = result.mode === "queue" || result.mode === "steer" ? "pendingId" : "turnId";
      out.line(`dispatched mode=${result.mode} ${idLabel}=${result.turnId} clientSeq=${result.clientSeq} verified=${result.verified}${byAbort ? ` settledBy=aborted-gate (the host aborted ${attempt?.params.abortedGate}; the message was not read back — do not resend)` : ""}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}`);
      dispatched = { mode: result.mode, sent: true, [idLabel]: result.turnId, clientSeq: result.clientSeq, verified: result.verified, ...(byAbort ? { settledBy: "aborted-gate" } : {}), ...(result.rejection !== undefined ? { rejection: result.rejection } : {}), ...cancel };
      if (!result.verified && !byAbort) failure = result.rejection !== undefined
        ? new CliError("host-refused", `host refused the dispatch: ${result.rejection}`)
        : new CliError("timeout", "verify timeout: outcome UNKNOWN — do not retry without explicit approval");
    }
    await planned.chatTracker.close(); await planned.sessionTracker.close();
    if (failure) { failure.extra = { ...head, dispatched }; throw failure; }
    return { ...head, dispatched };
  });
}
/** After a gated live call: the human "gates off" line (only for the
 *  controlled failures that print it in human mode, plus success), and the
 *  gatesOff fact folded into the --json result/error instead of stdout. */
const GATES_OFF_SEND = "gates off (.write-enabled removed, .write-sessions restored)";
const GATES_OFF_SPAWN = "gates off (.write-enabled removed)";
async function afterGates<T extends Record<string, unknown>>(out: Output, dryRun: boolean, line: string, run: () => Promise<T>): Promise<T> {
  let r: T;
  try { r = await run(); }
  catch (e) {
    if (!dryRun && (e instanceof CliError || e instanceof CanaryError)) {
      out.line(line);
      const c = classifyError(e); // CanaryError → its code + "canary abort:" message
      throw new CliError(c.code, c.message, { exitCode: c.exitCode, extra: { ...(c.extra ?? {}), gatesOff: true }, jsonMessage: c.jsonMessage, stderrOnly: c.stderrOnly, quietHuman: c.quietHuman });
    }
    throw e;
  }
  if (!dryRun) out.line(line);
  return dryRun ? r : { ...r, gatesOff: true };
}
/** One-call ticketed send: gate files up → canary → ticket check → dispatch →
 *  verify → gates off (always, via withWriteGateFiles finally). The ticket
 *  is a keyed ticket (src/tickets.ts) over the full send envelope
 *  (envelope.ts: host scope, session, text hash, attachments, mode, agent,
 *  model, cancelled turn, --abort-gate); --dry-run plans the send and mints it, the live
 *  run verifies and consumes it against its own plan before dispatching.
 *  This command removes mechanics, not approval. --dry-run stops after the
 *  canary envelope and never opens gate files or a writeGate. */
async function cmdSend(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), textFile = arg("--text-file");
  const ticketSha = arg("--ticket-sha256"), expectTitle = arg("--expect-title");
  const dryRun = rest.includes("--dry-run");
  if (!hasTarget(rest) || !sessionUri || !textFile || (!dryRun && !ticketSha)) {
    throw usageError(`Usage: ${COMMANDS["send"].usage}`, "send requires --tunnel or --url, --session, --text-file and --ticket-sha256 (live runs; --dry-run mints the ticket)");
  }
  const host = await resolveHost(rest);
  const mode = parseModeArg(rest);
  if (mode instanceof Error) throw new CliError("usage", `${mode.message} — aborting, nothing sent, no gate files touched`);
  const abortGate = parseAbortGate(rest, mode);
  const text = await readCallerFile("--text-file", textFile);
  const textSha = sha256Hex(text);
  if (attempt) attempt.ticket = ticketSha ?? null;
  // The host-bound confirm is verified now but consumed with the primary
  // ticket, after the plan (consume: false).
  const bound = hostBoundTicket(out, rest, host, { command: "send", sessionUri, text }, dryRun, { consume: false });
  const loaded = await loadAttachment(rest, !dryRun);
  if (attempt) attempt.params = sendParams(rest, mode, loadModelSelection(rest), loaded?.attachSha);
  const connectorDir = stateDir();
  const model = loadModelSelection(rest);
  const confirmSha = arg("--confirm-sha256");
  const ticketGate = (plan: PromptPlan): { ticket?: string } => {
    const preimage = sendTicketPreimage(buildSendTicketEnvelope({
      hostScope: bound.hostScope, sessionUri, textSha256: textSha,
      attachments: loaded ? [{ label: loaded.attachment.label, sha256: loaded.attachSha }] : [],
      mode: plan.mode, agent: plan.agent, model, cancelTurnId: plan.cancelTurnId, abortGate: plan.gatePolicy === "abort",
    }));
    if (dryRun) {
      if (ticketSha !== undefined) verifyTicket(connectorDir, ticketSha, "send", preimage, { what: "send ticket" });
      return { ticket: mintTicket(connectorDir, "send", preimage) };
    }
    if (confirmSha !== undefined) assertConfirmUnspent(connectorDir, confirmSha);
    verifyAndConsumeTicket(connectorDir, ticketSha as string, "send", preimage, { what: "send ticket" });
    if (confirmSha !== undefined) consumeTicket(connectorDir, confirmSha);
    return {};
  };
  const result = await afterGates(out, dryRun, GATES_OFF_SEND, () => withSendGate(connectorDir, sessionUri, dryRun, (gate) =>
    runPromptFlow(out, { host, sessionUri, text, textSha, expectTitle, dryRun, gate, attachments: loaded ? [loaded.attachment] : undefined, attachSha: loaded?.attachSha, model, agent: loadAgentArg(rest), mode, abortGate, ticketGate })));
  out.result(dryRun ? { ...result, ...bound } : result);
}
/** Apply the label as the session's native title in the spawn act, then
 *  confirm the host shows it (bounded). Needs the session channel in the
 *  write gate (the spawn gate has it). Returns whether the host reflected it. */
async function applyLabel(client: AhpClient, sessionUri: string, label: string): Promise<{ label: string; labelled: boolean; hostTitle: string | null }> {
  const t = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!t) return { label, labelled: false, hostTitle: null };
  try {
    client.dispatch(sessionUri, { type: "session/titleChanged", title: label } as never);
    const ok = await t.waitFor((s) => s.title === label, 5000);
    return { label, labelled: ok, hostTitle: t.state.title ?? null };
  } finally { await t.close().catch(() => {}); }
}
/** Spawn-side registration state for one spawn / spawn-send run
 *  (src/build-registry.ts). `derived` is the ahpd_host label + class:
 *  resolved in preflight (before any I/O or ticket consumption) for a
 *  build block whenever a rule settles it — a build.ahpdHost override,
 *  a policy-declared host, or direct mode — else set from the picked
 *  tunnel (withHost's afterPick — before any socket opens). */
type SpawnRegistration = { build?: BuildBlock; derived?: DerivedHost; buildsDir: string; stateDir: string; target: string };
/** Pre-flight, before any gate file, socket, or ticket consumption: the
 *  registry name must be free, and for a build block the host label and
 *  class are resolved (resolveBuildHost) so a name/class refusal burns
 *  no ticket. A refusal here creates no session. */
function preflightRegistration(spec: SpawnSpec, host: HostSel, connectorDir: string): SpawnRegistration {
  const reg: SpawnRegistration = { build: spec.build, buildsDir: buildsDir(), stateDir: connectorDir, target: scopeOf(host) };
  if (reg.build) {
    assertNameFree(reg.buildsDir, reg.build.name);
    resolveBuildHost(reg, host);
  } else if (host.kind === "direct") {
    setDerivedHost(reg, undefined);
  }
  return reg;
}
/** Resolve a build spawn's host label + class, pre-socket. The class
 *  comes from a declaration, never the label's spelling:
 *  - `build.ahpdHost` overrides the label. Under a target policy its
 *    class must be declared for that label (the policy map is keyed by
 *    label, so an override names a declared host or fails loud); on a
 *    loopback direct target an undeclared override still classes by
 *    the local OS — the override renames this machine, it does not
 *    move the daemon. With no policy, the legacy name rule classes it.
 *  - A host declared for the target in the policy supplies label +
 *    class (source "policy").
 *  - A loopback direct target with no declaration: the daemon is on
 *    this machine — the local label names it, the local OS classes it
 *    (a declared class for that same label wins).
 *  - Under a policy, a tunnel or non-loopback direct target with no
 *    declared host fails loud with usage: stamping this machine's
 *    hostname onto a remote daemon is the wrong-daemon registration
 *    this design exists to prevent, so the local-label fallback is
 *    gone there.
 *  - With no policy in force the envelope is off and the legacy
 *    derivation stands — except the tunnel case, whose label is the
 *    picked tunnel's name and stays deferred to afterPick. */
function resolveBuildHost(reg: SpawnRegistration, host: HostSel): void {
  const build = reg.build!;
  const policy = activePolicy;
  const declaredMap = policy?.hosts;
  const targetDeclared: DeclaredHost | undefined = policy
    ? declaredHostFor(policy, host.kind === "direct" ? { kind: "direct", url: host.target.url } : { kind: "tunnel", sel: host.sel })
    : undefined;
  const loopback = host.kind === "direct" && isLoopbackLiteral(new URL(host.target.url).hostname);
  const noDeclared = (what: string): CliError => new CliError("usage", `build "${build.name}": ${what} — declare the target's host in the target policy (${policy!.path}), e.g. {"host": {"label": "…", "class": "mac"}}, so the artifact family is checked against a declared class; aborting, nothing created, no ticket consumed`);
  const finish = (derived: DerivedHost): void => { reg.derived = derived; assertArtifactFamily(build.artifact, derived, declaredMap); };
  if (build.ahpdHost) {
    const cls = declaredMap?.get(build.ahpdHost.trim().toLowerCase());
    if (cls) return finish({ label: build.ahpdHost, source: "override", cls });
    if (policy) {
      if (loopback) return finish({ label: build.ahpdHost, source: "override", cls: localOsClass() });
      throw noDeclared(`build.ahpdHost "${build.ahpdHost}" has no declared host class`);
    }
    return finish({ label: build.ahpdHost, source: "override", cls: hostClassOf(build.ahpdHost) });
  }
  if (targetDeclared) return finish({ label: targetDeclared.label, source: "policy", cls: targetDeclared.class });
  if (host.kind === "direct") {
    if (loopback) {
      const local = localHostLabel(reg.stateDir);
      return finish({ ...local, cls: declaredMap?.get(local.label.trim().toLowerCase()) ?? localOsClass() });
    }
    if (policy) throw noDeclared(`no host is declared for direct target ${host.target.url}`);
    return finish(deriveAhpdHost({ stateDir: reg.stateDir }));
  }
  if (policy) throw noDeclared(`no host is declared for tunnel target ${host.sel ?? ""}`);
  // No policy, tunnel target: the label is the picked tunnel's name,
  // known only at afterPick — derivation and the family check stay there.
}
function setDerivedHost(reg: SpawnRegistration, tunnelName: string | undefined): void {
  const d = deriveAhpdHost({ override: reg.build?.ahpdHost, tunnelName, stateDir: reg.stateDir });
  reg.derived = { ...d, cls: hostClassOf(d.label) };
  if (reg.build) assertArtifactFamily(reg.build.artifact, reg.derived);
}
/** afterPick hook (tunnel mode): derive from the tunnel actually picked
 *  — only when preflight did not already resolve the host (a spec
 *  override or a policy declaration settles it before the pick). */
const registrationAfterPick = (reg: SpawnRegistration) => (t: TunnelInfo): void => { if (!reg.derived) setDerivedHost(reg, t.name); };
/** The JSON `build` fact for dry-run (nothing written) — null without a block. */
function registrationPreview(reg: SpawnRegistration): Record<string, unknown> | null {
  if (!reg.build || !reg.derived) return null;
  return { name: reg.build.name, record: recordPathOf(reg.buildsDir, reg.build.name), ahpdHost: reg.derived.label, ahpdHostSource: reg.derived.source, hostClass: reg.derived.cls ?? hostClassOf(reg.derived.label), written: false };
}
/** Register a just-created session — same action as the createSession
 *  accept. With a build block: the registry record (failure is loud: a
 *  `registration-failed` error carrying the session URI and the write
 *  error, never a silent unregistered spawn). Every spawn also appends to
 *  the state-dir spawn ledger; without a block that line (`build: null`)
 *  IS the registration, so its failure is equally loud. */
function registerSpawn(out: Output, command: "spawn" | "spawn-send", sessionUri: string, reg: SpawnRegistration): { build: Record<string, unknown> | null; ledger: string | null } {
  const derived = reg.derived ?? deriveAhpdHost({ override: reg.build?.ahpdHost, stateDir: reg.stateDir });
  const notSent = command === "spawn-send" ? " The first turn was NOT sent." : "";
  let build: Record<string, unknown> | null = null;
  if (reg.build) {
    const b = reg.build;
    const path = recordPathOf(reg.buildsDir, b.name);
    let record: Record<string, unknown>;
    try {
      record = buildRecord({ build: b, sessionUri, host: derived, target: reg.target, command });
      writeBuildRecord(reg.buildsDir, record);
    } catch (e) {
      const msg = (e as Error).message;
      throw new CliError("registration-failed", `session ${sessionUri} WAS CREATED but its build record could not be written to ${path}: ${msg} — this build is UNREGISTERED.${notSent} Register it with the registry's backfill tool (session ${sessionUri}) or archive the session.`, { extra: { session: sessionUri, build: { name: b.name, record: path, written: false, error: msg } } });
    }
    build = { name: b.name, record: path, written: true, ahpdHost: derived.label, ahpdHostSource: derived.source, hostClass: derived.cls ?? hostClassOf(derived.label), expectedMin: record.expected_min, estimated: record.estimated, unconditioned: record.unconditioned };
    out.line(`registered build=${b.name} record=${path} ahpd_host=${derived.label} (${derived.source})`);
  }
  const entry = { sessionUri, build: build ? { name: String(build.name), record: String(build.record) } : null, host: derived.label, hostSource: derived.source, target: reg.target, command, spawnedAt: isoLocal() };
  try {
    const ledger = appendSpawnLedger(reg.stateDir, entry);
    if (!build) out.line(`ledger: session=${sessionUri} build=null host=${derived.label}`);
    return { build, ledger };
  } catch (e) {
    const msg = (e as Error).message;
    if (build) { out.err(`WARNING: build record written, but the spawn ledger append failed: ${msg}`); return { build, ledger: null }; }
    throw new CliError("registration-failed", `session ${sessionUri} WAS CREATED (no build block) but its spawn-ledger entry (build: null) could not be written: ${msg}.${notSent}`, { extra: { session: sessionUri, build: null, ledgerError: msg } });
  }
}

/** The folder read-back for `spawn` / `spawn-send`: stop when the new
 *  session's record lacks the spec's workingDirectories. Runs after
 *  registerSpawn, so the stray session is on the ledger, and in
 *  spawn-send before the chat and the first turn. The create itself was
 *  read back, so its logged certainty is "verified". */
function assertFoldersRecorded(command: "spawn" | "spawn-send", sessionUri: string, spec: SpawnSpec, record: { workingDirectories?: unknown }, registered: ReturnType<typeof registerSpawn>): void {
  const mismatch = workingDirectoriesMismatch(sessionUri, spec, record);
  if (!mismatch) return;
  attempt?.verified();
  const notSent = command === "spawn-send" ? " The first turn was NOT sent." : "";
  const running = registered.build ? ` Its build record ${String(registered.build.record)} was written and still reads running.` : "";
  throw new CliError("host-error", `${mismatch.message}${notSent}${running} Archive the session before spawning again.`, { extra: { ...mismatch.extra, build: registered.build, ledger: registered.ledger } });
}

/** Create one session from a ticketed spec file. Spec JSON:
 *  {provider?, workingDirectories?: string[], config?: object}. Ticket = a
 *  keyed ticket (src/tickets.ts) over the spec file's exact text, so the
 *  operator approves the exact spec; --dry-run mints it. Single attempt,
 *  never blind-retry. Verified against a VS Code host (session accepted,
 *  provider copilotcli, status idle). */
async function cmdSpawn(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const specFile = arg("--spec-file"), ticketSha = arg("--ticket-sha256");
  const dryRun = rest.includes("--dry-run");
  // --check: pre-flight only (src/resolve.ts) — resolve the spec
  // against the host and render the effective config; create nothing,
  // consume no ticket. It runs BEFORE the ticket exists in the normal
  // flow (the rendering is what the ticket decision reads), so it
  // needs no ticket and ignores one if passed.
  const checkOnly = rest.includes("--check");
  if (!hasTarget(rest) || !specFile || (!dryRun && !ticketSha && !checkOnly)) {
    throw usageError(`Usage: ${COMMANDS["spawn"].usage}`, "spawn requires --tunnel or --url, --spec-file and --ticket-sha256 (live runs; --dry-run mints the ticket; --check resolves only)");
  }
  const host = await resolveHost(rest);
  const specText = await readCallerFile("--spec-file", specFile);
  const specSha = sha256Hex(specText);
  const connectorDir = stateDir();
  if (ticketSha !== undefined && !checkOnly) verifyTicket(connectorDir, ticketSha, "spawn", specText, { what: "spawn ticket" });
  const spec = parseSpawnSpec(specText, specFile);
  if (checkOnly) {
    const input: ResolveInput = { ...(spec.provider ? { provider: spec.provider } : {}), ...(spec.workingDirectories?.[0] ? { workingDirectory: spec.workingDirectories[0] } : {}), ...(spec.config !== undefined ? { config: spec.config } : {}) };
    await withHost(host, undefined, async (client, tunnel) => {
      const rendered = renderResolution(input, await resolveConfig(client, input));
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) spawn --check specSha256=${specSha} — pre-flight only, nothing created`);
      for (const line of formatResolution(rendered)) out.line(line);
      out.result({ check: true, host: tunnel.name, tunnelId: tunnel.tunnelId, specSha256: specSha, resolution: rendered });
    });
    return;
  }
  if (attempt) attempt.ticket = ticketSha ?? null;
  // The host-bound confirm is verified here (pre-socket) but consumed
  // only after the primary ticket is consumed — a confirm burned for a
  // primary that then refuses (e.g. a replay) would strand the pair.
  const bound = hostBoundTicket(out, rest, host, { command: "spawn", spec }, dryRun, { consume: false });
  // Registration preflight (registry name + host class) runs BEFORE any
  // ticket is consumed: a name/class refusal must not burn the pair.
  const reg = preflightRegistration(spec, host, connectorDir);
  if (!dryRun && bound.confirmSha256) assertConfirmUnspent(connectorDir, bound.confirmSha256);
  if (!dryRun && ticketSha !== undefined) consumeTicket(connectorDir, ticketSha);
  if (!dryRun && bound.confirmSha256) consumeTicket(connectorDir, bound.confirmSha256);
  const minted = dryRun ? mintTicket(connectorDir, "spawn", specText) : undefined;
  if (minted) out.line(`ticket: ${minted}`);
  const sessionUri = `ahp-session:/${randomUUID()}`;
  if (attempt) attempt.session = sessionUri;
  const result = await afterGates(out, dryRun, GATES_OFF_SPAWN, () => withSpawnGate(connectorDir, [sessionUri], dryRun, (gate) =>
    withHost(host, gate, async (client, tunnel) => {
      const params = buildCreateSessionParams(sessionUri, spec);
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) would create ${JSON.stringify(params)} specSha256=${specSha}`);
      const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, create: params, specSha256: specSha, ...(minted ? { ticket: minted } : {}) };
      if (dryRun || !gate) { out.line("dry-run: nothing created"); return { ...head, ...bound, build: registrationPreview(reg) }; }
      attempt?.intent();
      await client.request("createSession", params as never);
      attempt?.accepted();
      const registered = registerSpawn(out, "spawn", sessionUri, reg);
      const lbl = labelOfSpec(spec);
      const labelled = lbl ? await applyLabel(client, sessionUri, lbl) : null;
      if (labelled) out.line(`label ${JSON.stringify(labelled.label)} applied labelled=${labelled.labelled}`);
      const { result } = await client.subscribe(sessionUri);
      const state = (result as { snapshot: { state: { status?: number; provider?: string; workingDirectories?: string[] } } }).snapshot.state;
      if (state) attempt?.verified();
      assertFoldersRecorded("spawn", sessionUri, spec, state, registered);
      out.line(`created session=${sessionUri} provider=${state.provider ?? "?"} status=${state.status ?? "?"}`);
      return { ...head, created: { session: sessionUri, provider: state.provider ?? null, status: state.status ?? null }, ...(labelled ? { label: labelled } : {}), build: registered.build, ledger: registered.ledger };
    }, registrationAfterPick(reg))));
  out.result(result);
}
/** One-connection spawn + first turn (observed host behaviour: the VS
 *  Code host deletes remote-created sessions with no chat/turn when the
 *  creating client disconnects — spawn and send must share a connection).
 *  Ticket = a keyed ticket (src/tickets.ts) over specText + "\n" + text,
 *  both files read as UTF-8; --dry-run mints it. Flow: createSession →
 *  createChat if the session has none → planPrompt/dispatchPrompt → wait
 *  on the same connection until the turn settles (idle/input-needed/error
 *  after in-progress) or --timeout-ms (default 600s). Single attempt. */
async function cmdSpawnSend(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const specFile = arg("--spec-file"), textFile = arg("--text-file"), ticketSha = arg("--ticket-sha256");
  const timeoutMs = Number(arg("--timeout-ms") ?? 600_000);
  const dryRun = rest.includes("--dry-run");
  if (!hasTarget(rest) || !specFile || !textFile || (!dryRun && !ticketSha)) {
    throw usageError(`Usage: ${COMMANDS["spawn-send"].usage}`, "spawn-send requires --tunnel or --url, --spec-file, --text-file and --ticket-sha256 (live runs; --dry-run mints the ticket)");
  }
  const host = await resolveHost(rest);
  const specText = await readCallerFile("--spec-file", specFile);
  const text = await readCallerFile("--text-file", textFile);
  const loaded = await loadAttachment(rest, !dryRun);
  const connectorDir = stateDir();
  const ticketPreimage = `${specText}\n${text}`;
  if (ticketSha !== undefined) verifyTicket(connectorDir, ticketSha, "spawn-send", ticketPreimage, { what: "spawn-send ticket" });
  const spec = parseSpawnSpec(specText, specFile);
  if (attempt) attempt.ticket = ticketSha ?? null;
  // Confirm verified pre-socket, consumed after the primary (as spawn).
  const bound = hostBoundTicket(out, rest, host, { command: "spawn-send", spec, text }, dryRun, { consume: false });
  // Registration preflight before any ticket consumption (as spawn).
  const reg = preflightRegistration(spec, host, connectorDir);
  if (!dryRun && bound.confirmSha256) assertConfirmUnspent(connectorDir, bound.confirmSha256);
  if (!dryRun && ticketSha !== undefined) consumeTicket(connectorDir, ticketSha);
  if (!dryRun && bound.confirmSha256) consumeTicket(connectorDir, bound.confirmSha256);
  const minted = dryRun ? mintTicket(connectorDir, "spawn-send", ticketPreimage) : undefined;
  if (minted) out.line(`ticket: ${minted}`);
  const sessionUri = `ahp-session:/${randomUUID()}`;
  const chatUri = `ahp-chat:/${randomUUID()}`;
  if (attempt) {
    const m = loadModelSelection(rest); const effort = m?.config?.reasoningEffort;
    attempt.session = sessionUri;
    attempt.params = { model: m?.id ?? null, effort: typeof effort === "string" ? effort : null, timeoutMs, attachSha256: loaded?.attachSha ?? null };
  }
  const result = await afterGates(out, dryRun, GATES_OFF_SPAWN, () => withSpawnGate(connectorDir, [sessionUri, chatUri], dryRun, (gate) =>
    withHost(host, gate, async (client, tunnel): Promise<Record<string, unknown>> => {
      const createParams = buildCreateSessionParams(sessionUri, spec);
      const model = loadModelSelection(rest);
      const textSha = sha256Hex(text);
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) would create ${JSON.stringify(createParams)} then send textSha256=${textSha} chars=${text.length}${modelNote(model)}${spec.agent ? ` agent=${spec.agent}` : ""}`);
      const head: Record<string, unknown> = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, create: createParams, textSha256: textSha, chars: text.length, model: modelJson(model), agent: spec.agent ?? null, ...(loaded ? { attachSha256: loaded.attachSha } : {}), ...(minted ? { ticket: minted } : {}) };
      if (dryRun || !gate) { out.line("dry-run: nothing created, nothing sent"); return { ...head, ...bound, build: registrationPreview(reg) }; }
      attempt?.intent();
      await client.request("createSession", createParams as never);
      attempt?.accepted();
      // Registered before the first turn: a record-write failure stops here
      // (session exists, nothing sent) — no unwatched build ever runs.
      const registered = registerSpawn(out, "spawn-send", sessionUri, reg);
      Object.assign(head, { build: registered.build, ledger: registered.ledger });
      const { result } = await client.subscribe(sessionUri);
      const state = (result as { snapshot: { state: SessionState } }).snapshot.state;
      assertFoldersRecorded("spawn-send", sessionUri, spec, state, registered);
      const hasChat = Boolean(state.defaultChat ?? state.chats?.[0]?.resource);
      if (!hasChat) {
        attempt?.dispatchAgain();
        await client.request("createChat", { channel: sessionUri, chat: chatUri } as never);
        attempt?.accepted();
        out.line(`created chat=${chatUri} (session had none)`);
        head.createdChat = chatUri;
      }
      await client.unsubscribe(sessionUri).catch(() => {});
      const lbl = labelOfSpec(spec);
      if (lbl) {
        const labelled = await applyLabel(client, sessionUri, lbl);
        out.line(`label ${JSON.stringify(labelled.label)} applied labelled=${labelled.labelled}`);
        head.label = labelled;
      }
      const planned = await planPrompt(client, { sessionUri, text, ...(loaded ? { attachments: [loaded.attachment] } : {}), model, agent: spec.agent });
      gate.channels.add(planned.plan.chatUri);
      attempt?.dispatchAgain();
      const dispatched = await dispatchPrompt(client, planned);
      if (dispatched.verified) attempt?.verified();
      out.line(`created session=${sessionUri} chat=${planned.plan.chatUri} turnId=${dispatched.turnId} verified=${dispatched.verified}`);
      Object.assign(head, { session: sessionUri, chat: planned.plan.chatUri, turnId: dispatched.turnId, verified: dispatched.verified });
      if (!dispatched.verified) {
        await planned.chatTracker.close(); await planned.sessionTracker.close();
        throw new CliError("timeout", "verify timeout: outcome UNKNOWN — do not retry without explicit approval", { extra: head });
      }
      // Stay connected until the turn settles: disconnecting with no settled
      // turn is exactly what got probe sessions deleted host-side.
      // Settle signal: chat-level activeTurn seen then cleared (session
      // status alone missed the flip on the 2026-12-03 live run — the turn
      // completed and titled the session while status stayed idle).
      const deadline = Date.now() + timeoutMs;
      let sawActive = false; let finalStatus = "unknown"; let timedOut = false; let status = "unknown";
      // Park surfacing: a turn parked on a gate is a state,
      // not a silence. The first poll that sees the session
      // input-needed (or any open gate on the chat) prints the park —
      // the gate ids and the verbs that clear them — and re-prints
      // when the gate set changes; the settle wait itself is
      // unchanged. Before this, spawn-send printed nothing for the
      // whole park and looked hung (demo-host F4: 60 s+ of silence
      // behind a routine tool-confirmation).
      let parkedKey = "";
      for (;;) {
        status = decodeStatus(planned.sessionTracker.state.status as unknown as number).ahpStatus;
        const activeTurn = (planned.chatTracker.state as { activeTurn?: unknown }).activeTurn;
        if (activeTurn || status === "in_progress") sawActive = true;
        const gates = collectPendingGates(planned.chatTracker.state, planned.plan.chatUri);
        if (status === "input_needed" || gates.length > 0) {
          const key = gates.map((g) => `${g.kind}:${g.id}`).join(",");
          if (key !== parkedKey) {
            parkedKey = key;
            out.line(`parked session=${sessionUri} status=${status} gates=${gates.length}${gates.length ? ` (${gates.map((g) => `${g.kind}:${g.id}`).join(", ")})` : ""} — the turn waits on a gate; clear it with the gates/answer verbs (this run keeps waiting until --timeout-ms)`);
            head.parked = { status, gates: gates.map((g) => ({ kind: g.kind, id: g.id, chat: g.chat ?? planned.plan.chatUri })) };
          }
        } else if (parkedKey !== "") {
          parkedKey = "";
          delete head.parked;
          out.line(`unparked session=${sessionUri} status=${status} — the gate cleared, the turn is moving again`);
        }
        if (sawActive && !activeTurn && status !== "in_progress") { finalStatus = status; break; }
        if (Date.now() >= deadline) { finalStatus = `${status} (wait timeout ${timeoutMs}ms)`; timedOut = true; break; }
        await new Promise((r) => setTimeout(r, 500));
      }
      out.line(`settled session=${sessionUri} status=${finalStatus}`);
      await planned.chatTracker.close(); await planned.sessionTracker.close();
      head.settled = { status, timedOut, ...(parkedKey !== "" ? { parked: true } : {}) };
      // Settle timeout: exit 2, no extra stderr line (human-mode behaviour).
      if (timedOut) throw new CliError("timeout", `turn did not settle within ${timeoutMs}ms (status=${status})`, { exitCode: 2, extra: head, quietHuman: true });
      return head;
    }, registrationAfterPick(reg))));
  out.result(result);
}
/** Positional (non-flag) arguments of a command line, in order —
 *  skipping each value flag's value. Only commands whose flag spec
 *  declares `positionals` have any (validateFlags enforces the count). */
function positionalsOf(cmd: string, rest: string[]): string[] {
  const spec = COMMANDS[cmd];
  const valueFlags = new Set(spec?.values ?? []);
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith("--")) { if (valueFlags.has(tok)) i++; continue; }
    out.push(tok);
  }
  return out;
}
/** Session export (READ tier): the whole session as one document —
 *  see src/export.ts. --format json emits the structured record (and is
 *  the run's one JSON value under --json); md prints the human
 *  document. --out writes the file in the requested format instead of
 *  printing. */
async function cmdExport(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), format = arg("--format") ?? "md", outFile = arg("--out");
  if (!hasTarget(rest) || !sessionUri || (format !== "json" && format !== "md")) {
    throw usageError(`Usage: ${COMMANDS.export.usage}`, "export requires --tunnel or --url, --session, and --format json|md");
  }
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, tunnel) => {
    const rec = await buildExport(client, sessionUri, scopeOf(host));
    const rendered = format === "json" ? JSON.stringify(rec, null, 2) : renderExportMd(rec);
    if (outFile) {
      await writeCallerFile("--out", outFile, rendered);
      out.line(`${outFile}: session export (${format}) turns=${rec.turns.length} stateDigest=${rec.stateDigest}`);
      out.result({ session: sessionUri, host: tunnel.name, tunnelId: tunnel.tunnelId, format, out: outFile, stateDigest: rec.stateDigest, turns: rec.turns.length });
      return;
    }
    if (out.json) { out.err(`session: ${sessionUri} — export (${format}), ${rec.turns.length} turns, stateDigest=${rec.stateDigest}`); out.result(rec); return; }
    console.log(rendered);
    out.result({ session: sessionUri, host: tunnel.name, tunnelId: tunnel.tunnelId, format, stateDigest: rec.stateDigest, turns: rec.turns.length });
  });
}
/** Customization catalogue (READ tier): the session's set with
 *  --session, else the host's agent-level catalogue merged across
 *  agents (first agent wins an id collision — the mobile picker's
 *  rule). See src/customizations.ts. */
async function cmdCustomizations(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session");
  if (!hasTarget(rest)) throw usageError(`Usage: ${COMMANDS.customizations.usage}`, "customizations requires --tunnel or --url");
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, tunnel) => {
    if (sessionUri) {
      const tracker = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
      if (!tracker) throw new CliError("host-error", `no session snapshot for ${sessionUri}`);
      try {
        const rows = flattenCustomizations(tracker.state.customizations);
        out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} customizations=${rows.length}`);
        for (const r of rows) out.line(formatCustRow(r));
        out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, customizations: rows });
      } finally { await tracker.close().catch(() => {}); }
      return;
    }
    const { result } = await client.subscribe("ahp-root://");
    const root = (result as { snapshot: { state: { agents?: Array<{ customizations?: unknown[] }> } } }).snapshot.state;
    const rows = mergeAgentCatalogues((root.agents ?? []).map((a) => a.customizations));
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) agents=${(root.agents ?? []).length} customizations=${rows.length}`);
    for (const r of rows) out.line(formatCustRow(r));
    out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, session: null, customizations: rows });
  });
}
/** Toggle one customization in one session (WRITE tier — the steal
 *  round's only write; src/toggle.ts). Archive's gate shape: keyed
 *  ticket over the full envelope (the envelope carries the host scope,
 *  so the ticket is host-bound by construction), the write flag + the
 *  session allowlist checked before any network I/O, canary plan,
 *  dispatch, verify by read-back. --dry-run connects, plans, and mints
 *  the ticket; it dispatches nothing. */
async function cmdToggle(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const [sessionUri, customizationId] = positionalsOf("toggle", rest);
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  const enabled = !rest.includes("--off");
  if (!hasTarget(rest) || !sessionUri || !customizationId || (dryRun === (confirmSha !== undefined))) {
    throw usageError(`Usage: ${COMMANDS.toggle.usage}`, "toggle requires --tunnel or --url, <sessionUri>, <customizationId> and exactly one of --dry-run / --confirm-sha256");
  }
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  const envelope: ToggleTicketEnvelope = { v: 1, command: "toggle", hostScope: scopeOf(host), sessionUri, customizationId, enabled };
  const mintedTicket = dryRun ? mintToggleTicket(connectorDir, envelope) : undefined;
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { customizationId, enabled }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "toggle", toggleTicketPreimage(envelope), { what: "toggle ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planToggle(client, { sessionUri, customizationId, enabled });
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} customization=${customizationId} (${planned.plan.entry.type} ${JSON.stringify(planned.plan.entry.name)}) ${planned.plan.entry.effectiveEnabled ? "on" : "off"} -> ${enabled ? "on" : "off"} ticketSha256=${ticketSha}`);
    const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, customizationId, enabled, hostScope: envelope.hostScope, ticketSha256: ticketSha };
    if (dryRun) {
      const env = { channel: sessionUri, action: planned.plan.action };
      if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing dispatched"); }
      else out.err("dry-run: nothing dispatched");
      await planned.tracker.close();
      out.result({ ...head, envelope: env, ticket: mintedTicket });
      return;
    }
    gate.channels.add(sessionUri); // canary passed: allow exactly this session, this connection
    attempt?.intent();
    const result = await dispatchToggle(client, planned, 15000, currentClientId);
    if (result.verified) attempt?.verified();
    out.line(`dispatched toggle clientSeq=${result.clientSeq} verified=${result.verified} effectiveAfter=${result.effectiveAfter}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}`);
    await planned.tracker.close();
    const dispatched = { clientSeq: result.clientSeq, verified: result.verified, effectiveAfter: result.effectiveAfter, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}) };
    if (!result.verified) throw result.rejection !== undefined
      ? new CliError("host-refused", `host refused the toggle dispatch: ${result.rejection}`, { extra: { ...head, dispatched } })
      : new CliError("timeout", "toggle verify failed: the read-back does not show the approved state — do not retry blindly", { extra: { ...head, dispatched } });
    out.result({ ...head, dispatched });
  });
}
/** Publish a customization bundle into one session (WRITE tier;
 *  src/publish.ts). Toggle's gate shape: keyed ticket in the publish
 *  domain over the full envelope (host scope, session, bundle URI,
 *  name, content nonce, enablement, hold), the write flag + the
 *  session allowlist checked before any network I/O, canary plan,
 *  dispatch, verify by read-back. The bundle directory is read BEFORE
 *  the ticket is minted (its nonce is in the envelope) but AFTER
 *  target resolution, so an off-policy target refuses before any
 *  bundle byte is read. --dry-run connects, plans, and mints; it
 *  dispatches nothing. --hold <secs> stays connected after the
 *  verified publish, serving the bundle's files — a publication lives
 *  while a client holds it. */
async function cmdPublish(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), bundleDir = arg("--bundle"), nameOverride = arg("--name");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  const enabled = !rest.includes("--off");
  const holdRaw = arg("--hold");
  const holdSecs = holdRaw === undefined ? 0 : Number(holdRaw);
  if (!hasTarget(rest) || !sessionUri || !bundleDir || (dryRun === (confirmSha !== undefined)) || !Number.isInteger(holdSecs) || holdSecs < 0) {
    throw usageError(`Usage: ${COMMANDS.publish.usage}`, "publish requires --tunnel or --url, --session, --bundle <dir> and exactly one of --dry-run / --confirm-sha256");
  }
  const host = await resolveHost(rest);
  let bundle: LoadedBundle;
  try { bundle = loadBundle(bundleDir, nameOverride); }
  catch (e) { throw callerPathError(e, "--bundle", bundleDir) as Error; }
  const connectorDir = stateDir();
  const envelope: PublishTicketEnvelope = { v: 1, command: "publish", hostScope: scopeOf(host), sessionUri, bundleUri: bundle.uri, bundleName: bundle.name, nonce: bundle.nonce, enabled, holdMs: holdSecs * 1000 };
  const mintedTicket = dryRun ? mintPublishTicket(connectorDir, envelope) : undefined;
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { bundleUri: bundle.uri, bundleName: bundle.name, nonce: bundle.nonce, enabled, holdMs: envelope.holdMs }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "publish", publishTicketPreimage(envelope), { what: "publish ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  await withHost(host, gate, async (client, tunnel) => {
    const clientId = currentClientId;
    if (!clientId) throw new CliError("host-error", "internal: no clientId from initialize");
    const planned = await planPublish(client, { sessionUri, bundle });
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} bundle=${bundle.uri} name=${JSON.stringify(bundle.name)} files=${bundle.files.length} nonce=${bundle.nonce.slice(0, 12)}… ${enabled ? "on" : "off"}${planned.plan.existingNonce ? ` replaces nonce=${planned.plan.existingNonce.slice(0, 12)}…` : ""} ticketSha256=${ticketSha}`);
    const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, bundleUri: bundle.uri, bundleName: bundle.name, nonce: bundle.nonce, files: bundle.files.length, enabled, holdMs: envelope.holdMs, hostScope: envelope.hostScope, ticketSha256: ticketSha };
    if (dryRun) {
      const env = { channel: sessionUri, action: buildPublishAction(clientId, bundle, enabled) };
      if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing dispatched"); }
      else out.err("dry-run: nothing dispatched");
      await planned.tracker.close();
      out.result({ ...head, envelope: env, ticket: mintedTicket });
      return;
    }
    gate.channels.add(sessionUri); // canary passed: allow exactly this session, this connection
    attempt?.intent();
    const result = await dispatchPublish(client, planned, { clientId, enabled, holdMs: envelope.holdMs });
    if (result.verified) attempt?.verified();
    out.line(`dispatched publish clientSeq=${result.clientSeq} verified=${result.verified} pluginId=${result.pluginId} children=${result.children}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}${envelope.holdMs ? ` heldMs=${envelope.holdMs}` : ""} (the publication lives while a client holds it; this run disconnects at exit)`);
    await planned.tracker.close();
    const dispatched = { clientSeq: result.clientSeq, verified: result.verified, pluginId: result.pluginId, children: result.children, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}) };
    if (!result.verified) throw result.rejection !== undefined
      ? new CliError("host-refused", `host refused the publish dispatch: ${result.rejection}`, { extra: { ...head, dispatched } })
      : new CliError("timeout", "publish verify failed: the read-back does not show the bundle published and expanded — do not retry blindly", { extra: { ...head, dispatched } });
    out.result({ ...head, dispatched });
  });
}
/** Dispose (delete) one session (WRITE tier; src/dispose.ts).
 *  Toggle's gate shape with archive's target: keyed ticket in the
 *  dispose domain over the envelope (host scope, session, force), the
 *  write flag + the session allowlist, canary plan (a busy session
 *  refuses without --force, which the ticket covers), the
 *  disposeSession request, and verify by read-back — the session gone
 *  from the catalogue, not the request's ack. A host refusal surfaces
 *  as host-refused. --dry-run connects, plans, and mints; it sends
 *  nothing. */
async function cmdDispose(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  const force = rest.includes("--force");
  if (!hasTarget(rest) || !sessionUri || (dryRun === (confirmSha !== undefined))) {
    throw usageError(`Usage: ${COMMANDS.dispose.usage}`, "dispose requires --tunnel or --url, --session and exactly one of --dry-run / --confirm-sha256");
  }
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  const envelope: DisposeTicketEnvelope = { v: 1, command: "dispose", hostScope: scopeOf(host), sessionUri, force };
  const mintedTicket = dryRun ? mintDisposeTicket(connectorDir, envelope) : undefined;
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { force }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "dispose", disposeTicketPreimage(envelope), { what: "dispose ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planDispose(client, { sessionUri, force });
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} title=${JSON.stringify(planned.plan.title)} status=${planned.plan.status}${planned.plan.busy ? " turn-in-flight" : ""}${force ? " force" : ""} ticketSha256=${ticketSha}`);
    const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, title: planned.plan.title, status: planned.plan.status, busy: planned.plan.busy, force, hostScope: envelope.hostScope, ticketSha256: ticketSha };
    if (dryRun) {
      const env = { channel: sessionUri, method: "disposeSession" };
      if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing sent"); }
      else out.err("dry-run: nothing sent");
      await planned.tracker.close();
      out.result({ ...head, envelope: env, ticket: mintedTicket });
      return;
    }
    gate.channels.add(sessionUri); // canary passed: allow exactly this session, this connection
    attempt?.intent();
    const result = await dispatchDispose(client, planned);
    if (result.verified) attempt?.verified();
    out.line(`dispose requested session=${sessionUri} verified=${result.verified} (session ${result.verified ? "gone from the catalogue" : "STILL LISTED"})`);
    await planned.tracker.close();
    const dispatched = { verified: result.verified };
    if (!result.verified) throw new CliError("timeout", "dispose verify failed: the session is still in the host's catalogue after the request — outcome unknown, do not retry blindly", { extra: { ...head, dispatched } });
    out.result({ ...head, dispatched });
  });
}
/** Remove one pending message from one session's chat (WRITE tier;
 *  src/unqueue.ts). Toggle's gate shape: keyed ticket in the unqueue
 *  domain over the envelope (host scope, session, pending id, kind),
 *  the write flag + the session allowlist, canary plan (the message
 *  must exist under the ticketed kind — a kind mismatch refuses and
 *  names the real kind), dispatch on the chat channel, verify by
 *  read-back. --dry-run connects, plans, and mints; it dispatches
 *  nothing. */
async function cmdUnqueue(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), pendingId = arg("--pending-id");
  const kindArg = arg("--kind") ?? "queued";
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  if (!hasTarget(rest) || !sessionUri || !pendingId || (kindArg !== "queued" && kindArg !== "steering") || (dryRun === (confirmSha !== undefined))) {
    throw usageError(`Usage: ${COMMANDS.unqueue.usage}`, "unqueue requires --tunnel or --url, --session, --pending-id and exactly one of --dry-run / --confirm-sha256; --kind is queued|steering");
  }
  const kind = kindArg as PendingKind;
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  const envelope: UnqueueTicketEnvelope = { v: 1, command: "unqueue", hostScope: scopeOf(host), sessionUri, pendingId, kind };
  const mintedTicket = dryRun ? mintUnqueueTicket(connectorDir, envelope) : undefined;
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { pendingId, kind }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "unqueue", unqueueTicketPreimage(envelope), { what: "unqueue ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planUnqueue(client, { sessionUri, pendingId, kind });
    try {
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${planned.plan.chatUri} pendingId=${pendingId} kind=${kind} ticketSha256=${ticketSha}`);
      const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, chat: planned.plan.chatUri, pendingId, kind, hostScope: envelope.hostScope, ticketSha256: ticketSha };
      if (dryRun) {
        const env = { channel: planned.plan.chatUri, action: planned.plan.action };
        if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing dispatched"); }
        else out.err("dry-run: nothing dispatched");
        out.result({ ...head, envelope: env, ticket: mintedTicket });
        return;
      }
      gate.channels.add(planned.plan.chatUri); // canary passed: allow exactly this chat, this connection
      attempt?.intent();
      const result = await dispatchUnqueue(client, planned, 15000, currentClientId);
      if (result.verified) attempt?.verified();
      out.line(`dispatched unqueue clientSeq=${result.clientSeq} verified=${result.verified}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}`);
      const dispatched = { clientSeq: result.clientSeq, verified: result.verified, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}) };
      if (!result.verified) throw result.rejection !== undefined
        ? new CliError("host-refused", `host refused the unqueue dispatch: ${result.rejection}`, { extra: { ...head, dispatched } })
        : new CliError("timeout", "unqueue verify failed: the pending message is still in chat state — do not retry blindly", { extra: { ...head, dispatched } });
      out.result({ ...head, dispatched });
    } finally {
      await planned.chatTracker.close().catch(() => {}); await planned.sessionTracker.close().catch(() => {});
    }
  });
}
/** Cancel one in-flight turn (WRITE tier; src/cancel.ts). Unqueue's
 *  gate shape, except the ticket envelope names the exact turn: a
 *  dry-run without --turn resolves the active turn first and mints
 *  over it; a live run requires --turn (the ticketed turn) so the
 *  canary can refuse a moved-on turn before the ticket is spent. */
async function cmdCancel(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), turnArg = arg("--turn");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  if (!hasTarget(rest) || !sessionUri || (dryRun === (confirmSha !== undefined)) || (!dryRun && !turnArg)) {
    throw usageError(`Usage: ${COMMANDS.cancel.usage}`, "cancel requires --tunnel or --url, --session and exactly one of --dry-run / --confirm-sha256; a live run also requires --turn <turnId> (the turn the ticket names)");
  }
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { turnId: turnArg ?? null }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planCancel(client, { sessionUri, turnId: turnArg ?? null });
    try {
      const envelope: CancelTicketEnvelope = { v: 1, command: "cancel", hostScope: scopeOf(host), sessionUri, turnId: planned.plan.turnId };
      const mintedTicket = dryRun ? mintCancelTicket(connectorDir, envelope) : undefined;
      if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "cancel", cancelTicketPreimage(envelope), { what: "cancel ticket" });
      const ticketSha = dryRun ? mintedTicket : confirmSha;
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${planned.plan.chatUri} turnId=${planned.plan.turnId} ticketSha256=${ticketSha}`);
      const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, chat: planned.plan.chatUri, turnId: planned.plan.turnId, hostScope: envelope.hostScope, ticketSha256: ticketSha };
      if (dryRun) {
        const env = { channel: planned.plan.chatUri, action: { type: "chat/turnCancelled", turnId: planned.plan.turnId, duration: planned.plan.durationMs } };
        if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing dispatched"); }
        else out.err("dry-run: nothing dispatched");
        out.result({ ...head, envelope: env, ticket: mintedTicket });
        return;
      }
      gate.channels.add(planned.plan.chatUri); // canary passed: allow exactly this chat, this connection
      attempt?.intent();
      const result = await dispatchCancel(client, planned, 15000, currentClientId);
      if (result.verified) attempt?.verified();
      out.line(`dispatched cancel clientSeq=${result.clientSeq} verified=${result.verified}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}`);
      const dispatched = { clientSeq: result.clientSeq, verified: result.verified, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}) };
      if (!result.verified) throw result.rejection !== undefined
        ? new CliError("host-refused", `host refused the cancel dispatch: ${result.rejection}`, { extra: { ...head, dispatched } })
        : new CliError("timeout", "cancel verify failed: the turn is still active in chat state — do not retry blindly", { extra: { ...head, dispatched } });
      out.result({ ...head, dispatched });
    } finally {
      await planned.chatTracker.close().catch(() => {}); await planned.sessionTracker.close().catch(() => {});
    }
  });
}
/** Mark one session read (or --unread) (WRITE tier; src/mark-read.ts).
 *  Archive's gate shape: keyed ticket in the mark-read domain over the
 *  envelope (host scope, session, target), the write flag + the
 *  session allowlist, canary plan (already in the target state
 *  refuses), dispatch, verify by read-back. --dry-run connects, plans,
 *  and mints; it dispatches nothing. */
async function cmdMarkRead(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  const isRead = !rest.includes("--unread");
  if (!hasTarget(rest) || !sessionUri || (dryRun === (confirmSha !== undefined))) {
    throw usageError(`Usage: ${COMMANDS["mark-read"].usage}`, "mark-read requires --tunnel or --url, --session and exactly one of --dry-run / --confirm-sha256");
  }
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  const envelope: MarkReadTicketEnvelope = { v: 1, command: "mark-read", hostScope: scopeOf(host), sessionUri, isRead };
  const mintedTicket = dryRun ? mintMarkReadTicket(connectorDir, envelope) : undefined;
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { isRead }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "mark-read", markReadTicketPreimage(envelope), { what: "mark-read ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planMarkRead(client, { sessionUri, isRead });
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} title=${JSON.stringify(planned.plan.title)} -> ${isRead ? "read" : "unread"} ticketSha256=${ticketSha}`);
    const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, title: planned.plan.title, isRead, hostScope: envelope.hostScope, ticketSha256: ticketSha };
    if (dryRun) {
      const env = { channel: sessionUri, action: planned.plan.action };
      if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing dispatched"); }
      else out.err("dry-run: nothing dispatched");
      await planned.tracker.close();
      out.result({ ...head, envelope: env, ticket: mintedTicket });
      return;
    }
    gate.channels.add(sessionUri); // canary passed: allow exactly this session, this connection
    attempt?.intent();
    const result = await dispatchMarkRead(client, planned, 15000, currentClientId);
    if (result.verified) attempt?.verified();
    out.line(`dispatched mark-read clientSeq=${result.clientSeq} verified=${result.verified}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}`);
    await planned.tracker.close();
    const dispatched = { clientSeq: result.clientSeq, verified: result.verified, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}) };
    if (!result.verified) throw result.rejection !== undefined
      ? new CliError("host-refused", `host refused the mark-read dispatch: ${result.rejection}`, { extra: { ...head, dispatched } })
      : new CliError("timeout", "mark-read verify failed: the read-back does not show the approved read state — do not retry blindly", { extra: { ...head, dispatched } });
    out.result({ ...head, dispatched });
  });
}
/** Set or clear one chat's host-held draft (WRITE tier; src/draft.ts).
 *  Prompt's gate shape on the chat channel: keyed ticket in the draft
 *  domain over the envelope (host scope, session, the text's sha256 —
 *  or null for --clear), the write flag + the session allowlist,
 *  canary plan (setting the held text, or clearing an absent draft,
 *  refuses), dispatch, verify by read-back. The text rides in a file
 *  and is never printed — length + sha256 only. --dry-run connects,
 *  plans, and mints; it dispatches nothing. */
async function cmdDraft(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), textFile = arg("--text-file");
  const clear = rest.includes("--clear");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  if (!hasTarget(rest) || !sessionUri || (clear === (textFile !== undefined)) || (dryRun === (confirmSha !== undefined))) {
    throw usageError(`Usage: ${COMMANDS.draft.usage}`, "draft requires --tunnel or --url, --session, exactly one of --text-file / --clear, and exactly one of --dry-run / --confirm-sha256");
  }
  const host = await resolveHost(rest);
  const text = clear ? undefined : await readCallerFile("--text-file", textFile as string);
  const textSha = text === undefined ? null : sha256Hex(text);
  const connectorDir = stateDir();
  const envelope: DraftTicketEnvelope = { v: 1, command: "draft", hostScope: scopeOf(host), sessionUri, textSha256: textSha, clear };
  const mintedTicket = dryRun ? mintDraftTicket(connectorDir, envelope) : undefined;
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { clear, textSha256: textSha, chars: text?.length ?? null }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "draft", draftTicketPreimage(envelope), { what: "draft ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planDraft(client, { sessionUri, text });
    try {
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${planned.plan.chatUri} ${clear ? "clear" : `set chars=${text?.length} textSha256=${textSha}`} ticketSha256=${ticketSha}`);
      const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, chat: planned.plan.chatUri, clear, textSha256: textSha, chars: text?.length ?? null, hostScope: envelope.hostScope, ticketSha256: ticketSha };
      if (dryRun) {
        // The envelope is shown with the draft text redacted (length +
        // sha only, like send's attachment redaction): the text is the
        // operator's, but no output of this verb ever carries it.
        const shownAction = clear ? planned.plan.action : { ...planned.plan.action, draft: { text: `<redacted sha256=${textSha} chars=${text?.length}>`, origin: { kind: "user" } } };
        const env = { channel: planned.plan.chatUri, action: shownAction };
        if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing dispatched"); }
        else out.err("dry-run: nothing dispatched");
        out.result({ ...head, envelope: env, ticket: mintedTicket });
        return;
      }
      gate.channels.add(planned.plan.chatUri); // canary passed: allow exactly this chat, this connection
      attempt?.intent();
      const result = await dispatchDraft(client, planned, 15000, currentClientId);
      if (result.verified) attempt?.verified();
      out.line(`dispatched draft clientSeq=${result.clientSeq} verified=${result.verified}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}`);
      const dispatched = { clientSeq: result.clientSeq, verified: result.verified, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}) };
      if (!result.verified) throw result.rejection !== undefined
        ? new CliError("host-refused", `host refused the draft dispatch: ${result.rejection}`, { extra: { ...head, dispatched } })
        : new CliError("timeout", "draft verify failed: the read-back does not show the approved draft state — do not retry blindly", { extra: { ...head, dispatched } });
      out.result({ ...head, dispatched });
    } finally {
      await planned.chatTracker.close().catch(() => {}); await planned.sessionTracker.close().catch(() => {});
    }
  });
}
/** Dispose one chat of a session (WRITE tier; src/dispose-chat.ts).
 *  Dispose's gate shape one level down: keyed ticket in the
 *  dispose-chat domain over the envelope (host scope, session, chat,
 *  force), the write flag + the session allowlist, canary plan (the
 *  chat must be one of the session's chats; a turn in flight on it
 *  refuses without --force), the disposeChat request gated on the
 *  exact chat channel, verified by reading the chat back out of the
 *  session's chat list. --chat omitted = the session's default chat,
 *  resolved at dry-run time so the ticket names the exact chat.
 *  --dry-run connects, plans, and mints; it sends nothing. */
async function cmdDisposeChat(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), chatArg = arg("--chat");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  const force = rest.includes("--force");
  if (!hasTarget(rest) || !sessionUri || (dryRun === (confirmSha !== undefined))) {
    throw usageError(`Usage: ${COMMANDS["dispose-chat"].usage}`, "dispose-chat requires --tunnel or --url, --session and exactly one of --dry-run / --confirm-sha256");
  }
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  // Live runs verify the ticket inside the connection, after the plan
  // resolves the chat: the envelope names the exact chat URI, which a
  // default-chat invocation only learns from the host. (Dispose's
  // envelope needs no host fact, so it verifies before connecting;
  // here the canary IS the resolution step, and the ticket is still
  // verified before anything is sent.)
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planDisposeChat(client, { sessionUri, chatUri: chatArg ?? null, force });
    try {
      const envelope: DisposeChatTicketEnvelope = { v: 1, command: "dispose-chat", hostScope: scopeOf(host), sessionUri, chatUri: planned.plan.chatUri, force };
      const mintedTicket = dryRun ? mintDisposeChatTicket(connectorDir, envelope) : undefined;
      if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { chat: planned.plan.chatUri, force }; }
      if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "dispose-chat", disposeChatTicketPreimage(envelope), { what: "dispose-chat ticket" });
      const ticketSha = dryRun ? mintedTicket : confirmSha;
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${planned.plan.chatUri}${planned.plan.isDefault ? " (default chat)" : ""}${planned.plan.busy ? " turn-in-flight" : ""}${force ? " force" : ""} ticketSha256=${ticketSha}`);
      const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, chat: planned.plan.chatUri, isDefault: planned.plan.isDefault, busy: planned.plan.busy, force, hostScope: envelope.hostScope, ticketSha256: ticketSha };
      if (dryRun) {
        const env = { channel: planned.plan.chatUri, method: "disposeChat" };
        if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing sent"); }
        else out.err("dry-run: nothing sent");
        out.result({ ...head, envelope: env, ticket: mintedTicket });
        return;
      }
      gate.channels.add(planned.plan.chatUri); // canary passed: allow exactly this chat, this connection
      attempt?.intent();
      const result = await dispatchDisposeChat(client, planned);
      if (result.verified) attempt?.verified();
      out.line(`dispose-chat requested chat=${planned.plan.chatUri} verified=${result.verified} (chat ${result.verified ? "gone from the session" : "STILL PRESENT"})`);
      const dispatched = { verified: result.verified };
      if (!result.verified) throw new CliError("timeout", "dispose-chat verify failed: the chat is still in the session's chat list after the request — outcome unknown, do not retry blindly", { extra: { ...head, dispatched } });
      out.result({ ...head, dispatched });
    } finally {
      await planned.chatTracker.close().catch(() => {}); await planned.sessionTracker.close().catch(() => {});
    }
  });
}
/** Reorder one chat's pending queue (WRITE tier; src/reorder.ts).
 *  Unqueue's gate shape: keyed ticket in the reorder domain over the
 *  envelope (host scope, session, the full id order — the ticket IS
 *  the permutation approved), the write flag + the session allowlist,
 *  canary plan (the order must be an exact permutation of the current
 *  queue and differ from it), dispatch on the chat channel, verify by
 *  reading the queue order back. --dry-run connects, plans, and
 *  mints; it dispatches nothing. */
async function cmdReorder(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), orderArg = arg("--order");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  const order = orderArg === undefined ? [] : orderArg.split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (!hasTarget(rest) || !sessionUri || order.length === 0 || (dryRun === (confirmSha !== undefined))) {
    throw usageError(`Usage: ${COMMANDS.reorder.usage}`, "reorder requires --tunnel or --url, --session, --order <id,id,…> and exactly one of --dry-run / --confirm-sha256");
  }
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  const envelope: ReorderTicketEnvelope = { v: 1, command: "reorder", hostScope: scopeOf(host), sessionUri, order };
  const mintedTicket = dryRun ? mintReorderTicket(connectorDir, envelope) : undefined;
  if (attempt) { attempt.ticket = confirmSha ?? null; attempt.session = sessionUri; attempt.params = { order: order.join(",") }; }
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "reorder", reorderTicketPreimage(envelope), { what: "reorder ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  await withHost(host, gate, async (client, tunnel) => {
    const planned = await planReorder(client, { sessionUri, order });
    try {
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${planned.plan.chatUri} current=${planned.plan.current.join(",")} -> order=${order.join(",")} ticketSha256=${ticketSha}`);
      const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, chat: planned.plan.chatUri, current: planned.plan.current, order, hostScope: envelope.hostScope, ticketSha256: ticketSha };
      if (dryRun) {
        const env = { channel: planned.plan.chatUri, action: planned.plan.action };
        if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing dispatched"); }
        else out.err("dry-run: nothing dispatched");
        out.result({ ...head, envelope: env, ticket: mintedTicket });
        return;
      }
      gate.channels.add(planned.plan.chatUri); // canary passed: allow exactly this chat, this connection
      attempt?.intent();
      const result = await dispatchReorder(client, planned, 15000, currentClientId);
      if (result.verified) attempt?.verified();
      out.line(`dispatched reorder clientSeq=${result.clientSeq} verified=${result.verified}${result.rejection !== undefined ? ` rejected=${JSON.stringify(result.rejection)}` : ""}`);
      const dispatched = { clientSeq: result.clientSeq, verified: result.verified, ...(result.rejection !== undefined ? { rejection: result.rejection } : {}) };
      if (!result.verified) throw result.rejection !== undefined
        ? new CliError("host-refused", `host refused the reorder dispatch: ${result.rejection}`, { extra: { ...head, dispatched } })
        : new CliError("timeout", "reorder verify failed: the read-back queue order is not the ticketed order — do not retry blindly", { extra: { ...head, dispatched } });
      out.result({ ...head, dispatched });
    } finally {
      await planned.chatTracker.close().catch(() => {}); await planned.sessionTracker.close().catch(() => {});
    }
  });
}
/** Spawn pre-flight (READ tier; src/resolve.ts): resolve a spawn spec
 *  against the host and render the effective config — provider, model,
 *  resolved defaults, host-unknown fields named — WITHOUT creating a
 *  session. From a spec file (--spec-file, the spawn spec shape) or
 *  from loose flags (--provider / --working-directory / --config-file).
 *  With --property, answers that schema property's dynamic values
 *  (sessionConfigCompletions) instead. A host refusal of the resolve
 *  classifies host-refused like any other request's. */
async function cmdResolve(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const specFile = arg("--spec-file"), configFile = arg("--config-file"), property = arg("--property");
  if (!hasTarget(rest) || (specFile !== undefined && (arg("--provider") !== undefined || arg("--working-directory") !== undefined || configFile !== undefined))) {
    throw usageError(`Usage: ${COMMANDS.resolve.usage}`, "resolve requires --tunnel or --url, and either --spec-file or the loose flags (--provider / --working-directory / --config-file), not both");
  }
  const host = await resolveHost(rest);
  let input: ResolveInput;
  if (specFile !== undefined) {
    const spec = parseSpawnSpec(await readCallerFile("--spec-file", specFile), specFile);
    input = { ...(spec.provider ? { provider: spec.provider } : {}), ...(spec.workingDirectories?.[0] ? { workingDirectory: spec.workingDirectories[0] } : {}), ...(spec.config !== undefined ? { config: spec.config } : {}) };
  } else {
    let config: Record<string, unknown> | undefined;
    if (configFile !== undefined) {
      const text = await readCallerFile("--config-file", configFile);
      try { config = JSON.parse(text) as Record<string, unknown>; } catch { throw new CliError("usage", `--config-file ${configFile}: not valid JSON`); }
      if (typeof config !== "object" || config === null || Array.isArray(config)) throw new CliError("usage", `--config-file ${configFile}: must be a JSON object`);
    }
    input = { ...(arg("--provider") ? { provider: arg("--provider") } : {}), ...(arg("--working-directory") ? { workingDirectory: arg("--working-directory") } : {}), ...(config !== undefined ? { config } : {}) };
  }
  await withHost(host, undefined, async (client, tunnel) => {
    if (property !== undefined) {
      const items = await fetchConfigCompletions(client, { ...input, property, ...(arg("--query") !== undefined ? { query: arg("--query") } : {}) });
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) property=${property} values=${items.length}`);
      for (const it of items) out.line(`  ${it.value} — ${it.label}${it.description ? ` (${it.description})` : ""}`);
      out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, property, items });
      return;
    }
    const rendered = renderResolution(input, await resolveConfig(client, input));
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) resolved${input.provider ? ` provider=${input.provider}` : " (no provider in spec)"}${input.workingDirectory ? ` workingDirectory=${input.workingDirectory}` : ""}`);
    for (const line of formatResolution(rendered)) out.line(line);
    out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, input: { provider: input.provider ?? null, workingDirectory: input.workingDirectory ?? null, configKeys: Object.keys(input.config ?? {}) }, resolution: rendered });
  });
}
/** Automations read half (READ tier; src/automations.ts): visibility
 *  into host-side work no client spawned. Three forms:
 *  `automations list` — the saved catalogue (definition, enabled,
 *  next run, run counts); `automations triggers [--provider]` — the
 *  event-trigger types available for authoring; `automations runs
 *  --automation <uri>` — one automation's retained run window, after
 *  a fetchAutomationRuns page load. No automation writes exist. */
async function cmdAutomations(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const [sub] = positionalsOf("automations", rest);
  if (!hasTarget(rest) || (sub !== "list" && sub !== "triggers" && sub !== "runs") || (sub === "runs" && arg("--automation") === undefined)) {
    throw usageError(`Usage: ${COMMANDS.automations.usage}`, "automations requires --tunnel or --url and a subcommand: list | triggers [--provider] | runs --automation <ahp-automation:/…>");
  }
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, tunnel) => {
    if (sub === "triggers") {
      const defs = await listTriggerDefinitions(client, { ...(arg("--provider") ? { provider: arg("--provider") } : {}) });
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) triggerDefinitions=${defs.length}`);
      for (const d of defs) out.line(formatTriggerDefinition(d));
      out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, triggerDefinitions: defs });
      return;
    }
    const tracker = await subscribeAutomations(client);
    if (!tracker) throw new CliError("host-error", "no automations snapshot from the host (the ahp-automations:// channel returned no state)");
    try {
      if (sub === "list") {
        const entries = tracker.state.entries ?? [];
        out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) automations=${entries.length}`);
        for (const e of entries) out.line(formatAutomationEntry(e));
        out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, automations: entries });
        return;
      }
      const uri = arg("--automation") as string;
      const { entry, pageLanded } = await fetchAutomationRuns(client, tracker, uri);
      if (!entry) throw new CliError("host-error", `no automation ${uri} in the host's catalogue`);
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) automation=${uri} runs=${entry.runs.length} pageLanded=${pageLanded}${entry.runsNextCursor ? " (older runs remain — rerun to page further)" : ""}`);
      for (const r of entry.runs) out.line(formatAutomationRun(r));
      out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, automation: uri, pageLanded, runs: entry.runs, runsNextCursor: entry.runsNextCursor ?? null });
    } finally { await tracker.close().catch(() => {}); }
  });
}
/** The file channel (src/files.ts): host-side resources by URI.
 *  Read subcommands (list/resolve/read) are READ tier. Write
 *  subcommands (write/mkdir/move/copy/delete) are WRITE tier with
 *  the family shape: keyed ticket in the `files` domain over the
 *  envelope (host scope, operation, exact URI(s), content sha256,
 *  every conditional guard), the write flag, canary plan, the
 *  transport gate keyed on the exact target URI(s) — never the
 *  constant root channel — and verify by readback. No session
 *  allowlist applies (there is no session); the ticket + URI gate
 *  are the authorization, and the host's own grant/fileAccess
 *  refusal (-32009) surfaces as host-refused, never retried around.
 *  --dry-run connects, canaries, and mints; it sends no write. For
 *  delete the dry-run names the actual contents. */
async function cmdFiles(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const [sub] = positionalsOf("files", rest);
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256");
  const isRead = (FILES_READ_SUBCOMMANDS as readonly string[]).includes(sub ?? "");
  const isWrite = (FILES_WRITE_SUBCOMMANDS as readonly string[]).includes(sub ?? "");
  const uri = arg("--uri"), source = arg("--source"), destination = arg("--destination");
  const fromFile = arg("--from-file"), outFile = arg("--out");
  const createOnly = rest.includes("--create-only"), ifMatch = arg("--if-match") ?? null;
  const failIfExists = rest.includes("--fail-if-exists"), recursive = rest.includes("--recursive");
  const usage = (reason: string) => usageError(`Usage: ${COMMANDS.files.usage}`, reason);
  if (!hasTarget(rest) || (!isRead && !isWrite)) {
    throw usage("files requires --tunnel or --url and a subcommand: list | resolve | read | watch | write | mkdir | move | copy | delete");
  }
  if (isRead && (dryRun || confirmSha !== undefined)) throw usage(`files ${sub} is READ tier — --dry-run/--confirm-sha256 apply only to the write subcommands`);
  if (isWrite && (dryRun === (confirmSha !== undefined))) throw usage(`files ${sub} requires exactly one of --dry-run / --confirm-sha256`);
  // Per-subcommand flag discipline: a flag the subcommand does not
  // take is a usage error, never silently ignored (a --recursive on
  // a write, a --fail-if-exists on a delete, would otherwise read as
  // a guard the ticket does not carry).
  const COMMON = ["--tunnel", "--url", "--token-file", "--wire", "--allow-host-mismatch", "--no-token", "--json"];
  const ALLOWED: Record<string, string[]> = {
    list: ["--uri"], resolve: ["--uri"], read: ["--uri", "--out"],
    watch: ["--uri", "--recursive", "--timeout"],
    write: ["--uri", "--from-file", "--create-only", "--if-match", "--dry-run", "--confirm-sha256"],
    mkdir: ["--uri", "--dry-run", "--confirm-sha256"],
    move: ["--source", "--destination", "--fail-if-exists", "--dry-run", "--confirm-sha256"],
    copy: ["--source", "--destination", "--fail-if-exists", "--dry-run", "--confirm-sha256"],
    delete: ["--uri", "--recursive", "--dry-run", "--confirm-sha256"],
  };
  for (const tok of rest) {
    if (tok.startsWith("--") && !COMMON.includes(tok) && !ALLOWED[sub].includes(tok)) {
      throw usage(`files ${sub} does not take ${tok}`);
    }
  }
  if ((sub === "list" || sub === "resolve" || sub === "read" || sub === "watch" || sub === "write" || sub === "mkdir" || sub === "delete") && !uri) {
    throw usage(`files ${sub} requires --uri <uri>`);
  }
  if (sub === "write" && !fromFile) throw usage("files write requires --from-file <path> (content rides in a file, never argv)");
  if (sub === "write" && createOnly && ifMatch !== null) throw usage("files write takes --create-only or --if-match <etag>, not both");
  if ((sub === "move" || sub === "copy") && (!source || !destination)) throw usage(`files ${sub} requires --source <uri> and --destination <uri>`);

  const host = await resolveHost(rest);

  if (isRead) {
    await withHost(host, undefined, async (client, tunnel) => {
      if (sub === "watch") {
        const timeoutArg = arg("--timeout");
        const timeoutSecs = timeoutArg === undefined ? 30 : Number.parseInt(timeoutArg, 10);
        if (!Number.isInteger(timeoutSecs) || timeoutSecs < 1) throw usage("files watch --timeout must be a positive integer (seconds)");
        const watched = await watchResource(client, { uri: uri as string, recursive, timeoutMs: timeoutSecs * 1000 });
        const head = { host: tunnel.name, tunnelId: tunnel.tunnelId, uri, recursive, channel: watched.channel, rootState: watched.rootState };
        if (watched.timedOut) {
          throw new CliError("timeout", `files watch: no change under ${uri} within ${timeoutSecs}s`, { extra: { ...head, changes: [], timedOut: true } });
        }
        // Verify the batch by readback: added/updated resolve,
        // deleted does not. A mismatch is reported, not hidden —
        // the batch is the host's claim, the resolve is the check.
        const readback = [];
        for (const c of watched.changes) {
          const resolved = await resolveResource(client, c.uri).catch(() => null);
          readback.push({ uri: c.uri, type: c.type, resolves: resolved !== null, consistent: c.type === "deleted" ? resolved === null : resolved !== null });
        }
        out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) watch uri=${uri} recursive=${recursive} changes=${watched.changes.length}`);
        for (const r of readback) out.line(`  ${r.type} ${r.uri} resolves=${r.resolves}${r.consistent ? "" : " INCONSISTENT"}`);
        out.result({ ...head, changes: watched.changes, readback, timedOut: false });
        return;
      }
      if (sub === "list") {
        const entries = await listResources(client, uri as string);
        out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) uri=${uri} entries=${entries.length}`);
        for (const e of entries) out.line(formatEntry(e));
        out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, uri, entries });
        return;
      }
      if (sub === "resolve") {
        const resolved = await resolveResource(client, uri as string);
        out.line(resolved
          ? `Host: ${tunnel.name} (${tunnel.tunnelId}) ${formatResolved(resolved)}`
          : `Host: ${tunnel.name} (${tunnel.tunnelId}) absent uri=${uri}`);
        out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, uri, resolved });
        return;
      }
      // read
      const read = await readResource(client, uri as string);
      const head = { host: tunnel.name, tunnelId: tunnel.tunnelId, uri, bytes: read.bytes.length, sha256: read.sha256, encoding: read.encoding, contentType: read.contentType };
      if (outFile) {
        try { await writeFile(outFile, read.bytes); } catch (e) { throw callerPathError(e, "--out", outFile); }
        out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) uri=${uri} bytes=${read.bytes.length} sha256=${read.sha256} -> ${outFile}`);
        out.result({ ...head, out: outFile });
        return;
      }
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) uri=${uri} bytes=${read.bytes.length} sha256=${read.sha256}`);
      if (!out.json) {
        let text: string | null = null;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes); } catch { text = null; }
        if (text !== null) console.log(text);
        else out.line(`content: binary (${read.contentType ?? "unknown type"}) — use --out <path> for the exact bytes`);
      }
      out.result({ ...head, dataBase64: read.bytes.toString("base64") });
    });
    return;
  }

  const operation = sub as FilesOperation;
  let content: Buffer | undefined;
  if (operation === "write") {
    try { content = await readFile(fromFile as string); }
    catch (e) { throw callerPathError(e, "--from-file", fromFile as string); }
  }
  const contentSha256 = content ? createHash("sha256").update(content).digest("hex") : null;
  const connectorDir = stateDir();
  const envelope: FilesTicketEnvelope = {
    v: 1, command: "files", operation, hostScope: scopeOf(host),
    uri: operation === "move" || operation === "copy" ? null : (uri as string),
    source: operation === "move" || operation === "copy" ? (source as string) : null,
    destination: operation === "move" || operation === "copy" ? (destination as string) : null,
    contentSha256,
    bytes: content ? content.length : null,
    encoding: operation === "write" ? "base64" : null,
    mode: operation === "write" ? "truncate" : null,
    createOnly: operation === "write" ? createOnly : null,
    ifMatch: operation === "write" ? ifMatch : null,
    failIfExists: operation === "move" || operation === "copy" ? failIfExists : null,
    recursive: operation === "delete" ? recursive : null,
  };
  const mintedTicket = dryRun ? mintFilesTicket(connectorDir, envelope) : undefined;
  if (attempt) {
    attempt.ticket = confirmSha ?? null;
    attempt.params = {
      operation, uri: envelope.uri, source: envelope.source, destination: envelope.destination,
      contentSha256, bytes: envelope.bytes, createOnly: envelope.createOnly, ifMatch,
      failIfExists: envelope.failIfExists, recursive: envelope.recursive,
    };
  }
  const { gate } = loadWriteGate(connectorDir);
  gate.resourceUris = new Set<string>();
  if (!dryRun && !gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
  if (!dryRun && confirmSha !== undefined) verifyAndConsumeTicket(connectorDir, confirmSha, "files", filesTicketPreimage(envelope), { what: "files ticket" });
  const ticketSha = dryRun ? mintedTicket : confirmSha;
  const targetDesc = operation === "move" || operation === "copy" ? `${source} -> ${destination}` : (uri as string);
  const guardDesc = operation === "write" ? (createOnly ? " createOnly" : ifMatch !== null ? ` ifMatch=${ifMatch}` : " unguarded")
    : operation === "move" || operation === "copy" ? (failIfExists ? " failIfExists" : " overwrite-allowed")
    : operation === "delete" ? ` recursive=${recursive}` : "";

  await withHost(host, gate, async (client, tunnel) => {
    // Canary plan first (reads only); the gate opens on exactly the
    // envelope's URI(s) only after it passes.
    let planSummary: Record<string, unknown> = {};
    let planLines: string[] = [];
    let dispatch: () => Promise<Record<string, unknown>>;
    if (operation === "write") {
      const plan = await planFilesWrite(client, { uri: uri as string, createOnly, ifMatch });
      planSummary = { existing: plan.existing };
      planLines = [plan.existing ? `existing: ${formatResolved(plan.existing)} (will be replaced)` : "existing: absent (new file)"];
      dispatch = async () => ({ ...await dispatchFilesWrite(client, { uri: uri as string, data: content as Buffer, contentSha256: contentSha256 as string, createOnly, ifMatch }) });
    } else if (operation === "mkdir") {
      const plan = await planFilesMkdir(client, { uri: uri as string });
      planSummary = { existing: plan.existing };
      dispatch = async () => ({ ...await dispatchFilesMkdir(client, { uri: uri as string }) });
    } else if (operation === "move" || operation === "copy") {
      const plan = await planFilesMoveCopy(client, { operation, source: source as string, destination: destination as string, failIfExists });
      planSummary = { source: plan.source, destinationExisting: plan.destination };
      planLines = [
        `source: ${formatResolved(plan.source)}`,
        plan.destination ? `destination: ${formatResolved(plan.destination)} (will be overwritten)` : "destination: absent",
      ];
      dispatch = async () => ({ ...await dispatchFilesMoveCopy(client, { operation, source: source as string, destination: destination as string, failIfExists, plan }) });
    } else {
      const plan = await planFilesDelete(client, { uri: uri as string, recursive });
      planSummary = {
        target: plan.target,
        directEntries: plan.entries === null ? null : plan.entries.length,
        entryNames: plan.entries === null ? null : plan.entries.slice(0, 50).map((e) => e.name),
        entryNamesTruncated: plan.entries !== null && plan.entries.length > 50,
      };
      planLines = formatDeletePlan(plan, uri as string);
      dispatch = async () => ({ ...await dispatchFilesDelete(client, { uri: uri as string, recursive }) });
    }
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) files ${operation} ${targetDesc}${guardDesc}${operation === "write" ? ` bytes=${envelope.bytes} contentSha256=${contentSha256}` : ""} ticketSha256=${ticketSha}`);
    for (const l of planLines) out.line(l);
    const head = {
      dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, operation,
      uri: envelope.uri, source: envelope.source, destination: envelope.destination,
      contentSha256, bytes: envelope.bytes,
      createOnly: envelope.createOnly, ifMatch: envelope.ifMatch,
      failIfExists: envelope.failIfExists, recursive: envelope.recursive,
      hostScope: envelope.hostScope, ticketSha256: ticketSha, plan: planSummary,
    };
    if (dryRun) {
      const method = { write: "resourceWrite", mkdir: "resourceMkdir", move: "resourceMove", copy: "resourceCopy", delete: "resourceDelete" }[operation];
      const params: Record<string, unknown> = operation === "move" || operation === "copy"
        ? { channel: "ahp-root://", source, destination, ...(failIfExists ? { failIfExists: true } : {}) }
        : operation === "write"
          ? { channel: "ahp-root://", uri, data: `<redacted sha256=${contentSha256} bytes=${envelope.bytes}>`, encoding: "base64", mode: "truncate", ...(createOnly ? { createOnly: true } : {}), ...(ifMatch !== null ? { ifMatch } : {}) }
          : { channel: "ahp-root://", uri, ...(operation === "delete" && recursive ? { recursive: true } : {}) };
      const env = { method, params };
      if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing sent"); }
      else out.err("dry-run: nothing sent");
      out.result({ ...head, envelope: env, ticket: mintedTicket });
      return;
    }
    for (const t of filesTargetUris(envelope)) gate.resourceUris?.add(t);
    attempt?.intent();
    const result = await dispatch();
    if (result.verified === true) attempt?.verified();
    out.line(`files ${operation} ${targetDesc} verified=${result.verified}`);
    if (result.verified !== true) {
      throw new CliError("timeout", `files ${operation} verify failed: the read-back does not show the ticketed end state for ${targetDesc} — outcome unknown, do not retry blindly`, { extra: { ...head, dispatched: result } });
    }
    out.result({ ...head, dispatched: result });
  });
}
/** Session changesets (READ tier): the list, or one file's content
 *  with --file. See src/changes.ts. */
async function cmdChanges(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), file = arg("--file");
  if (!hasTarget(rest) || !sessionUri) throw usageError(`Usage: ${COMMANDS.changes.usage}`, "changes requires --tunnel or --url and --session");
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, tunnel) => {
    if (file) {
      const c = await readChangeFile(client, sessionUri, file);
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} changeset=${c.changesetUri} file=${c.file.path} status=${c.file.status} side=${c.side}`);
      if (c.contentError) out.line(`content: host read failed: ${c.contentError}`);
      else if (c.text === null) out.line(`content: binary (${c.encoding ?? "unknown encoding"}${c.contentType ? `, ${c.contentType}` : ""}) — not printed`);
      else if (!out.json) console.log(c.text);
      out.result({ session: sessionUri, host: tunnel.name, tunnelId: tunnel.tunnelId, ...c });
      return;
    }
    const view = await readChanges(client, sessionUri);
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} changesets=${view.changesets.length}`);
    for (const cs of view.changesets) {
      out.line(`changeset ${JSON.stringify(cs.label)} kind=${cs.changeKind ?? "?"} ${cs.templated ? `template=${cs.uriTemplate} (not expanded)` : `uri=${cs.uri} status=${cs.status ?? "?"} files=${cs.files?.length ?? "?"}`}${cs.error ? ` error=${JSON.stringify(cs.error)}` : ""}`);
      for (const f of cs.files ?? []) out.line(`  ${f.status} ${f.path}${f.additions !== null || f.deletions !== null ? ` +${f.additions ?? 0}/-${f.deletions ?? 0}` : ""}${f.reviewed ? " reviewed" : ""}`);
    }
    out.result({ session: sessionUri, host: tunnel.name, tunnelId: tunnel.tunnelId, changesets: view.changesets });
  });
}
/** The spawn spec `exec` synthesizes: the agent URI only — provider
 *  and model stay the caller's explicit choice via --model (applied at
 *  prompt time, as spawn-send does), never silently inherited. */
export function buildExecSpec(agent: string | undefined): SpawnSpec {
  return agent ? { agent } : {};
}
/** exec's ticket preimage: the spawn-send preimage shape over the
 *  synthesized spec's canonical text + the question text. */
export function execTicketPreimage(specText: string, text: string): string {
  return `${specText}\n${text}`;
}
/** One-shot question (spawn + send + settle + archive): composes the
 *  spawn-send machinery end to end — the spawn-send ticket covers the
 *  whole composite, the spawn gate covers create/send, and the dispose
 *  leg archives on the same connection (the protocol has no delete
 *  verb). A settle timeout fails the run and leaves the session
 *  unarchived, named in the error — spawn-send's precedent. */
async function cmdExec(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const [text] = positionalsOf("exec", rest);
  const ticketSha = arg("--ticket-sha256");
  const timeoutMs = Number(arg("--timeout-ms") ?? 600_000);
  const dryRun = rest.includes("--dry-run");
  if (!hasTarget(rest) || !text || (!dryRun && !ticketSha)) {
    throw usageError(`Usage: ${COMMANDS.exec.usage}`, "exec requires --tunnel or --url, <text> and --ticket-sha256 (live runs; --dry-run mints the ticket)");
  }
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  const specText = canonicalJson(buildExecSpec(arg("--agent")));
  const ticketPreimage = execTicketPreimage(specText, text);
  if (ticketSha !== undefined) verifyTicket(connectorDir, ticketSha, "spawn-send", ticketPreimage, { what: "spawn-send ticket" });
  const spec = parseSpawnSpec(specText, "exec");
  if (attempt) attempt.ticket = ticketSha ?? null;
  const bound = hostBoundTicket(out, rest, host, { command: "spawn-send", spec, text }, dryRun, { consume: false });
  const reg = preflightRegistration(spec, host, connectorDir);
  if (!dryRun && bound.confirmSha256) assertConfirmUnspent(connectorDir, bound.confirmSha256);
  if (!dryRun && ticketSha !== undefined) consumeTicket(connectorDir, ticketSha);
  if (!dryRun && bound.confirmSha256) consumeTicket(connectorDir, bound.confirmSha256);
  const minted = dryRun ? mintTicket(connectorDir, "spawn-send", ticketPreimage) : undefined;
  if (minted) out.line(`ticket: ${minted}`);
  const sessionUri = `ahp-session:/${randomUUID()}`;
  const chatUri = `ahp-chat:/${randomUUID()}`;
  if (attempt) {
    const m = loadModelSelection(rest); const effort = m?.config?.reasoningEffort;
    attempt.session = sessionUri;
    attempt.params = { model: m?.id ?? null, effort: typeof effort === "string" ? effort : null, timeoutMs };
  }
  const result = await afterGates(out, dryRun, GATES_OFF_SPAWN, () => withSpawnGate(connectorDir, [sessionUri, chatUri], dryRun, (gate) =>
    withHost(host, gate, async (client, tunnel): Promise<Record<string, unknown>> => {
      const createParams = buildCreateSessionParams(sessionUri, spec);
      const model = loadModelSelection(rest);
      const textSha = sha256Hex(text);
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) would create ${JSON.stringify(createParams)} then send textSha256=${textSha} chars=${text.length}${modelNote(model)}${spec.agent ? ` agent=${spec.agent}` : ""} then archive`);
      const head: Record<string, unknown> = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, create: createParams, textSha256: textSha, chars: text.length, model: modelJson(model), agent: spec.agent ?? null, ...(minted ? { ticket: minted } : {}) };
      if (dryRun || !gate) { out.line("dry-run: nothing created, nothing sent"); return { ...head, ...bound, build: registrationPreview(reg) }; }
      attempt?.intent();
      await client.request("createSession", createParams as never);
      attempt?.accepted();
      const registered = registerSpawn(out, "spawn-send", sessionUri, reg);
      Object.assign(head, { build: registered.build, ledger: registered.ledger });
      const { result: sub } = await client.subscribe(sessionUri);
      const state = (sub as { snapshot: { state: SessionState } }).snapshot.state;
      const hasChat = Boolean(state.defaultChat ?? state.chats?.[0]?.resource);
      if (!hasChat) {
        attempt?.dispatchAgain();
        await client.request("createChat", { channel: sessionUri, chat: chatUri } as never);
        attempt?.accepted();
        out.line(`created chat=${chatUri} (session had none)`);
        head.createdChat = chatUri;
      }
      await client.unsubscribe(sessionUri).catch(() => {});
      const lbl = labelOfSpec(spec);
      if (lbl) {
        const labelled = await applyLabel(client, sessionUri, lbl);
        out.line(`label ${JSON.stringify(labelled.label)} applied labelled=${labelled.labelled}`);
        head.label = labelled;
      }
      const planned = await planPrompt(client, { sessionUri, text, model, agent: spec.agent });
      gate.channels.add(planned.plan.chatUri);
      attempt?.dispatchAgain();
      const dispatched = await dispatchPrompt(client, planned);
      if (dispatched.verified) attempt?.verified();
      out.line(`created session=${sessionUri} chat=${planned.plan.chatUri} turnId=${dispatched.turnId} verified=${dispatched.verified}`);
      Object.assign(head, { session: sessionUri, chat: planned.plan.chatUri, turnId: dispatched.turnId, verified: dispatched.verified });
      if (!dispatched.verified) {
        await planned.chatTracker.close(); await planned.sessionTracker.close();
        throw new CliError("timeout", "verify timeout: outcome UNKNOWN — do not retry without explicit approval", { extra: head });
      }
      const deadline = Date.now() + timeoutMs;
      let sawActive = false; let timedOut = false; let status = "unknown";
      for (;;) {
        status = decodeStatus(planned.sessionTracker.state.status as unknown as number).ahpStatus;
        const activeTurn = (planned.chatTracker.state as { activeTurn?: unknown }).activeTurn;
        if (activeTurn || status === "in_progress") sawActive = true;
        if (sawActive && !activeTurn && status !== "in_progress") break;
        if (Date.now() >= deadline) { timedOut = true; break; }
        await new Promise((r) => setTimeout(r, 500));
      }
      head.settled = { status, timedOut };
      if (timedOut) {
        await planned.chatTracker.close(); await planned.sessionTracker.close();
        throw new CliError("timeout", `turn did not settle within ${timeoutMs}ms (status=${status}); session ${sessionUri} left unarchived`, { exitCode: 2, extra: head, quietHuman: true });
      }
      const turns = collectTurnTexts(planned.chatTracker.state.turns ?? [], Number.MAX_SAFE_INTEGER);
      const reply = [...turns].reverse().find((t) => t.agentText.trim())?.agentText.trim() ?? "";
      await planned.chatTracker.close(); await planned.sessionTracker.close();
      out.line(`settled session=${sessionUri} status=${status}`);
      // Dispose leg: archive on this same connection/gate (the spawn
      // gate already allowlists this session URI).
      const plannedArchive = await planArchive(client, { sessionUri, isArchived: true });
      attempt?.dispatchAgain();
      const arch = await dispatchArchive(client, plannedArchive);
      await plannedArchive.tracker.close();
      Object.assign(head, { reply, archived: arch.verified, archiveClientSeq: arch.clientSeq });
      if (!arch.verified) throw new CliError("timeout", `archive verify timeout for ${sessionUri}: the reply was received but the dispose is unconfirmed — check the session with state`, { extra: head });
      if (arch.verified) attempt?.verified();
      out.line(`session: ${sessionUri}`);
      out.line(`reply: ${reply}`);
      out.line(`archived: true`);
      return head;
    }, registrationAfterPick(reg))));
  out.result(result);
}
/** List agents + models + per-model config schemas from root state (read-only).
 *  Model/effort selection is per-message (Message.model = ModelSelection
 *  {id, config}); this is how a sender picks intentionally instead of
 *  relying on host defaults (2026-12-03: spawns without a model failed
 *  until the user clicked Try Again, which supplies one). */
async function cmdModels(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, tunnel) => {
    const { result } = await client.subscribe("ahp-root://");
    const state = (result as { snapshot: { state: { agents?: Array<{ provider: string; displayName: string; models: Array<{ id: string; name: string; configSchema?: unknown }> }> } } }).snapshot.state;
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId})`);
    for (const a of state.agents ?? []) {
      out.line(`agent provider=${a.provider} name=${a.displayName}`);
      for (const m of a.models ?? []) {
        out.line(`  model id=${m.id} name=${m.name}`);
        if (m.configSchema) out.line(`    configSchema=${JSON.stringify(m.configSchema)}`);
      }
    }
    out.result({
      host: tunnel.name, tunnelId: tunnel.tunnelId,
      agents: (state.agents ?? []).map((a) => ({ provider: a.provider, displayName: a.displayName, models: (a.models ?? []).map((m) => ({ id: m.id, name: m.name, ...(m.configSchema ? { configSchema: m.configSchema } : {}) })) })),
    });
  });
}
/** List custom agents from a session's customizations (read-only).
 *  Custom agents live on session state, not root — without --session the
 *  most recently modified session is used. Selection is per-message
 *  (Message.agent = {uri}); see docs/agent-selection.md. */
/** The root state's active-session list, normalized defensively
 *  The protocol type says an array, but the SDK demo host
 *  sends a non-array shape (a keyed map) and the old spread crashed
 *  with a raw TypeError on every root-form `agents` call. Accept an
 *  array as-is; a plain object contributes its values; anything else
 *  is no list at all. Entries without a string `resource` are dropped
 *  — a malformed entry is not a session to pick. Exported for tests. */
export function rootActiveSessions(root: unknown): Array<{ resource: string; modifiedAt?: string }> {
  const raw = (root as { activeSessions?: unknown } | null)?.activeSessions;
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : [];
  return list.filter((e): e is { resource: string; modifiedAt?: string } =>
    !!e && typeof e === "object" && typeof (e as { resource?: unknown }).resource === "string");
}

async function cmdAgents(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  let sessionUri = arg("--session");
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, tunnel) => {
    if (!sessionUri) {
      const { result } = await client.subscribe("ahp-root://");
      const root = (result as { snapshot: { state: unknown } }).snapshot.state;
      const sessions = rootActiveSessions(root).sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
      sessionUri = sessions[0]?.resource;
      if (!sessionUri) {
        // The SDK host's root state carries activeSessions as a COUNT
        // (root/activeSessionsChanged announces a number), not the
        // summary map the host serves — no list to pick from there. The
        // catalogue method is the next source: pick the most recently
        // modified session it lists.
        const listed = await listAllSessions(client).catch(() => []);
        sessionUri = [...listed].sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""))[0]?.resource;
      }
      if (!sessionUri) {
        // Last source: this CLI's own spawn ledger for this host. On
        // the SDK demo host the catalogue lists only sessions the
        // backend has persisted (a fresh spawn is invisible to it),
        // while the ledger knows exactly what this CLI created here —
        // the same merge the `sessions` verb enumerates by.
        const { entries } = readSpawnLedger(stateDir());
        const mine = ledgerForHost(entries, host, tunnel);
        sessionUri = [...mine].sort((a, b) => b.spawnedAt.localeCompare(a.spawnedAt))[0]?.sessionUri;
      }
      if (!sessionUri) throw new CliError("host-error", "no sessions on host to read customizations from; pass --session");
    }
    const { result } = await client.subscribe(sessionUri);
    const state = (result as { snapshot: { state: SessionState } }).snapshot.state;
    const agents = listCustomAgents(state);
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} agents=${agents.length}`);
    for (const a of agents) {
      out.line(`agent name=${a.name} id=${a.id}${a.model ? ` modelPin=${a.model}` : ""}${a.enabled ? "" : " (disabled)"}`);
      if (a.description) out.line(`  ${a.description.replace(/\s+/g, " ").slice(0, 160)}`);
    }
    out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, agents });
  });
}
/** Block until a session reaches a target status. Exit 0 reached, 2 timeout.
 *  `--until gate` watches the chat's active turn for an open gate (input
 *  request / tool call pending confirmation) instead of the status bits. */
async function cmdWait(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session");
  const untilArg = arg("--until") ?? "any";
  const timeoutSecs = Number(arg("--timeout") ?? "600");
  if (!hasTarget(rest) || !sessionUri || !(WAIT_TARGETS as readonly string[]).includes(untilArg) || !(timeoutSecs > 0)) {
    throw usageError("Usage: ahp-devtunnel-cli wait (--tunnel <name|id> | --url <ws(s)://host:port>) --session <ahp-session:/…> [--until idle|input-needed|gate|any] [--timeout <secs>]", "wait requires --tunnel or --url, and --session; --until idle|input-needed|gate|any; --timeout > 0");
  }
  const host = await resolveHost(rest);
  if (untilArg === "gate") {
    await withHost(host, undefined, async (client) => {
      const r = await waitForGate(client, sessionUri, { timeoutMs: timeoutSecs * 1000 });
      out.line(`${r.reached ? "reached" : "TIMEOUT"} gates=${r.gates.length}${r.gates.length ? ` (${r.gates.map((g) => `${g.kind}:${g.id}`).join(", ")})` : ""} status=${r.status} title=${JSON.stringify(r.title)} waited=${Math.round(r.waitedMs / 1000)}s`);
      const body = { session: sessionUri, until: untilArg, reached: r.reached, status: r.status, title: r.title, waitedMs: r.waitedMs, chat: r.chatUri, gates: r.gates };
      if (!r.reached) throw new CliError("timeout", `session did not reach an open gate within ${timeoutSecs}s (status=${r.status})`, { exitCode: 2, extra: body, quietHuman: true });
      out.result(body);
    });
    return;
  }
  await withHost(host, undefined, async (client) => {
    const r = await waitForSessionStatus(client, sessionUri, { until: untilArg as WaitTarget, timeoutMs: timeoutSecs * 1000 });
    out.line(`${r.reached ? "reached" : "TIMEOUT"} status=${r.status} title=${JSON.stringify(r.title)} waited=${Math.round(r.waitedMs / 1000)}s`);
    const body = { session: sessionUri, until: untilArg, reached: r.reached, status: r.status, title: r.title, waitedMs: r.waitedMs };
    // Timeout: exit 2, the TIMEOUT line above is the only human output (human-mode behaviour).
    if (!r.reached) throw new CliError("timeout", `session did not reach ${untilArg} within ${timeoutSecs}s (status=${r.status})`, { exitCode: 2, extra: body, quietHuman: true });
    out.result(body);
  });
}
/** Watch defaults: bounded unless --follow is given. */
const WATCH_DEFAULT_TIMEOUT_SECS = 600;
const WATCH_DEFAULT_MAX_EVENTS = 1000;
/** Stream one session's host actions (READ tier). `--jsonl`: one compact
 *  JSON object per line (snapshot, actions, then end|error); without it,
 *  one human line per event. Bounded by --until / --timeout (default 600s)
 *  / --max-events (default 1000); --follow drops the timeout and the
 *  default event cap (an explicit --max-events still applies). Exit 0 on a
 *  clean end, 2 on an --until timeout, 1 on any other failure. */
async function cmdWatch(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session");
  const untilArg = arg("--until");
  const follow = rest.includes("--follow");
  const timeoutArg = arg("--timeout"), maxArg = arg("--max-events");
  const timeoutSecs = timeoutArg !== undefined ? Number(timeoutArg) : follow ? 0 : WATCH_DEFAULT_TIMEOUT_SECS;
  const maxEvents = maxArg !== undefined ? Number(maxArg) : follow ? 0 : WATCH_DEFAULT_MAX_EVENTS;
  const reason = "watch requires --tunnel or --url, and --session; --until idle|input-needed|gate|any; --timeout > 0 (not with --follow); --max-events a positive integer";
  if (!hasTarget(rest) || !sessionUri
    || (untilArg !== undefined && !(WAIT_TARGETS as readonly string[]).includes(untilArg))
    || (follow && timeoutArg !== undefined)
    || (timeoutArg !== undefined && !(timeoutSecs > 0))
    || (maxArg !== undefined && !(Number.isInteger(maxEvents) && maxEvents >= 1))) {
    throw usageError(`Usage: ${COMMANDS["watch"].usage}`, reason);
  }
  const host = await resolveHost(rest);
  const emit = (line: WatchLine) => { if (out.jsonl) emitJsonLine(line); else out.line(formatWatchLine(line)); };
  await withHost(host, undefined, async (client) => {
    const end = await runWatch(client, { sessionUri, until: untilArg as WaitTarget | undefined, timeoutMs: timeoutSecs * 1000, maxEvents, includeDeltas: rest.includes("--include-deltas"), emit });
    if (end.reason === "stdout-closed") { closeJsonLines(); process.exitCode = 0; return; } // downstream gone: exit quietly
    // runWatch's finally removed its stdout EPIPE listener; guard this
    // final write the same way — a closed downstream is a quiet exit 0.
    const swallowEpipe = (e: NodeJS.ErrnoException) => { if (e?.code === "EPIPE") process.exitCode = 0; };
    process.stdout.on("error", swallowEpipe);
    emit({ type: "end", reason: end.reason, events: end.events, received: end.received, ...(untilArg ? { until: untilArg } : {}) });
    await new Promise<void>((resolve) => { process.stdout.write("", () => resolve()); }); // flush before unguarding
    process.stdout.off("error", swallowEpipe);
  });
}
/** Session event stream (READ tier, session events): JSON lines on stdout, one
 *  per event; see src/session-events.ts and `events --help`. */
async function cmdEvents(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const num = (flag: string, dflt: number): number => (arg(flag) === undefined ? dflt : Number(arg(flag)));
  const heartbeat = num("--heartbeat", 30), sweep = num("--sweep", 15), maxDown = num("--max-down", 300), maxEvents = num("--max-events", 0), duration = num("--duration", 0);
  const bad = !hasTarget(rest) || !(heartbeat >= 0) || !(sweep > 0) || !(maxDown >= 0) || !(Number.isInteger(maxEvents) && maxEvents >= 0) || !(duration >= 0);
  if (bad) throw usageError(`Usage: ${COMMANDS["events"].usage}`, "events requires --tunnel or --url; --heartbeat >= 0, --sweep > 0, --max-down >= 0, --max-events a non-negative integer, --duration >= 0");
  const sessionFilter = arg("--session");
  const host = await resolveHost(rest);
  const ac = new AbortController();
  const stop = () => ac.abort();
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  const onEpipe = (e: NodeJS.ErrnoException) => { if (e?.code === "EPIPE") stop(); };
  process.stdout.on("error", onEpipe);
  const timer = duration > 0 ? setTimeout(stop, duration * 1000) : undefined;
  try {
    const end = await runEventStream({
      connect: () => openFollowConnection(host, "events"),
      emit: (line) => { process.stdout.write(JSON.stringify(line) + "\n"); },
      warn: (t) => console.error(t),
      ...(sessionFilter ? { sessions: [sessionFilter] } : {}),
      snapshot: rest.includes("--no-snapshot") ? "none" : "live",
      heartbeatMs: heartbeat * 1000 || 2 ** 31 - 1, sweepMs: sweep * 1000, maxDownMs: maxDown * 1000, maxEvents,
    }, ac.signal);
    if (end.reason === "down") throw new CliError("host-error", `event stream down longer than ${maxDown}s — giving up (events since the drop are unobserved; restart and the first lines will reconcile)`, { extra: { events: end.events } });
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", stop); process.off("SIGTERM", stop); process.stdout.off("error", onEpipe);
  }
}
/** Record a good listing, or report the rows held against an empty or
 *  failed one (src/previously-seen.ts). Prints the held-rows view. */
function reportHeld(out: Output, host: HostSel, label: HostLabel, catalog: CatalogEntry[] | null, listedAt: Date, live: string[] = []): HeldReport {
  const scopes = hostScopes({ scope: scopeOf(host), label: label.name, tunnelId: label.tunnelId, direct: host.kind === "direct" });
  // Only a listing worth recording creates the state dir; a dir that cannot
  // be created fails the record (a warning), never the read.
  let dir = resolveStateDir().dir;
  if (catalog?.length) { try { dir = stateDir(); } catch { /* recordListing warns */ } }
  const report = checkCatalogue(dir, scopes, catalog, listedAt, (s) => out.err(s), { live });
  if (report.heldRows) for (const l of formatHeldRows(report.heldRows)) out.line(l);
  return report;
}
/** Motion-true state read (READ tier, session events); see src/state-read.ts. */
async function cmdState(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const one = arg("--session"); const nowOnly = rest.includes("--now");
  if (!hasTarget(rest) || (one !== undefined && (nowOnly || arg("--label") !== undefined))) throw usageError(`Usage: ${COMMANDS["state"].usage}`, "state requires --tunnel or --url; --session cannot be combined with --now or --label");
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, label) => {
    const startedAt = new Date();
    const r = await readState(client, { ...(one ? { session: one } : {}), ...(arg("--label") !== undefined ? { label: arg("--label") } : {}), nowOnly, includeArchived: rest.includes("--include-archived"), verifyArchived: rest.includes("--verify-archived") });
    const c = r.counts;
    out.line(`Host: ${label.name} (${label.tunnelId}) listed=${c.listed} archived=${c.archived} live=${c.live} inMotion=${c.inMotion} waiting=${c.waiting} unreadable=${c.unreadable} archivedDisagree=${c.archivedDisagree}${r.listError ? ` listError=${JSON.stringify(r.listError)}` : ""}`);
    const held = r.catalog === undefined ? {} : reportHeld(out, host, label, r.catalog, startedAt);
    for (const row of r.rows) out.line(formatStateRow(row));
    out.result({ host: label.name, tunnelId: label.tunnelId, readAt: new Date().toISOString(), source: "host", counts: { ...c, heldRows: held.heldRows?.rows.length ?? 0 }, listError: r.listError, ...held, ...(nowOnly ? { now: nowViewOf(r.rows) } : {}), sessions: r.rows });
  });
}
/** Reference consumer: advance build-registry entries from the event stream
 *  (READ tier on the host; atomic writes to registry JSON only). */
async function cmdRegistryAdvance(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const num = (flag: string, dflt: number): number => (arg(flag) === undefined ? dflt : Number(arg(flag)));
  const sweep = num("--sweep", 15), maxDown = num("--max-down", 300), duration = num("--duration", 0), grace = num("--landing-grace", 120);
  if (!hasTarget(rest) || !(grace > 0) || !(sweep > 0) || !(maxDown >= 0) || !(duration >= 0)) throw usageError(`Usage: ${COMMANDS["registry-advance"].usage}`, "registry-advance requires --tunnel or --url; --sweep > 0, --max-down >= 0, --duration >= 0");
  const dir = arg("--builds-dir") ?? buildsDir();
  const host = await resolveHost(rest);
  const line = (o: Record<string, unknown>) => { process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), ...o }) + "\n"); };
  const exceptionsFile = arg("--exceptions-file") ?? join(dir, ".landing-exceptions.jsonl");
  const adv = new RegistryAdvancer(dir, { log: (s) => console.error(s), ...(rest.includes("--no-landing") ? {} : { harvest: { graceMs: grace * 1000, exceptionsFile, onException: (x) => line({ kind: "landing-exception", exception: x }) } }) });
  const report = (rs: ReturnType<RegistryAdvancer["onEvent"]>, session: string | null, via: string) => {
    for (const r of rs) if (r.changed) line({ kind: "registry-advanced", via, session, name: r.name, state: r.state, liveState: r.liveState, closed: r.closed, reopened: r.reopened });
  };
  const reconcile = async (why: string) => {
    try {
      const rows = await withHost(host, undefined, (client) => readState(client, { includeArchived: true }).then((r) => r.rows));
      report(adv.reconcile(rows), null, `reconcile:${why}`);
      line({ kind: "reconciled", why, sessions: rows.length });
    } catch (e) { console.error(`registry-advance: reconcile (${why}) failed — ${(e as Error).message}`); }
  };
  await reconcile("start");
  adv.harvest();
  if (rest.includes("--reconcile-only")) return;
  const ac = new AbortController(); const stop = () => ac.abort();
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  const timer = duration > 0 ? setTimeout(stop, duration * 1000) : undefined;
  const late = setInterval(() => { report(adv.sweepLateEntries(), null, "late-entry"); adv.harvest(); }, 2000);
  try {
    const end = await runEventStream({
      connect: () => openFollowConnection(host, "registry-advance"),
      emit: (l) => {
        if (l.kind === "gap") void reconcile("gap");
        report(adv.onEvent(l), l.session, String(l.via ?? ""));
        if (l.kind === "stream-up" || l.kind === "stream-down" || l.kind === "gap") line({ kind: `stream:${l.kind}` });
      },
      warn: (t) => console.error(t), snapshot: "live", sweepMs: sweep * 1000, maxDownMs: maxDown * 1000, heartbeatMs: 2 ** 31 - 1,
    }, ac.signal);
    if (end.reason === "down") throw new CliError("host-error", `event stream down longer than ${maxDown}s — registry-advance stopped; entries stay as last advanced (restart reconciles)`);
  } finally { clearTimeout(timer); clearInterval(late); process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}
/** steer: send a prompt to an existing session by URI or label through the
 *  keyed-ticket `send` flow. The label is resolved to a URI over a READ
 *  connection first; everything after that is `send` on the URI (same
 *  tickets, allowlist, canary, single dispatch, verified receipt). */
async function cmdSteer(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const uri = arg("--session"), label = arg("--label");
  if (!hasTarget(rest) || (uri === undefined) === (label === undefined) || !arg("--text-file")) {
    throw usageError(`Usage: ${COMMANDS["steer"].usage}`, "steer requires --tunnel or --url, --text-file, and exactly one of --session or --label");
  }
  let sessionUri = uri;
  if (label !== undefined) {
    const host = await resolveHost(rest);
    sessionUri = await withHost(host, undefined, async (client) => {
      // A paged listing can miss an entry while the host is busy: retry an
      // empty answer before concluding there is no such session.
      let hits: string[] = [];
      for (let attempt = 0; attempt < 4 && hits.length === 0; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 1500));
        hits = (await resolveLabel(client, label)).uris;
      }
      if (hits.length === 0) throw new CliError("usage", `no live session is titled ${JSON.stringify(label)} — nothing sent`);
      if (hits.length > 1) throw new CliError("usage", `label ${JSON.stringify(label)} matches ${hits.length} sessions (${hits.join(", ")}) — pass --session; nothing sent`);
      return hits[0];
    });
    out.line(`label ${JSON.stringify(label)} → ${sessionUri}`);
    if (attempt) attempt.session = sessionUri;
  }
  const next: string[] = [];
  for (let i = 0; i < rest.length; i++) { if (rest[i] === "--label") { i++; continue; } if (rest[i] === "--session") { i++; continue; } next.push(rest[i]); }
  next.push("--session", sessionUri as string);
  if (!rest.includes("--mode")) next.push("--mode", "queue");
  return cmdSend(next, out);
}
/** Bounded terminal snapshot (READ tier: subscribe → snapshot →
 *  unsubscribe). ANSI stripped (not with --raw), secrets scrubbed, then
 *  the last --lines lines (default 200) within --max-bytes (default 64 KiB). */
async function cmdTerm(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const uri = arg("--terminal");
  const linesArg = arg("--lines"), bytesArg = arg("--max-bytes");
  const maxLines = linesArg !== undefined ? Number(linesArg) : DEFAULT_TERM_LINES;
  const maxBytes = bytesArg !== undefined ? Number(bytesArg) : DEFAULT_TERM_BYTES;
  if (!hasTarget(rest) || !uri || !isTerminalUri(uri) || !(Number.isInteger(maxLines) && maxLines >= 1) || !(Number.isInteger(maxBytes) && maxBytes >= 1)) {
    throw usageError(`Usage: ${COMMANDS["term"].usage}`, "term requires --tunnel or --url, and --terminal <ahp-terminal:/…|agenthost-terminal:/…>; --lines and --max-bytes must be positive integers");
  }
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, tunnel) => {
    const r = await fetchTerminal(client, uri, { raw: rest.includes("--raw"), maxLines, maxBytes });
    out.err(`Host: ${tunnel.name} (${tunnel.tunnelId}) terminal=${uri} lines=${r.lines} bytes=${r.bytes} truncated=${r.truncated}${r.lifecycle ? ` status=${r.lifecycle.status}${r.lifecycle.exitCode !== undefined ? ` exitCode=${r.lifecycle.exitCode}` : ""}` : ""}`);
    if (out.json) out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, ...r });
    else console.log(renderTerminal(r).replace(/\n$/, ""));
  });
}
/** List the open gates on a session's active turn (READ tier): unanswered
 *  input requests and tool calls pending confirmation, with the ids
 *  `answer --gate` takes. */
async function cmdGates(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session");
  if (!hasTarget(rest) || !sessionUri) {
    throw usageError(`Usage: ${COMMANDS["gates"].usage}`, "gates requires --tunnel or --url, and --session");
  }
  const host = await resolveHost(rest);
  await withHost(host, undefined, async (client, tunnel) => {
    const r = await fetchPendingGates(client, sessionUri);
    out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${r.chatUri ?? "(none)"} activeTurn=${r.activeTurnId ?? "(none)"} chats=${r.chats.length} gates=${r.gates.length}${r.unreadableChats.length ? ` unreadableChats=${r.unreadableChats.length}` : ""}`);
    for (const c of r.chats) if (c.gates) out.line(`chat ${c.chat}${c.isDefault ? " (default)" : ""}${c.origin ? ` origin=${c.origin}` : ""} gates=${c.gates}`);
    for (const l of formatGates(r.gates)) out.line(l);
    out.result({ host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, title: r.title, chat: r.chatUri, activeTurn: r.activeTurnId, chats: r.chats, unreadableChats: r.unreadableChats, gates: r.gates });
  });
}
/** Spawn-ledger lines that belong to the connected daemon: the ledger's
 *  `target` is the host scope the spawn connected to (`tunnel:<as typed>`
 *  or the direct URL), so a tunnel matches by id or name, and a direct
 *  host by its normalized URL. */
function ledgerForHost(entries: LedgerEntry[], host: HostSel, label: HostLabel): LedgerEntry[] {
  if (host.kind === "direct") return entries.filter((e) => e.target === host.target.url || e.target === host.target.label);
  const scopes = new Set([`tunnel:${label.tunnelId}`, `tunnel:${label.name}`]);
  return entries.filter((e) => scopes.has(e.target) || (e.hostSource === "tunnel" && e.host === label.name && e.target?.startsWith("tunnel:")));
}
/** Concurrent composed reads per `sessions` run (subscribe/unsubscribe pairs in flight). */
const SESSIONS_READ_CONCURRENCY = 4;
type SessionRow = Omit<EnumeratedSession, "isArchived"> & { host: string; tunnelId: string; hostGone?: boolean; /** Chats that could not be read: gates on them are unknown, not absent. */ unreadableChats?: string[] } & (ComposedStatus | ({ [K in keyof ComposedStatus]: null } & { readError: string }));
/** The composed half of a row whose session was not read. */
const UNREAD = { status: null, lifecycle: null, activeTurnId: null, waiting: null, statusSince: null, statusSinceSource: null, lastTurnAt: null } as const;
/** Human-ticketed marker lookup for the answerer derivation (attend policy). */
type MarkerOf = (sessionUri: string) => { humanTicketed?: boolean };
/** One composed read per row: observe, compose against the tracked entry
 *  (first-seen), record the update; a read failure is a row fact, not a
 *  throw. `gatesOut` (attend) receives every open gate per readable row. */
function rowComposer(client: AhpClient, label: HostLabel, tracking: ReturnType<typeof loadTracking>, updates: Record<string, TrackedSession>, markerOf: MarkerOf, gatesOut?: Map<string, ObservedGate[]>) {
  return async (row: Omit<EnumeratedSession, "isArchived">): Promise<SessionRow> => {
    const base = { ...row, host: label.name, tunnelId: label.tunnelId };
    try {
      const obs = await observeSession(client, row.uri);
      const key = trackingKey(label.tunnelId, row.uri);
      const { composed, next } = composeStatus(obs, tracking.sessions[key], new Date(), markerOf(row.uri));
      updates[key] = next;
      gatesOut?.set(row.uri, obs.gates.map((g) => ({ kind: g.kind, id: g.id, turnId: g.turnId, commandShape: commandShapeOf(g) })));
      // Host-gone: the host's own lifecycle word is the only
      // absence-proof signal — a ledger-only row whose snapshot reads
      // back live is a live session (listSessions is a subset on real
      // hosts, not the registry), but a snapshot that says "disposed"
      // is the host declaring the session let go, however live its
      // status bits compose.
      return { ...base, title: row.title ?? obs.title, ...composed, ...(composed.lifecycle === "disposed" ? { hostGone: true } : {}), ...(obs.unreadableChats ? { unreadableChats: obs.unreadableChats } : {}) };
    } catch (e) {
      const message = (e as Error).message;
      // The other host-asserted form: the session channel itself
      // refuses with "No agent for session" (the demo host's reap
      // answered exactly this, -32001) — the host has no agent backing
      // the session any more. Any other read failure is just unreadable.
      return { ...base, ...UNREAD, readError: message, ...(/No agent for session/.test(message) ? { hostGone: true } : {}) };
    }
  };
}
type ToRead = Omit<EnumeratedSession, "isArchived">;
/** Compose each of these sessions (src/session-read.ts: bounded by
 *  `signal`, likeliest gates first, no session able to fail the rest). One
 *  row per session, in the given order; `unread` names those not reached,
 *  whose rows say so. */
async function composeEach(client: AhpClient, label: HostLabel, toRead: ToRead[], compose: (row: ToRead) => Promise<SessionRow>, o: { signal?: AbortSignal; statusOf?: ReadonlyMap<string, number> } = {}): Promise<{ rows: SessionRow[]; unread: string[] }> {
  const statusOf = o.statusOf;
  const { results } = await readEach(toRead, SESSIONS_READ_CONCURRENCY, compose, {
    failed: (r) => "readError" in r || r.unreadableChats !== undefined, stopped: readStopped(client, o.signal), signal: o.signal, ...(statusOf ? { rank: (r: ToRead) => readRank(statusOf.get(r.uri)) } : {}),
  });
  const why = o.signal?.aborted ? "the read ran out of time" : "the connection to the host was lost";
  const unread: string[] = [];
  const rows = toRead.map((r, i): SessionRow => {
    const done = results[i];
    if (done) return done;
    unread.push(r.uri);
    return { ...r, host: label.name, tunnelId: label.tunnelId, ...UNREAD, readError: `not read: ${why}` };
  });
  return { rows, unread };
}
/** Enumerate every session the CLI can know about on the connected host
 *  (listing merged with this state dir's ledger for that host; archived
 *  listed-only sessions skipped and counted) and compose each. A listing cut
 *  off part-way is used as far as it got, and the enumeration says so. */
async function enumerateComposed(client: AhpClient, host: HostSel, label: HostLabel, dir: string, compose: (row: ToRead) => Promise<SessionRow>, signal?: AbortSignal) {
  const { entries, malformed } = readSpawnLedger(dir);
  const mine = ledgerForHost(entries, host, label);
  const listing = await listSessionPages(client);
  const listError = listing.error?.message ?? null;
  const partial = listing.cut && listing.items.length > 0;
  const listed = listing.error && !partial ? null : listing.items.map((s) => ({ uri: s.resource, title: s.title ?? null, isArchived: decodeStatus(s.status as unknown as number).isArchived }));
  const merged = mergeEnumeration(listed, mine);
  const archivedSkipped = merged.sessions.filter((s) => s.isArchived && !s.ledger).length;
  const toRead = merged.sessions.filter((s) => !(s.isArchived && !s.ledger)).map(({ isArchived: _a, ...r }) => r);
  const { rows, unread } = await composeEach(client, label, toRead, compose, { signal, statusOf: new Map(listing.items.map((s) => [s.resource, s.status as unknown as number])) });
  // (hostGone is marked by rowComposer from the host's own
  // signals — a "disposed" lifecycle or a "No agent for session"
  // channel refusal — never inferred from listing absence.)
  const enumeration = {
    mode: merged.mode, listed: listed?.length ?? null, ledger: mine.length, archivedSkipped,
    ...(malformed ? { ledgerMalformedLines: malformed } : {}),
    ...(merged.mode === "ledger-only" ? { limit: `ledger-only: the host's session listing failed (${listError}); only sessions spawned from this state dir are visible` } : {}),
    ...(partial ? { limit: `partial listing: the host's session listing was cut off after ${listing.items.length} session(s) (${listError}); there may be more` } : {}),
  };
  // Only a whole listing is a catalogue: a partial one must not be recorded as what the host has.
  const catalog = listed && !partial ? listed.map((s) => ({ uri: s.uri, title: s.title, archived: s.isArchived })) : null;
  return { rows, unread, enumeration, catalog, listingCut: listing.cut, ...(listing.cut ? { error: `session listing cut off: ${listError}` } : {}) };
}
/** The attend policy as the answerer marker for `sessions`: absent = no
 *  marker (derivation by kind); malformed = a stderr warning, no marker. */
function policyMarker(out: Output, rest: string[], dir: string): { markerOf: MarkerOf; fact: Record<string, unknown> | null } {
  const path = resolvePolicyPath(argOf(rest)("--policy"), dir);
  const { policy, error } = readPolicyMarker(path, dir);
  if (error) out.err(`warning: ${error} — answerer derived by kind only`);
  const fact = policy ? { path, loaded: true } : error ? { path, loaded: false, error } : null;
  return { markerOf: (uri) => ({ humanTicketed: isHumanTicketed(policy, uri) }), fact };
}
/** Composed session status (READ tier). Three forms:
 *  - `sessions`: every session the CLI can know about on the target —
 *    the host's `listSessions` merged with this state dir's spawn ledger
 *    for that host (de-duplicated by URI; archived listed sessions not in
 *    the ledger are skipped and counted) — each with its composed status;
 *  - `sessions --blocked`: only rows whose composed `waiting` is non-null,
 *    ledger `build: null` spawns included;
 *  - `sessions --session <uri>`: one composed read.
 *  If the host cannot list, enumeration is ledger-only and the output says
 *  so (`enumeration.mode`). First-seen gate/status times persist in the
 *  state dir (src/session-status.ts). The attend policy (`--policy`, env,
 *  or the state dir default) is the human-ticketed marker the answerer
 *  derivation consults. */
async function cmdSessions(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const one = arg("--session"); const blocked = rest.includes("--blocked");
  if (!hasTarget(rest) || (one !== undefined && blocked)) {
    throw usageError(`Usage: ${COMMANDS["sessions"].usage}`, "sessions requires --tunnel or --url; --blocked and --session are mutually exclusive");
  }
  const host = await resolveHost(rest);
  const dir = stateDir();
  const tracking = loadTracking(dir);
  const updates: Record<string, TrackedSession> = {};
  const { markerOf, fact } = policyMarker(out, rest, dir);
  const policyFact = fact ? { answererPolicy: fact } : {};
  await withHost(host, undefined, async (client, label) => {
    const compose = rowComposer(client, label, tracking, updates, markerOf);
    const now = new Date();
    const flush = () => { if (Object.keys(updates).length) saveTracking(dir, updates); };
    if (one !== undefined) {
      const ledger = ledgerForHost(readSpawnLedger(dir).entries, host, label).filter((e) => e.sessionUri === one).at(-1);
      const row = await compose({ uri: one, title: null, sources: ledger ? ["ledger"] : [], ledger: ledger ? { build: ledger.build ?? null, spawnedAt: ledger.spawnedAt, command: ledger.command } : null });
      flush();
      if ("readError" in row) throw new CliError("host-error", `${row.readError}`, { extra: { session: one } });
      out.line(`Host: ${label.name} (${label.tunnelId})`);
      out.line(formatSessionRow(row, now));
      out.result({ host: label.name, tunnelId: label.tunnelId, ...policyFact, session: row });
      return;
    }
    const { rows, enumeration, catalog } = await enumerateComposed(client, host, label, dir, compose);
    flush();
    const shown = blocked ? rows.filter((r) => r.waiting !== null && !r.hostGone) : rows;
    out.line(`Host: ${label.name} (${label.tunnelId}) enumeration=${enumeration.mode} sessions=${rows.length}${blocked ? ` blocked=${shown.length}` : ""} unreadable=${rows.filter((r) => "readError" in r).length}${rows.some((r) => r.hostGone) ? ` hostGone=${rows.filter((r) => r.hostGone).length}` : ""}${enumeration.archivedSkipped ? ` archivedSkipped=${enumeration.archivedSkipped}` : ""}`);
    if (enumeration.limit) out.line(`limit: ${enumeration.limit}`);
    const held = reportHeld(out, host, label, catalog, now, rows.filter((r) => !("readError" in r) && !r.hostGone).map((r) => r.uri));
    for (const r of shown) out.line(blocked ? formatBlockedRow(r, now) : formatSessionRow(r, now));
    out.result({ host: label.name, tunnelId: label.tunnelId, enumeration, ...held, ...policyFact, ...(blocked ? { blocked: shown } : { sessions: shown }) });
  });
}
const buildTag = (r: SessionRow): string => (r.ledger ? (r.ledger.build ? `build=${r.ledger.build.name}` : "build=null") : "build=-");
function formatSessionRow(r: SessionRow, now: Date): string {
  if (r.hostGone) return `host-gone ${r.uri} ${buildTag(r)} (in this state dir's ledger; absent from the host's catalogue — reaped or disposed host-side)`;
  if ("readError" in r) return `unreadable ${r.uri} ${buildTag(r)} error=${JSON.stringify(r.readError)}`;
  const w = r.waiting ? ` waiting=${r.waiting.kind}:${r.waiting.gateId} answerer=${r.waiting.answerer}${r.waiting.answererBasis === "policy" ? "(policy)" : ""} dwell=${formatDwell(r.waiting.since, now)}` : "";
  return `${statusGlyph({ ahpStatus: r.status, isRead: r.waiting !== null, isArchived: false })} ${r.status} ${r.uri} for=${formatDwell(r.statusSince, now)}${w}${r.unreadableChats ? ` unreadableChats=${r.unreadableChats.length}` : ""} ${buildTag(r)} title=${JSON.stringify(r.title ?? "")}`;
}
function formatBlockedRow(r: SessionRow, now: Date): string {
  const w = r.waiting!;
  return `${statusGlyph({ ahpStatus: r.status ?? "unknown", isRead: true, isArchived: false })} blocked ${r.uri} dwell=${formatDwell(w.since, now)} (${w.sinceSource}) kind=${w.kind} gate=${w.gateId} answerer=${w.answerer}${w.answererBasis === "policy" ? "(policy)" : ""} turn=${w.turnId}${w.pendingGates > 1 ? ` gates=${w.pendingGates}` : ""} status=${r.status} statusSince=${r.statusSince} lastTurnAt=${r.lastTurnAt ?? "-"} ${buildTag(r)} title=${JSON.stringify(r.title ?? "")}`;
}
/** Run a session's failed turn again (WRITE tier; src/resume.ts).
 *  Answer's gate shape: the session allowlist is checked before any network
 *  I/O; live, connect with a closed write gate → canary → raise
 *  `.write-enabled` → re-check → ticket verified and consumed → open the
 *  gate for exactly the chat → dispatch once → `.write-enabled` removed.
 *  The ticket names the turn, and only the host knows which turn failed, so
 *  (as send's does for the turn it cancels) it is checked against this
 *  run's own plan: after the read-only canary, before any dispatch. */
async function cmdResume(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), ticketSha = arg("--ticket-sha256");
  const dryRun = rest.includes("--dry-run");
  if (!hasTarget(rest) || !sessionUri || (!dryRun && !ticketSha)) {
    throw usageError(`Usage: ${COMMANDS["resume"].usage}`, "resume requires --tunnel or --url, --session and --ticket-sha256 (live runs; --dry-run mints the ticket)");
  }
  const host = await resolveHost(rest);
  const connectorDir = stateDir();
  if (attempt) attempt.ticket = ticketSha ?? null;
  if (!loadWriteGate(connectorDir).sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  // Closed until the canary passes and .write-enabled is up; the transport
  // reads this object on every frame.
  const writeGate: WriteGate = { enabled: false, channels: new Set<string>() };
  const result = await afterGates(out, dryRun, GATES_OFF_SPAWN, () => withHost(host, writeGate, async (client, tunnel) => {
    const planned = await planResume(client, { sessionUri });
    try {
      const { plan } = planned;
      if (attempt) attempt.params = { turnId: plan.turnId };
      const envelope: ResumeTicketEnvelope = { v: 1, command: "resume", hostScope: scopeOf(host), sessionUri, turnId: plan.turnId };
      if (dryRun && ticketSha !== undefined) verifyTicket(connectorDir, ticketSha, "resume", resumeTicketPreimage(envelope), { what: "resume ticket" });
      const ticket = dryRun ? (ticketSha ?? mintResumeTicket(connectorDir, envelope)) : ticketSha as string;
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${plan.chatUri} turnId=${plan.turnId} ticketSha256=${ticket}`);
      const head = { dryRun, host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, chat: plan.chatUri, turnId: plan.turnId, hostScope: envelope.hostScope, ticketSha256: ticket };
      if (dryRun) {
        const env = { channel: plan.chatUri, action: plan.action };
        if (!out.json) { console.log(JSON.stringify(env, null, 2)); console.log("dry-run: nothing dispatched"); }
        else out.err("dry-run: nothing dispatched");
        return { ...head, envelope: env, ticket };
      }
      return await withWriteFlag(connectorDir, async () => {
        const files = loadWriteGate(connectorDir);
        if (!files.gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
        if (!files.sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
        // Last look before the ticket is spent (no await from here to the dispatch).
        recheckResume(planned);
        verifyAndConsumeTicket(connectorDir, ticket, "resume", resumeTicketPreimage(envelope), { what: "resume ticket" });
        writeGate.enabled = true; writeGate.channels.add(plan.chatUri); // canary passed: exactly this chat, this connection
        let r: Awaited<ReturnType<typeof dispatchResume>>;
        attempt?.intent();
        try { r = await dispatchResume(client, planned, 15000, currentClientId); }
        finally { writeGate.enabled = false; writeGate.channels.clear(); }
        if (r.verified) attempt?.verified();
        out.line(`dispatched ${plan.action.type} clientSeq=${r.clientSeq} verified=${r.verified}${r.rejection !== undefined ? ` rejected=${JSON.stringify(r.rejection)}` : ""}`);
        const dispatched = { type: plan.action.type, clientSeq: r.clientSeq, verified: r.verified, ...(r.rejection !== undefined ? { rejection: r.rejection } : {}) };
        if (!r.verified) throw r.rejection !== undefined
          ? new CliError("host-refused", `host refused the resume dispatch: ${r.rejection}`, { extra: { ...head, dispatched } })
          : new CliError("timeout", "verify timeout: outcome UNKNOWN — do not retry without explicit approval", { extra: { ...head, dispatched } });
        return { ...head, dispatched };
      });
    } finally {
      await planned.chatTracker.close().catch(() => {}); await planned.sessionTracker.close().catch(() => {});
    }
  }));
  out.result(result);
}
/** Answer one open gate (WRITE tier): approve/deny a tool call pending
 *  confirmation (`chat/toolCallConfirmed`) or complete an input request
 *  (`chat/inputCompleted`), from a ticketed answer file.
 *
 *  Ticket = a keyed ticket over "<hostScope>\n<sessionUri>\n<gateId>\n<answer file>".
 *  hostScope: tunnel mode `tunnel:<--tunnel as typed>` (the id; after the
 *  host is picked the run aborts unless its tunnelId is exactly that), direct
 *  mode the normalized `--url`. Order: ticket check and answer-file parse,
 *  then the `.write-sessions` allowlist — all before any network I/O.
 *  `--dry-run` stops there: prints the envelope, contacts no host.
 *  Live: connect with a closed write gate → canary (gate open, payload fits)
 *  → raise `.write-enabled` → re-read (gate unchanged) → open the gate for
 *  exactly the chat → dispatch once → watch up to 15s for the gate to clear
 *  → `.write-enabled` removed. A verify timeout is outcome UNKNOWN; never
 *  retried. */
async function cmdAnswer(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const sessionUri = arg("--session"), gateId = arg("--gate"), answerFile = arg("--answer-file"), ticketSha = arg("--ticket-sha256"), onlyChat = arg("--chat");
  const dryRun = rest.includes("--dry-run");
  if (!hasTarget(rest) || !sessionUri || !gateId || !answerFile || (!dryRun && !ticketSha)) {
    throw usageError(`Usage: ${COMMANDS["answer"].usage}`, "answer requires --tunnel <id> or --url, --session, --gate, --answer-file and --ticket-sha256 (live runs; --dry-run mints the ticket)");
  }
  const host = await resolveHost(rest);
  const typedTunnelId = host.kind === "tunnel" ? host.sel : undefined;
  if (host.kind === "tunnel" && !typedTunnelId) throw new CliError("usage", "answer requires --tunnel <id> (no default host)");
  const hostScope = host.kind === "direct" ? host.target.url : tunnelHostScope(typedTunnelId as string);
  const payloadText = await readCallerFile("--answer-file", answerFile);
  const connectorDir = stateDir();
  if (attempt) attempt.ticket = ticketSha ?? null;
  // Verify before any network I/O (the pre-keyed-ticket check's position); consume
  // after the allowlist check below, still before connecting.
  if (ticketSha !== undefined) verifyTicket(connectorDir, ticketSha, "answer", answerTicketPreimage(hostScope, sessionUri, gateId, payloadText), { what: "answer ticket" });
  const payload = parseAnswerPayload(payloadText, answerFile);
  if (!loadWriteGate(connectorDir).sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
  if (!dryRun && ticketSha !== undefined) consumeTicket(connectorDir, ticketSha);
  const ticket = dryRun ? (ticketSha ?? mintAnswerTicket(connectorDir, hostScope, sessionUri, gateId, payloadText)) : ticketSha;
  const head = { dryRun, hostScope, session: sessionUri, gate: gateId, gateKind: payload.kind, answerSha256: sha256Hex(payloadText), ticketSha256: ticket };
  const headLine = `hostScope=${hostScope} session=${sessionUri} gate=${gateId} kind=${payload.kind} answerSha256=${head.answerSha256} ticketSha256=${ticket}`;
  if (dryRun) {
    // No host contacted: the chat channel and (tool confirmations) the turn
    // id are resolved from live state at dispatch; shown as null here.
    const envelope = { channel: null, action: buildAnswerAction(payload, gateId, null) };
    out.line(`answer ${headLine}`);
    if (!out.json) { console.log(JSON.stringify(envelope, null, 2)); console.log("dry-run: nothing dispatched, no host contacted"); }
    else out.err("dry-run: nothing dispatched, no host contacted");
    out.result({ ...head, envelope });
    return;
  }
  // Closed until the canary passes and .write-enabled is up; the transport
  // reads this object on every frame.
  const writeGate: WriteGate = { enabled: false, channels: new Set<string>() };
  const afterPick = typedTunnelId !== undefined ? (t: TunnelInfo) => assertTunnelIdMatch(t, typedTunnelId) : undefined;
  const result = await afterGates(out, false, GATES_OFF_SPAWN, () => withHost(host, writeGate, async (client, tunnel) => {
    const planned = await planAnswer(client, { sessionUri, gateId, payload, ...(onlyChat !== undefined ? { chat: onlyChat } : {}) });
    try {
      const { plan } = planned;
      out.line(`Host: ${tunnel.name} (${tunnel.tunnelId}) ${headLine} chat=${plan.chatUri} turn=${plan.gate.turnId}`);
      const liveHead = { ...head, host: tunnel.name, tunnelId: tunnel.tunnelId, chat: plan.chatUri, turnId: plan.gate.turnId };
      return await withWriteFlag(connectorDir, async () => {
        const files = loadWriteGate(connectorDir);
        if (!files.gate.enabled) throw new CliError("gate-disabled", "WRITE tier disabled: .write-enabled flag absent");
        if (!files.sessionUris.has(sessionUri)) throw new CliError("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
        recheckGate(planned);
        writeGate.enabled = true; writeGate.channels.add(plan.chatUri); // canary passed: exactly this chat, this connection
        let r: Awaited<ReturnType<typeof dispatchAnswer>>;
        attempt?.intent();
        try { r = await dispatchAnswer(client, planned, 15000, currentClientId); }
        finally { writeGate.enabled = false; writeGate.channels.clear(); }
        if (r.verified) attempt?.verified();
        out.line(`dispatched ${plan.action.type} clientSeq=${r.clientSeq} verified=${r.verified}${r.resolution ? ` resolution=${r.resolution}` : ""}${r.rejection !== undefined ? ` rejected=${JSON.stringify(r.rejection)}` : ""}`);
        const dispatched = { type: plan.action.type, clientSeq: r.clientSeq, verified: r.verified, resolution: r.resolution, ...(r.rejection !== undefined ? { rejection: r.rejection } : {}) };
        if (!r.verified) throw r.rejection !== undefined
          ? new CliError("host-refused", `host refused the answer dispatch: ${r.rejection}`, { extra: { ...liveHead, dispatched } })
          : new CliError("timeout", "verify timeout: gate still open after 15s — outcome UNKNOWN, do not retry without explicit approval", { extra: { ...liveHead, dispatched } });
        return { ...liveHead, dispatched };
      });
    } finally {
      await planned.chatTracker.close().catch(() => {}); await planned.sessionTracker.close().catch(() => {});
    }
  }, afterPick));
  out.result(result);
}
/** Test hook: replaces attend's default answer runner (the `answer` verb
 *  as a child process). Never set outside tests. */
let attendRunnerFactory: ((targetArgs: string[]) => AnswerRunner) | undefined;
export function setAttendAnswerRunner(f: ((targetArgs: string[]) => AnswerRunner) | undefined): void { attendRunnerFactory = f; }
/** Test hook: a shorter bound on attend's reads. Never set outside tests. */
let attendReadTimeoutMs: number | undefined;
export function setAttendReadTimeout(ms: number | undefined): void { attendReadTimeoutMs = ms; }
/** The targeting flags exactly as typed, passed through to `answer`. */
function targetArgsOf(rest: string[]): string[] {
  const arg = argOf(rest); const a: string[] = [];
  for (const f of ["--tunnel", "--url", "--token-file"]) { const v = arg(f); if (v !== undefined) a.push(f, v); }
  return a;
}
/** Attend (stall-prevention item 2b; src/attend.ts): watch one target's
 *  gates at the policy cadence and answer the ones the declared policy
 *  covers — escalate everything else. Refuses before any I/O without a
 *  valid policy file, under the read-only latch (live), or when another
 *  attend holds the target's lock. Answers run through the ticketed
 *  `answer` verb (child process), never around it. Runs until SIGINT /
 *  SIGTERM (or --max-cycles); exit 0 on a clean stop. */
async function cmdAttend(rest: string[], out: Output): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const dryRun = rest.includes("--dry-run");
  const follow = rest.includes("--follow");
  const maxArg = arg("--max-cycles");
  const maxCycles = maxArg !== undefined ? Number(maxArg) : undefined;
  if (!hasTarget(rest) || (maxCycles !== undefined && !(Number.isInteger(maxCycles) && maxCycles >= 1))) {
    throw usageError(`Usage: ${COMMANDS["attend"].usage}`, "attend requires --tunnel <id> or --url; --max-cycles must be a positive integer");
  }
  const dir = stateDir();
  // No policy = no attend: checked before the host is resolved (no token, no socket).
  const policy = loadAttendPolicy(resolvePolicyPath(arg("--policy"), dir), dir);
  if (!dryRun) assertNotLatched("attend");
  const host = await resolveHost(rest);
  const target = scopeOf(host); // == the answer verb's ticket hostScope
  assertHeartbeatFree(policy.heartbeat, target);
  const lock = acquireLock(dir, target);
  const ac = new AbortController();
  const onSig = () => { out.err("attend: stop requested — finishing the current step"); ac.abort(); };
  process.on("SIGINT", onSig); process.on("SIGTERM", onSig);
  try {
    const listedExcluded = [...new Set(Object.values(policy.sessions).flatMap((e) => e.answer).filter((k) => EXCLUDED_KINDS.has(k)))];
    if (listedExcluded.length) out.err(`warning: policy lists ${listedExcluded.join(", ")} — attend NEVER answers input gates; they are escalated (compile ruling: kind:input excluded)`);
    if (lock.replacedStale !== null) out.err(`attend: replaced a stale lock (pid ${lock.replacedStale} ${lock.staleReason})`);
    out.line(`attend: target=${target} version=${packageVersion()} policy=${policy.path} cadenceS=${policy.cadenceS} heartbeat=${policy.heartbeat} gateEvents=${policy.gateEventFile} actionLog=${join(dir, ATTEND_ACTIONS_FILE)} lock=${lock.path} input=${follow ? "follow (host stream; poll only as alarmed fallback)" : "poll"}${dryRun ? " DRY-RUN (no answers sent)" : ""}`);
    const typedTunnelId = host.kind === "tunnel" ? host.sel : undefined;
    const initialHost = host.kind === "direct" ? deriveAhpdHost({ stateDir: dir }) : undefined;
    /** One composed read: every session (full), or exactly `only` (B1b
     *  targeted read on a stream wake — scoped, presence never complete).
     *  When `stop` aborts, the connection is dropped and the sessions read so
     *  far are the result. */
    const readWith = async (stop: AbortSignal, only?: string[]): Promise<CycleRead> => {
      assertConnected();
      let derived: DerivedHost | undefined = initialHost;
      const afterPick = typedTunnelId !== undefined ? (t: TunnelInfo) => { assertTunnelIdMatch(t, typedTunnelId); derived = deriveAhpdHost({ tunnelName: t.name, stateDir: dir }); } : undefined;
      return withHost(host, undefined, async (client, label) => {
        const tracking = loadTracking(dir); const updates: Record<string, TrackedSession> = {};
        const gatesOut = new Map<string, ObservedGate[]>();
        const compose = rowComposer(client, label, tracking, updates, (uri) => ({ humanTicketed: isHumanTicketed(policy, uri) }), gatesOut);
        const { rows, unread, complete, listingCut, error: cutError } = only
          ? { error: undefined, ...await composeEach(client, label, only.map((uri) => ({ uri, title: null, sources: [], ledger: null })), compose, { signal: stop }), complete: false, listingCut: false }
          : await enumerateComposed(client, host, label, dir, compose, stop).then((e) => ({ ...e, complete: e.enumeration.mode === "listed+ledger" && !e.listingCut }));
        if (Object.keys(updates).length) saveTracking(dir, updates);
        const waiting = rows.filter((r) => r.waiting !== null).map((r) => ({ uri: r.uri, gates: gatesOut.get(r.uri) ?? [] }));
        // Presence, for gate_resolved attribution and for what to read again. A
        // session with an unreadable chat is not read: the gates it did show are
        // decided, but none is taken as cleared, and it is read again.
        const whole = (r: SessionRow) => !("readError" in r) && r.unreadableChats === undefined;
        const presence = { readable: rows.filter(whole).map((r) => r.uri), unreadable: rows.filter((r) => !whole(r)).map((r) => r.uri), complete };
        // Settle facts for gate_died / turn_ended (gate events only).
        const sessionStates: Record<string, { status: string; activeTurnId: string | null }> = {};
        for (const r of rows) if (!("readError" in r) && r.status !== null) sessionStates[r.uri] = { status: r.status, activeTurnId: r.activeTurnId };
        const gone = rows.filter((r) => "readError" in r && r.hostGone).map((r) => r.uri);
        const error = stop.aborted ? (stop.reason as Error).message : cutError ?? rows.map((r) => ("readError" in r ? (r.hostGone ? undefined : r.readError) : r.unreadableChats && `no snapshot for ${r.unreadableChats[0]} (${r.uri})`)).find((e) => e !== undefined);
        // A cut listing says nothing about the sessions it did not name: scope the read to those it did.
        const scope = only ?? (listingCut ? rows.map((r) => r.uri) : undefined);
        return { sessions: rows.length, waiting, presence, sessionStates, unread, gone, listingCut, ...(error ? { error } : {}), ...(scope ? { scope } : {}), ...(derived ? { host: { label: derived.label, source: derived.source } } : {}) };
      }, afterPick, stop);
    };
    // B1b follow input: one long-lived root-channel connection, separate
    // from the per-cycle read connections (READ tier: initialize + ping).
    const inbox = new FollowInbox();
    const followerDone = follow ? runRootFollower(inbox, { connect: () => openFollowConnection(host), log: (l) => out.line(l) }, ac.signal) : Promise.resolve();
    let summary: Awaited<ReturnType<typeof runAttendLoop>>;
    try {
      summary = await runAttendLoop({
        policy, target, stateDir: dir, dryRun, read: (stop) => readWith(stop), readSessions: (uris, stop) => readWith(stop, uris), readTimeoutMs: attendReadTimeoutMs, maxCycles, signal: ac.signal, version: packageVersion(),
        ticketFor: (sessionUri, gateId, payloadText) => mintAnswerTicket(dir, target, sessionUri, gateId, payloadText),
        answer: (attendRunnerFactory ?? ((a: string[]) => subprocessAnswerRunner(fileURLToPath(import.meta.url), a)))(targetArgsOf(rest)),
        host: initialHost ? { label: initialHost.label, source: initialHost.source } : { label: null, source: "pending" },
        log: (l) => out.line(l),
        ...(follow ? { follow: { inbox, readSessions: (uris, stop) => readWith(stop, uris) } } : {}),
      });
    } finally {
      ac.abort(); // stops the follower when the loop ends on its own (--max-cycles)
      await followerDone.catch(() => {});
    }
    out.line(`attend: stopped after ${summary.cycles} cycle(s) — answered=${summary.decisions.answered} escalated=${summary.decisions.escalated}${dryRun ? ` would-answer=${summary.decisions["would-answer"]} would-escalate=${summary.decisions["would-escalate"]}` : ""} failedCycles=${summary.failedCycles}`);
    out.result({ target, policy: policy.path, dryRun, ...summary });
  } finally {
    process.removeListener("SIGINT", onSig); process.removeListener("SIGTERM", onSig);
    lock.release();
  }
}
/** Per-rig bound on open + initialize (the rigs are probed concurrently). */
const RIG_TIMEOUT_MS = 5000;
/** Health (READ tier; creates no state). In order:
 *  1. the state-dir roll-up — assembled and printed first, always (pure
 *     local read; src/health.ts);
 *  2. pre-IO refusals: kill switch, then a malformed target policy, then a
 *     rig list that conflicts with the policy, then a configured token that
 *     is empty/malformed/unreadable, then a corrupt token-binding sidecar
 *     (a whole-run usage error — the binding state is the token file's,
 *     not any one rig's) — each carries the roll-up;
 *  3. the tunnel sweep, only when tunnels are in scope (not --rigs-only,
 *     and the policy, if any, lists a tunnel): one sign-in read, ONE tunnel
 *     list call, then only the policy's tunnels (or every listed tunnel
 *     with no policy);
 *  4. the rigs (policy urls, else AHP_HEALTH_RIGS), concurrently, each over
 *     the direct transport with a 5s bound: Bearer when a token is
 *     configured; with none, loopback IP literals only (unauthenticated),
 *     and every other rig is a per-rig error with no socket opened. A
 *     --token-file token is binding-checked per rig first (the binding
 *     check resolveHost cannot run for this path). */
async function cmdHealth(rest: string[], out: Output): Promise<void> {
  const arg = argOf(rest);
  const rigsOnly = rest.includes("--rigs-only");
  const tokenFile = arg("--token-file");
  const { rollup, policy, policyError } = stateRollup();
  for (const l of formatRollup(rollup)) out.line(l);
  try {
    if (rollup.disconnected.active) throw new DisconnectedError();
    if (policyError) throw policyError;
    activePolicy = policy;
    const rigList = resolveRigs(policy, process.env[RIGS_ENV]);
    const tunnelScope = !rigsOnly && (!policy || policy.tunnels.size > 0);
    const allowMismatch = rest.includes("--allow-host-mismatch");
    if (allowMismatch && tokenFile === undefined) {
      throw new CliError("usage", `--allow-host-mismatch applies only with --token-file (it overrides a rig token file's host binding; an env ${TOKEN_ENV} token has no file to bind)`);
    }
    const token = tokenFile !== undefined || process.env[TOKEN_ENV] !== undefined ? await healthToken(tokenFile) : undefined;
    // A corrupt binding sidecar is a whole-run usage error, not a
    // per-rig one: the token file's own state is broken, identically
    // for every rig. Read it once here, before any probe — a mismatch
    // (bound elsewhere) stays a per-rig error in the loop below, but a
    // sidecar that cannot be parsed fails the run closed, as it does
    // on the --url path.
    if (token && tokenFile !== undefined) await readTokenBinding(tokenFile);
    const hosts: Record<string, unknown>[] = tunnelScope ? await healthTunnels(policy, out) : [];
    if (!tunnelScope) out.line(`(tunnel sweep skipped: ${rigsOnly ? "--rigs-only" : "the target policy lists no tunnel"} — no sign-in read, no Dev Tunnels call)`);
    const authMode = token ? "bearer" : "none";
    const settled = await Promise.allSettled(rigList.map(async (r): Promise<{ line: string; rec: Record<string, unknown> }> => {
      if (r.kind === "invalid") return { line: `rig      ${INVALID_RIG} — ${r.reason}`, rec: { url: INVALID_RIG, ok: false, error: r.reason } };
      const { url } = r.target;
      if (!token && !isLoopbackLiteral(new URL(url).hostname)) {
        const error = `no connection token configured — only loopback IP literals are probed without one (pass --token-file <path> or set ${TOKEN_ENV})`;
        return { line: `rig      ${url} [none] — error: ${error}`, rec: { url, auth: authMode, ok: false, error } };
      }
      // The token host binding, applied per rig. resolveHost never sees
      // health's rig token, and both the rig list (AHP_HEALTH_RIGS /
      // policy urls) and --token-file are invocation-selected, so the
      // steered-invocation shape closed for --url was open here: one
      // token file sent to every rig. A token file is now checked
      // against each rig before that rig is probed — a refusal is a
      // per-rig error (health's shape) and no socket is opened. An env
      // token has no file to bind and skips the check, as in resolveHost.
      if (token && tokenFile !== undefined) {
        try {
          const check = await assertTokenBinding(tokenFile, r.target, allowMismatch, { rig: true });
          if (check.override) logHostMismatchOverride("health", r.target, check, rest);
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          return { line: `rig      ${url} [${authMode}] — error: ${error}`, rec: { url, auth: authMode, ok: false, error } };
        }
      }
      try {
        const init = await probeRig(r.target, token);
        return { line: `rig      ${url} [${authMode}] — negotiated ${init.protocolVersion ?? "?"} agents=${init.agents ?? "?"}`, rec: { url, auth: authMode, ok: true, ...init } };
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        return { line: `rig      ${url} [${authMode}] — error: ${error}`, rec: { url, auth: authMode, ok: false, error } };
      }
    }));
    const rigs: Record<string, unknown>[] = [];
    for (const s of settled) {
      // The per-rig function catches everything; a rejection here is a bug, still reported per rig.
      const v = s.status === "fulfilled" ? s.value : { line: `rig      ${INVALID_RIG} — error: ${String(s.reason)}`, rec: { url: INVALID_RIG, ok: false, error: String(s.reason) } };
      out.line(v.line); rigs.push(v.rec);
    }
    if (!rigList.length) {
      out.line(policy
        ? "(no direct-ws rigs: the target policy lists no url target)"
        : `(no direct-ws rigs configured — set ${RIGS_ENV}=wss://host[:port][,…] (ws:// for loopback/private IP literals) to include direct-WebSocket hosts)`);
    }
    out.result({ stateDir: rollup, tunnelSweep: tunnelScope, hosts, rigs, rigsConfigured: rigList.length > 0 });
  } catch (e) {
    throw withRollup(e, rollup);
  }
}
/** A whole-run health failure carries the roll-up (`stateDir`) in its
 *  --json error object. CliErrors (incl. envelope refusals) keep their
 *  class; anything else is classified as main() would, then wrapped. */
function withRollup(e: unknown, rollup: StateRollup): unknown {
  if (e instanceof CliError) { e.extra = { ...(e.extra ?? {}), stateDir: rollup }; return e; }
  const c = classifyError(e);
  return new CliError(c.code, c.message, { exitCode: c.exitCode, extra: { ...(c.extra ?? {}), stateDir: rollup }, jsonMessage: c.jsonMessage, stderrOnly: c.stderrOnly, quietHuman: c.quietHuman });
}
/** health's rig token (--token-file, else AHP_DEVTUNNEL_TOKEN), resolved
 *  only when one is configured. Any problem with a configured token is a
 *  usage error before any I/O — never a silent fall back to no token.
 *  resolveDirectToken already maps every token-file problem (missing,
 *  unreadable, empty, malformed) to usage, so health needs no mapping
 *  of its own. */
async function healthToken(tokenFile: string | undefined): Promise<Secret> {
  return (await resolveDirectToken(tokenFile)).token;
}
/** One rig: direct transport (Bearer, or none for a loopback literal),
 *  initialize, done — open + initialize bounded by RIG_TIMEOUT_MS. */
async function probeRig(target: DirectTarget, token: Secret | undefined): Promise<{ protocolVersion: string | null; agents: number | null }> {
  const deadline = Date.now() + RIG_TIMEOUT_MS;
  const transport = await openDirectTransport(target, { token, timeoutMs: RIG_TIMEOUT_MS, wireFile: activeWire });
  return runClient(transport, async (_client, init) => {
    const r = (init ?? {}) as { protocolVersion?: unknown; agents?: unknown; snapshots?: { resource?: unknown; state?: { agents?: unknown } }[] };
    const agents = Array.isArray(r.agents) ? r.agents
      : (Array.isArray(r.snapshots) ? r.snapshots.find((x) => x?.resource === "ahp-root://")?.state?.agents : undefined);
    return { protocolVersion: typeof r.protocolVersion === "string" ? r.protocolVersion : null, agents: Array.isArray(agents) ? agents.length : null };
  }, Math.max(1, deadline - Date.now()));
}
/** The tunnel sweep: one sign-in read (never creates the state dir), ONE
 *  tunnel list call. Under a policy only its tunnel selectors are probed —
 *  each must match at most one listed tunnel (checked for all of them
 *  before any host is contacted); one that matches none is reported
 *  `not-found`; unlisted account tunnels are never printed. */
async function healthTunnels(policy: TargetPolicy | null, out: Output): Promise<Record<string, unknown>[]> {
  const token = await freshAccessToken(stateReadPath(".tokens.json"), auth);
  const list = await tunnels.listAgentHostTunnels(token);
  let targets: { sel?: string; tunnel?: TunnelInfo }[];
  if (policy) {
    for (const sel of policy.tunnels) assertUnambiguousPick(list, sel);
    targets = [...policy.tunnels].map((sel) => ({ sel, tunnel: list.find((x) => x.tunnelId === sel || x.name === sel) }));
  } else targets = list.map((tunnel) => ({ tunnel }));
  const hosts: Record<string, unknown>[] = []; const seen = new Set<string>();
  for (const { sel, tunnel: t } of targets) {
    if (!t) { out.line(`missing  ${sel}  — in the target policy, not found among the account's agent-host tunnels`); hosts.push({ host: sel, state: "not-found" }); continue; }
    if (seen.has(t.tunnelId)) continue; // the policy names one tunnel by both id and name
    seen.add(t.tunnelId);
    const base = { host: t.name, tunnelId: t.tunnelId, protocolVersion: t.protocolVersion };
    if (!isOnline(t)) { out.line(`offline  ${t.name}  id=${t.tunnelId} protocolv${t.protocolVersion}`); hosts.push({ ...base, state: "offline" }); continue; }
    try {
      const { sessions, protocolVersion } = await tunnelSessions(token, t);
      const b = statusBreakdown(sessions);
      out.line(`online   ${t.name}  id=${t.tunnelId} protocolv${t.protocolVersion} — ${sessions.length} sessions: ${b.input_needed} input-needed, ${b.in_progress} in-progress, ${b.idle} idle, ${b.error} error`);
      hosts.push({ ...base, state: "online", ahpProtocolVersion: protocolVersion ?? null, sessionCount: sessions.length, breakdown: b });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      out.line(`online?  ${t.name}  id=${t.tunnelId} — probe failed: ${msg}`);
      hosts.push({ ...base, state: "probe-failed", error: msg });
    }
  }
  return hosts;
}
const HELP = new Set(["--help", "-h", "help"]);
/** package.json version (one level up from src/ or dist/). */
export function packageVersion(): string {
  return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
}
/** Commands that accept --json (README "JSON output"). */
export const JSON_COMMANDS = Object.keys(COMMANDS).filter((c) => COMMANDS[c].bools.includes("--json"));
/** General help text, generated from the COMMANDS flag specs. Resolves the
 *  state dir without creating it. */
export function generalUsage(): string {
  const { dir } = resolveStateDir();
  const lines: string[] = ["Usage: ahp-devtunnel-cli <command> [flags]", "", "Commands:"];
  const grouped = new Set<string>();
  for (const g of COMMAND_GROUPS) {
    const members = g.commands.filter((name) => Object.hasOwn(COMMANDS, name));
    if (!members.length) continue;
    lines.push("", `  ${g.name}:`);
    for (const name of members) { grouped.add(name); lines.push(`  ${COMMANDS[name].usage.replace(/^ahp-devtunnel-cli /, "")}`); }
  }
  const other = Object.keys(COMMANDS).filter((k) => !grouped.has(k));
  if (other.length) {
    lines.push("", "  Other:");
    for (const name of other) lines.push(`  ${COMMANDS[name].usage.replace(/^ahp-devtunnel-cli /, "")}`);
  }
  lines.push(
    "",
    "  help [command] | --help | -h     show this help (or one command's usage)",
    "  --version | -V                   print the version",
    `  --json                           exactly one JSON value on stdout, human text on stderr (${JSON_COMMANDS.join(", ")})`,
    "  --jsonl                          watch only: one compact JSON object per line (snapshot, actions, end|error)",
    "",
    `State directory: ${dir} (override with AHP_DEVTUNNEL_HOME)`,
  );
  return lines.join("\n");
}
/** One command's help: its usage line, plus its notes when it has any. */
function commandHelp(cmd: string): string {
  const c = COMMANDS[cmd];
  return c.notes ? `Usage: ${c.usage}\n\n${c.notes}` : `Usage: ${c.usage}`;
}
/** Entry point. Exported (with argv injectable) so tests can drive the
 *  guard paths in-process; the module itself has no side effects on import.
 *  Every failure is rendered here (reportError): human mode prints the
 *  message on stderr; --json prints `{error, message}` on stdout. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  resetJsonWriter();
  activePolicy = null; attempt = undefined; activeWire = undefined;
  const [cmd, ...rest] = argv;
  const out = new Output(rest.includes("--json"), (cmd === "watch" && rest.includes("--jsonl") && !rest.includes("--json")) || cmd === "events");
  try {
    await dispatch(cmd, rest, out);
  } catch (e) {
    reportError(out, e);
  }
}
/** The dir getter for a run's ActionAttempt. Mutating commands get the
 *  creating stateDir(): their intent/outcome lines must land, and the
 *  state dir is theirs to create. health is read-only and creates no
 *  state directory, so it gets the pure resolution instead: an envelope
 *  refusal on a machine with no state dir fails the log append with
 *  ENOENT — surfaced by ActionAttempt's loud ACTION LOG WRITE FAILED
 *  warning — rather than creating the directory just to log itself.
 *  The refusal's class and the run's exit are untouched either way. */
/** Does this invocation mutate host state? Command-level for every
 *  verb except `files`, the one mixed command: its read
 *  subcommands stay usable under the read-only latch and unlogged,
 *  its write subcommands are mutations in full. An unknown/absent
 *  files subcommand mutates nothing — cmdFiles refuses it as usage
 *  before any I/O, so the latch never needs to speak first. */
export function isMutatingCommand(cmd: string, rest: string[]): boolean {
  if (!MUTATING_COMMANDS.has(cmd)) return false;
  if (cmd !== "files") return true;
  const [sub] = positionalsOf("files", rest);
  return (FILES_WRITE_SUBCOMMANDS as readonly string[]).includes(sub ?? "");
}
export function attemptDirFor(cmd: string): string {
  return cmd === "health" ? resolveStateDir().dir : stateDir();
}
async function dispatch(cmd: string | undefined, rest: string[], out: Output): Promise<void> {
  // --help / --version: exit 0, no gates, no state dir created, no I/O.
  if (cmd === undefined || HELP.has(cmd)) {
    const sub = cmd === "help" ? rest.find((a) => a !== "--json") : undefined;
    const text = sub && Object.hasOwn(COMMANDS, sub) ? commandHelp(sub) : generalUsage();
    out.line(text);
    out.result({ usage: text });
    return;
  }
  if (cmd === "--version" || cmd === "-V") { out.line(packageVersion()); out.result({ version: packageVersion() }); return; }
  if (Object.hasOwn(COMMANDS, cmd) && rest.some((a) => a === "--help" || a === "-h")) {
    const text = commandHelp(cmd);
    out.line(text); out.result({ command: cmd, usage: text }); return;
  }
  if (!Object.hasOwn(COMMANDS, cmd)) throw new CliError("usage", `unknown command: ${cmd}`, { stderrOnly: generalUsage() });
  // Action log: every live mutation attempt, and every envelope refusal
  // (any command), gets an entry; see src/action-log.ts.
  const live = isMutatingCommand(cmd, rest) && !rest.includes("--dry-run");
  const a = new ActionAttempt(cmd, () => attemptDirFor(cmd), undefined, () => activePolicy !== null);
  attempt = a;
  activeWire = argOf(rest)("--wire");
  const ref = targetRefOf(rest);
  a.host = ref ? hostScopeOf(ref) : null;
  a.session = argOf(rest)("--session") ?? null;
  try {
    // Flag validation first: before gates, tokens, or any network I/O.
    // FlagError → reportError (usage code; the usage line stays on stderr).
    validateFlags(cmd, rest);
    // Read-only latch: a live mutation is refused before anything else.
    // Resolution-aware: the resolved dir's latch, plus the legacy
    // package-root latch when the state dir is not pinned — the same
    // scoping as the .disconnected kill switch.
    if (live) assertNotLatched(cmd);
    await runCommand(cmd, rest, out);
  } catch (e) {
    if (live || e instanceof EnvelopeRefusal) a.finish(outcomeOf(e, a));
    throw e;
  }
  if (live) a.finish("ok");
}
/** Outcome of a failed run: after dispatch it is an error (certainty comes
 *  from the stage reached); before it, the CLI's own refusals (envelope,
 *  flags, gates, allowlist, tickets, kill switch, canary) are "refused",
 *  anything else (host/transport failures) is "error". */
const REFUSAL_CODES = new Set(["usage", "disconnected", "gate-disabled", "not-allowlisted", "sha-mismatch", "title-mismatch", "host-refused", "gate-open"]);
function outcomeOf(e: unknown, a: ActionAttempt): ActionResult {
  // A host refusal (an RpcError response) is a refusal at any stage:
  // the host declined the request, so nothing was mutated by it.
  if (e instanceof RpcError) return "refused";
  if (a.stage !== "pre") return "error";
  if (e instanceof EnvelopeRefusal || e instanceof FlagError || e instanceof GateFilesError || e instanceof DisconnectedError || e instanceof CapabilityDeniedError || e instanceof CanaryError) return "refused";
  if (e instanceof CliError && REFUSAL_CODES.has(e.code)) return "refused";
  return "error";
}
/** serve-mcp (Cluster H slice 1): long-lived MCP server over stdio.
 *  Stdout is MCP JSON-RPC only — this command never uses Output, and
 *  every diagnostic goes to stderr. Hosts are resolved and validated
 *  up front through the usual resolveHost path (explicit target,
 *  target policy, token binding) so a misconfigured server fails at
 *  start, not on first tool call; connections open lazily per host
 *  and are held for the server's life. The seat is required
 *  server-start configuration. */
interface McpHostEntry { name?: string; tunnel?: string; url?: string; tokenFile?: string; noToken?: boolean; allowHostMismatch?: boolean }
async function cmdServeMcp(rest: string[]): Promise<void> {
  gateHostCommands();
  const arg = argOf(rest);
  const seat = arg("--seat"), hostsFile = arg("--hosts-file"), lifecycleFile = arg("--lifecycle-file");
  const usage = `Usage: ${COMMANDS["serve-mcp"].usage}`;
  if (!seat) throw usageError(usage, "serve-mcp requires --seat <seat> (server-start identity recorded in every action-log line)");
  const single = hasTarget(rest);
  if (single === (hostsFile !== undefined)) {
    throw usageError(usage, "serve-mcp requires exactly one host configuration: --tunnel/--url, or --hosts-file <path>");
  }
  let entries: McpHostEntry[];
  if (hostsFile !== undefined) {
    const text = await readCallerFile("--hosts-file", hostsFile);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new CliError("usage", `hosts file is not valid JSON: ${hostsFile}`); }
    if (!Array.isArray(parsed) || parsed.length === 0) throw new CliError("usage", "hosts file must be a non-empty JSON array of {name?, tunnel?|url?, tokenFile?, noToken?, allowHostMismatch?}");
    entries = parsed as McpHostEntry[];
  } else {
    entries = [{
      ...(arg("--tunnel") !== undefined ? { tunnel: arg("--tunnel") } : {}),
      ...(arg("--url") !== undefined ? { url: arg("--url") } : {}),
      ...(arg("--token-file") !== undefined ? { tokenFile: arg("--token-file") } : {}),
      ...(rest.includes("--no-token") ? { noToken: true } : {}),
      ...(rest.includes("--allow-host-mismatch") ? { allowHostMismatch: true } : {}),
    }];
  }
  const warn = (m: string) => console.error(m);
  const hosts: HostConfig[] = [];
  const seenNames = new Set<string>();
  let policyActive = false;
  for (const [i, e] of entries.entries()) {
    if (!e || typeof e !== "object" || (e.tunnel === undefined) === (e.url === undefined)) {
      throw new CliError("usage", `hosts[${i}] must name exactly one of tunnel / url`);
    }
    if ((e as Record<string, unknown>).token !== undefined) {
      throw new CliError("usage", `hosts[${i}] carries a token value — token values never ride in config; use tokenFile`);
    }
    const fakeRest: string[] = [];
    if (e.tunnel !== undefined) fakeRest.push("--tunnel", String(e.tunnel));
    if (e.url !== undefined) fakeRest.push("--url", String(e.url));
    if (e.tokenFile !== undefined) fakeRest.push("--token-file", String(e.tokenFile));
    if (e.noToken) fakeRest.push("--no-token");
    if (e.allowHostMismatch) fakeRest.push("--allow-host-mismatch");
    // Explicit-target discipline: serve-mcp is not a one-shot mutation,
    // but a configured host must still be explicit — resolveHost's
    // mutating check keys off the global attempt, so assert here.
    assertExplicitTarget("serve-mcp", e.url !== undefined ? { kind: "direct", url: parseDirectUrl(String(e.url)).url } : { kind: "tunnel", sel: e.tunnel === undefined ? undefined : String(e.tunnel) }, true);
    const host = await resolveHost(fakeRest);
    if (activePolicy) policyActive = true;
    const scope = scopeOf(host);
    const name = typeof e.name === "string" && e.name ? e.name : scope;
    if (seenNames.has(name)) throw new CliError("usage", `duplicate host name in serve-mcp configuration: ${name}`);
    seenNames.add(name);
    hosts.push({
      name, scope,
      connect: async (gate: WriteGate): Promise<HostConnection> => {
        let transport: AhpTransport;
        let label: string; let tunnelId = "";
        if (host.kind === "direct") {
          transport = await openDirectTransport(host.target, { token: host.token, writeGate: gate, wireFile: activeWire });
          label = host.target.label;
        } else {
          const token = await access();
          const tunnel = pick(await tunnels.listAgentHostTunnels(token), host.sel);
          if (!isOnline(tunnel)) throw new CliError("host-error", `tunnel offline: ${tunnel.name}`);
          label = tunnel.name; tunnelId = tunnel.tunnelId;
          transport = (await openTunnelTransport(await tunnels.resolveConnectTarget(token, tunnel), { writeGate: gate, wireFile: activeWire })).transport;
        }
        const client = new AhpClient(transport);
        const close = async () => { await client.shutdown().catch(() => {}); };
        try {
          client.connect();
          const clientId = await initClientWithId(client, "mcp");
          return { client, clientId, label, tunnelId, scope, gate, close };
        } catch (err) { await close(); throw err; }
      },
    });
  }
  const ctx = new McpContext({
    seat, stateDir: stateDir(), hosts, policyActive,
    ...(lifecycleFile !== undefined ? { lifecycleFile } : {}),
    warn,
  });
  const core = new McpCore(buildTools(ctx), { name: "ahp-devtunnel-cli", version: packageVersion() }, (msg) => {
    process.stdout.write(JSON.stringify(msg) + "\n");
  });
  warn(`serve-mcp: seat=${seat} hosts=${hosts.map((h) => h.name).join(",")} server=${ctx.serverId} — MCP on stdio, diagnostics on stderr`);
  try {
    await serveStdio(core, process.stdin, (line) => process.stdout.write(line + "\n"), warn);
  } finally {
    await ctx.closeAll();
  }
}
async function runCommand(cmd: string, rest: string[], out: Output): Promise<void> {
  if (cmd === "auth") return cmdAuth();
  if (cmd === "hosts") return cmdHosts(out);
  if (cmd === "disconnect") {
    const already = isDisconnected();
    setDisconnected();
    console.log(already
      ? "Already disconnected — the .disconnected flag is in place."
      : `Disconnected — created the .disconnected flag in ${stateDir()}.`);
    console.log("No connections to your AHP hosts will be made (probe/sync/enrich refuse before any network I/O, and the transport refuses too) until you run `ahp-devtunnel-cli connect`.");
    return;
  }
  if (cmd === "connect") {
    const was = isDisconnected();
    setConnected();
    console.log(was
      ? "Connected — removed the .disconnected flag. The connector may connect to your AHP hosts again."
      : "Already connected — no .disconnected flag was present.");
    return;
  }
  if (cmd === "connection") {
    console.log(isDisconnected()
      ? "disconnected — the .disconnected flag is present; probe/sync/enrich will refuse to connect to any AHP host. Run `ahp-devtunnel-cli connect` to re-enable."
      : "connected — no .disconnected flag; the connector may connect to your AHP hosts.");
    return;
  }
  if (cmd === "bind-token") return cmdBindToken(rest, out);
  if (cmd === "envelope") return cmdEnvelope(rest, out);
  if (cmd === "probe" || cmd === "sync") return cmdProbeSync(cmd, rest, out);
  if (cmd === "enrich") return cmdEnrich(rest, out);
  if (cmd === "prompt") return cmdPrompt(rest, out);
  if (cmd === "archive") return cmdArchive(rest, out);
  if (cmd === "send") return cmdSend(rest, out);
  if (cmd === "spawn") return cmdSpawn(rest, out);
  if (cmd === "spawn-send") return cmdSpawnSend(rest, out);
  if (cmd === "exec") return cmdExec(rest, out);
  if (cmd === "export") return cmdExport(rest, out);
  if (cmd === "customizations") return cmdCustomizations(rest, out);
  if (cmd === "toggle") return cmdToggle(rest, out);
  if (cmd === "publish") return cmdPublish(rest, out);
  if (cmd === "dispose") return cmdDispose(rest, out);
  if (cmd === "unqueue") return cmdUnqueue(rest, out);
  if (cmd === "cancel") return cmdCancel(rest, out);
  if (cmd === "resume") return cmdResume(rest, out);
  if (cmd === "serve-mcp") return cmdServeMcp(rest);
  if (cmd === "mark-read") return cmdMarkRead(rest, out);
  if (cmd === "draft") return cmdDraft(rest, out);
  if (cmd === "dispose-chat") return cmdDisposeChat(rest, out);
  if (cmd === "reorder") return cmdReorder(rest, out);
  if (cmd === "resolve") return cmdResolve(rest, out);
  if (cmd === "automations") return cmdAutomations(rest, out);
  if (cmd === "files") return cmdFiles(rest, out);
  if (cmd === "changes") return cmdChanges(rest, out);
  if (cmd === "models") return cmdModels(rest, out);
  if (cmd === "agents") return cmdAgents(rest, out);
  if (cmd === "fanout") return cmdFanout(rest, out);
  if (cmd === "read") return cmdRead(rest, out);
  if (cmd === "wait") return cmdWait(rest, out);
  if (cmd === "gates") return cmdGates(rest, out);
  if (cmd === "sessions") return cmdSessions(rest, out);
  if (cmd === "watch") return cmdWatch(rest, out);
  if (cmd === "events") return cmdEvents(rest, out);
  if (cmd === "state") return cmdState(rest, out);
  if (cmd === "steer") return cmdSteer(rest, out);
  if (cmd === "registry-advance") return cmdRegistryAdvance(rest, out);
  if (cmd === "term") return cmdTerm(rest, out);
  if (cmd === "answer") return cmdAnswer(rest, out);
  if (cmd === "attend") return cmdAttend(rest, out);
  if (cmd === "health") return cmdHealth(rest, out);
  if (LANE_COMMANDS.has(cmd)) return runLaneCommand(cmd, rest, out, COMMANDS[cmd].usage);
  throw new CliError("usage", `unknown command: ${cmd}`, { stderrOnly: generalUsage() });
}
/** True when this module is the process entry (node/tsx src/cli.ts, or a
 *  symlinked bin), false when imported (tests). */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (isEntry()) main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
