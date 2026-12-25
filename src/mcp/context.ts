/** serve-mcp server context: configured hosts, lazy connections,
 *  the ticket-presentation seam, gate windows, and action logging.
 *
 *  The load-bearing property (Cluster H design, the ticket crux):
 *  this module — and everything under src/mcp/ — contains NO ticket
 *  minting. Tickets are minted outside caller control through the
 *  operator's CLI --dry-run path; callers present pre-minted
 *  per-action tickets and this seam only verifies + consumes them.
 *  A unit test scans src/mcp/** for mint imports/calls so the
 *  property is structural, not a convention.
 *
 *  Seat identity is server-start configuration, recorded in every
 *  action-log line this server emits; it is never a per-call
 *  argument. Slice 2 adds the standing envelope: a caller may
 *  present an operator-issued envelope id instead of a per-action
 *  ticket for the ruled action classes; this seam only CHECKS and
 *  SPENDS envelopes (src/standing-envelope.ts) — issuing one is an
 *  operator CLI act, exactly as ticket issuing is. */
import { createHash, randomUUID } from "node:crypto";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { RpcError } from "@microsoft/agent-host-protocol/client";
import { ActionAttempt, type ParamValue } from "../action-log.js";
import { loadWriteGate, type WriteGate } from "../capability.js";
import { assertConnected, DisconnectedError } from "../connection.js";
import { checkHostBoundTicket, hostBoundPreimage, type HostBound } from "../envelope.js";
import { classifyError } from "../json-output.js";
import { checkStandingEnvelope, envelopeLive, spendStandingEnvelope, StandingEnvelopeError, type StandingEnvelope } from "../standing-envelope.js";
import { consumeTicket, isTicketConsumed, verifyTicket } from "../tickets.js";
import { ToolRefusal } from "./core.js";
import { LifecycleEmitter } from "./lifecycle.js";
import { SubscriptionHub } from "./subscriptions.js";

export interface HostConnection {
  client: AhpClient;
  clientId: string;
  /** Display label (tunnel name or direct URL). */
  label: string;
  tunnelId: string;
  /** Ticket scope: normalized direct URL, or tunnel:<selector as typed>. */
  scope: string;
  /** Transport write gate; starts disabled, opened per call window. */
  gate: WriteGate;
  close(): Promise<void>;
}

export interface HostConfig {
  /** Caller-facing host name (the `host` tool argument). */
  name: string;
  /** Ticket scope, known before connecting. */
  scope: string;
  connect(gate: WriteGate): Promise<HostConnection>;
}

export interface McpServerOptions {
  seat: string;
  stateDir: string;
  hosts: HostConfig[];
  /** A target policy is in force (host-bound confirms required). */
  policyActive: boolean;
  lifecycleFile?: string;
  lifecyclePollMs?: number;
  warn?: (s: string) => void;
}

/** One connection, the lease book for its subscriptions, and who is on it. */
interface HeldConnection {
  conn: HostConnection;
  hub: SubscriptionHub;
  /** withConnection runs still in progress on this connection. */
  users: number;
  /** A call on it failed at transport level: no new call may join. */
  retired: boolean;
}

interface HostSlot {
  config: HostConfig;
  gate: WriteGate;
  /** The connection new calls join. */
  conn?: HeldConnection;
  connecting?: Promise<HeldConnection>;
  /** Retired connections still open for the calls that were on them. */
  retired: Set<HeldConnection>;
}

export class McpContext {
  readonly serverId = randomUUID();
  readonly lifecycle: LifecycleEmitter;
  private slots = new Map<string, HostSlot>();
  private writeChain: Promise<unknown> = Promise.resolve();
  /** Standing-envelope bindings (H2): host scope → envelope id.
   *  One active envelope per (seat, host) per server process;
   *  seat is fixed at server start, so the scope keys the map. */
  private envelopeBindings = new Map<string, string>();

  constructor(readonly opts: McpServerOptions) {
    for (const h of opts.hosts) {
      this.slots.set(h.name, { config: h, gate: { enabled: false, channels: new Set(), resourceUris: new Set() }, retired: new Set() });
    }
    this.lifecycle = new LifecycleEmitter(
      opts.lifecycleFile ?? LifecycleEmitter.defaultFile(opts.stateDir),
      opts.seat, this.serverId,
      (hostKey, fn) => this.withConnection(hostKey, (conn) => fn(conn.client)),
      opts.lifecyclePollMs ?? 1000,
      opts.warn,
    );
  }

  get seat(): string { return this.opts.seat; }
  get stateDir(): string { return this.opts.stateDir; }
  get policyActive(): boolean { return this.opts.policyActive; }
  hostNames(): string[] { return [...this.slots.keys()]; }

  /** Resolve the `host` tool argument: optional only when exactly
   *  one host is configured. */
  hostName(arg: unknown): string {
    if (arg === undefined || arg === null) {
      if (this.slots.size === 1) return [...this.slots.keys()][0];
      throw new ToolRefusal("usage", `host is required (configured hosts: ${this.hostNames().join(", ")})`);
    }
    if (typeof arg !== "string" || !this.slots.has(arg)) {
      throw new ToolRefusal("usage", `unknown host ${JSON.stringify(arg)} (configured hosts: ${this.hostNames().join(", ")})`);
    }
    return arg;
  }

  scopeOf(hostName: string): string { return this.slot(hostName).config.scope; }

  private slot(hostName: string): HostSlot {
    const s = this.slots.get(hostName);
    if (!s) throw new ToolRefusal("usage", `unknown host ${JSON.stringify(hostName)}`);
    return s;
  }

  /** Lazy per-host connection, cached. A failed connect is not
   *  cached; a connection retired after a transport failure is
   *  replaced on the next call (never retried within the call that
   *  failed). Private: its client's unsubscribe is
   *  connection-wide, so users go through withConnection. */
  private async connection(hostName: string): Promise<HeldConnection> {
    const slot = this.slot(hostName);
    if (slot.conn) return slot.conn;
    if (!slot.connecting) {
      slot.connecting = (async () => {
        assertConnected();
        const conn = await slot.config.connect(slot.gate);
        slot.conn = { conn, hub: new SubscriptionHub(conn.client), users: 0, retired: false };
        return slot.conn;
      })().finally(() => { slot.connecting = undefined; });
    }
    return slot.connecting;
  }

  /** Run fn on the host's connection with its own subscription lease:
   *  nothing else using the connection (the lifecycle poll, another
   *  call) can end fn's subscriptions, nor fn theirs. Whatever fn left
   *  open is closed when it settles.
   *
   *  When fn fails and `retires` says the error condemns the connection,
   *  the NEXT call reconnects, but the connection fn ran on closes only
   *  once every other run on it has settled: closing it at once ended the
   *  verify of any send in flight there, and a delivered send reported
   *  UNKNOWN (finding serve-mcp-runcall-close-cuts-verify). */
  async withConnection<T>(hostName: string, fn: (conn: HostConnection) => Promise<T>, retires: (e: unknown) => boolean = () => false): Promise<T> {
    const slot = this.slot(hostName);
    let held: HeldConnection;
    // Another call can retire it between the lookup and here.
    do held = await this.connection(hostName); while (held.retired);
    held.users++;
    const lease = held.hub.lease();
    try { return await fn({ ...held.conn, client: lease.client }); }
    catch (e) { if (retires(e)) this.retire(slot, held); throw e; }
    finally {
      lease.release();
      held.users--;
      this.closeIfUnused(slot, held);
    }
  }

  /** Take this connection, and no newer one, out of use for later calls.
   *  Publications held on its clientId go when it closes (the publish tool
   *  tracks that separately). The slot's gate is left alone: a window that
   *  is open belongs to another call's dispatch, and withGateWindow always
   *  closes its own. */
  private retire(slot: HostSlot, held: HeldConnection): void {
    held.retired = true;
    slot.retired.add(held);
    if (slot.conn === held) slot.conn = undefined;
  }

  /** Not awaited: a dead peer can hold a socket's close for many seconds,
   *  and the call that happens to finish last has its own result to return. */
  private closeIfUnused(slot: HostSlot, held: HeldConnection): void {
    if (!held.retired || held.users > 0) return;
    slot.retired.delete(held);
    void held.conn.close().catch(() => {});
  }

  /** Server exit: close every connection now, whatever is still on it. */
  async closeAll(): Promise<void> {
    this.lifecycle.stopAll();
    for (const slot of this.slots.values()) {
      const open = [...(slot.conn ? [slot.conn] : []), ...slot.retired];
      for (const held of open) this.retire(slot, held);
      slot.retired.clear();
      slot.gate.enabled = false;
      slot.gate.channels.clear();
      slot.gate.resourceUris?.clear();
      await Promise.all(open.map((held) => held.conn.close().catch(() => {})));
    }
  }

  /** Serialize write dispatch across tools/hosts: one gate window
   *  open at a time, so windows can never widen each other. Reads
   *  run concurrently. Blocking send holds this only through
   *  dispatch, not through the turn wait. */
  withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.catch(() => {});
    return run;
  }

  /** A fresh action-log attempt for one tool call, seat/server
   *  stamped. Ticket is recorded as its sha256 digest only — never
   *  the presented value. The envelope id, when the action ran under
   *  a standing envelope, is recorded in the clear: an id is a
   *  reference, not a bearer secret (it grants nothing without the
   *  signed mandate server-side), and it is the correlation key an
   *  auditor needs to join the action log to the envelope's spends. */
  attempt(tool: string, hostName: string, session: string | null, ticket: string | undefined, params: Record<string, ParamValue> = {}, envelopeId?: string): ActionAttempt {
    const a = new ActionAttempt(`mcp:${tool}`, () => this.stateDir, this.opts.warn, () => this.policyActive);
    a.seat = this.seat;
    a.server = this.serverId;
    if (envelopeId !== undefined) a.envelope = envelopeId;
    a.host = this.scopeOf(hostName);
    a.session = session;
    a.ticket = ticket ? createHash("sha256").update(ticket, "utf8").digest("hex") : null;
    a.params = { tool, ...(envelopeId !== undefined ? { envelope: envelopeId } : {}), ...params };
    return a;
  }

  /** Admission check for one enveloped action (H2): the binding
   *  rule first (a second envelope for a host whose bound envelope
   *  is still live refuses — the binding releases only when the
   *  bound envelope expires or is revoked), then the mandate check
   *  in src/standing-envelope.ts (seat, host, revoked, expired,
   *  action, URI allowlist, budget). Checks nothing in: the spend
   *  is spendEnvelope, after the dispatch settles verified. Called
   *  at the present point of the tool's write path, inside the
   *  write lock, so check → dispatch → spend cannot interleave
   *  with another write. */
  checkEnvelope(o: { id: string; hostName: string; action: string; targetUris?: readonly string[] }): StandingEnvelope {
    const scope = this.scopeOf(o.hostName);
    try {
      const bound = this.envelopeBindings.get(scope);
      if (bound !== undefined && bound !== o.id) {
        if (envelopeLive(this.stateDir, bound)) {
          throw new ToolRefusal("envelope-binding", `this server already holds standing envelope ${bound} for host ${scope}; a second envelope is refused until the first expires or is revoked`);
        }
        this.envelopeBindings.delete(scope);
      }
      const { envelope } = checkStandingEnvelope(this.stateDir, o.id, {
        seat: this.seat, hostScope: scope, action: o.action,
        ...(o.targetUris !== undefined ? { targetUris: o.targetUris } : {}),
      });
      this.envelopeBindings.set(scope, o.id);
      return envelope;
    } catch (e) {
      if (e instanceof StandingEnvelopeError) throw new ToolRefusal(e.problem, e.message);
      throw e;
    }
  }

  /** Record one spend against a standing envelope, after the
   *  action's dispatch settled verified. A host refusal never
   *  reaches here (the tool layer spends only on the verified
   *  path), mirroring the ticket layer's non-burn rule. */
  spendEnvelope(o: { id: string; action: string; target: string }): { spent: number; remaining: number } {
    try {
      return spendStandingEnvelope(this.stateDir, o.id, { action: o.action, target: o.target, seat: this.seat, server: this.serverId });
    } catch (e) {
      if (e instanceof StandingEnvelopeError) throw new ToolRefusal(e.problem, e.message);
      throw e;
    }
  }

  /** Per-call write authorization state, re-read from disk every
   *  call: removing .write-enabled (or dropping .read-only) disables
   *  writes immediately, mid-server-life. Stricter than some CLI
   *  verbs by design: the flag must pre-exist for every MCP write
   *  (the server never raises gate files itself), and session-
   *  targeted writes need the session in .write-sessions. */
  assertWriteFiles(sessionUri: string | null): void {
    assertConnected();
    const { gate, sessionUris } = loadWriteGate(this.stateDir);
    if (!gate.enabled) {
      throw new ToolRefusal("gate-disabled", "WRITE tier disabled: .write-enabled flag absent (or the .read-only latch is set) — serve-mcp never raises gate files; the operator enables writes out of band");
    }
    if (sessionUri !== null && !sessionUris.has(sessionUri)) {
      throw new ToolRefusal("not-allowlisted", `session not in .write-sessions allowlist: ${sessionUri}`);
    }
  }

  /** Verify a presented ticket (no consumption). Throws ToolRefusal
   *  carrying the ticket layer's stated reason. */
  verifyPresented(ticket: string, domain: string, preimage: string, what: string): void {
    try { verifyTicket(this.stateDir, ticket, domain, preimage, { what }); }
    catch (e) { throw asRefusal(e); }
  }

  consumePresented(ticket: string): void {
    try { consumeTicket(this.stateDir, ticket); }
    catch (e) { throw asRefusal(e); }
  }

  /** Verify + consume the primary ticket and, when present/required,
   *  the host-bound confirm — in CLI order: confirm verified first,
   *  primary verified, confirm re-checked unspent, primary consumed,
   *  confirm consumed. A refusal burns neither ticket. */
  presentTickets(o: {
    ticket: string; domain: string; preimage: string; what: string;
    confirmTicket?: string; hostBound?: HostBound; hostScope: string;
  }): void {
    try {
      if (o.hostBound) {
        checkHostBoundTicket({
          command: o.hostBound.command,
          policy: this.policyActive ? ({} as never) : null,
          confirm: o.confirmTicket,
          dryRun: false,
          verify: (c) => verifyTicket(this.stateDir, c, "host-bound", hostBoundPreimage(o.hostScope, o.hostBound as HostBound), { what: "host-bound ticket" }),
        });
      } else if (o.confirmTicket !== undefined) {
        throw new ToolRefusal("usage", "confirmTicket is not applicable to this tool (no host-bound confirm in its ticket shape)");
      }
      verifyTicket(this.stateDir, o.ticket, o.domain, o.preimage, { what: o.what });
      if (o.confirmTicket !== undefined && isTicketConsumed(this.stateDir, o.confirmTicket)) {
        throw new ToolRefusal("sha-mismatch", "host-bound ticket: ticket already used — tickets are single-use; re-mint with --dry-run — aborting before the primary ticket is consumed, nothing sent");
      }
      consumeTicket(this.stateDir, o.ticket);
      if (o.confirmTicket !== undefined) consumeTicket(this.stateDir, o.confirmTicket);
    } catch (e) { throw asRefusal(e); }
  }

  /** Open the exact gate window for one dispatch, run fn, always
   *  close. The window is the whole authorization the transport
   *  sees: exact channels and/or exact resource URIs, nothing else. */
  async withGateWindow<T>(hostName: string, channels: string[], resourceUris: string[], fn: () => Promise<T>): Promise<T> {
    const slot = this.slot(hostName);
    slot.gate.enabled = true;
    slot.gate.channels = new Set(channels);
    slot.gate.resourceUris = new Set(resourceUris);
    try { return await fn(); }
    finally {
      slot.gate.enabled = false;
      slot.gate.channels.clear();
      slot.gate.resourceUris?.clear();
    }
  }
}

/** Map any thrown value to a ToolRefusal preserving the CLI error
 *  class and the host's stated reason (host-refused + rpcCode
 *  survive; see classifyError). */
export function asRefusal(e: unknown): ToolRefusal {
  if (e instanceof ToolRefusal) return e;
  if (e instanceof DisconnectedError) return new ToolRefusal("disconnected", e.message);
  const c = classifyError(e);
  const extra: Record<string, unknown> = { ...(c.extra ?? {}) };
  if (e instanceof RpcError && extra.rpcCode === undefined) extra.rpcCode = e.code;
  return new ToolRefusal(c.code, c.jsonMessage ?? c.message, extra);
}

/** Outcome class for the action log: refusals vs errors, mirroring
 *  the CLI dispatcher's rule. */
export function outcomeOf(e: unknown, stage: string): "refused" | "error" {
  if (e instanceof RpcError) return "refused";
  if (stage !== "pre") return "error";
  const c = classifyError(e);
  return ["usage", "disconnected", "gate-disabled", "not-allowlisted", "sha-mismatch", "title-mismatch", "host-refused", "gate-open"].includes(c.code)
    ? "refused" : "error";
}
