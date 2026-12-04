import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatProbeLine } from "../src/probe.js";
import type { MappedSession } from "../src/map-session.js";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("probe line prints the negotiated AHP protocolVersion", () => {
  const s = { ahpStatus: "idle", isArchived: false } as MappedSession;
  const line = formatProbeLine({ name: "dev-box", tunnelId: "t1" }, [s, { ...s, ahpStatus: "input_needed", isArchived: true }], "1.0.0");
  assert.match(line, /^Host: dev-box \(t1\) — AHP protocolVersion 1\.0\.0 — 2 sessions: 1 input-needed, 0 in-progress, 1 idle/);
  assert.match(line, /1 archived/);
  assert.match(formatProbeLine({ name: "x", tunnelId: "y" }, [], undefined), /AHP protocolVersion \?/);
});

test("package.json carries license, files, repository", () => {
  const pkg = JSON.parse(read("package.json")) as { license?: string; files?: string[]; repository?: { url?: string } };
  assert.equal(pkg.license, "MIT");
  assert.ok(pkg.files?.includes("src"));
  assert.match(pkg.repository?.url ?? "", /GreenJeans\/ahp-devtunnel-cli/);
});

test("README has the 4-row compatibility table", () => {
  const readme = read("README.md");
  const start = readme.indexOf("## Compatibility");
  assert.ok(start >= 0, "Compatibility section present");
  const lines = readme.slice(start).split("\n");
  const first = lines.findIndex((l) => l.startsWith("|"));
  const end = lines.findIndex((l, i) => i > first && !l.startsWith("|"));
  const rows = lines.slice(first + 2, end); // drop header + separator
  assert.equal(rows.length, 4);
  assert.match(lines.slice(0, first).join("\n"), /negotiated/);
});

test("CI workflow: blocking Node 22+24 matrix, npm ci -> typecheck -> test, gitleaks", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /pull_request:/);
  assert.match(ci, /push:\s*\n\s*branches: \[main\]/);
  assert.match(ci, /node: \[22, 24\]/);
  const order = ["npm ci", "npm run typecheck", "npm test"].map((c) => ci.indexOf(`run: ${c}`));
  assert.ok(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2], "steps in order");
  assert.match(ci, /gitleaks/);
  assert.doesNotMatch(ci, /continue-on-error/);
});

test("upstream-compat workflow: weekly + dispatch, non-blocking, builds upstream main", () => {
  const up = read(".github/workflows/upstream-compat.yml");
  assert.match(up, /schedule:/);
  assert.match(up, /workflow_dispatch:/);
  assert.doesNotMatch(up, /pull_request:/);
  assert.doesNotMatch(up, /^\s*continue-on-error:/m); // failures must be visible (decision #163)
  assert.match(up, /microsoft\/agent-host-protocol/);
  assert.match(up, /npm run typecheck/);
  assert.match(up, /npm test/);
});
