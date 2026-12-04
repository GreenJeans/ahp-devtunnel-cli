import { test } from "node:test"; import assert from "node:assert/strict";
import { agentHostUrl, parseInventory, parseAck, chooseInstanceId, GatewayMalformed, GatewayRejected, GatewayNoEndpoints } from "../src/tunnel-gateway.js";
import { ConnectionToken } from "../src/tunnel-gateway.js";
import { TunnelTags } from "../src/devtunnels-client.js";

test("agentHostUrl conversions", () => {
  assert.equal(agentHostUrl("https://abc-{port}.usw2.devtunnels.ms/", 31546, "/agent-host/select"), "wss://abc-31546.usw2.devtunnels.ms/agent-host/select");
  assert.equal(agentHostUrl("http://127.0.0.1:{port}", 9, "/?tkn=t"), "ws://127.0.0.1:9/?tkn=t");
  assert.throws(() => agentHostUrl("https://no-placeholder.devtunnels.ms/", 1, "/"), GatewayMalformed);
  assert.throws(() => agentHostUrl("ftp://x-{port}/", 1, "/"), GatewayMalformed);
});
const ep = (type: string, id: string) => ({ type, pid: 42, instanceId: id, endpointKind: "socket", endpointLabel: `label-${id}` });
const inv = (endpoints: unknown[], delegated?: string) => JSON.stringify({ userDataPath: "/u", endpoints, ...(delegated ? { delegatedInstanceId: delegated } : {}) });
test("parseInventory valid + optional fields", () => {
  const p = parseInventory(JSON.stringify({ userDataPath: "p", delegatedInstanceId: "d", endpoints: [{ type: "standalone", pid: 7, instanceId: "i", quality: "stable", tunnelName: "t", endpointKind: "tcp", endpointLabel: "127.0.0.1:1" }] }));
  assert.equal(p.delegatedInstanceId, "d"); assert.equal(p.endpoints[0].quality, "stable"); assert.equal(p.endpoints[0].tunnelName, "t");
});
test("parseInventory malformed cases", () => {
  assert.throws(() => parseInventory("not json"), GatewayMalformed);
  assert.throws(() => parseInventory(JSON.stringify({ endpoints: [] })), GatewayMalformed);
  assert.throws(() => parseInventory(inv([{ ...ep("bogus", "i") }])) , GatewayMalformed);
  assert.throws(() => parseInventory(inv([{ ...ep("editor", "i"), pid: "42" }])) , GatewayMalformed);
  assert.throws(() => parseInventory(inv([{ ...ep("editor", "i"), endpointKind: "udp" }])) , GatewayMalformed);
  assert.throws(() => parseInventory(JSON.stringify({ userDataPath: "p", endpoints: [], delegatedInstanceId: "" })), GatewayMalformed);
});
test("parseAck valid, rejected, malformed", () => {
  assert.deepEqual(parseAck(JSON.stringify({ ok: true, selected: { type: "editor", instanceId: "i1", role: "primary", lifecycle: "external" } })), { type: "editor", instanceId: "i1", lifecycle: "external" });
  assert.throws(() => parseAck(JSON.stringify({ ok: false, error: "endpoint gone" })), (e: unknown) => e instanceof GatewayRejected && /endpoint gone/.test((e as Error).message));
  assert.throws(() => parseAck(JSON.stringify({ ok: true, selected: { type: "editor", instanceId: "i1", role: "secondary", lifecycle: "external" } })), GatewayMalformed);
  assert.throws(() => parseAck("nope"), GatewayMalformed);
});
test("chooseInstanceId order: explicit > delegated > editor > first; empty throws, never invents", () => {
  const both = parseInventory(inv([ep("standalone", "s1"), ep("editor", "e1")]));
  assert.equal(chooseInstanceId(both, "x9"), "x9");
  assert.equal(chooseInstanceId(parseInventory(inv([ep("standalone", "s1"), ep("editor", "e1")], "s1"))), "s1");
  assert.equal(chooseInstanceId(both), "e1");
  assert.equal(chooseInstanceId(parseInventory(inv([ep("standalone", "s1"), ep("standalone", "s2")]))), "s1");
  assert.throws(() => chooseInstanceId(parseInventory(inv([]))), GatewayNoEndpoints);
});
test("ConnectionToken matches Node reference vectors (from Kotlin tests)", () => {
  assert.equal(ConnectionToken.derive("test-tunnel-1"), "vGNgMhnpBq2JWi9nMZV3-w4cHTRvpEqKOzJMyv1sMjs");
  assert.equal(ConnectionToken.derive("test-tunnel-2"), "cCw9aND4FsPb7xIgD9wixpUcIcLG1aMpqt7sU9fYzwY");
  assert.equal(ConnectionToken.derive("dash-69"), "a-CS_Pj9ywJIBAa2gzrf2WVE8l41It0l-V-CQ_iAir0Y");
  const t = ConnectionToken.derive("any-id"); assert.ok(t.length >= 43 && t.length <= 44 && !/[=+/]/.test(t));
});
test("TunnelTags parsing", () => {
  const a = new TunnelTags(["dev-box", "protocolv6", "vscode-server-launcher", "_flag3"]); assert.equal(a.protocolVersion, 6); assert.equal(a.name, "dev-box");
  const b = new TunnelTags(["_flag", "vscode-server-launcher", "protocolv5", "first", "second"]); assert.equal(b.name, "first");
  const c = new TunnelTags(["vscode-server-launcher"]); assert.equal(c.protocolVersion, 2); assert.equal(c.name, null);
  const d = new TunnelTags(["protocolvX", "vscode-server-launcher"]); assert.equal(d.protocolVersion, 2); assert.equal(d.name, null);
  assert.equal(new TunnelTags(["protocolv5", "protocolv6"]).protocolVersion, 6);
});
