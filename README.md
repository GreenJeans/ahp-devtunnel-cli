# ahp-devtunnel-cli

[![Release](https://img.shields.io/github/v/release/GreenJeans/ahp-devtunnel-cli)](https://github.com/GreenJeans/ahp-devtunnel-cli/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

A command-line client for [Agent Host Protocol (AHP)](https://github.com/microsoft/agent-host-protocol)
hosts reachable over **VS Code Dev Tunnels** — built for automation:
scripts and agents that need to read sessions, wait on them, and send
prompts **without ever writing by accident**.

Node 22+ (`engines: >=22`; developed on Node 24) / TypeScript. Uses the official
[`@microsoft/agent-host-protocol`](https://www.npmjs.com/package/@microsoft/agent-host-protocol)
client types and reducers.

The phone client for the same protocol is
[Hostline](https://github.com/GreenJeans/ahp-android-client). This CLI is
a sibling to Hostline, not a part of it: same protocol, different job.

## What it does

- Lists your agent-host tunnels and the sessions on them, with health and status in one table.
- Reads sessions: turns, open questions, changed files, and per-session digests, printed as text or one JSON value.
- Waits on a session until it goes idle, needs input, or hits a gate.
- Watches a session live: `watch` streams its host actions as JSON lines (`--jsonl`), bounded by a target, a timeout or an event cap.
- Reads a terminal: `term` prints a bounded snapshot with ANSI escapes stripped and secrets scrubbed.
- Sends prompts, archives sessions, spawns new ones, and answers gates, each behind a keyed ticket over the exact text.
- Reports composed session status: `sessions` lists every session it can know about on a host (the host listing merged with its own spawn ledger), each with status, the gate it is waiting on, who answers it, and since when; `sessions --blocked` returns every waiting session in one call. Gate dwell is first-seen by this CLI (the host gives no raised-at time). See [docs/details.md](docs/details.md#composed-session-status-sessions).
- Attends gates under a declared policy: `attend` is a long-running process that watches one host and answers only tool confirmations on sessions its policy file covers, through the same ticketed `answer` path. Everything else is escalated by default and logged: input requests always, plus human-ticketed and uncovered sessions. Every decision goes to `attend-actions.jsonl`, and a heartbeat file (`{kind, host, target, lastBeat, cadenceS}`) lets a watcher detect a dead driver. With `--follow`, the host's live stream is the input: a gate is decided when it is raised, and attend polls only while the stream is down, raising a `driver_mode_alarm` event and clearing it when the stream returns. Without `--follow` it polls. See [docs/details.md](docs/details.md#attend-policy-gated-gate-answering).
- Registers builds as a side effect of spawning: an optional `build` block in the spawn spec writes the build-registry record in the same action (artifact path checked against the host first); a spawn without one is logged in a local spawn ledger as `build: null`. See [docs/details.md](docs/details.md#build-registration-on-spawn).
- Streams session events and reads motion-true state straight from the host: `events` emits one JSON line per event (turn started/completed, input needed/cleared across every chat of a session, archived, closed), with a loud, reconciled reconnect; `state` reports per session whether a turn is in flight, what it is waiting on and whether it is archived, from the host alone; `registry-advance` is a reference consumer that advances build-registry entries from those events. See [docs/events.md](docs/events.md).
- Connects through VS Code Dev Tunnels, or direct to a host URL with the same tiers and gates.
- Runs a cross-developer lane from a local workspace (`lane-*` commands): open a signed outbound lane, post envelopes, sync the counterparty's lane through the lane core's admission pipeline (each entry printed as exactly `admitted` or `refused` plus an opaque correlation id; detailed reasons only behind the local `--audit` flag), file proposals and legs, read receipts and the private audit log. Authority comes from the local Registrar (a spawned read-only CLI); no key of the Registrar's is ever held here. The lane core is installed separately and is not part of this package: it is resolved at runtime and verified against the hash manifest pinned in this release, and without it the `lane-*` commands refuse `core-unresolved`. See [docs/lanes.md](docs/lanes.md).

## Safety model (the point of the tool)

Three tiers, enforced in the transport `send` path:

| Tier | Methods | Gate |
|---|---|---|
| READ (default) | `initialize`, `reconnect`, `ping`, `subscribe`, `unsubscribe`, `listSessions`, `fetchTurns`, `resourceRead` | none |
| WRITE | `dispatchAction` carrying only `chat/turnStarted`, `chat/pendingMessageSet` (queue/steer), `chat/turnCancelled` (stop-and-send), `session/isArchivedChanged` (archive), `chat/inputCompleted` or `chat/toolCallConfirmed` (answer) | flag file + session allowlist + per-connection exact target URI + canary + keyed ticket (over the exact text, the archive direction + session URI, or host scope + session + gate id + exact answer) |
| SPAWN | `createSession`, `createChat` | flag file + exact client-minted URIs + keyed ticket over the spawn spec |

Every write is gated: a flag file, a session allowlist, a canary check, and a keyed ticket over the exact text. Gates close again after every call. The full model is in [docs/details.md](docs/details.md#safety-model-the-point-of-the-tool).

Operating on hosts you don't own? Give each client its own state directory (`AHP_DEVTUNNEL_HOME`) and put a target policy, read-only latch, and host-bound tickets in it; every mutation is recorded in an append-only action log. Note the `.disconnected` kill switch is per state directory: in the shared default directory one `disconnect` stops every client. See [docs/details.md](docs/details.md#per-client-safety-envelope).

## Install

```sh
npm install -g ahp-devtunnel-cli
ahp-devtunnel-cli --version
```

Version note: **0.1.0 is the first published release.** Requires Node 22+.
The package ships compiled JavaScript (`dist/`), with no TypeScript
runtime dependency.

## Quickstart

Prerequisite: VS Code running with **Remote Tunnel Access** on, signed in
with the GitHub account you will authorize below.

```sh
ahp-devtunnel-cli auth        # one-time: approve the device code in your browser
ahp-devtunnel-cli hosts       # list agent-host tunnels + online state
ahp-devtunnel-cli health      # state-dir roll-up, then every host: version, session counts
ahp-devtunnel-cli probe --tunnel <name|id>
ahp-devtunnel-cli --help      # every command and flag
```

From a git checkout instead: `npm install`, then `npm run cli -- <command>`
(runs `src/` via tsx), or `npm run build && node dist/cli.js <command>`.

## JSON output and error codes

Commands that accept `--json` print exactly one JSON value on stdout;
the human text goes to stderr. A failure prints
`{"error": <code>, "message": <text>}` on stdout and exits nonzero
(1, or 2 for wait/spawn-send settle timeouts). The codes are a fixed
set — never extend it without updating this list and the code in the
same change (a test pins the two against each other):

Error codes (fixed set): `usage`, `disconnected`, `gate-disabled`, `not-allowlisted`, `sha-mismatch`, `title-mismatch`, `host-error`, `host-refused`, `timeout`, `registration-failed`, `gate-open`, `xdev-refused`, `core-unresolved`, `core-hash-mismatch`

`host-refused` is the host saying no: the request reached the host and
came back as a JSON-RPC error response (the JSON form carries
`rpcCode`). It is distinct from `host-error` (transport failure,
malformed frames, anything else) and from an absent session (a read
result, not an error) — a refusal is forever, a transport failure is
transient, and the remediation differs. It also covers dispatch
refusals: a host refuses a dispatched action by echoing it back with
a `rejectionReason`, and a write verb now settles on that echo
immediately — `host-refused` with the host's reason in the message —
instead of waiting out the verify window and reporting a bare
timeout. (The human-readable form of an RPC error prints the host's
sentence once; the JSON form keeps the exact composed message,
`RPC error <code>:` prefix and all.)

`gate-open` is the gate guard: a steer, stop-and-send, or immediate send
was refused because it would abort an open gate (a pending tool
confirmation, a tool result awaiting confirmation, or an unanswered input
request), or because a chat of the session could not be read and so may
hold one. Nothing was sent and no ticket was spent. The error carries
`openGates` (kind, id, chat, turn, tool) and, when that is the reason,
`unreadableChats`. The guard, per mode:

| mode | with a gate open | `--abort-gate` |
| --- | --- | --- |
| `queue` | accepted; the gate survives | usage error (queue aborts nothing) |
| `steer` | refused | proceeds, aborts the gate |
| `stop-and-send` | refused | proceeds, aborts the gate |
| `immediate` | refused | usage error (immediate never proceeds over a running turn) |

Steer and stop-and-send look for gates on every chat of the session;
immediate looks at the chat it sends to. The `steer` command defaults to
`--mode queue`, so it needs `--mode steer` to steer. A `--dry-run` of a
guarded send prints the open gate and still mints the ticket. Under
`--abort-gate` the action log names the gate on the intent line
(`abortGate`) and, once it is seen closed, on the outcome line
(`abortedGate`, or `gateAnswered` if another client answered it first).
A gate that stays open is logged as `gateStillOpen`; one on a chat that
cannot be read back, as `gateStateUnknown`.
The MCP tools `send_turn` and `queue_turn` refuse the same way and offer
no override.

The ticket covers `--abort-gate`. One minted without the flag is refused
(`sha-mismatch`, unspent) when the flag is given, and the reverse, so pass
it on the `--dry-run` that mints the ticket too.

A steer that aborts a gate can be taken by the host without the message
ever showing in chat state. When the verify window closes on one but the
log recorded `abortedGate`, the send succeeds with `verified: false` and
`settledBy: "aborted-gate"` (log certainty `reported`) instead of failing
as `timeout`: it was dispatched, so do not resend it.

`abortedGate` needs evidence that this send closed the gate: the closing
action carries this send's origin, or the host dropped the gate itself after
accepting this steer and no other. A gate that closed any other way (another
client cancelled the turn or started one over it, say, or it was on another
chat, where the cause is not visible) is logged as `gateClosedUnattributed`, and in `--json` as
`gatesClosedUnattributed` with a `cause` of `another-client`, `host` or
`unseen`. It settles nothing: an unverified steer stays `timeout`. The
`unseen` cause means the gate closed without this send seeing how — do
not read it as "nobody answered".


## MCP server: `serve-mcp`

`serve-mcp --seat <seat> (--tunnel <id> | --url <ws(s)://…>)` runs
this CLI as a Model Context Protocol server over stdio: 33 tools —
14 read tools free, every write tool requiring authorization. There
is **no mint operation**: writes present either a pre-minted
per-action ticket (the CLI's own `--dry-run` tickets verify
unchanged) or a **standing envelope** — an operator-minted,
HMAC-signed mandate (`envelope mint|show|revoke`) covering a ruled
action set for one seat and one host, with a URI allowlist, a spend
budget, and an expiry; the server checks and spends it per verified
dispatch. Spawn, dispose, dispose-chat, and files delete are never
enveloped — per-action tickets forever. Gate answers for tool-call
confirmations are never exposed. The server never raises the write
gate files itself; removing `.write-enabled` or setting
`.read-only` disables its writes immediately. Refusals return as
MCP `isError` results carrying the error class and reason.

**NOT-SENT is not UNKNOWN.** When `stop-and-send` cannot clear the
running turn, `send_turn` never dispatches the message and says so:
`outcome: "NOT-SENT"`, a `reason`, and `dispatch.sent: false`, under
error class `not-sent` (the cancel did not clear in time) or
`host-refused` (the host refused the cancel). The caller may act on it
at once; a presented ticket is spent, an envelope unit is not. A
`timeout` with "outcome UNKNOWN" means the message was dispatched and
not read back: do not resend until a read-back shows it absent
(`session_history` lists finished turns only, so check `show_session`
for a running turn too). A `host-error` after a connection drop is
UNKNOWN the same way — the caller gets it whether or not the message
arrived, so read back before resending. Known issue: a bundle held by
`publish_bundle` is served on the connection a `host-error` can
retire, and nothing republishes it; after any host error, re-publish
the bundle if the hold matters.

## More

- [docs/details.md](docs/details.md): why this exists, the full safety model, the state directory, the full command reference, direct connection mode, the JSON output contract, send modes, compatibility, and tests
- [docs/gates.md](docs/gates.md): gate tickets and the `answer` flow in full
- [docs/events.md](docs/events.md): the `events` stream, the `state` read, all-chats gates and `registry-advance`
- [docs/agent-selection.md](docs/agent-selection.md): how `--agent` resolves
- [docs/lanes.md](docs/lanes.md): cross-developer lanes: the workspace, the Registrar contract, the lane commands, the doorbell, carried payloads, screening
- [Releases](https://github.com/GreenJeans/ahp-devtunnel-cli/releases)
- [Hostline](https://github.com/GreenJeans/ahp-android-client): the phone client for the same protocol
- More from the same author: [capngreenjeans.com](https://capngreenjeans.com) · [Sponsor on GitHub](https://github.com/sponsors/GreenJeans)

## License

MIT — see LICENSE.
