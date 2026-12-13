/** The lane commands' dispatch and rendering (wired from cli.ts). Flags are validated by flags.ts before this runs.
 *
 *  Pre-flight, before anything else: the lane core is resolved and verified against the pin in this release (core-loader.ts). With
 *  no core the command refuses `core-unresolved`; with a core that differs from the pin, `core-hash-mismatch`. Either way nothing has
 *  run: no workspace is read or written and no Registrar is spawned.
 *
 *  Every command that writes this side's outbound lane (lane-open, lane-post, lane-propose, lane-leg, lane-sync — receipts are written
 *  there — and the carry verbs) honours the CLI's two local stops before any work: the read-only latch and the `.disconnected` kill
 *  switch. A lane emission is contact with the counterparty, so it stops where a host mutation stops. The latch check is the CLI's
 *  resolution-aware front-door check (assertNotLatched: the resolved state dir's latch, plus the legacy package-root latch when the
 *  state dir is not pinned), the same one live host mutations pass. */
import { readFile } from "node:fs/promises";
import { CliError, type Output } from "../json-output.js";
import { isDisconnected, DISCONNECTED_MESSAGE } from "../connection.js";
import { assertNotLatched } from "../envelope.js";
import { CoreRefusal, loadXdevCore, loadedCore } from "./core-loader.js";
import { laneAttestationPost, laneRevocationPost } from "./carry.js";
import { laneAudit, laneInit, laneRender, laneLeg, laneOpen, lanePost, lanePropose, laneReceipts, laneStatus, laneSync, XdevRefusal, type SyncResult } from "./verbs.js";
import { Workspace, ConfigError } from "./workspace.js";

export const LANE_COMMANDS: ReadonlySet<string> = new Set([
  "lane-init", "lane-open", "lane-status", "lane-post", "lane-propose", "lane-leg", "lane-sync", "lane-receipts", "lane-audit", "lane-attestation-post", "lane-revocation-post", "lane-render",
]);
/** Commands that write this side's outbound lane. */
export const LANE_EMITTING: ReadonlySet<string> = new Set(["lane-open", "lane-post", "lane-propose", "lane-leg", "lane-sync", "lane-attestation-post", "lane-revocation-post"]);

const argOf = (rest: string[]) => (name: string): string | undefined => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);

function refused(e: XdevRefusal): CliError {
  return new CliError("xdev-refused", `${e.message} [${e.reason}]`, { extra: { reason: e.reason, ...e.extra }, jsonMessage: e.message });
}

function need(rest: string[], name: string, cmd: string, usage: string): string {
  const v = argOf(rest)(name);
  if (v === undefined) throw new CliError("usage", `Usage: ${usage}`, { jsonMessage: `${cmd} requires ${name}` });
  return v;
}

async function readCaller(flag: string, path: string): Promise<Buffer> {
  try { return await readFile(path); } catch (e) { throw new CliError("usage", `${flag} ${path}: ${(e as Error).message}`); }
}

function intArg(rest: string[], name: string): number | undefined {
  const v = argOf(rest)(name);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) throw new CliError("usage", `${name} must be a positive integer`);
  return Number(v);
}

function workspace(rest: string[], cmd: string, usage: string): Workspace {
  const root = need(rest, "--root", cmd, usage);
  try { return new Workspace(root); } catch (e) {
    if (e instanceof ConfigError) throw new CliError("usage", e.message);
    throw e;
  }
}

export function renderSyncLines(r: SyncResult, audit: boolean): string[] {
  const lines = [`lane ${r.lane_id ?? "?"}: ${r.status}${r.held.length ? ` (held ${r.held.join(",")})` : ""}`];
  for (const e of r.entries) lines.push(`  seq ${e.seq} ${e.outcome} ${e.corr_id}${audit ? ` code=${e.code ?? "?"}${e.tier ? ` tier=${e.tier}` : ""}` : ""}`);
  for (const d of r.doorbell) lines.push(`  doorbell: lane ${d.lane_id}, ${d.count} admitted (${d.corr_ids.join(", ")})`);
  if (r.pending_gates.length) for (const g of r.pending_gates) lines.push(`  gate pending: proposal ${g.proposal_id} v${g.proposal_version} awaits ${g.awaiting}'s leg (expires ${g.expires_at})`);
  return lines;
}

export async function runLaneCommand(cmd: string, rest: string[], out: Output, usage: string): Promise<void> {
  try {
    await loadXdevCore();
    if (LANE_EMITTING.has(cmd)) {
      assertNotLatched(cmd);
      if (isDisconnected()) throw new CliError("disconnected", `${cmd}: ${DISCONNECTED_MESSAGE}`);
    }
    await run(cmd, rest, out, usage);
  } catch (e) {
    if (e instanceof CoreRefusal) throw new CliError(e.code, `${cmd}: ${e.message} [${e.code}]`, { extra: e.detail, jsonMessage: `${cmd}: ${e.message}` });
    if (e instanceof XdevRefusal) throw refused(e);
    throw e;
  }
}

async function run(cmd: string, rest: string[], out: Output, usage: string): Promise<void> {
  const arg = argOf(rest);
  if (cmd === "lane-init") {
    const root = need(rest, "--root", cmd, usage);
    const cfgPath = need(rest, "--config-file", cmd, usage);
    const r = laneInit(root, (await readCaller("--config-file", cfgPath)).toString("utf8"));
    out.line(`workspace ${r.root}: config written; mesh key ${r.keys.mesh.fpr} (${r.keys_created ? "created" : "existing"}); lane-commit key ${r.keys.github.fpr} for ${r.keys.github.login}`);
    out.result(r);
    return;
  }
  const ws = workspace(rest, cmd, usage);
  if (cmd === "lane-open") {
    const r = laneOpen(ws);
    out.line(`lane ${r.lane_id}: ${r.created ? "created" : "already open"} (${r.classes.join(", ")})`);
    out.result(r);
    return;
  }
  if (cmd === "lane-status") {
    const lc = loadedCore();
    const core = lc ? { source: lc.source, dir: lc.dir, core: lc.core, version: lc.version, interface: lc.interface, digest: lc.digest } : null;
    const r = { ...laneStatus(ws), core };
    out.line(`${r.domain}/${r.agent_id} -> ${r.counterparty.domain}/${r.counterparty.agent_id}  register epoch ${r.register_epoch}  charter ${r.charter.exited ? "EXITED" : "in force"}`);
    if (core) out.line(`  core ${core.core} ${core.version} (${core.interface}) from ${core.source}: ${core.dir}, digest ${core.digest.slice(0, 12)}…`);
    for (const g of r.charter.gates) out.line(`  gate ${g.action_class}: outbound ${g.outbound ? "open" : "closed"}, inbound ${g.inbound ? "open" : "closed"}`);
    out.line(`  outbound ${r.outbound.lane_id}: ${r.outbound.exists ? `tip seq ${r.outbound.tip_seq}` : "not open"}`);
    out.line(`  inbound ${r.inbound.lane_id ?? r.inbound.lane}: ${r.inbound.status}, hwm ${r.inbound.hwm}, held ${r.inbound.held}, admitted ${r.inbound.admitted}`);
    for (const p of r.proposals) out.line(`  proposal ${p.proposal_id} v${p.proposal_version}: ${p.status}, legs [${p.leg_domains.join(", ")}]${p.may_act ? ", settlement recorded" : ""}`);
    out.result(r);
    return;
  }
  if (cmd === "lane-post") {
    const body = await readCaller("--body-file", need(rest, "--body-file", cmd, usage));
    const r = lanePost(ws, { action_class: need(rest, "--class", cmd, usage), body_type: need(rest, "--body-type", cmd, usage), body, expires_in_s: intArg(rest, "--expires-in"), tier_claim: arg("--tier-claim") });
    out.line(`posted ${r.body_type} (${r.action_class}) at seq ${r.seq}, msg ${r.msg_id}, expires ${r.expires_at}`);
    out.result(r);
    return;
  }
  if (cmd === "lane-propose") {
    const text = (await readCaller("--proposal-file", need(rest, "--proposal-file", cmd, usage))).toString("utf8");
    let p: unknown;
    try { p = JSON.parse(text); } catch { throw new CliError("usage", "--proposal-file is not valid JSON"); }
    const o = (typeof p === "object" && p !== null ? p : {}) as Record<string, unknown>;
    if (typeof o.proposal_id !== "string" || typeof o.action_class !== "string" || !("action" in o) || Object.keys(o).some((k) => !["proposal_id", "action", "action_class"].includes(k))) {
      throw new CliError("usage", "--proposal-file must hold exactly {proposal_id, action, action_class}");
    }
    const r = lanePropose(ws, { proposal_id: o.proposal_id, action: o.action, action_class: o.action_class, expires_in_s: intArg(rest, "--expires-in") });
    out.line(`proposed ${o.proposal_id} v${r.proposal_version} (${r.proposal_hash.slice(0, 12)}…) at seq ${r.seq}; filed in this side's book, awaiting legs`);
    out.result(r);
    return;
  }
  if (cmd === "lane-leg") {
    const r = laneLeg(ws, need(rest, "--proposal-id", cmd, usage));
    out.line(`leg on ${r.proposal_id} posted at seq ${r.seq}${r.settled ? `; SETTLED (settlement record ${r.may_act ? "verified" : "missing"})` : "; awaiting the counterparty's leg"}`);
    out.result(r);
    return;
  }
  if (cmd === "lane-sync") {
    const audit = rest.includes("--audit");
    const r = await laneSync(ws, { audit });
    for (const l of renderSyncLines(r, audit)) out.line(l);
    out.result({ lane_id: r.lane_id, status: r.status, held: r.held, entries: r.entries, pending_gates: r.pending_gates, doorbell: r.doorbell });
    return;
  }
  if (cmd === "lane-receipts") {
    const r = laneReceipts(ws);
    for (const s of r.sent) out.line(`  sent seq ${s.seq} ${s.body_type}: ${s.delivery}${s.corr_id ? ` ${s.corr_id}` : ""}`);
    out.line(`  receipts written on this side's lane: ${r.written.length}`);
    out.result(r);
    return;
  }
  if (cmd === "lane-render") {
    const r = laneRender(ws, need(rest, "--corr-id", cmd, usage));
    out.line(r.render.text);
    out.result(r);
    return;
  }
  if (cmd === "lane-audit") {
    const r = laneAudit(ws, arg("--corr-id"));
    for (const a of r.records) out.line(`  ${a.corr_id} ${a.code}${a.lane_id ? ` lane=${a.lane_id}` : ""}${a.seq !== undefined ? ` seq=${a.seq}` : ""}${a.computed_tier ? ` tier=${a.computed_tier}` : ""}${a.signals ? ` signals=${a.signals.join(",")}` : ""}`);
    out.result(r);
    return;
  }
  if (cmd === "lane-attestation-post") {
    const payload = (await readCaller("--payload-file", need(rest, "--payload-file", cmd, usage))).toString("utf8");
    const r = laneAttestationPost(ws, payload);
    out.line(`carried attestation ${r.carried_id} as mesh.attestation (notify) at seq ${r.seq}`);
    out.result(r);
    return;
  }
  if (cmd === "lane-revocation-post") {
    const payload = (await readCaller("--payload-file", need(rest, "--payload-file", cmd, usage))).toString("utf8");
    const r = laneRevocationPost(ws, payload);
    out.line(`carried revocation ${r.carried_id} as mesh.revocation (notify) at seq ${r.seq}`);
    out.result(r);
    return;
  }
  throw new CliError("usage", `unknown lane command: ${cmd}`);
}
