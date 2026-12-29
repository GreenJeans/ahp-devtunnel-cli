/** Attend's reads: the bound on one, and what is still owed after one.
 *
 *  The rule this file exists for: a read that fails or falls short changes
 *  only what is read NEXT for the sessions it missed. It never turns the
 *  loop back to full reads, so a host too slow for a full read is still
 *  watched one session at a time. */
import { CliError } from "./json-output.js";
import type { CycleRead } from "./attend.js";

/** How long a cancelled read gets to hand over what it already has. The
 *  cancel closes its connection, so this is normally immediate. */
export const READ_CANCEL_GRACE_MS = 1_000;
/** Sessions per read when working through what a full read left unread:
 *  small enough that a stream wake never waits long behind it. */
export const BACKLOG_CHUNK = 32;
/** Reads of a session that the host answers for but that yields nothing,
 *  before attend leaves it until it next changes. A session the stream woke
 *  is never given up on: something changed there, and it may be a gate. */
export const UNREADABLE_TRIES = 3;
/** Retries back off from one cadence, doubling, to at most this many. */
export const MAX_BACKOFF_CADENCES = 8;

/** Run one read under its bound. At the bound the read's signal aborts (the
 *  read must stop its work and close its connection) and whatever it returns
 *  within the grace is the result; else this rejects with
 *  `read timed out after <ms>ms`. */
export async function boundedRead(run: (signal: AbortSignal) => Promise<CycleRead>, ms: number): Promise<CycleRead> {
  const ac = new AbortController();
  const late = new Error(`read timed out after ${ms}ms`);
  let grace: NodeJS.Timeout | undefined; let bound: NodeJS.Timeout | undefined;
  const cut = new Promise<never>((_, rej) => {
    bound = setTimeout(() => { ac.abort(late); grace = setTimeout(() => rej(late), READ_CANCEL_GRACE_MS); }, ms);
  });
  try { return await Promise.race([run(ac.signal), cut]); }
  catch (e) { throw ac.signal.aborted && !(e instanceof CliError && e.code === "usage") ? late : e; }
  finally { clearTimeout(bound); clearTimeout(grace); }
}

/** Sessions to read, each with when the stream woke it (null = not woken). */
export type Wanted = Map<string, number | null>;

/** How the sessions of one read came out. */
export interface ReadTally { read: Set<string>; gone: Set<string>; unread: Set<string>; stuck: Set<string> }
export function tallyOf(r: CycleRead): ReadTally {
  const gone = new Set(r.gone ?? []), unread = new Set(r.unread ?? []);
  return { read: new Set(r.presence?.readable ?? []), gone, unread, stuck: new Set((r.presence?.unreadable ?? []).filter((u) => !gone.has(u) && !unread.has(u))) };
}

/** A read that got nothing at all although there was something to get. A full
 *  read that listed the host and then ran out of time is not one: it says
 *  what to read next. */
export function readNothing(r: CycleRead, t: ReadTally = tallyOf(r)): boolean {
  if (t.read.size || t.gone.size || r.waiting.length) return false;
  return t.stuck.size > 0 || (t.unread.size > 0 && r.scope !== undefined) || (r.listingCut === true && t.unread.size === 0);
}

interface Retry { wakeMs: number | null; tries: number; due: number }

/** What attend still has to read, and when. Times are monotonic ms. */
export class OwedReads {
  /** Known sessions no read has reached yet. */
  private backlog = new Set<string>();
  private backlogDue = 0; private backlogFails = 0;
  private retry = new Map<string, Retry>();
  /** When to try the full read again; null = none owed. */
  private fullDue: number | null = null; private fullFails = 0;
  constructor(private readonly cadenceMs: number, private readonly now: () => number = () => performance.now()) {}

  get unread(): number { return this.backlog.size; }
  /** Everything is to be read again (the catalogue changed, say). True when a
   *  full read is already owed, or still being worked through: one more after
   *  that will do, so events on a busy host cannot each start another read it
   *  cannot finish. False: read in full now. */
  joinFull(): boolean {
    if (this.fullDue === null && this.backlog.size === 0) return false;
    this.fullDue ??= 0;
    return true;
  }
  private backoff(fails: number): number { return this.cadenceMs * Math.min(2 ** (Math.max(1, fails) - 1), MAX_BACKOFF_CADENCES); }

  /** These wakes, with the earliest time known for any that is already owed. */
  earliest(wakes: Map<string, number>): Wanted {
    return new Map([...wakes].map(([u, at]) => [u, Math.min(at, this.retry.get(u)?.wakeMs ?? at)]));
  }

  /** Ms until something is due (0 = now, Infinity = nothing owed). `full`:
   *  whether an owed full read counts (a polling loop reads in full anyway). */
  dueIn(full: boolean): number {
    const t = this.now();
    let at = this.backlog.size ? this.backlogDue : Infinity;
    for (const r of this.retry.values()) at = Math.min(at, r.due);
    if (full && this.fullDue !== null) at = Math.min(at, this.fullDue);
    return Math.max(0, at - t);
  }

  /** The next read that is due: sessions (woken ones first), or a full read. */
  next(full: boolean): { sessions: Wanted } | "full" | null {
    const t = this.now();
    const due = [...this.retry].filter(([, r]) => r.due <= t).sort((a, b) => Number(a[1].wakeMs === null) - Number(b[1].wakeMs === null)).slice(0, BACKLOG_CHUNK);
    if (due.length) return { sessions: new Map(due.map(([u, r]) => [u, r.wakeMs])) };
    if (this.backlog.size && this.backlogDue <= t) return { sessions: new Map([...this.backlog].slice(0, BACKLOG_CHUNK).map((u) => [u, null])) };
    return full && this.fullDue !== null && this.fullDue <= t ? "full" : null;
  }

  /** Account for one read. `wanted`: the sessions it was for, or for a full
   *  read the wakes it was meant to cover. `read` null = it returned nothing
   *  usable. `polling`: the next poll reads everything again, so a session
   *  that merely could not be read needs no retry of its own. */
  settle(o: { full: boolean; wanted: Wanted; read: CycleRead | null; failed: boolean; polling: boolean }): void {
    const t = this.now();
    const tally: ReadTally = o.read ? tallyOf(o.read) : { read: new Set(), gone: new Set(), unread: new Set(o.wanted.keys()), stuck: new Set() };
    const wakeOf = (u: string) => o.wanted.get(u) ?? this.retry.get(u)?.wakeMs ?? null;
    const triesOf = (u: string) => this.retry.get(u)?.tries ?? 0;
    if (o.full && o.read !== null && o.read.listingCut !== true) {
      // The host named everything it has: forget what it no longer lists.
      this.fullFails = 0; this.fullDue = null; this.backlog.clear(); this.backlogDue = 0; this.backlogFails = 0;
      for (const u of [...this.retry.keys()]) if (!tally.stuck.has(u) && !tally.unread.has(u)) this.retry.delete(u);
    } else if (o.full) {
      this.fullDue = t + this.backoff(++this.fullFails);
      for (const u of o.wanted.keys()) if (!tally.read.has(u) && !tally.gone.has(u)) tally.unread.add(u);
    } else if (o.failed && tally.unread.size) {
      this.backlogDue = t + this.backoff(++this.backlogFails);
    } else if (tally.read.size) { this.backlogFails = 0; this.backlogDue = 0; }
    for (const u of [...tally.read, ...tally.gone]) { this.backlog.delete(u); this.retry.delete(u); }
    // A failed FULL read says nothing against reading its woken sessions one
    // by one, so those are due at once; so is the rest of a read that got some.
    const atOnce = o.full || !o.failed;
    for (const u of tally.unread) {
      const wakeMs = wakeOf(u), tries = triesOf(u) + (atOnce ? 0 : 1);
      if (wakeMs === null) { this.retry.delete(u); this.backlog.add(u); }
      else { this.backlog.delete(u); this.retry.set(u, { wakeMs, tries, due: atOnce ? 0 : t + this.backoff(tries) }); }
    }
    for (const u of tally.stuck) {
      const wakeMs = wakeOf(u), tries = triesOf(u) + 1;
      this.backlog.delete(u);
      if (wakeMs === null && (o.polling || tries >= UNREADABLE_TRIES)) this.retry.delete(u);
      else this.retry.set(u, { wakeMs, tries, due: t + this.backoff(tries) });
    }
  }
}
