# ahp-devtunnel-cli — details

The fine print moved out of the README: the full safety model, state directory, command reference, direct connection mode, the JSON output contract, send modes, compatibility, and tests.

## Why this exists

The official TypeScript client's `WebSocketTransport` uses the global
`WebSocket`, which cannot set the `X-Tunnel-Authorization` header Dev
Tunnels require. This project supplies the missing pieces:

- GitHub device-flow sign-in for the Dev Tunnels GitHub App (no client secret)
- Dev Tunnels REST discovery (agent-host tunnels, connect targets)
- The tunnel gateway inventory/select handshake on a raw socket, then AHP
  frames over the same socket with the auth header
- A **capability-tiered transport**: reads are allowlisted; writes are
  refused before any bytes reach the socket unless explicitly gated
- A **direct connection mode** (`--url`) for AHP hosts reachable without a
  tunnel, with the same tiers and gates (see "Direct connection mode")

If you just want an interactive terminal client, see
[ahpc](https://github.com/softov/ahpc) or
[AHPX](https://github.com/TylerLeonhardt/ahpx). This tool is for the
opposite end: headless, scriptable, paranoid.

The phone client for the same protocol is
[Hostline](https://github.com/GreenJeans/ahp-android-client). This CLI is
a sibling to Hostline, not a part of it: same protocol, different job.

## Safety model (the point of the tool)

Three tiers, enforced in the transport `send` path:

| Tier | Methods | Gate |
|---|---|---|
| READ (default) | `initialize`, `reconnect`, `ping`, `subscribe`, `unsubscribe`, `listSessions`, `fetchTurns`, `resourceRead` | none |
| WRITE | `dispatchAction` carrying only `chat/turnStarted`, `chat/pendingMessageSet` (queue/steer), `chat/turnCancelled` (stop-and-send), `session/isArchivedChanged` (archive), `chat/inputCompleted` or `chat/toolCallConfirmed` (answer), `chat/turnResume` (resume) | flag file + session allowlist + per-connection exact target URI + canary + keyed ticket (over the exact text, the archive direction + session URI, or host scope + session + gate id + exact answer) |
| SPAWN | `createSession`, `createChat` | flag file + exact client-minted URIs + keyed ticket over the spawn spec |

- `send` folds the whole dance into one call: opens the gate files, runs a
  dry-run canary (resolve chat, turn-in-flight check per `--mode`, optional title check),
  verifies the keyed ticket you pass in against the planned send,
  dispatches once, verify-reads that the turn landed — and **restores the
  gate files in `finally`**, success or failure — and on SIGINT/SIGTERM
  (restore, then exit 130/143). Gates are off after every call. SIGKILL or
  a hard crash can't be caught; a stale `.write-enabled` then makes the
  next send refuse until you remove it by hand. Also delete the stray
  session line the killed send appended to `.write-sessions`: otherwise the
  next gated send for that session sees it as already listed, never
  appends, and restores it back afterwards — a permanent allowlist entry.
- `--dry-run` on `send` / `spawn` / `spawn-send` never touches gate files
  and connects with no write gate, so every write is denied in transport.
- Dispatch is fire-and-forget write-ahead: **never blind-retry**. A verify
  timeout is reported as "outcome unknown", not retried.
- A kill-switch (`.disconnected` flag) makes host commands refuse before
  any network I/O. It is one switch per state directory, for every target
  — see "Per-client safety envelope" for what that means in the shared
  default directory.
- For hosts the operator does not own, a per-state-directory envelope
  (target policy, read-only latch, host-bound tickets, action log) tightens
  all of the above — see "Per-client safety envelope".
- Tokens live in `.tokens.json` in the state directory (mode 0600) and
  are never printed. Commands print hashes, counts, and status — not transcripts.

## State directory

All on-disk state (`.tokens.json`, `.write-enabled`, `.write-sessions`,
`.disconnected`, `.ticket-secret`, the `consumed/` ticket records, the envelope
files `.target-policy.json`, `.read-only` and `.action-log.jsonl`, and
`enrich`'s default `captures/`) lives in one
per-user directory, so it survives `npm install -g` upgrades and
reinstalls (the kill-switch stays off across an upgrade):

1. `AHP_DEVTUNNEL_HOME`, if set — always wins.
2. `$XDG_DATA_HOME/ahp-devtunnel-cli`, if `XDG_DATA_HOME` is set.
3. Otherwise the platform default: macOS
   `~/Library/Application Support/ahp-devtunnel-cli`, Windows
   `%APPDATA%\ahp-devtunnel-cli`, Linux/other
   `~/.local/share/ahp-devtunnel-cli`.

The directory is created mode 0700; state files are written 0600.
`ahp-devtunnel-cli --help` prints the resolved path.

Upgrading a git checkout that kept state in the repo root: if the
directory above does not exist yet and legacy files are in the package
root, they are still used and a notice is printed on stderr. Move them
into the new directory (or set `AHP_DEVTUNNEL_HOME`) to silence it.
`AHP_DEVTUNNEL_HOME` never falls back to legacy files.

## Per-client safety envelope

When the CLI is pointed at hosts that belong to someone else (a client),
give each client its own state directory — a small wrapper that sets
`AHP_DEVTUNNEL_HOME=<dir for that client>` before calling the CLI — and
put that client's envelope in it. There is no profile flag: everything
below is a file in the state directory, so the envelope is whatever the
selected directory contains. With none of these files present, nothing
changes (single-operator use stays as it was).

### Target policy (`.target-policy.json`)

```json
{ "targets": [ { "tunnel": "client-box" }, { "url": "wss://agent.client.example:8443" } ] }
```

Each entry names one target: `tunnel` is matched exactly against
`--tunnel` as typed (a name or an id — list the id too if you also target
the tunnel by id, e.g. for `answer`, which requires the id); `url` is
normalized the same way `--url` is (scheme + host + port + path, scheme
default port filled in) and compared normalized. While the file exists:

- Every host-connecting command (all reads and all writes) whose target is
  not listed is refused with `not-allowlisted` **before any token load,
  socket, or Dev Tunnels API call**.
- A command that names no target (`probe`, `models`, `agents`, `enrich`,
  `sync` without `--tunnel`/`--url`) is refused with `usage` instead of
  discovering a default host — discovery would need the network before the
  target could be checked. `health` is scoped instead: it probes only
  the policy's targets (see "Health"). `hosts` (a Dev Tunnels listing
  that connects to no host) is unaffected.
- In tunnel mode, after the tunnel list is fetched, a selector that matches
  more than one tunnel (one's id and another's name) is refused
  (`not-allowlisted`) instead of taking the first match.
- A policy file that cannot be read, is not JSON, or has any malformed
  entry refuses every target (`not-allowlisted`) until it is fixed.
  `{"targets": []}` is valid and allows nothing.

Error-code choice: no new codes. An off-policy target is "not on an
allowlist", the closest existing meaning, so it is `not-allowlisted`; a
missing target is a command-line problem, so it is `usage`.

### Explicit target for mutations

`send`, `prompt`, `archive`, `answer`, `spawn` and `spawn-send` always
require `--tunnel` or `--url` (a `usage` error otherwise, before any I/O),
with or without a policy. They never fall back to default-host discovery.
Read commands keep their discovery behaviour when no policy is present.

### Read-only latch (`.read-only`)

Create the file to latch the state directory read-only; delete it to
release. Contents are ignored. There is no command for it (the existing
`connect`/`disconnect` pair is a connection switch, not a write switch):

```sh
touch "$AHP_DEVTUNNEL_HOME/.read-only"   # latch
rm "$AHP_DEVTUNNEL_HOME/.read-only"      # release
```

While it exists, every live mutating command (`send`, `prompt`,
`archive`, `answer`, `spawn`, `spawn-send`) is refused with
`gate-disabled` before any gate file is touched and before any network
I/O — including `send`/`spawn`/`spawn-send`, which otherwise raise their
own gate transiently and so are not stopped by an absent `.write-enabled`.
The latch is enforced at three points: the CLI refuses first; the
gate-file helpers (`withWriteFlag`, `withWriteGateFiles`) refuse to open
a gate; and `loadWriteGate` never reports an enabled gate (so `prompt`
and `archive` stay closed even with a pre-raised `.write-enabled`).
Reads and `--dry-run` runs (which dispatch nothing) are unaffected.

### Host-bound tickets (`--confirm-sha256` on `send`, `spawn`, `spawn-send`)

The classic tickets cover the payload only. A host-bound ticket also
binds the host and the command, so an approval for one client's host
cannot be replayed against another. The preimages below (UTF-8; `\n` is
a newline) are the payloads the keyed ticket's HMAC is computed over —
see "What the ticket covers" for the ticket format itself. Flag and
field names are unchanged: the value a `--confirm-sha256` carries is
now a keyed ticket, not a sha256 hex.

| Command | Host-bound ticket preimage |
|---|---|
| `send` | `<hostScope>\nsend\n<sessionUri>\n<text file UTF-8 string>` |
| `spawn` | `<hostScope>\nspawn\n<canonical spec>` |
| `spawn-send` | `<hostScope>\nspawn-send\n<canonical spec>\n<text file UTF-8 string>` |
| `archive` (policy present) | `<hostScope>\n<archive\|unarchive>\n<sessionUri>` — passed as the usual `--confirm-sha256` |

- `hostScope` follows `answer`'s convention: `tunnel:<--tunnel as typed>`,
  or the normalized `--url` (e.g. `wss://agent.client.example:8443/`).
- `canonical spec` = the spec file parsed as JSON and re-serialized with
  object keys sorted (recursively) and no whitespace, so formatting
  changes do not change the ticket but any value change does.
- `--dry-run` prints the expected value before connecting
  (`host-bound ticket: hostScope=… confirmSha256=…`; `--json` adds
  `hostScope` and `confirmSha256` to the dry-run result), so it is
  available even when the host is unreachable.
- Without a policy, `--confirm-sha256` is optional on these three
  commands; when given it must match. With a policy, a live run without it
  is refused (`usage`) and a wrong one (`sha-mismatch`) — both before any
  gate file or dispatch. The classic `--ticket-sha256` is still required
  and checked either way.
- `archive`: with a policy present its `--confirm-sha256` must be the
  host-bound form above (its dry-run prints that value as `ticketSha256`,
  plus `hostScope`); without a policy it is unchanged.
- `prompt` has no host-bound form (its `--confirm-sha256` is the text
  hash), so with a policy present a live `prompt` is refused (`usage`) —
  use `send`. Its `--dry-run` still works.
- `answer` is already host-bound (hostScope + session + gate + answer) and
  is unchanged.

### Ticket workflow for operators (approvals, staged runs, consumers)

Keyed tickets change how approval workflows have to run. The rules that
matter in practice:

- **Tickets cannot be staged ahead of an approval.** A ticket is
  single-use, bound to the exact payload envelope, and expires 15
  minutes after it is minted. A workflow that collects a human approval
  first and executes later must record the *approval* (the payload, the
  target, who approved) and **mint at execution time**: run the dry-run
  and the live run inside one window, after the approval is on record.
  A ticket minted before the approval will usually be expired — or
  already consumed — by the time it is presented.
- **A live `send` needs two tickets, from one dry-run.** Run the exact
  final command once with `--dry-run` and *no* ticket arguments. The
  dry-run prints both values: present the payload ticket as
  `--ticket-sha256` and the host-bound ticket as `--confirm-sha256` on
  the live run. Any change to the call after the dry-run — text, mode,
  model, attachments, target — changes the envelope and invalidates
  both; re-run the dry-run instead of editing flags. The same
  one-dry-run shape applies to `spawn` and `spawn-send`.
- **Refusals name their cause.** All are `sha-mismatch` unless noted;
  the remedy in every case is a fresh dry-run of the exact final call:

  | Message | Cause |
  |---|---|
  | `unkeyed legacy ticket refused` | A bare sha256 from before the keyed regime; there is no legacy fallback. |
  | `ticket expired (older than 15 minutes)` | Minted too early — the staged-ticket case above. |
  | `ticket mismatch (does not cover this host, session and payload)` | The call differs from the dry-run that minted it, or the ticket belongs to another host/session. |
  | `ticket mismatch (no ticket secret in …)` | The ticket was minted under a different install's secret (different state dir). |
  | already used (consumed-store refusal) | Tickets are single-use; a retry needs a fresh mint, never a replay. |

- **`archive` does not raise its own gate — set up before you mint.**
  Unlike `send`/`spawn`/`spawn-send`, which raise `.write-enabled`
  transiently for the run, `archive` expects the operator to have
  prepared the gate by hand, and both preconditions bite before the
  ticket is usable: the session must already be listed in
  `.write-sessions` (even the `--dry-run` refuses `not-allowlisted`
  without it, before printing the ticket), and `.write-enabled` must
  be raised manually before the live run (which refuses
  `gate-disabled` — "WRITE tier disabled: .write-enabled flag absent"
  — without it). So an archive approval flow is: allowlist the
  session, raise the flag, dry-run to mint, execute with
  `--confirm-sha256`, then lower the flag.
- **Consumers: pin and read the changelog on upgrades.** Ticket
  semantics are part of the CLI's contract with its consumers. When a
  release changes them, the release notes say so in the changelog; an
  automation that mints or presents tickets should treat a ticket-regime
  change as a breaking change even when the version bump is minor.

### The legacy `.disconnected` kill switch

The kill switch is the presence of `.disconnected` in the state directory.
It is deliberately target-agnostic: it is checked before the target is
even parsed, and again inside both transports, which know no target. The
file's contents are ignored — writing a host name into it does not scope
it. So:

- With one state directory per client, `disconnect` stops that client
  only; other clients' directories are unaffected.
- **In the shared default directory** (no `AHP_DEVTUNNEL_HOME`: the
  `XDG_DATA_HOME` / platform directory), one `disconnect` stops **every
  client and every target** that runs without a wrapper. That is the
  intended fail-closed behaviour of a kill switch, but do not use the
  default directory to serve more than one client if you need to stop one
  of them alone — give each client a directory and disconnect there.

### Action log (`.action-log.jsonl`)

An append-only JSON-lines log in the state directory, created mode 0600
(an existing file is tightened to 0600, never widened; appends refuse to
follow a symlink). One record per live mutation attempt, and one per
envelope refusal of any command (off-policy target, missing target under
a policy, latch, missing/wrong host-bound ticket, an `AHP_HEALTH_RIGS`
entry outside the policy). Successful reads and `--dry-run` runs are not logged.

```json
{"ts":"2026-12-10T18:04:11.201Z","command":"send","host":"tunnel:client-box","session":"ahp-session:/…","ticket":"<keyed ticket>","params":{"mode":"immediate","model":null,"effort":null,"agent":null,"expectTitle":null,"attachSha256":null},"result":"ok","certainty":"verified","phase":"outcome","attempt":"<uuid>"}
```

| field | meaning |
|---|---|
| `ts` | ISO-8601 time the line was written |
| `command` | the command name |
| `host` | host label (`tunnel:<selector>` or normalized URL) — never a token; `null` when no target was given |
| `session` | session URI (`spawn`/`spawn-send`: the client-minted one) or `null` |
| `ticket` | the ticket the run presented (host-bound `--confirm-sha256` if given, else the classic ticket), or `null` |
| `params` | the run's parameters, recorded for audit (`send`/`prompt`: mode, model, effort, agent, expectTitle, attachSha256; `spawn-send`: model, effort, timeoutMs, attachSha256; `archive`: archived (`false` on `--unarchive`), expectTitle). On `send`, mode, model, agent, the attachments and the cancelled turn are also bound by the ticket (see "What the ticket covers"); on the other commands they are not. Never message bodies, file contents, or tokens |
| `result` | `"ok"`, `"refused"` (the CLI's own checks stopped it before dispatch: envelope, flags, gates, allowlist, tickets, kill switch, canary), or `"error"` (host/transport failure, or any failure after dispatch); `null` on intent lines |
| `certainty` | `"verified"`: the command read the effect back from host state — or nothing was dispatched, so the outcome is certain by construction; `"reported"`: the host accepted the request but nothing was read back (e.g. `createSession` returned, the follow-up read failed); `"UNKNOWN"`: dispatched, outcome not determined (verify timeout, connection lost after dispatch) |
| `phase` | `"intent"` or `"outcome"` |
| `attempt` | random id pairing an intent line with its outcome line |

Design: an **intent + outcome pair**. Immediately before the first write
frame (or `createSession` request) leaves the process, an intent line is
appended (`result: null`, `certainty: "UNKNOWN"`); when the command ends,
an outcome line with the same `attempt`. A run killed in between (SIGKILL,
crash) still leaves the intent line, so a dispatched mutation is never
missing from the log — an intent without an outcome means outcome
UNKNOWN. Attempts that never dispatch write just the outcome line. Each
line is a single `write` on an append-mode descriptor.

Logging never breaks a command: a failed append prints a stderr warning
and the command's result stands. A failed append for a refusal prints a
loud `WARNING: ACTION LOG WRITE FAILED for a REFUSAL …` line (the refusal
still stands).

## Commands

```
auth | hosts | probe [--tunnel <name|id> | --url <ws(s)://host:port>]
                                             # --json on every data/write command: see "JSON output"
health [--rigs-only] [--token-file <path>] [--allow-host-mismatch]
                                             # state-dir roll-up + every in-scope host (see "Health")
sync --dry-run [--tunnel <name|id>]          # mapped session JSON (no writes)
enrich [--tunnel <name|id>]                  # per-session digests -> JSON file
read --tunnel <id> --session <uri> [--turns <n>] [--out <path>]
fanout --tunnel <id> --anchor <uri> [--json] # anchor -> spawned children -> PR refs
wait --tunnel <id> --session <uri> [--until idle|input-needed|gate|any] [--timeout <secs>]
watch --tunnel <id> --session <uri> [--until idle|input-needed|gate|any] [--timeout <secs> | --follow] [--max-events <n>] [--include-deltas] [--jsonl]
                                             # stream the session's host actions (see "Watching a session")
term --tunnel <id> --terminal <ahp-terminal:/…|agenthost-terminal:/…> [--lines <n>] [--max-bytes <n>] [--raw] [--json]
                                             # bounded terminal snapshot: ANSI stripped, secrets scrubbed
gates --tunnel <id> --session <uri> [--json]   # open input requests / tool confirmations on the active turn
sessions --tunnel <id> [--blocked | --session <uri>] [--policy <path>] [--json]
                                             # composed status per session; --blocked = every session waiting on a gate
attend --tunnel <id> [--policy <path>] [--dry-run] [--max-cycles <n>] [--json]
                                             # long-running: answer the gates a declared policy covers, escalate the rest (see "Attend")
models --tunnel <id>                         # model ids + config schemas
agents --tunnel <id> [--session <uri>] [--json]  # custom agents on the host
prompt --tunnel <id> --session <uri> --text-file <path> (--dry-run | --confirm-sha256 <ticket>) [--expect-title <t>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send]
send --tunnel <id> --session <uri> --text-file <path> --ticket-sha256 <ticket> [--confirm-sha256 <host-bound ticket>] [--expect-title <t>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send] [--dry-run]
archive --tunnel <id> --session <uri> [--unarchive] (--dry-run | --confirm-sha256 <ticket>) [--expect-title <t>]
spawn --tunnel <id> --spec-file <path> --ticket-sha256 <ticket> [--confirm-sha256 <host-bound ticket>] [--dry-run]
spawn-send --tunnel <id> --spec-file <path> --text-file <path> --ticket-sha256 <ticket> [--confirm-sha256 <host-bound ticket>] [--timeout-ms <ms>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--dry-run]
answer --tunnel <id> --session <uri> --gate <id> --answer-file <path> --ticket-sha256 <ticket> [--dry-run]
resume --tunnel <id> --session <uri> --ticket-sha256 <ticket> [--dry-run]
                                             # run the failed turn again (see "A queue held behind a failed turn")
bind-token --url <ws(s)://host:port> --token-file <path> [--allow-host-mismatch]
                                             # bind a token file to one host origin (no connection made)
connect | disconnect | connection            # kill-switch
help [command] | --help | -h | --version | -V  # exit 0
```

Every host command (everything above except `auth`, `hosts`, `health`, and
the kill-switch commands) takes either `--tunnel <name|id>` or
`--url <ws(s)://host:port>` — see "Direct connection mode".

## Direct connection mode

Any host command can target an AHP host directly over a WebSocket URL
instead of a Dev Tunnel: loopback, LAN, or a private overlay network are
all the same transport. Use `--url` in place of `--tunnel`:

```sh
ahp-devtunnel-cli probe --url ws://127.0.0.1:9191 --token-file ~/.config/ahp/host.token
AHP_DEVTUNNEL_TOKEN=… ahp-devtunnel-cli read --url wss://agents.example.net --session ahp-session:/…
```

- **Exactly one target.** `--tunnel` and `--url` together is a usage
  error; so is neither, on commands that need a target. Commands whose
  `--tunnel` is optional (`probe`, `sync`, `enrich`, `models`, `agents`)
  still fall back to the first online tunnel when neither is given.
- **`ws://` vs `wss://`.** `wss://` is required for host names (including
  `localhost`). Plain `ws://` is accepted only to IP literals in loopback
  (`127.0.0.0/8`, `::1`), private ranges (`10/8`, `172.16/12`,
  `192.168/16`, `fc00::/7`), or `100.64.0.0/10`. Anything else is refused
  before any I/O. The `100.64.0.0/10` allowance trusts that range as a
  private overlay; on a network where it is carrier-grade NAT, use `wss://`.
- **The URL is the address, nothing else.** The port comes from the URL
  (scheme default 80/443 if omitted — there is no fixed agent-host port in
  direct mode). A path is kept. User info (`user:pass@`), a query string,
  or a fragment is refused — never put the token in the URL.
- **Token.** The host's own connection token, sent as
  `Authorization: Bearer <token>`. Resolution order: `--token-file <path>`,
  then the `AHP_DEVTUNNEL_TOKEN` environment variable; missing, empty, or
  whitespace-containing tokens are a usage error. There is deliberately no
  flag that takes the token value itself (it would land in shell history
  and process listings). The token is never printed — not in human
  output, errors, or `--json`. `--token-file` with `--tunnel` is a usage
  error; an ambient `AHP_DEVTUNNEL_TOKEN` is ignored in tunnel mode.
- **Token-file host binding.** A token file can be bound to one host
  origin with `bind-token --url <ws(s)://host:port> --token-file <path>`
  (no connection is made): it writes a sidecar `<token-file>.binding`
  (mode 0600) holding the normalized origin. From then on, a
  `--token-file` connection whose target origin differs from the binding
  is refused before any socket exists; `--allow-host-mismatch` overrides
  for one run, and the override is recorded in the action log. An
  unbound token file may still connect to loopback IP literals only;
  any other target refuses with the `bind-token` command to run.
  Re-binding to a different origin also requires
  `--allow-host-mismatch`. Env tokens have no file to bind and skip the
  check. `health` applies the same check per rig (see "Health").
- **What direct mode skips.** No GitHub sign-in and no `.tokens.json`
  read, no Dev Tunnels REST call, no gateway handshake, and no tunnel
  connect-token derivation (the `?tkn=` value derived from the tunnel id).
  No proxy: `HTTPS_PROXY` is not used; the socket goes straight to the
  URL's host and port.
- **What does not change.** The kill-switch, capability tiers, and write
  gates (flag file + session allowlist + keyed ticket + canary) apply
  identically in both modes; tickets are computed the same way,
  except `answer`, whose ticket names the host (`tunnel:<id>` or the
  normalized `--url`) — see [docs/gates.md](docs/gates.md).
- **Host identity in output.** A direct host is labelled by its
  normalized URL (`scheme://host:port`, lowercased, explicit port). It
  fills the same fields tunnel mode fills with the tunnel name and id —
  `Host: ws://127.0.0.1:9191 (ws://127.0.0.1:9191)` in human output, and
  both `host` and `tunnelId` in `--json` — so JSON shapes are identical
  across modes. Sync/enrich external keys become `<url label>::<session URI>`.

## Health

`health [--rigs-only] [--token-file <path>] [--json]` is a read: it opens
no write gate and creates no state directory — in an existing state
directory an envelope refusal may append to `.action-log.jsonl`, and the
tunnel sweep's token refresh may persist to an existing `.tokens.json`;
on a machine with no state directory it creates nothing.

1. **State-directory roll-up, first, always** — a local read: the
   resolved directory and where it came from; the target policy (none /
   in force with its tunnel and url *counts* / malformed — never the
   targets themselves); the `.read-only` latch; the kill switch and which
   flag holds it (state dir, legacy package root, or both; a directory
   pinned with `AHP_DEVTUNNEL_HOME` ignores the legacy flag); and the
   action log: the last 20 distinct attempts counted by result and
   certainty (an intent with no outcome counts as `unknown` / `UNKNOWN`),
   the latest timestamp, unparseable lines, and whether older entries
   were left out. Only the last 64 KiB of the log is read, and a
   symlinked log is reported, not followed. No host, session, ticket, or
   parameter value is printed.
2. **Refusals, before any I/O**, each with the roll-up attached (human
   mode prints the roll-up, then the error on stderr; exit 1): the kill
   switch (`disconnected`, checked first), a malformed policy
   (`not-allowlisted`), an `AHP_HEALTH_RIGS` entry that is invalid or
   not a policy url while a policy is in force (`not-allowlisted`), and a
   configured token that is empty, malformed, or unreadable (`usage`).
3. **Tunnels** — only when in scope: not with `--rigs-only`, and not when
   a policy is in force that lists no tunnel. Otherwise: one sign-in read
   and **one** tunnel list call; with no policy every agent-host tunnel
   is probed, under a policy only its tunnel selectors are (a selector
   matching two tunnels refuses the run before any host is contacted; one
   matching none is reported `not-found`; unlisted tunnels on the account
   are never printed). Out of scope means no sign-in read, no token
   refresh, and no Dev Tunnels call at all.
4. **Rigs** (direct-WebSocket hosts): under a policy, the policy's `url`
   targets — `AHP_HEALTH_RIGS` may name a subset of them (compared
   normalized); with no policy, `AHP_HEALTH_RIGS` (comma-separated
   `ws(s)://` URLs). Rig URLs follow the `--url` rules (see "Direct
   connection mode") and are printed normalized; with no policy an
   invalid entry is reported as `<invalid-url>` — its text is never
   echoed. Rigs are probed concurrently through the direct transport,
   each bounded at 5 s for open + initialize, and printed in input order
   with their auth mode:
   - a token is configured (`--token-file`, else `AHP_DEVTUNNEL_TOKEN`):
     it is sent as `Authorization: Bearer` to every rig probed — except
     that a `--token-file` token is first checked against the file's
     host binding per rig: a rig the file is not bound to (or any
     non-loopback rig while the file is unbound) is a per-rig error and
     is never connected to. `--allow-host-mismatch` (which requires
     `--token-file`) overrides per run, and each override is recorded in
     the action log. With no policy in force the rig list is every
     `AHP_HEALTH_RIGS` host, so list only hosts that should receive
     that token (or use a policy);
   - no token configured: only loopback IP literals (`127.0.0.0/8`,
     `::1`) are probed, with no Authorization header (`auth: "none"`);
     any other rig is an error on its own line, and no socket is opened.

Per-host and per-rig failures are reported on their line and do not
change the exit code.

`--model`/`--effort` and `--agent` select per message (protocol
`ModelSelection` / `AgentSelection`). Agent names resolve against the
target session's customizations at plan time; an unknown agent aborts —
the tool never silently sends with the wrong agent. The dry-run prints
the resolved model/agent so you see exactly what will be sent before
approving the hash.

Flags are validated per command before any gate file, token, or network
I/O: a value flag with no value (e.g. a trailing `--model`), an unknown
or unsupported flag (e.g. `--agent` on `spawn-send`), a repeated flag, a
stray argument, or `--effort` without `--model` exits nonzero with the
command's usage line. Nothing is silently dropped or defaulted.

## JSON output (`--json`)

`hosts`, `health`, `probe`, `sync`, `enrich`, `read`, `fanout`, `models`,
`agents`, `wait`, `gates`, `sessions`, `term`, `prompt`, `send`, `archive`, `spawn`,
`spawn-send`, and `answer` accept `--json`. The contract:

- **stdout is exactly one JSON value** (always an object), parseable by
  `jq`. Every human line the command would have printed goes to
  **stderr** instead (including `sync --dry-run`'s probe line, the
  dry-run envelope's `dry-run: nothing dispatched`, `--out`'s wrote-line
  and the write commands' `gates off` line — the last is folded into the
  result as `gatesOff: true`).
- **Without `--json`, output is byte-identical** to earlier releases.
- **Errors** exit nonzero and print `{ "error": "<code>", "message":
  "..." }` on stdout (plus any facts the caller needs, e.g. `dispatched`,
  `clientSeq`, `gatesOff`). Usage text stays on stderr, never stdout. This
  includes early errors (flag validation, the kill-switch) and passing
  `--json` to a command that doesn't support it. `--help`/`--version`
  with `--json` print `{ "usage" }` / `{ "version" }`.
- **The one exception is `watch`**, which streams: it takes its own
  `--jsonl` flag and never `--json` (`watch --json` is a `usage` error).
  With `--jsonl`, stdout is one compact JSON object per line, each with a
  `type` — see "Watching a session". Every other command keeps the
  one-value contract above.

Error codes (fixed set):

| code | meaning |
|---|---|
| `usage` | bad/missing/unknown flag, unknown command, unreadable input file, invalid spec or answer JSON, `answer --tunnel` given something other than the picked tunnel's id, no target named while a target policy is in force, a live `send`/`spawn`/`spawn-send` without `--confirm-sha256` under a policy, live `prompt` under a policy |
| `disconnected` | the kill-switch is off (`.disconnected` present) |
| `gate-disabled` | `.write-enabled` absent, a stale `.write-enabled` blocks opening the gate, the `.read-only` latch is set, or the transport refused a frame |
| `not-allowlisted` | session not in `.write-sessions`; target not in `.target-policy.json` (or the policy is malformed, or the tunnel selector is ambiguous under it); `health` with an `AHP_HEALTH_RIGS` entry that is invalid or not a policy url while a policy is in force |
| `sha-mismatch` | ticket / confirm / host-bound / attachment hash does not match |
| `title-mismatch` | `--expect-title` canary failed |
| `host-error` | Dev Tunnels / auth / host failure, tunnel offline or unknown, any other canary abort (busy chat, unknown agent, already archived, no snapshot, gate not open or changed, answer does not fit the gate), or a created session whose record lacks the spec's `workingDirectories` (carries `session`) |
| `registration-failed` | `spawn` / `spawn-send` created the session but could not write its build record (or, without a `build` block, its spawn-ledger line); the error carries `session` and the write failure — the session exists and is unregistered (`spawn-send` sends no first turn) |
| `core-unresolved` | a `lane-*` command found no lane core (`$AHP_XDEV_CORE_PATH`, `~/.ahp/xdev-core/`, then a configured fleet checkout); nothing ran. The error carries `tried` — see [lanes.md](lanes.md#the-lane-core) |
| `core-hash-mismatch` | a `lane-*` command found a lane core that differs from the hash manifest pinned in this release; nothing ran. The error carries `expected` and the differing files — see [lanes.md](lanes.md#the-lane-core) |
| `xdev-refused` | a `lane-*` command refused before writing anything; the error carries a named `reason` (for example `charter-gate-closed` with its `stage`, `lane-not-open`, `body-type-dedicated`, `attestation-unsigned`, `revocation-unsigned`, `revocation-signature-invalid`) — see [lanes.md](lanes.md#refusals) |
| `timeout` | verify timeout (outcome UNKNOWN — never retry), stop-and-send cancel did not clear, `wait` timeout (exit 2, including `--until gate`), `watch --until` timeout (exit 2), `spawn-send` settle timeout (exit 2), gateway timeout |

Schemas (`?` = present only when applicable; `T|null` = may be null):

| command | result object |
|---|---|
| `hosts` | `{ tunnels: [{ name: string, tunnelId: string, clusterId: string, online: boolean, protocolVersion: number, hostConnectionCount: number, ports: number[] }] }` |
| `health` | `{ stateDir: StateRollup, tunnelSweep: boolean, hosts: [{ host, tunnelId?, protocolVersion?: number, state: "online"\|"offline"\|"probe-failed"\|"not-found", ahpProtocolVersion?: string\|null, sessionCount?: number, breakdown?: Breakdown, error?: string }], rigs: [{ url: string, auth?: "bearer"\|"none", ok: boolean, protocolVersion?: string\|null, agents?: number\|null, error?: string }], rigsConfigured: boolean }` — `url` is the normalized URL, or `"<invalid-url>"`; a `not-found` host carries only `host` (the policy selector). A whole-run `health` error (`disconnected`, `not-allowlisted`, `usage`, …) carries `stateDir` too. `StateRollup` = `{ dir, source: "env"\|"xdg"\|"platform"\|"legacy", policy: { state: "none"\|"in-force"\|"malformed", path, tunnelCount: number\|null, urlCount: number\|null }, readOnly: boolean, disconnected: { active: boolean, source: "state-dir"\|"legacy"\|"both"\|"none" }, actionLog: { present: boolean, windowAttempts: number, truncated: boolean, parseErrors: number, lastTs: string\|null, byResult: { ok, refused, error, unknown }, byCertainty: { verified, reported, UNKNOWN }, error?: string } }` |
| `probe` | `{ host: string, tunnelId: string, protocolVersion: string\|null, sessionCount: number, breakdown: Breakdown, archived: number }` |
| `sync --dry-run` | probe fields + `{ dryRun: true, sessions: [{ externalKey: string, isArchived: boolean, sessionRecord: object }] }` (`sessions` = the array human mode prints) |
| `enrich` | `{ targeted?: { sessionsFile: string, sessions: number }, hosts: [{ host, tunnelId, online: boolean, enriched?, openQuestions?, withPrLinks?, withUnaddressed?, failed?: number }], out: string, total: number }` — the digests themselves still go to the `--out` file; each digest entry also carries `usage: { lastTurn: Usage\|null, turnsWithUsage, inputTokens, outputTokens, cacheReadTokens: number }`, `customizations: Context[]` and `mcpServers: Context[]` |
| `read` | `{ session: string, title: string\|null, chat: string\|null, totalTurns: number, renderedTurns: number, customizations: Context[], mcpServers: Context[], turns: [{ userText: string, agentText: string, openInputText: string\|null, usage?: Usage }] }`; with `--out`, `turns` is replaced by `out: string` (the file gets the rendered text) |
| `fanout` | `{ anchor: { uri, title, status }, children: [{ uri, title, status: string, archived: boolean, initiator: string\|null, branch: string\|null, prs: [{ ref: string, statedState: string\|null }], reachable: boolean }] }` (unchanged from before) |
| `models` | `{ host, tunnelId, agents: [{ provider: string, displayName: string, models: [{ id: string, name: string, configSchema?: object }] }] }` |
| `agents` | `{ host, tunnelId, session: string, agents: [{ id, name, uri: string, description?: string, model?: string, enabled: boolean }] }` (unchanged from before) |
| `wait` | `{ session, until: "idle"\|"input-needed"\|"gate"\|"any", reached: boolean, status: string, title: string, waitedMs: number }`; `--until gate` adds `chat: string\|null, gates: Gate[]`; on timeout the same fields ride on a `timeout` error (exit 2) |
| `gates` | `{ host, tunnelId, session, title: string\|null, chat: string\|null, activeTurn: string\|null, gates: Gate[] }` — `Gate` is described in [docs/gates.md](docs/gates.md) |
| `term` | `{ host, tunnelId, terminal: string, title: string\|null, cwd: string\|null, lifecycle: { status: string, exitCode?: number }\|null, isPty?: boolean, supportsCommandDetection?: boolean, truncated: boolean, lines: number, bytes: number, parts: [{ type: "unclassified", text } \| { type: "command", commandId?, commandLine: string, cwd?: string, output: string, isComplete?: boolean, exitCode?: number, durationMs?: number }] }` |
| `prompt` / `send` | `{ dryRun: boolean, host, tunnelId, session, chat: string, textSha256: string, chars: number, mode: "immediate"\|"queue"\|"steer"\|"stop-and-send", pendingId?: string, cancelsTurn?: string, model: { id: string, effort?: string }\|null, agent?: { name, uri, modelPin? }, attachSha256?: string, attachChars?: number }` + dry-run: `envelope: { channel, mode, pendingId?, cancelsTurn?, preAction?, action }` (the exact object human mode prints) · live: `dispatched: { mode, sent: boolean, turnId?\|pendingId?: string, clientSeq?: number, verified?: boolean, cancelledTurnId?: string, cancelCleared?: boolean }` · `send` live: `gatesOff: true` · `send` dry-run: `hostScope: string, confirmSha256: string` (the host-bound ticket) |
| `archive` | `{ dryRun: boolean, host, tunnelId, session, title: string, direction: "archive"\|"unarchive", ticketSha256: string, hostScope?: string }` (`hostScope` and a host-bound `ticketSha256` while a target policy is in force) + dry-run: `envelope: { channel, action }` · live: `dispatched: { direction, clientSeq: number, verified: boolean }` |
| `spawn` | `{ dryRun: boolean, host, tunnelId, create: { channel, provider?, workingDirectories?, config?: object }, specSha256: string, build: Build\|null }` + dry-run: `hostScope: string, confirmSha256: string` · live: `created: { session: string, provider: string\|null, status: number\|null }, ledger: string\|null, gatesOff: true` |
| `spawn-send` | `{ dryRun: boolean, host, tunnelId, create, textSha256: string, chars: number, model: {id, effort?}\|null, agent: string\|null, attachSha256?: string, build: Build\|null }` + dry-run: `hostScope: string, confirmSha256: string` · live: `ledger: string\|null, createdChat?: string, session, chat, turnId: string, verified: boolean, settled: { status: string, timedOut: boolean }, gatesOff: true` |
| `answer` | `{ dryRun: boolean, hostScope: string, session, gate: string, gateKind: "input"\|"tool-confirmation", answerSha256: string, ticketSha256: string }` + dry-run: `envelope: { channel: null, action }` (no host contacted; channel and tool `turnId` are resolved live) · live: `host, tunnelId, chat: string, turnId: string, dispatched: { type, clientSeq: number, verified: boolean, resolution: string\|null }, gatesOff: true` |
| `resume` | `{ dryRun: boolean, host, tunnelId, session, chat: string, turnId: string, hostScope: string, ticketSha256: string }` + dry-run: `envelope: { channel, action }, ticket: string` · live: `dispatched: { type, clientSeq: number, verified: boolean }, gatesOff: true` |

`Build` = `{ name, record: string (registry file path), ahpdHost: string, ahpdHostSource: "override"\|"tunnel"\|"env"\|"config"\|"hostname", hostClass: "mac"\|"linux", written: boolean }`; live adds `expectedMin: number, estimated: boolean, unconditioned: boolean`. `null` = the spec had no `build` block (see "Build registration on spawn").
`Breakdown` = `{ idle, in_progress, input_needed, error, unknown: number }`.
`Usage` = `{ inputTokens?, outputTokens?, cacheReadTokens?: number, model?: string, cost?: { amount: number, currency: string } }` —
present only when the host reported usage; `cost` appears only when the
host's usage metadata names a three-letter currency code (unitless credit
counts are never reported). `Context` = `{ id, name, type: string,
enabled?: boolean, status?: string }` — names and status only (`status`
is the MCP server's `state.kind` or a container's load state); URIs,
channels, metadata, auth details and error messages are never included.
Field names match the human output's keys (`textSha256`, `ticketSha256`,
`specSha256`, `mode`, `pendingId`, `cancelsTurn`). `--json` changes only
the output format: tickets, flag + allowlist gates and gates-off-after-
every-call are unchanged, and nothing is ever retried.

```sh
ahp-devtunnel-cli probe --json | jq .breakdown.input_needed
ahp-devtunnel-cli send ... --dry-run --json | jq -r .textSha256
```

### What the ticket covers

Every ticket is a keyed ticket: `v1.<issuedAtMs>.<nonce>.<hmac-sha256>`,
where the HMAC is computed over the preimage listed here, keyed by a
per-install secret (`.ticket-secret` in the state directory, mode 0600,
generated on first mint; delete it to rotate — every outstanding ticket
then stops verifying). A ticket **expires 15 minutes** after it is
minted and is **single-use**: a verified live ticket is consumed
(recorded as a per-digest file under `consumed/` in the state directory,
created exclusively so exactly one concurrent run can claim it) and can
never verify again;
verification alone never consumes one, so a dry-run can check a ticket
without burning it. A bare 64-hex value — the pre-keyed ticket form —
is refused as an unkeyed legacy ticket; there is no legacy fallback.
Mint tickets with the command's `--dry-run`: every dry-run now mints
the ticket it prints (a first mint creates `.ticket-secret`). A ticket
cannot be computed by hand.

The preimage covers **only** the inputs listed here. Each input is the
file read as a UTF-8 string, not the raw file bytes. Everything else
is approved by reading the dry-run print, not by the ticket.

| Command | Ticket flag | Ticket preimage |
|---|---|---|
| `prompt` | `--confirm-sha256` | text file UTF-8 string |
| `send` | `--ticket-sha256` | canonical JSON of the full send envelope: host scope, session, text hash, attachments (label + hash), mode, the resolved agent and model, and the turn a stop-and-send cancels |
| `spawn` | `--ticket-sha256` | spec file UTF-8 string |
| `spawn-send` | `--ticket-sha256` | spec file UTF-8 string + `"\n"` + text file UTF-8 string (the spec carries `provider`, `workingDirectories`, `config`, and `agent`) |
| `archive` | `--confirm-sha256` | `"<archive\|unarchive>\n<sessionUri>"` |
| `answer` | `--ticket-sha256` | `"<hostScope>\n<sessionUri>\n<gateId>\n"` + answer file UTF-8 string; hostScope = `tunnel:<--tunnel as typed>` or the normalized `--url` (see [docs/gates.md](docs/gates.md)) |
| `resume` | `--ticket-sha256` | canonical JSON of host scope, session, and the failed turn's id as this client read it |
| `send` / `spawn` / `spawn-send` | `--confirm-sha256` (host-bound; optional, required under a target policy) | host scope + command + payload — see "Per-client safety envelope" |
| `archive` (target policy present) | `--confirm-sha256` | `"<hostScope>\n<archive\|unarchive>\n<sessionUri>"` |
| any of the above | `--attach-sha256` | attachment file UTF-8 string (separate hash, checked on live sends) |

Spawn spec shape (JSON object): `{title?, provider?, workingDirectories?: string[], config?: object, agent? (spawn-send), build?: object}` (`build`: see "Build registration on spawn"; it is never sent to the host).
These are the only accepted top-level keys. Any other (`cwd`, a singular
`workingDirectory`, a typo) is refused by name, with the accepted set in
the message; `serve-mcp`'s `new_session` refuses the same way.
A spec that is not a JSON object, an unknown key, a non-object `config`, a
`workingDirectories` that is not an array of strings, or a non-string
`provider`/`agent` is refused as a `usage` error after the ticket check,
before any gate file or network I/O. `config` is passed to
`createSession` verbatim (unknown keys and `{}` included; no client-side
schema check); an empty `workingDirectories` array is omitted.

After the create, `spawn`, `spawn-send` and `new_session` read the new
session's record back. If the spec named `workingDirectories` and the
record does not carry the same folders in the same order, the command
fails with `host-error`: the message names the created session, so it can
be archived, and the JSON error carries `session` and
`workingDirectories: { requested, recorded }`. `spawn-send` and
`new_session` stop before creating a chat; `spawn-send` sends no first
turn. A path and its `file:` URI count as the same folder, as do a
Windows drive letter in either case, `\` and `/` in a drive path, and a
trailing slash.

`spec.config` and `--model`/`--effort` are different things. `spec.config`
is session-create config: it is inside the spec file, so the ticket
covers it, and it is sent once on `createSession`. `--model`/`--effort`
on `spawn-send` are per-turn selections on the first message, not covered
by any hash (see below). If both pin the same setting (e.g. a model in
`config` and a different `--model`), which one wins is host-determined
and unverified by this tool.

**Not covered by any ticket:** `--model`, `--effort`, `--agent` on
`prompt` (on `send` they are bound by the envelope above), `--tunnel`,
`--session`, `--expect-title`,
`--timeout-ms` (except on `answer`, whose ticket covers the host,
`--session`, and `--gate`, and the host-bound `--confirm-sha256`, which
covers the host and, on `send`, `--session`). `--model`/`--effort` (or `model=(host default)`) and
the resolved agent are printed on the dry-run header line — that print
is what the operator approves. `prompt` sessions are further
constrained by the `.write-sessions` allowlist (a pre-existing,
independent check). `send` is not: it adds the `--session` URI to
`.write-sessions` itself for the duration of the call (and restores
the file afterward), so the allowlist adds no independent check there.

`archive` sets (or, with `--unarchive`, clears) the archived flag on one
existing session via `session/isArchivedChanged` on the session channel.
Same discipline as `prompt`: the session must be in `.write-sessions`,
live runs need `.write-enabled`, and `--confirm-sha256` must be the
keyed ticket over `"<archive|unarchive>\n<sessionUri>"` — the dry-run
prints host, session, direction, and mints that ticket, and dispatches
nothing. The
canary aborts if the session is already in the target state. After the
single dispatch the tool reads the `IsArchived` status flag back; a
verify timeout is reported as outcome unknown and never retried.

`answer` approves or denies a tool call waiting for confirmation, or
completes an input request (elicitation), on one session's active turn.
Inspect first with `gates`; block for one with `wait --until gate`. The
answer file is a small JSON object (`{"approve": true}`,
`{"response": "accept", "answers": {...}}`); approval is approve/deny
only (never edited tool input) and input answers are choices only. The
session must already be in `.write-sessions` — `answer` does not add
it. The tool raises `.write-enabled` only after a live canary finds the
gate still open and the answer fits it, re-reads it before dispatch,
dispatches once, then watches up to 15s for the gate to clear; a
timeout is `verified: false`, outcome unknown, never retried. In tunnel
mode `--tunnel` must be the tunnel **id** (a name aborts after the host
is picked, before any connection). Full details:
[docs/gates.md](docs/gates.md).

`spawn-send` exists because some hosts delete a remote-created session
with no chat/turn when the creating client disconnects: it does
createSession → createChat → first turn → stay connected until settled,
all in one connection.

## Send modes

`prompt` and `send` take `--mode immediate|queue|steer|stop-and-send`
(default `immediate`). The mode mirrors VS Code's send options and is part
of the approved surface: the dry-run prints `mode=`, plus `pendingId=` for
queue/steer or `cancelsTurn=` for stop-and-send, in both the header line
and the JSON envelope.

| Mode | Dispatches | Turn in flight? | Use when |
|---|---|---|---|
| `immediate` | `chat/turnStarted` | must be idle — aborts otherwise | the session is idle and you want a new turn now (the original behavior) |
| `queue` | `chat/pendingMessageSet` kind `queued` | either | the agent is busy and your message should run after the current turn (on an idle chat the host may start it right away) |
| `steer` | `chat/pendingMessageSet` kind `steering` | either | you want to nudge the running turn mid-flight without stopping it |
| `stop-and-send` | `chat/turnCancelled`, then `chat/turnStarted` | required — aborts if idle | the running turn is going the wrong way and should be replaced |

Verification: queue/steer verify that the pending id shows up in the
chat's `queuedMessages` / `steeringMessage`, or that a new turn carrying
your text starts (the host can consume a queued message before it is
observed). stop-and-send waits (bounded) for the active turn to clear
after the cancel; **if it does not clear, the tool stops and reports and
does not send the message.** As everywhere else, a verify timeout means
outcome unknown — never blind-retry.

> **stop-and-send cancels running work.** Never infer it from a plain
> send approval. The ticket for a stop-and-send must name the session
> **and** the turn being cancelled (the `cancelsTurn=` id from the
> dry-run). Send's envelope ticket binds the mode and the cancelled
> turn, so both are inside the approval, not alongside it.

`spawn-send` is unchanged: a freshly created session has no turn in
flight, so it always sends `immediate`.

## A queue held behind a failed turn

When a turn ends in an error the host can resume (a provider limit, say),
the host starts none of the chat's queued messages, and sending another
only makes the queue longer. That stays so after the limit resets. The
queue moves again only when the failed turn is run again:

```sh
ahp-devtunnel-cli resume --tunnel <id> --session <uri> --dry-run --json   # prints the turn and mints the ticket
ahp-devtunnel-cli resume --tunnel <id> --session <uri> --ticket-sha256 <ticket> --json
```

`resume` dispatches `chat/turnResume` for the failed turn, which it reads
from the session's default chat. No message is added: the host reopens the
same turn, and once that turn ends well the queue drains in order. The
session must be in `.write-sessions`; `.write-enabled` is raised for the
one call. Nothing is sent, and no ticket spent, when a turn is in flight,
when the latest turn did not end in a resumable error, or when it is not
the turn the ticket names.

`verified: true` means the host reopened the turn, not that it ended well.
If the limit still stands the turn fails again and the queue stays held:
read `state` afterwards, and mint a new ticket for another try.

## Watching a session

`watch` subscribes to one session (and its chat) and forwards every host
action as it arrives. READ tier: subscribe/unsubscribe only.

```sh
ahp-devtunnel-cli watch --tunnel <id> --session <uri> --jsonl --until gate
```

With `--jsonl`, stdout is one compact JSON object per line:

| `type` | when | fields |
|---|---|---|
| `snapshot` | first line | `session, title, status, chat, activeTurn, turns: number, gates: Gate[], usage?: Usage, customizations, mcpServers` |
| `action` | each host action | `action` (the protocol type, e.g. `chat/turnStarted`), `channel`, `serverSeq?`, the ids present (`turnId`, `partId`, `toolCallId`, `requestId`, `questionId`, `queuedMessageId`, `commandId`), `usage?` (on `chat/usage`), `rejected?`, plus the reduced `status`, `activeTurn` and open `gates: [{ kind, id }]` |
| `end` | clean finish (exit 0) | `reason: "until"\|"timeout"\|"max-events"\|"signal"`, `events: number`, `until?` |
| `error` | failure (nonzero exit) | `error` (fixed code), `message` — also used for failures before the stream starts |

- `chat/delta`, `chat/reasoning` and `chat/toolCallDelta` arrive in bulk
  and are not emitted by default (they are still applied to the state);
  `--include-deltas` emits them.
- Bounds: `--until` takes `wait`'s targets; `--timeout <secs>` (default
  600) ends cleanly without `--until` and is a `timeout` error (exit 2)
  with it; `--max-events <n>` (default 1000) counts emitted `action` lines.
  `--follow` removes the timeout and the default cap — the only way to run
  unbounded (an explicit `--max-events` still applies).
- One connection, no reconnect: a dropped socket or a rejected action
  ends the stream with a `host-error` line; restart `watch` to resume.
- SIGINT/SIGTERM end with `{"type":"end","reason":"signal"}`. If the
  reader closes the pipe, `watch` exits quietly.
- Without `--jsonl` the same events print as one human line each.

## Reading a terminal

`term --terminal <uri>` subscribes to a terminal channel, takes its
snapshot and unsubscribes (no stream). Both `ahp-terminal:/…` and
`agenthost-terminal:/…` URIs are accepted. The text goes through, in
order: ANSI stripping, secret scrubbing (`Bearer` tokens, `sk-…` keys,
GitHub tokens, and secret-looking `key=value` / `KEY: value` pairs —
values are redacted, lines are kept), then bounding to the last
`--lines` lines (default 200) within `--max-bytes` (default 65536), with
`truncated` reported. `--raw` skips only the ANSI step. `--json` keeps the
terminal's structured parts (command line, cwd, exit code, output).

## Enrichment digests

`enrich` subscribes to each unarchived session's chat + changeset
channels and distills deterministic signals (open question, unaddressed
items, PR/work-item refs, uncommitted files) into a JSON file keyed by
`<tunnelId>::<session URI>`. Stdout carries counts only. AHP has no PR
model — a ref's state is only what the turn text states.

## Compatibility

The client pins `@microsoft/agent-host-protocol` 1.1.0 and offers
`protocolVersions: ["1.1.0", "1.0.0", "0.9.0"]` at `initialize` — the
library's `PROTOCOL_VERSION` first, then its `SUPPORTED_PROTOCOL_VERSIONS`
(the constant alone lags at 1.0.0, which would negotiate away every
post-1.0 action); the host picks one. `probe` (and
`sync`) print the negotiated version on the `Host:` line —
`AHP protocolVersion 1.0.0` — so skew is visible on every run.

| Host speaks | Negotiated | Status | Notes |
|---|---|---|---|
| AHP 1.0.x | `1.0.0` | Supported (primary target) | Everything in this README is exercised here. |
| AHP 0.9.x | `0.9.0` | Supported, legacy | Read tier works; write-tier features newer than 0.9 may be refused by the host. |
| AHP 1.1.x | `1.1.0` | Supported | Post-1.0 actions (gates) flow. The client still never declares `deferredTurns` or other opt-in capabilities; 1.2-dev hosts negotiate down to 1.1.0 the same way. |
| Only versions outside `["1.1.0", "1.0.0", "0.9.0"]` | — | Unsupported | `initialize` fails; `probe` exits nonzero with the host's error. |

Dev Tunnels side: tunnels with tunnel-protocol < 5 are ignored; >= 6
connect through the tunnel gateway, 5 connects directly.

CI: `.github/workflows/ci.yml` (blocking: Node 22 + 24, typecheck,
tests, `dist/` build, gitleaks) runs on PRs and pushes to `main`.
`.github/workflows/publish.yml` publishes to npm (with provenance) on a
`vX.Y.Z` tag, and fails closed unless the tag equals `package.json`'s
`version`. The npm token comes from the `NPM_TOKEN` repo secret.
`.github/workflows/upstream-compat.yml` (weekly + manual,
non-blocking) builds the AHP client from upstream `main` and runs the
same typecheck + tests against it as an early skew warning.

## Tests

```sh
npm run typecheck
npm test
```

Unit tests cover gateway inventory/ack validation, connection-token
vectors, device-auth branches and Dev Tunnels REST against local mock
servers, status-mask decoding, capability refusal, gate-file restore (incl. SIGINT/SIGTERM and
dry-run opening no gates),
and end-to-end mocks (local `ws` server serving gateway + canned AHP
frames through the real client). `test/json-output.test.ts` runs every
`--json` command through `main()` against a fake host (stubbed Dev
Tunnels REST + local AHP server) and asserts stdout is exactly one JSON
value, human text is on stderr, and error paths return `{error, message}`
with a nonzero exit. `test/watch.test.ts` scripts host actions on a fake host and asserts the
`watch --jsonl` line sequence (snapshot, delta filtering, bounds, socket
drop, early errors, signals); `test/term.test.ts` covers the terminal
pipeline order and the secret scrubber.

## Notes

- AHP 1.1.0 quirk: `SUPPORTED_PROTOCOL_VERSIONS` is still
  `["1.0.0", "0.9.0"]` while `PROTOCOL_VERSION` is `"1.1.0"`.
- `SessionStatus` is a `const enum` (erased at runtime); the mapper
  re-declares bit values and tests with masks.
- Branch lives in `_meta` git keys, not on `SessionSummary`.
- The device-flow client id (`Iv1.e7b89e013f801f03`) is the **VS Code Dev
  Tunnels GitHub App**, reused deliberately: the tool authenticates as
  that app (the same one VS Code uses for tunnels) rather than registering
  its own, so its tokens are accepted by the Dev Tunnels service.

### Build registration on spawn

A spawn spec (`spawn` and `spawn-send` alike) may carry an optional
`build` block, covered by the spec ticket like every other field:

```json
{ "provider": "copilotcli",
  "build": { "name": "demo-build", "room": "<room id>", "artifact": "/abs/path/DONE.md",
             "doneCondition": "<verifiable condition>" | "none",
             "expectedMin": 45, "ahpdHost": "<label>", "label": "<display label>" } }
```

- `name`, `room`, `artifact` (absolute path) and `doneCondition` are
  required. `doneCondition` must be a non-empty string; the literal
  `"none"` records a deliberately unconditioned build
  (`unconditioned: true`). A missing or empty `doneCondition` — or any
  other malformed or unknown key — is a `usage` error before any gate
  file or network I/O.
- `expectedMin` (positive integer) is optional; absent, the record is
  stamped `expected_min: 60, estimated: false`.
- `ahpdHost` and `label` are optional (`label` defaults to `name`).

**Host label.** The record's `ahpd_host` is derived in this order, and
its source is stamped as `ahpd_host_source`: `build.ahpdHost` →
the Dev Tunnel's name when connected via a tunnel → the local host label
(env `AHP_CLI_HOST_LABEL`, else the first line of `.host-label` in the
state dir, else the OS hostname). An unrecognized label is not an error.

**Artifact family.** A label that is exactly `mac` or ends in `-mac`
(case-insensitive) is mac-class; every other label is linux-class. A
mac-class host needs an artifact under `/Users/`; a linux-class host
must not have one. A mismatch is a `usage` error naming the artifact and
the host class, raised before any session is created (tunnel mode:
after the tunnel is picked, before any socket opens). A Mac reached
through a tunnel whose name is not mac-class needs `build.ahpdHost`.

**Record.** In the same action that the host accepts `createSession`,
the CLI writes `<registry>/<name>.json` (registry = env
`AHP_BUILDS_DIR`, else `~/workspace/builds`) in the registry's schema:
`name, lane, room_chat_id, label, workdir, log, session_name (= name),
state: "running", started_at, finished_at: null, exit_code: null,
wrapper_pid: null, expected_min, estimated, last_progress_at,
last_signal: "registered", reported: false, done_condition, note,
ahpd_session (the new session URI), artifact, ahpd_host`, plus
`unconditioned, ahpd_host_source, ahpd_target` (the host scope actually
connected to) and `registered_by`. A name whose existing record is still
`running` is refused before any session; a finished record is replaced.
`spawn-send` registers before sending the first turn.

**Ledger.** Every live spawn appends one line to `.spawn-ledger.jsonl`
in the state dir (0600): `{sessionUri, build: {name, record} | null,
host, hostSource, target, command, spawnedAt}`. Without a `build` block
this line (`build: null`) is the registration — a positive fact, not an
absence.

**Failure.** If the record (or, without a block, the ledger line) cannot
be written after the session was created, the command exits non-zero
with `registration-failed`, naming the created session URI and the write
error; `spawn-send` does not send its first turn. Dry-runs validate and
preview (`build.written: false`) but write nothing.

### Composed session status (`sessions`)

`sessions` answers "what state is each session in, waiting on what, and
since when" in one READ-tier call, composed CLI-side from the host's
existing surface — the session snapshot (status), the default chat's
active turn (open gates, parsed exactly as `gates` parses them) and the
chat's retained turns (turn timestamps). No host-side change.

```
sessions --tunnel <id> [--json]              # every known session on the host, composed
sessions --tunnel <id> --blocked [--json]    # only sessions waiting on an open gate
sessions --tunnel <id> --session <uri> [--json]  # one composed read
```

**Enumeration.** The rows are the host's `listSessions` merged with this
state dir's spawn ledger (`.spawn-ledger.jsonl`, see "Build registration
on spawn") for the same host, de-duplicated by session URI. Ledger lines
match the connected host by their recorded `target` (tunnel id or name;
the normalized direct URL). Archived listed sessions that are not in the
ledger are skipped and counted (`archivedSkipped`). A ledger session the
host no longer has is reported with `readError` and null status fields.
Each row carries `sources` (`listed`, `ledger`) and `ledger` —
`{build, spawnedAt, command}` for a session this CLI spawned (`build:
null` for an unregistered ad-hoc spawn), else `null`.

**Composed shape** (per row, and `--session`'s `session`):

```json
{ "status": "input_needed", "activeTurnId": "<turn id>|null",
  "waiting": { "kind": "tool-confirmation|input", "gateId": "<id>", "since": "<ISO>",
               "sinceSource": "first-seen", "turnId": "<id>",
               "answerer": "attend|human|coordinator", "answererBasis": "kind|policy",
               "pendingGates": 1 } | null,
  "statusSince": "<ISO>", "statusSinceSource": "turn|first-seen",
  "lastTurnAt": "<ISO>|null" }
```

- `waiting` is null when the active turn has no open gate — including a
  *settled* `input_needed` (a finished turn, not a park). With several
  open gates it describes the longest-open one; `pendingGates` counts
  them all. `kind` uses the `gates` vocabulary.
- `lastTurnAt`: the active turn's start, else the end of the last
  retained turn (`startedAt + duration`, or `startedAt` alone); null when
  no turn carries a timestamp.
- `statusSince`: from turn history where it can answer (`in_progress` →
  the active turn's start; a settled status with no active turn → the
  last turn's end), unless the CLI itself observed the status change
  later than that; otherwise the CLI's first-seen time for the status.

`--blocked` returns every row whose `waiting` is non-null, ad-hoc
`build: null` spawns included, under `blocked` (JSON) or one human line
per session: `blocked <uri> dwell=<age> (<sinceSource>) kind=… gate=…
answerer=… turn=… status=… statusSince=… lastTurnAt=… build=…`.

**Answerer derivation.** The host carries no answerer field; the CLI
derives it. A session the attend policy marks `humanTicketed: true` (see
"Attend" below — the policy file is the human-ticketed marker) derives
`answerer: "human"` with `answererBasis: "policy"`, whatever the gate
kind. Every other session derives from the gate kind
(`answererBasis: "kind"`):

| Gate kind | `answerer` | Why |
|---|---|---|
| `tool-confirmation` | `attend` | a supervised answer agent holding a declared allow-once policy clears it |
| `input` (elicitation) | `human` | a question for a person; never an answer agent's |
| anything else | `coordinator` | a kind the CLI cannot classify — the coordinator clears or classifies it |

`sessions` reads the marker from the same policy path `attend` uses
(`--policy`, else `AHP_ATTEND_POLICY`, else `attend-policy.json` in the
state dir). No policy file: no marker, derivation by kind only. A
malformed policy file: a stderr warning, derivation by kind only, and
`answererPolicy: {path, loaded: false, error}` in `--json`; a loaded one
adds `answererPolicy: {path, loaded: true}`. The human line marks a
policy-derived answerer as `answerer=human(policy)`.

**First-seen tracking.** Where the host gives no timestamp, the CLI
records the moment it first saw a fact — a gate id (per kind and turn)
or a status — in `.session-status.json` in the state dir (0600, written
tmp + rename, merged with entries other runs saved; entries unseen for
30 days are dropped), keyed by host and session URI. Repeated polls and
later CLI runs report the same `since`; a gate that clears is forgotten,
and a new gate id starts its own clock.

**Named limits.**

- **Gate `since` is first-seen, not raised-at.** The host does not stamp
  gates with a raised-at time, so `since` is an upper bound: it is only
  as early as the first `sessions` / `--blocked` poll from this state dir
  that saw the gate. A host restart that re-mints gate ids, or a
  different state dir, restarts the clock. Host-persisted raised-at and
  status-since timestamps (surviving host restarts) are an upstream ask;
  when the host provides them, `sinceSource` becomes `host`.
- **Enumeration may be ledger-only.** If the host's `listSessions` fails,
  only sessions spawned from this state dir are visible:
  `enumeration.mode` is `"ledger-only"` with a `limit` string in
  `--json`, and the human output prints a `limit:` line. Even in
  `listed+ledger` mode the ledger only knows this state dir's spawns.
- **An empty listing is checked, not trusted.** See "Held rows" below.
- **Default chat only.** Gates and turns are read from the session's
  default chat (else its first chat); a gate raised in another chat of a
  multi-chat session is not seen.

### Held rows (sessions missing from an empty listing)

A host that silently lost its catalogue answers `listSessions` with no
rows and no error, exactly like a host that has no sessions. When a
listing comes back empty, or fails, `sessions`, `state` and the
`serve-mcp` tool `list_sessions` compare it with what this client saw on
that host before and add the sessions that are unaccounted for:

```json
"heldRows": { "reason": "empty-listing|listing-failed", "lastListedAt": "<ISO>|null", "closedByClient": 0,
  "rows": [{ "session": "<uri>", "title": "<title>|null", "archived": true, "lastSeenAt": "<ISO>",
             "sources": ["listing", "spawn-ledger", "action-log", "mcp-lifecycle"] }] }
```

The human output prints a `HELD ROWS:` line, then one `held <uri> …` line
per session. Held rows are this client's memory, not host state, so they
are never mixed into `sessions`. The key is absent when nothing is held.

- **Seen** means the host's last non-empty listing, kept per host in
  `.previously-seen.json` in the state dir (0600), plus sessions that the
  spawn ledger, action log or serve-mcp lifecycle file show since then. An
  empty listing never overwrites the record. A non-empty listing replaces
  it, so a session removed by another client drops out as soon as a
  listing with other rows is read.
- **Sessions this client disposed or archived are never held**;
  `closedByClient` counts them when other rows are held. A close whose
  outcome is unknown counts as a close, unless a later listing still
  showed the session open. That includes an `archive` the host rejected
  after dispatch: the action log does not tell it from a timeout.
- **Archived by someone else is held**, marked archived. This client did
  not close it, and an archived session still belongs in the listing.
- **Only an empty or failed listing is checked.** A listing that lost some
  of its rows is taken as given.
- **The record belongs to one state dir.** Sessions closed from another
  state dir or client are not known to be closed: if they were the last on
  the host, they are held until a non-empty listing is read.
- If the client's own records cannot be read, no session is named and
  `heldRowsError` says so.

### Attend (policy-gated gate answering)

`attend` is a long-running process that watches **one** target host's
gates and answers the ones its declared policy covers. It is CLI-side
only (no host change) and it never widens authority: every answer goes
through the ticketed `answer` verb, unchanged.

```
attend --tunnel <id> [--policy <path>] [--follow] [--dry-run] [--max-cycles <n>] [--json]
attend --url <ws(s)://host:port> [--token-file <path>] [--policy <path>] [--follow] [--dry-run] [--max-cycles <n>] [--json]
```

`--follow` makes the host's live stream attend's input (see **Follow
mode** below): a gate is decided when it is raised, and polling happens
only while the stream is down — under a named alarm. Without `--follow`,
attend polls every `cadenceS` as before (heartbeat `driverMode: "poll"`).

It runs until SIGINT / SIGTERM (finishes the current step, writes a final
`state: "stopped"` heartbeat, releases its lock, exits 0) or until
`--max-cycles` cycles have run. Run it under a supervisor (systemd /
launchd) for a standing lane. **Restart it when the CLI is upgraded:**
attend holds the installed version's code in memory, so after an upgrade
that changes the ticket format (for example 0.5.0's keyed tickets) a
still-running attend keeps minting old-format tickets and every answer
is refused — the heartbeat's `version` field names the version the
running process actually holds, and three consecutive `sha-mismatch`
refusals raise a `STALE-TICKET-REGIME` alert there. In tunnel mode `--tunnel` must be the tunnel
**id**, as `answer` requires (a name stops attend with a usage error on
the first cycle).

**Policy file** (required — no policy, no attend). Path: `--policy`, else
`AHP_ATTEND_POLICY`, else `attend-policy.json` in the state dir.

```json
{
  "sessions": {
    "ahp-session:/<uuid>": { "answer": ["tool-confirmation"] },
    "ahp-session:/<other>": { "answer": ["tool-confirmation"], "humanTicketed": true },
    "*": { "answer": [] }
  },
  "escalateDefault": true,
  "cadenceS": 20,
  "heartbeat": "attend-heartbeat.json",
  "gateEventFile": "gate-events.jsonl"
}
```

- `sessions`: keyed by session URI or `"*"` (every session without an
  exact entry; an exact entry always wins). Per entry: `answer` — gate
  kinds attend may answer there (default `[]`); `humanTicketed` — the
  session's gates are paced by a person under their own ticket (default
  `false`).
- `escalateDefault`: may be omitted; if present it must be `true`. There
  is no answer-by-default mode.
- `cadenceS`: poll interval in seconds (positive integer, default 20).
  With `--follow` it is the fallback poll interval and the heartbeat
  interval while the stream is quiet; it does not pace decisions.
- `heartbeat`: heartbeat path (default `attend-heartbeat.json`; a
  relative path is relative to the state dir).
- `gateEventFile`: gate event path (default `gate-events.jsonl`; a
  relative path is relative to the state dir). It must resolve **inside
  the state dir**: an absolute path elsewhere, or a `..` escape, refuses
  the start. See the gate event contract below.
- Unknown keys, a wrong type, or `escalateDefault: false` refuse the start
  (usage error) — a typo never silently drops a claim. The policy is read
  once at start; restart attend to apply an edit.

**Decision per open gate — escalate is the default.** Each cycle reads
the composed status of every session on the host (the same enumeration
and composition as `sessions`: host listing + this state dir's spawn
ledger) and decides each open gate once per run, in this order:

| Condition | Decision | `basis` |
|---|---|---|
| kind is `input` (elicitation) | escalate — **never answered, even if a policy lists it** | `kind-excluded` |
| no policy entry for the session (exact or `*`) | escalate | `session-uncovered` |
| the entry is `humanTicketed: true` | escalate | `human-ticketed` |
| kind is not `tool-confirmation`, or not in the entry's `answer` | escalate | `kind-uncovered` |
| `tool-confirmation`, listed, not human-ticketed | **answer** | `policy-covered` |

Escalate means: logged (action log + a stdout line), never answered.
Attend only ever answers a tool confirmation, and only with the exact
payload `{"approve":true}` (no trailing newline): approve this one call,
never selecting a server-offered option, so never "allow always".

**Answering = the `answer` verb.** For a covered gate attend writes that
payload to a private temp file, mints the keyed ticket over those
exact bytes as the manual verb does — the preimage
`"<hostScope>\n<sessionUri>\n<gateId>\n{"approve":true}"`, where
`hostScope` is `tunnel:<id>` or the normalized `--url` — and runs this
CLI's own `answer` command as a child process with the same targeting
flags. Every rail of `answer` applies to every attend answer: the kill
switch, the read-only latch, the target policy, the `.write-sessions`
allowlist (attend never adds to it — a session must be allowlisted by
its operator), the `.write-enabled` flag (refuse-if-present), the live
canary + re-check, a single dispatch, the bounded verify, and its own
intent/outcome lines in `.action-log.jsonl`. A failed answer (refused,
error, or verify timeout = outcome UNKNOWN) is logged and then escalated
(`basis: "answer-failed"`); it is never retried in that run.

**Action log contract** — `attend-actions.jsonl` in the state dir,
append-only, 0600, one JSON object per decision. Every decision is
logged, escalations included (silence is not a decision):

```json
{ "at": "<ISO>", "target": "<hostScope>", "sessionUri": "ahp-session:/…",
  "gateId": "<id>", "turnId": "<id>", "kind": "tool-confirmation|input|…",
  "decision": "answered|escalated|would-answer|would-escalate",
  "basis": "policy-covered|kind-excluded|session-uncovered|human-ticketed|kind-uncovered|answer-failed",
  "policyEntry": "<session URI>|*|null",
  "answerOutcome": null | { "result": "ok|refused|error|unknown", "code": "<answer error code>|null",
    "exitCode": 0, "verified": true, "resolution": "<how the gate cleared>|null",
    "message": "<answer's error message>|null", "ticketSha256": "<hex>" } }
```

A failed answer writes two lines for the gate: `answered` (with the
outcome), then `escalated` with `basis: "answer-failed"`. If the log line
cannot be written, attend stops (it never runs unlogged).

**Gate event contract** (`gate-event/1`) — the policy's `gateEventFile`
(default `gate-events.jsonl` in the state dir), append-only, 0600, one
JSON object per line. It records each gate's lifecycle as attend sees it
at decision time, for a subscriber that routes escalations; it changes
nothing about what attend answers or how. How soon an event lands
depends on attend's input: with `--follow` (Follow mode, below) a gate's
events land when the host stream reports the change (well under a
second on loopback); without it, or while the stream is down, up to one
poll (`cadenceS`) after the gate opened. With `--follow` the same file
also carries attend's driver-mode transitions (`driver_mode_alarm` /
`driver_mode_cleared`, below).

`v: 1` is the `gate-event/1` schema tag; there is no separate `schema`
field. Additive fields (today: `dry_run`) keep `v` at 1; a reader
ignores fields it does not know.

```json
{ "v": 1, "ts": "<ISO>", "type": "gate_opened|gate_escalated|gate_resolved|gate_died|turn_ended",
  "gate": { "target": "<hostScope>", "sessionUri": "ahp-session:/…", "turnId": "<id>",
            "gateId": "<id>|null (turn_ended)", "kind": "tool-confirmation|input|…|null (turn_ended)" },
  "command_shape": "<tool input, ≤500 chars, secrets redacted>|null",
  "classification": "in-envelope|escalated:<basis>|kind-excluded|human-ticketed|null (turn_ended)",
  "answerer": "attend|session-surface|unknown|null",
  "wait_ms": 1234 | null,
  "how": "answered-by-attend|escalated|session-surface|session-gone|unknown|null",
  "dry_run": true /* present only in dry-run mode */ }
```

- `gate_opened`: once per gate identity G (target | session | turn | gate
  id) **per attend run**, when attend first sees the gate and before it
  acts on its decision. The same gate seen across many polls gets one
  `gate_opened`; a restarted attend re-emits it for a gate still open, so
  a subscriber dedupes by G. `answerer` here is the *intended* answerer
  from attend's decision — `attend` for an in-envelope gate, `null`
  otherwise. No answer exists yet; who actually cleared the gate is on
  its `gate_resolved`.
- `gate_escalated`: written right after `gate_opened` (same `ts`) when the
  decision is escalate. The pair is the contract a router consumes. An
  in-envelope gate whose answer fails also gets a `gate_escalated`, at
  that moment, with classification `escalated:answer-failed`.
- `gate_resolved`: the first successful read on which the gate is gone.
  `wait_ms` is the time from open to resolve, accurate to one poll. `how`
  and `answerer` come only from attend's own reads, and attend never
  guesses:
  `answered-by-attend`/`attend` when attend's answer verified;
  `session-gone`/`unknown` when the session is missing from a complete
  host listing; `escalated`/`session-surface` when attend escalated the
  gate and the session is still live; `session-surface`/`session-surface`
  when attend did not act (dry-run, or a deferral) and the session is
  still live; `unknown`/`unknown` when attend cannot tell (its answer's
  outcome was unverified or an error, or the host listing failed). A
  session whose read fails keeps its gates open, and a failed read cycle
  resolves nothing.
- `classification` uses attend's own decision `basis` (the table above):
  `policy-covered` → `in-envelope`; `kind-excluded` and `human-ticketed`
  as-is; any other basis → `escalated:<basis>`.
- `command_shape`: for tool confirmations, the tool input (a string, or
  an object's `command` string, else its JSON), passed through the
  command-line secret scrubber and cut to 500 characters. `null` for
  every other kind. Redacted: `Bearer`/`Basic` values, provider key
  shapes (`sk-…`, `gh?_…`), secret-named `name=value` / `name: value`
  pairs, secret-named flags with a space-separated value (`--token v`,
  `--password "a b"` — the flag name must end in a secret word), and URI
  userinfo (`scheme://user:pass@` → the password; a bare
  `https://tok@` → the whole userinfo; ssh/sftp/scp login names kept).
  **Not** redacted (the boundary): attached short-flag values
  (`-pSECRET`), secrets passed positionally or under a flag whose name is
  not secret-shaped, scheme-less `user@host`, and anything the command
  reads from files or env. Treat `command_shape` as scrubbed, not as
  guaranteed secret-free.
- Confined: every append re-checks the file before writing. Its
  directory (symlinks resolved) must be inside the state dir; the file
  is opened no-follow (a symlink at the path is refused), must be a
  regular file owned by attend's user, and must not be group- or
  other-writable. A failed check is a failed append (below); nothing is
  written.
- Failure-isolated: appends are queued away from the answer path, so
  they never delay an answer. A failed append prints a `gate-event:` log
  line and adds a `{ "at", "target", "gateEventError": {…} }` line to
  `attend-actions.jsonl`. Attend keeps running.
- Events are written in dry-run mode too, to the same file, and every
  dry-run event carries `"dry_run": true` (no answer will be sent; a
  subscriber must not read a dry-run gate as one attend is handling).
  Events from a live run omit the field. Gates still open when attend
  stops get no `gate_resolved`.
- `gate_died`: written **in place of** `gate_resolved` when the gate
  dies with its turn. That means three things hold: attend escalated the
  gate; attend saw no answer to it (no answer was sent, or the answer
  verb refused before dispatch); and the read that shows the gate gone
  shows its **turn over** — the session settled (no active turn, status
  `idle` or `error`), or a *different* turn already active (a new turn
  started within one poll). `gate_died` means "attend saw no answer",
  not "nothing answered it". `answerer` is `null`, `how` is `null`, `wait_ms` is
  open → died, and `classification` is the gate's own. A gate that clears
  while the turn is still running resolves as before. If the read has no
  settle facts for the session, no gate dies.
- `turn_ended`: an observation, not a verdict. It is written once per
  turn (target | session | turn) per attend run, on the first read that
  shows the turn over (settled, or replaced by a different active turn)
  after every gate attend tracked on that turn has closed. Its `gate`
  carries the turn identity with `gateId`/`kind` set to `null`, and
  `command_shape`, `classification`, `answerer`, `wait_ms` and `how` are
  all `null`. It adds two fields:
  - `turn`: `{ status, firstGateOpenedAt, lastGateClosedAt,
    activeReadsAfterLastGate, activeTurnIdsAfterLastGate }`. `status` is
    the session status on the ending read (`idle`/`error`, or the new
    turn's status when replaced). `activeReadsAfterLastGate` counts the
    reads after the turn's **last** gate closed that still showed the
    session active — the same turn continuing, or a new turn (the read
    that ends the turn by replacement counts, and its turn id is in
    `activeTurnIdsAfterLastGate`). The count restarts whenever a gate on
    the turn opens or closes. `0` means no continuation was seen,
    accurate to one poll.
  - `history`: one entry per gate, in open order: `{ gateId, kind,
    classification, end: "gate_resolved"|"gate_died", how, answerer,
    wait_ms, closedAt }`.

  A turn that ended right after an answered gate and a turn that kept
  going both get `turn_ended`. The record is what tells them apart: a
  reader derives "answered but never continued" from it. A session that
  disappears from a complete listing gets no `turn_ended`, because its
  gates already resolved as `session-gone`.

**Heartbeat contract** — the driver surface a census reads. Path: the
policy's `heartbeat` (default `attend-heartbeat.json` in the state dir),
rewritten atomically (tmp + rename, 0600) at start, after every decision,
and at the end of every cycle:

```json
{ "kind": "attend", "host": "<label>|null", "hostSource": "tunnel|env|config|hostname|pending",
  "target": "<hostScope>", "lastBeat": "<ISO>", "cadenceS": 20,
  "pid": 12345, "startedAt": "<ISO>", "state": "running|stopped", "dryRun": false,
  "policy": "<policy path>", "actionLog": "<path>", "gateEventFile": "<path>", "cycles": 3,
  "version": "<cli version>", "alert": "STALE-TICKET-REGIME|READ-FAILING|null",
  "readAlarm": "READ-FAILING|null", "failedInARow": 0,
  "driverMode": "poll|connecting|follow|fallback", "driverAlarm": "DRIVER-MODE-FALLBACK|null",
  "lastCycle": { "at": "<ISO>", "ok": true, "sessions": 5, "waiting": 2, "decisions": 1, "via": "stream|reconcile|poll", "unread": 463 }
              | { "at": "<ISO>", "ok": false, "error": "<message>" } | null }
```

- `driverMode` names attend's input: `poll` (started without `--follow`),
  `connecting` (`--follow`, stream not up yet — bounded by the connect
  timeout), `follow`, or `fallback` (stream down, polling).
  `driverAlarm` is `DRIVER-MODE-FALLBACK` for exactly as long as attend
  is in `fallback`. `lastCycle.via` (follow runs only) says which read
  the cycle was.
- `readAlarm` is `READ-FAILING` while attend's reads are failing: three
  cycles in a row failed, or three full reads in a row never got through the
  host's session listing (single sessions may still be read fine; the log
  line says which). Attend may be missing gates. It is raised and cleared
  once each on the log, clears by itself on a good read, and is not written
  to the gate event file. `alert` carries it too, unless
  `STALE-TICKET-REGIME` stands.
- `lastCycle.unread`, when present, is how many known sessions attend has
  still to read (see **Slow hosts**).
- In follow mode a quiet stream still beats the heartbeat every
  `cadenceS` (without reading the host), so the dead rule below holds.

- `host` is the label derivation from "Build registration on spawn": the
  Dev Tunnel name when connected via a tunnel (`pending` until the first
  connect), else the local host label (`AHP_CLI_HOST_LABEL`, the state
  dir's `.host-label`, else the OS hostname).
- **Dead rule:** a reader treats the driver as dead when
  `now − lastBeat > 3 × cadenceS`. A clean stop leaves `state: "stopped"`.
  A cycle whose host read fails still beats (`lastCycle.ok: false`): the
  driver is alive but the target is not answering. A cycle that hangs
  stops the beat, and the dead rule catches it.
- One target per heartbeat path: attend refuses to start when the path
  holds a running heartbeat of a live attend for a different target —
  declare a separate `heartbeat` in that target's policy.

**Safety rails.**

- `--dry-run`: the same reads and decisions, logged as `would-answer` /
  `would-escalate`; nothing is answered (allowed under the read-only
  latch; the heartbeat says `dryRun: true`).
- No policy file, or a malformed one: refused before any host I/O.
- Live attend under the `.read-only` latch: refused before any host I/O.
- One attend per target: a lock file `attend-<target slug>-<hash>.lock`
  in the state dir (created exclusively, holding `{pid, target,
  startedAt}`). It refuses the start only while its pid is alive **and** is
  an attend for the same target, judged by that process's command line. A
  pid that is dead, or now belongs to something else, makes the lock stale:
  it is replaced, and stderr says why. If the process is alive but its
  command line cannot be read, attend refuses and names the lock to remove.
  The lock is removed on exit.

**Follow mode (`--follow`).** The host's root channel pushes a
notification whenever a session's summary changes (`root/sessionSummaryChanged`:
status, title, chats…); a gate opening or clearing changes it. With
`--follow`, attend keeps **one** long-lived connection open for those
notifications (initialize + ping only — READ tier; its clientId carries
the role `attend-follow`), separate from the short connection each read
opens.

- **Wake → decide.** A summary change wakes attend at once with a
  **targeted** composed read of just that session (`sessionAdded`: the
  new session; `sessionRemoved`: a full read). The read feeds the same
  decision path as a poll — same policy, same `decideGate`, same answer
  verb, same records — so the same gates get the same answers. A
  targeted read resolves and ends nothing outside its session.
- **Reconcile.** Notifications are not replayed, so attend does a full
  read at start and again every time the stream comes (back) up.
- **No polling while following.** A quiet stream only beats the
  heartbeat (and runs any read still owed, below).
- **Slow hosts.** One read is bounded at 30 s. At the bound it is cancelled:
  its connection is dropped (the protocol has no other way to say so; a
  host may still finish work it had already begun). What it had read is
  decided, and only what it missed is read next:
  - a session the stream reports is always read by itself at once, also
    right after a failed read, and is retried until it can be read;
  - sessions a full read did not reach follow in reads of up to 32, with
    changes from the stream served in between;
  - a full read that never got the whole listing is tried again after one
    cadence, then two, up to eight. A change of the catalogue meanwhile
    joins that read instead of starting another;
  - a session the host says it no longer has is not retried and fails
    nothing. One that cannot be read otherwise is tried three times, then
    left until it changes.

  Every read takes sessions the listing shows waiting for input first, then
  running ones. Without `--follow` a poll cut short is finished before the
  next one starts.
- **Stream down → alarmed fallback.** The stream is down when its
  connection closes or errors, or when a protocol `ping` (every 5 s) gets
  no answer within 5 s (a half-open socket); a first connect that fails
  or takes over 10 s counts too. Attend then appends `driver_mode_alarm`
  to the gate event file, sets the heartbeat's `driverAlarm`, logs
  `error DRIVER-MODE-FALLBACK …`, polls at once, and keeps polling every
  `cadenceS`. Reconnects back off 1 → 2 → 5 → 10 s. One alarm per outage.
- **Recovery.** When the stream is back, attend appends
  `driver_mode_cleared` (naming when the alarm was raised and how long
  fallback lasted), clears the heartbeat alarm, does a reconcile read,
  and is in follow mode again.
- `gate_opened` lines from a follow run carry `observed_via`
  (`stream` | `reconcile` | `poll`) and, for `stream`, `wake_ts` — when
  the notification that woke the read arrived. Poll-mode lines carry
  neither (unchanged).

Driver-mode events use the gate-event/1 envelope with only the target
set (`sessionUri`, `turnId`, `gateId`, `kind` and the gate-level fields
are `null`) and add `driver`:

```json
{ "v": 1, "ts": "<ISO>", "type": "driver_mode_alarm|driver_mode_cleared",
  "gate": { "target": "<hostScope>", "sessionUri": null, "turnId": null, "gateId": null, "kind": null },
  "command_shape": null, "classification": null, "answerer": null, "wait_ms": null, "how": null,
  "driver": { "mode": "fallback|follow", "previous": "connecting|follow|fallback",
              "alarm": "DRIVER-MODE-FALLBACK|null", "reason": "<why down>|stream up",
              "alarmRaisedAt": "<ISO> (cleared only)", "fallback_ms": 1234 } }
```

A subscriber that validates `type` against the gate types (the
downstream gate router does) skips these lines as unknown; surfacing
the alarm there is the router's own follow-on.

**Named limits.**

- **Follow is opt-in.** Without `--follow` attend polls every `cadenceS`
  seconds, as it always has, and says so (`driverMode: "poll"`; the
  start line prints `input=poll`). The poll is then the input, not a
  degradation, so it raises no alarm.
- **Wake granularity.** Attend wakes on any summary change of a session,
  not only gate changes, and each wake costs one targeted read of that
  session; busy hosts mean more small reads (coalesced per session while
  a read is running).
- **Decided once per run.** A gate is decided once per attend process.
  A restart re-decides open gates (the `answer` canary refuses a gate that
  has already cleared).
- **Default chat only**, as for `sessions`.
- **Allow-once only.** Attend has no per-tool allowlist beyond gate
  kind; a session it covers has every tool confirmation approved.
  Narrow the coverage with exact session entries.
