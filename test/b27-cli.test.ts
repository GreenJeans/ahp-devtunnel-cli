import { test } from "node:test"; import assert from "node:assert/strict";
import { COMMANDS, COMMAND_GROUPS, FlagError, validateFlags } from "../src/flags.js";
import { buildExecSpec, execTicketPreimage, generalUsage, JSON_COMMANDS } from "../src/cli.js";
import { canonicalJson, MUTATING_COMMANDS } from "../src/envelope.js";
import { relativeAge, statusGlyph } from "../src/map-session.js";

test("flags: toggle takes exactly two positionals; exec exactly one; other verbs none", () => {
  validateFlags("toggle", ["--tunnel", "spike", "ahp-session:/x", "plug1", "--dry-run"]);
  validateFlags("toggle", ["--url", "ws://127.0.0.1:9191", "ahp-session:/x", "plug1", "--off", "--confirm-sha256", "v1.x"]);
  assert.throws(() => validateFlags("toggle", ["--tunnel", "spike", "ahp-session:/x", "plug1", "extra", "--dry-run"]), FlagError);
  validateFlags("exec", ["--tunnel", "spike", "what is the capital of France?", "--dry-run"]);
  assert.throws(() => validateFlags("exec", ["--tunnel", "spike", "one", "two", "--dry-run"]), FlagError);
  // A value flag's value is not a positional.
  validateFlags("exec", ["--tunnel", "spike", "--agent", "ahp-agent:/a", "the question", "--dry-run"]);
  // Verbs without declared positionals still refuse stray arguments.
  assert.throws(() => validateFlags("prompt", ["--tunnel", "spike", "stray"]), FlagError);
  assert.throws(() => validateFlags("export", ["--tunnel", "spike", "stray"]), FlagError);
});

test("flags: the new verbs carry --json and the wire flag (via HOST)", () => {
  for (const cmd of ["export", "customizations", "toggle", "changes", "exec"]) {
    assert.ok(COMMANDS[cmd].bools.includes("--json"), `${cmd} --json`);
    assert.ok(COMMANDS[cmd].values.includes("--wire"), `${cmd} --wire`);
    assert.ok(JSON_COMMANDS.includes(cmd), `${cmd} in JSON_COMMANDS`);
  }
  assert.ok(COMMANDS.read.bools.includes("--full"));
});

test("grouped help: every command appears exactly once, under its group, groups in order", () => {
  const text = generalUsage();
  for (const g of COMMAND_GROUPS) assert.ok(text.includes(`  ${g.name}:`), `group ${g.name}`);
  const rendered = text.split("\n");
  for (const [name, spec] of Object.entries(COMMANDS)) {
    const line = `  ${spec.usage.replace(/^ahp-devtunnel-cli /, "")}`;
    assert.equal(rendered.filter((l) => l === line).length, 1, `${name} appears exactly once in help`);
  }
  assert.ok(text.indexOf("  Sessions:") < text.indexOf("  Turns:"));
  assert.ok(text.indexOf("  Turns:") < text.indexOf("  Answering:"));
  assert.ok(text.indexOf("  Answering:") < text.indexOf("  Harness:"));
  assert.ok(text.indexOf("  Harness:") < text.indexOf("  Hosts:"));
  // The group table itself covers every command (no silent Other bucket).
  const grouped = new Set(COMMAND_GROUPS.flatMap((g) => g.commands));
  assert.deepEqual([...grouped].sort(), Object.keys(COMMANDS).sort());
});

test("exec spec + ticket preimage: synthesized spec is canonical; text is bound", () => {
  assert.deepEqual(buildExecSpec(undefined), {});
  assert.deepEqual(buildExecSpec("ahp-agent:/a"), { agent: "ahp-agent:/a" });
  const specText = canonicalJson(buildExecSpec("ahp-agent:/a"));
  assert.equal(execTicketPreimage(specText, "hello?"), `${specText}\nhello?`);
  assert.notEqual(execTicketPreimage(specText, "hello?"), execTicketPreimage(specText, "goodbye?"));
  assert.notEqual(execTicketPreimage(specText, "hello?"), execTicketPreimage(canonicalJson(buildExecSpec(undefined)), "hello?"));
});

test("envelope: toggle and exec are mutating commands (action-logged attempts)", () => {
  assert.ok(MUTATING_COMMANDS.has("toggle"));
  assert.ok(MUTATING_COMMANDS.has("exec"));
  assert.ok(!MUTATING_COMMANDS.has("export"));
  assert.ok(!MUTATING_COMMANDS.has("customizations"));
  assert.ok(!MUTATING_COMMANDS.has("changes"));
});

test("glyphs + relative age (P3)", () => {
  assert.equal(statusGlyph({ ahpStatus: "idle", isRead: false, isArchived: false }), "○");
  assert.equal(statusGlyph({ ahpStatus: "in_progress", isRead: false, isArchived: false }), "●");
  assert.equal(statusGlyph({ ahpStatus: "input_needed", isRead: true, isArchived: false }), "◑");
  assert.equal(statusGlyph({ ahpStatus: "error", isRead: false, isArchived: false }), "✖");
  assert.equal(statusGlyph({ ahpStatus: "idle", isRead: false, isArchived: true }), "▣");
  assert.equal(statusGlyph({ ahpStatus: "unknown", isRead: false, isArchived: false }), "?");
  assert.equal(relativeAge(45_000), "45s");
  assert.equal(relativeAge(12 * 60_000), "12m");
  assert.equal(relativeAge(3 * 3_600_000), "3h");
  assert.equal(relativeAge(2 * 86_400_000), "2d");
  assert.equal(relativeAge(-5), "0s");
});
