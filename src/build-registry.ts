/** Spawn-side build registration (stall-prevention design item 1,
 *  2026-12-10). A spawn spec may carry an optional `build` block:
 *
 *    { name, room, artifact, doneCondition, expectedMin?, ahpdHost?, label? }
 *
 *  When present, `spawn` / `spawn-send` validate it before any gate file
 *  or socket, check the artifact path family against the derived host,
 *  and — in the same action that creates the session — write the build
 *  record into the builds registry (`<AHP_BUILDS_DIR or
 *  ~/workspace/builds>/<name>.json`) in the schema the registry's own
 *  register script writes (registry lane REGISTRY_LANE). With no block, the spawn is recorded in the CLI's own spawn
 *  ledger (`.spawn-ledger.jsonl` in the state dir) as `build: null` — a
 *  positive fact, not an absence. Every spawn, with or without a block,
 *  gets a ledger line.
 *
 *  Host label (`ahpd_host`) precedence: `build.ahpdHost` → the host
 *  declared for the target in the target policy (see src/envelope.ts)
 *  → the Dev Tunnel name when connected via a tunnel → the local host
 *  label (`AHP_CLI_HOST_LABEL`, else the first line of `.host-label`
 *  in the state dir, else `os.hostname()`). The source is stamped on
 *  the record (`ahpd_host_source`). An unrecognized label is not an
 *  error — the build watch owns label → probe mapping.
 *
 *  Host class (artifact-family rule): a label's spelling never decides
 *  its class. The class comes from a declaration — the target policy's
 *  per-target host map (label → class), or, for a daemon on this
 *  machine (a loopback direct target), the local OS. The legacy name
 *  rule (exactly `mac` or a `-mac` suffix → mac, else linux) survives
 *  only where no declaration regime is in force at all (no target
 *  policy) — see `hostClassOf`. Mac-class → the artifact must start
 *  with `/Users/`; Linux-class → it must not. */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { CliError } from "./json-output.js";
import { STATE_FILE_MODE } from "./state-dir.js";

/** The registry's lane value for daemon-orchestrated builds (schema
 *  literal, fixed by the registry — the one place it is spelled). */
export const REGISTRY_LANE = "ahpd";
export const BUILDS_DIR_ENV = "AHP_BUILDS_DIR";
export const HOST_LABEL_ENV = "AHP_CLI_HOST_LABEL";
/** State-dir config file holding the local host label (first line). */
export const HOST_LABEL_FILE = ".host-label";
/** State-dir JSONL ledger: one line per created session. */
export const SPAWN_LEDGER_FILE = ".spawn-ledger.jsonl";
/** Stamped when the block omits expectedMin (registry `estimated: false`). */
export const DEFAULT_EXPECTED_MIN = 60;
/** The explicit "deliberately unconditioned" doneCondition literal. */
export const DONE_CONDITION_NONE = "none";

export interface BuildBlock {
  name: string;
  room: string;
  artifact: string;
  doneCondition: string;
  expectedMin?: number;
  ahpdHost?: string;
  label?: string;
}

const BUILD_KEYS = new Set(["name", "room", "artifact", "doneCondition", "expectedMin", "ahpdHost", "label"]);
/** Registry file names: no separators, no leading dot, no `..`. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Shape-check a spec's `build` value. `bad(what)` builds the usage error
 *  (the caller's wording: "— aborting, nothing created, …"). Returns
 *  undefined when the spec has no block. Unknown keys are refused so a
 *  typo (`done_condition`) can't silently drop the claim. */
export function parseBuildBlock(raw: unknown, bad: (what: string) => CliError): BuildBlock | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad(`spec "build" must be a JSON object`);
  const b = raw as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!BUILD_KEYS.has(k)) throw bad(`spec "build" has unknown key "${k}" (allowed: ${[...BUILD_KEYS].join(", ")})`);
  if (!nonEmpty(b.name) || !NAME_RE.test(b.name) || b.name.includes("..")) throw bad(`spec "build.name" must be a non-empty registry name ([A-Za-z0-9._-], no leading dot, no "..")`);
  if (!nonEmpty(b.room)) throw bad(`spec "build.room" must be a non-empty string`);
  if (!nonEmpty(b.artifact) || !isAbsolute(b.artifact)) throw bad(`spec "build.artifact" must be a non-empty absolute path`);
  if (!nonEmpty(b.doneCondition)) throw bad(`spec "build.doneCondition" is required with a build block: a verifiable condition, or the explicit literal "${DONE_CONDITION_NONE}"`);
  // A case-variant ("None", "NONE") would be stored as a verifiable
  // condition no watcher can ever satisfy — refuse it at parse time and
  // name the exact literal instead.
  if (b.doneCondition.trim().toLowerCase() === DONE_CONDITION_NONE && b.doneCondition.trim() !== DONE_CONDITION_NONE) throw bad(`spec "build.doneCondition" "${b.doneCondition}" is a case-variant of the unconditioned literal — write exactly "${DONE_CONDITION_NONE}" for a deliberately unconditioned build, or a verifiable condition`);
  if (b.expectedMin !== undefined && !(typeof b.expectedMin === "number" && Number.isInteger(b.expectedMin) && b.expectedMin > 0)) throw bad(`spec "build.expectedMin" must be a positive integer (minutes)`);
  if (b.ahpdHost !== undefined && !nonEmpty(b.ahpdHost)) throw bad(`spec "build.ahpdHost" must be a non-empty string`);
  if (b.label !== undefined && typeof b.label !== "string") throw bad(`spec "build.label" must be a string`);
  const block = b as unknown as BuildBlock;
  // An empty label is no label: the record falls back to the build name.
  if (block.label !== undefined && !nonEmpty(block.label)) block.label = undefined;
  return block;
}

export type HostSource = "override" | "policy" | "tunnel" | "env" | "config" | "hostname";
export interface DerivedHost {
  label: string;
  source: HostSource;
  /** The host class a rule resolved alongside the label (a policy
   *  declaration, or the local OS for a loopback target). Absent when
   *  only the label was derived — `hostClassOf` is the fallback. */
  cls?: HostClass;
}

/** The CLI's local host label: env → state-dir `.host-label` → hostname. */
export function localHostLabel(stateDirPath: string | undefined, env: NodeJS.ProcessEnv = process.env): DerivedHost {
  const fromEnv = env[HOST_LABEL_ENV]?.trim();
  if (fromEnv) return { label: fromEnv, source: "env" };
  if (stateDirPath) {
    try {
      const line = readFileSync(join(stateDirPath, HOST_LABEL_FILE), "utf8").split("\n")[0]?.trim();
      if (line) return { label: line, source: "config" };
    } catch { /* absent/unreadable config: fall through to hostname */ }
  }
  return { label: hostname(), source: "hostname" };
}

/** ahpd_host derivation in precedence order (see module doc). */
export function deriveAhpdHost(o: { override?: string; tunnelName?: string; stateDir?: string; env?: NodeJS.ProcessEnv }): DerivedHost {
  if (o.override) return { label: o.override, source: "override" };
  if (o.tunnelName) return { label: o.tunnelName, source: "tunnel" };
  return localHostLabel(o.stateDir, o.env);
}

export type HostClass = "mac" | "linux";

/** A label's host class. With a declared map (the target policy's
 *  label → class declarations), the map is authoritative: a label it
 *  does not declare has NO class (undefined) — its spelling is never
 *  guessed at. With no map at all, the legacy name rule applies
 *  (exactly `mac` or a `-mac` suffix → mac, else linux): the posture
 *  for runs with no declaration regime in force. */
export function hostClassOf(label: string): HostClass;
export function hostClassOf(label: string, declared: ReadonlyMap<string, HostClass>): HostClass | undefined;
export function hostClassOf(label: string, declared?: ReadonlyMap<string, HostClass>): HostClass | undefined {
  const l = label.trim().toLowerCase();
  if (declared) return declared.get(l);
  return l === "mac" || l.endsWith("-mac") ? "mac" : "linux";
}

/** The local machine's host class, from the OS itself: a daemon on
 *  this machine (a loopback direct target) is mac-class exactly when
 *  this machine runs macOS. */
export function localOsClass(platform: NodeJS.Platform = process.platform): HostClass {
  return platform === "darwin" ? "mac" : "linux";
}

/** Artifact-path family check. Throws a usage error naming the artifact
 *  and the host class; callers run it before any session is created.
 *  The class is the one resolved with the host (`cls`), else looked up
 *  in the declared map when one is given, else the no-map name rule.
 *  A label with no class under a declared map fails loud — the family
 *  is never guessed from the label's spelling. */
export function assertArtifactFamily(artifact: string, host: DerivedHost, declared?: ReadonlyMap<string, HostClass>): void {
  const cls = host.cls ?? (declared ? hostClassOf(host.label, declared) : hostClassOf(host.label));
  if (cls === undefined) throw new CliError("usage", `build artifact ${artifact}: host "${host.label}" (${host.source}) has no declared host class — declare the host for its target in the target policy (.target-policy.json) so the artifact family can be checked; aborting, nothing created`);
  const macPath = artifact.startsWith("/Users/");
  if (cls === "mac" && !macPath) throw new CliError("usage", `build artifact ${artifact} is not a Mac path (/Users/…) but host "${host.label}" (${host.source}) is mac-class — the watch could never observe it; aborting, nothing created`);
  if (cls === "linux" && macPath) throw new CliError("usage", `build artifact ${artifact} is a Mac path (/Users/…) but host "${host.label}" (${host.source}) is linux-class — the watch could never observe it; aborting, nothing created (set build.ahpdHost if this host is a Mac)`);
}

export function buildsDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return env[BUILDS_DIR_ENV] || join(home, "workspace", "builds");
}
export const recordPathOf = (dir: string, name: string): string => join(dir, `${name}.json`);

/** Refuse a spawn whose registry entry already exists in `running` state
 *  (build-register.sh's no---force rule). Unreadable/absent = free.
 *  Runs before any session is created. */
export function assertNameFree(dir: string, name: string): void {
  const p = recordPathOf(dir, name);
  let state: unknown;
  try { state = (JSON.parse(readFileSync(p, "utf8")) as { state?: unknown }).state; } catch { return; }
  if (state === "running") throw new CliError("usage", `build "${name}" is already registered and running (${p}) — aborting, nothing created`);
}

/** Local ISO-8601 with offset, seconds precision (Python's
 *  `datetime.now().astimezone().isoformat(timespec="seconds")`). */
export function isoLocal(d: Date = new Date()): string {
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

/** The registry record, in the registry's daemon-lane schema, plus
 *  additive stamps: ahpd_host_source, ahpd_target (the connection actually
 *  made), unconditioned, registered_by. */
export function buildRecord(o: { build: BuildBlock; sessionUri: string; host: DerivedHost; target: string; command: string; now?: Date }): Record<string, unknown> {
  const now = isoLocal(o.now);
  const b = o.build;
  const estimated = b.expectedMin !== undefined;
  const unconditioned = b.doneCondition.trim() === DONE_CONDITION_NONE;
  return {
    name: b.name, lane: REGISTRY_LANE, room_chat_id: b.room, label: b.label ?? b.name,
    workdir: "", log: `${REGISTRY_LANE} session ${o.sessionUri} on ${o.host.label} (${o.target}); artifact ${b.artifact}`,
    session_name: b.name, state: "running", started_at: now,
    finished_at: null, exit_code: null, wrapper_pid: null,
    expected_min: b.expectedMin ?? DEFAULT_EXPECTED_MIN, estimated,
    last_progress_at: now, last_signal: "registered",
    reported: false, done_condition: unconditioned ? DONE_CONDITION_NONE : b.doneCondition, unconditioned, note: "",
    ahpd_session: o.sessionUri, artifact: b.artifact, ahpd_host: o.host.label,
    ahpd_host_source: o.host.source, ahpd_target: o.target,
    registered_by: `ahp-devtunnel-cli ${o.command}`,
  };
}

/** Write the record atomically (tmp + rename). Returns the path. */
export function writeBuildRecord(dir: string, record: Record<string, unknown>): string {
  mkdirSync(dir, { recursive: true });
  const p = recordPathOf(dir, String(record.name));
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record, null, 1) + "\n");
  renameSync(tmp, p);
  return p;
}

export interface LedgerEntry {
  sessionUri: string;
  build: { name: string; record: string } | null;
  host: string;
  hostSource: HostSource;
  target: string;
  command: string;
  spawnedAt: string;
}
/** Append one line to the state-dir spawn ledger (0600). Returns the path. */
export function appendSpawnLedger(stateDirPath: string, entry: LedgerEntry): string {
  const p = join(stateDirPath, SPAWN_LEDGER_FILE);
  const fresh = !existsSync(p);
  appendFileSync(p, JSON.stringify(entry) + "\n", { mode: STATE_FILE_MODE });
  if (fresh) { try { chmodSync(p, STATE_FILE_MODE); } catch { /* best effort */ } }
  return p;
}

/** Read the state-dir spawn ledger. Malformed lines are skipped and
 *  counted (an append torn by a crash must not hide every other spawn).
 *  An absent ledger is an empty one. */
export function readSpawnLedger(stateDirPath: string): { entries: LedgerEntry[]; malformed: number } {
  let text: string;
  try { text = readFileSync(join(stateDirPath, SPAWN_LEDGER_FILE), "utf8"); } catch { return { entries: [], malformed: 0 }; }
  const entries: LedgerEntry[] = []; let malformed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Partial<LedgerEntry>;
      if (typeof e?.sessionUri !== "string" || !e.sessionUri) { malformed++; continue; }
      entries.push(e as LedgerEntry);
    } catch { malformed++; }
  }
  return { entries, malformed };
}
