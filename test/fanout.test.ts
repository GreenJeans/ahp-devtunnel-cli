import { test } from "node:test"; import assert from "node:assert/strict";
import { branchOf, extractSessionUris, formatFanout, initiatorOf } from "../src/fanout.js";
import type { SessionState } from "@microsoft/agent-host-protocol";

const A = "ahp-session:/84515db8-19bf-446e-a5ce-565a2ecbd5b8";
const B = "ahp-session:/3ef5ecd3-80ce-4254-b26b-562a829d2fd5";
const C = "ahp-session:/d04099df-5c38-401a-93fa-7285b2a59217";

test("extractSessionUris finds unique URIs, excludes anchor", () => {
  const text = `spawned ${B} and ${C}; again ${B}; self ${A}; junk ahp-session:/nope`;
  assert.deepEqual(extractSessionUris(text, A).sort(), [B, C].sort());
  assert.deepEqual(extractSessionUris("nothing here"), []);
});

test("initiatorOf / branchOf read _meta, null when absent", () => {
  const child = { _meta: { "vscode.session.initiator": { name: "example-orchestrator", version: "1.58.0" }, git: { branchName: "users/example/x" } } } as unknown as SessionState;
  assert.equal(initiatorOf(child), "example-orchestrator");
  assert.equal(branchOf(child), "users/example/x");
  const bare = {} as unknown as SessionState;
  assert.equal(initiatorOf(bare), null);
  assert.equal(branchOf(bare), null);
});

test("formatFanout renders anchor + children lines", () => {
  const out = formatFanout({
    anchor: { uri: A, title: "example anchor session", status: "idle" },
    children: [{ uri: B, title: "example child session", status: "idle", archived: true, initiator: "example-orchestrator", branch: null, prs: [{ ref: "PR #123", statedState: "merged" }], reachable: true }],
  });
  assert.match(out, /anchor .*example anchor session/);
  assert.match(out, /children: 1/);
  assert.match(out, /example child session.*archived.*via=example-orchestrator.*PR #123/);
});
