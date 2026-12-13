// Two synthetic local lane domains for the lane-surface tests. SYNTHETIC ONLY: `.test` domains, invented agents and logins, every
// Registrar key derived from a fixed public seed, separate key stores (one AHP_DEVTUNNEL_HOME per domain) and separate register
// stores, nothing touches the network and no lane points at a remote. The fixture Registrar (fixtures/xdev-registrar.mjs) is spawned
// by the surface exactly as a real one would be.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { keyPairFromSeed } from "../src/xdev/core/xdev/keys.js";
import { laneInit, type InitResult } from "../src/xdev/verbs.js";
import { Workspace, type XdevConfig } from "../src/xdev/workspace.js";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const REGISTRAR = fileURLToPath(new URL("./fixtures/xdev-registrar.mjs", import.meta.url));
export const TSX = pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
export const CLI = join(ROOT, "src", "cli.ts");
export const VERSION = { mesh_v: "1.0", ahp_v: "0.3", ext: [] as string[] };
export const ACCEPT = { mesh_v_min: "1.0", ahp_v_min: "0.3", ext: [] as string[] };
export const ALL = ["presence", "notify", "propose", "leg"];
const DAY = 86_400_000;

export interface Side {
  name: "a" | "b";
  domain: string;
  agent: string;
  login: string;
  home: string;
  root: string;
  store: string;
  listing: string;
  regSeed: string;
  init?: InitResult;
}

export interface World { tmp: string; a: Side; b: Side; cleanup(): void }

const seed = (n: number): string => n.toString(16).padStart(2, "0").repeat(32);

function side(tmp: string, name: "a" | "b", regSeed: string): Side {
  const base = join(tmp, name);
  mkdirSync(base, { recursive: true });
  return {
    name, domain: `domain-${name}.test`, agent: `agent-${name}1`, login: `synthetic-dev-${name}`,
    home: join(base, "home"), root: join(base, "workspace"), store: join(base, "registrar"), listing: join(base, "key-listing.json"), regSeed,
  };
}

/** Runs `fn` with this side's key store selected (the CLI resolves its state dir per call). */
export function as<T>(s: Side, fn: () => T): T {
  const prev = process.env.AHP_DEVTUNNEL_HOME;
  process.env.AHP_DEVTUNNEL_HOME = s.home;
  try { return fn(); } finally { if (prev === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = prev; }
}
export async function asAsync<T>(s: Side, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.AHP_DEVTUNNEL_HOME;
  process.env.AHP_DEVTUNNEL_HOME = s.home;
  try { return await fn(); } finally { if (prev === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = prev; }
}

export function registrarArgv(s: Side): string[] { return [process.execPath, "--import", TSX, REGISTRAR, "--store", s.store]; }

export function configOf(me: Side, other: Side): XdevConfig {
  return {
    v: 1, domain: me.domain, agent_id: me.agent, github_login: me.login,
    counterparty: { domain: other.domain, agent_id: other.agent },
    outbound_lane_id: `lane-${me.name}1-to-${other.name}1`,
    inbound_lane: join(other.root, "lanes", `lane-${other.name}1-to-${me.name}1`),
    classes: ALL, host_version: VERSION, envelope_version: VERSION,
    registrar: { argv: registrarArgv(me) }, key_listing: { file: me.listing }, ticket_domain: me.domain,
  };
}

function endorsementOf(subject: Side, counterparty: Side, id: string, classes: string[]): Record<string, unknown> {
  const k = subject.init!.keys;
  return {
    endorsement_id: id, serial: 1, register_epoch: 1,
    subject: { agent_id: subject.agent, mesh_key_fpr: k.mesh.fpr, github_login: subject.login },
    subject_domain: subject.domain, counterparty: { domain: counterparty.domain, agent_id: counterparty.agent },
    action_classes: classes, accept_set: ACCEPT, granted_by: "ticket-synthetic", challenge_id: "challenge-synthetic",
    evidence: [{ kind: "github-key-read", login: subject.login, key_fprs: [k.github.fpr], read_at: new Date(Date.now() - DAY).toISOString() }],
    issued_at: new Date(Date.now() - DAY).toISOString(), expires_at: new Date(Date.now() + 30 * DAY).toISOString(), status: "active",
  };
}

function gateRecord(from: Side, to: Side, classes: string[]): Record<string, unknown> {
  return {
    charter_agreement: { agreement_id: "charter-agreement-synthetic", ticket_id: "ticket-synthetic-charter", recorded_at: new Date(Date.now() - DAY).toISOString() },
    endorsement: { endorsement_id: `gate-${from.name}-${to.name}`, subject_domain: from.domain, agent_id: from.agent, counterparty: { domain: to.domain, agent_id: to.agent }, action_classes: classes },
  };
}

export interface WorldOptions {
  /** Classes the counterparty's agent is endorsed for, as seen by each receiver (default all). */
  inboundClasses?: string[];
  /** Open the charter gate records (default true). */
  gate?: boolean;
  /** Pin the counterparty's Registrar key (default true; false keeps T3 denied). */
  pinCounterparty?: boolean;
}

/** Writes one side's Registrar store: its own (issuer-side) endorsement of its agent, its receiver-side endorsement of the counterparty's
 *  agent, the charter gate records, the pinned Registrar keys, and the book identity. */
export function writeStore(me: Side, other: Side, o: WorldOptions = {}): void {
  mkdirSync(me.store, { recursive: true });
  const mine = keyPairFromSeed(me.regSeed);
  const theirs = keyPairFromSeed(other.regSeed);
  writeFileSync(join(me.store, "registrar.json"), JSON.stringify({ domain: me.domain, agent_id: me.agent, counterparty_domain: other.domain, ticket_domain: me.domain, seed_hex: me.regSeed }));
  writeFileSync(join(me.store, "register.json"), JSON.stringify({
    epoch: 2,
    records: [endorsementOf(me, other, `end-${me.name}1-self`, ALL), endorsementOf(other, me, `end-${other.name}1-by-${me.name}`, o.inboundClasses ?? ALL)],
    bindings: [],
  }, null, 2));
  writeFileSync(join(me.store, "gate.json"), JSON.stringify({ exited: false, records: o.gate === false ? [] : [gateRecord(me, other, ALL), gateRecord(other, me, ALL)] }, null, 2));
  const pins: Record<string, unknown> = { [me.domain]: { publicKey: mine.publicKey, fpr: mine.fpr } };
  if (o.pinCounterparty !== false) pins[other.domain] = { publicKey: theirs.publicKey, fpr: theirs.fpr };
  writeFileSync(join(me.store, "pins.json"), JSON.stringify(pins, null, 2));
  writeFileSync(me.listing, JSON.stringify({ [me.login]: [me.init!.keys.github.publicKey], [other.login]: [other.init!.keys.github.publicKey] }));
}

/** Two initialised workspaces with Registrar stores written (lanes not yet opened). */
export function makeWorld(o: WorldOptions = {}): World {
  const tmp = mkdtempSync(join(tmpdir(), "xdev-lane-"));
  const a = side(tmp, "a", seed(0x51));
  const b = side(tmp, "b", seed(0x52));
  for (const [me, other] of [[a, b], [b, a]] as const) {
    const cfgFile = join(tmp, `${me.name}-config.json`);
    writeFileSync(cfgFile, JSON.stringify(configOf(me, other)));
    me.init = as(me, () => laneInit(me.root, readFileSync(cfgFile, "utf8")));
  }
  writeStore(a, b, o);
  writeStore(b, a, o);
  return { tmp, a, b, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

export const ws = (s: Side): Workspace => as(s, () => new Workspace(s.root));

/** Runs the real CLI binary for one side (its own key store). */
export function cli(s: Side, args: string[], extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string; json: any } {
  const r = spawnSync(process.execPath, ["--import", TSX, CLI, ...args], { encoding: "utf8", env: { ...process.env, AHP_DEVTUNNEL_HOME: s.home, ...extraEnv }, cwd: ROOT, timeout: 120_000 });
  let json: any;
  try { json = JSON.parse(r.stdout); } catch { json = undefined; }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

/** Runs a fixture Registrar verb for one side (the Registrar's own lane). */
export function registrar(s: Side, args: string[]): any {
  const [cmd, ...base] = registrarArgv(s);
  const r = spawnSync(cmd as string, [...base, ...args], { encoding: "utf8", cwd: ROOT });
  if (r.status !== 0) throw new Error(`registrar ${args.join(" ")}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
