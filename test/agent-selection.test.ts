import { test } from "node:test"; import assert from "node:assert/strict";
import { buildTurnStartedAction, listCustomAgents, resolveAgentSelection, CanaryError } from "../src/prompt.js";
import type { SessionState } from "@microsoft/agent-host-protocol";

const state = {
  customizations: [
    { type: "plugin", id: "p1", name: "plug", uri: "file:///plug", children: [] },
    {
      type: "directory", id: "d1", name: "agents", uri: "file:///agents", enabled: true, contents: "agent", writable: true,
      children: [
        { type: "agent", id: "example-builder", name: "example-builder", uri: "file:///agents/example-builder.agent.md", description: "Feature development orchestrator", enabled: true },
        { type: "agent", id: "example-reader-id", name: "example-reader", uri: "file:///agents/example-reader.agent.md", description: "Read-only worker" },
        { type: "agent", id: "example-ops", name: "example-ops", uri: "file:///agents/example-ops.agent.md", model: "cheap-model", enabled: false },
        { type: "skill", id: "s1", name: "some-skill", uri: "file:///skills/s1/SKILL.md" },
      ],
    },
    { type: "agent", id: "copilot-builtin:/agents/ask.agent.md", name: "Ask", uri: "copilot-builtin:/agents/ask.agent.md", description: "Answers questions" },
  ],
} as unknown as SessionState;

test("listCustomAgents collects only agent entries, walking children", () => {
  const agents = listCustomAgents(state);
  assert.deepEqual(agents.map((a) => a.name), ["example-builder", "example-reader", "example-ops", "Ask"]);
});

test("listCustomAgents carries model pin and enabled flag", () => {
  const ops = listCustomAgents(state).find((a) => a.name === "example-ops")!;
  assert.equal(ops.model, "cheap-model");
  assert.equal(ops.enabled, false);
});

test("listCustomAgents returns [] when no customizations", () => {
  assert.deepEqual(listCustomAgents({} as SessionState), []);
});

test("resolveAgentSelection resolves by name", () => {
  const r = resolveAgentSelection(state, "example-builder");
  assert.equal(r.selection.uri, "file:///agents/example-builder.agent.md");
});

test("resolveAgentSelection resolves by id when id differs from name", () => {
  const r = resolveAgentSelection(state, "example-reader-id");
  assert.equal(r.agent.name, "example-reader");
});

test("resolveAgentSelection resolves by uri", () => {
  const r = resolveAgentSelection(state, "copilot-builtin:/agents/ask.agent.md");
  assert.equal(r.agent.name, "Ask");
});

test("resolveAgentSelection throws CanaryError on unknown agent", () => {
  assert.throws(() => resolveAgentSelection(state, "nope"), CanaryError);
});

test("buildTurnStartedAction carries agent selection in the message", () => {
  const a = buildTurnStartedAction("hi", "t1", "2026-12-03T00:00:00Z", undefined, undefined, { uri: "file:///x" });
  assert.deepEqual(a.message.agent, { uri: "file:///x" });
});

test("buildTurnStartedAction omits agent when absent", () => {
  const a = buildTurnStartedAction("hi", "t1", "2026-12-03T00:00:00Z");
  assert.equal(a.message.agent, undefined);
});
