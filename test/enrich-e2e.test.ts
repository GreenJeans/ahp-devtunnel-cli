import { test } from "node:test"; import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { createTunnelTransportFactory } from "../src/tunnel-transport.js";
import { READ_METHODS } from "../src/capability.js";
import { enrichSessions, type EnrichmentEntry } from "../src/enrich.js";
import { Secret } from "../src/github-device-auth.js";
import type { ConnectTarget } from "../src/devtunnels-client.js";

const T1 = { // older turn, only reachable via fetchTurns -> chat/turnsLoaded
  id: "t1", startedAt: "2026-11-15T09:00:00.000Z",
  message: { text: "Please fix the login bug and open a PR for it.", origin: { kind: "user" } },
  responseParts: [{ kind: "markdown", id: "p1", content: "Started investigating the login flow." }],
  state: "complete",
};
const T2 = { // tail-window turn: open question + PR link + AB ref + outstanding items
  id: "t2", startedAt: "2026-11-15T09:30:00.000Z",
  message: { text: "Any progress?", origin: { kind: "user" } },
  responseParts: [{
    kind: "markdown", id: "p1",
    content: "Fixed the login bug and opened https://github.com/acme/widgets/pull/42 for it. This relates to AB#2660977.\n- [ ] Add regression tests for the login flow\nTODO: remove the old feature flag\nShould I also backport this to the release branch?",
  }],
  state: "complete",
};
const T3 = { // plain session: no question, no refs, no outstanding items
  id: "t3", startedAt: "2026-11-15T08:00:00.000Z",
  message: { text: "Summarize the repo.", origin: { kind: "user" } },
  responseParts: [{ kind: "markdown", id: "p1", content: "The repo contains a CLI and a small library. Everything is documented in the README." }],
  state: "complete",
};
const SESSIONS = [
  { resource: "ahp-session:/s1", provider: "copilot", title: "Fix login bug", status: 1, createdAt: "2026-11-15T09:00:00.000Z", modifiedAt: "2026-11-15T10:00:00.000Z", workingDirectories: ["file:///work/a"], changes: { additions: 52, deletions: 3, files: 2 } },
  { resource: "ahp-session:/s2", provider: "claude", title: "Repo summary", status: 1, createdAt: "2026-11-15T08:00:00.000Z", modifiedAt: "2026-11-15T08:05:00.000Z" },
  { resource: "ahp-session:/s3", provider: "copilot", title: "Old archived", status: 65, createdAt: "2026-11-01T08:00:00.000Z", modifiedAt: "2026-11-01T09:00:00.000Z" },
];
function sessionState(chatUri: string, changesets?: unknown) {
  return {
    resource: "ahp-session:/x", provider: "copilot", title: "t", status: 1,
    createdAt: "2026-11-15T09:00:00.000Z", modifiedAt: "2026-11-15T10:00:00.000Z",
    lifecycle: "ready", activeClients: [],
    chats: [{ resource: chatUri, title: "chat", status: 1, modifiedAt: "2026-11-15T10:00:00.000Z" }],
    defaultChat: chatUri, ...(changesets ? { changesets } : {}),
  };
}
const SNAPSHOTS: Record<string, unknown> = {
  "ahp-session:/s1": sessionState("ahp-chat:/c1", [{ label: "Uncommitted Changes", uriTemplate: "ahp-changeset:/cs1", changeKind: "uncommitted" }]),
  "ahp-chat:/c1": { resource: "ahp-chat:/c1", title: "Fix login", status: 1, modifiedAt: "2026-11-15T10:00:00.000Z", turns: [T2], turnsNextCursor: "page-2" },
  "ahp-changeset:/cs1": {
    status: "ready",
    files: [
      { id: "file:///work/a/src/login.ts", edit: { before: { uri: "file:///work/a/src/login.ts", content: {} }, after: { uri: "file:///work/a/src/login.ts", content: {} }, diff: { added: 12, removed: 3 } } },
      { id: "file:///work/a/src/new.ts", edit: { after: { uri: "file:///work/a/src/new.ts", content: {} }, diff: { added: 40, removed: 0 } } },
    ],
  },
  "ahp-session:/s2": sessionState("ahp-chat:/c2"),
  "ahp-chat:/c2": { resource: "ahp-chat:/c2", title: "Repo summary", status: 1, modifiedAt: "2026-11-15T08:05:00.000Z", turns: [T3] },
};

test("enrich end-to-end mock: gateway -> initialize/listSessions -> subscribe/fetchTurns/changeset -> enrichment.json", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", r));
  const port = (wss.address() as { port: number }).port;
  const seenMethods: string[] = [];
  let fetchTurnsCalls = 0;
  wss.on("connection", (ws: WebSocket) => {
    ws.send(JSON.stringify({ userDataPath: "/u", endpoints: [{ type: "editor", pid: 42, instanceId: "i1", endpointKind: "tcp", endpointLabel: "127.0.0.1:1" }] }));
    ws.on("message", (data) => {
      const text = data.toString();
      const frame = JSON.parse(text) as { method?: string; id?: number; params?: { channel?: string } };
      if (!frame.method && text.includes("instanceId")) { ws.send(JSON.stringify({ ok: true, selected: { type: "editor", instanceId: "i1", role: "primary", lifecycle: "external" } })); return; }
      if (!frame.method || frame.id === undefined) return; // notifications (unsubscribe): no response
      seenMethods.push(frame.method);
      const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
      if (frame.method === "initialize") reply({ protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
      else if (frame.method === "listSessions") reply({ items: SESSIONS });
      else if (frame.method === "subscribe") {
        const channel = frame.params?.channel ?? "";
        const state = SNAPSHOTS[channel];
        if (state) reply({ snapshot: { resource: channel, state, fromSeq: 2 } });
        else ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "unknown channel" } }));
      } else if (frame.method === "fetchTurns") {
        fetchTurnsCalls++;
        // Per spec the host inserts the loaded turns into chat state BEFORE responding.
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: "ahp-chat:/c1", action: { type: "chat/turnsLoaded", turns: [T1] }, serverSeq: 7 } }));
        reply({});
      } else {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "unexpected method" } }));
      }
    });
  });
  try {
    const target: ConnectTarget = { tunnel: { tunnelId: "test-tunnel-1", clusterId: "usw2", name: "dev-box", protocolVersion: 6, hostConnectionCount: 1, ports: [31546] }, portUriFormat: "http://127.0.0.1:{port}/", connectToken: new Secret("connect-token-value") };
    const factory = createTunnelTransportFactory(async () => target, { agentHostPort: port, timeoutMs: 5000 });
    const transport = await factory("dev-box", new AbortController().signal);
    const client = new AhpClient(transport);
    client.connect();
    await client.initialize({ clientId: "test-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS, initialSubscriptions: ["ahp-root://"] });
    const page = await client.request("listSessions", { channel: "ahp-root://", limit: 100 } as never);
    const items = (page as { items: typeof SESSIONS }).items;
    const { record, counts } = await enrichSessions(client, { tunnelId: "test-tunnel-1", name: "dev-box" }, items as never);
    await client.shutdown();

    // Serialize exactly like the CLI does, then assert on the file contents.
    const dir = await mkdtemp(join(tmpdir(), "ahp-enrich-"));
    const file = join(dir, "enrichment.json");
    await writeFile(file, JSON.stringify(record, null, 2) + "\n");
    const parsed = JSON.parse(await readFile(file, "utf8")) as Record<string, EnrichmentEntry>;

    assert.deepEqual(Object.keys(parsed).sort(), ["test-tunnel-1::ahp-session:/s1", "test-tunnel-1::ahp-session:/s2"]); // archived s3 skipped
    assert.deepEqual(counts, { enriched: 2, openQuestions: 1, withPrLinks: 1, withUnaddressed: 1, failed: 0 });
    assert.equal(fetchTurnsCalls, 1); // only c1 had a cursor
    assert.ok(seenMethods.every((m) => READ_METHODS.has(m)), `non-READ method sent: ${seenMethods.join(",")}`);
    assert.ok(!seenMethods.includes("dispatchAction") && !seenMethods.includes("invokeChangesetOperation"));

    const s1 = parsed["test-tunnel-1::ahp-session:/s1"];
    assert.equal(s1.host, "dev-box"); assert.equal(s1.title, "Fix login bug");
    assert.equal(s1.signals.lastSpeaker, "agent");
    assert.ok(s1.signals.lastAgentExcerpt.startsWith("Fixed the login bug"));
    assert.equal(s1.signals.openQuestion, true);
    assert.equal(s1.signals.openQuestionText, "Should I also backport this to the release branch?");
    assert.deepEqual(s1.signals.unaddressedItems, ["Add regression tests for the login flow", "remove the old feature flag"]);
    assert.deepEqual(s1.signals.prLinks, ["https://github.com/acme/widgets/pull/42", "AB#2660977"]);
    assert.equal(s1.signals.uncommittedFiles.source, "changeset");
    assert.equal(s1.signals.uncommittedFiles.count, 2);
    assert.deepEqual(s1.signals.uncommittedFiles.files, [
      { path: "/work/a/src/login.ts", status: "modified" },
      { path: "/work/a/src/new.ts", status: "added" },
    ]);
    assert.equal(s1.signals.uncommittedFiles.additions, 52);
    assert.equal(s1.signals.uncommittedFiles.deletions, 3);
    assert.equal(s1.digestLine, "Waiting on you: Should I also backport this to the release branch?");
    for (const label of ["Last agent message:", "Waiting on you:", "Outstanding:", "PRs/work items:", "Uncommitted:"]) {
      assert.ok(s1.notesBlock.includes(label), `s1 notesBlock missing ${label}`);
    }
    assert.equal(s1.context.uncommitted, "2 files dirty: /work/a/src/login.ts (modified), /work/a/src/new.ts (added) — +52 −3 uncommitted");
    assert.equal(s1.context.prs, "https://github.com/acme/widgets/pull/42 (open); AB#2660977 (mentioned in session; state not stated)");
    assert.equal(s1.context.open_items, "Should I also backport this to the release branch?\nAdd regression tests for the login flow\nremove the old feature flag");

    const s2 = parsed["test-tunnel-1::ahp-session:/s2"];
    assert.equal(s2.signals.openQuestion, false);
    assert.deepEqual(s2.signals.prLinks, []);
    assert.deepEqual(s2.signals.unaddressedItems, []);
    assert.equal(s2.signals.uncommittedFiles.source, "none");
    assert.equal(s2.digestLine, "The repo contains a CLI and a small library. Everything is documented in the README.");
    assert.equal(s2.notesBlock, "Last agent message:\nThe repo contains a CLI and a small library. Everything is documented in the README.");
    assert.deepEqual(s2.context, { uncommitted: "", prs: "", open_items: "" });
  } finally { wss.close(); }
});
