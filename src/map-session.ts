/** Map AHP SessionSummary -> a flat session record for boards/tooling.
 *  Board overlay fields (workstream/disposition/nextTask) are NOT set here,
 *  so a sync upsert must merge, never clobber them. */
import type { SessionSummary } from "@microsoft/agent-host-protocol";

export const SessionStatus = { Idle: 1, Error: 2, InProgress: 8, InputNeeded: 24, IsRead: 32, IsArchived: 64 } as const;
export type AhpStatus = "idle" | "in_progress" | "input_needed" | "error" | "unknown";
export interface DecodedStatus { ahpStatus: AhpStatus; isRead: boolean; isArchived: boolean; }
export function decodeStatus(status: number): DecodedStatus {
  const isRead = (status & SessionStatus.IsRead) !== 0;
  const isArchived = (status & SessionStatus.IsArchived) !== 0;
  let ahpStatus: AhpStatus;
  if ((status & SessionStatus.InputNeeded) === SessionStatus.InputNeeded) ahpStatus = "input_needed";
  else if ((status & SessionStatus.Error) !== 0) ahpStatus = "error";
  else if ((status & SessionStatus.InProgress) !== 0) ahpStatus = "in_progress";
  else if ((status & SessionStatus.Idle) !== 0) ahpStatus = "idle";
  else ahpStatus = "unknown";
  return { ahpStatus, isRead, isArchived };
}

/** Status glyph (P3, ahpc-style scanability): one character per
 *  decoded status, prefixed to human session-list rows. JSON shapes
 *  are untouched — this is display only. */
export function statusGlyph(s: DecodedStatus): string {
  if (s.isArchived) return "▣";
  switch (s.ahpStatus) {
    case "idle": return "○";
    case "in_progress": return "●";
    case "input_needed": return "◑";
    case "error": return "✖";
    default: return "?";
  }
}

/** Compact relative age: 45s, 12m, 3h, 2d (negative clamps to 0s). */
export function relativeAge(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}
export interface HostRef { tunnelId: string; name: string; }
export interface MappedSession {
  externalKey: string; host: string; hostTunnelId: string; sessionUri: string;
  title: string; ahpStatus: AhpStatus; ahp_status: AhpStatus;
  activity: string; project: string; folder: string; branch: string; changes: string;
  lastActivityAt: string; last_activity_at: string; provider: string; isRead: boolean; isArchived: boolean;
}
export function fileUriToPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  let p = uri.slice("file://".length);
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1); // /C:/work -> C:/work
  return p;
}
/** Branch lives in _meta git keys, not on SessionSummary. */
export function branchFromMeta(meta: Record<string, unknown> | undefined): string {
  if (!meta) return "";
  const flat = (prefix: string): string | null => {
    const v = meta[`${prefix}branchName`] ?? meta[`${prefix}branch`];
    return typeof v === "string" && v ? v : null;
  };
  const fromObj = (o: Record<string, unknown>): string | null => {
    const v = o.branchName ?? o.branch; return typeof v === "string" && v ? v : null;
  };
  if (meta.git && typeof meta.git === "object") { const b = fromObj(meta.git as Record<string, unknown>); if (b) return b; }
  const dotted = flat("git."); if (dotted) return dotted;
  if (meta.gitData && typeof meta.gitData === "object") {
    for (const v of Object.values(meta.gitData as Record<string, unknown>)) if (v && typeof v === "object") { const b = fromObj(v as Record<string, unknown>); if (b) return b; }
  }
  return flat("") ?? "";
}
export function formatChanges(c: SessionSummary["changes"]): string {
  if (!c || (c.additions === undefined && c.deletions === undefined && c.files === undefined)) return "";
  const parts = [`+${c.additions ?? 0}`, `-${c.deletions ?? 0}`];
  if (c.files !== undefined) parts.push(`(${c.files} file${c.files === 1 ? "" : "s"})`);
  return parts.join(" ");
}
export function mapSession(host: HostRef, s: SessionSummary): MappedSession {
  const { ahpStatus, isRead, isArchived } = decodeStatus(s.status as unknown as number);
  const folder = s.workingDirectories?.[0] ? fileUriToPath(s.workingDirectories[0]) : "";
  return {
    externalKey: `${host.tunnelId}::${s.resource}`, host: host.name, hostTunnelId: host.tunnelId, sessionUri: s.resource,
    title: s.title, ahpStatus, ahp_status: ahpStatus, activity: s.activity ?? "",
    project: s.project?.displayName ?? "", folder, branch: branchFromMeta(s._meta),
    changes: formatChanges(s.changes), lastActivityAt: s.modifiedAt, last_activity_at: s.modifiedAt,
    provider: s.provider, isRead, isArchived,
  };
}
export function statusBreakdown(sessions: MappedSession[]): Record<AhpStatus, number> {
  const out: Record<AhpStatus, number> = { idle: 0, in_progress: 0, input_needed: 0, error: 0, unknown: 0 };
  for (const s of sessions) out[s.ahpStatus]++; return out;
}
/** Example snake_case record payload for a session board. Overlay fields are
 *  deliberately absent/defaulted: on update, the sync must preserve existing values. */
export function toSessionRecordArgs(s: MappedSession, hostId: number | null) {
  return { title: s.title, host_id: hostId, workstream_id: null, ahp_status: s.ahp_status, activity: s.activity, project: s.project || s.folder, branch: s.branch, changes: s.changes, disposition: "undecided" as const, next_task: "", notes: `ahp externalKey=${s.externalKey} uri=${s.sessionUri}`, last_activity_at: s.last_activity_at };
}
