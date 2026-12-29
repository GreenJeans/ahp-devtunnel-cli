import { test } from "node:test"; import assert from "node:assert/strict";
import { buildCreateSessionParams, parseSpawnSpec } from "../src/cli.js";
import { CliError } from "../src/json-output.js";
import { SPAWN_SPEC_KEYS, workingDirectoriesMismatch } from "../src/spawn-spec.js";

test("spawn-spec config passes through verbatim to createSession", () => {
  const p = buildCreateSessionParams("ahp-session:/abc", { provider: "copilotcli", workingDirectories: ["/x"], config: { autoApprove: "autoApprove" } });
  assert.equal(p.channel, "ahp-session:/abc");
  assert.equal(p.provider, "copilotcli");
  assert.deepEqual(p.workingDirectories, ["/x"]);
  assert.deepEqual(p.config, { autoApprove: "autoApprove" });
});

test("spawn-spec without config carries no config key", () => {
  const p = buildCreateSessionParams("ahp-session:/abc", { provider: "copilotcli" });
  assert.equal("config" in p, false);
  assert.equal("provider" in p, true);
});

test("spawn-spec with empty config still passes it (explicit beats absent)", () => {
  const p = buildCreateSessionParams("ahp-session:/abc", { config: {} });
  assert.deepEqual(p.config, {});
});

test("spawn-spec with empty workingDirectories omits the key (unlike empty config)", () => {
  const p = buildCreateSessionParams("ahp-session:/abc", { workingDirectories: [], config: {} });
  assert.equal("workingDirectories" in p, false);
  assert.deepEqual(p.config, {});
});

test("spawn-spec unknown config keys pass through verbatim", () => {
  const config = { model: "m-fast", contextSize: 200000, nested: { a: [1, 2] }, unknownKey: null };
  assert.deepEqual(buildCreateSessionParams("ahp-session:/abc", { config }).config, config);
});

const USAGE = (re: RegExp) => (e: unknown) => e instanceof CliError && e.code === "usage" && re.test(e.message);

test("parseSpawnSpec accepts a well-formed spec", () => {
  const spec = { provider: "copilotcli", workingDirectories: ["/x"], agent: "reviewer", config: { autoApprove: "autoApprove" } };
  assert.deepEqual(parseSpawnSpec(JSON.stringify(spec), "spec.json"), spec);
  assert.deepEqual(parseSpawnSpec("{}", "spec.json"), {});
});

test("parseSpawnSpec: invalid JSON is a usage error", () => {
  assert.throws(() => parseSpawnSpec("{not json", "spec.json"), USAGE(/spec file is not valid JSON: spec\.json/));
});

test("parseSpawnSpec: non-object spec is a usage error", () => {
  for (const text of ["null", "[]", "\"copilotcli\"", "42", "true"]) {
    assert.throws(() => parseSpawnSpec(text, "spec.json"), USAGE(/spec file must be a JSON object/), text);
  }
});

test("parseSpawnSpec: non-object config is a usage error", () => {
  for (const config of [null, [], "autoApprove", 1]) {
    assert.throws(() => parseSpawnSpec(JSON.stringify({ config }), "spec.json"), USAGE(/"config" must be a JSON object/), JSON.stringify(config));
  }
});

test("parseSpawnSpec: workingDirectories must be an array of strings", () => {
  for (const wd of ["/x", ["/x", 1], { 0: "/x" }, null]) {
    assert.throws(() => parseSpawnSpec(JSON.stringify({ workingDirectories: wd }), "spec.json"), USAGE(/"workingDirectories" must be an array of strings/), JSON.stringify(wd));
  }
});

test("parseSpawnSpec: provider and agent must be strings", () => {
  assert.throws(() => parseSpawnSpec(JSON.stringify({ provider: 1 }), "spec.json"), USAGE(/"provider" must be a string/));
  assert.throws(() => parseSpawnSpec(JSON.stringify({ agent: ["a"] }), "spec.json"), USAGE(/"agent" must be a string/));
});

test("parseSpawnSpec: unknown top-level keys are refused, all named, with the accepted set", () => {
  const accepted = /\(accepted: title, provider, workingDirectories, agent, config, build\)/;
  for (const key of ["cwd", "workingDirectory", "workingDirectorys", "Title", "__proto__"]) {
    const text = `{"provider": "copilotcli", ${JSON.stringify(key)}: "/x"}`;
    assert.throws(() => parseSpawnSpec(text, "spec.json"), USAGE(new RegExp(`unknown top-level key "${key}" `)), key);
    assert.throws(() => parseSpawnSpec(text, "spec.json"), USAGE(accepted), key);
  }
  assert.throws(() => parseSpawnSpec(JSON.stringify({ cwd: "/x", title: "ok", modle: "m" }), "spec.json"), USAGE(/unknown top-level keys "cwd", "modle" \(accepted: /));
});

test("parseSpawnSpec: a spec using every accepted key parses unchanged; unknown keys inside config stay the host's business", () => {
  const spec = {
    title: "T", provider: "copilotcli", workingDirectories: ["/x"], agent: "reviewer", config: { cwd: "/y", anything: 1 },
    build: { name: "demo", room: "r", artifact: "/home/u/DONE.md", doneCondition: "DONE.md lands" },
  };
  assert.deepEqual(Object.keys(spec), [...SPAWN_SPEC_KEYS]);
  assert.deepEqual(parseSpawnSpec(JSON.stringify(spec), "spec.json"), spec);
});

test("workingDirectoriesMismatch: same folders match across path/URI spellings; anything else names the session", () => {
  const S = "ahp-session:/abc";
  const check = (requested: string[] | undefined, recorded: unknown) => workingDirectoriesMismatch(S, { ...(requested ? { workingDirectories: requested } : {}) }, { workingDirectories: recorded });
  for (const [req, rec] of [
    [["/srv/a b"], ["file:///srv/a%20b"]],
    [["file:///srv/a"], ["/srv/a/"]],
    [["C:\\work\\x"], ["file:///c%3A/work/x"]],
    [["/a", "/b"], ["file:///a", "file:///b"]],
    [["/"], ["file:///"]],
  ]) assert.equal(check(req, rec), null, JSON.stringify([req, rec]));
  // Nothing requested, nothing to check.
  assert.equal(check(undefined, undefined), null); assert.equal(check([], ["/host-default"]), null);
  for (const [req, rec] of [
    [["/a"], undefined], [["/a"], []], [["/a"], ["/b"]], [["/a", "/b"], ["/a"]], [["/a"], ["/a", "/b"]], [["/a", "/b"], ["/b", "/a"]],
    [["/a"], ["/A"]], [["/"], ["/a"]],
  ] as [string[], unknown][]) {
    const m = check(req, rec);
    assert.ok(m, JSON.stringify([req, rec])); assert.ok(m.message.includes(S)); assert.equal(m.extra.session, S);
  }
});
