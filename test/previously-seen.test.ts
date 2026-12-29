/** Held rows (src/previously-seen.ts): an empty or failed listing checked
 *  against what this client saw on the host before. The positive case
 *  replays the shape of a real silent-empty host (four archived sessions,
 *  then a clean zero) through `state`, `sessions` and the serve-mcp
 *  `list_sessions` tool; the closures come from real `archive` and
 *  `dispose` runs as well as from written log lines. */
import { test, mock, before, after, beforeEach } from "node:test"; import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { ACTION_LOG_FILE } from "../src/action-log.js";
import { SPAWN_LEDGER_FILE } from "../src/build-registry.js";
import { main } from "../src/cli.js";
import { openDirectTransport } from "../src/direct-transport.js";
import { TOKEN_ENV, parseDirectUrl, tokenBindingPath } from "../src/direct.js";
import { McpContext } from "../src/mcp/context.js";
import { McpCore } from "../src/mcp/core.js";
import { LIFECYCLE_FILE } from "../src/mcp/lifecycle.js";
import { buildTools } from "../src/mcp/tools.js";
import { PREVIOUSLY_SEEN_FILE, checkCatalogue, heldRows, hostScopes, recordListing, type CatalogEntry } from "../src/previously-seen.js";

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "silent-empty-host.json"), "utf8")) as {
  store: { uri: string; flags: number }[];
  servedWhenSilent: { sessions: Record<string, any>; state: Record<string, any> };
};
const VANISHED = FIXTURE.store.map((s) => s.uri);
const [A, B, C, E] = VANISHED;
const IDLE = 1, ARCHIVED = 64;

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-held-"));
delete process.env[TOKEN_ENV];
after(() => rmSync(ROOT_TMP, { recursive: true, force: true }));
let n = 0;
const freshDir = (): string => { const d = join(ROOT_TMP, `home-${++n}`); mkdirSync(d, { mode: 0o700 }); return d; };
const jsonl = (dir: string, file: string, ...lines: Record<string, unknown>[]) => appendFileSync(join(dir, file), lines.map((l) => JSON.stringify(l) + "\n").join(""));

// ---- a fake host whose catalogue can go silent ---------------------------

const TOKEN = "held-rows-token";
const states = new Map<string, any>();
let listing: "normal" | "silent" | "fails" = "normal";
let wss: WebSocketServer; let port = 0;
before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let serverSeq = 1;
    const send = (o: Record<string, unknown>) => ws.send(JSON.stringify({ jsonrpc: "2.0", ...o }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: any };
      const ch: string = f.params?.channel ?? "";
      switch (f.method) {
        case "initialize": return send({ id: f.id, result: { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] } });
        case "listSessions":
          if (listing === "fails") return send({ id: f.id, error: { code: -32000, message: "catalogue unavailable" } });
          return send({ id: f.id, result: { items: listing === "silent" ? [] : [...states.values()].map((s) => ({ resource: s.resource, provider: s.provider, title: s.title, status: s.status, modifiedAt: "2026-12-10T12:00:00.000Z" })) } });
        case "subscribe": return send({ id: f.id, result: states.has(ch) ? { snapshot: { state: states.get(ch), serverSeq: 1 } } : {} });
        case "dispatchAction": {
          const s = states.get(ch);
          if (f.params.action.type === "session/isArchivedChanged") s.status = f.params.action.isArchived ? s.status | ARCHIVED : s.status & ~ARCHIVED;
          return send({ method: "action", params: { channel: ch, action: f.params.action, serverSeq: ++serverSeq, origin: { clientId: "x", clientSeq: f.params.clientSeq } } });
        }
        case "disposeSession": states.delete(ch); return send({ id: f.id, result: null });
        default: if (f.id !== undefined) send({ id: f.id, result: {} });
      }
    });
  });
});
after(() => wss.close());
const serve = (sessions: { uri: string; status: number; title?: string }[]) => {
  states.clear();
  for (const s of sessions) states.set(s.uri, { resource: s.uri, provider: "claude", title: s.title ?? "", status: s.status, lifecycle: "ready", activeClients: [], chats: [], customizations: [] });
};
beforeEach(() => { listing = "normal"; serve(FIXTURE.store.map((s) => ({ uri: s.uri, status: IDLE | s.flags }))); });

const TOKEN_FILE = join(ROOT_TMP, "token"); writeFileSync(TOKEN_FILE, `${TOKEN}\n`);
const URL_ = () => `ws://127.0.0.1:${port}`;
const SCOPE = () => parseDirectUrl(URL_()).url;
async function run(h: string, cmd: string, ...rest: string[]): Promise<{ exitCode: number | undefined; out: string; err: string }> {
  const out: string[] = []; const err: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const priorHome = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = h;
  try {
    await main([cmd, "--url", URL_(), "--token-file", TOKEN_FILE, ...rest]);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n") };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome;
  }
}
async function json(h: string, cmd: string, ...rest: string[]): Promise<Record<string, any>> {
  const r = await run(h, cmd, ...rest, "--json");
  assert.equal(r.exitCode, undefined, r.err);
  return JSON.parse(r.out);
}
async function mcpList(h: string): Promise<Record<string, any>> {
  const target = parseDirectUrl(URL_());
  const ctx = new McpContext({
    seat: "seat", stateDir: h, policyActive: false, warn: () => {},
    hosts: [{ name: "fake", scope: target.url, connect: async (gate) => {
      const client = new AhpClient(await openDirectTransport(target, { token: undefined, writeGate: gate }));
      client.connect();
      return { client, clientId: "c", label: target.label, tunnelId: "", scope: target.url, gate, close: async () => { await client.shutdown().catch(() => {}); } };
    } }],
  });
  try {
    return await new Promise((resolve) => {
      const core = new McpCore(buildTools(ctx), { name: "t", version: "0" }, (m: any) => { if (m.id === 1) resolve(m.result.structuredContent); });
      core.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sessions", arguments: {} } });
    });
  } finally { await ctx.closeAll(); }
}
const heldUris = (r: Record<string, any>): string[] => (r.heldRows?.rows ?? []).map((x: any) => x.session).sort();

// ---- positive: the captured case -----------------------------------------

test("positive: four sessions listed, then a clean zero: state, sessions and list_sessions each name all four", async () => {
  const h = freshDir();
  const good = await json(h, "state");
  assert.deepEqual([good.counts.listed, good.counts.archived, good.counts.heldRows], [4, 4, 0]);
  assert.ok(!("heldRows" in good));

  listing = "silent";
  const st = await json(h, "state");
  // The host's half is exactly what the capture holds: a clean zero, no error.
  assert.deepEqual({ ...st.counts, heldRows: undefined }, { ...FIXTURE.servedWhenSilent.state.counts, heldRows: undefined });
  assert.equal(st.listError, null);
  assert.deepEqual(st.sessions, []);
  assert.equal(st.counts.heldRows, 4);
  assert.equal(st.heldRows.reason, "empty-listing");
  assert.deepEqual(heldUris(st), [...VANISHED].sort());
  assert.ok(st.heldRows.rows.every((r: any) => r.archived === true && r.sources.join() === "listing" && r.lastSeenAt === st.heldRows.lastListedAt));

  // The empty read did not overwrite the record: every surface still says so.
  const se = await json(h, "sessions");
  assert.deepEqual(se.enumeration, FIXTURE.servedWhenSilent.sessions.enumeration);
  assert.deepEqual(se.sessions, []);
  assert.deepEqual(heldUris(se), [...VANISHED].sort());
  const mcp = await mcpList(h);
  assert.equal(mcp.listError, null);
  assert.equal(mcp.counts.heldRows, 4);
  assert.deepEqual(heldUris(mcp), [...VANISHED].sort());

  for (const verb of ["state", "sessions"]) {
    const human = await run(h, verb);
    assert.match(human.out, /^HELD ROWS: the host listed nothing, but this client saw 4 sessions here/m);
    for (const uri of VANISHED) assert.ok(human.out.includes(`held ${uri} `), `${verb} names ${uri}`);
  }
  // The host recovers: no held rows.
  listing = "normal";
  assert.ok(!("heldRows" in await json(h, "state")));
});

test("positive: a listing recorded by sessions or by list_sessions is held too", async () => {
  for (const list of [(h: string) => json(h, "sessions"), mcpList]) {
    listing = "normal";
    const h = freshDir();
    await list(h);
    listing = "silent";
    assert.deepEqual(heldUris(await json(h, "state")), [...VANISHED].sort());
  }
});

test("a failed listing shows the held rows beside the error, as unknown rather than missing", async () => {
  const h = freshDir();
  await json(h, "state");
  listing = "fails";
  const st = await json(h, "state");
  assert.match(st.listError, /catalogue unavailable/);
  assert.equal(st.heldRows.reason, "listing-failed");
  assert.deepEqual(heldUris(st), [...VANISHED].sort());
  assert.match((await run(h, "sessions")).out, /HELD ROWS: the host's listing failed; .* Whether they still exist is unknown\./);
});

// ---- negative: a genuinely empty host ------------------------------------

test("negative: a host never seen with sessions stays a plain empty result", async () => {
  const h = freshDir();
  listing = "silent";
  for (const r of [await json(h, "state"), await json(h, "sessions"), await mcpList(h)]) {
    assert.ok(!("heldRows" in r) && !("heldRowsError" in r));
    assert.deepEqual(r.sessions, []);
  }
  for (const verb of ["state", "sessions"]) assert.doesNotMatch((await run(h, verb)).out, /held/i);
  assert.ok(!existsSync(join(h, PREVIOUSLY_SEEN_FILE)));
});

test("negative + guard, end to end: sessions closed by real archive and dispose runs are never held", async () => {
  const h = freshDir();
  serve([{ uri: A, status: IDLE }, { uri: B, status: IDLE }, { uri: C, status: IDLE }]);
  writeFileSync(join(h, ".write-enabled"), ""); writeFileSync(join(h, ".write-sessions"), [A, B, C].join("\n") + "\n");
  const close = async (cmd: string, uri: string, ...flags: string[]) => {
    const { ticketSha256 } = await json(h, cmd, "--session", uri, ...flags, "--dry-run");
    await json(h, cmd, "--session", uri, ...flags, "--confirm-sha256", ticketSha256);
  };
  await json(h, "state");
  await close("dispose", A);
  await close("archive", B);
  listing = "silent";
  const one = await json(h, "state");
  assert.deepEqual(heldUris(one), [C]);
  assert.equal(one.heldRows.closedByClient, 2);

  listing = "normal"; await close("archive", C); listing = "silent";
  for (const r of [await json(h, "state"), await json(h, "sessions"), await mcpList(h)]) assert.ok(!("heldRows" in r));

  // Unarchived again by this client: open, so its loss is reported.
  listing = "normal"; await close("archive", C, "--unarchive"); listing = "silent";
  assert.deepEqual(heldUris(await json(h, "state")), [C]);
});

// ---- the guard, case by case ---------------------------------------------

const HOST = "ws://127.0.0.1:19187/";
const T = (s: number) => new Date(Date.parse("2026-12-23T20:00:00.000Z") + s * 1000);
const entries = (archived = false): CatalogEntry[] => VANISHED.map((uri) => ({ uri, title: null, archived }));
const line = (o: Record<string, unknown>) => ({ ts: T(10).toISOString(), host: HOST, params: {}, attempt: `a-${++n}`, phase: "outcome", result: "ok", certainty: "verified", ...o });
const held = (dir: string, scopes = [HOST]) => (heldRows(dir, scopes, { reason: "empty-listing" })?.rows ?? []).map((r) => r.session);

test("guard: archives and disposals by CLI, serve-mcp or lifecycle line are subtracted, over any route to the host", () => {
  const dir = freshDir();
  recordListing(dir, [HOST], entries(), T(0));
  jsonl(dir, ACTION_LOG_FILE,
    line({ command: "dispose", session: A }),
    line({ command: "mcp:archive_session", session: B, params: { archived: true }, host: "tunnel:same-host" }));
  jsonl(dir, LIFECYCLE_FILE, { ts: T(11).toISOString(), session: C, kind: "disposed", host: HOST });
  assert.deepEqual(held(dir), [E]);
  jsonl(dir, ACTION_LOG_FILE, line({ command: "archive", session: E })); // a line from before params.archived existed
  assert.deepEqual(held(dir), []);
});

test("guard: a refused or never-dispatched close does not count; a dispatched one with an unknown outcome does", () => {
  const dir = freshDir();
  recordListing(dir, [HOST], entries(), T(0));
  const intent = (attempt: string, session: string) => line({ command: "dispose", session, attempt, phase: "intent", result: null, certainty: "UNKNOWN" });
  jsonl(dir, ACTION_LOG_FILE,
    line({ command: "dispose", session: A, result: "refused" }),
    line({ command: "archive", session: B, result: "error" }),               // failed before dispatch
    intent("killed", C),                                                     // no outcome line
    intent("timeout", E), line({ command: "dispose", session: E, attempt: "timeout", result: "error", certainty: "UNKNOWN" }));
  assert.deepEqual(held(dir), [A, B]);
  // A later listing still has all four, open: the unknown closes did not take.
  recordListing(dir, [HOST], entries(), T(60));
  assert.deepEqual(held(dir), VANISHED);
});

test("guard: archived by another client is held; archived by this one is not, however the listing shows it", () => {
  const dir = freshDir();
  recordListing(dir, [HOST], entries(true), T(60));
  assert.deepEqual(held(dir), VANISHED);
  jsonl(dir, ACTION_LOG_FILE, ...VANISHED.map((session) => line({ command: "archive", session, params: { archived: true } })));
  assert.deepEqual(held(dir), []);
});

test("guard: unreadable client records assert no rows and say why", () => {
  const dir = freshDir(); const warned: string[] = [];
  recordListing(dir, [HOST], entries(), T(0));
  mkdirSync(join(dir, ACTION_LOG_FILE)); // exists, cannot be read as a file
  const r = checkCatalogue(dir, [HOST], [], T(5), (s) => warned.push(s));
  assert.equal(r.heldRows, undefined);
  assert.match(r.heldRowsError ?? "", /unreadable/);
  assert.equal(warned.length, 1);
});

test("guard: an unreadable spawn ledger is reported too, not read as empty", () => {
  const dir = freshDir();
  recordListing(dir, [HOST], entries(), T(0));
  mkdirSync(join(dir, SPAWN_LEDGER_FILE));
  const r = checkCatalogue(dir, [HOST], [], T(5), () => {});
  assert.equal(r.heldRows, undefined);
  assert.match(r.heldRowsError ?? "", /unreadable/);
});

test("guard: a host-mismatch override line is neither a close nor a sighting", async () => {
  // Written by a real run: a dry-run archive under --allow-host-mismatch.
  const h = freshDir();
  serve([{ uri: A, status: IDLE }, { uri: B, status: IDLE }]);
  writeFileSync(join(h, ".write-enabled"), ""); writeFileSync(join(h, ".write-sessions"), `${A}\n`);
  await json(h, "state");
  const binding = tokenBindingPath(TOKEN_FILE); writeFileSync(binding, "ws://127.0.0.1:1\n");
  const dry = await run(h, "archive", "--allow-host-mismatch", "--session", A, "--dry-run", "--json").finally(() => rmSync(binding));
  assert.equal(dry.exitCode, undefined, dry.err);
  const logged = readFileSync(join(h, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(logged.map((l) => [l.command, l.session, l.result, l.params.allowHostMismatch]), [["archive", A, "ok", true]]);
  listing = "silent";
  assert.deepEqual(heldUris(await json(h, "state")), [A, B]);

  const dir = freshDir();
  jsonl(dir, ACTION_LOG_FILE, line({ command: "show", session: "ahp-session:/typo", params: { allowHostMismatch: true } }));
  assert.deepEqual(held(dir), []);
});

test("a state dir that cannot be used never fails the read", async () => {
  const h = join(ROOT_TMP, "not-a-dir", "home"); writeFileSync(join(ROOT_TMP, "not-a-dir"), "");
  const good = await run(h, "state", "--json");
  assert.equal(good.exitCode, undefined, good.err);
  assert.equal(JSON.parse(good.out).counts.listed, 4);
  assert.match(good.err, /could not record this listing/);
});

test("an empty listing on a machine with no state dir creates none", async () => {
  const h = join(ROOT_TMP, "never-made");
  listing = "silent";
  await json(h, "state");
  assert.ok(!existsSync(h));
});

test("archive's action-log lines carry the direction", async () => {
  const h = freshDir();
  serve([{ uri: A, status: IDLE }]);
  writeFileSync(join(h, ".write-enabled"), ""); writeFileSync(join(h, ".write-sessions"), `${A}\n`);
  for (const flags of [[], ["--unarchive"]]) {
    const { ticketSha256 } = await json(h, "archive", "--session", A, ...flags, "--dry-run");
    await json(h, "archive", "--session", A, ...flags, "--confirm-sha256", ticketSha256);
  }
  const logged = readFileSync(join(h, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(logged.map((l) => [l.phase, l.params.archived]), [["intent", true], ["outcome", true], ["intent", false], ["outcome", false]]);
});

// ---- the record ----------------------------------------------------------

test("record: a non-empty listing replaces the host's last one; other hosts keep theirs; a torn file is replaced", () => {
  const dir = freshDir();
  recordListing(dir, [HOST], entries(), T(0));
  recordListing(dir, ["tunnel:other"], [{ uri: "ahp-session:/other", title: "o", archived: false }], T(1));
  recordListing(dir, [HOST], entries().slice(0, 1), T(2)); // B, C and E left a working catalogue
  assert.deepEqual(held(dir), [A]);
  assert.deepEqual(held(dir, ["tunnel:other"]), ["ahp-session:/other"]);
  assert.deepEqual(held(dir, ["tunnel:unknown"]), []);
  writeFileSync(join(dir, PREVIOUSLY_SEEN_FILE), "{torn");
  recordListing(dir, [HOST], entries(), T(3));
  assert.deepEqual(held(dir), VANISHED);
});

test("record: the ledger, action log and lifecycle file add sessions seen since the last listing, for this host only", () => {
  const dir = freshDir();
  const spawned = (sessionUri: string, target: string, s: number) => ({ sessionUri, build: null, host: "box", hostSource: "hostname", target, command: "spawn", spawnedAt: T(s).toISOString() });
  jsonl(dir, SPAWN_LEDGER_FILE, spawned(A, HOST, 0), spawned("ahp-session:/elsewhere", "tunnel:other", 0));
  jsonl(dir, ACTION_LOG_FILE, line({ command: "send", session: B, ts: T(20).toISOString() }), line({ command: "send", session: "ahp-session:/never-reached", result: "error" }));
  jsonl(dir, LIFECYCLE_FILE, { ts: T(21).toISOString(), session: C, kind: "created", host: HOST });
  assert.deepEqual(held(dir), [A, B, C]); // no listing recorded yet
  recordListing(dir, [HOST], [{ uri: E, title: null, archived: false }], T(15));
  assert.deepEqual(held(dir), [E, B, C]); // A was already gone from a working listing
});

test("record: a tunnel is one host by id, name or the selector as typed", () => {
  const cli = hostScopes({ scope: "tunnel:box", label: "box", tunnelId: "abc123", direct: false });
  assert.deepEqual(cli, ["tunnel:abc123", "tunnel:box"]);
  assert.deepEqual(hostScopes({ scope: HOST, label: "ws://127.0.0.1:19187", tunnelId: "ws://127.0.0.1:19187", direct: true }), [HOST, "ws://127.0.0.1:19187"]);
  const dir = freshDir();
  recordListing(dir, cli, entries(), T(0));
  assert.deepEqual(held(dir, ["tunnel:abc123"]), VANISHED);
});
