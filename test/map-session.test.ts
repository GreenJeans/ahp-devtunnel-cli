import { test } from "node:test"; import assert from "node:assert/strict";
import { decodeStatus, mapSession, branchFromMeta, fileUriToPath } from "../src/map-session.js";
import type { SessionSummary } from "@microsoft/agent-host-protocol";
test("status masks: InputNeeded includes InProgress; read/archived orthogonal", () => {
  assert.deepEqual(decodeStatus(24), { ahpStatus: "input_needed", isRead: false, isArchived: false });
  assert.deepEqual(decodeStatus(24 | 32), { ahpStatus: "input_needed", isRead: true, isArchived: false });
  assert.deepEqual(decodeStatus(97), { ahpStatus: "idle", isRead: true, isArchived: true }); // 64+32+1 fixture value
  assert.deepEqual(decodeStatus(40), { ahpStatus: "in_progress", isRead: true, isArchived: false }); // 32+8
  assert.deepEqual(decodeStatus(2), { ahpStatus: "error", isRead: false, isArchived: false });
  assert.deepEqual(decodeStatus(0), { ahpStatus: "unknown", isRead: false, isArchived: false });
});
test("mapSession maps record shape + stable external key", () => {
  const s = { resource: "ahp-session:/abc", provider: "claude", title: "Fix bug", status: 24, activity: "Waiting", createdAt: "2026-10-20T09:00:00.000Z", modifiedAt: "2026-10-20T10:30:00.000Z", project: { uri: "file:///work/repo-a", displayName: "repo-a" }, workingDirectories: ["file:///work/repo-a"], changes: { additions: 10, deletions: 2, files: 3 }, _meta: { git: { branchName: "feat/x" } } } as unknown as SessionSummary;
  const m = mapSession({ tunnelId: "tun1", name: "dev-box" }, s);
  assert.equal(m.externalKey, "tun1::ahp-session:/abc"); assert.equal(m.ahp_status, "input_needed"); assert.equal(m.project, "repo-a"); assert.equal(m.folder, "/work/repo-a"); assert.equal(m.branch, "feat/x"); assert.equal(m.changes, "+10 -2 (3 files)"); assert.equal(m.last_activity_at, "2026-10-20T10:30:00.000Z");
});
test("branchFromMeta variants + fileUriToPath", () => {
  assert.equal(branchFromMeta({ "git.branch": "main" }), "main");
  assert.equal(branchFromMeta({ gitData: { "/w": { branch: "dev" } } }), "dev");
  assert.equal(branchFromMeta({ branchName: "top" }), "top"); assert.equal(branchFromMeta(undefined), "");
  assert.equal(fileUriToPath("file:///C:/work/x"), "C:/work/x"); assert.equal(fileUriToPath("file:///home/u/a%20b"), "/home/u/a b");
});
