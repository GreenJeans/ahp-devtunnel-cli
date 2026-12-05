#!/usr/bin/env node
/** CLI entry point. Commands, their flags, and usage lines are defined in src/flags.ts (COMMANDS); flags are validated there before dispatch. */
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url"; import { basename, dirname, join } from "node:path";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import * as AhpTypes from "@microsoft/agent-host-protocol";
import { GitHubDeviceAuth, Secret } from "./github-device-auth.js";
import { DevTunnelsClient, isOnline, type TunnelInfo } from "./devtunnels-client.js";
import { openTunnelTransport } from "./tunnel-transport.js";
import { decodeStatus, mapSession, statusBreakdown, toSessionRecordArgs, type MappedSession } from "./map-session.js";
import type { SessionState } from "@microsoft/agent-host-protocol";
import { enrichSessions, type EnrichmentEntry } from "./enrich.js";
import { loadTokens, saveTokens, freshAccessToken } from "./token-store.js";
import { assertConnected, isDisconnected, setConnected, setDisconnected } from "./connection.js";
import { loadWriteGate, type WriteGate } from "./capability.js";
import { buildSimpleAttachment, CanaryError, dispatchPrompt, isSendMode, listCustomAgents, planPrompt, SEND_MODES, sha256Hex, type ModelSelection, type SendMode, type SimpleAttachment } from "./prompt.js";
import { fetchSessionTurns, formatTurns } from "./read.js";
import { withSendGate, withSpawnGate } from "./gate-files.js";
import { archiveTicketSha, dispatchArchive, planArchive } from "./archive.js";
import { waitForSessionStatus, type WaitTarget } from "./wait.js";
import { collectFanout, formatFanout } from "./fanout.js";
import { formatProbeLine } from "./probe.js";
import WebSocket from "ws";
import { COMMANDS, FlagError, validateFlags } from "./flags.js";
import { resolveStateDir, stateDir, statePath } from "./state-dir.js";

const auth = new GitHubDeviceAuth(); const tunnels = new DevTunnelsClient();
const VERSIONS = (AhpTypes as { SUPPORTED_PROTOCOL_VERSIONS?: readonly string[] }).SUPPORTED_PROTOCOL_VERSIONS ?? ["1.0.0", "0.9.0"];
/** AHP initialize clientId prefix (a UUID or role suffix is appended). */
const CLIENT_ID_PREFIX = "ahp-devtunnel-cli";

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
 *  host (probe / sync / enrich). Runs before access() and any Dev Tunnels
 *  REST call, so a disconnected run does zero network I/O: one stderr line,
 *  nonzero exit. auth and hosts are deliberately NOT gated — auth is GitHub
 *  sign-in only, hosts lists tunnels via REST; neither connects to a host. */
function gateHostCommands(): boolean {
  try { assertConnected(); return true; }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; return false; }
}
function pick(list: TunnelInfo[], sel?: string): TunnelInfo {
  const t = sel ? list.find((x) => x.tunnelId === sel || x.name === sel) : list.find(isOnline) ?? list[0];
  if (!t) throw new Error(sel ? `No tunnel matching '${sel}'` : "No agent-host tunnels found");
  return t;
}
async function fetchSessions(sel?: string): Promise<{ tunnel: TunnelInfo; sessions: MappedSession[]; protocolVersion: string | undefined }> {
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const tunnel = pick(list, sel);
  const target = await tunnels.resolveConnectTarget(token, tunnel); // fresh connect token per connect
  const { transport } = await openTunnelTransport(target);
  const client = new AhpClient(transport);
  try {
    client.connect();
    const init = await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const protocolVersion = (init as { protocolVersion?: string } | undefined)?.protocolVersion;
    const items: AhpTypes.SessionSummary[] = []; let cursor: string | undefined;
    do {
      const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100, ...(cursor ? { cursor } : {}) } as never);
      items.push(...(page.items as AhpTypes.SessionSummary[])); cursor = (page as { nextCursor?: string }).nextCursor;
    } while (cursor);
    return { tunnel, sessions: items.map((s) => mapSession({ tunnelId: tunnel.tunnelId, name: tunnel.name }, s)), protocolVersion };
  } finally { await client.shutdown().catch(() => {}); }
}
/** Enrich every unarchived session on each online tunnel (or one selected
 *  tunnel) with chat/changeset content signals and write
 *  captures/enrichment.json, keyed by the stable external key. Prints
 *  per-host counts only — never turn content. */
async function cmdEnrich(sel?: string, sessionsFile?: string, outFile?: string): Promise<void> {
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const targets = sel ? [pick(list, sel)] : list.filter(isOnline);
  let onlyExternalKeys: Set<string> | undefined;
  if (sessionsFile) {
    const rows = JSON.parse(await readFile(sessionsFile, "utf8")) as { externalKey?: string }[];
    onlyExternalKeys = new Set(rows.map((r) => r.externalKey).filter((k): k is string => !!k));
    if (!onlyExternalKeys.size) { console.error(`no externalKeys in ${sessionsFile}`); process.exitCode = 1; return; }
    console.log(`targeted enrich: ${onlyExternalKeys.size} sessions from ${sessionsFile}`);
  }
  const record: Record<string, EnrichmentEntry> = {};
  for (const tunnel of targets) {
    if (!isOnline(tunnel)) { console.log(`Host: ${tunnel.name} (${tunnel.tunnelId}) — offline, skipped`); continue; }
    const target = await tunnels.resolveConnectTarget(token, tunnel); // fresh connect token per connect
    const { transport } = await openTunnelTransport(target);
    const client = new AhpClient(transport);
    try {
      client.connect();
      await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
      const items: AhpTypes.SessionSummary[] = []; let cursor: string | undefined;
      do {
        const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100, ...(cursor ? { cursor } : {}) } as never);
        items.push(...(page.items as AhpTypes.SessionSummary[])); cursor = (page as { nextCursor?: string }).nextCursor;
      } while (cursor);
      const { record: hostRecord, counts } = await enrichSessions(client, { tunnelId: tunnel.tunnelId, name: tunnel.name }, items, { onlyExternalKeys });
      Object.assign(record, hostRecord);
      console.log(`Host: ${tunnel.name} (${tunnel.tunnelId}) — ${counts.enriched} sessions enriched: ${counts.openQuestions} open questions, ${counts.withPrLinks} with PRs/work items, ${counts.withUnaddressed} with unaddressed items${counts.failed ? `, ${counts.failed} summary-only (enrichment failed)` : ""}`);
    } finally { await client.shutdown().catch(() => {}); }
  }
  const dir = join(stateDir(), "captures");
  await mkdir(dir, { recursive: true });
  const out = outFile ?? join(dir, "enrichment.json");
  await writeFile(out, JSON.stringify(record, null, 2) + "\n");
  console.log(`${out}: ${Object.keys(record).length} sessions total`);
}
/** Full-turn read (READ tier): print or save a session's complete turn
 *  texts for grading. --turns N keeps only the last N. Default output is
 *  stdout; --out writes to a file (caller owns retention: grade, delete). */
async function cmdRead(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel"), sessionUri = arg("--session"), outFile = arg("--out");
  const turnsArg = arg("--turns");
  const lastN = turnsArg !== undefined ? Number.parseInt(turnsArg, 10) : undefined;
  if (!tunnelSel || !sessionUri || (turnsArg !== undefined && (!Number.isInteger(lastN) || (lastN as number) < 1))) {
    console.error("Usage: ahp-devtunnel-cli read --tunnel <name|id> --session <ahp-session:/…> [--turns <n>] [--out <path>]");
    process.exitCode = 1; return;
  }
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const tunnel = pick(list, tunnelSel);
  if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
  const target = await tunnels.resolveConnectTarget(token, tunnel);
  const { transport } = await openTunnelTransport(target);
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const read = await fetchSessionTurns(client, sessionUri);
    const rendered = formatTurns(read, lastN);
    if (outFile) { await writeFile(outFile, rendered); console.log(`${outFile}: ${read.turns.length} turns total, ${lastN ?? read.turns.length} rendered`); }
    else console.log(rendered);
  } finally { await client.shutdown().catch(() => {}); }
}

/** Anchor → children → PRs tree (READ tier). Children are found from the
 *  anchor's transcript (spawn tool results carry child URIs; the host
 *  records no parent pointer on children — see src/fanout.ts). */
async function cmdFanout(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel"), anchorUri = arg("--anchor");
  const asJson = rest.includes("--json");
  if (!tunnelSel || !anchorUri) {
    console.error("Usage: ahp-devtunnel-cli fanout --tunnel <name|id> --anchor <ahp-session:/…> [--json]");
    process.exitCode = 1; return;
  }
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const tunnel = pick(list, tunnelSel);
  if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
  const target = await tunnels.resolveConnectTarget(token, tunnel);
  const { transport } = await openTunnelTransport(target);
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const items: AhpTypes.SessionSummary[] = []; let cursor: string | undefined;
    do {
      const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100, ...(cursor ? { cursor } : {}) } as never);
      items.push(...(page.items as AhpTypes.SessionSummary[])); cursor = (page as { nextCursor?: string }).nextCursor;
    } while (cursor);
    const tree = await collectFanout(client, anchorUri, items);
    console.log(asJson ? JSON.stringify(tree, null, 2) : formatFanout(tree));
  } finally { await client.shutdown().catch(() => {}); }
}
/** Optional document attachment for prompt/send: --attach-file <path> with
 *  --attach-sha256 <hex> (both or neither; live sends verify the hash,
 *  dry-run prints it). The file text rides as a simple attachment's
 *  modelRepresentation. Returns undefined when not attaching; throws
 *  with a user-facing message on misuse/mismatch. */
async function loadAttachment(rest: string[], live: boolean): Promise<{ attachment: SimpleAttachment; attachSha: string } | undefined> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const attachFile = arg("--attach-file"), attachShaArg = arg("--attach-sha256");
  if ((attachFile === undefined) !== (attachShaArg === undefined)) throw new Error("--attach-file and --attach-sha256 must be given together");
  if (!attachFile || !attachShaArg) return undefined;
  const attachText = await readFile(attachFile, "utf8");
  const attachSha = sha256Hex(attachText);
  if (live && attachShaArg !== attachSha) throw new Error(`attachment sha256 mismatch: ticket ${attachShaArg} vs file ${attachSha} — aborting, nothing sent`);
  return { attachment: buildSimpleAttachment(basename(attachFile), attachText), attachSha };
}

/** Tier 3 direct-drive: send one exact-text prompt to one allowlisted
 *  session. --dry-run resolves + canaries + prints the envelope, sends
 *  nothing. Live requires --confirm-sha256 matching the text file, the
 *  .write-enabled flag, and the session URI in .write-sessions. Prints
 *  hashes/counts only, never the text. */
async function cmdPrompt(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel"), sessionUri = arg("--session"), textFile = arg("--text-file");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256"), expectTitle = arg("--expect-title");
  if (!tunnelSel || !sessionUri || !textFile || (dryRun === (confirmSha !== undefined))) {
    console.error("Usage: ahp-devtunnel-cli prompt --tunnel <name|id> --session <ahp-session:/…> --text-file <path> (--dry-run | --confirm-sha256 <hex>) [--expect-title <title>] [--mode immediate|queue|steer|stop-and-send]");
    process.exitCode = 1; return;
  }
  const mode = parseModeArg(rest);
  if (mode instanceof Error) { console.error(mode.message); process.exitCode = 1; return; }
  const connectorDir = stateDir();
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) { console.error(`session not in .write-sessions allowlist: ${sessionUri}`); process.exitCode = 1; return; }
  if (!dryRun && !gate.enabled) { console.error("WRITE tier disabled: .write-enabled flag absent"); process.exitCode = 1; return; }
  const text = await readFile(textFile, "utf8");
  const textSha = sha256Hex(text);
  if (!dryRun && confirmSha !== textSha) { console.error(`sha256 mismatch: ticket ${confirmSha} vs file ${textSha} — aborting, nothing sent`); process.exitCode = 1; return; }
  let loaded: Awaited<ReturnType<typeof loadAttachment>>;
  try { loaded = await loadAttachment(rest, !dryRun); } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; return; }
  await runPromptFlow({ tunnelSel, sessionUri, text, textSha, expectTitle, dryRun, gate, attachments: loaded ? [loaded.attachment] : undefined, attachSha: loaded?.attachSha, model: loadModelSelection(rest), agent: loadAgentArg(rest), mode });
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
/** Archive (or --unarchive) one existing session. Ticket hash =
 *  sha256("<archive|unarchive>\n<sessionUri>"). --dry-run resolves +
 *  canaries + prints the envelope, sends nothing. Live requires
 *  --confirm-sha256 matching the ticket, the .write-enabled flag, and the
 *  session URI in .write-sessions. Canary aborts if the session is already
 *  in the target state. Verified by reading the IsArchived flag back; a
 *  verify timeout is outcome UNKNOWN — never retried. */
async function cmdArchive(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel"), sessionUri = arg("--session");
  const dryRun = rest.includes("--dry-run"), confirmSha = arg("--confirm-sha256"), expectTitle = arg("--expect-title");
  const isArchived = !rest.includes("--unarchive");
  if (!tunnelSel || !sessionUri || (dryRun === (confirmSha !== undefined))) {
    console.error("Usage: ahp-devtunnel-cli archive --tunnel <name|id> --session <ahp-session:/…> [--unarchive] (--dry-run | --confirm-sha256 <hex>) [--expect-title <title>]");
    process.exitCode = 1; return;
  }
  const direction = isArchived ? "archive" : "unarchive";
  const ticketSha = archiveTicketSha(sessionUri, isArchived);
  const connectorDir = stateDir();
  const { gate, sessionUris } = loadWriteGate(connectorDir);
  if (!sessionUris.has(sessionUri)) { console.error(`session not in .write-sessions allowlist: ${sessionUri}`); process.exitCode = 1; return; }
  if (!dryRun && !gate.enabled) { console.error("WRITE tier disabled: .write-enabled flag absent"); process.exitCode = 1; return; }
  if (!dryRun && confirmSha !== ticketSha) { console.error(`sha256 mismatch: confirm ${confirmSha} vs ticket ${ticketSha} (${direction}) — aborting, nothing sent`); process.exitCode = 1; return; }
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const tunnel = pick(list, tunnelSel);
  if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
  const target = await tunnels.resolveConnectTarget(token, tunnel);
  const { transport } = await openTunnelTransport(target, { writeGate: gate });
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const planned = await planArchive(client, { sessionUri, isArchived, expectTitle });
    console.log(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} title=${JSON.stringify(planned.plan.title)} direction=${direction} ticketSha256=${ticketSha}`);
    if (dryRun) {
      console.log(JSON.stringify({ channel: planned.plan.sessionUri, action: planned.plan.action }, null, 2));
      console.log("dry-run: nothing dispatched");
      await planned.tracker.close();
      return;
    }
    gate.channels.add(planned.plan.sessionUri); // canary passed: allow exactly this session, this connection
    const result = await dispatchArchive(client, planned);
    console.log(`dispatched ${direction} clientSeq=${result.clientSeq} verified=${result.verified}`);
    if (!result.verified) { console.error("verify timeout: outcome UNKNOWN — do not retry without explicit approval"); process.exitCode = 1; }
    await planned.tracker.close();
  } catch (e) {
    if (e instanceof CanaryError) { console.error(`canary abort: ${e.message}`); process.exitCode = 1; return; }
    throw e;
  } finally { await client.shutdown().catch(() => {}); }
}
/** Parse --model <id> [--effort <level>] into a ModelSelection. Effort maps
 *  to both thinkingLevel and reasoningEffort (schemas carry both keys;
 *  host ignores unknown keys per ModelSelection @preserveUnknownMembers).
 *  Pick intentionally per task: e.g. builds =
 *  a strong model at high effort; chores = a fast model at high effort. */
function loadModelSelection(rest: string[]): ModelSelection | undefined {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const id = arg("--model");
  if (!id) return undefined;
  const effort = arg("--effort");
  return { id, ...(effort ? { config: { thinkingLevel: effort, reasoningEffort: effort } } : {}) };
}
/** Dry-run/header fragment for the model selection. --model/--effort are
 *  NOT covered by any ticket hash; printing them is how the operator sees
 *  and approves them (see README "What the ticket hash covers"). */
function modelNote(model?: ModelSelection): string {
  if (!model) return " model=(host default)";
  const effort = model.config?.reasoningEffort;
  return ` model=${model.id}${effort ? ` effort=${effort}` : ""}`;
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
 *  job (cmdPrompt: pre-existing files; cmdSend: withWriteGateFiles). */
async function runPromptFlow(opts: { tunnelSel: string; sessionUri: string; text: string; textSha: string; expectTitle?: string; dryRun: boolean; gate?: WriteGate; attachments?: SimpleAttachment[]; attachSha?: string; model?: ModelSelection; agent?: string; mode?: SendMode }): Promise<void> {
  const { tunnelSel, sessionUri, text, textSha, expectTitle, dryRun, gate, attachments, attachSha, model, agent, mode } = opts;
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const tunnel = pick(list, tunnelSel);
  if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
  const target = await tunnels.resolveConnectTarget(token, tunnel);
  const { transport } = await openTunnelTransport(target, { writeGate: gate });
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const planned = await planPrompt(client, { sessionUri, text, expectTitle, attachments, model, agent, mode });
    const agentNote = planned.plan.agent ? ` agent=${planned.plan.agent.name} (${planned.plan.agent.uri})${planned.plan.agent.model ? ` agentModelPin=${planned.plan.agent.model}` : ""}` : "";
    const { plan } = planned;
    const modeNote = ` mode=${plan.mode}${plan.pendingId ? ` pendingId=${plan.pendingId}` : ""}${plan.cancelTurnId ? ` cancelsTurn=${plan.cancelTurnId}` : ""}`;
    console.log(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} chat=${planned.plan.chatUri} textSha256=${textSha} chars=${text.length}${modeNote}${modelNote(model)}${agentNote}${attachSha ? ` attachSha256=${attachSha} attachChars=${attachments?.[0]?.modelRepresentation.length ?? 0}` : ""}`);
    if (dryRun) {
      const action = planned.plan.action;
      const redacted = attachments?.length ? { ...action, message: { ...action.message, attachments: action.message.attachments?.map((a) => ({ ...a, modelRepresentation: `<redacted sha256=${attachSha} chars=${a.modelRepresentation.length}>` })) } } : action;
      console.log(JSON.stringify({
        channel: plan.chatUri, mode: plan.mode,
        ...(plan.pendingId ? { pendingId: plan.pendingId } : {}),
        ...(plan.cancelTurnId ? { cancelsTurn: plan.cancelTurnId, preAction: { type: "chat/turnCancelled", turnId: plan.cancelTurnId } } : {}),
        action: redacted,
      }, null, 2));
      console.log("dry-run: nothing dispatched");
      await planned.chatTracker.close(); await planned.sessionTracker.close();
      return;
    }
    if (!gate) throw new Error("internal: dispatch requested without a write gate");
    gate.channels.add(planned.plan.chatUri); // canary passed: allow exactly this chat, this connection
    const result = await dispatchPrompt(client, planned);
    if (result.cancelledTurnId) console.log(`cancel turnId=${result.cancelledTurnId} cleared=${result.cancelCleared}`);
    if (!result.sent) {
      console.error(`stop-and-send: cancel of turn ${result.cancelledTurnId} did not clear in time — message NOT sent; cancel outcome UNKNOWN, do not retry without explicit approval`);
      process.exitCode = 1;
    } else {
      const idLabel = result.mode === "queue" || result.mode === "steer" ? "pendingId" : "turnId";
      console.log(`dispatched mode=${result.mode} ${idLabel}=${result.turnId} clientSeq=${result.clientSeq} verified=${result.verified}`);
      if (!result.verified) { console.error("verify timeout: outcome UNKNOWN — do not retry without explicit approval"); process.exitCode = 1; }
    }
    await planned.chatTracker.close(); await planned.sessionTracker.close();
  } catch (e) {
    if (e instanceof CanaryError) { console.error(`canary abort: ${e.message}`); process.exitCode = 1; return; }
    throw e;
  } finally { await client.shutdown().catch(() => {}); }
}
/** One-call ticketed send: gate files up → canary → hash check → dispatch →
 *  verify → gates off (always, via withWriteGateFiles finally). The ticket
 *  hash comes from the approved text; this command removes mechanics,
 *  not approval. --dry-run stops after the canary envelope and never opens
 *  gate files or a writeGate. */
async function cmdSend(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel"), sessionUri = arg("--session"), textFile = arg("--text-file");
  const ticketSha = arg("--ticket-sha256"), expectTitle = arg("--expect-title");
  const dryRun = rest.includes("--dry-run");
  if (!tunnelSel || !sessionUri || !textFile || !ticketSha) {
    console.error(`Usage: ${COMMANDS["send"].usage}`);
    process.exitCode = 1; return;
  }
  const mode = parseModeArg(rest);
  if (mode instanceof Error) { console.error(`${mode.message} — aborting, nothing sent, no gate files touched`); process.exitCode = 1; return; }
  const text = await readFile(textFile, "utf8");
  const textSha = sha256Hex(text);
  if (ticketSha !== textSha) { console.error(`sha256 mismatch: ticket ${ticketSha} vs file ${textSha} — aborting, nothing sent, no gate files touched`); process.exitCode = 1; return; }
  let loaded: Awaited<ReturnType<typeof loadAttachment>>;
  try { loaded = await loadAttachment(rest, !dryRun); } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; return; }
  const connectorDir = stateDir();
  await withSendGate(connectorDir, sessionUri, dryRun, async (gate) => {
    await runPromptFlow({ tunnelSel, sessionUri, text, textSha, expectTitle, dryRun, gate, attachments: loaded ? [loaded.attachment] : undefined, attachSha: loaded?.attachSha, model: loadModelSelection(rest), agent: loadAgentArg(rest), mode });
  });
  if (!dryRun) console.log("gates off (.write-enabled removed, .write-sessions restored)");
}
/** Create one session from a ticketed spec file. Spec JSON:
 *  {provider?, workingDirectories?: string[]}. Ticket = sha256 of the spec
 *  file's text (read as UTF-8, hashed as its UTF-8 encoding; equals the
 *  raw file bytes for valid UTF-8), so the operator approves the exact
 *  spec. Single attempt, never blind-retry. Verified against a VS Code
 *  host (session accepted, provider copilotcli, status idle). */
async function cmdSpawn(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel"), specFile = arg("--spec-file"), ticketSha = arg("--ticket-sha256");
  const dryRun = rest.includes("--dry-run");
  if (!tunnelSel || !specFile || !ticketSha) {
    console.error(`Usage: ${COMMANDS["spawn"].usage}`);
    process.exitCode = 1; return;
  }
  const specText = await readFile(specFile, "utf8");
  const specSha = sha256Hex(specText);
  if (ticketSha !== specSha) { console.error(`sha256 mismatch: ticket ${ticketSha} vs spec ${specSha} — aborting, nothing created, no gate files touched`); process.exitCode = 1; return; }
  let spec: { provider?: string; workingDirectories?: string[] };
  try { spec = JSON.parse(specText) as typeof spec; } catch { console.error(`spec file is not valid JSON: ${specFile}`); process.exitCode = 1; return; }
  const sessionUri = `ahp-session:/${randomUUID()}`;
  const connectorDir = stateDir();
  await withSpawnGate(connectorDir, [sessionUri], dryRun, async (gate) => {
    const token = await access();
    const list = await tunnels.listAgentHostTunnels(token);
    const tunnel = pick(list, tunnelSel);
    if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
    const target = await tunnels.resolveConnectTarget(token, tunnel);
    const { transport } = await openTunnelTransport(target, { writeGate: gate });
    const client = new AhpClient(transport);
    try {
      client.connect();
      await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
      const params = { channel: sessionUri, ...(spec.provider ? { provider: spec.provider } : {}), ...(spec.workingDirectories?.length ? { workingDirectories: spec.workingDirectories } : {}) };
      console.log(`Host: ${tunnel.name} (${tunnel.tunnelId}) would create ${JSON.stringify(params)} specSha256=${specSha}`);
      if (dryRun || !gate) { console.log("dry-run: nothing created"); return; }
      await client.request("createSession", params as never);
      const { result } = await client.subscribe(sessionUri);
      const state = (result as { snapshot: { state: { status?: number; provider?: string } } }).snapshot.state;
      console.log(`created session=${sessionUri} provider=${state.provider ?? "?"} status=${state.status ?? "?"}`);
    } finally { await client.shutdown().catch(() => {}); }
  });
  if (!dryRun) console.log("gates off (.write-enabled removed)");
}
/** One-connection spawn + first turn (observed host behaviour: the VS
 *  Code host deletes remote-created sessions with no chat/turn when the
 *  creating client disconnects — spawn and send must share a connection).
 *  Ticket = sha256(specText + "\n" + text), both files read as UTF-8 and
 *  the joined string hashed as UTF-8. Flow: createSession →
 *  createChat if the session has none → planPrompt/dispatchPrompt → wait
 *  on the same connection until the turn settles (idle/input-needed/error
 *  after in-progress) or --timeout-ms (default 600s). Single attempt. */
async function cmdSpawnSend(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel"), specFile = arg("--spec-file"), textFile = arg("--text-file"), ticketSha = arg("--ticket-sha256");
  const timeoutMs = Number(arg("--timeout-ms") ?? 600_000);
  const dryRun = rest.includes("--dry-run");
  if (!tunnelSel || !specFile || !textFile || !ticketSha) {
    console.error(`Usage: ${COMMANDS["spawn-send"].usage}`);
    process.exitCode = 1; return;
  }
  const specText = await readFile(specFile, "utf8");
  const text = await readFile(textFile, "utf8");
  let loaded: Awaited<ReturnType<typeof loadAttachment>>;
  try { loaded = await loadAttachment(rest, !dryRun); } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; return; }
  const combinedSha = sha256Hex(`${specText}\n${text}`);
  if (ticketSha !== combinedSha) { console.error(`sha256 mismatch: ticket ${ticketSha} vs spec+text ${combinedSha} — aborting, nothing created, no gate files touched`); process.exitCode = 1; return; }
  let spec: { provider?: string; workingDirectories?: string[]; agent?: string };
  try { spec = JSON.parse(specText) as typeof spec; } catch { console.error(`spec file is not valid JSON: ${specFile}`); process.exitCode = 1; return; }
  const sessionUri = `ahp-session:/${randomUUID()}`;
  const chatUri = `ahp-chat:/${randomUUID()}`;
  const connectorDir = stateDir();
  await withSpawnGate(connectorDir, [sessionUri, chatUri], dryRun, async (gate) => {
    const token = await access();
    const list = await tunnels.listAgentHostTunnels(token);
    const tunnel = pick(list, tunnelSel);
    if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
    const target = await tunnels.resolveConnectTarget(token, tunnel);
    const { transport } = await openTunnelTransport(target, { writeGate: gate });
    const client = new AhpClient(transport);
    try {
      client.connect();
      await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
      const createParams = { channel: sessionUri, ...(spec.provider ? { provider: spec.provider } : {}), ...(spec.workingDirectories?.length ? { workingDirectories: spec.workingDirectories } : {}) };
      const model = loadModelSelection(rest);
      console.log(`Host: ${tunnel.name} (${tunnel.tunnelId}) would create ${JSON.stringify(createParams)} then send textSha256=${sha256Hex(text)} chars=${text.length}${modelNote(model)}${spec.agent ? ` agent=${spec.agent}` : ""}`);
      if (dryRun || !gate) { console.log("dry-run: nothing created, nothing sent"); return; }
      await client.request("createSession", createParams as never);
      const { result } = await client.subscribe(sessionUri);
      const state = (result as { snapshot: { state: SessionState } }).snapshot.state;
      const hasChat = Boolean(state.defaultChat ?? state.chats?.[0]?.resource);
      if (!hasChat) {
        await client.request("createChat", { channel: sessionUri, chat: chatUri } as never);
        console.log(`created chat=${chatUri} (session had none)`);
      }
      await client.unsubscribe(sessionUri).catch(() => {});
      const planned = await planPrompt(client, { sessionUri, text, ...(loaded ? { attachments: [loaded.attachment] } : {}), model, agent: spec.agent });
      gate.channels.add(planned.plan.chatUri);
      const dispatched = await dispatchPrompt(client, planned);
      console.log(`created session=${sessionUri} chat=${planned.plan.chatUri} turnId=${dispatched.turnId} verified=${dispatched.verified}`);
      if (!dispatched.verified) { console.error("verify timeout: outcome UNKNOWN — do not retry without explicit approval"); process.exitCode = 1; await planned.chatTracker.close(); await planned.sessionTracker.close(); return; }
      // Stay connected until the turn settles: disconnecting with no settled
      // turn is exactly what got probe sessions deleted host-side.
      // Settle signal: chat-level activeTurn seen then cleared (session
      // status alone missed the flip on the 2026-12-03 live run — the turn
      // completed and titled the session while status stayed idle).
      const deadline = Date.now() + timeoutMs;
      let sawActive = false; let finalStatus = "unknown";
      for (;;) {
        const status = decodeStatus(planned.sessionTracker.state.status as unknown as number).ahpStatus;
        const activeTurn = (planned.chatTracker.state as { activeTurn?: unknown }).activeTurn;
        if (activeTurn || status === "in_progress") sawActive = true;
        if (sawActive && !activeTurn && status !== "in_progress") { finalStatus = status; break; }
        if (Date.now() >= deadline) { finalStatus = `${status} (wait timeout ${timeoutMs}ms)`; process.exitCode = 2; break; }
        await new Promise((r) => setTimeout(r, 500));
      }
      console.log(`settled session=${sessionUri} status=${finalStatus}`);
      await planned.chatTracker.close(); await planned.sessionTracker.close();
    } finally { await client.shutdown().catch(() => {}); }
  });
  if (!dryRun) console.log("gates off (.write-enabled removed)");
}
/** List agents + models + per-model config schemas from root state (read-only).
 *  Model/effort selection is per-message (Message.model = ModelSelection
 *  {id, config}); this is how a sender picks intentionally instead of
 *  relying on host defaults (2026-12-03: spawns without a model failed
 *  until the user clicked Try Again, which supplies one). */
async function cmdModels(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel");
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const tunnel = pick(list, tunnelSel);
  if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
  const target = await tunnels.resolveConnectTarget(token, tunnel);
  const { transport } = await openTunnelTransport(target);
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const { result } = await client.subscribe("ahp-root://");
    const state = (result as { snapshot: { state: { agents?: Array<{ provider: string; displayName: string; models: Array<{ id: string; name: string; configSchema?: unknown }> }> } } }).snapshot.state;
    console.log(`Host: ${tunnel.name} (${tunnel.tunnelId})`);
    for (const a of state.agents ?? []) {
      console.log(`agent provider=${a.provider} name=${a.displayName}`);
      for (const m of a.models ?? []) {
        console.log(`  model id=${m.id} name=${m.name}`);
        if (m.configSchema) console.log(`    configSchema=${JSON.stringify(m.configSchema)}`);
      }
    }
  } finally { await client.shutdown().catch(() => {}); }
}
/** List custom agents from a session's customizations (read-only).
 *  Custom agents live on session state, not root — without --session the
 *  most recently modified session is used. Selection is per-message
 *  (Message.agent = {uri}); see docs/agent-selection.md. */
async function cmdAgents(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel");
  let sessionUri = arg("--session");
  const asJson = rest.includes("--json");
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const tunnel = pick(list, tunnelSel);
  if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
  const target = await tunnels.resolveConnectTarget(token, tunnel);
  const { transport } = await openTunnelTransport(target);
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
    if (!sessionUri) {
      const { result } = await client.subscribe("ahp-root://");
      const root = (result as { snapshot: { state: { activeSessions?: Array<{ resource: string; modifiedAt?: string }> } } }).snapshot.state;
      const sessions = [...(root.activeSessions ?? [])].sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
      sessionUri = sessions[0]?.resource;
      if (!sessionUri) { console.error("no sessions on host to read customizations from; pass --session"); process.exitCode = 1; return; }
    }
    const { result } = await client.subscribe(sessionUri);
    const state = (result as { snapshot: { state: SessionState } }).snapshot.state;
    const agents = listCustomAgents(state);
    if (asJson) {
      console.log(JSON.stringify({ host: tunnel.name, tunnelId: tunnel.tunnelId, session: sessionUri, agents }, null, 2));
    } else {
      console.log(`Host: ${tunnel.name} (${tunnel.tunnelId}) session=${sessionUri} agents=${agents.length}`);
      for (const a of agents) {
        console.log(`agent name=${a.name} id=${a.id}${a.model ? ` modelPin=${a.model}` : ""}${a.enabled ? "" : " (disabled)"}`);
        if (a.description) console.log(`  ${a.description.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }
  } finally { await client.shutdown().catch(() => {}); }
}
/** Block until a session reaches a target status. Exit 0 reached, 2 timeout. */
async function cmdWait(rest: string[]): Promise<void> {
  const arg = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const tunnelSel = arg("--tunnel"), sessionUri = arg("--session");
  const untilArg = arg("--until") ?? "any";
  const timeoutSecs = Number(arg("--timeout") ?? "600");
  if (!tunnelSel || !sessionUri || !["idle", "input-needed", "any"].includes(untilArg) || !(timeoutSecs > 0)) {
    console.error("Usage: ahp-devtunnel-cli wait --tunnel <name|id> --session <ahp-session:/…> [--until idle|input-needed|any] [--timeout <secs>]");
    process.exitCode = 1; return;
  }
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  const tunnel = pick(list, tunnelSel);
  if (!isOnline(tunnel)) { console.error(`tunnel offline: ${tunnel.name}`); process.exitCode = 1; return; }
  const target = await tunnels.resolveConnectTarget(token, tunnel);
  const { transport } = await openTunnelTransport(target);
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({ clientId: `${CLIENT_ID_PREFIX}-${randomUUID()}`, protocolVersions: VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const r = await waitForSessionStatus(client, sessionUri, { until: untilArg as WaitTarget, timeoutMs: timeoutSecs * 1000 });
    console.log(`${r.reached ? "reached" : "TIMEOUT"} status=${r.status} title=${JSON.stringify(r.title)} waited=${Math.round(r.waitedMs / 1000)}s`);
    if (!r.reached) process.exitCode = 2;
  } finally { await client.shutdown().catch(() => {}); }
}
/** One table: every tunnel host (online?, session counts) + any direct-ws
 *  WebSocket hosts listed in AHP_HEALTH_RIGS (comma-separated ws:// URLs). */
async function cmdHealth(): Promise<void> {
  const token = await access();
  const list = await tunnels.listAgentHostTunnels(token);
  for (const t of list) {
    if (!isOnline(t)) { console.log(`offline  ${t.name}  id=${t.tunnelId} protocolv${t.protocolVersion}`); continue; }
    try {
      const { sessions } = await fetchSessions(t.tunnelId);
      const b = statusBreakdown(sessions);
      console.log(`online   ${t.name}  id=${t.tunnelId} protocolv${t.protocolVersion} — ${sessions.length} sessions: ${b.input_needed} input-needed, ${b.in_progress} in-progress, ${b.idle} idle, ${b.error} error`);
    } catch (e) { console.log(`online?  ${t.name}  id=${t.tunnelId} — probe failed: ${e instanceof Error ? e.message : String(e)}`); }
  }
  const rigs = (process.env.AHP_HEALTH_RIGS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const url of rigs) {
    const line = await new Promise<string>((resolve) => {
      const ws = new WebSocket(url);
      const done = (s: string) => { try { ws.close(); } catch { /* noop */ } resolve(s); };
      const timer = setTimeout(() => done(`rig      ${url} — no answer in 5s`), 5000);
      ws.once("error", (e) => { clearTimeout(timer); done(`rig      ${url} — error: ${e.message}`); });
      ws.once("open", () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientId: `${CLIENT_ID_PREFIX}-health`, protocolVersions: VERSIONS } })));
      ws.once("message", (data) => {
        clearTimeout(timer);
        try {
          const msg = JSON.parse(data.toString()) as { result?: { protocolVersion?: string; agents?: unknown[] }; error?: { message?: string } };
          if (msg.error) done(`rig      ${url} — initialize error: ${msg.error.message ?? "unknown"}`);
          else done(`rig      ${url} — negotiated ${msg.result?.protocolVersion ?? "?"} agents=${msg.result?.agents?.length ?? "?"}`);
        } catch { done(`rig      ${url} — unparseable initialize reply`); }
      });
    });
    console.log(line);
  }
  if (!rigs.length) console.log("(no direct-ws rigs configured — set AHP_HEALTH_RIGS=ws://host:port[,…] to include direct-WebSocket hosts)");
}
const HELP = new Set(["--help", "-h", "help"]);
/** package.json version (one level up from src/ or dist/). */
export function packageVersion(): string {
  return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
}
/** General help text, generated from the COMMANDS flag specs. Resolves the
 *  state dir without creating it. */
export function generalUsage(): string {
  const { dir } = resolveStateDir();
  return [
    "Usage: ahp-devtunnel-cli <command> [flags]",
    "",
    "Commands:",
    ...Object.values(COMMANDS).map((c) => `  ${c.usage.replace(/^ahp-devtunnel-cli /, "")}`),
    "",
    "  help [command] | --help | -h     show this help (or one command's usage)",
    "  --version | -V                   print the version",
    "",
    `State directory: ${dir} (override with AHP_DEVTUNNEL_HOME)`,
  ].join("\n");
}
/** Entry point. Exported (with argv injectable) so tests can drive the
 *  guard paths in-process; the module itself has no side effects on import. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const [cmd, ...rest] = argv;
  // --help / --version: exit 0, no gates, no state dir created, no I/O.
  if (cmd === undefined || HELP.has(cmd)) {
    const sub = cmd === "help" ? rest[0] : undefined;
    if (sub && Object.hasOwn(COMMANDS, sub)) console.log(`Usage: ${COMMANDS[sub].usage}`);
    else console.log(generalUsage());
    return;
  }
  if (cmd === "--version" || cmd === "-V") { console.log(packageVersion()); return; }
  if (Object.hasOwn(COMMANDS, cmd) && rest.some((a) => a === "--help" || a === "-h")) { console.log(`Usage: ${COMMANDS[cmd].usage}`); return; }
  // Flag validation first: before gates, tokens, or any network I/O.
  try { validateFlags(cmd ?? "", rest); }
  catch (e) {
    if (e instanceof FlagError) { console.error(`${e.message}\nUsage: ${e.usage}`); process.exitCode = 1; return; }
    throw e;
  }
  const tunnelArg = rest.includes("--tunnel") ? rest[rest.indexOf("--tunnel") + 1] : undefined;
  if (cmd === "auth") return cmdAuth();
  if (cmd === "hosts") {
    const list = await tunnels.listAgentHostTunnels(await access());
    if (!list.length) console.log("No agent-host tunnels (protocol >= 5) found.");
    for (const t of list) console.log(`${isOnline(t) ? "online " : "offline"}  ${t.name}  id=${t.tunnelId} cluster=${t.clusterId} protocolv${t.protocolVersion} connections=${t.hostConnectionCount}`);
    return;
  }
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
  if (cmd === "probe" || cmd === "sync") {
    if (!gateHostCommands()) return;
    const { tunnel, sessions, protocolVersion } = await fetchSessions(tunnelArg);
    console.log(formatProbeLine(tunnel, sessions, protocolVersion));
    if (cmd === "sync") {
      if (!rest.includes("--dry-run")) { console.error("sync currently supports --dry-run only (no artifact calls yet)"); process.exitCode = 1; return; }
      console.log(JSON.stringify(sessions.map((s) => ({ externalKey: s.externalKey, isArchived: s.isArchived, sessionRecord: toSessionRecordArgs(s, null) })), null, 2));
    }
    return;
  }
  if (cmd === "enrich") {
    if (!gateHostCommands()) return;
    const sf = rest.includes("--sessions-file") ? rest[rest.indexOf("--sessions-file") + 1] : undefined;
    const of = rest.includes("--out") ? rest[rest.indexOf("--out") + 1] : undefined;
    return cmdEnrich(tunnelArg, sf, of);
  }
  if (cmd === "prompt") { if (!gateHostCommands()) return; return cmdPrompt(rest); }
  if (cmd === "archive") { if (!gateHostCommands()) return; return cmdArchive(rest); }
  if (cmd === "send") { if (!gateHostCommands()) return; return cmdSend(rest); }
  if (cmd === "spawn") { if (!gateHostCommands()) return; return cmdSpawn(rest); }
  if (cmd === "spawn-send") { if (!gateHostCommands()) return; return cmdSpawnSend(rest); }
  if (cmd === "models") { if (!gateHostCommands()) return; return cmdModels(rest); }
  if (cmd === "agents") { if (!gateHostCommands()) return; return cmdAgents(rest); }
  if (cmd === "fanout") { if (!gateHostCommands()) return; return cmdFanout(rest); }
  if (cmd === "read") { if (!gateHostCommands()) return; return cmdRead(rest); }
  if (cmd === "wait") { if (!gateHostCommands()) return; return cmdWait(rest); }
  if (cmd === "health") { if (!gateHostCommands()) return; return cmdHealth(); }
  console.error(`unknown command: ${cmd}\n${generalUsage()}`);
  process.exitCode = 1;
}
/** True when this module is the process entry (node/tsx src/cli.ts, or a
 *  symlinked bin), false when imported (tests). */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (isEntry()) main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
