/** Keyed tickets: the authorization mechanism behind every ticketed
 *  mutation. Unit level: format, HMAC binding (per-field envelope
 *  tampering), domain separation, expiry, single-use consumption, the
 *  secret's storage/rotation story, and the no-legacy rule. CLI level
 *  (fake direct host): a dry-run-minted send ticket verifies exactly
 *  once; replay, tampering, wrong host (different install secret) and
 *  wrong session all refuse with nothing dispatched. */
import { test, mock, before, after } from "node:test"; import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { main } from "../src/cli.js";
import { sha256Hex } from "../src/prompt.js";
import { buildSendTicketEnvelope, sendTicketPreimage } from "../src/envelope.js";
import {
  CONSUMED_DIR, CONSUMED_TICKETS_FILE, FUTURE_SKEW_MS, TICKET_SECRET_FILE, TICKET_TTL_MS,
  consumeTicket, isTicketConsumed, mintTicket, verifyAndConsumeTicket, verifyTicket,
} from "../src/tickets.js";
import { CliError } from "../src/json-output.js";
import { TOKEN_ENV } from "../src/direct.js";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "ahp-cli-keyed-tickets-"));
delete process.env[TOKEN_ENV];
let n = 0;
const tmpDir = (): string => { const d = join(ROOT_TMP, `d-${++n}`); mkdirSync(d, { mode: 0o700 }); return d; };

const isCliError = (code: string, re: RegExp) => (e: unknown) => e instanceof CliError && e.code === code && re.test(e.message);

// ---- unit: mint / verify ----

test("ticket format: v1.<issuedAtMs>.<nonce16>.<hmac64>; every mint unique; roundtrip verifies", () => {
  const dir = tmpDir();
  const a = mintTicket(dir, "send", "payload");
  const b = mintTicket(dir, "send", "payload");
  assert.match(a, /^v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
  assert.notEqual(a, b, "the random nonce makes same-payload mints distinct");
  assert.doesNotThrow(() => verifyTicket(dir, a, "send", "payload"));
  assert.doesNotThrow(() => verifyTicket(dir, b, "send", "payload"));
});

test("forged tickets refuse: flipped HMAC char, wrong payload, wrong domain, another install's secret", () => {
  const dir = tmpDir(); const other = tmpDir();
  const t = mintTicket(dir, "send", "payload");
  const forged = t.slice(0, -1) + (t.endsWith("0") ? "1" : "0");
  assert.throws(() => verifyTicket(dir, forged, "send", "payload"), isCliError("sha-mismatch", /ticket mismatch/));
  assert.throws(() => verifyTicket(dir, t, "send", "payload!"), isCliError("sha-mismatch", /ticket mismatch/));
  assert.throws(() => verifyTicket(dir, t, "prompt", "payload"), isCliError("sha-mismatch", /ticket mismatch/), "domain separation");
  assert.throws(() => verifyTicket(other, t, "send", "payload"), isCliError("sha-mismatch", /ticket mismatch/), "a ticket is only as good as the install secret that minted it");
  assert.throws(() => verifyTicket(dir, "v1.2.3", "send", "payload"), isCliError("sha-mismatch", /malformed ticket/));
  assert.throws(() => verifyTicket(dir, "", "send", "payload"), isCliError("sha-mismatch", /malformed ticket/));
});

test("no legacy fallback: a bare sha256 of the payload (the legacy ticket) is refused as unkeyed", () => {
  const dir = tmpDir();
  const legacy = sha256Hex("payload");
  assert.throws(() => verifyTicket(dir, legacy, "send", "payload"), isCliError("sha-mismatch", /unkeyed legacy ticket refused/));
  assert.throws(() => verifyAndConsumeTicket(dir, legacy, "send", "payload"), isCliError("sha-mismatch", /unkeyed legacy/));
});

test("expiry: a ticket older than the TTL refuses; a future-dated ticket refuses; the boundary verifies", () => {
  const dir = tmpDir();
  const now = Date.now();
  const stale = mintTicket(dir, "send", "payload", now - TICKET_TTL_MS - 1);
  assert.throws(() => verifyTicket(dir, stale, "send", "payload", { now }), isCliError("sha-mismatch", /ticket expired/));
  const future = mintTicket(dir, "send", "payload", now + 10 * 60 * 1000);
  assert.throws(() => verifyTicket(dir, future, "send", "payload", { now }), isCliError("sha-mismatch", /dated in the future/));
  const edge = mintTicket(dir, "send", "payload", now - TICKET_TTL_MS + 1000);
  assert.doesNotThrow(() => verifyTicket(dir, edge, "send", "payload", { now }));
});

test("single-use: verify+consume succeeds once; the same ticket never verifies again", () => {
  const dir = tmpDir();
  const t = mintTicket(dir, "send", "payload");
  verifyAndConsumeTicket(dir, t, "send", "payload");
  assert.throws(() => verifyAndConsumeTicket(dir, t, "send", "payload"), isCliError("sha-mismatch", /already used/));
  assert.throws(() => consumeTicket(dir, t), isCliError("sha-mismatch", /already used/));
  // Verification alone does not consume: a dry-run may check a ticket
  // without burning it.
  const u = mintTicket(dir, "send", "payload");
  verifyTicket(dir, u, "send", "payload");
  assert.doesNotThrow(() => verifyAndConsumeTicket(dir, u, "send", "payload"));
  // The store is per-digest files under consumed/: the file NAME is
  // the ticket's sha256, the content only a timestamp — never the
  // ticket, never the secret.
  const cdir = join(dir, CONSUMED_DIR);
  assert.deepEqual(readdirSync(cdir).sort(), [sha256Hex(t), sha256Hex(u)].sort());
  for (const d of [sha256Hex(t), sha256Hex(u)]) {
    assert.match(readFileSync(join(cdir, d), "utf8").trim(), /^\d+$/);
    assert.equal(statSync(join(cdir, d)).mode & 0o777, 0o600);
  }
  assert.equal(existsSync(join(dir, CONSUMED_TICKETS_FILE)), false, "the legacy single-file store is not written");
});

test("secret: generated on first use at 0600, stable across mints; malformed fails closed; deletion rotates", () => {
  const dir = tmpDir();
  const t = mintTicket(dir, "send", "payload");
  const p = join(dir, TICKET_SECRET_FILE);
  assert.ok(existsSync(p));
  assert.equal(statSync(p).mode & 0o777, 0o600);
  const raw = readFileSync(p, "utf8");
  assert.match(raw.trim(), /^[0-9a-f]{64}$/);
  assert.ok(!t.includes(raw.trim()), "the secret never appears in a ticket");
  mintTicket(dir, "send", "payload");
  assert.equal(readFileSync(p, "utf8"), raw, "no regeneration while the file exists");
  // Malformed secret: fail closed with the remedy, never silently re-key.
  writeFileSync(p, "not-a-secret\n");
  assert.throws(() => mintTicket(dir, "send", "payload"), isCliError("usage", /malformed .* delete the file/));
  assert.throws(() => verifyTicket(dir, t, "send", "payload"), isCliError("usage", /malformed/));
  // Rotation = delete the file: a fresh secret is generated and every
  // outstanding ticket stops verifying.
  rmSync(p);
  const t2 = mintTicket(dir, "send", "payload");
  assert.doesNotThrow(() => verifyTicket(dir, t2, "send", "payload"));
  assert.throws(() => verifyTicket(dir, t, "send", "payload"), isCliError("sha-mismatch", /ticket mismatch/));
});

test("consumed store: a corrupt store fails closed (usage) instead of re-arming tickets silently", () => {
  const dir = tmpDir();
  const t = mintTicket(dir, "send", "payload");
  writeFileSync(join(dir, CONSUMED_TICKETS_FILE), "{not json");
  assert.throws(() => consumeTicket(dir, t), isCliError("usage", /malformed .* delete the file to reset/));
});

test("consumed store: a digest recorded in the legacy single-file store still counts as consumed", () => {
  const dir = tmpDir();
  const t = mintTicket(dir, "send", "payload");
  // As an older version would have written it: {digest: consumedAtMs}.
  writeFileSync(join(dir, CONSUMED_TICKETS_FILE), `${JSON.stringify({ [sha256Hex(t)]: Date.now() }, null, 2)}\n`, { mode: 0o600 });
  assert.throws(() => consumeTicket(dir, t), isCliError("sha-mismatch", /already used/));
});

test("consumed store: `consumed` existing as a regular file fails closed (usage)", () => {
  const dir = tmpDir();
  const t = mintTicket(dir, "send", "payload");
  writeFileSync(join(dir, CONSUMED_DIR), "not a directory");
  assert.throws(() => consumeTicket(dir, t), isCliError("usage", /not a directory .* delete it to reset/));
});

test("consumed store: records are pruned by mtime only past the TTL plus the future-skew margin", () => {
  const dir = tmpDir();
  const a = mintTicket(dir, "send", "payload-a");
  const b = mintTicket(dir, "send", "payload-b");
  const c = mintTicket(dir, "send", "payload-c");
  consumeTicket(dir, a);
  consumeTicket(dir, b);
  const aPath = join(dir, CONSUMED_DIR, sha256Hex(a));
  const bPath = join(dir, CONSUMED_DIR, sha256Hex(b));
  assert.ok(existsSync(aPath) && existsSync(bPath));
  // Past TTL + skew: no ticket that old can still verify — dead weight.
  const old = new Date(Date.now() - TICKET_TTL_MS - FUTURE_SKEW_MS - 60_000);
  utimesSync(aPath, old, old);
  // Inside the margin: a ticket minted on a slightly-ahead clock is
  // still inside its validity window (TTL + skew) — pruning its record
  // would re-arm it, so the record must survive.
  const inMargin = new Date(Date.now() - TICKET_TTL_MS - FUTURE_SKEW_MS / 2);
  utimesSync(bPath, inMargin, inMargin);
  consumeTicket(dir, c);
  assert.equal(existsSync(aPath), false, "the record past TTL + skew is pruned");
  assert.equal(existsSync(bPath), true, "the record inside the skew margin survives");
  assert.ok(existsSync(join(dir, CONSUMED_DIR, sha256Hex(c))), "the fresh record stays");
});

test("isTicketConsumed: false before consume, true after; a legacy-store digest counts", () => {
  const dir = tmpDir();
  const t = mintTicket(dir, "send", "payload");
  assert.equal(isTicketConsumed(dir, t), false);
  consumeTicket(dir, t);
  assert.equal(isTicketConsumed(dir, t), true);
  const legacy = mintTicket(dir, "send", "payload-legacy");
  assert.equal(isTicketConsumed(dir, legacy), false);
  writeFileSync(join(dir, CONSUMED_TICKETS_FILE), `${JSON.stringify({ [sha256Hex(legacy)]: Date.now() })}\n`, { mode: 0o600 });
  assert.equal(isTicketConsumed(dir, legacy), true, "a digest recorded in the legacy store counts as consumed");
});

test("consumed store: two processes racing to consume one ticket — exactly one wins", async () => {
  const dir = tmpDir();
  const t = mintTicket(dir, "send", "payload");
  // The child script lives under the repo root (not the OS temp dir):
  // its import chain reaches the AHP package, and module resolution
  // walks up from the script's own location.
  const scriptDir = mkdtempSync(join(fileURLToPath(new URL("../", import.meta.url)), "race-script-"));
  const script = join(scriptDir, "consume.ts");
  const ticketsUrl = new URL("../src/tickets.ts", import.meta.url).href;
  writeFileSync(script, [
    `import { consumeTicket } from ${JSON.stringify(ticketsUrl)};`,
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "const [dir, ticket] = process.argv.slice(2) as [string, string];",
    "void (async () => {",
    // Barrier: announce readiness, then wait for the parent's go signal so
    // both children attempt the claim together regardless of boot-time skew.
    '  writeFileSync(join(dir, "ready-" + process.pid), "");',
    '  const go = join(dir, "go");',
    '  const deadline = Date.now() + 30000;',
    '  while (!existsSync(go)) { if (Date.now() > deadline) { console.log("NO-GO"); return; } await new Promise((r) => setTimeout(r, 25)); }',
    '  try { consumeTicket(dir, ticket); console.log("CONSUMED"); }',
    '  catch (e) { console.log("REFUSED " + (e as { code?: string }).code); }',
    "})();",
  ].join("\n"));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const runChild = () => new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ["--import", "tsx", script, dir, t], { cwd: root }, (e, stdout) => (e ? reject(e) : resolve(stdout.trim())));
  });
  const pending = [runChild(), runChild()];
  const readyDeadline = Date.now() + 30000;
  while (readdirSync(dir).filter((f) => f.startsWith("ready-")).length < 2) {
    assert.ok(Date.now() < readyDeadline, "both children announced readiness");
    await new Promise((r) => setTimeout(r, 25));
  }
  writeFileSync(join(dir, "go"), "");
  const results = await Promise.all(pending);
  assert.deepEqual(results.sort(), ["CONSUMED", "REFUSED sha-mismatch"], "exactly one process consumes the ticket");
  assert.deepEqual(readdirSync(join(dir, CONSUMED_DIR)), [sha256Hex(t)], "one digest record on disk");
  rmSync(scriptDir, { recursive: true, force: true });
});

test("verify is read-only: no secret on disk → mismatch refusal, and no secret file is created", () => {
  const minted = tmpDir(); const fresh = tmpDir();
  const t = mintTicket(minted, "send", "payload");
  assert.throws(() => verifyTicket(fresh, t, "send", "payload"), isCliError("sha-mismatch", /ticket mismatch \(no ticket secret/));
  assert.equal(existsSync(join(fresh, TICKET_SECRET_FILE)), false, "verification must not mint a secret as a side effect");
  // Minting in that same dir does create it (the contrast case).
  mintTicket(fresh, "send", "payload");
  assert.ok(existsSync(join(fresh, TICKET_SECRET_FILE)));
});

// ---- unit: the send envelope binds every covered field ----

test("send envelope: tampering with any covered field breaks verification", () => {
  const dir = tmpDir();
  const base = {
    hostScope: "ws://127.0.0.1:9187/", sessionUri: "ahp-session:/s1", textSha256: sha256Hex("hello\n"),
    attachments: [{ label: "a.md", sha256: sha256Hex("attach") }], mode: "immediate" as const,
    agent: { uri: "ahp-agent:/x", model: "pinned" }, model: { id: "m-fast", config: { reasoningEffort: "high" } },
    cancelTurnId: "turn-9",
  };
  const env = (over: Record<string, unknown>) => sendTicketPreimage(buildSendTicketEnvelope({ ...base, ...over } as never));
  const ticket = mintTicket(dir, "send", env({}));
  assert.doesNotThrow(() => verifyTicket(dir, ticket, "send", env({})));
  const variants: [string, Record<string, unknown>][] = [
    ["host scope", { hostScope: "ws://127.0.0.1:9999/" }],
    ["session", { sessionUri: "ahp-session:/s2" }],
    ["text", { textSha256: sha256Hex("hello!\n") }],
    ["attachment content", { attachments: [{ label: "a.md", sha256: sha256Hex("other") }] }],
    ["attachment label", { attachments: [{ label: "b.md", sha256: sha256Hex("attach") }] }],
    ["attachment dropped", { attachments: [] }],
    ["mode", { mode: "queue" }],
    ["agent", { agent: { uri: "ahp-agent:/y", model: "pinned" } }],
    ["agent model pin", { agent: { uri: "ahp-agent:/x", model: "other" } }],
    ["agent dropped", { agent: undefined }],
    ["model", { model: { id: "m-slow", config: { reasoningEffort: "high" } } }],
    ["model config", { model: { id: "m-fast", config: { reasoningEffort: "low" } } }],
    ["model dropped", { model: undefined }],
    ["cancelled turn", { cancelTurnId: "turn-10" }],
    ["cancelled turn dropped", { cancelTurnId: undefined }],
  ];
  for (const [field, over] of variants) {
    assert.throws(() => verifyTicket(dir, ticket, "send", env(over)), isCliError("sha-mismatch", /ticket mismatch/), field);
  }
});

// ---- CLI end-to-end against a fake direct host ----

const TOKEN = "keyed-ticket-token-SENSITIVE-22c1";
const S1 = "ahp-session:/11111111-1111-4111-8111-111111111111";
const S2 = "ahp-session:/22222222-2222-4222-8222-222222222222";
const C1 = "ahp-chat:/c1"; const C2 = "ahp-chat:/c2";
const TITLE = "Keyed One";
const TEXT = "the exact approved text\n";
const SUMMARIES = [S1, S2].map((resource) => ({ resource, provider: "copilotcli", title: TITLE, status: 1, createdAt: "2026-12-01T09:00:00.000Z", modifiedAt: "2026-12-01T10:00:00.000Z" }));
const SESSIONS: Record<string, unknown> = {
  [S1]: { resource: S1, provider: "copilotcli", title: TITLE, status: 1, lifecycle: "ready", activeClients: [], chats: [{ resource: C1 }], defaultChat: C1, customizations: [] },
  [S2]: { resource: S2, provider: "copilotcli", title: TITLE, status: 1, lifecycle: "ready", activeClients: [], chats: [{ resource: C2 }], defaultChat: C2, customizations: [] },
};
const CHATS: Record<string, unknown> = { [C1]: { resource: C1, turns: [] }, [C2]: { resource: C2, turns: [] } };
const ROOT = { agents: [{ provider: "copilotcli", displayName: "Copilot", models: [{ id: "m-fast", name: "Fast" }] }], activeSessions: SUMMARIES.map((s) => ({ resource: s.resource, modifiedAt: s.modifiedAt })) };

let wss: WebSocketServer; let port = 0;
const dispatched: { channel: string; action: { type: string } }[] = [];
before(async () => {
  wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
      cb(info.req.headers.authorization === `Bearer ${TOKEN}`, 401);
    },
  });
  await new Promise<void>((r) => wss.on("listening", r));
  port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws: WebSocket) => {
    let serverSeq = 1;
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; action?: { type: string }; clientSeq?: number } };
      const ch = f.params?.channel ?? "";
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "listSessions": return reply(f.id, { items: SUMMARIES });
        case "subscribe": {
          const state = ch === "ahp-root://" ? ROOT : SESSIONS[ch] ?? CHATS[ch];
          return reply(f.id, state ? { snapshot: { state, serverSeq: 1 } } : {});
        }
        case "dispatchAction": {
          dispatched.push({ channel: ch, action: f.params!.action! });
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: ch, action: f.params!.action, serverSeq: ++serverSeq, origin: { clientId: "x", clientSeq: f.params!.clientSeq } } }));
          return;
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
});
after(() => { wss.close(); rmSync(ROOT_TMP, { recursive: true, force: true }); });

const TOKEN_FILE = join(ROOT_TMP, "token");
writeFileSync(TOKEN_FILE, `${TOKEN}\n`, { mode: 0o600 });
const D = () => ["--url", `ws://127.0.0.1:${port}`, "--token-file", TOKEN_FILE];

interface Run { exitCode: number | undefined; out: string; err: string }
async function run(dir: string, argv: string[]): Promise<Run> {
  const out: string[] = []; const err: string[] = [];
  mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  const prior = process.exitCode; process.exitCode = undefined;
  const priorHome = process.env.AHP_DEVTUNNEL_HOME; process.env.AHP_DEVTUNNEL_HOME = dir;
  try {
    await main(argv);
    return { exitCode: process.exitCode as number | undefined, out: out.join("\n"), err: err.join("\n") };
  } finally {
    process.exitCode = prior; mock.restoreAll();
    if (priorHome === undefined) delete process.env.AHP_DEVTUNNEL_HOME; else process.env.AHP_DEVTUNNEL_HOME = priorHome;
  }
}
const jsonOf = (r: Run) => JSON.parse(r.out) as Record<string, any>;
function tmpFiles(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(ROOT_TMP, "files-"));
  const paths: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) { paths[k] = join(dir, k); writeFileSync(paths[k], v); }
  return paths;
}
async function mintSend(dir: string, textFile: string, extra: string[] = []): Promise<string> {
  const r = await run(dir, ["send", ...D(), "--session", S1, "--text-file", textFile, ...extra, "--dry-run", "--json"]);
  assert.equal(r.exitCode, undefined, r.err);
  return jsonOf(r).ticket as string;
}

test("cli send: a dry-run ticket verifies exactly once — replay refuses and dispatches nothing", async () => {
  const dir = tmpDir();
  const f = tmpFiles({ "text.md": TEXT });
  const ticket = await mintSend(dir, f["text.md"]);
  const before = dispatched.length;
  const live = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", ticket, "--json"]);
  assert.equal(live.exitCode, undefined, live.err);
  assert.equal(dispatched.length, before + 1, "exactly one dispatch");
  const replay = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", ticket, "--json"]);
  assert.equal(replay.exitCode, 1);
  assert.equal(jsonOf(replay).error, "sha-mismatch");
  assert.match(replay.err, /already used/);
  assert.equal(dispatched.length, before + 1, "the replay dispatched nothing");
  assert.equal(existsSync(join(dir, ".write-enabled")), false, "gate files restored after the refusal");
});

test("cli send: envelope tampering after minting refuses — different text, different mode, added model", async () => {
  const dir = tmpDir();
  const f = tmpFiles({ "text.md": TEXT, "other.md": "tampered text\n" });
  const ticket = await mintSend(dir, f["text.md"]);
  const before = dispatched.length;
  for (const argv of [
    ["send", ...D(), "--session", S1, "--text-file", f["other.md"], "--ticket-sha256", ticket, "--json"],
    ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", ticket, "--mode", "queue", "--json"],
    ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", ticket, "--model", "m-fast", "--json"],
  ]) {
    const r = await run(dir, argv);
    assert.equal(r.exitCode, 1, r.err);
    assert.equal(jsonOf(r).error, "sha-mismatch", r.out);
  }
  assert.equal(dispatched.length, before, "no tampered send dispatched");
  // The untampered send still verifies (failed verifications do not consume).
  const ok = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", ticket, "--json"]);
  assert.equal(ok.exitCode, undefined, ok.err);
  assert.equal(dispatched.length, before + 1);
});

test("cli send: a ticket from another install (different secret) or for another session refuses", async () => {
  const dirA = tmpDir(); const dirB = tmpDir();
  const f = tmpFiles({ "text.md": TEXT });
  const foreign = await mintSend(dirA, f["text.md"]);
  const before = dispatched.length;
  const wrongInstall = await run(dirB, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", foreign, "--json"]);
  assert.equal(jsonOf(wrongInstall).error, "sha-mismatch");
  const own = await mintSend(dirB, f["text.md"]);
  const wrongSession = await run(dirB, ["send", ...D(), "--session", S2, "--text-file", f["text.md"], "--ticket-sha256", own, "--json"]);
  assert.equal(jsonOf(wrongSession).error, "sha-mismatch");
  assert.equal(dispatched.length, before, "neither refusal dispatched");
});

test("cli send: an expired ticket refuses (minted 16 minutes ago)", async () => {
  const dir = tmpDir();
  const f = tmpFiles({ "text.md": TEXT });
  const preimage = sendTicketPreimage(buildSendTicketEnvelope({
    hostScope: `ws://127.0.0.1:${port}/`, sessionUri: S1, textSha256: sha256Hex(TEXT),
    attachments: [], mode: "immediate", agent: undefined, model: undefined, cancelTurnId: undefined,
  }));
  const stale = mintTicket(dir, "send", preimage, Date.now() - TICKET_TTL_MS - 60_000);
  const before = dispatched.length;
  const r = await run(dir, ["send", ...D(), "--session", S1, "--text-file", f["text.md"], "--ticket-sha256", stale, "--json"]);
  assert.equal(r.exitCode, 1);
  assert.equal(jsonOf(r).error, "sha-mismatch");
  assert.match(r.err, /ticket expired/);
  assert.equal(dispatched.length, before);
});
