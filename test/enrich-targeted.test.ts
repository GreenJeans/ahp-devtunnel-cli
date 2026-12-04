import { test } from "node:test"; import assert from "node:assert/strict";
import { shouldEnrich } from "../src/enrich.js";
import type { MappedSession } from "../src/map-session.js";

const base = { externalKey: "t::ahp-session:/a", isArchived: false } as MappedSession;
test("shouldEnrich: default skips archived; targeted set overrides both ways", () => {
  assert.equal(shouldEnrich(base), true);
  assert.equal(shouldEnrich({ ...base, isArchived: true }), false);
  const only = new Set(["t::ahp-session:/a"]);
  assert.equal(shouldEnrich({ ...base, isArchived: true }, { onlyExternalKeys: only }), true);
  assert.equal(shouldEnrich({ ...base, externalKey: "t::ahp-session:/b" }, { onlyExternalKeys: only }), false);
  assert.equal(shouldEnrich({ ...base, externalKey: "t::ahp-session:/b", isArchived: true }, { onlyExternalKeys: only }), false);
});
