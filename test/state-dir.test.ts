/** stateDir() resolver: AHP_DEVTUNNEL_HOME > XDG_DATA_HOME > platform
 *  default > legacy package-root fallback (never when the env override is
 *  set). 0700 dir, 0600 files. Plus --help/--version exit codes. */
import { test } from "node:test"; import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, statSync, writeFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os"; import { dirname, join } from "node:path"; import { fileURLToPath } from "node:url";
import { resolveStateDir, stateDir, statePath, LEGACY_DIR, APP_DIR_NAME } from "../src/state-dir.js";
import { setDisconnected, setConnected, isDisconnected, assertConnected, defaultFlagPath, DisconnectedError } from "../src/connection.js";
import { saveTokens } from "../src/token-store.js";
import { withWriteFlag, withWriteGateFiles } from "../src/gate-files.js";
import { Secret } from "../src/github-device-auth.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `ahp-state-${p}-`));
const mode = (p: string) => statSync(p).mode & 0o777;
const posix = process.platform !== "win32";

test("stateDir: AHP_DEVTUNNEL_HOME wins over XDG, platform and legacy files", () => {
  const legacyDir = tmp("legacy"); writeFileSync(join(legacyDir, ".disconnected"), "");
  const r = resolveStateDir({ env: { AHP_DEVTUNNEL_HOME: "/x/home", XDG_DATA_HOME: "/x/xdg" }, platform: "darwin", home: "/h", legacyDir });
  assert.deepEqual(r, { dir: "/x/home", source: "env" });
});

test("stateDir: XDG_DATA_HOME, then platform defaults (darwin / win32 / linux)", () => {
  const legacyDir = tmp("nolegacy");
  const o = { home: "/h", legacyDir };
  assert.equal(resolveStateDir({ ...o, env: { XDG_DATA_HOME: "/x/xdg" }, platform: "darwin" }).dir, join("/x/xdg", APP_DIR_NAME));
  assert.equal(resolveStateDir({ ...o, env: {}, platform: "darwin" }).dir, join("/h", "Library", "Application Support", APP_DIR_NAME));
  assert.equal(resolveStateDir({ ...o, env: { APPDATA: "/ad" }, platform: "win32" }).dir, join("/ad", APP_DIR_NAME));
  assert.equal(resolveStateDir({ ...o, env: {}, platform: "win32" }).dir, join("/h", "AppData", "Roaming", APP_DIR_NAME));
  assert.equal(resolveStateDir({ ...o, env: {}, platform: "linux" }).dir, join("/h", ".local", "share", APP_DIR_NAME));
});

test("stateDir: legacy package-root fallback only when the new dir is absent", () => {
  const legacyDir = tmp("legacy2"); const home = tmp("home");
  writeFileSync(join(legacyDir, ".tokens.json"), "{}");
  assert.deepEqual(resolveStateDir({ env: {}, platform: "linux", home, legacyDir }), { dir: legacyDir, source: "legacy" });
  mkdirSync(join(home, ".local", "share", APP_DIR_NAME), { recursive: true });
  assert.equal(resolveStateDir({ env: {}, platform: "linux", home, legacyDir }).source, "platform");
  assert.match(LEGACY_DIR, /ahp/); // package root
});

test("stateDir: legacy fallback prints a stderr notice", () => {
  const legacyDir = tmp("legacy3"); const home = tmp("home3");
  writeFileSync(join(legacyDir, ".disconnected"), "");
  const script = `import { stateDir } from ${JSON.stringify(join(ROOT, "src", "state-dir.ts"))};
    console.log(stateDir({ env: {}, platform: "linux", home: ${JSON.stringify(home)}, legacyDir: ${JSON.stringify(legacyDir)} }));`;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), legacyDir);
  assert.match(r.stderr, /notice: using legacy state files/);
  assert.match(r.stderr, /AHP_DEVTUNNEL_HOME/);
});

test("stateDir: creates the directory 0700; state files are 0600", { skip: !posix }, async () => {
  const base = tmp("perm"); const home = join(base, "nested", "home");
  const dir = stateDir({ env: { AHP_DEVTUNNEL_HOME: home } });
  assert.equal(dir, home); assert.equal(mode(dir), 0o700);
  const flag = join(dir, ".disconnected");
  setDisconnected(flag); assert.equal(mode(flag), 0o600);
  const tok = join(dir, ".tokens.json");
  await saveTokens(tok, { access: new Secret("a"), refresh: null, expiresAt: null }); assert.equal(mode(tok), 0o600);
  await withWriteGateFiles(dir, "ahp-session:/s1", async () => {
    assert.equal(mode(join(dir, ".write-enabled")), 0o600);
    assert.equal(mode(join(dir, ".write-sessions")), 0o600);
  });
  assert.equal(existsSync(join(dir, ".write-enabled")), false);
});

test("connection flag defaults to stateDir() and follows AHP_DEVTUNNEL_HOME", () => {
  const home = tmp("conn");
  const prior = process.env.AHP_DEVTUNNEL_HOME;
  process.env.AHP_DEVTUNNEL_HOME = home;
  try {
    assert.equal(defaultFlagPath(), join(home, ".disconnected"));
    assert.equal(statePath(".tokens.json"), join(home, ".tokens.json"));
    setDisconnected();
    assert.equal(isDisconnected(), true);
    assert.ok(readFileSync(join(home, ".disconnected"), "utf8").includes("ahp-devtunnel-cli connect"));
  } finally { if (prior === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = prior; }
});

function cli(...args: string[]) {
  const home = tmp("cli");
  const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "src", "cli.ts"), ...args], { cwd: ROOT, encoding: "utf8", timeout: 20_000, env: { ...process.env, AHP_DEVTUNNEL_HOME: join(home, "state") } });
  return { ...r, stateCreated: existsSync(join(home, "state")) };
}

test("cli: --help / -h / help exit 0 with ahp-devtunnel-cli usage on stdout, no state dir created", () => {
  for (const a of [["--help"], ["-h"], ["help"], []]) {
    const r = cli(...a);
    assert.equal(r.status, 0, a.join(" "));
    assert.match(r.stdout, /^Usage: ahp-devtunnel-cli <command>/, a.join(" "));
    assert.doesNotMatch(r.stdout, /Usage: cli /);
    assert.match(r.stdout, /AHP_DEVTUNNEL_HOME/);
    assert.equal(r.stateCreated, false);
  }
  const sub = cli("help", "send");
  assert.equal(sub.status, 0); assert.match(sub.stdout, /^Usage: ahp-devtunnel-cli send \(--tunnel <name\|id> \| --url /);
  const flag = cli("probe", "--help");
  assert.equal(flag.status, 0); assert.match(flag.stdout, /^Usage: ahp-devtunnel-cli probe/);
});

test("cli: --version / -V print package.json version, exit 0", () => {
  const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
  for (const a of ["--version", "-V"]) {
    const r = cli(a);
    assert.equal(r.status, 0); assert.equal(r.stdout.trim(), version);
  }
});

test("cli: unknown command exits 1 with usage on stderr", () => {
  const r = cli("bogus");
  assert.equal(r.status, 1); assert.equal(r.stdout, "");
  assert.match(r.stderr, /unknown command: bogus/);
  const proto = cli("toString");
  assert.equal(proto.status, 1);
});

test("kill-switch fails closed: legacy flag + platform dir present + platform flag absent → disconnected; connect clears both", () => {
  const legacyDir = tmp("legacy-ks"); const home = tmp("home-ks");
  const o = { env: {}, platform: "linux" as const, home, legacyDir };
  const platformDir = join(home, ".local", "share", APP_DIR_NAME);
  mkdirSync(platformDir, { recursive: true });
  writeFileSync(join(legacyDir, ".disconnected"), "");
  assert.equal(resolveStateDir(o).source, "platform"); // platform dir exists → legacy dir no longer resolved
  assert.equal(existsSync(join(platformDir, ".disconnected")), false);
  assert.equal(isDisconnected(undefined, o), true);
  assert.throws(() => assertConnected(undefined, o), DisconnectedError);
  // explicit path = that path only
  assert.equal(isDisconnected(join(platformDir, ".disconnected")), false);
  setConnected(undefined, o);
  assert.equal(existsSync(join(legacyDir, ".disconnected")), false);
  assert.equal(isDisconnected(undefined, o), false);
});

test("resolveStateDir: skipLegacy ignores legacy package-root state", () => {
  const legacyDir = tmp("legacy-skip"); const home = tmp("home-skip");
  writeFileSync(join(legacyDir, ".tokens.json"), "{}");
  const o = { env: {}, platform: "linux" as const, home, legacyDir };
  assert.equal(resolveStateDir(o).source, "legacy");
  assert.deepEqual(resolveStateDir({ ...o, skipLegacy: true }), { dir: join(home, ".local", "share", APP_DIR_NAME), source: "platform" });
});

test("state files are tightened to 0600 even when pre-existing at 0644", { skip: !posix }, async () => {
  const dir = tmp("chmod");
  const pre = (name: string) => { const p = join(dir, name); writeFileSync(p, ""); chmodSync(p, 0o644); assert.equal(mode(p), 0o644); return p; };
  const flag = pre(".disconnected");
  setDisconnected(flag); assert.equal(mode(flag), 0o600);
  // sessions append (flag must not pre-exist: refuse-if-exists rail)
  const sessions = pre(".write-sessions");
  await withWriteGateFiles(dir, "ahp-session:/s1", async () => {
    assert.equal(mode(join(dir, ".write-enabled")), 0o600);
    assert.equal(mode(sessions), 0o600);
    chmodSync(sessions, 0o644); // loosen again to exercise the restore rewrite
  });
  assert.equal(mode(sessions), 0o600); // sessions rewrite on restore
});

test("withWriteFlag / gate flag: write path chmods to 0600 (umask-independent)", { skip: !posix }, async () => {
  const dir = tmp("chmod-flag");
  const prior = process.umask(0o000);
  try {
    await withWriteFlag(dir, async () => { assert.equal(mode(join(dir, ".write-enabled")), 0o600); });
  } finally { process.umask(prior); }
});
