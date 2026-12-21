/** Spawn spec shape + parsing, shared by the CLI spawn verbs and
 *  serve-mcp's new_session tool (extracted H1 so the MCP tools do not
 *  import the CLI entry). */
import { parseBuildBlock, type BuildBlock } from "./build-registry.js";
import { CliError } from "./json-output.js";

/** Spawn spec file shape, shared by `spawn` and `spawn-send` (`agent` is
 *  read by `spawn-send` only). `config` is passed through verbatim to
 *  `createSession` (AHP `CreateSessionParams.config`): agent-specific
 *  session config values, e.g. `{autoApprove: "autoApprove"}`. No
 *  client-side schema check — the host decides what it accepts. It is
 *  covered by the spec ticket like every other spec field, so a
 *  tampered config aborts on ticket mismatch. */
export type SpawnSpec = { title?: string; provider?: string; workingDirectories?: string[]; agent?: string; config?: Record<string, unknown>; build?: BuildBlock };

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
 *  is a usage error rather than a host-side failure. */
export function parseSpawnSpec(specText: string, specFile: string): SpawnSpec {
  let raw: unknown;
  try { raw = JSON.parse(specText); } catch { throw new CliError("usage", `spec file is not valid JSON: ${specFile}`); }
  const bad = (what: string) => new CliError("usage", `${what}: ${specFile} — aborting, nothing created, no gate files touched`);
  if (!isPlainObject(raw)) throw bad("spec file must be a JSON object");
  if (raw.config !== undefined && !isPlainObject(raw.config)) throw bad(`spec "config" must be a JSON object`);
  if (raw.workingDirectories !== undefined && !(Array.isArray(raw.workingDirectories) && raw.workingDirectories.every((d) => typeof d === "string"))) throw bad(`spec "workingDirectories" must be an array of strings`);
  if (raw.title !== undefined && !(typeof raw.title === "string" && raw.title.trim() !== "" && raw.title.length <= 200)) throw bad(`spec "title" must be a non-empty string of at most 200 characters`);
  for (const k of ["provider", "agent"] as const) if (raw[k] !== undefined && typeof raw[k] !== "string") throw bad(`spec "${k}" must be a string`);
  parseBuildBlock(raw.build, bad);
  return raw as SpawnSpec;
}

