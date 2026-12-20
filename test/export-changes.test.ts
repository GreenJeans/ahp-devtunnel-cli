import { test } from "node:test"; import assert from "node:assert/strict";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { buildExport, renderExportMd, stateDigestOf } from "../src/export.js";
import { fileViewOf, readChangeFile, readChanges } from "../src/changes.js";

const SESSION_URI = "ahp-session:/00000000-0000-4000-8000-0000000000bb";
const CHAT_URI = "ahp-chat:/00000000-0000-4000-8000-0000000000cc";
const CHANGESET_URI = "ahp-changeset:/uncommitted";

const SESSION_STATE = {
  resource: SESSION_URI, provider: "claude", title: "Export me", status: 1, lifecycle: "ready", activeClients: [],
  chats: [{ resource: CHAT_URI }], defaultChat: CHAT_URI,
  config: { values: { model: "opus" }, schema: { properties: { model: {}, effort: {} } } },
  customizations: [{ id: "plug1", type: "plugin", uri: "ahp-customization:/plug1", name: "Plug", enablement: [{ kind: "global", enabled: true }] }],
  changesets: [
    { label: "Uncommitted changes", uriTemplate: CHANGESET_URI, changeKind: "uncommitted" },
    { label: "Turn changes", uriTemplate: "ahp-changeset:/turn/{turnId}", changeKind: "turn" },
  ],
};
const CHAT_STATE = {
  resource: CHAT_URI,
  turns: [
    { id: "t1", message: { text: "first ask" }, responseParts: [{ kind: "markdown", content: "first answer" }] },
    { id: "t2", message: { text: "second ask" }, responseParts: [{ kind: "markdown", content: "second answer" }] },
  ],
};
const CHANGESET_STATE = {
  resource: CHANGESET_URI, status: "ready",
  files: [
    { id: "f1", edit: { before: { uri: "file:///src/a.ts", content: { uri: "ahp-content:/c0" } }, after: { uri: "file:///src/a.ts", content: { uri: "ahp-content:/c1" } }, diff: { added: 3, removed: 1 } }, reviewed: true },
    { id: "f2", edit: { before: { uri: "file:///src/b.bin", content: { uri: "ahp-content:/c2" } } } },
  ],
};

function fakeClient() {
  const states: Record<string, unknown> = { [SESSION_URI]: SESSION_STATE, [CHAT_URI]: CHAT_STATE, [CHANGESET_URI]: CHANGESET_STATE };
  const makeSub = () => {
    let closed = false;
    return {
      async *[Symbol.asyncIterator]() { while (!closed) { await new Promise((r) => setTimeout(r, 5)); } },
      close: () => { closed = true; },
    };
  };
  const subs = new Map<string, ReturnType<typeof makeSub>>();
  const client = {
    async subscribe(uri: string) {
      const sub = makeSub(); subs.set(uri, sub);
      return { result: { snapshot: { state: states[uri], serverSeq: 1 } }, subscription: sub };
    },
    async unsubscribe(uri: string) { subs.get(uri)?.close(); },
    async request(method: string, params: { uri?: string }) {
      if (method === "resourceRead") {
        if (params.uri === "ahp-content:/c1") return { data: "export const a = 2;\n", encoding: "utf-8", contentType: "text/typescript" };
        if (params.uri === "ahp-content:/c2") return { data: "AAEC", encoding: "base64", contentType: "application/octet-stream" };
        throw new Error(`unknown content ${params.uri}`);
      }
      throw new Error(`unexpected request ${method}`);
    },
  };
  return client as unknown as AhpClient;
}

test("export: one record — state facts, config in force, turns in order", async () => {
  const rec = await buildExport(fakeClient(), SESSION_URI, "tunnel:spike", new Date("2026-12-20T00:00:00Z"));
  assert.equal(rec.session, SESSION_URI);
  assert.equal(rec.host, "tunnel:spike");
  assert.equal(rec.state.provider, "claude");
  assert.equal(rec.state.status.ahpStatus, "idle");
  assert.deepEqual(rec.state.config?.schemaKeys, ["effort", "model"]);
  assert.deepEqual(rec.state.config?.values, { model: "opus" });
  assert.equal(rec.state.customizations[0].id, "plug1");
  assert.deepEqual(rec.turns.map((t) => t.userText), ["first ask", "second ask"]);
  assert.equal(rec.stateDigest, stateDigestOf(rec.state));
});

test("export digest: stable for identical state, changes with the state", async () => {
  const a = await buildExport(fakeClient(), SESSION_URI, "tunnel:spike");
  const b = await buildExport(fakeClient(), SESSION_URI, "tunnel:other-host");
  assert.equal(a.stateDigest, b.stateDigest); // host is not part of the state digest
  assert.notEqual(stateDigestOf({ ...a.state, title: "Different" }), a.stateDigest);
});

test("export markdown: header block carries uri, host, exported-at, digest; turns follow", async () => {
  const rec = await buildExport(fakeClient(), SESSION_URI, "tunnel:spike", new Date("2026-12-20T01:02:03Z"));
  const md = renderExportMd(rec);
  assert.match(md, new RegExp(`- session: ${SESSION_URI.replace(/\//g, "\\/")}`));
  assert.match(md, /- host: tunnel:spike/);
  assert.match(md, /- exported-at: 2026-12-20T01:02:03\.000Z/);
  assert.match(md, new RegExp(`- state-digest: ${rec.stateDigest}`));
  assert.ok(md.indexOf("first ask") < md.indexOf("second ask"));
  assert.match(md, /\[agent\]\nsecond answer/);
});

test("changes: static changesets expand to files; templated stay catalogue-only", async () => {
  const view = await readChanges(fakeClient(), SESSION_URI);
  assert.equal(view.changesets.length, 2);
  const [uncommitted, turn] = view.changesets;
  assert.equal(uncommitted.status, "ready");
  assert.deepEqual(uncommitted.files?.map((f) => [f.path, f.status, f.additions, f.deletions, f.reviewed]),
    [["/src/a.ts", "modified", 3, 1, true], ["/src/b.bin", "deleted", null, null, false]]);
  assert.equal(turn.templated, true);
  assert.equal(turn.files, null);
});

test("changes --file: after-side text as served; binary reported, not dumped", async () => {
  const client = fakeClient();
  const text = await readChangeFile(client, SESSION_URI, "/src/a.ts");
  assert.equal(text.side, "after");
  assert.equal(text.text, "export const a = 2;\n");
  const bin = await readChangeFile(client, SESSION_URI, "f2"); // matched by id
  assert.equal(bin.side, "before"); // a deletion reads its before side
  assert.equal(bin.text, null);
  assert.equal(bin.encoding, "base64");
  await assert.rejects(readChangeFile(client, SESSION_URI, "/nope.ts"), /no changeset .* carries/);
});

test("fileViewOf: status derivation from before/after sides", () => {
  const v = (edit: unknown) => fileViewOf({ id: "x", edit } as never).status;
  assert.equal(v({ after: { uri: "file:///a" } }), "added");
  assert.equal(v({ before: { uri: "file:///a" } }), "deleted");
  assert.equal(v({ before: { uri: "file:///a" }, after: { uri: "file:///b" } }), "renamed");
  assert.equal(v({ before: { uri: "file:///a" }, after: { uri: "file:///a" } }), "modified");
});
