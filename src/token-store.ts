/** Token file: JSON in the state dir (state-dir.ts), mode 0600. Values never printed. */
import { readFile, writeFile, chmod } from "node:fs/promises";
import { Secret, type GitHubToken } from "./github-device-auth.js";
export interface StoredTokens { access: string; refresh: string | null; expiresAt: string | null; }
export async function saveTokens(path: string, token: GitHubToken): Promise<void> {
  const data: StoredTokens = { access: token.access.reveal(), refresh: token.refresh?.reveal() ?? null, expiresAt: token.expiresAt?.toISOString() ?? null };
  await writeFile(path, JSON.stringify(data), { mode: 0o600 }); await chmod(path, 0o600);
}
export async function loadTokens(path: string): Promise<GitHubToken | null> {
  try { const d = JSON.parse(await readFile(path, "utf8")) as StoredTokens; return { access: new Secret(d.access), refresh: d.refresh ? new Secret(d.refresh) : null, expiresAt: d.expiresAt ? new Date(d.expiresAt) : null }; }
  catch { return null; }
}
/** Access token, refreshing first if expired (refresh persists the new pair). */
export async function freshAccessToken(path: string, auth: { refresh(r: Secret): Promise<{ kind: string; token?: GitHubToken }> }): Promise<Secret> {
  const t = await loadTokens(path); if (!t) throw new Error("No stored sign-in. Run `ahp-devtunnel-cli auth` first.");
  if (!t.expiresAt || t.expiresAt.getTime() > Date.now() + 60_000) return t.access;
  if (!t.refresh) throw new Error("Sign-in expired and has no refresh token. Run auth again.");
  const r = await auth.refresh(t.refresh);
  if (r.kind !== "renewed" || !r.token) throw new Error("GitHub refused to renew the sign-in. Run auth again.");
  await saveTokens(path, r.token); return r.token.access;
}
