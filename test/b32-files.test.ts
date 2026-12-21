import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { RpcError, type AhpClient } from "@microsoft/agent-host-protocol/client";
import { main, isMutatingCommand } from "../src/cli.js";
import { assertAllowed, CapabilityDeniedError, READ_METHODS, RESOURCE_WRITE_METHODS, type WriteGate } from "../src/capability.js";
import {
  dispatchFilesDelete, dispatchFilesMoveCopy, dispatchFilesWrite, entryUri, filesTargetUris,
  filesTicketPreimage, formatDeletePlan, listResources, mintFilesTicket, planFilesDelete,
  planFilesMoveCopy, planFilesWrite, readResource, resolveResource, type FilesTicketEnvelope,
} from "../src/files.js";
import { CanaryError } from "../src/prompt.js";
import { verifyTicket } from "../src/tickets.js";
import { COMMANDS, validateFlags } from "../src/flags.js";
import { MUTATING_COMMANDS } from "../src/envelope.js";
import { parseDirectUrl } from "../src/direct.js";
import { openDirectTransport } from "../src/direct-transport.js";

const SCOPE = "ws://127.0.0.1:9191/";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

// ---- item 2: the URI-targeted write gate ----

test("gate: resource read half is READ tier; resourceRequest is refused everywhere", () => {
  for (const m of ["resourceList", "resourceResolve", "resourceRead", "createResourceWatch"]) {
    assert.ok(READ_METHODS.has(m), m);
    assert.doesNotThrow(() => assertAllowed({ jsonrpc: "2.0", method: m, params: { channel: "ahp-root://", uri: "file:///x" } }));
  }
  // Item 6 decision, pinned: no resourceRequest verb exists, and the
  // transport refuses the method even with an enabled gate naming
  // the URI — a refusal is never converted into granted access here.
  const gate: WriteGate = { enabled: true, channels: new Set(), resourceUris: new Set(["file:///x"]) };
  assert.throws(
    () => assertAllowed({ jsonrpc: "2.0", method: "resourceRequest", params: { channel: "ahp-root://", uri: "file:///x", write: true } }, gate),
    CapabilityDeniedError,
  );
  assert.deepEqual([...RESOURCE_WRITE_METHODS].sort(),
    ["resourceCopy", "resourceDelete", "resourceMkdir", "resourceMove", "resourceWrite"]);
});

test("gate: a ticket for one URI cannot write another — same channel, different URI refused", () => {
  const gate: WriteGate = { enabled: true, channels: new Set(["ahp-root://"]), resourceUris: new Set(["file:///ws/packet.md"]) };
  const frame = (method: string, params: object) => ({ jsonrpc: "2.0", method, params: { channel: "ahp-root://", ...params } });
  // The ticketed URI passes for every write method that targets it.
  assert.doesNotThrow(() => assertAllowed(frame("resourceWrite", { uri: "file:///ws/packet.md", data: "eA==", encoding: "base64" }), gate));
  assert.doesNotThrow(() => assertAllowed(frame("resourceDelete", { uri: "file:///ws/packet.md" }), gate));
  // The root channel being in `channels` buys nothing: any other URI
  // refuses, for every method, including a prefix-sibling and a
  // parent directory of the ticketed file.
  for (const uri of ["file:///ws/other.md", "file:///ws/packet.md.bak", "file:///ws", "file:///etc/passwd"]) {
    assert.throws(() => assertAllowed(frame("resourceWrite", { uri, data: "eA==", encoding: "base64" }), gate), /resource URI not in write allowlist/, uri);
    assert.throws(() => assertAllowed(frame("resourceDelete", { uri, recursive: true }), gate), CapabilityDeniedError, uri);
    assert.throws(() => assertAllowed(frame("resourceMkdir", { uri }), gate), CapabilityDeniedError, uri);
  }
  // Move/copy need BOTH ends ticketed.
  assert.throws(() => assertAllowed(frame("resourceMove", { source: "file:///ws/packet.md", destination: "file:///ws/moved.md" }), gate), /file:\/\/\/ws\/moved\.md/);
  assert.throws(() => assertAllowed(frame("resourceCopy", { source: "file:///ws/other.md", destination: "file:///ws/packet.md" }), gate), /file:\/\/\/ws\/other\.md/);
  const both: WriteGate = { enabled: true, channels: new Set(), resourceUris: new Set(["file:///ws/packet.md", "file:///ws/moved.md"]) };
  assert.doesNotThrow(() => assertAllowed(frame("resourceMove", { source: "file:///ws/packet.md", destination: "file:///ws/moved.md" }), both));
  // Disabled gate, absent resourceUris, and a non-root channel all refuse.
  assert.throws(() => assertAllowed(frame("resourceWrite", { uri: "file:///ws/packet.md" }), { enabled: false, channels: new Set(), resourceUris: gate.resourceUris }), /WRITE tier disabled/);
  assert.throws(() => assertAllowed(frame("resourceWrite", { uri: "file:///ws/packet.md" }), { enabled: true, channels: new Set(["ahp-root://"]) }), CapabilityDeniedError);
  assert.throws(() => assertAllowed({ jsonrpc: "2.0", method: "resourceWrite", params: { channel: "ahp-session:/x", uri: "file:///ws/packet.md" } }, gate), /root channel/);
  assert.throws(() => assertAllowed(frame("resourceWrite", {}), gate), CapabilityDeniedError);
});

// ---- item 1: entry URI derivation (the root-slash lesson) ----

test("entryUri: root parents keep //, names percent-encode, host URIs win", () => {
  assert.equal(entryUri("file:///", "a.txt"), "file:///a.txt");
  assert.equal(entryUri("file://", "a.txt"), "file:///a.txt");
  assert.equal(entryUri("file:///ws/", "a.txt"), "file:///ws/a.txt");
  assert.equal(entryUri("file:///ws", "with space.txt"), "file:///ws/with%20space.txt");
  assert.equal(entryUri("file:///ws", "a#b?.txt"), "file:///ws/a%23b%3F.txt");
  assert.equal(entryUri("file:///ws", "a.txt", "custom://x/a.txt"), "custom://x/a.txt");
});

// ---- ticket envelope: operations and guards are non-substitutable ----

const env = (over: Partial<FilesTicketEnvelope>): FilesTicketEnvelope => ({
  v: 1, command: "files", operation: "write", hostScope: SCOPE,
  uri: "file:///ws/packet.md", source: null, destination: null,
  contentSha256: sha("packet"), bytes: 6, encoding: "base64", mode: "truncate",
  createOnly: true, ifMatch: null, failIfExists: null, recursive: null, ...over,
});

test("ticket: guard or operation substitution fails verification", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahp-b32-ticket-"));
  try {
    const ticket = mintFilesTicket(dir, env({}));
    assert.doesNotThrow(() => verifyTicket(dir, ticket, "files", filesTicketPreimage(env({}))));
    // Guarded ticket executed unguarded, or with the other guard: no.
    assert.throws(() => verifyTicket(dir, ticket, "files", filesTicketPreimage(env({ createOnly: false }))));
    assert.throws(() => verifyTicket(dir, ticket, "files", filesTicketPreimage(env({ createOnly: false, ifMatch: "W/\"1\"" }))));
    // Same URI, different operation: no.
    assert.throws(() => verifyTicket(dir, ticket, "files", filesTicketPreimage(env({ operation: "delete", recursive: false, contentSha256: null, bytes: null, encoding: null, mode: null, createOnly: null }))));
    // Different content, different host: no.
    assert.throws(() => verifyTicket(dir, ticket, "files", filesTicketPreimage(env({ contentSha256: sha("other") }))));
    assert.throws(() => verifyTicket(dir, ticket, "files", filesTicketPreimage(env({ hostScope: "tunnel:elsewhere" }))));
    assert.deepEqual(filesTargetUris(env({ operation: "move", uri: null, source: "file:///a", destination: "file:///b" })), ["file:///a", "file:///b"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- fake host client for plan/dispatch units ----

interface FakeNode { type: "file" | "directory"; data?: Buffer; etag?: string }
function fakeClient(nodes: Map<string, FakeNode>, opts: { refuse?: RpcError } = {}) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const client = {
    async request(method: string, params: Record<string, unknown>) {
      sent.push({ method, params });
      if (opts.refuse && method.startsWith("resource") && method !== "resourceResolve" && method !== "resourceList" && method !== "resourceRead") throw opts.refuse;
      const uri = params.uri as string;
      switch (method) {
        case "resourceResolve": {
          const n = nodes.get(uri);
          if (!n) throw new RpcError(-32008, `Resource not found: ${uri}`);
          return { uri, type: n.type, size: n.data?.length, etag: n.etag, mtime: "2026-12-21T00:00:00.000Z" };
        }
        case "resourceList": {
          const prefix = uri.endsWith("/") ? uri : `${uri}/`;
          const entries = [...nodes.keys()]
            .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
            .map((k) => ({ name: decodeURIComponent(k.slice(prefix.length)), type: nodes.get(k)?.type }));
          return { entries };
        }
        case "resourceRead": {
          const n = nodes.get(uri);
          if (!n?.data) throw new RpcError(-32008, `Resource not found: ${uri}`);
          const text = n.data.toString("utf8");
          const utf8 = !n.data.includes(0) && Buffer.from(text, "utf8").equals(n.data);
          return utf8 ? { data: text, encoding: "utf-8" } : { data: n.data.toString("base64"), encoding: "base64" };
        }
        case "resourceWrite": {
          const existing = nodes.get(uri);
          if (params.createOnly && existing) throw new RpcError(-32010, "already exists");
          if (params.ifMatch && existing?.etag !== params.ifMatch) throw new RpcError(-32011, "etag mismatch");
          nodes.set(uri, { type: "file", data: Buffer.from(params.data as string, "base64"), etag: "W/\"new\"" });
          return {};
        }
        case "resourceMkdir": nodes.set(uri, { type: "directory" }); return {};
        case "resourceDelete": {
          for (const k of [...nodes.keys()]) if (k === uri || k.startsWith(`${uri}/`)) nodes.delete(k);
          return {};
        }
        case "resourceMove": case "resourceCopy": {
          const src = params.source as string, dst = params.destination as string;
          if (params.failIfExists && nodes.has(dst)) throw new RpcError(-32010, "destination exists");
          nodes.set(dst, { ...(nodes.get(src) as FakeNode) });
          if (method === "resourceMove") nodes.delete(src);
          return {};
        }
        default: throw new RpcError(-32601, `method not found: ${method}`);
      }
    },
  };
  return { client: client as unknown as AhpClient, sent };
}

test("read half: list derives hand-back URIs, resolve absent is null, -32009 propagates", async () => {
  const nodes = new Map<string, FakeNode>([
    ["file:///ws", { type: "directory" }],
    ["file:///ws/a.txt", { type: "file", data: Buffer.from("hello"), etag: "W/\"5\"" }],
    ["file:///ws/with%20space.txt", { type: "file", data: Buffer.from("sp") }],
  ]);
  const { client } = fakeClient(nodes);
  const entries = await listResources(client, "file:///ws");
  assert.deepEqual(entries.map((e) => e.uri).sort(), ["file:///ws/a.txt", "file:///ws/with%20space.txt"]);
  const resolved = await resolveResource(client, "file:///ws/a.txt");
  assert.equal(resolved?.etag, "W/\"5\"");
  assert.equal(await resolveResource(client, "file:///ws/missing.txt"), null);
  const read = await readResource(client, "file:///ws/a.txt");
  assert.equal(read.bytes.toString(), "hello");
  assert.equal(read.sha256, sha("hello"));
  // A permission refusal is not absence.
  const denied = { async request() { throw new RpcError(-32009, "/etc is outside the folders of tester"); } } as unknown as AhpClient;
  await assert.rejects(() => resolveResource(denied, "file:///etc/passwd"), (e: unknown) => e instanceof RpcError && e.code === -32009);
  await assert.rejects(() => listResources(denied, "file:///etc"), (e: unknown) => e instanceof RpcError && e.code === -32009);
});

test("write: canary names kind/guard mismatches; dispatch verifies by readback sha", async () => {
  const nodes = new Map<string, FakeNode>([
    ["file:///ws/dir", { type: "directory" }],
    ["file:///ws/a.txt", { type: "file", data: Buffer.from("old"), etag: "W/\"3\"" }],
  ]);
  const { client, sent } = fakeClient(nodes);
  await assert.rejects(() => planFilesWrite(client, { uri: "file:///ws/dir", createOnly: false, ifMatch: null }), /is a directory/);
  await assert.rejects(() => planFilesWrite(client, { uri: "file:///ws/a.txt", createOnly: true, ifMatch: null }), /already exists/);
  await assert.rejects(() => planFilesWrite(client, { uri: "file:///ws/a.txt", createOnly: false, ifMatch: "W/\"stale\"" }), /etag is/);
  await assert.rejects(() => planFilesWrite(client, { uri: "file:///ws/new.txt", createOnly: false, ifMatch: "W/\"3\"" }), /does not exist/);
  const data = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]); // binary: base64 both ways
  const r = await dispatchFilesWrite(client, { uri: "file:///ws/bin.dat", data, contentSha256: sha(data), createOnly: true, ifMatch: null });
  assert.equal(r.verified, true);
  assert.equal(r.readSha256, sha(data));
  const writeFrame = sent.find((s) => s.method === "resourceWrite");
  assert.equal(writeFrame?.params.channel, "ahp-root://");
  assert.equal(writeFrame?.params.encoding, "base64");
  assert.equal(writeFrame?.params.mode, "truncate");
  assert.equal(writeFrame?.params.createOnly, true);
});

test("move/copy: canary + readback (destination kind/size, move source gone)", async () => {
  const nodes = new Map<string, FakeNode>([
    ["file:///ws/a.txt", { type: "file", data: Buffer.from("hello") }],
    ["file:///ws/b.txt", { type: "file", data: Buffer.from("other!") }],
  ]);
  const { client } = fakeClient(nodes);
  await assert.rejects(() => planFilesMoveCopy(client, { operation: "move", source: "file:///ws/a.txt", destination: "file:///ws/a.txt", failIfExists: false }), /same URI/);
  await assert.rejects(() => planFilesMoveCopy(client, { operation: "copy", source: "file:///ws/missing", destination: "file:///ws/c.txt", failIfExists: false }), /does not exist/);
  await assert.rejects(() => planFilesMoveCopy(client, { operation: "copy", source: "file:///ws/a.txt", destination: "file:///ws/b.txt", failIfExists: true }), /already exists/);
  const plan = await planFilesMoveCopy(client, { operation: "move", source: "file:///ws/a.txt", destination: "file:///ws/b.txt", failIfExists: false });
  assert.equal(plan.destination?.size, 6); // overwrite recorded for the rendering
  const r = await dispatchFilesMoveCopy(client, { operation: "move", source: "file:///ws/a.txt", destination: "file:///ws/b.txt", failIfExists: false, plan });
  assert.equal(r.verified, true);
  assert.equal(r.sourceGone, true);
});

test("delete: canary lists contents, recursive is never implied, rendering names entries", async () => {
  const nodes = new Map<string, FakeNode>([
    ["file:///ws/tree", { type: "directory" }],
    ["file:///ws/tree/one.txt", { type: "file", data: Buffer.from("1") }],
    ["file:///ws/tree/sub", { type: "directory" }],
    ["file:///ws/tree/sub/two.txt", { type: "file", data: Buffer.from("2") }],
  ]);
  const { client } = fakeClient(nodes);
  await assert.rejects(() => planFilesDelete(client, { uri: "file:///ws/tree", recursive: false }),
    (e: unknown) => e instanceof CanaryError && /non-empty directory \(2 direct entries: one\.txt, sub\)/.test(e.message));
  await assert.rejects(() => planFilesDelete(client, { uri: "file:///ws/missing", recursive: true }), /does not exist/);
  const plan = await planFilesDelete(client, { uri: "file:///ws/tree", recursive: true });
  const lines = formatDeletePlan(plan, "file:///ws/tree");
  assert.match(lines[0], /delete directory file:\/\/\/ws\/tree recursive=true directEntries=2/);
  assert.ok(lines.some((l) => l.includes("one.txt")), lines.join("\n"));
  assert.ok(lines.some((l) => l.includes("nested contents")), lines.join("\n"));
  const r = await dispatchFilesDelete(client, { uri: "file:///ws/tree", recursive: true });
  assert.equal(r.verified, true);
  assert.equal(nodes.size, 0);
});

test("host refusal surfaces: -32009 from a write propagates as RpcError, not retried", async () => {
  const nodes = new Map<string, FakeNode>();
  const { client, sent } = fakeClient(nodes, { refuse: new RpcError(-32009, "/ws/packet.md is outside the folders of tester") });
  await assert.rejects(
    () => dispatchFilesWrite(client, { uri: "file:///ws/packet.md", data: Buffer.from("x"), contentSha256: sha("x"), createOnly: false, ifMatch: null }),
    (e: unknown) => e instanceof RpcError && e.code === -32009,
  );
  assert.equal(sent.filter((s) => s.method === "resourceWrite").length, 1);
  assert.equal(sent.some((s) => s.method === "resourceRequest"), false);
});

test("mutating classification: files reads are reads, files writes are mutations", () => {
  assert.ok(MUTATING_COMMANDS.has("files"));
  for (const sub of ["list", "resolve", "read", "watch"]) assert.equal(isMutatingCommand("files", [sub, "--uri", "file:///x"]), false, sub);
  for (const sub of ["write", "mkdir", "move", "copy", "delete"]) assert.equal(isMutatingCommand("files", [sub]), true, sub);
  assert.equal(isMutatingCommand("files", ["bogus"]), false);
  assert.equal(isMutatingCommand("dispose", []), true);
  assert.equal(isMutatingCommand("automations", ["list"]), false);
  assert.ok(COMMANDS.files);
  assert.doesNotThrow(() => validateFlags("files", ["delete", "--uri", "file:///x", "--recursive", "--dry-run"]));
  assert.throws(() => validateFlags("files", ["delete", "--uri", "file:///x", "--bogus"]));
});

// ---- mock WS host: transport refusal + CLI end-to-end ----

const HOME = mkdtempSync(join(tmpdir(), "ahp-b32-state-"));
process.env.AHP_DEVTUNNEL_HOME = HOME;
const fsNodes = new Map<string, FakeNode>([
  ["file:///ws", { type: "directory" }],
  ["file:///ws/a.txt", { type: "file", data: Buffer.from("hello"), etag: "W/\"5\"" }],
  ["file:///ws/tree", { type: "directory" }],
  ["file:///ws/tree/one.txt", { type: "file", data: Buffer.from("1") }],
  ["file:///ws/tree/sub", { type: "directory" }],
]);
const received: string[] = [];
let wss: WebSocketServer; let port = 0;

before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  const fake = fakeClient(fsNodes);
  wss.on("connection", (ws: WebSocket) => {
    ws.on("message", async (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (f.method) received.push(f.method);
      const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result }));
      const fail = (code: number, message: string) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, error: { code, message } }));
      if (f.method === "initialize") return reply({ protocolVersion: "1.1.0", serverSeq: 1, snapshots: [] });
      if (f.method === "createResourceWatch") return reply({ channel: "ahp-resource-watch:/test" });
      if (f.method === "subscribe" && f.params?.channel === "ahp-resource-watch:/test") {
        reply({ snapshot: { state: { root: "file:///ws", recursive: true }, serverSeq: 1 } });
        setTimeout(() => ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action",
          params: { channel: "ahp-resource-watch:/test", serverSeq: 2,
            action: { type: "resourceWatch/changed", changes: { items: [{ uri: "file:///ws/a.txt", type: "updated" }] } } } })), 30);
        return;
      }
      if (f.method === "subscribe") return reply({ snapshot: { state: {}, serverSeq: 1 } });
      if (f.method === "unsubscribe") return reply({});
      if (!f.method || f.id === undefined) return;
      try { reply(await fake.client.request(f.method as never, f.params as never)); }
      catch (e) { fail(e instanceof RpcError ? e.code : -32603, (e as Error).message); }
    });
  });
});
after(() => { wss.close(); rmSync(HOME, { recursive: true, force: true }); });

interface Run { exitCode: number | undefined; lines: string[]; err: string }
async function runMain(argv: string[]): Promise<Run> {
  const lines: string[] = []; const errs: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => { lines.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { errs.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  try { await main(argv); return { exitCode: process.exitCode, lines, err: errs.join("\n") }; }
  finally { mock.restoreAll(); process.exitCode = prior; }
}
const jsonOf = (r: Run) => JSON.parse(r.lines.filter((l) => l.startsWith("{")).at(-1) as string);
const TGT = () => ["--url", `ws://127.0.0.1:${port}`, "--no-token"];

test("transport: a different-URI write frame is refused before bytes reach the socket", async () => {
  const gate: WriteGate = { enabled: true, channels: new Set(), resourceUris: new Set(["file:///ws/gate-probe.md"]) };
  const transport = await openDirectTransport(parseDirectUrl(`ws://127.0.0.1:${port}/`), { writeGate: gate });
  const beforeCount = received.length;
  assert.throws(
    () => transport.send(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "resourceDelete", params: { channel: "ahp-root://", uri: "file:///ws/a.txt", recursive: true } })),
    CapabilityDeniedError,
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(received.length, beforeCount, "refused frame never reached the host");
  transport.send(JSON.stringify({ jsonrpc: "2.0", id: 100, method: "resourceWrite", params: { channel: "ahp-root://", uri: "file:///ws/gate-probe.md", data: "eA==", encoding: "base64" } }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(received.slice(beforeCount).includes("resourceWrite"), "ticketed URI frame went through");
  await transport.close?.().catch(() => {});
});

test("CLI read half: list/resolve/read as one JSON value each", async () => {
  const list = await runMain(["files", "list", ...TGT(), "--uri", "file:///ws", "--json"]);
  assert.equal(list.exitCode, undefined, list.err);
  const lj = jsonOf(list);
  assert.ok(lj.entries.some((e: { uri: string }) => e.uri === "file:///ws/a.txt"), JSON.stringify(lj));
  const res = await runMain(["files", "resolve", ...TGT(), "--uri", "file:///ws/a.txt", "--json"]);
  assert.equal(jsonOf(res).resolved.etag, "W/\"5\"");
  const absent = await runMain(["files", "resolve", ...TGT(), "--uri", "file:///ws/nope.txt", "--json"]);
  assert.equal(absent.exitCode, undefined, absent.err);
  assert.equal(jsonOf(absent).resolved, null);
  const read = await runMain(["files", "read", ...TGT(), "--uri", "file:///ws/a.txt", "--json"]);
  const rj = jsonOf(read);
  assert.equal(Buffer.from(rj.dataBase64, "base64").toString(), "hello");
  assert.equal(rj.sha256, sha("hello"));
});

test("CLI write: dry-run mints (content redacted), live needs the flag, then verifies", async () => {
  const packet = join(HOME, "packet.md");
  writeFileSync(packet, "# packet\nsecret body\n");
  const dry = await runMain(["files", "write", ...TGT(), "--uri", "file:///ws/packet.md", "--from-file", packet, "--create-only", "--dry-run", "--json"]);
  assert.equal(dry.exitCode, undefined, dry.err);
  const dj = jsonOf(dry);
  assert.ok(typeof dj.ticket === "string" && dj.ticket.startsWith("v1."));
  assert.ok(!JSON.stringify(dj).includes("secret body"), "content never printed");
  assert.equal(dj.plan.existing, null);
  // Live without .write-enabled refuses before connecting.
  const noFlag = await runMain(["files", "write", ...TGT(), "--uri", "file:///ws/packet.md", "--from-file", packet, "--create-only", "--confirm-sha256", dj.ticket, "--json"]);
  assert.equal(noFlag.exitCode, 1);
  assert.equal(jsonOf(noFlag).error, "gate-disabled");
  // The refused run did not consume the ticket (flag check precedes
  // verify): raise the flag and the same ticket executes.
  writeFileSync(join(HOME, ".write-enabled"), "");
  const live = await runMain(["files", "write", ...TGT(), "--uri", "file:///ws/packet.md", "--from-file", packet, "--create-only", "--confirm-sha256", dj.ticket, "--json"]);
  assert.equal(live.exitCode, undefined, live.err);
  assert.equal(jsonOf(live).dispatched.verified, true);
  assert.equal(fsNodes.get("file:///ws/packet.md")?.data?.toString(), "# packet\nsecret body\n");
  // Ticket is single-use.
  const replay = await runMain(["files", "write", ...TGT(), "--uri", "file:///ws/packet.md", "--from-file", packet, "--create-only", "--confirm-sha256", dj.ticket, "--json"]);
  assert.equal(replay.exitCode, 1);
  assert.equal(jsonOf(replay).error, "sha-mismatch");
});

test("CLI delete: dry-run names the contents; non-recursive refuses; recursive verifies", async () => {
  const refused = await runMain(["files", "delete", ...TGT(), "--uri", "file:///ws/tree", "--dry-run", "--json"]);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.err + refused.lines.join("\n"), /non-empty directory \(2 direct entries/);
  const dry = await runMain(["files", "delete", ...TGT(), "--uri", "file:///ws/tree", "--recursive", "--dry-run", "--json"]);
  assert.equal(dry.exitCode, undefined, dry.err);
  const dj = jsonOf(dry);
  assert.equal(dj.plan.directEntries, 2);
  assert.deepEqual(dj.plan.entryNames.sort(), ["one.txt", "sub"]);
  assert.match(dry.err, /directEntries=2/);
  const live = await runMain(["files", "delete", ...TGT(), "--uri", "file:///ws/tree", "--recursive", "--confirm-sha256", dj.ticket, "--json"]);
  assert.equal(live.exitCode, undefined, live.err);
  assert.equal(jsonOf(live).dispatched.verified, true);
  assert.equal(fsNodes.has("file:///ws/tree"), false);
});

test("CLI usage discipline: read subcommands take no ticket; stray guards refuse", async () => {
  const a = await runMain(["files", "list", ...TGT(), "--uri", "file:///ws", "--dry-run", "--json"]);
  assert.equal(a.exitCode, 1); assert.equal(jsonOf(a).error, "usage");
  const b = await runMain(["files", "write", ...TGT(), "--uri", "file:///ws/x", "--from-file", "f", "--recursive", "--dry-run", "--json"]);
  assert.equal(b.exitCode, 1); assert.equal(jsonOf(b).error, "usage");
  const c = await runMain(["files", "delete", "--uri", "file:///ws/x", "--confirm-sha256", "0".repeat(64), "--json"]);
  assert.equal(c.exitCode, 1); assert.equal(jsonOf(c).error, "usage"); // no explicit target
  const readBack = readFileSync(join(HOME, ".action-log.jsonl"), "utf8");
  assert.ok(readBack.includes("\"files\""), "live files writes are action-logged");
});

test("CLI watch: one batch, verified by readback resolve", async () => {
  const r = await runMain(["files", "watch", ...TGT(), "--uri", "file:///ws", "--recursive", "--timeout", "5", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  const j = jsonOf(r);
  assert.equal(j.channel, "ahp-resource-watch:/test");
  assert.deepEqual(j.changes, [{ uri: "file:///ws/a.txt", type: "updated" }]);
  assert.deepEqual(j.readback, [{ uri: "file:///ws/a.txt", type: "updated", resolves: true, consistent: true }]);
  assert.equal(j.timedOut, false);
});
