import { test } from "node:test"; import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { assertConnected, isDisconnected, setConnected, setDisconnected, DisconnectedError, DISCONNECTED_MESSAGE, defaultFlagPath } from "../src/connection.js";
import { openTunnelTransport } from "../src/tunnel-transport.js";
import { Secret } from "../src/github-device-auth.js";
import type { ConnectTarget } from "../src/devtunnels-client.js";

/** Temp-dir flag path so tests never touch the real connector directory. */
function tempFlag(): { flag: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ahp-conn-"));
  return { flag: join(dir, ".disconnected"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
test("connection flag: absent = connected (backwards-compatible default)", () => {
  const { flag, cleanup } = tempFlag();
  try {
    assert.equal(isDisconnected(flag), false);
    assert.doesNotThrow(() => assertConnected(flag));
    const prior = process.env.AHP_DEVTUNNEL_HOME;
    process.env.AHP_DEVTUNNEL_HOME = join(flag, "..");
    try { assert.equal(defaultFlagPath(), flag); } // default lives in stateDir()
    finally { if (prior === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = prior; }
  } finally { cleanup(); }
});
test("connection flag: setDisconnected creates it and assertConnected refuses with the re-enable hint", () => {
  const { flag, cleanup } = tempFlag();
  try {
    setDisconnected(flag);
    assert.ok(existsSync(flag));
    assert.equal(isDisconnected(flag), true);
    assert.throws(() => assertConnected(flag), DisconnectedError);
    assert.equal(new DisconnectedError().message, DISCONNECTED_MESSAGE);
    assert.match(DISCONNECTED_MESSAGE, /ahp-devtunnel-cli connect/);
    setDisconnected(flag); // idempotent
    assert.equal(isDisconnected(flag), true);
  } finally { cleanup(); }
});
test("connection flag: setConnected removes it and is idempotent when already absent", () => {
  const { flag, cleanup } = tempFlag();
  try {
    setConnected(flag); // absent already — must not throw
    setDisconnected(flag);
    setConnected(flag);
    assert.equal(existsSync(flag), false);
    assert.equal(isDisconnected(flag), false);
    assert.doesNotThrow(() => assertConnected(flag));
  } finally { cleanup(); }
});
test("transport choke point: openTunnelTransport refuses while disconnected, before opening any socket", async () => {
  const { flag, cleanup } = tempFlag();
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  const port = (wss.address() as { port: number }).port;
  let connections = 0;
  wss.on("connection", () => { connections++; });
  try {
    setDisconnected(flag);
    const target: ConnectTarget = { tunnel: { tunnelId: "test-tunnel-1", clusterId: "usw2", name: "dev-box", protocolVersion: 6, hostConnectionCount: 1, ports: [31546] }, portUriFormat: "http://127.0.0.1:{port}/", connectToken: new Secret("connect-token-value") };
    await assert.rejects(() => openTunnelTransport(target, { agentHostPort: port, timeoutMs: 5000, flagPath: flag }), DisconnectedError);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(connections, 0);
  } finally { wss.close(); cleanup(); }
});
