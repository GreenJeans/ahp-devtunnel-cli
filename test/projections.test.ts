/** Usage + context projections: strict allowlists, currency-qualified cost only. */
import { test } from "node:test"; import assert from "node:assert/strict";
import { projectSessionContext, projectUsage } from "../src/projections.js";
import { summarizeUsage, turnText } from "../src/enrich.js";

test("projectUsage keeps the four allowlisted fields", () => {
  assert.deepEqual(projectUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, model: "m", extra: "x" }), { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, model: "m" });
  assert.equal(projectUsage(undefined), undefined);
  assert.equal(projectUsage({ _meta: { credits: 4 } }), undefined, "nothing allowlisted → absent");
});

test("projectUsage: cost only when currency-qualified; unitless credits never become dollars", () => {
  assert.deepEqual(projectUsage({ inputTokens: 1, _meta: { cost: { amount: 0.012, currency: "USD" } } }), { inputTokens: 1, cost: { amount: 0.012, currency: "USD" } });
  assert.deepEqual(projectUsage({ inputTokens: 1, _meta: { cost: 0.5, currency: "EUR" } }), { inputTokens: 1, cost: { amount: 0.5, currency: "EUR" } });
  for (const meta of [{ cost: 3 }, { credits: 3 }, { cost: { amount: 3 } }, { cost: { amount: 3, currency: "credits" } }, { cost: "3 USD" }, { premiumRequests: 1 }]) {
    assert.deepEqual(projectUsage({ inputTokens: 1, _meta: meta }), { inputTokens: 1 }, JSON.stringify(meta));
  }
});

test("turnText carries usage only when present; summarizeUsage totals", () => {
  const withU = turnText({ id: "t", message: { text: "q" }, responseParts: [], usage: { inputTokens: 3, outputTokens: 4 }, state: "complete" } as never);
  assert.deepEqual(withU.usage, { inputTokens: 3, outputTokens: 4 });
  const without = turnText({ id: "t", message: { text: "q" }, responseParts: [], usage: undefined, state: "complete" } as never);
  assert.equal("usage" in without, false);
  assert.deepEqual(summarizeUsage([withU, without, { ...withU, usage: { inputTokens: 1, cacheReadTokens: 9, model: "m" } }]), {
    lastTurn: { inputTokens: 1, cacheReadTokens: 9, model: "m" }, turnsWithUsage: 2, inputTokens: 4, outputTokens: 4, cacheReadTokens: 9,
  });
});

test("projectSessionContext: names + status only; uri/channel/_meta/OAuth/enablement scopes stripped", () => {
  const state = {
    customizations: [
      { type: "directory", id: "d1", name: "Agents dir", uri: "file:///home/u/.agents", enabled: true, contents: "agent", writable: true, load: { kind: "error", message: "failed reading /home/u/.agents/x.md" } },
      { type: "mcpServer", id: "m1", name: "Tracker", uri: "https://mcp.test/x?api_key=SECRET", channel: "mcp://m1", _meta: { env: { TOKEN: "t" } },
        enablement: [{ kind: "global", enabled: false }, { kind: "session", enabled: true }],
        state: { kind: "authRequired", reason: "expired", resource: { resource: "https://mcp.test" }, oauthClient: { clientId: "c", clientSecret: "s" }, requiredScopes: ["repo"] },
        children: [{ type: "skill", id: "s1", name: "Search", uri: "file:///x", enabled: true }] },
      { type: "mcpServer", id: "m2", name: "Broken", state: { kind: "error", error: { errorType: "x", message: "spawn /usr/bin/secret failed" } } },
      { nope: true },
    ],
  };
  const v = projectSessionContext(state);
  assert.deepEqual(v, {
    customizations: [
      { id: "d1", name: "Agents dir", type: "directory", enabled: true, status: "error" },
      { id: "s1", name: "Search", type: "skill", enabled: true },
    ],
    mcpServers: [
      { id: "m1", name: "Tracker", type: "mcpServer", enabled: true, status: "authRequired" },
      { id: "m2", name: "Broken", type: "mcpServer", status: "error" },
    ],
  });
  const text = JSON.stringify(v);
  for (const leak of ["file://", "https://", "mcp://", "SECRET", "clientSecret", "/usr/bin", "/home/u", "repo", "expired"]) assert.ok(!text.includes(leak), leak);
  assert.deepEqual(projectSessionContext(undefined), { customizations: [], mcpServers: [] });
});
