import { test } from "node:test"; import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { GateFilesError, withWriteGateFiles } from "../src/gate-files.js";
import { loadWriteGate } from "../src/capability.js";

const SESSION_URI = "ahp-session:/3702c2a9-1071-4730-b12e-249236646373";
const OTHER_URI = "ahp-session:/00000000-0000-0000-0000-000000000001";

test("gate files: up during fn, restored byte-for-byte after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  writeFileSync(join(dir, ".write-sessions"), `# keep me\n${OTHER_URI}\n`);
  const inside = await withWriteGateFiles(dir, SESSION_URI, async () => loadWriteGate(dir));
  assert.equal(inside.gate.enabled, true);
  assert.ok(inside.sessionUris.has(SESSION_URI)); assert.ok(inside.sessionUris.has(OTHER_URI));
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
  assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), `# keep me\n${OTHER_URI}\n`);
});

test("gate files: created sessions file is removed after; fn throw still restores", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  await assert.rejects(withWriteGateFiles(dir, SESSION_URI, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
  assert.equal(existsSync(join(dir, ".write-sessions")), false);
});

test("gate files: already-listed session is not duplicated or removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  writeFileSync(join(dir, ".write-sessions"), `${SESSION_URI}\n`);
  await withWriteGateFiles(dir, SESSION_URI, async () => {
    assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), `${SESSION_URI}\n`);
  });
  assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), `${SESSION_URI}\n`);
});

test("gate files: refuses to stomp an existing .write-enabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  writeFileSync(join(dir, ".write-enabled"), "");
  await assert.rejects(withWriteGateFiles(dir, SESSION_URI, async () => "never"), GateFilesError);
  assert.equal(existsSync(join(dir, ".write-enabled")), true, "pre-existing flag untouched");
});
