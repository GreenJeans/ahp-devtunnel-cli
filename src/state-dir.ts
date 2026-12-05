/** One resolver for every piece of on-disk state (`.tokens.json`,
 *  `.write-enabled`, `.write-sessions`, `.disconnected`, default
 *  `captures/`).
 *
 *  Why: state used to live in the package root. Under `npm install -g` that
 *  is inside node_modules, so an upgrade/reinstall wiped `.disconnected` —
 *  the kill-switch failed OPEN — and a root-owned global prefix made
 *  `auth` unable to write its token file. State now lives in a per-user
 *  directory that survives reinstalls.
 *
 *  Resolution order:
 *  1. `AHP_DEVTUNNEL_HOME` — always wins when set (non-empty), even if
 *     legacy package-root files exist.
 *  2. `$XDG_DATA_HOME/ahp-devtunnel-cli` when XDG_DATA_HOME is set.
 *  3. Platform default: macOS `~/Library/Application Support/ahp-devtunnel-cli`,
 *     Windows `%APPDATA%\ahp-devtunnel-cli`, else
 *     `~/.local/share/ahp-devtunnel-cli`.
 *  4. Legacy fallback: if the platform directory does not exist yet AND a
 *     legacy state file is present in the package root (a git checkout
 *     that predates this resolver), the package root is used, with a stderr
 *     notice. Never applies when AHP_DEVTUNNEL_HOME is set.
 *
 *  The directory is created 0700 if missing; state files are written 0600.
 *  Resolution is per call (cheap, sync) so tests can point
 *  AHP_DEVTUNNEL_HOME at a temp directory. */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_DIR_NAME = "ahp-devtunnel-cli";
export const STATE_FILES = [".tokens.json", ".write-enabled", ".write-sessions", ".disconnected"] as const;
/** Mode for every state file the CLI writes. */
export const STATE_FILE_MODE = 0o600;
export const STATE_DIR_MODE = 0o700;

/** Package root (parent of src/ or dist/) — where pre-resolver state lived. */
export const LEGACY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

export interface StateDirEnv {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  legacyDir?: string;
  /** Skip the legacy package-root fallback (resolve the real target dir). */
  skipLegacy?: boolean;
}

export type StateDirSource = "env" | "xdg" | "platform" | "legacy";

/** Pure resolution (no filesystem writes). */
export function resolveStateDir(o: StateDirEnv = {}): { dir: string; source: StateDirSource } {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const home = o.home ?? homedir();
  const legacyDir = o.legacyDir ?? LEGACY_DIR;
  if (env.AHP_DEVTUNNEL_HOME) return { dir: env.AHP_DEVTUNNEL_HOME, source: "env" };
  let dir: string; let source: StateDirSource = "platform";
  if (env.XDG_DATA_HOME) { dir = join(env.XDG_DATA_HOME, APP_DIR_NAME); source = "xdg"; }
  else if (platform === "darwin") dir = join(home, "Library", "Application Support", APP_DIR_NAME);
  else if (platform === "win32") dir = join(env.APPDATA || join(home, "AppData", "Roaming"), APP_DIR_NAME);
  else dir = join(home, ".local", "share", APP_DIR_NAME);
  if (!o.skipLegacy && !existsSync(dir) && STATE_FILES.some((f) => existsSync(join(legacyDir, f)))) return { dir: legacyDir, source: "legacy" };
  return { dir, source };
}

let legacyNoticeShown = false;

/** Resolve the state directory, creating it (0700) if missing. Prints a
 *  one-time stderr notice when falling back to legacy package-root state. */
export function stateDir(o: StateDirEnv = {}): string {
  const { dir, source } = resolveStateDir(o);
  if (source === "legacy") {
    if (!legacyNoticeShown) {
      legacyNoticeShown = true;
      const target = resolveStateDir({ ...o, skipLegacy: true }).dir;
      console.error(`notice: using legacy state files in ${dir}. Move ${STATE_FILES.join(", ")} to ${target} (or set AHP_DEVTUNNEL_HOME) — package-root state is lost on reinstall.`);
    }
    return dir;
  }
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
    // mkdir's mode is masked by umask; enforce 0700 on the leaf we created.
    try { chmodSync(dir, STATE_DIR_MODE); } catch { /* best effort (e.g. Windows) */ }
  }
  return dir;
}

/** Path of one state file inside stateDir() (creates the dir). */
export function statePath(name: string, o: StateDirEnv = {}): string {
  return join(stateDir(o), name);
}

/** Path of one state file for READING: resolves like stateDir() but never
 *  creates the directory (a missing dir simply means the file is absent). */
export function stateReadPath(name: string, o: StateDirEnv = {}): string {
  return join(resolveStateDir(o).dir, name);
}
