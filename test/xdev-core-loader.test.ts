// The lane core loader (src/xdev/core-loader.ts): the pin that ships in this package, the resolution order, file-by-file
// verification, and the two pre-flight refusals. CL-1..CL-6 need no core and always run (the public configuration); CL-7..CL-9
// exercise a real installed core and run only where one resolves (see test/xdev-core.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LANE_COMMANDS } from "../src/xdev/cli-xdev.js";
import {
  CORE_BINDINGS, CORE_META_FILE, CORE_PATH_ENV, CoreRefusal, FLEET_CHECKOUT_ENV, FLEET_CORE_DIR, PIN_FILE, USER_CORE_DIR, loadXdevCore, parsePin,
  pinDigest, readPin, resolveCore, verifyCore,
} from "../src/xdev/core-loader.js";
import { CORE, laneTest } from "./xdev-core.js";
import { CLI, ROOT, TSX, makeWorld } from "./xdev-world.js";

const sha256 = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");
const tmp = (tag: string): string => mkdtempSync(join(tmpdir(), `xdev-core-loader-${tag}-`));

/** Runs the real CLI with a controlled environment: no inherited core variables, the given HOME and state dir. */
function run(args: string[], env: Record<string, string | undefined>): { status: number | null; stdout: string; stderr: string; json: any } {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base[CORE_PATH_ENV];
  delete base[FLEET_CHECKOUT_ENV];
  const r = spawnSync(process.execPath, ["--import", TSX, CLI, ...args], { encoding: "utf8", env: { ...base, ...env } as NodeJS.ProcessEnv, cwd: ROOT, timeout: 120_000 });
  let json: any;
  try { json = JSON.parse(r.stdout); } catch { json = undefined; }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

/** Every lane command with plausible arguments (the refusal must come before any argument is used). */
function laneInvocations(root: string, file: string): string[][] {
  const all: string[][] = [
    ["lane-init", "--root", root, "--config-file", file],
    ["lane-open", "--root", root],
    ["lane-status", "--root", root],
    ["lane-post", "--root", root, "--class", "notify", "--body-type", "note", "--body-file", file],
    ["lane-propose", "--root", root, "--proposal-file", file],
    ["lane-leg", "--root", root, "--proposal-id", "p-1"],
    ["lane-sync", "--root", root],
    ["lane-receipts", "--root", root],
    ["lane-audit", "--root", root],
    ["lane-attestation-post", "--root", root, "--payload-file", file],
    ["lane-revocation-post", "--root", root, "--payload-file", file],
    ["lane-render", "--root", root, "--corr-id", "01ARZ3NDEKTSV4RRFFQ69G5FAV"],
  ];
  assert.deepEqual(all.map((a) => a[0]).sort(), [...LANE_COMMANDS].sort(), "every lane command is covered");
  return all;
}

/** A fake core directory and a pin that matches it exactly (for the verification and loading mechanics without a real core). */
function fakeCore(dir: string, files: Record<string, string>): string {
  const hashes: Record<string, string> = {};
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, ...p.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...p.split("/")), text);
    hashes[p] = sha256(text);
  }
  const lines = ["# fake pin", "core fake-core", "version 9.9.9", "interface xdev-core/1", "entry lib/entry.js", `digest ${pinDigest(hashes)}`];
  for (const p of Object.keys(hashes).sort()) lines.push(`${hashes[p]}  ${p}`);
  return lines.join("\n") + "\n";
}

test("CL-1 the pin ships inside the package (root file, in `files`, outside src/), parses strictly and its digest recomputes", () => {
  assert.equal(PIN_FILE, join(ROOT, "xdev-core.pin"));
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] };
  assert.ok(pkg.files.includes("xdev-core.pin"), "the pin is in the npm files whitelist");
  const pin = readPin();
  assert.equal(pin.core, "xdev-core");
  assert.equal(pin.interface, "xdev-core/1");
  assert.match(pin.version, /^\d+\.\d+\.\d+$/);
  assert.match(pin.digest, /^[0-9a-f]{64}$/);
  assert.ok(pin.entry in pin.files);
  assert.equal(pinDigest(pin.files), pin.digest);
  assert.ok(Object.keys(pin.files).every((p) => p.startsWith("lib/")));
  // strictness: each defect is refused
  const good = readFileSync(PIN_FILE, "utf8");
  const firstFile = good.split("\n").find((l) => /^[0-9a-f]{64} {2}/.test(l)) as string;
  const bad: [string, string, RegExp][] = [
    ["digest edited", good.replace(/^digest [0-9a-f]{64}$/m, `digest ${"0".repeat(64)}`), /digest does not match/],
    ["file hash edited", good.replace(firstFile, `${"f".repeat(64)}${firstFile.slice(64)}`), /digest does not match/],
    ["path listed twice", good + firstFile + "\n", /listed twice/],
    ["unsafe path", good + `${"a".repeat(64)}  lib/../../etc/x.js\n`, /unsafe path/],
    ["no entry line", good.replace(/^entry .*$/m, ""), /no entry line/],
    ["entry not listed", good.replace(/^entry .*$/m, "entry lib/absent.js"), /not listed/],
    ["unknown line", good + "fetch https://example.invalid/pin\n", /unreadable line/],
    ["header twice", good + "version 0.0.1\n", /given twice/],
  ];
  for (const [what, text, re] of bad) assert.throws(() => parsePin(text), re, what);
});

test("CL-2 resolution order: AHP_XDEV_CORE_PATH, then ~/.ahp/xdev-core/, then the configured fleet checkout; an explicit path never falls through", () => {
  const t = tmp("resolve");
  try {
    const home = join(t, "home");
    const envCore = join(t, "pinned");
    const fleet = join(t, "fleet-checkout");
    mkdirSync(join(home, USER_CORE_DIR), { recursive: true });
    mkdirSync(envCore, { recursive: true });
    mkdirSync(join(fleet, FLEET_CORE_DIR), { recursive: true });
    const all = { [CORE_PATH_ENV]: envCore, [FLEET_CHECKOUT_ENV]: fleet };
    assert.equal(resolveCore(all, home).source, "env");
    assert.equal(resolveCore(all, home).dir, envCore);
    assert.deepEqual(resolveCore({ [FLEET_CHECKOUT_ENV]: fleet }, home), { source: "user", dir: join(home, USER_CORE_DIR), tried: [{ source: "user", path: join(home, USER_CORE_DIR) }] });
    const emptyHome = join(t, "empty-home");
    mkdirSync(emptyHome);
    assert.equal(resolveCore({ [FLEET_CHECKOUT_ENV]: fleet }, emptyHome).source, "fleet");
    assert.equal(resolveCore({ [FLEET_CHECKOUT_ENV]: fleet }, emptyHome).dir, join(fleet, FLEET_CORE_DIR));
    // the fleet location is tried only when configured
    assert.throws(() => resolveCore({}, emptyHome), (e: unknown) => e instanceof CoreRefusal && e.code === "core-unresolved" && (e.detail.tried as unknown[]).length === 1);
    // an empty variable is unset
    assert.equal(resolveCore({ [CORE_PATH_ENV]: "" }, home).source, "user");
    // an explicit path that names nothing refuses, even though the user install exists
    assert.throws(() => resolveCore({ [CORE_PATH_ENV]: join(t, "typo") }, home), (e: unknown) => e instanceof CoreRefusal && e.code === "core-unresolved" && /no other location is tried/.test(e.message));
    // a file is not a core location
    writeFileSync(join(t, "file"), "x");
    assert.throws(() => resolveCore({ [CORE_PATH_ENV]: join(t, "file") }, home), /names no core install/);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("CL-3 verification is file by file: exact match passes (metadata ignored); a changed, missing, extra, non-regular or unreadable file refuses core-hash-mismatch", () => {
  const t = tmp("verify");
  try {
    const files = { "lib/package.json": '{"type":"module"}\n', "lib/entry.js": "export const A = 1;\n", "lib/sub/b.js": "export const B = 2;\n" };
    const fresh = (): { dir: string; pin: ReturnType<typeof parsePin> } => {
      const dir = join(t, `core-${Math.random().toString(16).slice(2)}`);
      const pin = parsePin(fakeCore(dir, files));
      writeFileSync(join(dir, CORE_META_FILE), '{"informational":true}');
      return { dir, pin };
    };
    const mismatch = (fn: () => unknown, key: string, path: string): void => {
      assert.throws(fn, (e: unknown) => e instanceof CoreRefusal && e.code === "core-hash-mismatch" && (e.detail[key] as string[]).includes(path), `${key} ${path}`);
    };
    let c = fresh();
    const bytes = verifyCore(c.dir, c.pin);
    assert.deepEqual([...bytes.keys()].sort(), Object.keys(files).sort());
    c = fresh(); writeFileSync(join(c.dir, "lib", "entry.js"), "export const A = 2;\n");
    mismatch(() => verifyCore(c.dir, c.pin), "changed", "lib/entry.js");
    c = fresh(); rmSync(join(c.dir, "lib", "sub", "b.js"));
    mismatch(() => verifyCore(c.dir, c.pin), "missing", "lib/sub/b.js");
    c = fresh(); writeFileSync(join(c.dir, "lib", "extra.js"), "export {};\n");
    mismatch(() => verifyCore(c.dir, c.pin), "unexpected", "lib/extra.js");
    c = fresh(); rmSync(join(c.dir, "lib", "sub", "b.js")); symlinkSync(join(t, "elsewhere.js"), join(c.dir, "lib", "sub", "b.js"));
    mismatch(() => verifyCore(c.dir, c.pin), "irregular", "lib/sub/b.js");
    // The two unreadable cases below bind only where permission bits
    // bind: root reads through mode 000, so as root they cannot refuse.
    // Gate them on non-root (CI runners exercise them in full).
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (!asRoot) {
      c = fresh(); chmodSync(join(c.dir, "lib", "entry.js"), 0o000);
      mismatch(() => verifyCore(c.dir, c.pin), "irregular", "lib/entry.js (unreadable)");
      chmodSync(join(c.dir, "lib", "entry.js"), 0o600);
      c = fresh(); chmodSync(join(c.dir, "lib", "sub"), 0o000);
      try { mismatch(() => verifyCore(c.dir, c.pin), "irregular", "(unreadable)"); } finally { chmodSync(join(c.dir, "lib", "sub"), 0o700); }
    }
    c = fresh(); writeFileSync(join(c.dir, CORE_META_FILE), "anything at all");
    assert.equal(verifyCore(c.dir, c.pin).size, 3, "the install's own metadata file is never read for trust");
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("CL-4 no core anywhere: every lane command refuses core-unresolved before doing anything (no workspace, no keys); human and --json", () => {
  const t = tmp("nocore");
  try {
    const home = join(t, "home");
    const state = join(t, "state");
    mkdirSync(home);
    const file = join(t, "input.json");
    writeFileSync(file, "{}");
    const root = join(t, "workspace");
    for (const args of laneInvocations(root, file)) {
      const r = run([...args, "--json"], { HOME: home, AHP_DEVTUNNEL_HOME: state });
      assert.equal(r.status, 1, `${args[0]} exits 1`);
      assert.equal(r.json?.error, "core-unresolved", `${args[0]}: ${r.stdout}${r.stderr}`);
      assert.match(r.json.message, new RegExp(`^${args[0]}: no lane core found`));
      assert.deepEqual(r.json.tried, [{ source: "user", path: join(home, USER_CORE_DIR) }]);
      assert.ok(!existsSync(root), `${args[0]} wrote no workspace`);
      assert.ok(!existsSync(join(state, "xdev-keys")), `${args[0]} created no keys`);
    }
    const human = run(["lane-open", "--root", root], { HOME: home, AHP_DEVTUNNEL_HOME: state });
    assert.equal(human.status, 1);
    assert.equal(human.stdout, "");
    assert.match(human.stderr, /^lane-open: no lane core found .*\[core-unresolved\]$/m);
    // the explicit pin naming nothing is the same refusal, and names the variable
    const pinned = run(["lane-status", "--root", root, "--json"], { HOME: home, AHP_DEVTUNNEL_HOME: state, [CORE_PATH_ENV]: join(t, "nowhere") });
    assert.equal(pinned.json?.error, "core-unresolved");
    assert.match(pinned.json.message, /AHP_XDEV_CORE_PATH names no core install/);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("CL-5 a core that differs from the pin: every lane command refuses core-hash-mismatch, nothing is written, and the foreign code never runs", () => {
  const t = tmp("tampered");
  try {
    const home = join(t, "home");
    const state = join(t, "state");
    mkdirSync(home);
    const marker = join(t, "foreign-code-ran");
    const core = join(t, "core");
    mkdirSync(join(core, "lib", "xdev"), { recursive: true });
    writeFileSync(join(core, "lib", "package.json"), '{"type":"module"}\n');
    writeFileSync(join(core, "lib", "xdev", "core-interface.js"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); export const XDEV_CORE_INTERFACE = "xdev-core/1";\n`);
    writeFileSync(join(core, CORE_META_FILE), "{}");
    const file = join(t, "input.json");
    writeFileSync(file, "{}");
    const root = join(t, "workspace");
    const pin = readPin();
    for (const args of laneInvocations(root, file)) {
      const r = run([...args, "--json"], { HOME: home, AHP_DEVTUNNEL_HOME: state, [CORE_PATH_ENV]: core });
      assert.equal(r.status, 1, `${args[0]} exits 1`);
      assert.equal(r.json?.error, "core-hash-mismatch", `${args[0]}: ${r.stdout}${r.stderr}`);
      assert.deepEqual(r.json.expected, { core: pin.core, version: pin.version, digest: pin.digest });
      assert.ok(r.json.changed.includes("lib/xdev/core-interface.js") || r.json.missing.length > 0);
      assert.ok(!existsSync(root), `${args[0]} wrote no workspace`);
      assert.ok(!existsSync(join(state, "xdev-keys")), `${args[0]} created no keys`);
    }
    assert.ok(!existsSync(marker), "no byte of the unverified core was executed");
    // the same core found at the per-user location refuses the same way
    cpSync(core, join(home, USER_CORE_DIR), { recursive: true });
    const user = run(["lane-sync", "--root", root], { HOME: home, AHP_DEVTUNNEL_HOME: state });
    assert.equal(user.status, 1);
    assert.match(user.stderr, /does not match the pin in this release .*\[core-hash-mismatch\]$/m);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("CL-6 the core is lane-only: other commands never resolve it; a verified load runs the staged copy and leaves no stage behind", async () => {
  const t = tmp("lane-only");
  try {
    const bogus = join(t, "bogus-core");
    mkdirSync(bogus);
    writeFileSync(join(bogus, "junk.js"), "throw new Error('loaded')");
    const v = run(["--version"], { HOME: join(t, "nohome"), [CORE_PATH_ENV]: bogus });
    assert.equal(v.status, 0, v.stderr);
    // The loading mechanics, shown with fake cores and matching fake pins. A process that already holds the real core returns it from
    // its once-per-process cache, so these run in the core-free configuration; CL-9 is the same evidence for the real core.
    if (CORE.ok) return;
    // A fake core with a matching fake pin: the interface check refuses one that lacks the bound names...
    const partial = join(t, "partial");
    const partialPin = join(t, "partial.pin");
    writeFileSync(partialPin, fakeCore(partial, { "lib/package.json": '{"type":"module"}\n', "lib/entry.js": 'export const XDEV_CORE_INTERFACE = "xdev-core/1"; export const XDEV_CORE_VERSION = "9.9.9";\n' }));
    await assert.rejects(loadXdevCore({ env: { [CORE_PATH_ENV]: partial }, pinFile: partialPin }), (e: unknown) => e instanceof CoreRefusal && e.code === "core-hash-mismatch" && (e.detail.absent as string[]).length === CORE_BINDINGS.length);
    // ...and a complete one is imported from a private stage, not from the install, and the stage is removed afterwards.
    const full = join(t, "full");
    const fullPin = join(t, "full.pin");
    const names = CORE_BINDINGS.map((n) => `export const ${n} = ${JSON.stringify(n)};`).join("\n");
    writeFileSync(fullPin, fakeCore(full, { "lib/package.json": '{"type":"module"}\n', "lib/entry.js": `export const XDEV_CORE_INTERFACE = "xdev-core/1"; export const XDEV_CORE_VERSION = "9.9.9"; export const HERE = import.meta.url;\n${names}\n` }));
    const stageRoot = join(t, "stage-root");
    mkdirSync(stageRoot);
    const prev = process.env.TMPDIR;
    process.env.TMPDIR = stageRoot;
    try {
      const lc = await loadXdevCore({ env: { [CORE_PATH_ENV]: full }, pinFile: fullPin });
      assert.equal(lc.source, "env");
      assert.ok(String(lc.module.HERE).startsWith(`file://${realpathSync(stageRoot)}/ahp-xdev-core-`), `executed from the stage: ${String(lc.module.HERE)}`);
      assert.ok(!String(lc.module.HERE).includes(realpathSync(full)), "never executed from the install directory");
      assert.deepEqual(readdirSync(stageRoot), [], "the stage is removed once the import settles");
    } finally { if (prev === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prev; }
  } finally { rmSync(t, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- with a real installed core

/** The resolved real core's directory (these tests are skipped when none resolves). */
function realCoreDir(): string {
  if (!CORE.ok) throw new Error(CORE.reason);
  return CORE.core.dir;
}

laneTest("CL-7 all three resolution paths with the real core: an explicit path, the per-user install, a fleet checkout; precedence holds", () => {
  const w = makeWorld();
  const t = tmp("paths");
  try {
    const pin = readPin();
    const envCore = join(t, "pinned-core");
    const home = join(t, "home");
    const fleet = join(t, "fleet-checkout");
    const emptyHome = join(t, "empty-home");
    mkdirSync(emptyHome);
    cpSync(realCoreDir(), envCore, { recursive: true });
    cpSync(realCoreDir(), join(home, USER_CORE_DIR), { recursive: true });
    cpSync(realCoreDir(), join(fleet, FLEET_CORE_DIR), { recursive: true });
    const status = (env: Record<string, string>): any => {
      const r = run(["lane-status", "--root", w.a.root, "--json"], { AHP_DEVTUNNEL_HOME: w.a.home, ...env });
      assert.equal(r.status, 0, r.stderr);
      return r.json.core;
    };
    const expectCore = (c: any, source: string, dir: string): void => {
      assert.deepEqual(c, { source, dir, core: pin.core, version: pin.version, interface: pin.interface, digest: pin.digest });
    };
    expectCore(status({ HOME: home, [CORE_PATH_ENV]: envCore, [FLEET_CHECKOUT_ENV]: fleet }), "env", envCore);
    expectCore(status({ HOME: home, [FLEET_CHECKOUT_ENV]: fleet }), "user", join(home, USER_CORE_DIR));
    expectCore(status({ HOME: emptyHome, [FLEET_CHECKOUT_ENV]: fleet }), "fleet", join(fleet, FLEET_CORE_DIR));
    // the human status line names the bound core
    const human = run(["lane-status", "--root", w.a.root], { AHP_DEVTUNNEL_HOME: w.a.home, HOME: emptyHome, [FLEET_CHECKOUT_ENV]: fleet });
    assert.match(human.stdout, new RegExp(`core xdev-core ${pin.version.replace(/\./g, "\\.")} \\(xdev-core/1\\) from fleet: `));
  } finally { rmSync(t, { recursive: true, force: true }); w.cleanup(); }
});

laneTest("CL-8 a tampered copy of the real core: one edited byte, an extra file, a symlinked file — each refuses core-hash-mismatch naming the file", () => {
  const w = makeWorld();
  const t = tmp("real-tamper");
  try {
    const status = (dir: string): any => run(["lane-status", "--root", w.a.root, "--json"], { AHP_DEVTUNNEL_HOME: w.a.home, HOME: join(t, "nohome"), [CORE_PATH_ENV]: dir });
    const copy = (name: string): string => { const d = join(t, name); cpSync(realCoreDir(), d, { recursive: true }); return d; };
    const edited = copy("edited");
    const f = join(edited, "lib", "xdev", "receiver.js");
    const text = readFileSync(f, "utf8");
    writeFileSync(f, text.replace("admitted", "admittee"));
    let r = status(edited);
    assert.equal(r.json?.error, "core-hash-mismatch");
    assert.deepEqual(r.json.changed, ["lib/xdev/receiver.js"]);
    const extra = copy("extra");
    writeFileSync(join(extra, "lib", "xdev", "patch.js"), "export {};\n");
    r = status(extra);
    assert.equal(r.json?.error, "core-hash-mismatch");
    assert.deepEqual(r.json.unexpected, ["lib/xdev/patch.js"]);
    const linked = copy("linked");
    rmSync(join(linked, "lib", "canonical.js"));
    symlinkSync(join(realCoreDir(), "lib", "canonical.js"), join(linked, "lib", "canonical.js"));
    r = status(linked);
    assert.equal(r.json?.error, "core-hash-mismatch");
    assert.deepEqual(r.json.irregular, ["lib/canonical.js"]);
    // and the untouched copy loads
    assert.equal(status(copy("clean")).status, 0);
  } finally { rmSync(t, { recursive: true, force: true }); w.cleanup(); }
});

laneTest("CL-9 a lane command stages the verified real core privately and removes the stage before it exits", () => {
  const w = makeWorld();
  const t = tmp("stage");
  try {
    const stageRoot = join(t, "tmp");
    mkdirSync(stageRoot);
    const r = run(["lane-status", "--root", w.a.root, "--json"], { AHP_DEVTUNNEL_HOME: w.a.home, HOME: join(t, "nohome"), [CORE_PATH_ENV]: realCoreDir(), TMPDIR: stageRoot });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readdirSync(stageRoot).filter((n) => n.startsWith("ahp-xdev-core-")), []);
  } finally { rmSync(t, { recursive: true, force: true }); w.cleanup(); }
});
