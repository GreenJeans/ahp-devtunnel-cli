/** Customization catalogue: flatten, merge, and toggle the
 *  customization tree a host serves (protocol `SessionState.customizations`
 *  and `AgentInfo.customizations`).
 *
 *  Shape (protocol 1.1.0): the top level holds containers (plugin,
 *  directory) and bare MCP servers; every other type (agent, skill,
 *  prompt, rule, hook, and MCP servers again) appears as a child of a
 *  container — or, for skills, of an MCP server. Enablement comes in two
 *  forms: plugin and MCP-server entries carry an explicit decision list
 *  (`enablement: [{kind: "global"|"workspace"|"session", enabled, …}]`,
 *  first decision decisive), and everything else carries a plain
 *  `enabled` flag (absent = enabled). A child's EFFECTIVE state is its
 *  container's effective state AND its own.
 *
 *  Merging follows the mobile client's picker: session entries win over
 *  agent-catalogue entries with the same id.
 *
 *  The toggle construction (used by src/toggle.ts): the protocol's
 *  `session/customizationToggled` REPLACES an entry's whole decision
 *  list, so the replacement is computed from the current list, never
 *  sent as a bare flip — a session-scoped decision is prepended (or an
 *  existing leading session decision is flipped in place), leaving any
 *  global/workspace decisions underneath untouched. For entries whose
 *  state is a plain flag, the replacement is the single session
 *  decision; the host's reducer derives the flag from its first entry. */

/** One enablement decision, as the protocol carries it. */
export interface EnablementDecision {
  kind: "global" | "workspace" | "session";
  enabled: boolean;
  uri?: string;
  [k: string]: unknown;
}

export interface CustRow {
  /** Session-unique opaque id — the id every targeting action takes.
   *  For entries a host serves without an `id` (the VS Code host's
   *  plugins), this is the entry's `uri`, its only identity there. */
  id: string;
  type: string;
  name: string;
  uri: string;
  container: boolean;
  depth: number;
  parentId: string | null;
  /** The entry's own on/off, before container inheritance. */
  ownEnabled: boolean;
  /** Container chain applied: what the user actually gets. */
  effectiveEnabled: boolean;
  /** Explicit decision list (plugin / MCP-server entries), when present. */
  enablement?: EnablementDecision[];
  /** Container load state kind (loading|loaded|degraded|error), when reported. */
  load?: string;
  description?: string;
}

const CONTAINER_TYPES = new Set(["plugin", "directory"]);
const DECISION_TYPES = new Set(["plugin", "mcpServer"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** An entry's own on/off: decision-list entries read their first
 *  decision (absent list = enabled); flag entries read `enabled`
 *  (absent = enabled). Mirrors the host reducer's derivation. */
export function ownEnabledOf(entry: Record<string, unknown>): boolean {
  if (DECISION_TYPES.has(String(entry.type))) {
    const list = entry.enablement;
    if (Array.isArray(list) && list.length && isObj(list[0]) && typeof list[0].enabled === "boolean") return list[0].enabled;
    return true;
  }
  return entry.enabled !== false;
}

function rowOf(entry: Record<string, unknown>, depth: number, parentId: string | null, parentEffective: boolean): CustRow {
  const own = ownEnabledOf(entry);
  const type = String(entry.type ?? "");
  const enablement = DECISION_TYPES.has(type) && Array.isArray(entry.enablement)
    ? (entry.enablement as EnablementDecision[])
    : undefined;
  const load = isObj(entry.load) && typeof entry.load.kind === "string" ? entry.load.kind : undefined;
  return {
    id: String(entry.id ?? ""), type,
    name: typeof entry.name === "string" ? entry.name : "",
    uri: typeof entry.uri === "string" ? entry.uri : "",
    container: CONTAINER_TYPES.has(type) || (type === "mcpServer" && Array.isArray(entry.children)),
    depth, parentId,
    ownEnabled: own,
    effectiveEnabled: parentEffective && own,
    ...(enablement ? { enablement } : {}),
    ...(load ? { load } : {}),
    ...(typeof entry.description === "string" ? { description: entry.description } : {}),
  };
}

/** Flatten a customization list into rows, parents before children,
 *  with effective enablement resolved down the tree. Malformed entries
 *  (no identity/type) are skipped — the catalogue is host data, not
 *  ours. An entry's identity is its `id` when it carries one, else its
 *  `uri`: the VS Code host keys plugin entries by uri alone (no `id`
 *  field — diagnosed live), and dropping those entries
 *  made a fully synced plugin invisible to every read-back built on
 *  this flatten, publish's included. */
export function flattenCustomizations(list: readonly unknown[] | undefined): CustRow[] {
  const out: CustRow[] = [];
  const walk = (entries: readonly unknown[], depth: number, parentId: string | null, parentEffective: boolean): void => {
    for (const e of entries) {
      if (!isObj(e) || typeof e.type !== "string") continue;
      const id = typeof e.id === "string" ? e.id : typeof e.uri === "string" ? e.uri : null;
      if (id === null) continue;
      const row = rowOf({ ...e, id }, depth, parentId, parentEffective);
      out.push(row);
      if (Array.isArray(e.children)) walk(e.children, depth + 1, row.id, row.effectiveEnabled);
    }
  };
  walk(list ?? [], 0, null, true);
  return out;
}

/** Merge two flattened catalogues by id: rows from `wins` replace
 *  same-id rows from `base`; order is the winner's order first, then
 *  base-only rows in their own order. (The mobile client's picker rule:
 *  session wins over the agent catalogue.) */
export function mergeCustomizations(base: CustRow[], wins: CustRow[]): CustRow[] {
  const winIds = new Set(wins.map((r) => r.id));
  return [...wins, ...base.filter((r) => !winIds.has(r.id))];
}

/** Merge several agents' catalogues into one: first agent wins on an
 *  id collision (ids are host-minted per agent surface). */
export function mergeAgentCatalogues(catalogues: readonly (readonly unknown[] | undefined)[]): CustRow[] {
  const seen = new Set<string>();
  const out: CustRow[] = [];
  for (const c of catalogues) {
    for (const r of flattenCustomizations(c)) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
  }
  return out;
}

export function findCustomization(rows: readonly CustRow[], id: string): CustRow | undefined {
  return rows.find((r) => r.id === id);
}

/** The replacement decision list for toggling `row` to `target`:
 *  computed from the entry's current list (see the header). Decision-list
 *  entries keep their existing decisions under a leading session
 *  decision; flag entries get the single session decision the reducer
 *  derives their flag from. */
export function toggledEnablement(row: CustRow, target: boolean): EnablementDecision[] {
  const sessionDecision: EnablementDecision = { kind: "session", enabled: target };
  const existing = row.enablement;
  if (!existing) return [sessionDecision];
  if (existing.length && existing[0].kind === "session") {
    return [{ ...existing[0], enabled: target }, ...existing.slice(1)] as EnablementDecision[];
  }
  return [sessionDecision, ...existing];
}

/** One human line per row: container/leaf, type, id, on/off, and a
 *  one-line description clipped to 120 chars. Children indent by depth. */
export function formatCustRow(r: CustRow): string {
  const desc = r.description ? ` — ${r.description.replace(/\s+/g, " ").slice(0, 120)}` : "";
  const load = r.load ? ` load=${r.load}` : "";
  return `${"  ".repeat(r.depth)}${r.container ? "container" : "leaf"} ${r.type} ${r.id} ${r.effectiveEnabled ? "on" : "off"}${r.effectiveEnabled !== r.ownEnabled ? " (own: " + (r.ownEnabled ? "on" : "off") + ")" : ""}${load} ${r.name}${desc}`;
}
