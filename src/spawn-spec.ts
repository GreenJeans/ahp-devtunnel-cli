/** Spawn spec shape + parsing, shared by the CLI spawn verbs and
 *  serve-mcp's new_session tool (extracted H1 so the MCP tools do not
 *  import the CLI entry). */
import { parseBuildBlock, type BuildBlock } from "./build-registry.js";
import { CliError } from "./json-output.js";
import { fileUriToPath } from "./map-session.js";

/** Spawn spec file shape, shared by `spawn` and `spawn-send` (`agent` is
 *  read by `spawn-send` only). `config` is passed through verbatim to
 *  `createSession` (AHP `CreateSessionParams.config`): agent-specific
 *  session config values, e.g. `{autoApprove: "autoApprove"}`. No
 *  client-side schema check — the host decides what it accepts. It is
 *  covered by the spec ticket like every other spec field, so a
 *  tampered config aborts on ticket mismatch. */
export type SpawnSpec = { title?: string; provider?: string; workingDirectories?: string[]; agent?: string; config?: Record<string, unknown>; build?: BuildBlock };
/** The accepted top-level spec keys. The `satisfies` ties the list to
 *  SpawnSpec both ways: a field added to one and not the other does not
 *  compile. */
export const SPAWN_SPEC_KEYS: readonly string[] = Object.keys({ title: true, provider: true, workingDirectories: true, agent: true, config: true, build: true } satisfies Record<keyof SpawnSpec, true>);

/** Builds the `createSession` params for a spawn spec: channel, provider,
 *  working directories (omitted when empty), and `config` verbatim when
 *  the spec carries one (an empty object counts — explicit beats absent). */
export function buildCreateSessionParams(sessionUri: string, spec: SpawnSpec): { channel: string; provider?: string; workingDirectories?: string[]; config?: Record<string, unknown> } {
  return { channel: sessionUri, ...(spec.provider ? { provider: spec.provider } : {}), ...(spec.workingDirectories?.length ? { workingDirectories: spec.workingDirectories } : {}), ...(spec.config !== undefined ? { config: spec.config } : {}) };
}

/** The spawn's label: spec.title, else build.label, else build.name. */
export const labelOfSpec = (spec: SpawnSpec): string | undefined => spec.title ?? spec.build?.label ?? spec.build?.name;
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parses and shape-checks a spawn spec file's text. Runs after the ticket
 *  hash check and before any gate write or network I/O, so a malformed spec
 *  is a usage error rather than a host-side failure. An unknown top-level
 *  key is refused here, for every caller: nothing downstream reads it, so
 *  `cwd` or a singular `workingDirectory` would otherwise vanish silently
 *  and the session would start without its folder. */
export function parseSpawnSpec(specText: string, specFile: string): SpawnSpec {
  let raw: unknown;
  try { raw = JSON.parse(specText); } catch { throw new CliError("usage", `spec file is not valid JSON: ${specFile}`); }
  const bad = (what: string) => new CliError("usage", `${what}: ${specFile} — aborting, nothing created, no gate files touched`);
  if (!isPlainObject(raw)) throw bad("spec file must be a JSON object");
  const unknown = Object.keys(raw).filter((k) => !SPAWN_SPEC_KEYS.includes(k));
  if (unknown.length) throw bad(`spec has unknown top-level key${unknown.length === 1 ? "" : "s"} ${unknown.map((k) => JSON.stringify(k)).join(", ")} (accepted: ${SPAWN_SPEC_KEYS.join(", ")})`);
  if (raw.config !== undefined && !isPlainObject(raw.config)) throw bad(`spec "config" must be a JSON object`);
  if (raw.workingDirectories !== undefined && !(Array.isArray(raw.workingDirectories) && raw.workingDirectories.every((d) => typeof d === "string"))) throw bad(`spec "workingDirectories" must be an array of strings`);
  if (raw.title !== undefined && !(typeof raw.title === "string" && raw.title.trim() !== "" && raw.title.length <= 200)) throw bad(`spec "title" must be a non-empty string of at most 200 characters`);
  for (const k of ["provider", "agent"] as const) if (raw[k] !== undefined && typeof raw[k] !== "string") throw bad(`spec "${k}" must be a string`);
  parseBuildBlock(raw.build, bad);
  return raw as SpawnSpec;
}

/** One folder in comparable form: fileUriToPath, then the spellings of
 *  one folder that it leaves apart — a Windows drive path's drive-letter
 *  case and backslashes (a host may record `C:\x` as `file:///c%3A/x`), and a
 *  trailing slash. Nothing else is folded: other case differences and
 *  symlinks still compare as different folders. */
function folderKey(dir: string): string {
  let p = fileUriToPath(dir);
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(p)) p = p[0].toLowerCase() + p.slice(1).replace(/\\/g, "/");
  return p.replace(/(?<=[^/:])\/+$/, "");
}

/** Read-back after createSession: does the session's record carry the
 *  folders the spec asked for, in order? null when it does, or when the
 *  spec names none. Otherwise the facts for the caller's error, whose
 *  message names the created session so it can be archived, not
 *  left behind. */
export function workingDirectoriesMismatch(sessionUri: string, spec: SpawnSpec, record: { workingDirectories?: unknown }): { message: string; extra: Record<string, unknown> } | null {
  const requested = spec.workingDirectories ?? [];
  if (!requested.length) return null;
  const recorded = Array.isArray(record.workingDirectories) ? record.workingDirectories.filter((d): d is string => typeof d === "string") : [];
  if (requested.length === recorded.length && requested.every((d, i) => folderKey(d) === folderKey(recorded[i]))) return null;
  return {
    message: `session ${sessionUri} WAS CREATED but its record does not carry the spec's workingDirectories: requested ${JSON.stringify(requested)}, recorded ${recorded.length ? JSON.stringify(recorded) : "none"}.`,
    extra: { session: sessionUri, workingDirectories: { requested, recorded } },
  };
}
