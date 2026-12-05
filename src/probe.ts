/** probe/sync summary line. Includes the AHP protocolVersion the host
 *  negotiated at initialize, so version skew (see README "Compatibility")
 *  is visible on every probe without a separate call. */
import { statusBreakdown, type MappedSession } from "./map-session.js";

export function formatProbeLine(tunnel: { name: string; tunnelId: string }, sessions: MappedSession[], protocolVersion: string | undefined): string {
  const b = statusBreakdown(sessions);
  return `Host: ${tunnel.name} (${tunnel.tunnelId}) — AHP protocolVersion ${protocolVersion ?? "?"} — ${sessions.length} sessions: ${b.input_needed} input-needed, ${b.in_progress} in-progress, ${b.idle} idle, ${b.error} error, ${b.unknown} unknown; ${sessions.filter((s) => s.isArchived).length} archived (AHP flag)`;
}
