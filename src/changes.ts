/** Session changesets (READ tier): list a session's changesets with
 *  their files and per-file state, and read one file's content as the
 *  host serves it. Read-only slice only — review-marking
 *  (`changeset/filesReviewChanged`) and commit operations exist in the
 *  protocol and are deliberately NOT exposed here.
 *
 *  Sources: the session state's changeset catalogue (`SessionState.
 *  changesets`, fallback: the default chat's), then one subscription
 *  per static (non-template) changeset URI for its file list. Templated
 *  catalogue entries (per-turn, turn-pair) are listed with their
 *  template and kind but not expanded — the catalogue alone does not
 *  name the turn ids they would expand with.
 *
 *  File content rides content references: a file's before/after side
 *  names a content URI, read back with `resourceRead` (already a READ
 *  method). Binary content is reported as such, never dumped. */
import { changesetReducer, chatReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type { Changeset, ChangesetFile, ChangesetState, ChatState, SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { fileUriToPath } from "./map-session.js";
import { resolveChatUri } from "./prompt.js";
import { subscribeTracker, type ChannelTracker } from "./tracker.js";

export type ChangeFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface ChangeFileView {
  id: string;
  path: string;
  status: ChangeFileStatus;
  additions: number | null;
  deletions: number | null;
  reviewed: boolean;
}

export interface ChangesetView {
  /** Subscribable URI; null for templated entries (not expanded). */
  uri: string | null;
  uriTemplate: string;
  label: string;
  changeKind: string | null;
  templated: boolean;
  /** Changeset computation status; null when not subscribed. */
  status: string | null;
  files: ChangeFileView[] | null;
  error?: string;
}

export function fileViewOf(f: ChangesetFile): ChangeFileView {
  const before = f.edit?.before?.uri; const after = f.edit?.after?.uri;
  const status: ChangeFileStatus = !before && after ? "added"
    : before && !after ? "deleted"
    : before && after && before !== after ? "renamed" : "modified";
  return {
    id: f.id,
    path: fileUriToPath(after ?? before ?? f.id),
    status,
    additions: f.edit?.diff?.added ?? null,
    deletions: f.edit?.diff?.removed ?? null,
    reviewed: f.reviewed === true,
  };
}

/** The session's changeset catalogue: session state first, the default
 *  chat's catalogue as fallback (the enrich precedence). */
async function catalogueOf(client: AhpClient, sessionUri: string): Promise<Changeset[]> {
  const tracker = await subscribeTracker<SessionState>(client, sessionUri, (s, a) => sessionReducer(s, a as never));
  if (!tracker) throw new Error(`no session snapshot for ${sessionUri}`);
  try {
    if (tracker.state.changesets?.length) return tracker.state.changesets;
    const chatUri = resolveChatUri(tracker.state);
    if (!chatUri) return [];
    const chat = await subscribeTracker<ChatState>(client, chatUri, (s, a) => chatReducer(s, a as never)).catch(() => null);
    if (!chat) return [];
    try { return chat.state.changesets ?? []; } finally { await chat.close().catch(() => {}); }
  } finally { await tracker.close().catch(() => {}); }
}

/** List the session's changesets with files for every static entry. */
export async function readChanges(client: AhpClient, sessionUri: string): Promise<{ sessionUri: string; changesets: ChangesetView[] }> {
  const catalogue = await catalogueOf(client, sessionUri);
  const views: ChangesetView[] = [];
  for (const entry of catalogue) {
    const templated = entry.uriTemplate.includes("{");
    const base: ChangesetView = {
      uri: templated ? null : entry.uriTemplate, uriTemplate: entry.uriTemplate,
      label: entry.label, changeKind: entry.changeKind ?? null, templated, status: null, files: null,
    };
    if (templated) { views.push(base); continue; }
    let tracker: ChannelTracker<ChangesetState> | null = null;
    try {
      tracker = await subscribeTracker<ChangesetState>(client, entry.uriTemplate, (s, a) => changesetReducer(s, a as never));
      if (!tracker) { views.push({ ...base, error: "no changeset snapshot" }); continue; }
      if (tracker.state.status === "computing" || tracker.state.status === "recomputing") {
        await tracker.waitFor((s) => s.status === "ready" || s.status === "error", 3000);
      }
      const st = tracker.state;
      views.push({
        ...base, status: String(st.status),
        files: st.status === "error" ? [] : (st.files ?? []).map(fileViewOf),
        ...(st.status === "error" ? { error: st.error?.message ?? "changeset computation error" } : {}),
      });
    } catch (e) {
      views.push({ ...base, error: e instanceof Error ? e.message : String(e) });
    } finally { await tracker?.close().catch(() => {}); }
  }
  return { sessionUri, changesets: views };
}

export interface ChangeFileContent {
  changesetUri: string;
  file: ChangeFileView;
  /** Which side was read: the after side, or before for a deletion. */
  side: "after" | "before";
  contentUri: string;
  /** Text content when the host served utf-8; null for binary. */
  text: string | null;
  encoding: string | null;
  contentType: string | null;
  /** The read failed: what the host answered instead. */
  contentError?: string;
}

/** Read one file's content from the session's changesets, matched by
 *  path (as printed by the list) or by file id. Throws when no
 *  changeset carries the file. */
export async function readChangeFile(client: AhpClient, sessionUri: string, path: string): Promise<ChangeFileContent> {
  const catalogue = await catalogueOf(client, sessionUri);
  for (const entry of catalogue) {
    if (entry.uriTemplate.includes("{")) continue;
    let tracker: ChannelTracker<ChangesetState> | null = null;
    try {
      tracker = await subscribeTracker<ChangesetState>(client, entry.uriTemplate, (s, a) => changesetReducer(s, a as never));
      if (!tracker) continue;
      if (tracker.state.status === "computing" || tracker.state.status === "recomputing") {
        await tracker.waitFor((s) => s.status === "ready" || s.status === "error", 3000);
      }
      const hit = (tracker.state.files ?? []).find((f) => f.id === path || fileViewOf(f).path === path);
      if (!hit) continue;
      const view = fileViewOf(hit);
      const side = hit.edit?.after ? "after" as const : "before" as const;
      const sideObj = side === "after" ? hit.edit?.after : hit.edit?.before;
      const contentUri = sideObj?.content?.uri ?? sideObj?.uri ?? "";
      try {
        const r = await client.request("resourceRead", { channel: "ahp-root://", uri: contentUri, encoding: "utf-8" } as never) as { data: string; encoding: string; contentType?: string };
        return {
          changesetUri: entry.uriTemplate, file: view, side, contentUri,
          text: r.encoding === "base64" ? null : r.data,
          encoding: r.encoding, contentType: r.contentType ?? null,
        };
      } catch (e) {
        return { changesetUri: entry.uriTemplate, file: view, side, contentUri, text: null, encoding: null, contentType: null, contentError: e instanceof Error ? e.message : String(e) };
      }
    } finally { await tracker?.close().catch(() => {}); }
  }
  throw new Error(`no changeset of ${sessionUri} carries a file matching ${JSON.stringify(path)}`);
}
