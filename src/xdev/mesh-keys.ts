/** The mesh key store: the CLI's existing on-disk credential handling (state-dir.ts + token-store.ts: one JSON file per credential in
 *  the per-user state directory, mode 0600, directory 0700, values never printed) extended to hold an agent's lane keys.
 *
 *  One file per (domain, agent): `xdev-keys/<domain>/<agent>.json` in the state dir, holding
 *    - the agent's mesh key (Ed25519; signs manifests, checkpoints and legs), and
 *    - the developer's lane-commit signing key and login (the directory lane's stand-in for a signed git commit).
 *  Private keys are PKCS8 DER (base64). Only fingerprints and public keys are ever printed.
 *
 *  This store never holds a Registrar key: Registrar-signed payloads are signed in the Registrar's own process (sign at write) and the
 *  CLI only carries them. Keys are never overwritten: a key change is a rebinding (the old endorsement is revoked, a new one needed),
 *  so `createKeys` refuses when a key file exists. */
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir, STATE_DIR_MODE, STATE_FILE_MODE } from "../state-dir.js";
import { fingerprint } from "./core-loader.js";

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface StoredMeshKeys { v: 1; domain: string; agent_id: string; mesh: { pkcs8: string }; github: { login: string; pkcs8: string } }
export interface PublicKeys { domain: string; agent_id: string; mesh: { publicKey: string; fpr: string }; github: { login: string; publicKey: string; fpr: string } }

function keyDir(domain: string): string {
  if (!SAFE.test(domain) || domain.includes("..")) throw new Error(`unsafe domain name: ${JSON.stringify(domain)}`);
  const d = join(stateDir(), "xdev-keys", domain);
  if (!existsSync(d)) {
    mkdirSync(d, { recursive: true, mode: STATE_DIR_MODE });
    try { chmodSync(join(stateDir(), "xdev-keys"), STATE_DIR_MODE); chmodSync(d, STATE_DIR_MODE); } catch { /* best effort */ }
  }
  return d;
}

export function keyFile(domain: string, agentId: string): string {
  if (!SAFE.test(agentId) || agentId.includes("..")) throw new Error(`unsafe agent id: ${JSON.stringify(agentId)}`);
  return join(keyDir(domain), `${agentId}.json`);
}

/** A lane key pair from a private key object (raw public key, base64, and its sha256 fingerprint). */
export function keyPairOf(privateKey: KeyObject): { publicKey: string; privateKey: KeyObject; fpr: string } {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  if (typeof jwk.x !== "string") throw new Error("not an Ed25519 key");
  const publicKey = Buffer.from(jwk.x, "base64url").toString("base64");
  const fpr: string = fingerprint(publicKey);
  return { publicKey, privateKey, fpr };
}

const fromPkcs8 = (b64: string): ReturnType<typeof keyPairOf> => keyPairOf(createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" }));
const toPkcs8 = (k: KeyObject): string => (k.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64");

/** Creates the agent's keys. Refuses if a key file already exists (no silent rotation). */
export function createKeys(domain: string, agentId: string, login: string): PublicKeys {
  if (!SAFE.test(login)) throw new Error(`unsafe login: ${JSON.stringify(login)}`);
  const file = keyFile(domain, agentId);
  if (existsSync(file)) throw new KeyExistsError(file);
  const mesh = generateKeyPairSync("ed25519").privateKey;
  const github = generateKeyPairSync("ed25519").privateKey;
  const stored: StoredMeshKeys = { v: 1, domain, agent_id: agentId, mesh: { pkcs8: toPkcs8(mesh) }, github: { login, pkcs8: toPkcs8(github) } };
  writeFileSync(file, JSON.stringify(stored), { mode: STATE_FILE_MODE, flag: "wx" });
  chmodSync(file, STATE_FILE_MODE);
  return publicKeysOf(stored);
}

export class KeyExistsError extends Error {
  constructor(readonly file: string) { super(`mesh keys already exist (${file}); a key change is a rebinding and needs a new endorsement`); this.name = "KeyExistsError"; }
}

function readStored(domain: string, agentId: string): StoredMeshKeys | undefined {
  const file = keyFile(domain, agentId);
  if (!existsSync(file)) return undefined;
  try { chmodSync(file, STATE_FILE_MODE); } catch { /* best effort: never widen */ }
  const v = JSON.parse(readFileSync(file, "utf8")) as StoredMeshKeys;
  if (v.v !== 1 || v.domain !== domain || v.agent_id !== agentId) throw new Error(`key file does not belong to ${domain}/${agentId}`);
  return v;
}

function publicKeysOf(s: StoredMeshKeys): PublicKeys {
  const mesh = fromPkcs8(s.mesh.pkcs8);
  const gh = fromPkcs8(s.github.pkcs8);
  return { domain: s.domain, agent_id: s.agent_id, mesh: { publicKey: mesh.publicKey, fpr: mesh.fpr }, github: { login: s.github.login, publicKey: gh.publicKey, fpr: gh.fpr } };
}

export function loadPublicKeys(domain: string, agentId: string): PublicKeys | undefined {
  const s = readStored(domain, agentId);
  return s ? publicKeysOf(s) : undefined;
}

/** The sender keys the lane writer signs with. Throws when the agent has no keys. */
export function loadSenderKeys(domain: string, agentId: string): { mesh: ReturnType<typeof keyPairOf>; github: { login: string; key: ReturnType<typeof keyPairOf> } } {
  const s = readStored(domain, agentId);
  if (!s) throw new Error(`no mesh keys for ${domain}/${agentId}; run lane-init first`);
  return { mesh: fromPkcs8(s.mesh.pkcs8), github: { login: s.github.login, key: fromPkcs8(s.github.pkcs8) } };
}
