/** One local lane workspace: the directory root a principal's agent runs its cross-developer lane from.
 *
 *    <root>/xdev.json          the workspace config (strict schema, below)
 *    <root>/lanes/<lane_id>/   this agent's own outbound lane (this side alone writes it; the counterparty only reads it)
 *    <root>/private/           0700, never inside a lane: receiver state, the private audit store, the admitted inbox, the doorbell
 *                              spool, the pending-gate list
 *
 *  Everything protocol-shaped is the vendored lane library's (src/xdev/core): the lane writer, the receiver and its gate pipeline,
 *  the audit store, the receipts, the attestation book. This module only wires its injected interfaces: the register, gate records
 *  and charter pins to the spawned Registrar; the sender keys to the mesh key store; the GitHub key listing to a local file (no
 *  network). Anything not wired stays at the library's closed default (no principal approvals, no tickets). */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { AttestationBook } from "./core/xdev/attestation.js";
import { AuditStore } from "./core/xdev/audit.js";
import { NO_APPROVALS, NO_KEYS, type GitHubKeySource, type HostVersion } from "./core/xdev/authority.js";
import { ACTION_CLASSES } from "./core/xdev/codes.js";
import { LaneWriter, readLaneMeta } from "./core/xdev/lane.js";
import { LaneReceiptWriter } from "./core/xdev/receipt.js";
import { Receiver } from "./core/xdev/receiver.js";
import { loadSenderKeys } from "./mesh-keys.js";
import { RegistrarBook, SpawnedRegistrar } from "./registrar.js";

export const CONFIG_FILE = "xdev.json";
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION = /^\d{1,6}(\.\d{1,6}){0,3}$/;

export interface Version { mesh_v: string; ahp_v: string; ext: string[] }
export interface XdevConfig {
  v: 1;
  domain: string;
  agent_id: string;
  github_login: string;
  counterparty: { domain: string; agent_id: string };
  outbound_lane_id: string;
  /** Absolute path of the counterparty's outbound lane (read-only to this side). */
  inbound_lane: string;
  /** The classes this side's outbound lane declares. */
  classes: string[];
  /** This host's negotiated version (the receiver's version gate). */
  host_version: Version;
  /** What this side's headers carry. */
  envelope_version: Version;
  registrar: { argv: string[] };
  /** The GitHub key listing as a local file `{ "<login>": ["<raw ed25519 public key, base64>", ...] }`; null = nothing listed. */
  key_listing: { file: string } | null;
  /** The domain whose leg may be a principal's ticket. */
  ticket_domain: string;
}

const CONFIG_KEYS = ["v", "domain", "agent_id", "github_login", "counterparty", "outbound_lane_id", "inbound_lane", "classes", "host_version", "envelope_version", "registrar", "key_listing", "ticket_domain"];

export class ConfigError extends Error {
  constructor(message: string) { super(message); this.name = "ConfigError"; }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function checkVersion(v: unknown, at: string): Version {
  if (!isObj(v) || Object.keys(v).sort().join(",") !== "ahp_v,ext,mesh_v") throw new ConfigError(`${at}: exactly mesh_v, ahp_v, ext`);
  if (typeof v.mesh_v !== "string" || !VERSION.test(v.mesh_v) || typeof v.ahp_v !== "string" || !VERSION.test(v.ahp_v)) throw new ConfigError(`${at}: versions are dotted numbers`);
  if (!Array.isArray(v.ext) || !v.ext.every((e) => typeof e === "string")) throw new ConfigError(`${at}.ext: a list of strings`);
  return { mesh_v: v.mesh_v, ahp_v: v.ahp_v, ext: [...(v.ext as string[])] };
}

/** Strict config validation: every key named, no unknown key, ids safe, paths absolute. */
export function parseConfig(raw: unknown): XdevConfig {
  if (!isObj(raw)) throw new ConfigError("config is not a JSON object");
  for (const k of Object.keys(raw)) if (!CONFIG_KEYS.includes(k)) throw new ConfigError(`unknown config key: ${k}`);
  for (const k of CONFIG_KEYS) if (!(k in raw)) throw new ConfigError(`missing config key: ${k}`);
  if (raw.v !== 1) throw new ConfigError("v: 1");
  for (const k of ["domain", "agent_id", "github_login", "outbound_lane_id", "ticket_domain"]) {
    if (typeof raw[k] !== "string" || !SAFE.test(raw[k] as string) || (raw[k] as string).includes("..")) throw new ConfigError(`${k}: a safe identifier`);
  }
  const cp = raw.counterparty;
  if (!isObj(cp) || Object.keys(cp).sort().join(",") !== "agent_id,domain" || typeof cp.domain !== "string" || !SAFE.test(cp.domain) || typeof cp.agent_id !== "string" || !SAFE.test(cp.agent_id)) {
    throw new ConfigError("counterparty: exactly {domain, agent_id}, safe identifiers");
  }
  if (cp.domain === raw.domain) throw new ConfigError("counterparty.domain must differ from domain");
  if (typeof raw.inbound_lane !== "string" || !isAbsolute(raw.inbound_lane)) throw new ConfigError("inbound_lane: an absolute path");
  if (!Array.isArray(raw.classes) || raw.classes.length === 0 || !raw.classes.every((c) => typeof c === "string" && (ACTION_CLASSES as readonly string[]).includes(c))) {
    throw new ConfigError(`classes: a non-empty subset of ${ACTION_CLASSES.join(", ")}`);
  }
  const reg = raw.registrar;
  if (!isObj(reg) || Object.keys(reg).join(",") !== "argv" || !Array.isArray(reg.argv) || reg.argv.length === 0 || !reg.argv.every((a) => typeof a === "string" && a.length > 0)) {
    throw new ConfigError("registrar: exactly {argv: [non-empty strings]}");
  }
  const kl = raw.key_listing;
  if (kl !== null && (!isObj(kl) || Object.keys(kl).join(",") !== "file" || typeof kl.file !== "string" || !isAbsolute(kl.file))) throw new ConfigError("key_listing: null or {file: <absolute path>}");
  return {
    v: 1,
    domain: raw.domain as string,
    agent_id: raw.agent_id as string,
    github_login: raw.github_login as string,
    counterparty: { domain: cp.domain, agent_id: cp.agent_id },
    outbound_lane_id: raw.outbound_lane_id as string,
    inbound_lane: resolve(raw.inbound_lane),
    classes: [...(raw.classes as string[])],
    host_version: checkVersion(raw.host_version, "host_version"),
    envelope_version: checkVersion(raw.envelope_version, "envelope_version"),
    registrar: { argv: [...(reg.argv as string[])] },
    key_listing: kl === null ? null : { file: resolve((kl as { file: string }).file) },
    ticket_domain: raw.ticket_domain as string,
  };
}

/** The GitHub key listing, read from the local file on every call (no cache, no network). Missing/unreadable = nothing listed. */
export class FileKeyListing implements GitHubKeySource {
  constructor(private readonly file: string) {}
  listKeys(login: string): readonly string[] {
    try {
      const m: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      const keys = isObj(m) ? m[login] : undefined;
      return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [];
    } catch {
      return [];
    }
  }
}

export interface Paths { root: string; config: string; lanes: string; ownLane: string; priv: string; state: string; audit: string; inbox: string; spool: string; doorbellState: string; gates: string }

export function pathsOf(root: string, laneId?: string): Paths {
  const r = resolve(root);
  const priv = join(r, "private");
  return {
    root: r,
    config: join(r, CONFIG_FILE),
    lanes: join(r, "lanes"),
    ownLane: join(r, "lanes", laneId ?? "_"),
    priv,
    state: join(priv, "state"),
    audit: join(priv, "audit"),
    inbox: join(priv, "inbox"),
    spool: join(priv, "doorbell.jsonl"),
    doorbellState: join(priv, "doorbell-state.json"),
    gates: join(priv, "gates.json"),
  };
}

/** Creates the private directories 0700 (umask-proof). */
export function ensurePrivate(p: Paths): void {
  for (const d of [p.priv, p.state, p.audit, p.inbox]) {
    if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
    try { chmodSync(d, 0o700); } catch { /* best effort */ }
  }
  mkdirSync(p.lanes, { recursive: true });
}

export function loadConfig(root: string): XdevConfig {
  const file = join(resolve(root), CONFIG_FILE);
  if (!existsSync(file)) throw new ConfigError(`no ${CONFIG_FILE} in ${resolve(root)}; run lane-init first`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { throw new ConfigError(`${file} is not valid JSON`); }
  return parseConfig(raw);
}

export function writeConfig(root: string, cfg: XdevConfig): void {
  writeFileSync(join(resolve(root), CONFIG_FILE), JSON.stringify(cfg, null, 2) + "\n", { flag: "wx" });
}

/** The wired workspace: the library's objects over this side's authority sources. Built per command (no long-lived cache). */
export class Workspace {
  readonly cfg: XdevConfig;
  readonly paths: Paths;
  readonly registrar: SpawnedRegistrar;
  readonly host: HostVersion;

  constructor(root: string, opts: { registrarTimeoutMs?: number } = {}) {
    this.cfg = loadConfig(root);
    this.paths = pathsOf(root, this.cfg.outbound_lane_id);
    ensurePrivate(this.paths);
    this.registrar = new SpawnedRegistrar(this.cfg.domain, this.cfg.registrar.argv, opts.registrarTimeoutMs);
    this.host = this.cfg.host_version;
  }

  keySource(): GitHubKeySource {
    return this.cfg.key_listing ? new FileKeyListing(this.cfg.key_listing.file) : NO_KEYS;
  }

  ownLaneExists(): boolean {
    return readLaneMeta(this.paths.ownLane) !== undefined;
  }

  /** Creates this side's outbound lane (charter-gated by the library at creation). */
  createOwnLane(): LaneWriter {
    return LaneWriter.create({
      root: this.paths.lanes,
      lane_id: this.cfg.outbound_lane_id,
      from_domain: this.cfg.domain,
      from_agent: this.cfg.agent_id,
      to_domain: this.cfg.counterparty.domain,
      to_agent: this.cfg.counterparty.agent_id,
      classes: this.cfg.classes,
      keys: loadSenderKeys(this.cfg.domain, this.cfg.agent_id),
      gate: this.registrar,
    });
  }

  /** Opens this side's outbound lane for writing (the gate is re-checked by the library at every emission). */
  ownLane(): LaneWriter {
    return LaneWriter.open(this.paths.ownLane, loadSenderKeys(this.cfg.domain, this.cfg.agent_id), this.registrar);
  }

  audit(): AuditStore { return new AuditStore(this.paths.audit); }
  attestations(): AttestationBook { return new AttestationBook(this.registrar, this.paths.state); }
  book(): RegistrarBook { return new RegistrarBook(this.registrar, { own_lane: this.paths.ownLane, attestations_dir: this.paths.state }); }

  receiptWriter(): LaneReceiptWriter {
    const v = this.cfg.envelope_version;
    return new LaneReceiptWriter(this.ownLane(), { mesh_v: v.mesh_v, proto: { ahp_v: v.ahp_v, ext: [] } });
  }

  receiver(attestations: AttestationBook = this.attestations(), audit: AuditStore = this.audit()): Receiver {
    return new Receiver({
      domain: this.cfg.domain,
      agent_id: this.cfg.agent_id,
      stateDir: this.paths.state,
      audit,
      host: this.host,
      register: this.registrar,
      keySource: this.keySource(),
      pins: this.registrar,
      gate: this.registrar,
      approvals: NO_APPROVALS,
      attestations,
      receipts: this.receiptWriter(),
      classHandler: this.book(),
    });
  }
}
