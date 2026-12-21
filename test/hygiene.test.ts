import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Hygiene guard: sources, tests and docs must not carry internal project names,
// environment notes, build-tracking tags, or references to documents that do not ship.
const ROOT = join(import.meta.dirname, "..");
const SELF = join("test", "hygiene.test.ts"); // holds the patterns themselves
const FORBIDDEN: [string, RegExp][] = [
  ["internal client id", /muse-ahp/i],
  ["internal project name", /hostline/i],
  ["environment-specific note", /this vm/i],
  ["unshipped design doc", /AGENT-SELECTION-DESIGN/],
  ["internal room reference", /mesh-room/i],
  ["private repo name", /agent-mesh/i],
  ["internal host name", /\bahpd\b/i],
  ["internal section ref", /§/],
  ["internal build note", /brief-passing/i],
  ["build-tracking tag", /\bB\d+\b/],
];

// The build registry's lane value is a fixed schema literal; it is spelled
// on exactly one line (src/build-registry.ts REGISTRY_LANE) and exempt there.
const SCHEMA_LITERAL = /^export const REGISTRY_LANE = "ahpd";$/;

// Lines that name the sibling client as a deliberate public cross-link.
const CROSS_LINK = /ahp-android-client|sibling to Hostline/;

function files(): string[] {
  const out = ["README.md", "package.json"];
  for (const dir of ["src", "docs", "test", ".github"]) {
    if (!existsSync(join(ROOT, dir))) continue;
    for (const f of readdirSync(join(ROOT, dir), { recursive: true }) as string[]) {
      const rel = join(dir, f);
      if (rel === SELF) continue;
      if (/\.(ts|md|json|ya?ml)$/.test(f)) out.push(rel);
    }
  }
  return out;
}

test("sources, tests and docs are grep-clean for internal strings", () => {
  const hits: string[] = [];
  for (const f of files()) {
    const lines = readFileSync(join(ROOT, f), "utf8").split("\n");
    lines.forEach((line, i) => {
      for (const [label, re] of FORBIDDEN) {
        // The README deliberately cross-links the sibling client by name (a
        // public repo, linked on purpose); the internal-name ban covers
        // every other use.
        if (label === "internal project name" && CROSS_LINK.test(line)) continue;
        if (label === "internal host name" && f === join("src", "build-registry.ts") && SCHEMA_LITERAL.test(line.trim())) continue;
        if (re.test(line)) hits.push(`${f}:${i + 1} ${label}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});

test("AHP clientId uses the tool's own prefix", () => {
  const cli = readFileSync(join(ROOT, "src/cli.ts"), "utf8");
  assert.match(cli, /const CLIENT_ID_PREFIX = "ahp-devtunnel-cli";/);
  const ids = [...cli.matchAll(/clientId: ([^,]+),/g)].map((m) => m[1]);
  // The initialize clientId is minted once and recorded (currentClientId)
  // for publish's activeClientSet; the mint itself carries the prefix.
  for (const m of cli.matchAll(/currentClientId = ([^;]+);/g)) ids.push(m[1]);
  const direct = ids.filter((id) => id !== "currentClientId");
  assert.ok(direct.length > 0);
  for (const id of direct) assert.match(id, /^`\$\{CLIENT_ID_PREFIX\}-/);
});

test("README Node version agrees with package.json engines", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { engines: { node: string } };
  const floor = /^>=(\d+)$/.exec(pkg.engines.node)?.[1];
  assert.ok(floor, `unexpected engines.node ${pkg.engines.node}`);
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  assert.match(readme, new RegExp(`Node ${floor}\\+`));
  assert.match(readme, new RegExp(`engines: >=${floor}`));
});

test("docs/details.md documents the deliberate Dev Tunnels GitHub app id reuse", () => {
  const readme = readFileSync(join(ROOT, "docs/details.md"), "utf8");
  assert.match(readme, /Iv1\.e7b89e013f801f03/);
  assert.match(readme, /reused deliberately/);
});
