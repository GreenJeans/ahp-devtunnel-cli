/** Session export (READ tier): the whole session as one document —
 *  the forensics surface. Session state (status, provider, config in
 *  force, customizations) plus every retained chat turn, in order.
 *
 *  Two renderings of one record: JSON (the structured record) and
 *  markdown (a human document whose header block carries the session
 *  URI, the host scope, the export time, and a STATE DIGEST — sha256
 *  of the canonical state portion — so a DONE file or findings doc can
 *  cite the digest and a later reader can re-export and compare). */
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { sessionReducer, type SessionState } from "@microsoft/agent-host-protocol";
import { createHash } from "node:crypto";
import { canonicalJson } from "./envelope.js";
import { decodeStatus, type DecodedStatus } from "./map-session.js";
import { flattenCustomizations, type CustRow } from "./customizations.js";
import { fetchSessionTurns } from "./read.js";
import { subscribeTracker } from "./tracker.js";
import type { TurnText } from "./enrich.js";

export interface ExportState {
  uri: string;
  title: string | null;
  provider: string | null;
  status: DecodedStatus;
  /** Config in force: the host's current values + the schema's keys. */
  config: { values: Record<string, unknown>; schemaKeys: string[] } | null;
  customizations: CustRow[];
  chats: string[];
  defaultChat: string | null;
}

export interface SessionExport {
  session: string;
  host: string;
  exportedAt: string;
  /** sha256 of the canonical JSON of `state` — the citable digest. */
  stateDigest: string;
  state: ExportState;
  turns: TurnText[];
}

export function stateDigestOf(state: ExportState): string {
  return createHash("sha256").update(canonicalJson(state), "utf8").digest("hex");
}

/** Read one session's export record from the host. Throws on no
 *  session snapshot. */
export async function buildExport(client: AhpClient, sessionUri: string, hostScope: string, now: Date = new Date()): Promise<SessionExport> {
  const tracker = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!tracker) throw new Error(`no session snapshot for ${sessionUri}`);
  let state: ExportState;
  try {
    const s = tracker.state;
    const cfg = (s as { config?: { values?: Record<string, unknown>; schema?: { properties?: Record<string, unknown> } } }).config;
    state = {
      uri: sessionUri,
      title: s.title ?? null,
      provider: (s as { provider?: string }).provider ?? null,
      status: decodeStatus(s.status as unknown as number),
      config: cfg ? { values: cfg.values ?? {}, schemaKeys: Object.keys(cfg.schema?.properties ?? {}).sort() } : null,
      customizations: flattenCustomizations((s as { customizations?: unknown[] }).customizations),
      chats: (s.chats ?? []).map((c) => c.resource),
      defaultChat: s.defaultChat ?? null,
    };
  } finally { await tracker.close().catch(() => {}); }
  const read = await fetchSessionTurns(client, sessionUri);
  return { session: sessionUri, host: hostScope, exportedAt: now.toISOString(), stateDigest: stateDigestOf(state), state, turns: read.turns };
}

/** The markdown rendering: header block (session, host, exported-at,
 *  state digest), the state facts, then the turns in order. */
export function renderExportMd(rec: SessionExport): string {
  const st = rec.state;
  const lines: string[] = [
    `# Session export`,
    ``,
    `- session: ${rec.session}`,
    `- host: ${rec.host}`,
    `- exported-at: ${rec.exportedAt}`,
    `- state-digest: ${rec.stateDigest}`,
    ``,
    `## State`,
    ``,
    `- title: ${st.title ?? "(none)"}`,
    `- provider: ${st.provider ?? "(none)"}`,
    `- status: ${st.status.ahpStatus}${st.status.isArchived ? " (archived)" : ""}${st.status.isRead ? " (read)" : ""}`,
    `- chats: ${st.chats.length}${st.defaultChat ? ` (default ${st.defaultChat})` : ""}`,
  ];
  if (st.config) {
    lines.push(`- config values: ${Object.keys(st.config.values).sort().join(", ") || "(none)"}`);
    lines.push(`- config schema keys: ${st.config.schemaKeys.join(", ") || "(none)"}`);
  } else lines.push(`- config: (host reported none)`);
  lines.push(``, `## Customizations (${st.customizations.length})`, ``);
  for (const r of st.customizations) {
    lines.push(`${"  ".repeat(r.depth)}- [${r.effectiveEnabled ? "on" : "off"}] ${r.type} ${r.id} — ${r.name}`);
  }
  if (!st.customizations.length) lines.push(`(none)`);
  lines.push(``, `## Turns (${rec.turns.length})`, ``);
  rec.turns.forEach((t, i) => {
    lines.push(`### turn ${i + 1}`);
    if (t.userText.trim()) lines.push(``, `[user]`, t.userText.trim());
    if (t.agentText.trim()) lines.push(``, `[agent]`, t.agentText.trim());
    if (t.openInputText?.trim()) lines.push(``, `[input-requested]`, t.openInputText.trim());
    lines.push(``);
  });
  return lines.join("\n");
}
