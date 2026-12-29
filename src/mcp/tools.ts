/** serve-mcp tool table (Cluster H slices 1–2).
 *
 *  READ tools are free. Every INTERACT/MANAGE/SPAWN write requires a
 *  presented per-action ticket minted outside caller control (the
 *  operator CLI --dry-run path); this module verifies and consumes,
 *  never mints — there is no mint tool and no mint import here.
 *
 *  Slice 2: the ruled action classes (INTERACT, archive, publish,
 *  toggle, reorder, the files constructive four) alternatively take
 *  a standing envelope id (src/standing-envelope.ts) — checked at
 *  the present point, spent only after a verified dispatch. Spawn,
 *  dispose, dispose-chat, and files delete refuse an envelope by
 *  name: they are per-action-ticketed forever.
 *
 *  Deliberately absent: gate answers (tool-confirmation approval is
 *  card-or-nothing, never exposed — answer_question completes input
 *  requests only and refuses tool-kind gates/payloads before any
 *  dispatch), changeset operations, automation writes, interactive
 *  terminals, root config changes, and set_title.
 *
 *  Write posture is stricter than some CLI verbs: .write-enabled
 *  must pre-exist for every write (the server never raises gate
 *  files), session-targeted writes need .write-sessions, and the
 *  transport gate opens only for the exact channel/URI window of
 *  one dispatch. Every call — read, write, refusal — writes an
 *  action-log line carrying seat + server instance. */
import { createHash, randomUUID } from "node:crypto";
import { chatReducer, sessionReducer, type ChatState, type SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient, ResourceRequestHandlers } from "@microsoft/agent-host-protocol/client";
import { RpcError } from "@microsoft/agent-host-protocol/client";
import type { ActionAttempt, ParamValue } from "../action-log.js";
import { dispatchArchive, planArchive, archiveTicketPreimage } from "../archive.js";
import { fetchAutomationRuns, listTriggerDefinitions, subscribeAutomations } from "../automations.js";
import { appendSpawnLedger, deriveAhpdHost, isoLocal } from "../build-registry.js";
import { dispatchCancel, planCancel, cancelTicketPreimage, type CancelTicketEnvelope } from "../cancel.js";
import { readChangeFile, readChanges } from "../changes.js";
import { flattenCustomizations, mergeAgentCatalogues } from "../customizations.js";
import { dispatchDispose, planDispose, disposeTicketPreimage, type DisposeTicketEnvelope } from "../dispose.js";
import { dispatchDisposeChat, planDisposeChat, disposeChatTicketPreimage, type DisposeChatTicketEnvelope } from "../dispose-chat.js";
import { dispatchDraft, planDraft, draftTicketPreimage, type DraftTicketEnvelope } from "../draft.js";
import { buildSendTicketEnvelope, hostBoundPreimage, sendTicketPreimage } from "../envelope.js";
import { buildExport } from "../export.js";
import {
  dispatchFilesDelete, dispatchFilesMkdir, dispatchFilesMoveCopy, dispatchFilesWrite,
  filesTargetUris, filesTicketPreimage, listResources, planFilesDelete, planFilesMkdir,
  planFilesMoveCopy, planFilesWrite, readResource, resolveResource,
  type FilesOperation, type FilesTicketEnvelope,
} from "../files.js";
import { answerTicketPreimage, collectPendingGates, dispatchAnswer, parseAnswerPayload, planAnswer, recheckGate } from "../gates.js";
import { decodeStatus } from "../map-session.js";
import { dispatchMarkRead, planMarkRead, markReadTicketPreimage, type MarkReadTicketEnvelope } from "../mark-read.js";
import {
  buildSimpleAttachment, buildTurnCancelledAction, dispatchPrompt, GateOpenError, recheckGates,
  listCustomAgents, planPrompt, sha256Hex, type DispatchResult, type ModelSelection, type SendMode, type SimpleAttachment,
} from "../prompt.js";
import { turnText } from "../enrich.js";
import { bundleResourceHandlers, dispatchPublish, loadBundle, planPublish, publishTicketPreimage, type LoadedBundle, type PublishTicketEnvelope } from "../publish.js";
import { fetchPendingGates, fetchSessionTurns } from "../read.js";
import { dispatchReorder, planReorder, reorderTicketPreimage, type ReorderTicketEnvelope } from "../reorder.js";
import { fetchConfigCompletions, renderResolution, resolveConfig, type ResolveInput } from "../resolve.js";
import { buildCreateSessionParams, labelOfSpec, parseSpawnSpec, workingDirectoriesMismatch } from "../spawn-spec.js";
import { checkCatalogue, hostScopes } from "../previously-seen.js";
import { readState } from "../state-read.js";
import { dispatchToggle, planToggle, toggleTicketPreimage, type ToggleTicketEnvelope } from "../toggle.js";
import { subscribeTracker } from "../tracker.js";
import { dispatchUnqueue, planUnqueue, unqueueTicketPreimage, type PendingKind, type UnqueueTicketEnvelope } from "../unqueue.js";
import { waitForGate, waitForSessionStatus, type WaitTarget } from "../wait.js";
import { ToolRefusal, type ToolCallContext, type ToolDef, type ToolResult } from "./core.js";
import { asRefusal, outcomeOf, type HostConnection, type McpContext } from "./context.js";

// ---- argument helpers -----------------------------------------------------

type Args = Record<string, unknown>;
const str = (a: Args, k: string): string => {
  const v = a[k];
  if (typeof v !== "string" || v === "") throw new ToolRefusal("usage", `${k} is required (non-empty string)`);
  return v;
};
const optStr = (a: Args, k: string): string | undefined => {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ToolRefusal("usage", `${k} must be a string`);
  return v;
};
const bool = (a: Args, k: string, dflt: boolean): boolean => {
  const v = a[k];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "boolean") throw new ToolRefusal("usage", `${k} must be a boolean`);
  return v;
};
const num = (a: Args, k: string, dflt: number): number => {
  const v = a[k];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ToolRefusal("usage", `${k} must be a number`);
  return v;
};
const ticketOf = (a: Args): string => {
  const v = a.ticket;
  if (typeof v !== "string" || v === "") {
    throw new ToolRefusal("sha-mismatch", "ticket is required: every write in this server takes a pre-minted per-action ticket (minted by the operator through the CLI --dry-run path); the server exposes no mint operation");
  }
  return v;
};
/** The presented ticket, or undefined in standing-envelope mode
 *  (writeTool resolves the mode before the body runs; bodies record
 *  the spec ticket from here so envelope mode never trips the
 *  ticket-required refusal during planning). */
const ticketOpt = (a: Args): string | undefined => (typeof a.ticket === "string" && a.ticket !== "" ? a.ticket : undefined);

const hostProp = { type: "string", description: "Configured host name. Optional only when one host is configured." };
const sessionProp = { type: "string", description: "Session URI (ahp-session:/…)." };
const ticketProp = { type: "string", description: "Pre-minted per-action ticket for exactly this action, from the operator CLI --dry-run path. Single-use." };
const confirmProp = { type: "string", description: "Host-bound confirm ticket, when a target policy requires one (printed by the same CLI --dry-run)." };
const envelopeProp = { type: "string", description: "Standing envelope id covering this action (operator-issued through the CLI envelope command); an alternative to a per-action ticket for this action class. The envelope binds seat, host, covered actions, budget, and expiry — and for files tools, a URI allowlist." };
const schema = (props: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object", properties: { host: hostProp, ...props }, required, additionalProperties: false,
});
/** Schema for an envelopable tool: the ticket leaves `required` and
 *  the call must carry a ticket OR an envelope (never both — the
 *  tool refuses that combination by name). */
const schemaE = (props: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  ...schema({ ...props, envelope: envelopeProp }, required.filter((r) => r !== "ticket")),
  anyOf: [{ required: ["ticket"] }, { required: ["envelope"] }],
});

// ---- call scaffolding -------------------------------------------------------

interface CallFrame {
  hostName: string;
  conn: HostConnection;
  attempt: ActionAttempt;
}

/** Run one tool call with action logging. Reads and refusals write
 *  one outcome line; writes write intent (at dispatch) + outcome.
 *  A transport-level failure retires the connection this call ran on, so
 *  the NEXT call reconnects — this call is never retried, and other calls
 *  still on that connection keep it until they settle. */
async function runCall(
  ctx: McpContext, tool: string, args: Args,
  opts: { session?: string | null; ticket?: string; envelope?: string; params?: Record<string, ParamValue> },
  fn: (f: CallFrame) => Promise<Record<string, unknown>>,
): Promise<ToolResult> {
  const hostName = ctx.hostName(args.host);
  const attempt = ctx.attempt(tool, hostName, opts.session ?? null, opts.ticket, opts.params ?? {}, opts.envelope);
  try {
    const structured = await ctx.withConnection(hostName, (conn) => fn({ hostName, conn, attempt }),
      (e) => !(e instanceof ToolRefusal) && asRefusal(e).errorClass === "host-error");
    attempt.finish("ok");
    return { structured: { host: hostName, ...structured } };
  } catch (e) {
    attempt.finish(outcomeOf(e, attempt.stage));
    throw asRefusal(e);
  }
}

/** Verified=false settlement shared by dispatch verbs: a host
 *  rejection is host-refused with the host's reason; anything else
 *  is a verify timeout / outcome unknown. Never retried. */
function settleVerified(what: string, result: { verified: boolean; rejection?: string }, extra: Record<string, unknown>): Record<string, unknown> {
  if (result.verified) return extra;
  if (result.rejection !== undefined) {
    throw new ToolRefusal("host-refused", `host refused the ${what} dispatch: ${result.rejection}`, { ...extra, dispatched: result });
  }
  throw new ToolRefusal("timeout", `${what} verify failed: outcome UNKNOWN — do not retry without explicit approval`, { ...extra, dispatched: result });
}

/** A send that stopped before its message: stop-and-send's cancel was
 *  refused, or did not clear the running turn in time, so dispatchPrompt
 *  never dispatched the message (`sent: false`). That is known, not
 *  UNKNOWN: `outcome: "NOT-SENT"` tells the caller it may act at once. */
function notSent(result: DispatchResult): ToolRefusal {
  const refused = result.rejection !== undefined;
  const reason = refused
    ? `host refused the cancel of turn ${result.cancelledTurnId}: ${result.rejection}`
    : `the cancel of turn ${result.cancelledTurnId} did not clear in time (it may still take effect)`;
  return new ToolRefusal(refused ? "host-refused" : "not-sent",
    `message NOT SENT: ${reason}. The message was never dispatched, so sending it again cannot duplicate it; a presented ticket is spent, so that needs a new one`,
    { outcome: "NOT-SENT", reason, dispatch: result });
}

async function rootState(client: AhpClient): Promise<Record<string, unknown>> {
  const { result } = await client.subscribe("ahp-root://");
  await client.unsubscribe("ahp-root://").catch(() => {});
  return ((result as { snapshot: { state: Record<string, unknown> } }).snapshot.state) ?? {};
}

// ---- READ tools -------------------------------------------------------------

function readTools(ctx: McpContext): ToolDef[] {
  const read = (
    name: string, description: string, inputSchema: Record<string, unknown>,
    sessionOf: (a: Args) => string | null,
    fn: (f: CallFrame, a: Args, c: ToolCallContext) => Promise<Record<string, unknown>>,
  ): ToolDef => ({
    name, description, inputSchema, write: false,
    run: (a, c) => runCall(ctx, name, a, { session: sessionOf(a) }, (f) => fn(f, a, c)),
  });
  const sess = (a: Args) => optStr(a, "session") ?? null;

  return [
    read("list_sessions", "List sessions on the host with motion-true state (status, turns in flight, waiting gates, archived). When the host lists nothing or the listing fails, heldRows names sessions this client saw there before and did not close: an empty result with heldRows is not proof of no sessions. Read-only.",
      schema({ includeArchived: { type: "boolean" }, nowOnly: { type: "boolean" } }), () => null,
      async (f, a) => {
        const startedAt = new Date();
        const r = await readState(f.conn.client, { includeArchived: bool(a, "includeArchived", false), nowOnly: bool(a, "nowOnly", false) });
        const scopes = hostScopes({ scope: f.conn.scope, label: f.conn.label, tunnelId: f.conn.tunnelId, direct: !f.conn.scope.startsWith("tunnel:") });
        const held = checkCatalogue(ctx.stateDir, scopes, r.catalog ?? null, startedAt, ctx.opts.warn ?? ((s) => console.error(s)), { lifecycleFile: ctx.lifecycle.file });
        return { counts: { ...r.counts, heldRows: held.heldRows?.rows.length ?? 0 }, listError: r.listError, ...held, sessions: r.rows };
      }),
    read("show_session", "One session's state row plus its open gates across all chats. Read-only; listing a gate never answers it.",
      schema({ session: sessionProp }, ["session"]), sess,
      async (f, a) => {
        const session = str(a, "session");
        const [state, gates] = await Promise.all([
          readState(f.conn.client, { session }),
          fetchPendingGates(f.conn.client, session),
        ]);
        return { session, state: state.rows[0] ?? null, title: gates.title, chat: gates.chatUri, activeTurn: gates.activeTurnId, chats: gates.chats, gates: gates.gates };
      }),
    read("list_agents", "Agents and models the host offers; with a session, also that session's custom agents. Read-only.",
      schema({ session: sessionProp }), sess,
      async (f, a) => {
        const root = await rootState(f.conn.client);
        const agents = ((root.agents as Array<Record<string, unknown>>) ?? []).map((x) => ({
          provider: x.provider, displayName: x.displayName,
          models: ((x.models as Array<Record<string, unknown>>) ?? []).map((m) => ({ id: m.id, name: m.name, ...(m.configSchema ? { configSchema: m.configSchema } : {}) })),
        }));
        const session = optStr(a, "session");
        let customAgents: unknown = null;
        if (session) {
          const tracker = await subscribeTracker<SessionState>(f.conn.client, session, (s, act) => sessionReducer(s, act as never));
          if (!tracker) throw new ToolRefusal("host-error", `no session snapshot for ${session}`);
          try { customAgents = listCustomAgents(tracker.state); } finally { await tracker.close().catch(() => {}); }
        }
        return { agents, customAgents };
      }),
    read("session_history", "A session's transcript turns (user/agent text), optionally only the last N. Read-only.",
      schema({ session: sessionProp, lastTurns: { type: "number" } }, ["session"]), sess,
      async (f, a) => {
        const session = str(a, "session");
        const readBack = await fetchSessionTurns(f.conn.client, session);
        const last = a.lastTurns === undefined ? undefined : Math.max(1, Math.floor(num(a, "lastTurns", 0)));
        const turns = last ? readBack.turns.slice(-last) : readBack.turns;
        return { session, title: readBack.title, chat: readBack.chatUri, totalTurns: readBack.turns.length, turns, customizations: readBack.customizations, mcpServers: readBack.mcpServers };
      }),
    read("show_changes", "A session's changesets with per-file state; with file, that file's content as the host serves it. Read-only — no review-marking or commit operation exists here.",
      schema({ session: sessionProp, file: { type: "string", description: "File path within the changeset to read." } }, ["session"]), sess,
      async (f, a) => {
        const session = str(a, "session");
        const file = optStr(a, "file");
        if (file) return { session, ...(await readChangeFile(f.conn.client, session, file)) };
        const view = await readChanges(f.conn.client, session);
        return { session, changesets: view.changesets };
      }),
    read("customizations", "Customization catalogue: one session's set with session, else the host agent-level catalogue. Read-only.",
      schema({ session: sessionProp }), sess,
      async (f, a) => {
        const session = optStr(a, "session");
        if (session) {
          const tracker = await subscribeTracker<SessionState>(f.conn.client, session, (s, act) => sessionReducer(s, act as never));
          if (!tracker) throw new ToolRefusal("host-error", `no session snapshot for ${session}`);
          try { return { session, customizations: flattenCustomizations(tracker.state.customizations) }; }
          finally { await tracker.close().catch(() => {}); }
        }
        const root = await rootState(f.conn.client);
        const agents = (root.agents as Array<{ customizations?: unknown[] }>) ?? [];
        return { session: null, customizations: mergeAgentCatalogues(agents.map((x) => x.customizations)) };
      }),
    read("export_session", "The whole session as one structured record: state digest plus turns. Read-only.",
      schema({ session: sessionProp }, ["session"]), sess,
      async (f, a) => ({ ...(await buildExport(f.conn.client, str(a, "session"), f.conn.scope)) })),
    read("wait_for_attention", "Block until a session needs attention (open gate / input needed / idle / error) or the timeout passes. Read-only; gates are listed, never answered.",
      schema({ session: sessionProp, until: { type: "string", enum: ["idle", "input-needed", "gate", "any"] }, timeoutSeconds: { type: "number" } }, ["session"]), sess,
      async (f, a) => {
        const session = str(a, "session");
        const until = (optStr(a, "until") ?? "any") as WaitTarget;
        if (!["idle", "input-needed", "gate", "any"].includes(until)) throw new ToolRefusal("usage", "until must be idle|input-needed|gate|any");
        const timeoutMs = Math.max(1, num(a, "timeoutSeconds", 600)) * 1000;
        if (until === "gate") {
          const r = await waitForGate(f.conn.client, session, { timeoutMs });
          return { session, until, reached: r.reached, status: r.status, title: r.title, waitedMs: r.waitedMs, chat: r.chatUri, gates: r.gates };
        }
        const r = await waitForSessionStatus(f.conn.client, session, { until, timeoutMs });
        const gates = r.reached ? (await fetchPendingGates(f.conn.client, session).catch(() => null))?.gates ?? [] : [];
        return { session, until, reached: r.reached, status: r.status, title: r.title, waitedMs: r.waitedMs, gates };
      }),
    read("list_automations", "The host's automation catalogue and available trigger definitions. Read-only; no automation write exists here.",
      schema({ provider: { type: "string" } }), () => null,
      async (f, a) => {
        const triggerDefinitions = await listTriggerDefinitions(f.conn.client, { ...(optStr(a, "provider") ? { provider: optStr(a, "provider") } : {}) });
        const tracker = await subscribeAutomations(f.conn.client);
        if (!tracker) throw new ToolRefusal("host-error", "no automations snapshot from the host");
        try { return { automations: tracker.state.entries ?? [], triggerDefinitions }; }
        finally { await tracker.close().catch(() => {}); }
      }),
    read("fetch_automation_runs", "One automation's retained run history. Read-only.",
      schema({ automation: { type: "string", description: "Automation URI (ahp-automation:/…)." } }, ["automation"]), () => null,
      async (f, a) => {
        const automation = str(a, "automation");
        const tracker = await subscribeAutomations(f.conn.client);
        if (!tracker) throw new ToolRefusal("host-error", "no automations snapshot from the host");
        try {
          const { entry, pageLanded } = await fetchAutomationRuns(f.conn.client, tracker, automation);
          if (!entry) throw new ToolRefusal("host-error", `no automation ${automation} in the host's catalogue`);
          return { automation, pageLanded, runs: entry.runs, runsNextCursor: entry.runsNextCursor ?? null };
        } finally { await tracker.close().catch(() => {}); }
      }),
    read("spawn_preflight", "Resolve a prospective session spec against the host without creating anything: effective config, host-supplied defaults named, unknown spec keys named. Read-only; informs the ticket decision.",
      schema({
        specText: { type: "string", description: "Exact spawn spec JSON text (the same text a spawn ticket covers)." },
        provider: { type: "string" }, workingDirectory: { type: "string" },
        config: { type: "object" }, property: { type: "string" }, query: { type: "string" },
      }), () => null,
      async (f, a) => {
        let input: ResolveInput;
        const specText = optStr(a, "specText");
        if (specText !== undefined) {
          const spec = parseSpawnSpec(specText, "specText");
          input = { ...(spec.provider ? { provider: spec.provider } : {}), ...(spec.workingDirectories?.[0] ? { workingDirectory: spec.workingDirectories[0] } : {}), ...(spec.config !== undefined ? { config: spec.config } : {}) };
        } else {
          input = {
            ...(optStr(a, "provider") ? { provider: optStr(a, "provider") } : {}),
            ...(optStr(a, "workingDirectory") ? { workingDirectory: optStr(a, "workingDirectory") } : {}),
            ...(a.config && typeof a.config === "object" && !Array.isArray(a.config) ? { config: a.config as Record<string, unknown> } : {}),
          };
        }
        const property = optStr(a, "property");
        if (property) {
          const items = await fetchConfigCompletions(f.conn.client, { ...input, property, ...(optStr(a, "query") !== undefined ? { query: optStr(a, "query") } : {}) });
          return { property, items };
        }
        return { resolution: renderResolution(input, await resolveConfig(f.conn.client, input)) };
      }),
    read("files_list", "List a host-side directory URI. Read-only.",
      schema({ uri: { type: "string" } }, ["uri"]), () => null,
      async (f, a) => ({ uri: str(a, "uri"), entries: await listResources(f.conn.client, str(a, "uri")) })),
    read("files_resolve", "Resolve a host-side URI to kind/size/mtime/etag, or null when absent. Read-only.",
      schema({ uri: { type: "string" } }, ["uri"]), () => null,
      async (f, a) => ({ uri: str(a, "uri"), resolved: await resolveResource(f.conn.client, str(a, "uri")) })),
    read("files_read", "Read a host-side file URI: exact bytes as base64 with sha256. Read-only.",
      schema({ uri: { type: "string" } }, ["uri"]), () => null,
      async (f, a) => {
        const uri = str(a, "uri");
        const r = await readResource(f.conn.client, uri);
        return { uri, bytes: r.bytes.length, sha256: r.sha256, encoding: r.encoding, contentType: r.contentType, dataBase64: r.bytes.toString("base64") };
      }),
  ];
}

// ---- write scaffolding ------------------------------------------------------

interface WriteSpec {
  session: string | null;
  /** The presented ticket (ticket mode only; informational — the
   *  run path resolves authorization itself). */
  ticket?: string;
  params?: Record<string, ParamValue>;
  /** Gate-file discipline: session allowlist target, null = flag only. */
  allowlistSession: string | null;
  fn: (f: CallFrame) => Promise<Record<string, unknown>>;
}

/** One write tool call: authorization resolved up front (a
 *  per-action ticket, or a standing envelope for the envelopable
 *  tools), gate files checked per call, dispatch serialized under
 *  the write lock. The tool body plans (canary), presents
 *  authorization, opens the exact gate window, stamps intent,
 *  dispatches.
 *
 *  Envelope discipline at this seam: an envelope presented to a
 *  never-enveloped tool refuses by name (the ruling, not a schema
 *  accident); ticket AND envelope together refuse (one
 *  authorization object per action); envelope admission itself
 *  happens at the body's present point via presentAuth, inside the
 *  write lock, so check → dispatch → spend cannot interleave. */
function writeTool(
  ctx: McpContext, name: string, description: string, inputSchema: Record<string, unknown>,
  body: (a: Args, c: ToolCallContext) => WriteSpec | Promise<WriteSpec>,
  opts: { envelopable?: boolean } = {},
): ToolDef {
  return {
    name, description, inputSchema, write: true,
    run: async (a, c) => {
      const envelopeId = optStr(a, "envelope");
      if (envelopeId !== undefined && !opts.envelopable) {
        throw new ToolRefusal("usage", `${name} is never covered by a standing envelope (ruled per-action-ticketed forever) — present a per-action ticket instead`);
      }
      if (envelopeId !== undefined && a.ticket !== undefined) {
        throw new ToolRefusal("usage", "present either a per-action ticket or a standing envelope for this action, not both");
      }
      const ticket = envelopeId === undefined ? ticketOf(a) : undefined;
      const spec = await body(a, c);
      return runCall(ctx, name, a, { session: spec.session, ticket, envelope: envelopeId, params: spec.params ?? {} }, async (f) => {
        ctx.assertWriteFiles(spec.allowlistSession);
        return ctx.withWriteLock(() => spec.fn(f));
      });
    },
  };
}

/** Present tickets, open the window, stamp intent, dispatch. */
async function gated<T>(
  ctx: McpContext, f: CallFrame,
  o: { channels: string[]; resourceUris?: string[]; present: () => void },
  dispatch: () => Promise<T>,
): Promise<T> {
  o.present();
  return ctx.withGateWindow(f.hostName, o.channels, o.resourceUris ?? [], async () => {
    f.attempt.intent();
    return dispatch();
  });
}

/** The authorization step at a write's present point (H2): when the
 *  caller presented a standing envelope, admission is the envelope
 *  check (binding, seat, host, revoked, expired, action, URI
 *  allowlist, budget — nothing is consumed at check time); otherwise
 *  the ticket presentation runs exactly as before. A confirmTicket
 *  alongside an envelope refuses: the envelope is itself the
 *  host-bound authorization (its mandate binds the host scope at
 *  issue time), so a second authorization object is a
 *  contradiction, not belt-and-braces. */
function presentAuth(ctx: McpContext, f: CallFrame, a: Args, action: string, ticketPresent: () => void, targetUris?: readonly string[]): void {
  const id = optStr(a, "envelope");
  if (id === undefined) { ticketPresent(); return; }
  if (optStr(a, "confirmTicket") !== undefined) {
    throw new ToolRefusal("usage", "confirmTicket does not apply under a standing envelope — the envelope is the host-bound authorization for this action");
  }
  ctx.checkEnvelope({ id, hostName: f.hostName, action, ...(targetUris !== undefined ? { targetUris } : {}) });
}

/** Spend one envelope unit, called ONLY after the action's dispatch
 *  settled verified (a host refusal spends nothing — the ticket
 *  layer's non-burn rule, carried over). No-op in ticket mode. */
function spendAuth(ctx: McpContext, a: Args, action: string, target: string): void {
  const id = optStr(a, "envelope");
  if (id === undefined) return;
  ctx.spendEnvelope({ id, action, target });
}

function modelOf(a: Args): ModelSelection | undefined {
  const id = optStr(a, "model");
  if (!id) return undefined;
  const config: Record<string, string | number | boolean> = {};
  const effort = optStr(a, "effort");
  if (effort) { config.thinkingLevel = effort; config.reasoningEffort = effort; }
  if (a.modelConfig && typeof a.modelConfig === "object" && !Array.isArray(a.modelConfig)) {
    for (const [k,v] of Object.entries(a.modelConfig as Record<string, unknown>)) { if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") throw new ToolRefusal("usage", `modelConfig.${k} must be a string, number, or boolean`); config[k]=v; }
  }
  return Object.keys(config).length ? { id, config } : { id };
}

function attachmentsOf(a: Args): SimpleAttachment[] {
  const raw = a.attachments;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 1) {
    throw new ToolRefusal("usage", "attachments: at most one {label, text} attachment (the CLI minting path supports one; the ticket binds its sha256)");
  }
  return raw.map((x) => {
    const o = x as Record<string, unknown>;
    if (typeof o?.label !== "string" || typeof o?.text !== "string") throw new ToolRefusal("usage", "each attachment needs string label and text");
    return buildSimpleAttachment(o.label, o.text);
  });
}

const sendProps = {
  session: sessionProp,
  text: { type: "string", description: "Exact message text (the ticket binds its sha256)." },
  expectTitle: { type: "string" },
  agent: { type: "string", description: "Custom agent name or URI; resolved at plan time and bound into the ticket." },
  model: { type: "string", description: "Model id pin for this turn." },
  effort: { type: "string" },
  modelConfig: { type: "object" },
  attachments: { type: "array", items: { type: "object", properties: { label: { type: "string" }, text: { type: "string" } }, required: ["label", "text"] } },
  ticket: ticketProp, confirmTicket: confirmProp,
};

/** The gate guard for serve-mcp: a refusal is logged with the gate it
 *  protected. No override here — a caller that may not answer a tool
 *  confirmation may not abort one either; that is the operator's, through
 *  the CLI's --abort-gate. */
function noteGateRefusal(f: CallFrame, e: unknown): never {
  if (e instanceof GateOpenError) f.attempt.params = { ...f.attempt.params, ...e.logParams() };
  throw e;
}
/** The guard's last look, before the ticket or envelope is presented. */
function recheckForSend(f: CallFrame, planned: Parameters<typeof recheckGates>[0]): void {
  try { recheckGates(planned); } catch (e) { noteGateRefusal(f, e); }
}

async function planSend(ctx: McpContext, f: CallFrame, a: Args, mode: SendMode) {
  const session = str(a, "session");
  const text = str(a, "text");
  const attachments = attachmentsOf(a);
  const model = modelOf(a);
  const planned = await planPrompt(f.conn.client, {
    sessionUri: session, text, mode,
    ...(optStr(a, "expectTitle") !== undefined ? { expectTitle: optStr(a, "expectTitle") } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(model ? { model } : {}),
    ...(optStr(a, "agent") !== undefined ? { agent: optStr(a, "agent") } : {}),
  }).catch((e: unknown) => noteGateRefusal(f, e));
  const envelope = buildSendTicketEnvelope({
    hostScope: f.conn.scope, sessionUri: session, textSha256: sha256Hex(text),
    attachments: attachments.map((x) => ({ label: x.label, sha256: sha256Hex(x.modelRepresentation) })),
    mode, agent: planned.plan.agent, model,
    cancelTurnId: planned.plan.cancelTurnId,
    abortGate: planned.plan.gatePolicy === "abort", // never here: an --abort-gate ticket does not verify
  });
  return { session, text, planned, envelope };
}

function presentSend(ctx: McpContext, f: CallFrame, a: Args, text: string, envelope: ReturnType<typeof buildSendTicketEnvelope>): void {
  ctx.presentTickets({
    ticket: ticketOf(a), domain: "send", preimage: sendTicketPreimage(envelope), what: "send ticket",
    ...(optStr(a, "confirmTicket") !== undefined ? { confirmTicket: optStr(a, "confirmTicket") } : {}),
    hostBound: { command: "send", sessionUri: envelope.sessionUri, text },
    hostScope: f.conn.scope,
  });
}

// ---- INTERACT tools -----------------------------------------------------------

function interactTools(ctx: McpContext): ToolDef[] {
  return [
    {
      name: "send_turn",
      description: "Send a message and block until the turn completes, streaming progress. mode immediate (default) or stop-and-send (cancels the active turn first; its id is bound into the ticket). Requires a presented send ticket or a standing envelope covering send_turn. On timeout the turn keeps running and the result says so; cancelling this call stops the turn it started. If stop-and-send cannot clear the running turn, the message is not sent: the error carries outcome NOT-SENT and the reason, and you may act on it at once. An error saying outcome UNKNOWN is different: the message may have arrived, so do not resend until a read-back shows it absent (session_history lists finished turns only; check show_session for a running turn too).",
      inputSchema: schemaE({ ...sendProps, mode: { type: "string", enum: ["immediate", "stop-and-send"] }, timeoutSeconds: { type: "number" } }, ["session", "text", "ticket"]),
      write: true,
      run: async (a, c) => {
        const envelopeId = optStr(a, "envelope");
        if (envelopeId !== undefined && a.ticket !== undefined) {
          throw new ToolRefusal("usage", "present either a per-action ticket or a standing envelope for this action, not both");
        }
        const ticket = envelopeId === undefined ? ticketOf(a) : undefined;
        const session = str(a, "session");
        const mode = (optStr(a, "mode") ?? "immediate") as SendMode;
        if (mode !== "immediate" && mode !== "stop-and-send") throw new ToolRefusal("usage", "mode must be immediate|stop-and-send (queue_turn covers queue/steer)");
        return runCall(ctx, "send_turn", a, { session, ticket, envelope: envelopeId, params: { mode } }, async (f) => {
          ctx.assertWriteFiles(session);
          ctx.lifecycle.trackDriven(f.hostName, f.conn.scope, session);
          // Dispatch under the write lock; the turn wait runs outside
          // it so other writes are not blocked behind a long turn.
          const dispatched = await ctx.withWriteLock(async () => {
            const { planned, envelope, text } = await planSend(ctx, f, a, mode);
            const result = await gated(ctx, f, {
              channels: [planned.plan.chatUri],
              present: () => { recheckForSend(f, planned); presentAuth(ctx, f, a, "send_turn", () => presentSend(ctx, f, a, text, envelope)); },
            }, () => dispatchPrompt(f.conn.client, planned));
            if (!result.sent) throw notSent(result);
            if (!result.verified) {
              if (result.rejection !== undefined) throw new ToolRefusal("host-refused", `host refused the send dispatch: ${result.rejection}`, { turn: result.turnId });
              throw new ToolRefusal("timeout", "send verify failed: outcome UNKNOWN — do not retry without explicit approval", { turn: result.turnId });
            }
            spendAuth(ctx, a, "send_turn", session);
            return { planned, result };
          });
          const { planned, result } = dispatched;
          const timeoutMs = Math.max(1, num(a, "timeoutSeconds", 900)) * 1000;
          const waited = await waitTurn(ctx, f, session, planned.plan.chatUri, result.turnId, timeoutMs, c);
          return {
            session, chat: planned.plan.chatUri, turn: result.turnId, mode,
            ...(planned.plan.cancelTurnId ? { cancelledTurn: planned.plan.cancelTurnId } : {}),
            dispatch: result, ...waited,
          };
        });
      },
    },
    writeTool(ctx, "queue_turn",
      "Queue or steer a message without blocking: returns once the pending message is verified on the host. mode queue (default) or steer. Requires a presented send ticket for that mode or a standing envelope covering queue_turn.",
      schemaE({ ...sendProps, mode: { type: "string", enum: ["queue", "steer"] } }, ["session", "text", "ticket"]),
      (a) => {
        const session = str(a, "session");
        const mode = (optStr(a, "mode") ?? "queue") as SendMode;
        if (mode !== "queue" && mode !== "steer") throw new ToolRefusal("usage", "mode must be queue|steer (send_turn covers immediate/stop-and-send)");
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { mode },
          fn: async (f) => {
            ctx.lifecycle.trackDriven(f.hostName, f.conn.scope, session);
            const { planned, envelope, text } = await planSend(ctx, f, a, mode);
            const result = await gated(ctx, f, {
              channels: [planned.plan.chatUri],
              present: () => { recheckForSend(f, planned); presentAuth(ctx, f, a, "queue_turn", () => presentSend(ctx, f, a, text, envelope)); },
            }, () => dispatchPrompt(f.conn.client, planned));
            if (!result.verified) {
              if (result.rejection !== undefined) throw new ToolRefusal("host-refused", `host refused the ${mode} dispatch: ${result.rejection}`, { pendingId: planned.plan.pendingId });
              throw new ToolRefusal("timeout", `${mode} verify failed: outcome UNKNOWN — do not retry without explicit approval`, { pendingId: planned.plan.pendingId });
            }
            spendAuth(ctx, a, "queue_turn", session);
            return { session, chat: planned.plan.chatUri, mode, pendingId: planned.plan.pendingId, dispatch: result };
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "unqueue",
      "Remove a queued/steering pending message by id. Requires a presented unqueue ticket or a standing envelope covering unqueue.",
      schemaE({ session: sessionProp, pendingId: { type: "string" }, kind: { type: "string", enum: ["queued", "steering"] }, ticket: ticketProp }, ["session", "pendingId", "kind", "ticket"]),
      (a) => {
        const session = str(a, "session"); const pendingId = str(a, "pendingId");
        const kind = str(a, "kind") as PendingKind;
        if (kind !== "queued" && kind !== "steering") throw new ToolRefusal("usage", "kind must be queued|steering");
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { pendingId },
          fn: async (f) => {
            const planned = await planUnqueue(f.conn.client, { sessionUri: session, pendingId, kind });
            const env: UnqueueTicketEnvelope = { v: 1, command: "unqueue", hostScope: f.conn.scope, sessionUri: session, pendingId, kind: planned.plan.kind };
            const result = await gated(ctx, f, {
              channels: [planned.plan.chatUri],
              present: () => presentAuth(ctx, f, a, "unqueue", () => ctx.presentTickets({ ticket: ticketOf(a), domain: "unqueue", preimage: unqueueTicketPreimage(env), what: "unqueue ticket", hostScope: f.conn.scope })),
            }, () => dispatchUnqueue(f.conn.client, planned));
            const out = settleVerified("unqueue", result, { session, chat: planned.plan.chatUri, pendingId, kind: planned.plan.kind });
            spendAuth(ctx, a, "unqueue", session);
            return out;
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "cancel_turn",
      "Cancel the session's active turn (explicit turnId, bound into the ticket). Requires a presented cancel ticket or a standing envelope covering cancel_turn.",
      schemaE({ session: sessionProp, turnId: { type: "string" }, ticket: ticketProp }, ["session", "turnId", "ticket"]),
      (a) => {
        const session = str(a, "session"); const turnId = str(a, "turnId");
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { turnId },
          fn: async (f) => {
            const planned = await planCancel(f.conn.client, { sessionUri: session, turnId });
            const env: CancelTicketEnvelope = { v: 1, command: "cancel", hostScope: f.conn.scope, sessionUri: session, turnId };
            const result = await gated(ctx, f, {
              channels: [planned.plan.chatUri],
              present: () => presentAuth(ctx, f, a, "cancel_turn", () => ctx.presentTickets({ ticket: ticketOf(a), domain: "cancel", preimage: cancelTicketPreimage(env), what: "cancel ticket", hostScope: f.conn.scope })),
            }, () => dispatchCancel(f.conn.client, planned, 15000, f.conn.clientId));
            const out = settleVerified("cancel", result, { session, chat: planned.plan.chatUri, turnId });
            spendAuth(ctx, a, "cancel_turn", session);
            return out;
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "answer_question",
      "Complete an open input request with the exact payload text the ticket covers ({response, answers?} JSON). Input requests only: tool-approval gates are never answerable here — an envelope changes nothing about that. Requires a presented answer ticket or a standing envelope covering answer_question.",
      schemaE({ session: sessionProp, gateId: { type: "string", description: "Open input-request id from show_session / wait_for_attention." }, chat: { type: "string" }, payloadText: { type: "string", description: "Exact answer payload JSON text, byte-identical to the operator's answer file." }, ticket: ticketProp }, ["session", "gateId", "payloadText", "ticket"]),
      (a) => {
        const session = str(a, "session"); const gateId = str(a, "gateId"); const payloadText = str(a, "payloadText");
        // Parse and refuse tool-confirmation BEFORE anything else:
        // gate answers are card-or-nothing and never exposed here.
        // This runs at body time — ahead of envelope admission as
        // well as ticket presentation — and never spends.
        let payload: ReturnType<typeof parseAnswerPayload>;
        try { payload = parseAnswerPayload(payloadText, "payloadText"); }
        catch (e) { throw asRefusal(e); }
        if (payload.kind !== "input") {
          throw new ToolRefusal("gate-disabled", "tool-approval answers are never exposed by this server (card-or-nothing); answer_question completes input requests only");
        }
        return {
          session, ticket: ticketOpt(a), allowlistSession: session,
          fn: async (f) => {
            // The tunnel-id binding guards ticket verification; an
            // envelope binds its host scope at issue time instead.
            if (optStr(a, "envelope") === undefined && f.conn.tunnelId && ctx.scopeOf(f.hostName) !== `tunnel:${f.conn.tunnelId}`) {
              throw new ToolRefusal("usage", "answer tickets bind the tunnel id: configure this host with --tunnel <id> (not the name) so the presented ticket can verify");
            }
            const planned = await planAnswer(f.conn.client, { sessionUri: session, gateId, payload, ...(optStr(a, "chat") ? { chat: optStr(a, "chat") } : {}) });
            if (planned.plan.gate.kind !== "input") {
              throw new ToolRefusal("gate-disabled", "the matched gate is a tool-approval gate; tool answers are never exposed by this server");
            }
            const result = await gated(ctx, f, {
              channels: [planned.plan.chatUri],
              present: () => presentAuth(ctx, f, a, "answer_question", () => ctx.presentTickets({
                ticket: ticketOf(a), domain: "answer",
                preimage: answerTicketPreimage(f.conn.scope, session, gateId, payloadText),
                what: "answer ticket", hostScope: f.conn.scope,
              })),
            }, async () => {
              recheckGate(planned);
              return dispatchAnswer(f.conn.client, planned);
            });
            ctx.lifecycle.trackDriven(f.hostName, f.conn.scope, session);
            const out = settleVerified("answer", result, { session, chat: planned.plan.chatUri, gate: gateId, turn: planned.plan.gate.turnId, resolution: result.resolution });
            spendAuth(ctx, a, "answer_question", session);
            return out;
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "set_draft",
      "Set or clear the session's composer draft. Text is bound into the ticket by sha256 and never logged. Requires a presented draft ticket or a standing envelope covering set_draft.",
      schemaE({ session: sessionProp, text: { type: "string" }, clear: { type: "boolean" }, ticket: ticketProp }, ["session", "ticket"]),
      (a) => {
        const session = str(a, "session");
        const clear = bool(a, "clear", false);
        const text = optStr(a, "text");
        if (clear && text !== undefined) throw new ToolRefusal("usage", "clear and text are mutually exclusive");
        if (!clear && text === undefined) throw new ToolRefusal("usage", "text is required unless clear is true");
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { clear, ...(text !== undefined ? { textBytes: Buffer.byteLength(text, "utf8") } : {}) },
          fn: async (f) => {
            const planned = await planDraft(f.conn.client, { sessionUri: session, ...(text !== undefined ? { text } : {}) });
            const env: DraftTicketEnvelope = {
              v: 1, command: "draft", hostScope: f.conn.scope, sessionUri: session,
              textSha256: text !== undefined ? sha256Hex(text) : null, clear,
            };
            const result = await gated(ctx, f, {
              channels: [planned.plan.chatUri],
              present: () => presentAuth(ctx, f, a, "set_draft", () => ctx.presentTickets({ ticket: ticketOf(a), domain: "draft", preimage: draftTicketPreimage(env), what: "draft ticket", hostScope: f.conn.scope })),
            }, () => dispatchDraft(f.conn.client, planned));
            const out = settleVerified("draft", result, { session, chat: planned.plan.chatUri, clear });
            spendAuth(ctx, a, "set_draft", session);
            return out;
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "mark_read",
      "Mark a session read or unread. Requires a presented mark-read ticket or a standing envelope covering mark_read.",
      schemaE({ session: sessionProp, isRead: { type: "boolean" }, ticket: ticketProp }, ["session", "isRead", "ticket"]),
      (a) => {
        const session = str(a, "session"); const isRead = bool(a, "isRead", true);
        if (a.isRead === undefined) throw new ToolRefusal("usage", "isRead is required");
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { isRead },
          fn: async (f) => {
            const planned = await planMarkRead(f.conn.client, { sessionUri: session, isRead });
            const env: MarkReadTicketEnvelope = { v: 1, command: "mark-read", hostScope: f.conn.scope, sessionUri: session, isRead };
            const result = await gated(ctx, f, {
              channels: [session],
              present: () => presentAuth(ctx, f, a, "mark_read", () => ctx.presentTickets({ ticket: ticketOf(a), domain: "mark-read", preimage: markReadTicketPreimage(env), what: "mark-read ticket", hostScope: f.conn.scope })),
            }, () => dispatchMarkRead(f.conn.client, planned));
            const out = settleVerified("mark-read", result, { session, isRead, title: planned.plan.title });
            spendAuth(ctx, a, "mark_read", session);
            return out;
          },
        };
      }, { envelopable: true }),
  ];
}

/** Block until the turn we dispatched completes, reporting progress.
 *  Timeout returns timedOut (the turn keeps running). Caller
 *  cancellation stops the turn this call started — a safety cancel
 *  under the same gate window discipline, action-logged; it is the
 *  one write without a ticket, and it can only stop a turn this
 *  very call dispatched. */
async function waitTurn(
  ctx: McpContext, f: CallFrame, session: string, chatUri: string, turnId: string, timeoutMs: number, c: ToolCallContext,
): Promise<Record<string, unknown>> {
  const tracker = await subscribeTracker<ChatState>(f.conn.client, chatUri, (st, act) => chatReducer(st, act as never));
  if (!tracker) throw new ToolRefusal("host-error", `no chat snapshot for ${chatUri} after dispatch`);
  const t0 = Date.now();
  let lastProgress = "";
  let lastRefresh = t0;
  c.progress.report("turn dispatched", 0, timeoutMs);
  try {
    for (;;) {
      const state = tracker.state as unknown as {
        turns?: Array<{ id: string; state?: string; error?: { message?: string } }>;
        activeTurn?: { id: string; startedAt?: string; responseParts?: Array<{ kind?: string; toolName?: string; request?: unknown; response?: unknown }> } | null;
      };
      const turn = (state.turns ?? []).find((t) => t.id === turnId);
      const active = state.activeTurn?.id === turnId ? state.activeTurn : null;
      if (turn && !active) {
        const texts = turnText(turn as never);
        return {
          completed: true, timedOut: false, cancelled: false,
          turnState: turn.state ?? null,
          ...(turn.error?.message ? { turnError: turn.error.message } : {}),
          reply: texts.agentText, waitedMs: Date.now() - t0,
        };
      }
      if (c.signal.aborted) {
        const startedMs = active?.startedAt ? Date.parse(active.startedAt) : NaN;
        const durationMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : Date.now() - t0;
        const attempt = ctx.attempt("send_turn:cancel-on-abort", f.hostName, session, undefined, { turnId });
        try {
          await ctx.withWriteLock(() => ctx.withGateWindow(f.hostName, [chatUri], [], async () => {
            attempt.intent();
            f.conn.client.dispatch(chatUri, buildTurnCancelledAction(turnId, durationMs) as never);
            await tracker.waitFor((st) => (st as unknown as { activeTurn?: { id: string } | null }).activeTurn?.id !== turnId, 5000).catch(() => false);
          }));
          attempt.finish("ok");
        } catch (e) {
          attempt.finish(outcomeOf(e, attempt.stage));
          throw asRefusal(e);
        }
        return { completed: false, timedOut: false, cancelled: true, waitedMs: Date.now() - t0 };
      }
      const parts = active?.responseParts ?? [];
      const lastTool = [...parts].reverse().find((p) => p.kind === "toolCall");
      const openInput = parts.some((p) => p.kind === "inputRequest" && p.response === undefined);
      const note = active
        ? (openInput ? "waiting on input request" : lastTool ? `tool: ${lastTool.toolName ?? "running"}` : "turn running")
        : "turn dispatched";
      if (note !== lastProgress) { lastProgress = note; c.progress.report(note, Date.now() - t0, timeoutMs); }
      if (Date.now() - t0 >= timeoutMs) {
        return { completed: false, timedOut: true, cancelled: false, waitedMs: Date.now() - t0, note: "turn still running on the host; poll with show_session / session_history" };
      }
      await new Promise((r) => setTimeout(r, 50));
      if (Date.now() - lastRefresh >= 5000) {
        lastRefresh = Date.now();
        const fresh = await subscribeTracker<ChatState>(f.conn.client, chatUri, (st, act) => chatReducer(st, act as never)).catch(() => null);
        if (fresh) { tracker.state = fresh.state; await fresh.close().catch(() => {}); }
      }
    }
  } finally { await tracker.close().catch(() => {}); }
}

// ---- MANAGE / SPAWN tools -----------------------------------------------------

interface HeldPublication {
  bundle: LoadedBundle;
  clientId: string;
  timer?: NodeJS.Timeout;
}

/** Composite resource handlers: one set per connection multiplexing
 *  every held bundle by URI. dispatchPublish installs its own
 *  handlers and clears them in finally — after every publish dispatch
 *  the composite is reinstalled, or serving dies with the dispatch. */
class PublicationRegistry {
  private held = new Map<string, HeldPublication>(); // hostName\nbundleUri
  constructor(private ctx: McpContext) {}

  private install(hostName: string, conn: HostConnection): void {
    const mine = [...this.held.entries()].filter(([k]) => k.startsWith(`${hostName}\n`)).map(([, v]) => v);
    if (!mine.length) { conn.client.setResourceRequestHandlers(null); return; }
    const handlers = mine.map((h) => bundleResourceHandlers(h.bundle, conn.clientId));
    const pick = (uri: string): ResourceRequestHandlers => {
      const i = mine.findIndex((h) => uri === h.bundle.uri || uri.startsWith(`${h.bundle.uri}/`));
      if (i < 0) throw new RpcError(-32008, `not a published bundle URI on this connection: ${uri}`);
      return handlers[i];
    };
    conn.client.setResourceRequestHandlers({
      resourceResolve: (p) => pick(String(p.uri)).resourceResolve!(p),
      resourceList: (p) => pick(String(p.uri)).resourceList!(p),
      resourceRead: (p) => pick(String(p.uri)).resourceRead!(p),
    });
  }

  hold(hostName: string, conn: HostConnection, bundle: LoadedBundle, holdMs: number, onExpire: () => Promise<void>): void {
    const key = `${hostName}\n${bundle.uri}`;
    const prior = this.held.get(key);
    if (prior?.timer) clearTimeout(prior.timer);
    const entry: HeldPublication = { bundle, clientId: conn.clientId };
    if (holdMs > 0) {
      entry.timer = setTimeout(() => { void onExpire(); }, holdMs);
      entry.timer.unref?.();
    }
    this.held.set(key, entry);
    this.install(hostName, conn);
  }

  release(hostName: string, conn: HostConnection, bundleUri: string): void {
    const key = `${hostName}\n${bundleUri}`;
    const prior = this.held.get(key);
    if (prior?.timer) clearTimeout(prior.timer);
    this.held.delete(key);
    this.install(hostName, conn);
  }

  reinstall(hostName: string, conn: HostConnection): void { this.install(hostName, conn); }
}

function manageTools(ctx: McpContext, pubs: PublicationRegistry): ToolDef[] {
  return [
    writeTool(ctx, "new_session",
      "Create a session from the exact spec text the spawn ticket covers, create its chat when the host made none, apply the spec title, and register lifecycle tracking (this server is runner of record). Specs with a build block are refused here — use the CLI spawn path for those. Requires a presented spawn ticket.",
      schema({ specText: { type: "string", description: "Exact spawn spec JSON text, byte-identical to the operator's spec file." }, ticket: ticketProp, confirmTicket: confirmProp }, ["specText", "ticket"]),
      (a) => {
        const specText = str(a, "specText");
        // Planning runs outside runCall, so map here: a bad spec is the
        // caller's `usage` error, not the default host-error.
        let spec: ReturnType<typeof parseSpawnSpec>;
        try { spec = parseSpawnSpec(specText, "specText"); } catch (e) { throw asRefusal(e); }
        if (spec.build) {
          throw new ToolRefusal("usage", "spec carries a build block: build registration rides the CLI spawn path in slice 1; this server spawns plain specs only");
        }
        return {
          session: null, ticket: ticketOpt(a), allowlistSession: null,
          params: { provider: spec.provider ?? null, title: spec.title ?? null },
          fn: async (f) => {
            const sessionUri = `ahp-session:/${randomUUID()}`;
            const chatUri = `ahp-chat:/${randomUUID()}`;
            f.attempt.session = sessionUri;
            const label = labelOfSpec(spec);
            const channels = [sessionUri, chatUri];
            const out = await gated(ctx, f, {
              channels,
              present: () => ctx.presentTickets({
                ticket: ticketOf(a), domain: "spawn", preimage: specText, what: "spawn ticket",
                ...(optStr(a, "confirmTicket") !== undefined ? { confirmTicket: optStr(a, "confirmTicket") } : {}),
                hostBound: { command: "spawn", spec },
                hostScope: f.conn.scope,
              }),
            }, async () => {
              const params = buildCreateSessionParams(sessionUri, spec);
              await f.conn.client.request("createSession", params as never);
              f.attempt.accepted();
              // Registration: the spawn ledger line (build:null) is the
              // registration record; failure is loud, never silent.
              let ledger: string;
              try {
                const derived = deriveAhpdHost(f.conn.tunnelId ? { tunnelName: f.conn.label, stateDir: ctx.stateDir } : { stateDir: ctx.stateDir });
                ledger = appendSpawnLedger(ctx.stateDir, {
                  sessionUri, build: null, host: derived.label, hostSource: derived.source,
                  target: f.conn.scope, command: "mcp:new_session", spawnedAt: isoLocal(),
                });
              } catch (e) {
                throw new ToolRefusal("host-error", `session ${sessionUri} created but spawn-ledger registration FAILED (${e instanceof Error ? e.message : String(e)}) — the session exists on the host; register it by hand`, { session: sessionUri });
              }
              ctx.lifecycle.trackSpawned(f.hostName, f.conn.scope, sessionUri, { provider: spec.provider ?? null, title: spec.title ?? null });
              const tracker = await subscribeTracker<SessionState>(f.conn.client, sessionUri, (s, act) => sessionReducer(s, act as never));
              if (!tracker) throw new ToolRefusal("host-error", `session ${sessionUri} created but no snapshot read back`, { session: sessionUri });
              try {
                const state = tracker.state;
                // Folder read-back, before the chat: a session without the
                // spec's folders is reported, never handed back as usable.
                const mismatch = workingDirectoriesMismatch(sessionUri, spec, state);
                if (mismatch) {
                  f.attempt.verified();
                  throw new ToolRefusal("host-error", `${mismatch.message} Archive the session before spawning again.`, { ...mismatch.extra, ledger });
                }
                let chat = state.defaultChat ?? state.chats?.[0]?.resource ?? null;
                let createdChat: string | null = null;
                if (!chat) {
                  f.attempt.dispatchAgain();
                  await f.conn.client.request("createChat", { channel: sessionUri, chat: chatUri } as never);
                  f.attempt.accepted();
                  chat = chatUri; createdChat = chatUri;
                }
                let labelled: boolean | null = null;
                if (label) {
                  f.attempt.dispatchAgain();
                  const handle = f.conn.client.dispatch(sessionUri, { type: "session/titleChanged", title: label } as never);
                  const ok = await tracker.waitFor((s) => s.title === label, 5000);
                  labelled = ok && tracker.rejectionFor(handle.clientSeq, f.conn.clientId) === undefined;
                }
                f.attempt.verified();
                return {
                  session: sessionUri, chat, createdChat, provider: spec.provider ?? null,
                  title: tracker.state.title ?? null, status: decodeStatus(tracker.state.status as unknown as number).ahpStatus,
                  label: label ?? null, labelled, ledger,
                };
              } finally { await tracker.close().catch(() => {}); }
            });
            return out;
          },
        };
      }),
    writeTool(ctx, "archive_session",
      "Archive or unarchive a session. Requires a presented archive ticket (host-bound form under a target policy) or a standing envelope covering archive_session.",
      schemaE({ session: sessionProp, archived: { type: "boolean" }, expectTitle: { type: "string" }, ticket: ticketProp }, ["session", "archived", "ticket"]),
      (a) => {
        const session = str(a, "session");
        if (a.archived === undefined) throw new ToolRefusal("usage", "archived is required");
        const archived = bool(a, "archived", true);
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { archived },
          fn: async (f) => {
            const planned = await planArchive(f.conn.client, { sessionUri: session, isArchived: archived, ...(optStr(a, "expectTitle") !== undefined ? { expectTitle: optStr(a, "expectTitle") } : {}) });
            try {
              const result = await gated(ctx, f, {
                channels: [session],
                present: () => presentAuth(ctx, f, a, "archive_session", () => {
                  if (ctx.policyActive) {
                    ctx.presentTickets({
                      ticket: ticketOf(a), domain: "host-bound",
                      preimage: hostBoundPreimage(f.conn.scope, { command: archived ? "archive" : "unarchive", sessionUri: session }),
                      what: "host-bound archive ticket", hostScope: f.conn.scope,
                    });
                  } else {
                    ctx.presentTickets({ ticket: ticketOf(a), domain: "archive", preimage: archiveTicketPreimage(session, archived), what: "archive ticket", hostScope: f.conn.scope });
                  }
                }),
              }, () => dispatchArchive(f.conn.client, planned, 15000, f.conn.clientId));
              const out = settleVerified(archived ? "archive" : "unarchive", result, { session, archived, title: planned.plan.title });
              spendAuth(ctx, a, "archive_session", session);
              return out;
            } finally { await planned.tracker.close().catch(() => {}); }
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "dispose_session",
      "Dispose a session entirely (host catalogue removal, verified). Requires a presented dispose ticket.",
      schema({ session: sessionProp, force: { type: "boolean" }, ticket: ticketProp }, ["session", "ticket"]),
      (a) => {
        const session = str(a, "session"); const force = bool(a, "force", false);
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { force },
          fn: async (f) => {
            const planned = await planDispose(f.conn.client, { sessionUri: session, force });
            try {
              const env: DisposeTicketEnvelope = { v: 1, command: "dispose", hostScope: f.conn.scope, sessionUri: session, force };
              const result = await gated(ctx, f, {
                channels: [session],
                present: () => ctx.presentTickets({ ticket: ticketOf(a), domain: "dispose", preimage: disposeTicketPreimage(env), what: "dispose ticket", hostScope: f.conn.scope }),
              }, () => dispatchDispose(f.conn.client, planned));
              const out = settleVerified("dispose", result, { session, disposed: true, title: planned.plan.title, wasStatus: planned.plan.status });
              ctx.lifecycle.disposed(f.hostName, f.conn.scope, session);
              return out;
            } finally { await planned.tracker.close().catch(() => {}); }
          },
        };
      }),
    writeTool(ctx, "dispose_chat",
      "Dispose one chat of a session (default chat when chat omitted; the ticket names the resolved chat). Requires a presented dispose-chat ticket.",
      schema({ session: sessionProp, chat: { type: "string" }, force: { type: "boolean" }, ticket: ticketProp }, ["session", "ticket"]),
      (a) => {
        const session = str(a, "session"); const force = bool(a, "force", false);
        const chat = optStr(a, "chat") ?? null;
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { force },
          fn: async (f) => {
            const planned = await planDisposeChat(f.conn.client, { sessionUri: session, chatUri: chat, force });
            try {
              const env: DisposeChatTicketEnvelope = { v: 1, command: "dispose-chat", hostScope: f.conn.scope, sessionUri: session, chatUri: planned.plan.chatUri, force };
              const result = await gated(ctx, f, {
                channels: [planned.plan.chatUri],
                present: () => ctx.presentTickets({ ticket: ticketOf(a), domain: "dispose-chat", preimage: disposeChatTicketPreimage(env), what: "dispose-chat ticket", hostScope: f.conn.scope }),
              }, () => dispatchDisposeChat(f.conn.client, planned));
              return settleVerified("dispose-chat", result, { session, chat: planned.plan.chatUri, wasDefault: planned.plan.isDefault });
            } finally {
              await planned.chatTracker.close().catch(() => {});
              await planned.sessionTracker.close().catch(() => {});
            }
          },
        };
      }),
    writeTool(ctx, "toggle_customization",
      "Toggle one customization entry in a session to the target effective state. Requires a presented toggle ticket or a standing envelope covering toggle_customization.",
      schemaE({ session: sessionProp, customizationId: { type: "string" }, enabled: { type: "boolean" }, ticket: ticketProp }, ["session", "customizationId", "enabled", "ticket"]),
      (a) => {
        const session = str(a, "session"); const customizationId = str(a, "customizationId");
        if (a.enabled === undefined) throw new ToolRefusal("usage", "enabled is required");
        const enabled = bool(a, "enabled", true);
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { customizationId, enabled },
          fn: async (f) => {
            const planned = await planToggle(f.conn.client, { sessionUri: session, customizationId, enabled });
            try {
              const env: ToggleTicketEnvelope = { v: 1, command: "toggle", hostScope: f.conn.scope, sessionUri: session, customizationId, enabled };
              const result = await gated(ctx, f, {
                channels: [session],
                present: () => presentAuth(ctx, f, a, "toggle_customization", () => ctx.presentTickets({ ticket: ticketOf(a), domain: "toggle", preimage: toggleTicketPreimage(env), what: "toggle ticket", hostScope: f.conn.scope })),
              }, () => dispatchToggle(f.conn.client, planned, 15000, f.conn.clientId));
              const out = settleVerified("toggle", result, { session, customizationId, name: planned.plan.entry.name, enabled, effectiveAfter: result.effectiveAfter });
              spendAuth(ctx, a, "toggle_customization", session);
              return out;
            } finally { await planned.tracker.close().catch(() => {}); }
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "reorder_queue",
      "Reorder the session's pending-message queue to the exact full order given. Requires a presented reorder ticket or a standing envelope covering reorder_queue.",
      schemaE({ session: sessionProp, order: { type: "array", items: { type: "string" } }, ticket: ticketProp }, ["session", "order", "ticket"]),
      (a) => {
        const session = str(a, "session");
        if (!Array.isArray(a.order) || a.order.some((x) => typeof x !== "string")) throw new ToolRefusal("usage", "order must be an array of pending-message ids");
        const order = a.order as string[];
        return {
          session, ticket: ticketOpt(a), allowlistSession: session, params: { count: order.length },
          fn: async (f) => {
            const planned = await planReorder(f.conn.client, { sessionUri: session, order });
            try {
              const env: ReorderTicketEnvelope = { v: 1, command: "reorder", hostScope: f.conn.scope, sessionUri: session, order };
              const result = await gated(ctx, f, {
                channels: [planned.plan.chatUri],
                present: () => presentAuth(ctx, f, a, "reorder_queue", () => ctx.presentTickets({ ticket: ticketOf(a), domain: "reorder", preimage: reorderTicketPreimage(env), what: "reorder ticket", hostScope: f.conn.scope })),
              }, () => dispatchReorder(f.conn.client, planned, 15000, f.conn.clientId));
              const out = settleVerified("reorder", result, { session, chat: planned.plan.chatUri, order });
              spendAuth(ctx, a, "reorder_queue", session);
              return out;
            } finally {
              await planned.chatTracker.close().catch(() => {});
              await planned.sessionTracker.close().catch(() => {});
            }
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "publish_bundle",
      "Publish (or unpublish) a local bundle directory into a session and serve its files from this long-lived server. holdSeconds matches the ticket: >0 unpublishes at expiry; 0 holds until an unpublish call or server exit. Requires a presented publish ticket or a standing envelope covering publish_bundle (every enveloped publish logs the bundle sha256).",
      schemaE({
        session: sessionProp, bundleDir: { type: "string" }, name: { type: "string" },
        enabled: { type: "boolean" }, holdSeconds: { type: "number" }, ticket: ticketProp,
      }, ["session", "bundleDir", "ticket"]),
      (a) => {
        const session = str(a, "session"); const bundleDir = str(a, "bundleDir");
        const enabled = bool(a, "enabled", true);
        const holdSeconds = Math.max(0, Math.floor(num(a, "holdSeconds", 0)));
        const bundle = loadBundle(bundleDir, optStr(a, "name"));
        return {
          session, ticket: ticketOpt(a), allowlistSession: session,
          params: { bundle: bundle.name, bundleSha256: bundle.nonce, enabled, holdSeconds },
          fn: async (f) => {
            const planned = await planPublish(f.conn.client, { sessionUri: session, bundle });
            try {
              const env: PublishTicketEnvelope = {
                v: 1, command: "publish", hostScope: f.conn.scope, sessionUri: session,
                bundleUri: bundle.uri, bundleName: bundle.name, nonce: bundle.nonce,
                enabled, holdMs: holdSeconds * 1000,
              };
              const result = await gated(ctx, f, {
                channels: [session],
                present: () => presentAuth(ctx, f, a, "publish_bundle", () => ctx.presentTickets({ ticket: ticketOf(a), domain: "publish", preimage: publishTicketPreimage(env), what: "publish ticket", hostScope: f.conn.scope })),
              }, async () => {
                try {
                  return await dispatchPublish(f.conn.client, planned, { clientId: f.conn.clientId, enabled });
                } finally {
                  // dispatchPublish clears resource handlers in its own
                  // finally; reinstall the composite or serving dies.
                  pubs.reinstall(f.hostName, f.conn);
                }
              });
              const out = settleVerified(enabled ? "publish" : "unpublish", result, {
                session, bundle: bundle.name, bundleUri: bundle.uri, nonce: bundle.nonce,
                enabled, holdSeconds, pluginId: result.pluginId, children: result.children,
              });
              spendAuth(ctx, a, "publish_bundle", bundle.uri);
              if (enabled) {
                pubs.hold(f.hostName, f.conn, bundle, holdSeconds * 1000, async () => {
                  const attempt = ctx.attempt("publish_bundle:hold-expiry", f.hostName, session, undefined, { bundle: bundle.name });
                  try {
                    await ctx.withConnection(f.hostName, async (conn) => {
                      const replan = await planPublish(conn.client, { sessionUri: session, bundle });
                      try {
                        await ctx.withWriteLock(() => ctx.withGateWindow(f.hostName, [session], [], async () => {
                          attempt.intent();
                          try { await dispatchPublish(conn.client, replan, { clientId: conn.clientId, enabled: false }); }
                          finally { pubs.release(f.hostName, conn, bundle.uri); }
                        }));
                      } finally { await replan.tracker.close().catch(() => {}); }
                    });
                    attempt.finish("ok");
                  } catch (e) { attempt.finish(outcomeOf(e, attempt.stage)); }
                });
              } else {
                pubs.release(f.hostName, f.conn, bundle.uri);
              }
              return out;
            } finally { await planned.tracker.close().catch(() => {}); }
          },
        };
      }, { envelopable: true }),
  ];
}

// ---- files write tools --------------------------------------------------------

function filesEnvelope(f: CallFrame, operation: FilesOperation, parts: Partial<FilesTicketEnvelope>): FilesTicketEnvelope {
  return {
    v: 1, command: "files", operation, hostScope: f.conn.scope,
    uri: null, source: null, destination: null,
    contentSha256: null, bytes: null, encoding: null, mode: null,
    createOnly: null, ifMatch: null, failIfExists: null, recursive: null,
    ...parts,
  };
}

function filesTools(ctx: McpContext): ToolDef[] {
  const present = (a: Args, env: FilesTicketEnvelope) => (f: CallFrame) =>
    ctx.presentTickets({ ticket: ticketOf(a), domain: "files", preimage: filesTicketPreimage(env), what: `files ${env.operation} ticket`, hostScope: f.conn.scope });
  return [
    writeTool(ctx, "files_write",
      "Write exact bytes (base64) to a host-side file URI under the ticket's guards. Requires a presented files ticket or a standing envelope covering files_write whose URI allowlist covers the target.",
      schemaE({ uri: { type: "string" }, dataBase64: { type: "string" }, createOnly: { type: "boolean" }, ifMatch: { type: "string" }, ticket: ticketProp }, ["uri", "dataBase64", "ticket"]),
      (a) => {
        const uri = str(a, "uri"); const dataBase64 = str(a, "dataBase64");
        const data = Buffer.from(dataBase64, "base64");
        if (data.toString("base64") !== dataBase64.replace(/\s+/g, "")) throw new ToolRefusal("usage", "dataBase64 is not valid base64");
        const createOnly = bool(a, "createOnly", false);
        const ifMatch = optStr(a, "ifMatch") ?? null;
        const contentSha256 = createHash("sha256").update(data).digest("hex");
        return {
          session: null, ticket: ticketOpt(a), allowlistSession: null, params: { uri, bytes: data.length },
          fn: async (f) => {
            await planFilesWrite(f.conn.client, { uri, createOnly, ifMatch });
            const env = filesEnvelope(f, "write", { uri, contentSha256, bytes: data.length, encoding: "base64", mode: "truncate", createOnly, ifMatch });
            const result = await gated(ctx, f, { channels: [], resourceUris: filesTargetUris(env), present: () => presentAuth(ctx, f, a, "files_write", () => present(a, env)(f), filesTargetUris(env)) },
              () => dispatchFilesWrite(f.conn.client, { uri, data, contentSha256, createOnly, ifMatch }));
            const out = settleVerified("files write", result, { uri, bytes: data.length, contentSha256, resolved: result.resolved });
            spendAuth(ctx, a, "files_write", uri);
            return out;
          },
        };
      }, { envelopable: true }),
    writeTool(ctx, "files_mkdir",
      "Create a host-side directory URI. Requires a presented files ticket or a standing envelope covering files_mkdir whose URI allowlist covers the target.",
      schemaE({ uri: { type: "string" }, ticket: ticketProp }, ["uri", "ticket"]),
      (a) => {
        const uri = str(a, "uri");
        return {
          session: null, ticket: ticketOpt(a), allowlistSession: null, params: { uri },
          fn: async (f) => {
            await planFilesMkdir(f.conn.client, { uri });
            const env = filesEnvelope(f, "mkdir", { uri });
            const result = await gated(ctx, f, { channels: [], resourceUris: filesTargetUris(env), present: () => presentAuth(ctx, f, a, "files_mkdir", () => present(a, env)(f), filesTargetUris(env)) },
              () => dispatchFilesMkdir(f.conn.client, { uri }));
            const out = settleVerified("files mkdir", result, { uri, resolved: result.resolved });
            spendAuth(ctx, a, "files_mkdir", uri);
            return out;
          },
        };
      }, { envelopable: true }),
    ...(["move", "copy"] as const).map((operation) => writeTool(ctx, `files_${operation}`,
      `${operation === "move" ? "Move" : "Copy"} a host-side resource URI to another under the ticket's guard. Requires a presented files ticket or a standing envelope covering files_${operation} whose URI allowlist covers BOTH ends.`,
      schemaE({ source: { type: "string" }, destination: { type: "string" }, failIfExists: { type: "boolean" }, ticket: ticketProp }, ["source", "destination", "ticket"]),
      (a) => {
        const source = str(a, "source"); const destination = str(a, "destination");
        const failIfExists = bool(a, "failIfExists", false);
        return {
          session: null, ticket: ticketOpt(a), allowlistSession: null, params: { source, destination },
          fn: async (f) => {
            const plan = await planFilesMoveCopy(f.conn.client, { operation, source, destination, failIfExists });
            const env = filesEnvelope(f, operation, { source, destination, failIfExists });
            const result = await gated(ctx, f, { channels: [], resourceUris: filesTargetUris(env), present: () => presentAuth(ctx, f, a, `files_${operation}`, () => present(a, env)(f), filesTargetUris(env)) },
              () => dispatchFilesMoveCopy(f.conn.client, { operation, source, destination, failIfExists, plan }));
            const out = settleVerified(`files ${operation}`, result, { source, destination, destinationResolved: result.destination, sourceGone: result.sourceGone });
            spendAuth(ctx, a, `files_${operation}`, `${source} -> ${destination}`);
            return out;
          },
        };
      }, { envelopable: true })),
    writeTool(ctx, "files_delete",
      "Delete a host-side resource URI. The ticket must come from the CLI delete dry-run that named the actual contents. Requires a presented files ticket.",
      schema({ uri: { type: "string" }, recursive: { type: "boolean" }, ticket: ticketProp }, ["uri", "ticket"]),
      (a) => {
        const uri = str(a, "uri"); const recursive = bool(a, "recursive", false);
        return {
          session: null, ticket: ticketOpt(a), allowlistSession: null, params: { uri, recursive },
          fn: async (f) => {
            const plan = await planFilesDelete(f.conn.client, { uri, recursive });
            const env = filesEnvelope(f, "delete", { uri, recursive });
            const result = await gated(ctx, f, { channels: [], resourceUris: filesTargetUris(env), present: () => present(a, env)(f) },
              () => dispatchFilesDelete(f.conn.client, { uri, recursive }));
            return settleVerified("files delete", result, { uri, deletedType: plan.target.type, directEntries: plan.entries?.length ?? null });
          },
        };
      }),
  ];
}

/** The slice-1 tool table. Order is the listing order. */
export function buildTools(ctx: McpContext): ToolDef[] {
  const pubs = new PublicationRegistry(ctx);
  return [...readTools(ctx), ...interactTools(ctx), ...manageTools(ctx, pubs), ...filesTools(ctx)];
}
