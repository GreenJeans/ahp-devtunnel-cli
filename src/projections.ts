/** Read-side projections added to `read`, `enrich` and `watch`: per-turn
 *  token usage and the session's customization + MCP-server state.
 *
 *  Both are strict allowlists. Usage keeps `inputTokens`, `outputTokens`,
 *  `cacheReadTokens` and `model`; a cost is reported only when the host's
 *  `_meta` carries an amount together with an ISO 4217 currency code —
 *  unitless credit counts are never surfaced (they are not money).
 *  Customizations keep `id`, `name`, `type`, `enabled` and `status`
 *  (`state.kind` for MCP servers, `load.kind` for containers); `uri`,
 *  `channel`, `_meta`, auth-required details, error messages, enablement
 *  scopes and everything else are dropped. */

export interface UsageCost { amount: number; currency: string }
export interface TurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  model?: string;
  cost?: UsageCost;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const CURRENCY_RE = /^[A-Z]{3}$/;

/** A currency-qualified cost from usage `_meta`, or undefined. Accepts
 *  `{cost: {amount|value, currency}}` or flat `{cost|costAmount, currency}`
 *  where the currency is a three-letter code; anything else is ignored. */
function costFrom(meta: unknown): UsageCost | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const m = meta as Record<string, unknown>;
  const nested = m.cost && typeof m.cost === "object" ? (m.cost as Record<string, unknown>) : undefined;
  const amount = nested ? num(nested.amount) ?? num(nested.value) : num(m.cost) ?? num(m.costAmount);
  const currency = nested ? nested.currency : m.currency ?? m.costCurrency;
  if (amount === undefined || typeof currency !== "string" || !CURRENCY_RE.test(currency)) return undefined;
  return { amount, currency };
}

/** Project a turn's `usage` (protocol UsageInfo); undefined when absent or
 *  when nothing in the allowlist is present. */
export function projectUsage(usage: unknown): TurnUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const out: TurnUsage = {};
  const inT = num(u.inputTokens), outT = num(u.outputTokens), cache = num(u.cacheReadTokens);
  if (inT !== undefined) out.inputTokens = inT;
  if (outT !== undefined) out.outputTokens = outT;
  if (cache !== undefined) out.cacheReadTokens = cache;
  if (typeof u.model === "string" && u.model) out.model = u.model;
  const cost = costFrom(u._meta);
  if (cost) out.cost = cost;
  return Object.keys(out).length ? out : undefined;
}

export interface ContextEntry { id: string; name: string; type: string; enabled?: boolean; status?: string }
export interface SessionContextView { customizations: ContextEntry[]; mcpServers: ContextEntry[] }

const MAX_CONTEXT_ENTRIES = 200;

/** Effective enabled flag: a boolean `enabled`, else the most specific
 *  enablement decision (session, then workspace, then global). The
 *  enablement entries themselves (which carry workspace URIs) are dropped. */
function enabledOf(c: Record<string, unknown>): boolean | undefined {
  if (typeof c.enabled === "boolean") return c.enabled;
  if (!Array.isArray(c.enablement)) return undefined;
  for (const kind of ["session", "workspace", "global"]) {
    const e = (c.enablement as unknown[]).find((x) => (x as { kind?: unknown } | null)?.kind === kind) as { enabled?: unknown } | undefined;
    if (e && typeof e.enabled === "boolean") return e.enabled;
  }
  return undefined;
}

function statusOf(c: Record<string, unknown>): string | undefined {
  const holder = (c.type === "mcpServer" ? c.state : c.load) as { kind?: unknown } | undefined;
  return holder && typeof holder.kind === "string" ? holder.kind : undefined;
}

/** Flatten SessionState.customizations (top-level containers and MCP
 *  servers, then their children, depth-first) into the allowlisted view.
 *  MCP servers are listed under `mcpServers`, everything else under
 *  `customizations`. */
export function projectSessionContext(state: unknown): SessionContextView {
  const view: SessionContextView = { customizations: [], mcpServers: [] };
  const roots = (state as { customizations?: unknown } | null | undefined)?.customizations;
  let count = 0;
  const walk = (list: unknown, depth: number) => {
    if (!Array.isArray(list) || depth > 3) return;
    for (const item of list) {
      if (count >= MAX_CONTEXT_ENTRIES) return;
      if (!item || typeof item !== "object") continue;
      const c = item as Record<string, unknown>;
      if (typeof c.id !== "string" || typeof c.type !== "string") continue;
      const enabled = enabledOf(c), status = statusOf(c);
      const entry: ContextEntry = { id: c.id, name: typeof c.name === "string" ? c.name : c.id, type: c.type, ...(enabled !== undefined ? { enabled } : {}), ...(status !== undefined ? { status } : {}) };
      (c.type === "mcpServer" ? view.mcpServers : view.customizations).push(entry);
      count++;
      walk(c.children, depth + 1);
    }
  };
  walk(roots, 0);
  return view;
}
