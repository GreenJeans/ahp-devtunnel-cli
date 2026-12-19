/** Opening-turn sitting (D-0393): drive N `spawn-send` opening turns
 *  against the fault-injecting fake host (test/fixtures/opening-host.ts)
 *  and report the failure rate with preflight attribution.
 *
 *  SYNTHETIC: faults are injected on a fixed schedule modelled on the
 *  D-0373 audit's named causes; this measures how the CLI responds to
 *  those faults, not the field failure rate of a real host.
 *
 *  Usage: node --import tsx test/sitting/opening-sitting.ts [--cli <path-to-src/cli.ts>] [--turns 36] [--json]
 *  --cli lets the same schedule run against another checkout (e.g. main)
 *  for an A/B. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os"; import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startOpeningHost } from "../fixtures/opening-host.js";

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const cliPath = resolve(opt("--cli") ?? new URL("../../src/cli.ts", import.meta.url).pathname);
const turns = Number(opt("--turns") ?? 36);
const jsonOut = argv.includes("--json");
const srcDir = resolve(cliPath, "..");
const { main } = await import(pathToFileURL(cliPath).href) as { main: (a: string[]) => Promise<void> };
const { mintTicket } = await import(pathToFileURL(join(srcDir, "tickets.ts")).href) as { mintTicket: (d: string, k: string, p: string) => string };

type Fault = "clean" | "503x1" | "503x2" | "503x3" | "stale-empty-lock" | "stale-dead-pid-lock" | "live-pid-lock" | "unreachable" | "bad-cwd";
/** Weighted schedule (per 12 turns): mostly clean, transient transport
 *  blips, stale locks, and the host problems preflight should name. */
const SCHEDULE: Fault[] = ["clean", "503x1", "clean", "stale-empty-lock", "503x2", "clean", "stale-dead-pid-lock", "unreachable", "clean", "bad-cwd", "503x3", "live-pid-lock"];

const host = await startOpeningHost();
const ROOT = mkdtempSync(join(tmpdir(), "ahp-sitting-"));
const deadPid = (): number => { const r = spawnSync(process.execPath, ["-e", ""]); return r.pid!; };
async function closedPort(): Promise<number> {
  const s = createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as { port: number }).port; await new Promise<void>((r) => s.close(() => r()));
  return p;
}

interface Row { turn: number; fault: Fault; ok: boolean; exitCode: number; error: string | null; preflight: string | null; openAttempts: number | null; takeover: boolean }
const rows: Row[] = [];
const realLog = console.log, realErr = console.error;
for (let t = 1; t <= turns; t++) {
  const fault = SCHEDULE[(t - 1) % SCHEDULE.length];
  const home = join(ROOT, `home-${t}`); mkdirSync(home, { mode: 0o700 });
  const files = join(ROOT, `files-${t}`); mkdirSync(files);
  writeFileSync(join(files, "token"), `${host.token}\n`);
  const spec = JSON.stringify({ provider: "copilotcli", ...(fault === "bad-cwd" ? { workingDirectories: [join(ROOT, "missing-workdir")] } : {}) }) + "\n";
  const text = `opening turn ${t}\n`;
  writeFileSync(join(files, "spec.json"), spec); writeFileSync(join(files, "text.md"), text);
  let url = host.url;
  if (fault === "503x1") host.refuseNext = 1;
  if (fault === "503x2") host.refuseNext = 2;
  if (fault === "503x3") host.refuseNext = 3;
  if (fault === "unreachable") url = `ws://127.0.0.1:${await closedPort()}`;
  const flag = join(home, ".write-enabled");
  if (fault === "stale-empty-lock") writeFileSync(flag, "");
  if (fault === "stale-dead-pid-lock") writeFileSync(flag, `0dead-owner pid=${deadPid()} host=${hostname()}\n`);
  if (fault === "live-pid-lock") writeFileSync(flag, `live-owner pid=${process.pid} host=${hostname()}\n`);
  const args = ["spawn-send", "--url", url, "--token-file", join(files, "token"), "--spec-file", join(files, "spec.json"), "--text-file", join(files, "text.md"),
    "--ticket-sha256", mintTicket(home, "spawn-send", `${spec}\n${text}`), "--timeout-ms", "3000", "--json"];
  const out: string[] = [], err: string[] = [];
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); }; console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
  process.env.AHP_DEVTUNNEL_HOME = home; process.env.AHP_BUILDS_DIR = join(ROOT, `builds-${t}`); process.env.AHP_CLI_HOST_LABEL = "sitting";
  process.exitCode = undefined;
  try { await main(args); } catch (e) { err.push(String(e)); }
  console.log = realLog; console.error = realErr;
  const exitCode = (process.exitCode as number | undefined) ?? 0; process.exitCode = undefined;
  host.refuseNext = 0;
  let error: string | null = null;
  try { const j = JSON.parse(out.join("\n")) as { error?: string; message?: string }; if (j.error) error = `${j.error}: ${j.message ?? ""}`; } catch { if (exitCode) error = err.join(" | ").slice(0, 300); }
  let preflight: string | null = null, openAttempts: number | null = null, takeover = false;
  const logPath = join(home, ".action-log.jsonl");
  if (existsSync(logPath)) {
    for (const l of readFileSync(logPath, "utf8").trim().split("\n")) {
      const e = JSON.parse(l) as { command: string; phase: string; params: Record<string, unknown> };
      if (e.command === "lock-takeover") takeover = true;
      if (e.phase === "outcome" && e.command === "spawn-send") {
        if (e.params.preflightEndpoint !== undefined) preflight = `endpoint=${e.params.preflightEndpoint} registered=${e.params.preflightRegistered} cwd=${e.params.preflightCwd}`;
        if (typeof e.params.openAttempts === "number") openAttempts = e.params.openAttempts;
      }
    }
  }
  // "ok" = the opening turn was dispatched and settled (exit 0).
  rows.push({ turn: t, fault, ok: exitCode === 0, exitCode, error, preflight, openAttempts, takeover });
}
await host.close(); rmSync(ROOT, { recursive: true, force: true });

const failed = rows.filter((r) => !r.ok);
const byFault = new Map<Fault, { n: number; failed: number }>();
for (const r of rows) { const b = byFault.get(r.fault) ?? { n: 0, failed: 0 }; b.n++; if (!r.ok) b.failed++; byFault.set(r.fault, b); }
/** Attribution: which preflight check (if any) names the failure's cause. */
const attribute = (r: Row): string => {
  if (r.ok) return "-";
  if (/write-enabled already present|Holder: live pid/.test(r.error ?? "")) return /Holder: live pid/.test(r.error ?? "") ? "lock: live holder (correct refusal)" : "lock: held/stale flag";
  if (!r.preflight) return /write-enabled|gate-disabled/.test(r.error ?? "") ? "lock (no preflight)" : "unattributed (no preflight record)";
  if (/endpoint=(unreachable|offline)/.test(r.preflight)) return "preflight:endpoint";
  if (/cwd=bad/.test(r.preflight)) return "preflight:cwd";
  if (/registered=(missing|pending:unwritable)/.test(r.preflight)) return "preflight:registration";
  if (/open failed after/.test(r.error ?? "")) return "transport (preflight clean; retries exhausted)";
  return "unattributed (preflight clean)";
};
const summary = {
  cli: cliPath, turns: rows.length, failures: failed.length, failureRate: +(failed.length / rows.length).toFixed(3),
  byFault: Object.fromEntries([...byFault].map(([k, v]) => [k, v])),
  attribution: failed.reduce<Record<string, number>>((a, r) => { const k = attribute(r); a[k] = (a[k] ?? 0) + 1; return a; }, {}),
  takeovers: rows.filter((r) => r.takeover).length,
  retriedOpens: rows.filter((r) => (r.openAttempts ?? 1) > 1).length,
};
if (jsonOut) realLog(JSON.stringify({ summary, rows }, null, 2));
else {
  realLog(`cli: ${cliPath}`);
  realLog(`turn fault                ok  exit attempts takeover preflight / error`);
  for (const r of rows) realLog(`${String(r.turn).padStart(4)} ${r.fault.padEnd(20)} ${r.ok ? "Y " : "N "} ${String(r.exitCode).padStart(4)} ${String(r.openAttempts ?? "-").padStart(8)} ${(r.takeover ? "yes" : "-").padStart(8)} ${r.preflight ?? "(no preflight)"}${r.error ? ` | ${r.error.slice(0, 140)}` : ""}`);
  realLog(JSON.stringify(summary, null, 2));
}
process.exit(0);
