import { test } from "node:test";
import assert from "node:assert/strict";
import { assertAllowed, CapabilityDeniedError } from "../src/capability.js";

const denied = (m: unknown) => assert.throws(() => assertAllowed(m), CapabilityDeniedError);
const READ = { jsonrpc: "2.0", id: 1, method: "listSessions", params: {} };

test("B5: unparseable string frames are rejected", () => {
  denied("not json");
  denied('{"jsonrpc":"2.0","method":"listSessions"');
  denied("");
});

test("B5: non-object frames are rejected", () => {
  for (const m of [null, undefined, 42, true, "42", "null", '"listSessions"', "true"]) denied(m);
});

test("B5: array batch frames are rejected (even if every entry is allowed)", () => {
  denied([READ]);
  denied([]);
  denied(JSON.stringify([READ]));
  denied(JSON.stringify([READ, { jsonrpc: "2.0", id: 2, method: "dispatchAction", params: {} }]));
});

test("B5: valid JSON-RPC responses (id + result|error, no method) are allowed", () => {
  assertAllowed({ jsonrpc: "2.0", id: 1, result: {} });
  assertAllowed({ jsonrpc: "2.0", id: "abc", result: null });
  assertAllowed({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "x" } });
  assertAllowed(JSON.stringify({ jsonrpc: "2.0", id: 7, error: { code: -32601, message: "nope" } }));
});

test("B5: other method-less frames are rejected", () => {
  denied({});
  denied("{}");
  denied({ jsonrpc: "2.0", id: 1 });                              // no result/error
  denied({ jsonrpc: "2.0", result: {} });                          // no id
  denied({ jsonrpc: "2.0", id: 1, result: {}, error: { code: 1 } }); // both
  denied({ jsonrpc: "2.0", id: { x: 1 }, result: {} });            // bad id type
  denied({ jsonrpc: "2.0", params: { channel: "ahp-chat:/c" } });  // stray params
});

test("B5: frames with a present but non-string method are rejected", () => {
  denied({ jsonrpc: "2.0", id: 1, method: undefined, result: {} });
  denied({ jsonrpc: "2.0", id: 1, method: null });
  denied({ jsonrpc: "2.0", id: 1, method: 5 });
  denied({ jsonrpc: "2.0", id: 1, method: ["listSessions"] });
});

test("B5: well-formed READ requests and notifications still pass; unknown methods denied", () => {
  assertAllowed(READ);
  assertAllowed(JSON.stringify(READ));
  assertAllowed({ jsonrpc: "2.0", method: "ping" });
  denied({ jsonrpc: "2.0", id: 1, method: "deleteSession", params: {} });
});
