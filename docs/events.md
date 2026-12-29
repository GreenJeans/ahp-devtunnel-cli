# Session events, state, and registry-advance

Everything here reads the host: the root session catalog, each session
channel, and each chat channel. Nothing is taken from a registry, board,
ledger or run log. All host access is READ tier.

## `events`

```
ahp-devtunnel-cli events (--tunnel <name|id> | --url <ws(s)://host:port> [--token-file <path>])
  [--session <uri>] [--no-snapshot] [--heartbeat <secs>] [--sweep <secs>]
  [--max-down <secs>] [--max-events <n>] [--duration <secs>]
```

One JSON line per event on stdout: `{ts, session, kind, via, ...}`.

| kind | extra fields |
| --- | --- |
| `snapshot` | `activity`, `turnsInFlight`, `turns[]`, `inputNeeded[]` — a session already in motion when the stream began |
| `created` | `title`, `activity` |
| `turn-started` | `turn`, `chat`, `defaultChat`, `chatOrigin`, `hostTs`, `turnsInFlight`; `inferred: true` when a whole turn ran between two reads |
| `turn-completed` | `turn`, `chat`, `defaultChat`, `outcome` (`complete`/`error`/`cancelled`/`unknown`), `durationMs`, `turnsInFlight`, `terminal` |
| `input-needed` / `input-cleared` | `input`, `inputKind`, `chat` (answer there), `gate`, `turn`, `waiting` |
| `title-changed` | `title`, `previous` |
| `archived` / `unarchived` | — |
| `closed` | the host removed the session |
| `error` | the session's activity went to error |

`turn-completed.terminal` is true only when no turn is left in flight in
any chat of the session, so a subagent chat finishing while the main turn
runs is `terminal: false`. `input-*` events aggregate every chat (the
host's `inputNeeded` list); client-execution entries are delegated work,
not a prompt, and raise no event.

Control lines have `session: null`: `stream-up`, `heartbeat`,
`stream-down`, `gap`.

`ts` is when this process learned of the change; the host's event frames
carry no wall-clock. `via: "push"` (root notification) is sub-second;
`via: "sweep"` can lag by up to `--sweep` seconds (default 15);
`via: "catch-up"` means it was reconciled after a drop. `hostTs` is set
where the host supplies a time.

A dropped stream is never silent. A closed socket, or two unanswered pings
in a row, prints a stderr warning and a `stream-down` line, then
reconnects with backoff. On return a `gap` line states the window and
the differences are re-read from the host and emitted as `catch-up`
events. With heartbeats on (default every 30 s), a stream with no events
but steady heartbeats means "no events"; no heartbeat means the consumer
is dead. Exit 1 if down longer than `--max-down` (default 300 s).

A read that cannot be completed (a chat that will not subscribe, a session
missing from one listing page) is not evidence: the prior state stands, a
warning is printed, and the next push or sweep re-reads. `closed` comes
from the host's `sessionRemoved` notification.

## `state`

```
ahp-devtunnel-cli state <target> [--session <uri> | --label <title>] [--now] [--include-archived] [--verify-archived] [--json]
```

Per session: `turnInFlight`, `turnsInFlight[]`, `activity`, `waiting`
(host `inputNeeded` across all chats, plus the gates found on each chat),
`lastEvent {kind, at, atSource}`, `lastEventAgeSec`, and `terminal
{archived, closed, archivedSource, catalogArchived, disagree}`. `counts`
are computed from that read. `lastEvent.at` carries its source: a turn's
host `startedAt`/duration, or the catalog `modifiedAt` where the host
stamps nothing better. Archived rows come from the catalog bits unless
`--verify-archived` reads each channel; a catalog/channel disagreement is
flagged.

When the listing is empty or fails, `heldRows` names sessions this client
saw on the host before and did not close, and `counts.heldRows` counts
them; see "Held rows" in [details.md](details.md). They come from this
client's records, not the host, and are never in `sessions`.

### `state --now`

Only sessions with a turn in flight or waiting. With `--json` the result
carries `now {turnsInFlight[], gates[]}`: every turn in flight (session,
chat, turn, start, age) and every pending gate on every chat (including
subagent and tool chats), each with the age of the session's last event.
Every field is read from the host. Seats are absent: the host has no such
concept, and a field the host cannot source is left out rather than
filled from a registry or ledger.

### `state --label`

`--label <title>` selects sessions whose own channel title equals the
label exactly. The host's listing summary can lag a client-set title, so
candidates are the listing's title hits plus the most recently modified
live sessions, and each is confirmed by reading the session itself.

## All-chats gates

`gates`, `wait --until gate`, `sessions --blocked` and `attend` read every
chat of a session. Each gate carries `chat`; `answer` looks the gate up
across the session's chats and dispatches to the gate's own chat
(`--chat <uri>` restricts the lookup if two chats share a gate id).

## `registry-advance`

```
ahp-devtunnel-cli registry-advance <target> [--builds-dir <dir>] [--reconcile-only] [--sweep <secs>] [--max-down <secs>] [--duration <secs>]
```

Tails the event stream and advances registry entries keyed by the
`ahpd_session` URI each entry carries. Every event stamps `motion`
(`live_state` running/waiting/idle/terminal, `last_event_kind/at/via`,
`turns_in_flight`, `waiting`) and `last_progress_at` / `last_signal`. A
terminal event (`turn-completed` with `terminal`, `archived`, `closed`)
moves `state` off `running` (`done`, or `failed` if the last turn ended in
error or cancelled), stamps `finished_at` from the event, and sets
`closed_by: "event-stream"`. It states that the session ended; it does not
verify a landing artifact. A later `turn-started` on an entry this
consumer closed returns it to `running`. At start and after every gap,
still-`running` entries are reconciled against `state`. Writes are atomic.

### Landing harvest

`registry-advance` also pairs each terminal event with the entry's
expected landing: `record.landing {type, path}`, else `record.artifact`.
A file landing counts when it exists, is non-empty and is not older than
the entry's `started_at`. Other landing types are reported as
`unverifiable`, never as present or absent. The entry records
`landing_state` (`present` | `absent` | `unverifiable`).

- A landing closes its own row (`state: done`, `closed_by:
  "landing-harvest"`). A session that ends with no landing leaves
  `running` as `failed` (`landing_state: absent`); if the landing turns up
  later the row is upgraded to `done` and `landing-appeared-late` is
  recorded.
- Two exceptions raise themselves, one JSON line each, to the exceptions
  feed (`<builds-dir>/.landing-exceptions.jsonl`, or `--exceptions-file`):
  - `terminal-without-landing`: the session is terminal and no landing
    exists after `--landing-grace` seconds (default 120).
  - `landing-without-close`: the landing exists while the row is still
    running and the session's terminal event came more than the grace ago.
- Each exception carries `session`, `dispatch_row`, `expected_landing`,
  `terminal_event_ts`, `evidence {path, exists, size, mtime,
  newerThanStart}`, `detail` and `ts`. An exception is raised once per
  row and kind. `--no-landing` turns the harvest off.

## Spawn label and `steer`

`spawn` and `spawn-send` accept `title` in the spec file (non-empty,
at most 200 characters; else `build.label`, else `build.name`). The label
is applied as the session's native title (`session/titleChanged`) inside
the spawn act, before the first prompt, so the session carries it in
`created` events and `state` from birth. The output states
`label "<title>" applied labelled=true|false`.

```
ahp-devtunnel-cli steer <target> (--session <uri> | --label <title>) --text-file <path> (--dry-run | --ticket-sha256 <t> [--confirm-sha256 <c>]) [--mode queue|...] [--json]
```

A keyed-ticket send addressed by URI or label. The label is resolved as
in `state --label` (a missing or ambiguous label aborts before anything is
sent). It defaults to `--mode queue` and is `send` underneath, so the
dry-run / ticket / host-bound confirm flow and the verified receipt
(`dispatched.verified`) are unchanged.
