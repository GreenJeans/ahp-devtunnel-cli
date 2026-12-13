#!/usr/bin/env node
// Vendors the mesh-core xdev library (and its one canonical-JSON dependency) into src/xdev/core/.
//
// The CLI is the operator surface for that library, never a second implementation, so the library's code is copied, not rewritten.
// Comments are stripped with the TypeScript printer (the code is AST-identical; the printer only drops comments and normalizes
// layout), because the upstream comments carry internal build references this package does not publish.
//
//   node scripts/vendor-xdev-core.mjs --from <upstream package src dir> --commit <sha>          write src/xdev/core + PROVENANCE.json
//   node scripts/vendor-xdev-core.mjs --from <upstream package src dir> --commit <sha> --check  re-derive and compare, write nothing
//
// <upstream package src dir> is the directory holding `canonical.ts` and `xdev/`.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "src", "xdev", "core");
const args = process.argv.slice(2);
const arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const from = arg("--from");
const commit = arg("--commit");
const check = args.includes("--check");
if (!from || !commit || !/^[0-9a-f]{7,40}$/.test(commit)) {
  console.error("usage: vendor-xdev-core.mjs --from <upstream src dir> --commit <sha> [--check]");
  process.exit(2);
}

const HEADER = (rel) => `// VENDORED, DO NOT EDIT. Upstream ${rel} @ ${commit}, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs\n`;
const sha = (s) => createHash("sha256").update(s).digest("hex");
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
export const strip = (text, name) => printer.printFile(ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS));

const files = ["canonical.ts", ...readdirSync(join(from, "xdev")).filter((f) => f.endsWith(".ts")).sort().map((f) => `xdev/${f}`)];
const manifest = { upstream: { library: "mesh-core xdev", commit, files: {} }, transform: `typescript ${ts.version} printer, removeComments`, files: {} };
const problems = [];
for (const rel of files) {
  const upstream = readFileSync(join(from, rel), "utf8");
  const out = HEADER(rel) + strip(upstream, rel);
  manifest.upstream.files[rel] = sha(upstream);
  manifest.files[rel] = sha(out);
  const target = join(OUT, rel);
  if (check) {
    if (!existsSync(target)) problems.push(`missing ${rel}`);
    else if (readFileSync(target, "utf8") !== out) problems.push(`differs ${rel}`);
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, out);
  }
}
if (check) {
  const recorded = JSON.parse(readFileSync(join(OUT, "PROVENANCE.json"), "utf8"));
  if (JSON.stringify(recorded.upstream) !== JSON.stringify(manifest.upstream)) problems.push("PROVENANCE upstream hashes differ");
  if (JSON.stringify(recorded.files) !== JSON.stringify(manifest.files)) problems.push("PROVENANCE vendored hashes differ");
  if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
  console.log(`check ok: ${files.length} files re-derived byte-identical from ${commit}`);
} else {
  writeFileSync(join(OUT, "PROVENANCE.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`vendored ${files.length} files from ${commit} into src/xdev/core`);
}
