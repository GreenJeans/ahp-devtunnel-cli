/** The doorbell: when a sync admits new entries, wake the local agent's host surface.
 *
 *  Mechanism: an append-only JSONL spool in the workspace's private directory (`private/doorbell.jsonl`), written with the CLI's
 *  existing local notification discipline — the action log's (`.action-log.jsonl`, `attend-actions.jsonl`): mode 0600, O_APPEND,
 *  O_NOFOLLOW, exactly one `write` per line. The host-side adapter tails the spool and turns each line into a host-visible event.
 *  Why this path: it needs no host connection, no ticket and no network, so it works with every tunnel down (the design's "tunnel down
 *  = poll"); the CLI's host write path (`send`) needs a keyed ticket per send (src/tickets.ts) and so cannot carry an automatic wake, and the
 *  host side — not this CLI — owns what becomes visible on the host.
 *
 *  Discipline:
 *  - Only admitted arrivals ring. A refused entry never reaches the private inbox, so it can never ring. Receipts (`mesh.receipt`) are
 *    protocol acknowledgements, not arrivals, and do not ring.
 *  - Doorbell-only: a line carries exactly {type, v, lane_id, count, corr_ids, at} — never a body, a header field or a body type.
 *  - Once per entry: the spool itself is the record of what has rung. Before ringing, every corr_id already in the spool is mapped
 *    back to its entry id (`<lane_id>:<seq>`) through the inbox, and only entries never rung are rung. A crash between admission and
 *    ring leaves the entry unrung; the next sync rings it, once. */
import { closeSync, constants, fchmodSync, openSync, readFileSync, writeSync } from "node:fs";
import { readInbox, type InboxRecord } from "./verbs.js";

export const DOORBELL_TYPE = "xdev.doorbell";
/** The exact key set of a doorbell line. */
export const DOORBELL_KEYS = ["at", "corr_ids", "count", "lane_id", "type", "v"] as const;
/** Body types that never ring (acknowledgements, not arrivals). */
export const SILENT_BODY_TYPES: ReadonlySet<string> = new Set(["mesh.receipt"]);

export interface DoorbellLine { type: typeof DOORBELL_TYPE; v: 1; lane_id: string; count: number; corr_ids: string[]; at: string }

const entryId = (r: Pick<InboxRecord, "lane_id" | "seq">): string => `${r.lane_id}:${r.seq}`;

/** Every doorbell line in the spool (malformed lines skipped). */
export function readSpool(spool: string): DoorbellLine[] {
  let text = "";
  try { text = readFileSync(spool, "utf8"); } catch { return []; }
  const out: DoorbellLine[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const v: unknown = JSON.parse(l);
      if (typeof v === "object" && v !== null && (v as DoorbellLine).type === DOORBELL_TYPE && Array.isArray((v as DoorbellLine).corr_ids)) out.push(v as DoorbellLine);
    } catch { /* skip */ }
  }
  return out;
}

function appendLine(spool: string, line: DoorbellLine): void {
  const buf = Buffer.from(JSON.stringify(line) + "\n", "utf8");
  const fd = openSync(spool, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try { fchmodSync(fd, 0o600); } catch { /* best effort */ }
    const n = writeSync(fd, buf);
    if (n !== buf.length) throw new Error(`doorbell: short write (${n} of ${buf.length} bytes)`);
  } finally {
    closeSync(fd);
  }
}

/** Rings for every admitted, not-yet-rung arrival in the inbox: one line per lane. Returns the lines written (empty when nothing new). */
export function ringDoorbell(paths: { inbox: string; spool: string }, now = Date.now()): DoorbellLine[] {
  const inbox = readInbox(paths.inbox);
  const byCorr = new Map(inbox.map((r) => [r.corr_id, r]));
  const rung = new Set<string>();
  for (const l of readSpool(paths.spool)) for (const c of l.corr_ids) { const r = byCorr.get(c); if (r) rung.add(entryId(r)); }
  const fresh = inbox.filter((r) => !SILENT_BODY_TYPES.has(String(r.header.body_type)) && !rung.has(entryId(r)));
  const lanes = [...new Set(fresh.map((r) => r.lane_id))].sort();
  const written: DoorbellLine[] = [];
  for (const lane_id of lanes) {
    const mine = fresh.filter((r) => r.lane_id === lane_id).sort((x, y) => x.seq - y.seq);
    const seen = new Set<string>();
    const corr_ids = mine.filter((r) => (seen.has(entryId(r)) ? false : (seen.add(entryId(r)), true))).map((r) => r.corr_id);
    const line: DoorbellLine = { type: DOORBELL_TYPE, v: 1, lane_id, count: corr_ids.length, corr_ids, at: new Date(now).toISOString() };
    appendLine(paths.spool, line);
    written.push(line);
  }
  return written;
}
