import { test } from "node:test"; import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DevTunnelsClient, parseTunnel, clusterUrlString } from "../src/devtunnels-client.js";
import { Secret } from "../src/github-device-auth.js";
const LIST = { value: [
  { clusterId: "usw2", value: [
    { tunnelId: "test-tunnel-1", clusterId: "usw2", name: "ignored", labels: ["dev-box", "protocolv6", "vscode-server-launcher", "_flag3"], status: { hostConnectionCount: { current: 1 } }, ports: [{ portNumber: 31546 }] },
    { tunnelId: "test-tunnel-2", clusterId: "usw2", labels: ["old-laptop", "protocolv5", "vscode-server-launcher"], status: { hostConnectionCount: 0 }, ports: [] },
  ] },
  { clusterId: "euw", value: [ { tunnelId: "test-tunnel-3", clusterId: "euw", labels: ["vscode-server-launcher"], status: { hostConnectionCount: 1 }, ports: [] } ] },
]};
test("listAgentHostTunnels flattens regions, parses tags, drops protocol<5", async () => {
  const seen: string[] = [];
  const srv = createServer((req, res) => { seen.push(req.url ?? ""); assert.equal(req.headers.authorization, "github tok"); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(LIST)); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const c = new DevTunnelsClient({ serviceUrl: `http://127.0.0.1:${port}` });
    const list = await c.listAgentHostTunnels(new Secret("tok"));
    assert.equal(list.length, 2); assert.equal(list[0].name, "dev-box"); assert.equal(list[0].hostConnectionCount, 1); assert.equal(list[1].hostConnectionCount, 0);
    assert.match(seen[0], /labels=vscode-server-launcher/); assert.match(seen[0], /global=true/);
  } finally { srv.close(); }
});
test("resolveConnectTarget swaps global->cluster and reads endpoint+token", async () => {
  assert.equal(clusterUrlString("https://global.rel.tunnels.api.visualstudio.com", "usw2"), "https://usw2.rel.tunnels.api.visualstudio.com");
  assert.equal(clusterUrlString("http://127.0.0.1:9", "usw2"), "http://127.0.0.1:9");
  const get = { tunnelId: "test-tunnel-1", clusterId: "usw2", labels: ["dev-box", "protocolv6", "vscode-server-launcher"], status: { hostConnectionCount: { current: 1 } }, ports: [], endpoints: [{ portUriFormat: "https://abc123-{port}.usw2.devtunnels.ms/" }], accessTokens: { connect: "connect-token-value" } };
  const srv = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(get)); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const c = new DevTunnelsClient({ serviceUrl: `http://127.0.0.1:${port}` });
    const t = parseTunnel(LIST.value[0].value[0] as never)!;
    const target = await c.resolveConnectTarget(new Secret("tok"), t);
    assert.equal(target.portUriFormat, "https://abc123-{port}.usw2.devtunnels.ms/");
    assert.equal(target.connectToken.reveal(), "connect-token-value");
  } finally { srv.close(); }
});
