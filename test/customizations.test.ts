import { test } from "node:test"; import assert from "node:assert/strict";
import { flattenCustomizations, findCustomization, formatCustRow, mergeAgentCatalogues, mergeCustomizations, ownEnabledOf, toggledEnablement } from "../src/customizations.js";

const PLUGIN = {
  id: "plug1", type: "plugin", uri: "ahp-customization:/plug1", name: "Plug One",
  enablement: [{ kind: "global", enabled: true }],
  load: { kind: "loaded" },
  children: [
    { id: "skill1", type: "skill", uri: "ahp-customization:/skill1", name: "Skill One", description: "does a thing" },
    { id: "skill2", type: "skill", uri: "ahp-customization:/skill2", name: "Skill Two", enabled: false },
  ],
};
const DIRECTORY = {
  id: "dir1", type: "directory", uri: "file:///rules", name: "Rules", enabled: false, contents: "x", writable: false,
  children: [{ id: "rule1", type: "rule", uri: "ahp-customization:/rule1", name: "Rule One" }],
};
const MCP = { id: "mcp1", type: "mcpServer", uri: "ahp-customization:/mcp1", name: "MCP One", enablement: [{ kind: "workspace", uri: "file:///ws", enabled: false }] };

test("flatten: parents before children, depth + parentage recorded", () => {
  const rows = flattenCustomizations([PLUGIN, DIRECTORY, MCP]);
  assert.deepEqual(rows.map((r) => r.id), ["plug1", "skill1", "skill2", "dir1", "rule1", "mcp1"]);
  assert.equal(rows[1].depth, 1); assert.equal(rows[1].parentId, "plug1");
  assert.equal(rows[0].container, true); assert.equal(rows[1].container, false);
  assert.equal(rows[0].load, "loaded");
});

test("effective enablement: container state ANDs down the tree", () => {
  const rows = flattenCustomizations([PLUGIN, DIRECTORY, MCP]);
  const byId = (id: string) => findCustomization(rows, id)!;
  assert.equal(byId("plug1").effectiveEnabled, true);
  assert.equal(byId("skill1").effectiveEnabled, true); // own default on, container on
  assert.equal(byId("skill2").effectiveEnabled, false); // own off
  assert.equal(byId("dir1").effectiveEnabled, false); // directory flag off
  assert.equal(byId("rule1").ownEnabled, true); // own flag absent = on
  assert.equal(byId("rule1").effectiveEnabled, false); // but container off wins
  assert.equal(byId("mcp1").effectiveEnabled, false); // workspace decision off
});

test("ownEnabledOf: decision list reads [0]; absent list/flag = enabled", () => {
  assert.equal(ownEnabledOf({ type: "plugin" }), true);
  assert.equal(ownEnabledOf({ type: "mcpServer", enablement: [] }), true);
  assert.equal(ownEnabledOf({ type: "skill" }), true);
  assert.equal(ownEnabledOf({ type: "skill", enabled: false }), false);
});

test("flatten: malformed entries are skipped, not fatal", () => {
  const rows = flattenCustomizations([null, 42, { name: "no id" }, { id: "ok", type: "agent", uri: "u", name: "A" }]);
  assert.deepEqual(rows.map((r) => r.id), ["ok"]);
});

test("merge: session rows win by id; base-only rows survive", () => {
  const base = flattenCustomizations([PLUGIN, MCP]);
  const sessionVersion = flattenCustomizations([{ ...PLUGIN, enablement: [{ kind: "session", enabled: false }] }]);
  const merged = mergeCustomizations(base, sessionVersion);
  assert.equal(findCustomization(merged, "plug1")!.effectiveEnabled, false); // session decision wins
  assert.equal(findCustomization(merged, "mcp1")!.id, "mcp1"); // base-only kept
});

test("mergeAgentCatalogues: first agent wins an id collision", () => {
  const rows = mergeAgentCatalogues([[PLUGIN], [{ ...PLUGIN, name: "Other Agent's Plug" }, MCP]]);
  assert.equal(rows.filter((r) => r.id === "plug1").length, 1);
  assert.equal(findCustomization(rows, "plug1")!.name, "Plug One");
  assert.ok(findCustomization(rows, "mcp1"));
});

test("toggledEnablement: session decision leads, prior decisions preserved", () => {
  const rows = flattenCustomizations([PLUGIN, DIRECTORY, MCP]);
  // plugin with a global decision: session decision prepended, global kept underneath
  assert.deepEqual(toggledEnablement(findCustomization(rows, "plug1")!, false),
    [{ kind: "session", enabled: false }, { kind: "global", enabled: true }]);
  // existing leading session decision flips in place (no list growth)
  const withSession = flattenCustomizations([{ ...PLUGIN, enablement: [{ kind: "session", enabled: true }, { kind: "global", enabled: true }] }]);
  assert.deepEqual(toggledEnablement(withSession[0], false),
    [{ kind: "session", enabled: false }, { kind: "global", enabled: true }]);
  // flag entry (directory): single session decision the reducer derives the flag from
  assert.deepEqual(toggledEnablement(findCustomization(rows, "dir1")!, true), [{ kind: "session", enabled: true }]);
  // mcp with a workspace decision: preserved under the session decision
  assert.deepEqual(toggledEnablement(findCustomization(rows, "mcp1")!, true),
    [{ kind: "session", enabled: true }, { kind: "workspace", uri: "file:///ws", enabled: false }]);
});

test("formatCustRow: one scanable line — kind, type, id, on/off, clipped description", () => {
  const rows = flattenCustomizations([PLUGIN]);
  const line = formatCustRow(rows[1]);
  assert.match(line, /^ {2}leaf skill skill1 on/);
  assert.match(line, /Skill One — does a thing$/);
  const long = formatCustRow({ ...rows[1], description: "x".repeat(300) });
  assert.ok(long.length < 220);
});
