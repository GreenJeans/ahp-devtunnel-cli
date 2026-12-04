import { test } from "node:test"; import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { GitHubDeviceAuth, Secret } from "../src/github-device-auth.js";
async function serve(bodies: string[]): Promise<{ url: string; srv: Server; reqs: string[] }> {
  const reqs: string[] = []; let i = 0;
  const srv = createServer((req, res) => { let b = ""; req.on("data", (c) => b += c); req.on("end", () => { reqs.push(b); res.setHeader("content-type", "application/json"); res.end(bodies[Math.min(i++, bodies.length - 1)]); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, srv, reqs };
}
const fixed = new Date("2026-10-22T12:00:00Z");
const mk = (url: string) => new GitHubDeviceAuth({ baseUrl: url, sleep: async () => {}, now: () => fixed });
test("start parses device code and posts client_id", async () => {
  const { url, srv, reqs } = await serve([JSON.stringify({ device_code: "dc", user_code: "9D05-B2C1", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 })]);
  try { const c = await mk(url).start(); assert.equal(c.userCode, "9D05-B2C1"); assert.match(reqs[0], /client_id=Iv1\.e7b89e013f801f03/); assert.equal(String(c.deviceCode), "***"); } finally { srv.close(); }
});
test("start throws on error body", async () => {
  const { url, srv } = await serve([JSON.stringify({ error: "device_flow_disabled", error_description: "nope" })]);
  try { await assert.rejects(() => mk(url).start(), /device_flow_disabled/); } finally { srv.close(); }
});
test("poll: pending -> slow_down -> success with refresh + expiry", async () => {
  const { url, srv } = await serve([JSON.stringify({ error: "authorization_pending" }), JSON.stringify({ error: "slow_down", interval: 10 }), JSON.stringify({ access_token: "ghu_x", refresh_token: "ghr_x", expires_in: 28800 })]);
  try { const a = mk(url); const code = { deviceCode: new Secret("dc"), userCode: "U", verificationUri: "v", expiresInSeconds: 900, intervalSeconds: 5 };
    const r = await a.poll(code); assert.equal(r.kind, "success"); if (r.kind === "success") { assert.equal(r.token.access.reveal(), "ghu_x"); assert.equal(r.token.expiresAt?.toISOString(), new Date(fixed.getTime() + 28800000).toISOString()); } } finally { srv.close(); }
});
test("poll: expired / denied / failed branches", async () => {
  for (const [body, kind] of [[{ error: "expired_token" }, "expired"], [{ error: "access_denied" }, "denied"], [{ error: "incorrect_client_credentials", error_description: "bad" }, "failed"]] as const) {
    const { url, srv } = await serve([JSON.stringify(body)]);
    try { const r = await mk(url).poll({ deviceCode: new Secret("dc"), userCode: "U", verificationUri: "v", expiresInSeconds: 900, intervalSeconds: 5 }); assert.equal(r.kind, kind); } finally { srv.close(); }
  }
});
test("refresh: renewed and rejected, no client_secret sent", async () => {
  const ok = await serve([JSON.stringify({ access_token: "ghu_new", refresh_token: "ghr_new", expires_in: 28800 })]);
  try { const r = await mk(ok.url).refresh(new Secret("ghr_old")); assert.equal(r.kind, "renewed"); assert.match(ok.reqs[0], /grant_type=refresh_token/); assert.doesNotMatch(ok.reqs[0], /client_secret/); } finally { ok.srv.close(); }
  const bad = await serve([JSON.stringify({ error: "bad_refresh_token" })]);
  try { const r = await mk(bad.url).refresh(new Secret("ghr_old")); assert.deepEqual(r, { kind: "rejected", error: "bad_refresh_token" }); } finally { bad.srv.close(); }
});
