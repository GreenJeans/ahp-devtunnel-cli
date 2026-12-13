/** The lane core loader.
 *
 *  The lane commands run on the lane core, which is NOT part of this package: it is installed separately, resolved at runtime, and
 *  verified file by file against the hash manifest pinned inside this release (`xdev-core.pin` at the package root; never fetched).
 *  Only the bytes that were verified are executed: they are staged into a fresh private temp directory and imported from there, so a
 *  file swapped in the install after verification is never run.
 *
 *  Resolution order (the first location that exists is the core; nothing after it is tried):
 *    1. $AHP_XDEV_CORE_PATH                             an explicit core install; when set it is the only location tried
 *    2. ~/.ahp/xdev-core/                               the per-user install
 *    3. $AHP_XDEV_FLEET_CHECKOUT/build/xdev-core/       a fleet machine's sibling source checkout, after its core build target ran
 *                                                       (only when the variable is set)
 *
 *  Two refusals, both raised before a lane command does anything (nothing half-runs):
 *    core-unresolved      no core at any location
 *    core-hash-mismatch   a core is present but differs from the pin: a changed, missing or extra file, a non-regular file, or an
 *                         interface id/version other than the pinned one
 *
 *  The contract below (the names the lane surface binds, and the interface id in the pin) is all this package knows of the core. */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CORE_PATH_ENV = "AHP_XDEV_CORE_PATH";
export const FLEET_CHECKOUT_ENV = "AHP_XDEV_FLEET_CHECKOUT";
/** Under the home directory. */
export const USER_CORE_DIR = join(".ahp", "xdev-core");
/** Under a fleet sibling checkout: where the core's build target writes its in-tree install. */
export const FLEET_CORE_DIR = join("build", "xdev-core");
/** The install's own metadata file: informational, never read for trust (every other file is checked against the pin). */
export const CORE_META_FILE = "xdev-core.json";
export const PIN_FILE = fileURLToPath(new URL("../../xdev-core.pin", import.meta.url));
const MAX_ENTRIES = 512;

export type CoreRefusalCode = "core-unresolved" | "core-hash-mismatch";
export type CoreSource = "env" | "user" | "fleet";

/** A pre-flight refusal: no lane command runs after one. */
export class CoreRefusal extends Error {
  constructor(readonly code: CoreRefusalCode, message: string, readonly detail: Record<string, unknown> = {}) { super(message); this.name = "CoreRefusal"; }
}

// ---------------------------------------------------------------- the pin

export interface Pin { core: string; version: string; interface: string; entry: string; digest: string; files: Record<string, string> }

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const SAFE_PATH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

/** sha256 over the sorted "<sha256>  <path>\n" lines (sha256sum format). */
export function pinDigest(files: Record<string, string>): string {
  return sha256(Object.keys(files).sort().map((p) => `${files[p]}  ${p}\n`).join(""));
}

/** Strict parse: header lines `core|version|interface|entry|digest <value>` once each, then `<sha256>  <path>` lines; the entry is
 *  listed and the digest recomputes. Throws on anything else. */
export function parsePin(text: string): Pin {
  const head: Record<string, string> = {};
  const files: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (line === "" || line.startsWith("#")) continue;
    const f = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (f) {
      const p = f[2] as string;
      if (!SAFE_PATH.test(p) || p.split("/").includes("..")) throw new Error(`pin: unsafe path ${p}`);
      if (p in files) throw new Error(`pin: ${p} listed twice`);
      files[p] = f[1] as string;
      continue;
    }
    const h = /^(core|version|interface|entry|digest) (\S+)$/.exec(line);
    if (!h) throw new Error(`pin: unreadable line: ${line}`);
    if ((h[1] as string) in head) throw new Error(`pin: ${h[1]} given twice`);
    head[h[1] as string] = h[2] as string;
  }
  for (const k of ["core", "version", "interface", "entry", "digest"]) if (!(k in head)) throw new Error(`pin: no ${k} line`);
  const pin: Pin = { core: head.core as string, version: head.version as string, interface: head.interface as string, entry: head.entry as string, digest: head.digest as string, files };
  if (Object.keys(files).length === 0) throw new Error("pin: no files");
  if (!(pin.entry in files)) throw new Error(`pin: entry ${pin.entry} is not listed`);
  if (pinDigest(files) !== pin.digest) throw new Error("pin: digest does not match its file lines");
  return pin;
}

export function readPin(file: string = PIN_FILE): Pin {
  return parsePin(readFileSync(file, "utf8"));
}

// ---------------------------------------------------------------- resolution

export interface Resolution { source: CoreSource; dir: string; tried: { source: CoreSource; path: string }[] }

const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** Finds the core location in the ruled order. Throws `core-unresolved` when there is none. */
export function resolveCore(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): Resolution {
  const tried: Resolution["tried"] = [];
  const explicit = env[CORE_PATH_ENV];
  if (explicit) {
    const dir = resolve(explicit);
    tried.push({ source: "env", path: dir });
    if (isDir(dir)) return { source: "env", dir, tried };
    throw new CoreRefusal("core-unresolved", `${CORE_PATH_ENV} names no core install (${dir}); no other location is tried while it is set`, { tried });
  }
  const user = join(home, USER_CORE_DIR);
  tried.push({ source: "user", path: user });
  if (isDir(user)) return { source: "user", dir: user, tried };
  const fleet = env[FLEET_CHECKOUT_ENV];
  if (fleet) {
    const dir = join(resolve(fleet), FLEET_CORE_DIR);
    tried.push({ source: "fleet", path: dir });
    if (isDir(dir)) return { source: "fleet", dir, tried };
  }
  const where = tried.map((t) => t.path).join(", ");
  throw new CoreRefusal("core-unresolved", `no lane core found (looked in ${where}); the lane commands need the separately installed lane core`, { tried });
}

// ---------------------------------------------------------------- verification

export interface Mismatch { missing: string[]; unexpected: string[]; changed: string[]; irregular: string[] }

/** Every entry under `dir`, relative and '/'-separated: regular files, and anything else as irregular. */
function walk(dir: string): { files: string[]; irregular: string[] } {
  const files: string[] = [];
  const irregular: string[] = [];
  let seen = 0;
  const visit = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      if (++seen > MAX_ENTRIES) {
        if (seen === MAX_ENTRIES + 1) irregular.push(`(more than ${MAX_ENTRIES} entries)`);
        return;
      }
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a);
      if (st.isDirectory()) visit(a, r);
      else if (st.isFile()) files.push(r);
      else irregular.push(r);
    }
  };
  visit(dir, "");
  return { files, irregular };
}

const cap = (xs: string[]): string[] => (xs.length > 12 ? [...xs.slice(0, 12), `(+${xs.length - 12} more)`] : xs);

/** Checks `dir` against the pin and returns the verified bytes of every pinned file. Throws `core-hash-mismatch` on any difference. */
export function verifyCore(dir: string, pin: Pin): Map<string, Buffer> {
  let listing: ReturnType<typeof walk>;
  try { listing = walk(dir); } catch (e) {
    throw new CoreRefusal("core-hash-mismatch", `the lane core at ${dir} cannot be read in full (${(e as Error).message}); nothing in it can be verified`, {
      dir, expected: { core: pin.core, version: pin.version, digest: pin.digest }, changed: [], missing: [], unexpected: [], irregular: ["(unreadable)"],
    });
  }
  const { files, irregular } = listing;
  const present = new Set(files.filter((f) => f !== CORE_META_FILE));
  const m: Mismatch = { missing: [], unexpected: [], changed: [], irregular };
  const bytes = new Map<string, Buffer>();
  for (const p of Object.keys(pin.files).sort()) {
    if (!present.has(p)) { m.missing.push(p); continue; }
    let b: Buffer;
    try { b = readFileSync(join(dir, ...p.split("/"))); } catch { m.irregular.push(`${p} (unreadable)`); continue; }
    if (sha256(b) !== pin.files[p]) m.changed.push(p);
    else bytes.set(p, b);
  }
  for (const p of [...present].sort()) if (!(p in pin.files)) m.unexpected.push(p);
  if (m.missing.length || m.unexpected.length || m.changed.length || m.irregular.length) {
    const parts = (["changed", "missing", "unexpected", "irregular"] as const).filter((k) => m[k].length).map((k) => `${m[k].length} ${k}`);
    throw new CoreRefusal("core-hash-mismatch", `the lane core at ${dir} does not match the pin in this release (${parts.join(", ")}); expected ${pin.core} ${pin.version}, digest ${pin.digest}`, {
      dir, expected: { core: pin.core, version: pin.version, digest: pin.digest },
      changed: cap(m.changed), missing: cap(m.missing), unexpected: cap(m.unexpected), irregular: cap(m.irregular),
    });
  }
  return bytes;
}

// ---------------------------------------------------------------- the contract and the live bindings

/** A value the core defines. Its shape belongs to the core's private interface, so this package never spells it out. */
export type CoreValue = any;

/** The names the lane surface binds (the loader contract). A verified core that does not export every one is refused. */
export const CORE_BINDINGS = [
  "ACTION_CLASSES", "ATTESTATION_FIELDS", "AttestationBook", "AuditStore", "CharterGateClosedError", "EXPIRY_CAP_MS", "LaneReceiptWriter",
  "LaneWriter", "NO_APPROVALS", "NO_KEYS", "Receiver", "canonicalize", "fingerprint", "gateRecordMatches", "isDetachedSig", "isReceipt",
  "listEntrySeqs", "proposalHash", "readLaneMeta", "readRawEntry", "sha256Hex", "sigFpr", "signCanonical", "ulid", "verifyCanonical",
] as const;

// Live bindings: assigned once the core is verified and loaded. The surface imports these names from here; it never sees a core type.
export let ACTION_CLASSES: any;
export let ATTESTATION_FIELDS: any;
export let AttestationBook: any;
export let AuditStore: any;
export let CharterGateClosedError: any;
export let EXPIRY_CAP_MS: any;
export let LaneReceiptWriter: any;
export let LaneWriter: any;
export let NO_APPROVALS: any;
export let NO_KEYS: any;
export let Receiver: any;
export let canonicalize: any;
export let fingerprint: any;
export let gateRecordMatches: any;
export let isDetachedSig: any;
export let isReceipt: any;
export let listEntrySeqs: any;
export let proposalHash: any;
export let readLaneMeta: any;
export let readRawEntry: any;
export let sha256Hex: any;
export let sigFpr: any;
export let signCanonical: any;
export let ulid: any;
export let verifyCanonical: any;

function bind(m: Record<string, any>): void {
  ({
    ACTION_CLASSES, ATTESTATION_FIELDS, AttestationBook, AuditStore, CharterGateClosedError, EXPIRY_CAP_MS, LaneReceiptWriter, LaneWriter,
    NO_APPROVALS, NO_KEYS, Receiver, canonicalize, fingerprint, gateRecordMatches, isDetachedSig, isReceipt, listEntrySeqs, proposalHash,
    readLaneMeta, readRawEntry, sha256Hex, sigFpr, signCanonical, ulid, verifyCanonical,
  } = m);
}

// ---------------------------------------------------------------- loading

export interface LoadedCore {
  source: CoreSource; dir: string; core: string; version: string; interface: string; digest: string;
  /** The loaded interface module (every name it exports, the bound ones included). */
  module: Record<string, any>;
}

let loaded: LoadedCore | undefined;

/** Imports exactly the verified bytes: staged into a fresh 0700 temp dir, imported, then the stage is removed (an ES module graph is
 *  fully linked and evaluated once its import settles). */
async function importVerified(bytes: Map<string, Buffer>, entry: string): Promise<Record<string, unknown>> {
  const stage = mkdtempSync(join(tmpdir(), "ahp-xdev-core-"));
  try {
    for (const [p, b] of bytes) {
      const f = join(stage, ...p.split("/"));
      mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
      writeFileSync(f, b, { mode: 0o600, flag: "wx" });
    }
    return (await import(pathToFileURL(join(stage, ...entry.split("/"))).href)) as Record<string, unknown>;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Resolves, verifies and loads the lane core (once per process), binding the surface's names. Throws a `CoreRefusal`. */
export async function loadXdevCore(opts: { env?: NodeJS.ProcessEnv; home?: string; pinFile?: string } = {}): Promise<LoadedCore> {
  if (loaded) return loaded;
  const r = resolveCore(opts.env ?? process.env, opts.home ?? homedir());
  let pin: Pin;
  try { pin = readPin(opts.pinFile ?? PIN_FILE); } catch (e) {
    throw new CoreRefusal("core-hash-mismatch", `the pin shipped in this release is unreadable (${(e as Error).message}); no core can match it`, { dir: r.dir });
  }
  const bytes = verifyCore(r.dir, pin);
  const m = await importVerified(bytes, pin.entry);
  const absent = CORE_BINDINGS.filter((n) => m[n] === undefined);
  if (m.XDEV_CORE_INTERFACE !== pin.interface || m.XDEV_CORE_VERSION !== pin.version || absent.length) {
    throw new CoreRefusal("core-hash-mismatch", `the lane core at ${r.dir} does not provide the pinned interface ${pin.interface} ${pin.version}`, { dir: r.dir, absent });
  }
  bind(m);
  loaded = { source: r.source, dir: r.dir, core: pin.core, version: pin.version, interface: pin.interface, digest: pin.digest, module: m };
  return loaded;
}

/** The loaded core, or undefined before a successful load. */
export function loadedCore(): LoadedCore | undefined { return loaded; }
