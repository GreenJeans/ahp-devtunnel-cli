import { test } from "node:test"; import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { redactFrame, WireLog, WIRE_REDACTED } from "../src/wire.js";
import { TunnelTransport } from "../src/tunnel-transport.js";

const TOKEN = "tok_live_SECRETVALUE_1234567890";

test("redactFrame: authenticate params are replaced wholesale", () => {
  const out = redactFrame({ jsonrpc: "2.0", id: 1, method: "authenticate", params: { token: TOKEN, scheme: "bearer" } }) as { params: unknown };
  assert.equal(out.params, WIRE_REDACTED);
  assert.equal(JSON.stringify(out).includes(TOKEN), false);
});

test("redactFrame: credential-named keys scrubbed at any depth; other data untouched", () => {
  const frame = { jsonrpc: "2.0", method: "dispatchAction", params: { channel: "ahp-session:/x", action: { type: "chat/turnStarted" }, meta: { connectionToken: TOKEN, nested: [{ apiKey: TOKEN, keep: "yes" }] } } };
  const s = JSON.stringify(redactFrame(frame));
  assert.equal(s.includes(TOKEN), false);
  assert.ok(s.includes('"keep":"yes"'));
  assert.ok(s.includes("chat/turnStarted"));
});

test("redactFrame: Bearer string values scrubbed; ordinary strings kept", () => {
  assert.equal(redactFrame({ h: `Bearer ${TOKEN}` }) && (redactFrame({ h: `Bearer ${TOKEN}` }) as { h: string }).h, WIRE_REDACTED);
  assert.equal((redactFrame({ h: "Bearer of good news" }) as { h: string }).h, "Bearer of good news");
});

test("redactFrame: unparseable string frames record shape only, never bytes", () => {
  const out = redactFrame(`not json ${TOKEN}`) as { unparseable: boolean; bytes: number };
  assert.equal(out.unparseable, true);
  assert.equal(JSON.stringify(out).includes(TOKEN), false);
});

test("redactFrame: a JSON-string frame is parsed and scrubbed like an object", () => {
  const s = JSON.stringify(redactFrame(JSON.stringify({ method: "x", params: { password: TOKEN } })));
  assert.equal(s.includes(TOKEN), false);
});

class FakeWs extends EventEmitter {
  sent: string[] = [];
  send(d: string): void { this.sent.push(d); }
}

test("wire log: a token never reaches the file, in either direction (the pin)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-wire-"));
  const file = join(dir, "wire.jsonl");
  try {
    const ws = new FakeWs();
    const transport = new TunnelTransport(ws as never, [], undefined, new WireLog(file, () => {}));
    // Outgoing: a subscribe request carrying a credential-named field.
    transport.send({ jsonrpc: "2.0", id: 1, method: "subscribe", params: { channel: "ahp-root://", tkn: TOKEN } } as never);
    // Incoming: an authenticate-shaped frame and a token-bearing result.
    ws.emit("message", JSON.stringify({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { token: TOKEN } }));
    ws.emit("message", JSON.stringify({ jsonrpc: "2.0", id: 3, result: { accessToken: TOKEN } }));
    const content = readFileSync(file, "utf8");
    assert.equal(content.includes(TOKEN), false, "token leaked into the wire file");
    const lines = content.trim().split("\n").map((l) => JSON.parse(l) as { dir: string });
    assert.deepEqual(lines.map((l) => l.dir), ["out", "in", "in"]);
    // Frames are still identifiable after redaction.
    assert.ok(content.includes("subscribe"));
    assert.ok(content.includes(WIRE_REDACTED));
    await transport.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("WireLog: an unwritable path warns once and never throws", () => {
  let warnings = 0;
  const log = new WireLog("/nonexistent-dir-xyz/wire.jsonl", () => { warnings++; });
  log.log("out", { a: 1 });
  log.log("out", { a: 2 });
  assert.equal(warnings, 1);
});
