/** `term` (bounded terminal snapshot) and the secret scrubber: pipeline
 *  ordering strip → scrub → bound, --raw, both URI forms, structured parts
 *  in --json, and the scrubber's pattern classes. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { main } from "../src/cli.js";
import { TOKEN_ENV } from "../src/direct.js";
import { REDACTED, scrubCommandLine, scrubSecrets } from "../src/scrub.js";
import { boundTail, isTerminalUri, processTerminal, renderTerminal, stripAnsi } from "../src/terminal.js";
import { READ_METHODS } from "../src/capability.js";

const HOME = mkdtempSync(join(tmpdir(), "ahp-cli-term-state-"));
process.env.AHP_DEVTUNNEL_HOME = HOME;
process.env[TOKEN_ENV] = "term-test-token";

const ESC = "\x1b";
const SECRET = "sk-live0123456789abcdefSECRETTAIL";
const T1 = "ahp-terminal:/term-1";
const T2 = "agenthost-terminal:/abc123";
const TERMINALS: Record<string, unknown> = {
  [T1]: {
    title: "build", cwd: "file:///work/a", isPty: true, supportsCommandDetection: true,
    lifecycle: { status: "exited", exitCode: 0 }, claim: { kind: "client", clientId: "x" },
    content: [
      { type: "unclassified", value: `${ESC}[32mready${ESC}[0m\n` },
      { type: "command", commandId: "c1", commandLine: `curl -H "Authorization: Bearer abc.def.ghi" https://example.test`, output: `ok\n${ESC}[1mdone${ESC}[0m\n`, timestamp: 1, isComplete: true, exitCode: 0, durationMs: 12 },
    ],
  },
  [T2]: { title: "plain", lifecycle: { status: "running" }, claim: { kind: "client", clientId: "x" }, isPty: false, content: [{ type: "unclassified", value: `export OPENAI_API_KEY=${SECRET}\n${ESC}[31mred${ESC}[0m\n` }] },
};

let wss: WebSocketServer; let port = 0;
const methods: string[] = [];
before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string } };
      if (f.method) methods.push(f.method);
      const ch = f.params?.channel ?? "";
      if (f.method === "initialize") return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
      if (f.method === "subscribe") return reply(f.id, TERMINALS[ch] ? { snapshot: { state: TERMINALS[ch], serverSeq: 1 } } : {});
      if (f.id !== undefined) reply(f.id, {});
    });
  });
});
after(() => { wss.close(); rmSync(HOME, { recursive: true, force: true }); });

interface Run { exitCode: number | undefined; out: string; err: string }
async function run(argv: string[]): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n") };
  } finally { process.exitCode = prior; mock.restoreAll(); }
}
const U = () => ["term", "--url", `ws://127.0.0.1:${port}`];

// ---- scrubber ----

test("scrub: Bearer tokens", () => {
  assert.equal(scrubSecrets("Authorization: Bearer abc.def-ghi_123=="), `Authorization: Bearer ${REDACTED}`);
  assert.equal(scrubSecrets("curl -H 'authorization: bearer Zm9vYmFy'"), `curl -H 'authorization: bearer ${REDACTED}'`);
  assert.equal(scrubSecrets("Basic dXNlcjpwYXNz"), `Basic ${REDACTED}`);
});

test("scrub: Authorization token scheme fully redacted (D-0057, Reed F-1)", () => {
  // Before the fix this scrubbed to "Authorization: [REDACTED] abc123":
  // PAIR_RE ate the scheme word "token" as the pair value and the real
  // secret survived. The whole credential must go, on both surfaces.
  assert.equal(scrubSecrets("curl -H 'Authorization: token abc123'"), `curl -H 'Authorization: token ${REDACTED}'`);
  assert.equal(scrubCommandLine("curl -H 'Authorization: token abc123' https://example.test"), `curl -H 'Authorization: token ${REDACTED}' https://example.test`);
  assert.equal(scrubSecrets("Authorization: token abc123"), `Authorization: token ${REDACTED}`);
  assert.equal(scrubSecrets(scrubSecrets("Authorization: token abc123")), `Authorization: token ${REDACTED}`, "idempotent");
});

test("scrub: sk- keys and GitHub tokens", () => {
  assert.equal(scrubSecrets(`key is ${SECRET}.`), `key is ${REDACTED}.`);
  assert.equal(scrubSecrets("token ghp_abcdefghijklmnopqrstuvwxyz0123"), `token ${REDACTED}`);
  assert.equal(scrubSecrets("a task-list and sk-1 stay"), "a task-list and sk-1 stay", "short/ordinary words untouched");
});

test("scrub: key=value / KEY: value secret pairs; line structure kept", () => {
  assert.equal(scrubSecrets("export API_KEY=hunter2\nnext"), `export API_KEY=${REDACTED}\nnext`);
  assert.equal(scrubSecrets("DB_PASSWORD: s3cr3t!"), `DB_PASSWORD: ${REDACTED}`);
  assert.equal(scrubSecrets(`{"client_secret": "abc123", "name": "x"}`), `{"client_secret": "${REDACTED}", "name": "x"}`);
  assert.equal(scrubSecrets("https://h.test/cb?access_token=abc&state=1"), `https://h.test/cb?access_token=${REDACTED}&state=1`);
  assert.equal(scrubSecrets("max_tokens: 100\nstatus: ok"), "max_tokens: 100\nstatus: ok", "non-secret names untouched");
  const multi = "a\nTOKEN=x1\nb\nsecret: y2\n";
  assert.equal(scrubSecrets(multi).split("\n").length, multi.split("\n").length);
  assert.equal(scrubSecrets(scrubSecrets(multi)), scrubSecrets(multi), "idempotent");
});

// ---- pipeline ----

test("stripAnsi removes CSI/OSC/two-byte escapes, keeps text", () => {
  assert.equal(stripAnsi(`${ESC}[1;31mred${ESC}[0m ${ESC}]0;title\x07x${ESC}(B\r\n`), "red x\n");
});

test("boundTail: last N lines, then a byte cap that never splits a character", () => {
  assert.deepEqual(boundTail("a\nb\nc\n", 2, 100), { text: "b\nc\n", truncated: true });
  assert.deepEqual(boundTail("a\nb\n", 5, 100), { text: "a\nb\n", truncated: false });
  const r = boundTail("ééé", 5, 3); // 6 bytes; a 3-byte tail starts mid-character
  assert.equal(r.text, "é"); assert.equal(r.truncated, true);
});

test("pipeline order: a secret split by the truncation cut never leaks its tail", () => {
  // The secret straddles the byte cut: bounding first would leave the
  // tail "…SECRETTAIL" with no sk- prefix for the scrubber to match.
  const line = `${SECRET}\n`;
  const naive = boundTail(line, 10, 12).text; // bound-then-scrub would leak this tail
  assert.equal(scrubSecrets(naive), naive, "the cut tail no longer looks like a secret");
  assert.ok(naive.includes("SECRETTAIL"));
  const r = processTerminal(T1, { content: [{ type: "unclassified", value: line }] }, { raw: false, maxLines: 10, maxBytes: 6 });
  assert.equal(r.truncated, true);
  assert.ok(!JSON.stringify(r).includes("SECRETTAIL"));
  assert.ok(!JSON.stringify(r).includes("0123456789"));
});

test("pipeline order: escapes inside a secret are stripped before scrubbing", () => {
  const value = `Authorization: Bearer ${ESC}[1mabc${ESC}[0mdef123\nKEY=${ESC}[33mhidden${ESC}[0m\n`;
  const r = processTerminal(T1, { content: [{ type: "unclassified", value }] }, { raw: false, maxLines: 10, maxBytes: 1000 });
  const text = (r.parts[0] as { text: string }).text;
  assert.equal(text, `Authorization: Bearer ${REDACTED}\nKEY=${REDACTED}\n`);
});

test("--raw skips ANSI stripping only: still scrubbed, still capped", () => {
  const value = `${ESC}[31mline1${ESC}[0m\nAPI_KEY=abc123\nline3\n`;
  const r = processTerminal(T1, { content: [{ type: "unclassified", value }] }, { raw: true, maxLines: 2, maxBytes: 1000 });
  const text = (r.parts[0] as { text: string }).text;
  assert.equal(text, `API_KEY=${REDACTED}\nline3\n`);
  assert.equal(r.truncated, true);
  const keep = processTerminal(T1, { content: [{ type: "unclassified", value }] }, { raw: true, maxLines: 10, maxBytes: 1000 });
  assert.ok((keep.parts[0] as { text: string }).text.includes(`${ESC}[31m`), "escapes kept with --raw");
});

test("bounding across parts: older parts dropped, truncated reported", () => {
  const content = [
    { type: "unclassified", value: "old1\nold2\n" },
    { type: "command", commandLine: "ls", output: "x\ny\n", isComplete: true, exitCode: 0 },
  ];
  const r = processTerminal(T1, { content }, { raw: false, maxLines: 2, maxBytes: 1000 });
  assert.equal(r.truncated, true);
  // The `$ ls` header costs one of the 2 lines, so only one output line fits.
  assert.deepEqual(r.parts, [{ type: "command", commandLine: "ls", output: "y\n", isComplete: true, exitCode: 0 }]);
  assert.equal(r.lines, 2);
  const all = processTerminal(T1, { content }, { raw: false, maxLines: 10, maxBytes: 1000 });
  assert.equal(all.truncated, false); assert.equal(all.parts.length, 2);
});

test("command headers are bounded by --max-bytes: a 50 KiB command line under a 1-byte budget", () => {
  const big = "x".repeat(50 * 1024);
  const r = processTerminal(T1, { content: [{ type: "command", commandLine: big, output: "ok\n" }] }, { raw: false, maxLines: 200, maxBytes: 1 });
  assert.equal(r.truncated, true);
  const rendered = renderTerminal(r);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= 1, `rendered ${Buffer.byteLength(rendered, "utf8")} bytes within budget`);
  assert.equal(r.bytes, Buffer.byteLength(rendered, "utf8"), "reported bytes describe the rendered surface");
});

test("command headers count against --lines: multi-line and empty-output commands under a small line budget", () => {
  const content = [
    { type: "command", commandLine: "one", output: "" },
    { type: "command", commandLine: "two\ncontinued", output: "" },
    { type: "command", commandLine: "three", output: "" },
  ];
  // The rendered headers alone cost 1 + 2 + 1 = 4 lines; the budget is 2.
  const r = processTerminal(T1, { content }, { raw: false, maxLines: 2, maxBytes: 100000 });
  assert.equal(r.truncated, true);
  assert.ok(r.lines <= 2, `reported lines ${r.lines} within budget`);
  const rendered = renderTerminal(r);
  assert.equal(r.bytes, Buffer.byteLength(rendered, "utf8"), "reported bytes describe the rendered surface");
  assert.ok(!rendered.includes("one"), "the oldest header was dropped or truncated away");
});

test("terminal URI forms", () => {
  assert.equal(isTerminalUri(T1), true);
  assert.equal(isTerminalUri(T2), true);
  assert.equal(isTerminalUri("ahp-session:/x"), false);
  assert.equal(isTerminalUri("https://x/terminal"), false);
});

// ---- CLI ----

test("term --json (ahp-terminal:/ form): structured parts preserved, stripped + scrubbed; read-tier methods only", async () => {
  methods.length = 0;
  const r = await run([...U(), "--terminal", T1, "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const v = JSON.parse(r.out) as Record<string, unknown>;
  assert.equal(v.terminal, T1); assert.equal(v.title, "build"); assert.equal(v.cwd, "file:///work/a");
  assert.equal(v.isPty, true); assert.equal(v.supportsCommandDetection, true);
  assert.deepEqual(v.lifecycle, { status: "exited", exitCode: 0 });
  assert.equal(v.truncated, false);
  assert.deepEqual(v.parts, [
    { type: "unclassified", text: "ready\n" },
    { type: "command", commandId: "c1", commandLine: `curl -H "Authorization: Bearer ${REDACTED}" https://example.test`, output: "ok\ndone\n", isComplete: true, exitCode: 0, durationMs: 12 },
  ]);
  assert.ok(!r.out.includes("abc.def.ghi"));
  assert.deepEqual([...new Set(methods)].sort(), ["initialize", "subscribe", "unsubscribe"]);
  for (const m of methods) assert.ok(READ_METHODS.has(m), m);
  assert.equal(READ_METHODS.has("getTerminal"), false, "no allowlist widening");
});

test("term human mode (agenthost-terminal:/ form): flat text on stdout, header on stderr, secrets scrubbed", async () => {
  const r = await run([...U(), "--terminal", T2]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.equal(r.out, `export OPENAI_API_KEY=${REDACTED}\nred`);
  assert.match(r.err, /terminal=agenthost-terminal:\/abc123 lines=2 .*truncated=false status=running/);
});

test("term --raw keeps escapes but still scrubs; --lines bounds", async () => {
  const r = await run([...U(), "--terminal", T2, "--raw", "--lines", "1", "--json"]);
  const v = JSON.parse(r.out) as { parts: Array<{ text: string }>; truncated: boolean };
  assert.equal(v.truncated, true);
  assert.equal(v.parts[0].text, `${ESC}[31mred${ESC}[0m\n`);
  assert.ok(!r.out.includes(SECRET));
});

test("term errors: bad URI / bad bounds are usage; unknown terminal is host-error", async () => {
  for (const argv of [[...U(), "--terminal", "ahp-session:/x", "--json"], [...U(), "--terminal", T1, "--lines", "0", "--json"], [...U(), "--json"]]) {
    const r = await run(argv);
    assert.equal(r.exitCode, 1);
    assert.equal((JSON.parse(r.out) as { error: string }).error, "usage");
  }
  const r = await run([...U(), "--terminal", "ahp-terminal:/nope", "--json"]);
  assert.equal(r.exitCode, 1);
  assert.equal((JSON.parse(r.out) as { error: string }).error, "host-error");
});
