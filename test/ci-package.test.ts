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

test("package.json: publishable, ships built dist (not src), bin -> dist/cli.js", () => {
  const pkg = JSON.parse(read("package.json")) as {
    license?: string; files?: string[]; repository?: { url?: string }; private?: boolean;
    bin?: Record<string, string>; scripts?: Record<string, string>; engines?: { node?: string }; version?: string;
  };
  assert.equal(pkg.license, "MIT");
  assert.ok(!pkg.private, "private must be dropped to publish");
  assert.ok(pkg.files?.includes("dist"));
  assert.ok(!pkg.files?.includes("src"), "raw TS must not ship");
  assert.ok(pkg.files?.includes("README.md") && pkg.files?.includes("LICENSE"));
  assert.deepEqual(pkg.bin, { "ahp-devtunnel-cli": "dist/cli.js" });
  assert.match(pkg.scripts?.prepack ?? "", /npm run build/);
  assert.match(pkg.scripts?.build ?? "", /tsc -p tsconfig\.build\.json/);
  assert.equal(pkg.engines?.node, ">=22");
  assert.match(pkg.version ?? "", /^\d+\.\d+\.\d+$/);
  assert.match(pkg.repository?.url ?? "", /GreenJeans\/ahp-devtunnel-cli/);
});

test("tsconfig.build.json: rootDir src -> outDir dist, src only; dist gitignored", () => {
  const b = JSON.parse(read("tsconfig.build.json")) as { compilerOptions?: { rootDir?: string; outDir?: string; noEmit?: boolean }; include?: string[] };
  assert.equal(b.compilerOptions?.rootDir, "src");
  assert.equal(b.compilerOptions?.outDir, "dist");
  assert.notEqual(b.compilerOptions?.noEmit, true);
  assert.deepEqual(b.include, ["src"]);
  assert.match(read(".gitignore"), /^dist\/$/m);
  assert.match(read("src/cli.ts"), /^#!\/usr\/bin\/env node\n/);
});

test("docs/details.md has the 4-row compatibility table", () => {
  const readme = read("docs/details.md");
  const start = readme.indexOf("## Compatibility");
  assert.ok(start >= 0, "Compatibility section present");
  const lines = readme.slice(start).split("\n");
  const first = lines.findIndex((l) => l.startsWith("|"));
  const end = lines.findIndex((l, i) => i > first && !l.startsWith("|"));
  const rows = lines.slice(first + 2, end); // drop header + separator
  assert.equal(rows.length, 4);
  assert.match(lines.slice(0, first).join("\n"), /negotiated/);
});

test("CI workflow: blocking Node 22+24 matrix, npm ci -> typecheck -> test -> build, gitleaks", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /pull_request:/);
  assert.match(ci, /push:\s*\n\s*branches: \[main\]/);
  assert.match(ci, /node: \[22, 24\]/);
  const order = ["npm ci", "npm run typecheck", "npm test", "npm run build"].map((c) => ci.indexOf(`run: ${c}`));
  assert.ok(order.every((i) => i > 0) && order.every((v, i) => i === 0 || order[i - 1] < v), "steps in order");
  assert.match(ci, /gitleaks/);
  assert.doesNotMatch(ci, /continue-on-error/);
});

test("upstream-compat workflow: weekly + dispatch, non-blocking, builds upstream main", () => {
  const up = read(".github/workflows/upstream-compat.yml");
  assert.match(up, /schedule:/);
  assert.match(up, /workflow_dispatch:/);
  assert.doesNotMatch(up, /pull_request:/);
  assert.doesNotMatch(up, /^\s*continue-on-error:/m); // failures must be visible
  assert.match(up, /microsoft\/agent-host-protocol/);
  assert.match(up, /npm run typecheck/);
  assert.match(up, /npm test/);
});

test("publish workflow: v-tag only, tag == package.json version, trusted publishing (OIDC, no token)", () => {
  const pub = read(".github/workflows/publish.yml");
  assert.match(pub, /push:\s*\n\s*tags: \["v\*"\]/);
  assert.doesNotMatch(pub, /pull_request:|branches:/);
  assert.match(pub, /permissions:\s*\n\s*contents: read\s*\n\s*id-token: write/);
  assert.match(pub, /\[ "\$TAG" != "v\$VERSION" \]/);
  assert.match(pub, /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
  assert.match(pub, /npm publish --access public/);
  assert.doesNotMatch(pub, /NODE_AUTH_TOKEN|NPM_TOKEN|secrets\./); // trusted publishing: no token secret
  assert.match(pub, /npm install -g npm@\^11\.5\.1/); // trusted publishing needs npm >= 11.5.1
  // Version check runs before install/build/publish.
  assert.ok(pub.indexOf("v$VERSION") < pub.indexOf("run: npm ci"));
  assert.ok(pub.indexOf("run: npm test") < pub.indexOf("npm publish"));
  assert.doesNotMatch(pub, /npm_[A-Za-z0-9]{20,}/); // no literal token
});
