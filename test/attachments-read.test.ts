import { test } from "node:test"; import assert from "node:assert/strict";
import { buildSimpleAttachment, buildTurnStartedAction, sha256Hex } from "../src/prompt.js";
import { formatTurns, type SessionRead } from "../src/read.js";

test("attachment envelope: simple attachment rides in message.attachments", () => {
  const brief = "# Brief\nDo the thing.";
  const att = buildSimpleAttachment("BRIEF.md", brief);
  assert.deepEqual(att, { type: "simple", label: "BRIEF.md", displayKind: "document", modelRepresentation: brief });
  const a = buildTurnStartedAction("See attached brief.", "turn-1", "2026-12-03T00:00:00.000Z", [att]);
  assert.deepEqual(a.message.attachments, [att]);
  assert.equal(sha256Hex(brief).length, 64);
  // No attachments -> field omitted entirely (back-compat with prior sends).
  const bare = buildTurnStartedAction("plain", "turn-2", "2026-12-03T00:00:00.000Z");
  assert.equal("attachments" in bare.message, false);
  const empty = buildTurnStartedAction("plain", "turn-3", "2026-12-03T00:00:00.000Z", []);
  assert.equal("attachments" in empty.message, false);
});

test("formatTurns: full text, lastN slicing, input-request block", () => {
  const read: SessionRead = {
    sessionUri: "ahp-session:/x", title: "demo", chatUri: "ahp-chat:/c",
    turns: [
      { userText: "first ask", agentText: "first answer", openInputText: null },
      { userText: "second ask", agentText: "", openInputText: "which one?" },
      { userText: "", agentText: "final report\nline two", openInputText: null },
    ],
    customizations: [], mcpServers: [], config: null,
  };
  const all = formatTurns(read);
  assert.match(all, /turns: 3 of 3/);
  assert.match(all, /\[user\]\nfirst ask/);
  assert.match(all, /\[input-requested\]\nwhich one\?/);
  assert.match(all, /final report\nline two/);
  const last1 = formatTurns(read, 1);
  assert.match(last1, /turns: 1 of 3/);
  assert.doesNotMatch(last1, /first ask/);
  assert.match(last1, /final report/);
});
