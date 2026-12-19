import { test } from "node:test"; import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GateFilesError, flagContent, withSendGate, withSpawnGate, withWriteFlag, withWriteGateFiles } from "../src/gate-files.js";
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

test("gate files: refuses to stomp an existing .write-enabled held by a live pid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  writeFileSync(join(dir, ".write-enabled"), flagContent("live-owner", process.pid));
  await assert.rejects(withWriteGateFiles(dir, SESSION_URI, async () => "never"),
    (e: unknown) => e instanceof GateFilesError && /\.write-sessions/.test(e.message) && /permanent allowlist entry/.test(e.message),
    "the refusal names the .write-sessions cleanup a stale flag needs alongside it");
  assert.equal(existsSync(join(dir, ".write-enabled")), true, "pre-existing flag untouched");
});

// Gate lifecycle: signal-triggered restore, and dry-run opens no gates.
const listenerCounts = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];

for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  test(`gate files: ${sig} restores byte-for-byte, then exits ${code}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
    const prior = `# keep me\r\n${OTHER_URI}`; // no trailing newline, CRLF: exact bytes must survive
    writeFileSync(join(dir, ".write-sessions"), prior);
    const before = listenerCounts();
    const exits: number[] = [];
    await withWriteGateFiles(dir, SESSION_URI, async () => {
      assert.equal(existsSync(join(dir, ".write-enabled")), true);
      assert.notEqual(readFileSync(join(dir, ".write-sessions"), "utf8"), prior);
      process.emit(sig, sig);
      assert.deepEqual(exits, [code]);
      assert.equal(existsSync(join(dir, ".write-enabled")), false);
      assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), prior);
    }, { exit: (c) => exits.push(c) });
    assert.deepEqual(exits, [code], "finally does not restore/exit twice");
    assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), prior);
    assert.deepEqual(listenerCounts(), before, "signal handlers removed");
  });
}

test("gate files: signal with no prior sessions file removes the created one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  const exits: number[] = [];
  await withWriteGateFiles(dir, SESSION_URI, async () => {
    process.emit("SIGTERM", "SIGTERM");
    assert.equal(existsSync(join(dir, ".write-enabled")), false);
    assert.equal(existsSync(join(dir, ".write-sessions")), false);
  }, { exit: (c) => exits.push(c) });
  assert.deepEqual(exits, [143]);
});

test("write flag: SIGINT removes .write-enabled, exits 130, handlers removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-spawn-"));
  const before = listenerCounts();
  const exits: number[] = [];
  await withWriteFlag(dir, async () => {
    assert.equal(existsSync(join(dir, ".write-enabled")), true);
    process.emit("SIGINT", "SIGINT");
    assert.equal(existsSync(join(dir, ".write-enabled")), false);
  }, { exit: (c) => exits.push(c) });
  assert.deepEqual(exits, [130]);
  assert.deepEqual(listenerCounts(), before);
});

test("dry-run: send gate creates no gate files and passes no writeGate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  const before = listenerCounts();
  const gate = await withSendGate(dir, SESSION_URI, true, async (g) => {
    assert.equal(existsSync(join(dir, ".write-enabled")), false);
    assert.equal(existsSync(join(dir, ".write-sessions")), false);
    assert.deepEqual(listenerCounts(), before, "no signal handlers in dry-run");
    return g;
  });
  assert.equal(gate, undefined);
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
  assert.equal(existsSync(join(dir, ".write-sessions")), false);
});

test("dry-run: send gate leaves a pre-existing .write-sessions untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  writeFileSync(join(dir, ".write-sessions"), `${OTHER_URI}\n`);
  await withSendGate(dir, SESSION_URI, true, async () => {
    assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), `${OTHER_URI}\n`);
  });
  assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), `${OTHER_URI}\n`);
});

test("dry-run: spawn gate creates no flag file and passes no writeGate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-spawn-"));
  const gate = await withSpawnGate(dir, [SESSION_URI], true, async (g) => {
    assert.equal(existsSync(join(dir, ".write-enabled")), false);
    return g;
  });
  assert.equal(gate, undefined);
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
});

test("non-dry-run: send/spawn gates open during fn with an enabled gate, closed after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-gate-"));
  const sendGate = await withSendGate(dir, SESSION_URI, false, async (g) => {
    assert.equal(existsSync(join(dir, ".write-enabled")), true);
    return g;
  });
  assert.equal(sendGate?.enabled, true);
  const spawnGate = await withSpawnGate(dir, [SESSION_URI], false, async (g) => {
    assert.equal(existsSync(join(dir, ".write-enabled")), true);
    return g;
  });
  assert.equal(spawnGate?.enabled, true);
  assert.ok(spawnGate?.channels.has(SESSION_URI));
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
  assert.equal(existsSync(join(dir, ".write-sessions")), false);
});

test("gate files: invalid-UTF-8 .write-sessions restored byte-for-byte (normal + signal)", async () => {
  const prior = Buffer.concat([Buffer.from(`# keep\n${OTHER_URI}\n`), Buffer.from([0xff, 0xfe, 0xc3, 0x28, 0x80])]); // no trailing newline
  for (const viaSignal of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
    writeFileSync(join(dir, ".write-sessions"), prior);
    const exits: number[] = [];
    await withWriteGateFiles(dir, SESSION_URI, async () => {
      const during = readFileSync(join(dir, ".write-sessions"));
      assert.ok(during.subarray(0, prior.length).equals(prior), "prior bytes preserved while appended");
      assert.ok(loadWriteGate(dir).sessionUris.has(SESSION_URI));
      if (viaSignal) {
        process.emit("SIGTERM", "SIGTERM");
        assert.ok(readFileSync(join(dir, ".write-sessions")).equals(prior));
      }
    }, { exit: (c) => exits.push(c) });
    assert.ok(readFileSync(join(dir, ".write-sessions")).equals(prior), `byte-exact restore (viaSignal=${viaSignal})`);
    assert.deepEqual(exits, viaSignal ? [143] : []);
  }
});

// ---- exclusive create (O_EXCL) + ownership-checked cleanup ----

test("gate files: the flag carries an owner token (0600) while the gate is up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  await withWriteFlag(dir, async () => {
    const p = join(dir, ".write-enabled");
    assert.ok(readFileSync(p, "utf8").trim().length > 0, "flag holds an owner token, not an empty file");
    assert.equal(statSync(p).mode & 0o777, 0o600);
  });
  assert.equal(existsSync(join(dir, ".write-enabled")), false, "own flag removed by cleanup");
});

test("gate files: cleanup leaves a later send's flag AND sessions file standing (ownership lost)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-send-"));
  await withWriteGateFiles(dir, SESSION_URI, async () => {
    // This call's flag is removed as stale mid-send and another send
    // creates its own gate: our cleanup must not remove the new flag,
    // and must not restore the sessions file either — once ownership
    // is lost the file is the later send's state, and restoring this
    // call's snapshot would clobber the session line that send added.
    writeFileSync(join(dir, ".write-enabled"), "another-owner\n");
    writeFileSync(join(dir, ".write-sessions"), `${SESSION_URI}\n${OTHER_URI}\n`);
  });
  assert.equal(readFileSync(join(dir, ".write-enabled"), "utf8"), "another-owner\n");
  assert.equal(readFileSync(join(dir, ".write-sessions"), "utf8"), `${SESSION_URI}\n${OTHER_URI}\n`, "the later send's sessions state survives untouched");
});

test("gate files: two processes racing for the flag — exactly one wins (O_EXCL)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-race-"));
  const scriptDir = mkdtempSync(join(tmpdir(), "ahp-race-script-"));
  const script = join(scriptDir, "race.ts");
  const gateFilesUrl = new URL("../src/gate-files.ts", import.meta.url).href;
  writeFileSync(script, [
    `import { withWriteFlag } from ${JSON.stringify(gateFilesUrl)};`,
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "const dir = process.argv[2] as string;",
    "void (async () => {",
    // Barrier: announce readiness, then wait for the parent's go signal so
    // both children attempt the flag together regardless of boot-time skew.
    '  writeFileSync(join(dir, "ready-" + process.pid), "");',
    '  const go = join(dir, "go");',
    '  const deadline = Date.now() + 30000;',
    "  while (!existsSync(go)) { if (Date.now() > deadline) { console.log(\"NO-GO\"); return; } await new Promise((r) => setTimeout(r, 25)); }",
    "  try { await withWriteFlag(dir, async () => { await new Promise((r) => setTimeout(r, 700)); }); console.log(\"WON\"); }",
    "  catch { console.log(\"LOST\"); }",
    "})();",
  ].join("\n"));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const runChild = () => new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ["--import", "tsx", script, dir], { cwd: root }, (e, stdout) => (e ? reject(e) : resolve(stdout.trim())));
  });
  const pending = [runChild(), runChild()];
  const readyDeadline = Date.now() + 30000;
  while (readdirSync(dir).filter((f) => f.startsWith("ready-")).length < 2) {
    assert.ok(Date.now() < readyDeadline, "both children announced readiness");
    await new Promise((r) => setTimeout(r, 25));
  }
  writeFileSync(join(dir, "go"), "");
  const results = await Promise.all(pending);
  assert.deepEqual([...results].sort(), ["LOST", "WON"], "exactly one process holds the gate");
  assert.equal(existsSync(join(dir, ".write-enabled")), false, "the winner cleaned up its own flag");
});
