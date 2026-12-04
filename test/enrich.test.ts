import { test } from "node:test"; import assert from "node:assert/strict";
import {
  buildContext, buildDigestLine, buildNotesBlock, collectTurnTexts, detectOpenQuestion,
  extractPrLinks, extractPrRefs, extractSignals, extractUnaddressedItems, pickChangesetUri,
  summarizeChangeset, summarizeSummaryChanges, turnText,
} from "../src/enrich.js";
import type { Changeset, ChangesetState, SessionSummary, Turn } from "@microsoft/agent-host-protocol";

function turn(user: string, agent: string, extraParts: unknown[] = []): Turn {
  return {
    id: `t-${user.length}-${agent.length}-${Math.random()}`,
    message: { text: user, origin: { kind: "user" } },
    responseParts: [
      ...(agent ? [{ kind: "markdown", id: "p1", content: agent }] : []),
      ...extraParts,
    ],
    usage: undefined, state: "complete",
  } as unknown as Turn;
}

test("detectOpenQuestion: trailing question and approval phrases", () => {
  const q1 = detectOpenQuestion("All the tests pass now. Should I open the PR?");
  assert.equal(q1.open, true); assert.equal(q1.text, "Should I open the PR?");
  const q2 = detectOpenQuestion("The refactor is done. Let me know if you want the docs updated too.");
  assert.equal(q2.open, true); assert.match(q2.text, /Let me know/);
  const q3 = detectOpenQuestion("Implemented the fix and pushed it. Please review the changes when you get a chance.");
  assert.equal(q3.open, true); assert.match(q3.text, /Please review/);
  const q4 = detectOpenQuestion("Done. Would you like me to backport this as well?");
  assert.equal(q4.open, true); assert.match(q4.text, /Would you like/);
});

test("detectOpenQuestion: negative cases stay closed", () => {
  assert.equal(detectOpenQuestion("All tests pass. The change is ready to merge and the docs are updated.").open, false);
  // A question quoted mid-message is not the agent asking the operator anything.
  assert.equal(detectOpenQuestion("The guide asks 'what is a closure?' and then explains it in detail.").open, false);
  assert.equal(detectOpenQuestion("").open, false);
  assert.equal(detectOpenQuestion("   \n  ").open, false);
});

test("extractUnaddressedItems: task items, keyword lines, bare headers, dedupe", () => {
  const items = extractUnaddressedItems([
    [
      "Finished the first pass.",
      "- [ ] Add regression tests for the login flow",
      "- [x] Already done item",
      "TODO: remove the old feature flag",
      "## Next steps",
      "Next steps: update the changelog",
      "The docs are not yet updated for the new API",
      "TODO: remove the old feature flag",
    ].join("\n"),
  ]);
  assert.deepEqual(items, [
    "Add regression tests for the login flow",
    "remove the old feature flag",
    "update the changelog",
    "The docs are not yet updated for the new API",
  ]);
});

test("extractUnaddressedItems: caps at 5", () => {
  const many = Array.from({ length: 9 }, (_, i) => `- [ ] task number ${i}`).join("\n");
  assert.equal(extractUnaddressedItems([many]).length, 5);
});

test("extractPrLinks / extractPrRefs: URLs, PR #, AB#, stated state, dedupe", () => {
  const texts = [
    "Opened https://github.com/acme/widgets/pull/42 for the fix. This relates to AB#2660977.",
    "See https://dev.azure.com/org/proj/_git/repo/pullrequest/1234 and PR #77 for context.",
    "Duplicate mention of https://github.com/acme/widgets/pull/42 again.",
    "An issue link https://github.com/acme/widgets/issues/9 is not a PR.",
    "PR 90541 was merged yesterday.",
  ];
  const refs = extractPrRefs(texts);
  assert.deepEqual(refs.map((r) => r.ref), [
    "https://github.com/acme/widgets/pull/42",
    "AB#2660977",
    "https://dev.azure.com/org/proj/_git/repo/pullrequest/1234",
    "PR #77",
    "PR #90541",
  ]);
  const byRef = new Map(refs.map((r) => [r.ref, r.statedState]));
  assert.equal(byRef.get("https://github.com/acme/widgets/pull/42"), "open"); // "Opened …"
  assert.equal(byRef.get("PR #90541"), "merged");
  assert.equal(byRef.get("AB#2660977"), null);
  assert.deepEqual(extractPrLinks(texts), refs.map((r) => r.ref));
});

test("turnText: markdown concat + unresolved input request only", () => {
  const open = turn("go", "", [{ kind: "inputRequest", id: "ir1", request: { id: "r1", message: "Which environment should I deploy to?" } }]);
  const tt = turnText(open);
  assert.equal(tt.openInputText, "Which environment should I deploy to?");
  const answered = turn("go", "done", [{ kind: "inputRequest", id: "ir2", request: { id: "r2", message: "Pick one" }, response: "accept" }]);
  assert.equal(turnText(answered).openInputText, null);
  const multi = turn("go", "");
  (multi.responseParts as unknown[]).push({ kind: "markdown", id: "p2", content: "second part" });
  (multi.responseParts as unknown[]).unshift({ kind: "markdown", id: "p0", content: "first part" });
  assert.equal(turnText(multi).agentText, "first part\nsecond part");
});

test("collectTurnTexts: newest turns kept under the character cap", () => {
  const turns = [turn("u1", "a".repeat(100)), turn("u2", "b".repeat(100)), turn("u3", "c".repeat(100))];
  const picked = collectTurnTexts(turns, 250);
  assert.equal(picked.length, 2);
  assert.match(picked[0].agentText, /^b+$/); // oldest dropped, chronological order preserved
  assert.match(picked[1].agentText, /^c+$/);
  const huge = collectTurnTexts([turn("u", "x".repeat(5000) + "THE END")], 1000);
  assert.equal(huge.length, 1);
  assert.ok(huge[0].agentText.endsWith("THE END")); // oversized newest turn keeps its tail
  assert.ok(huge[0].agentText.length <= 1000);
});

test("pickChangesetUri: prefers static uncommitted, skips templates", () => {
  const entries = [
    { label: "Per turn", uriTemplate: "ahp-changeset:/per-turn{turnId}", changeKind: "turn" },
    { label: "Session", uriTemplate: "ahp-changeset:/session", changeKind: "session" },
    { label: "Uncommitted Changes", uriTemplate: "ahp-changeset:/unc", changeKind: "uncommitted" },
  ] as unknown as Changeset[];
  assert.equal(pickChangesetUri(entries), "ahp-changeset:/unc");
  assert.equal(pickChangesetUri(entries.slice(0, 2)), "ahp-changeset:/session");
  assert.equal(pickChangesetUri(entries.slice(0, 1)), null);
  assert.equal(pickChangesetUri(undefined), null);
  assert.equal(pickChangesetUri([]), null);
});

test("summarizeChangeset: status derivation + diff totals; summary fallback", () => {
  const state = {
    status: "ready",
    files: [
      { id: "file:///w/a.ts", edit: { before: { uri: "file:///w/a.ts" }, after: { uri: "file:///w/a.ts" }, diff: { added: 10, removed: 2 } } },
      { id: "file:///w/b.md", edit: { after: { uri: "file:///w/b.md" }, diff: { added: 5, removed: 0 } } },
      { id: "file:///w/c.ts", edit: { before: { uri: "file:///w/c.ts" } } },
      { id: "file:///w/new.ts", edit: { before: { uri: "file:///w/old.ts" }, after: { uri: "file:///w/new.ts" } } },
    ],
  } as unknown as ChangesetState;
  const sum = summarizeChangeset(state);
  assert.equal(sum.count, 4); assert.equal(sum.source, "changeset");
  assert.deepEqual(sum.files.map((f) => f.status), ["modified", "added", "deleted", "renamed"]);
  assert.equal(sum.files[0].path, "/w/a.ts");
  assert.equal(sum.additions, 15); assert.equal(sum.deletions, 2);
  const fb = summarizeSummaryChanges({ changes: { additions: 3, deletions: 1, files: 2 } } as unknown as SessionSummary);
  assert.deepEqual(fb, { count: 2, files: [], source: "summary", additions: 3, deletions: 1 });
  assert.equal(summarizeSummaryChanges({} as unknown as SessionSummary).source, "none");
});

const baseSignals = {
  lastSpeaker: "agent" as const, lastAgentExcerpt: "Wrapped up the refactor.",
  openQuestion: false, openQuestionText: "", unaddressedItems: [] as string[], prLinks: [] as string[],
  uncommittedFiles: { count: 0, files: [], source: "none" as const, additions: null, deletions: null },
};

test("buildDigestLine: priority open question > outstanding > uncommitted > excerpt > activity", () => {
  const full = {
    ...baseSignals, openQuestion: true, openQuestionText: "Should I ship it?",
    unaddressedItems: ["write the docs"],
    uncommittedFiles: { count: 2, files: [{ path: "/w/a.ts", status: "modified" as const }], source: "changeset" as const, additions: 1, deletions: 0 },
  };
  assert.equal(buildDigestLine({ lastActivityAt: "2026-11-15T10:00:00.000Z", signals: full }), "Waiting on you: Should I ship it?");
  const noQ = { ...full, openQuestion: false, openQuestionText: "" };
  assert.equal(buildDigestLine({ lastActivityAt: "x", signals: noQ }), "1 outstanding: write the docs");
  const noItems = { ...noQ, unaddressedItems: [] };
  assert.equal(buildDigestLine({ lastActivityAt: "x", signals: noItems }), "2 uncommitted files: /w/a.ts");
  const bare = { ...noItems, uncommittedFiles: baseSignals.uncommittedFiles };
  assert.equal(buildDigestLine({ lastActivityAt: "x", signals: bare }), "Wrapped up the refactor.");
  const empty = { ...bare, lastAgentExcerpt: "" };
  assert.equal(buildDigestLine({ lastActivityAt: "2026-11-15T10:00:00.000Z", signals: empty }), "Last activity 2026-11-15T10:00:00.000Z");
});

test("buildNotesBlock: exact section labels, empty sections omitted", () => {
  const full = {
    ...baseSignals, openQuestion: true, openQuestionText: "Should I ship it?",
    unaddressedItems: ["write the docs"], prLinks: ["PR #77"],
    uncommittedFiles: { count: 1, files: [{ path: "/w/a.ts", status: "modified" as const }], source: "changeset" as const, additions: 4, deletions: 1 },
  };
  const block = buildNotesBlock({ lastAgentMessage: "Did the work. Should I ship it?", signals: full });
  for (const label of ["Last agent message:", "Waiting on you:", "Outstanding:", "PRs/work items:", "Uncommitted:"]) {
    assert.ok(block.includes(label), label);
  }
  assert.ok(block.includes("- /w/a.ts (modified)"));
  const sparse = buildNotesBlock({ lastAgentMessage: "All done.", signals: baseSignals });
  assert.equal(sparse, "Last agent message:\nAll done.");
});

test("buildContext: setSessionContext fields, stated vs unstated PR state", () => {
  const signals = {
    ...baseSignals, openQuestion: true, openQuestionText: "Should I ship it?",
    unaddressedItems: ["write the docs"],
    uncommittedFiles: { count: 2, files: [{ path: "/w/a.ts", status: "modified" as const }, { path: "/w/b.md", status: "added" as const }], source: "changeset" as const, additions: 210, deletions: 40 },
  };
  const ctx = buildContext(signals, [
    { ref: "PR #90541", statedState: null },
    { ref: "https://github.com/acme/widgets/pull/42", statedState: "merged" },
  ]);
  assert.equal(ctx.uncommitted, "2 files dirty: /w/a.ts (modified), /w/b.md (added) — +210 −40 uncommitted");
  assert.equal(ctx.prs, "PR #90541 (mentioned in session; state not stated); https://github.com/acme/widgets/pull/42 (merged)");
  assert.equal(ctx.open_items, "Should I ship it?\nwrite the docs");
  const empty = buildContext(baseSignals, []);
  assert.deepEqual(empty, { uncommitted: "", prs: "", open_items: "" });
  assert.ok(ctx.uncommitted.length <= 1000 && ctx.prs.length <= 1000 && ctx.open_items.length <= 1000);
});

test("extractSignals: session inputNeeded forces an open question", () => {
  const { signals } = extractSignals({
    turnTexts: [{ userText: "go", agentText: "All finished and pushed.", openInputText: null }],
    uncommitted: baseSignals.uncommittedFiles,
    sessionInputText: "Which environment should I deploy to?",
  });
  assert.equal(signals.openQuestion, true);
  assert.equal(signals.openQuestionText, "Which environment should I deploy to?");
  assert.equal(signals.lastSpeaker, "agent");
  const quiet = extractSignals({
    turnTexts: [{ userText: "go", agentText: "All finished and pushed.", openInputText: null }],
    uncommitted: baseSignals.uncommittedFiles, sessionInputText: null,
  });
  assert.equal(quiet.signals.openQuestion, false);
});
