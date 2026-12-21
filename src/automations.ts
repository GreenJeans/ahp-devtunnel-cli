/** Automations read half (READ tier): visibility into host-side work
 *  no client spawned. Hosts run automations on their own schedule —
 *  trigger definitions (what COULD fire) and the automation catalogue
 *  with its run history (what DID fire, and what session it made).
 *  Until this verb the CLI could not see either: a host could be
 *  doing scheduled work in the fleet's name with no client surface
 *  showing it.
 *
 *  Two reads, matching the protocol's two shapes:
 *  - `listAutomationTriggerDefinitions` is a plain request/response
 *    on the root channel (schedule triggers are protocol-defined and
 *    never appear in its result — the type says so).
 *  - The catalogue is channel state: subscribe `ahp-automations://`,
 *    reduce with the package's `automationReducer`. `fetchAutomationRuns`
 *    is a request whose RESPONSE IS AN EMPTY ACK — the older run page
 *    arrives as `automation/set` actions on the channel — so the runs
 *    read subscribes first, requests, then waits for the entry's run
 *    window to change (or a short settle deadline) before reading.
 *
 *  NO automation writes: create/update/remove and `runAutomation`
 *  stay outside the capability gate entirely (not refused-by-verb —
 *  absent from READ_METHODS' write side altogether). Whether host
 *  automations become a standing-job substrate is the surfaces
 *  row-10 question, owned by the 2026-12-27 revisit. */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { automationReducer, type AutomationEntry, type AutomationState, type AutomationTriggerDefinition } from "@microsoft/agent-host-protocol";
import { subscribeTracker, type ChannelTracker } from "./tracker.js";

export const AUTOMATIONS_CHANNEL = "ahp-automations://";

export async function listTriggerDefinitions(
  client: AhpClient,
  args: { provider?: string } = {},
): Promise<AutomationTriggerDefinition[]> {
  const r = await client.request("listAutomationTriggerDefinitions", {
    channel: "ahp-root://",
    ...(args.provider ? { provider: args.provider } : {}),
  } as never) as { items: AutomationTriggerDefinition[] };
  return r.items ?? [];
}

export type AutomationTracker = ChannelTracker<AutomationState>;

export async function subscribeAutomations(client: AhpClient): Promise<AutomationTracker | null> {
  return subscribeTracker<AutomationState>(client, AUTOMATIONS_CHANNEL, (s, a) => automationReducer(s, a as never));
}

export function automationEntry(state: AutomationState, resource: string): AutomationEntry | undefined {
  return (state.entries ?? []).find((e) => e.resource === resource);
}

/** Load one automation's run history: ensure the catalogue is
 *  subscribed, fire `fetchAutomationRuns`, and wait until the entry's
 *  run window grows or its cursor advances (the page landed) — or the
 *  settle deadline passes with the window unchanged (the host had no
 *  older page, or does not answer; the caller renders what the
 *  snapshot already held and says which). Returns the entry as last
 *  seen and whether a page visibly landed. */
export async function fetchAutomationRuns(
  client: AhpClient,
  tracker: AutomationTracker,
  automation: string,
  opts: { settleMs?: number } = {},
): Promise<{ entry: AutomationEntry | undefined; pageLanded: boolean }> {
  const before = automationEntry(tracker.state, automation);
  const beforeRuns = before?.runs?.length ?? 0;
  const beforeCursor = before?.runsNextCursor;
  await client.request("fetchAutomationRuns", { channel: AUTOMATIONS_CHANNEL, automation } as never);
  const settleMs = opts.settleMs ?? 3000;
  const landed = await tracker.waitFor((s) => {
    const e = automationEntry(s, automation);
    if (!e) return false;
    return (e.runs?.length ?? 0) !== beforeRuns || e.runsNextCursor !== beforeCursor;
  }, settleMs);
  return { entry: automationEntry(tracker.state, automation), pageLanded: landed };
}

/** One catalogue line per automation: title, enabled, next run, run
 *  count, and the retained run window's size. */
export function formatAutomationEntry(e: AutomationEntry): string {
  const d = e.definition;
  const triggers = (d.triggers ?? []).map((t) => ("kind" in t && t.kind === "schedule" ? "schedule" : (t as { type?: string }).type ?? "event")).join(",");
  return `automation ${e.resource} title=${JSON.stringify(d.title)} enabled=${d.enabled} triggers=${triggers || "-"} runs=${e.runCount ?? e.runs?.length ?? 0} nextRunAt=${e.nextRunAt ?? "-"} window=${e.runs?.length ?? 0}${e.runsNextCursor ? " more" : ""}`;
}

/** One run line: lifecycle status, origin kind, and the session it made. */
export function formatAutomationRun(r: AutomationEntry["runs"][number]): string {
  const origin = (r.origin as { kind?: string } | undefined)?.kind ?? "?";
  const status = (r.lifecycle as { status?: string } | undefined)?.status ?? "?";
  return `  run ${r.resource} status=${status} origin=${origin} sessions=${r.sessionCount}${r.primarySession ? ` primary=${r.primarySession}` : ""}`;
}

export function formatTriggerDefinition(d: AutomationTriggerDefinition): string {
  const events = (d.events ?? []).map((e) => e.id).join(",");
  const configKeys = d.configSchema ? Object.keys(d.configSchema.properties ?? {}).join(",") : "";
  return `trigger ${d.type} title=${JSON.stringify(d.title)} events=${events || "-"}${configKeys ? ` config=${configKeys}` : ""}${d.description ? ` — ${d.description}` : ""}`;
}
