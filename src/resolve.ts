/** Spawn pre-flight (READ tier): resolve a spawn spec against the host
 *  WITHOUT creating a session — `resolveSessionConfig` returns the
 *  config schema in force for a provider/working-directory context
 *  plus the effective values (the caller's values echoed back with
 *  server-resolved defaults applied), and `sessionConfigCompletions`
 *  answers allowed values for a schema property marked `enumDynamic`.
 *
 *  Posture fence: pre-flight INFORMS the
 *  ticket; it never replaces the host's decision at create or the
 *  ticket's hash over the spec. A spec that resolves clean can still
 *  be refused at create, and the create path is unchanged — this verb
 *  creates nothing, dispatches nothing, and needs no gate.
 *
 *  The rendering's reason to exist is the 2026-12-18 failure class: a
 *  spawn spec with no provider silently inherited the host's default
 *  provider (then the folder-trust-broken antigravity lane) and three
 *  spawns failed the same way. So every value the HOST supplied that
 *  the spec did not — above all the provider — renders as its own
 *  visible line, never folded into a merged "effective config" the
 *  reader must diff against the spec by eye. Spec keys the host's
 *  schema does not know are named as such: those are the fields a
 *  create would reject or ignore, surfaced before the ticket is
 *  minted instead of after the spawn fails. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import type { ConfigPropertySchema, ResolveSessionConfigResult, SessionConfigValueItem } from "@microsoft/agent-host-protocol";

export interface ResolveInput {
  provider?: string;
  /** The prospective session's (first) working directory. */
  workingDirectory?: string;
  config?: Record<string, unknown>;
}

export async function resolveConfig(client: AhpClient, input: ResolveInput): Promise<ResolveSessionConfigResult> {
  return client.request("resolveSessionConfig", {
    channel: "ahp-root://",
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
    ...(input.config !== undefined ? { config: input.config } : {}),
  } as never) as Promise<ResolveSessionConfigResult>;
}

export async function fetchConfigCompletions(
  client: AhpClient,
  input: ResolveInput & { property: string; query?: string },
): Promise<SessionConfigValueItem[]> {
  const r = await client.request("sessionConfigCompletions", {
    channel: "ahp-root://",
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
    ...(input.config !== undefined ? { config: input.config } : {}),
    property: input.property,
    ...(input.query !== undefined ? { query: input.query } : {}),
  } as never) as { items: SessionConfigValueItem[] };
  return r.items ?? [];
}

export type ResolutionSource = "spec" | "host-default" | "schema-default" | "unresolved";

export interface ResolutionRow {
  key: string;
  title: string;
  type: string;
  required: boolean;
  readOnly: boolean;
  /** Where the effective value came from. `host-default` is the
   *  Dec-18 inheritance case: the host filled it in; the spec never
   *  named it. */
  source: ResolutionSource;
  /** The effective value (absent when unresolved). */
  value?: unknown;
  /** Static allowed values, when the schema carries them. */
  enum?: unknown[];
  /** Allowed values are dynamic — query sessionConfigCompletions. */
  enumDynamic?: boolean;
}

export interface Resolution {
  /** The provider story, stated plainly: the spec's own provider, or
   *  the fact that create would inherit the host's default — plus the
   *  host-resolved provider id when the host's values name one. */
  provider: { spec: string | null; hostResolved: string | null; inherited: boolean };
  rows: ResolutionRow[];
  /** Spec config keys the host's schema does not know: a create
   *  carrying them is rejected or ignored host-side. Named, never
   *  silently dropped from the rendering. */
  unknownSpecKeys: string[];
  /** Values the host returned that are neither schema properties nor
   *  spec keys (host-side extras, e.g. a resolved model). */
  hostExtras: { key: string; value: unknown }[];
}

/** Pure rendering of one resolve result against the spec that produced
 *  it. Exported for tests: the stubbed-host cases (clean resolve,
 *  rejected field, host-defaulted provider) pin here. */
export function renderResolution(input: ResolveInput, result: ResolveSessionConfigResult): Resolution {
  const specConfig = input.config ?? {};
  const props = result.schema?.properties ?? {};
  const values = result.values ?? {};
  const required = new Set(result.schema?.required ?? []);
  const rows: ResolutionRow[] = Object.entries(props).map(([key, p]: [string, ConfigPropertySchema]) => {
    const inSpec = Object.hasOwn(specConfig, key);
    const inValues = Object.hasOwn(values, key);
    const source: ResolutionSource = inSpec ? "spec" : inValues ? "host-default" : p.default !== undefined ? "schema-default" : "unresolved";
    return {
      key,
      title: p.title ?? key,
      type: p.type,
      required: required.has(key),
      readOnly: p.readOnly === true,
      source,
      ...(inValues ? { value: values[key] } : p.default !== undefined ? { value: p.default } : {}),
      ...(p.enum ? { enum: [...p.enum] } : {}),
      ...((p as { enumDynamic?: boolean }).enumDynamic ? { enumDynamic: true } : {}),
    };
  });
  const unknownSpecKeys = Object.keys(specConfig).filter((k) => !Object.hasOwn(props, k));
  const hostExtras = Object.entries(values)
    .filter(([k]) => !Object.hasOwn(props, k) && !Object.hasOwn(specConfig, k))
    .map(([key, value]) => ({ key, value }));
  const hostResolved = typeof values.provider === "string" ? values.provider : null;
  return {
    provider: { spec: input.provider ?? null, hostResolved, inherited: input.provider === undefined },
    rows,
    unknownSpecKeys,
    hostExtras,
  };
}

const fmtValue = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v) ?? "undefined");

/** Human lines for a resolution: the provider line first (the
 *  inheritance case must be impossible to skim past), then one line
 *  per property with its source, then the named unknowns. */
export function formatResolution(r: Resolution): string[] {
  const lines: string[] = [];
  if (r.provider.spec) lines.push(`provider: ${r.provider.spec} (from spec)`);
  else if (r.provider.hostResolved) lines.push(`provider: ${r.provider.hostResolved} (HOST DEFAULT — the spec names no provider; create inherits this)`);
  else lines.push("provider: (not in spec — create inherits the host's default provider; the host's resolve did not name it)");
  for (const row of r.rows) {
    const src = row.source === "spec" ? "spec" : row.source === "host-default" ? "HOST DEFAULT" : row.source === "schema-default" ? "schema default" : "unresolved";
    const val = row.value !== undefined ? ` = ${fmtValue(row.value)}` : "";
    const extra = `${row.required ? " required" : ""}${row.readOnly ? " read-only" : ""}${row.enum ? ` enum=${row.enum.map(fmtValue).join("|")}` : ""}${row.enumDynamic ? " enum=dynamic (see resolve --property)" : ""}`;
    lines.push(`  ${row.key} (${row.title}, ${row.type})${val} [${src}]${extra}`);
  }
  for (const e of r.hostExtras) lines.push(`  ${e.key} = ${fmtValue(e.value)} [host-supplied, not in schema]`);
  for (const k of r.unknownSpecKeys) lines.push(`  ${k}: NOT IN THE HOST'S SCHEMA — a create carrying it is rejected or ignored host-side`);
  return lines;
}
