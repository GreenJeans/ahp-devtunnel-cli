# Changelog

## Unreleased

### Publish + dispose + the refusal class

- **`publish --session <uri> --bundle <dir> [--name] [--off] [--hold <secs>]` (WRITE)**
  — publish a customization bundle (an Open Plugins directory tree)
  into a session via `session/activeClientSet`, closing the gap B28
  proved (no verb existed; the transport allowlist excluded the
  action; a ~200-line hand harness did it instead). This client joins
  the session as an active client carrying the bundle as one plugin
  customization and serves its files to the host over
  `resourceList`/`resourceRead` for the life of the run. The bundle
  descriptor is minimal and local: name (manifest, directory, or
  `--name`), manifest version when declared, and a content nonce
  (sha256 over the file listing + contents — the protocol's own
  change token). No manifest format or set identity: those wait on
  the axes design. Gates, toggle-shaped: a keyed ticket in the new
  `publish` domain over the full envelope (host scope, session,
  bundle URI, name, nonce, target state, hold), the write flag, and
  the session allowlist; canary-checked (unknown session, or this
  exact content already published, refuses — changed content is a
  new nonce and publishes as an update); verified by reading the
  session's customization state back (plugin present, expanded to
  children when the bundle carries discoverable content). A
  publication lives while a client holds it: `--hold <secs>` keeps
  the run connected after verification; without it the run publishes,
  verifies, and exits, and the host reaps the entry on its schedule.
- **`dispose --session <uri> [--force]` (WRITE)** — DELETE a session
  via the `disposeSession` request (a gated request method, not an
  action — archive stays the reversible state flag). Gates: a keyed
  ticket in the new `dispose` domain over the envelope (host scope,
  session, force), the write flag, and the session allowlist.
  Canary: a session with a turn in flight (in progress, or parked on
  input) refuses unless `--force` was ticketed. Verified by reading
  the host's catalogue back — the session gone is the success, never
  the request's ack; still listed at the deadline fails the run.
- **`host-refused` error class** — a host's JSON-RPC error response
  (the request reached the host; the host said no) now classifies
  separately from `host-error` (transport failure) and from absence
  (a read result), with the RPC code carried as `rpcCode` in the
  `--json` error object. From ahpc's taxonomy: refusal is forever,
  offline is transient, the remediation differs.

### Steal round: export, customizations + toggle, --wire, changes, exec

- **`export <session>` (READ)** — the whole session as one document:
  session state (status, provider, config in force, customizations)
  plus every retained chat turn, in order. `--format json` emits the
  structured record (and is the run's one JSON value under `--json`);
  `--format md` (default) renders a human document whose header block
  carries the session URI, the host scope, the export time, and a
  state digest (sha256 of the canonical state portion) for citing in
  findings/DONE docs. `--out <file>` writes instead of printing.
- **`customizations` (READ)** — without `--session`, the host's
  agent-level customization catalogue (containers + children,
  enablement, load state), merged across agents the way the mobile
  picker merges (first agent wins an id collision; a session's rows
  win over the catalogue's by id). With `--session`, that session's
  customization set. Effective enablement is resolved down the tree
  (a child of an off container is off). Human output: one line per
  entry — container/leaf, type, id, on/off, clipped description.
- **`toggle <sessionUri> <customizationId> [--off]` (WRITE — the
  round's only write)** — dispatch `session/customizationToggled` with
  the full replacement enablement array computed from a prior read:
  the protocol replaces ALL prior decisions, so the replacement leads
  with a session-scoped decision and preserves existing
  global/workspace decisions underneath (an existing leading session
  decision flips in place). Gates, archive-shaped: a keyed ticket in
  the new `toggle` domain over the full envelope `{v, command,
  hostScope, sessionUri, customizationId, enabled}` (host-bound by
  construction), the write flag, and the session allowlist — all
  checked before any network I/O; canary refusals for an unknown id or
  an entry already in the target effective state; verified by reading
  the effective state back, and a mismatch fails the run.
  `--dry-run` connects, plans, and mints the ticket.
- **`--wire <file>` (global, all connect paths)** — append every
  protocol frame, both directions, as JSON lines `{at, dir, frame}`.
  Frames are redacted BEFORE anything touches disk: `authenticate`
  params are replaced wholesale, credential-named keys (token,
  authorization, secret, password, api key, …) are scrubbed at any
  depth, Bearer string values are scrubbed, and an unparseable frame
  is recorded as `{unparseable, bytes}` — its bytes never reach the
  file. A test pins that a token never reaches the file in clear.
- **`changes <session> [--file <path>]` (READ)** — list the session's
  changesets (scope, files, per-file state: added/modified/deleted/
  renamed, diff counts, reviewed flag). `--file` prints one file's
  content as the host serves it (after side; before side for a
  deletion; binary reported, not dumped). Review-marking and commit
  are deliberately not exposed; templated (per-turn) changesets are
  listed from the catalogue but not expanded.
- **`exec <text> [--agent <uri>] [--model <id>]`** — one-shot
  question: spawn a session, send one turn, wait for settle, print the
  reply + session URI, then archive the session (the protocol has no
  delete verb — archive is the dispose; the help text says so).
  Composes the spawn-send machinery; the spawn-send ticket covers the
  whole composite (no new ticket domain). A settle timeout fails the
  run and leaves the session unarchived, named in the error.
- **Polish — grouped help (P1):** top-level help groups the verbs
  (Sessions / Turns / Answering / Harness / Hosts) with a catch-all
  "Other" group, so a new verb can never silently vanish from help.
  Per-verb help is unchanged.
- **Polish — `read --full` (P2):** adds the session's config in force
  to the read result — the config value keys set and the config
  schema's keys, as session state reports them. Default `read` output
  is unchanged.
- **Polish — list scanability (P3):** session-listing rows (`sessions`,
  `sessions --blocked`, `state`) gain a status glyph (○ idle, ●
  working, ◑ needs-input, ✖ error, ▣ archived) and `state` ages render
  relatively (45s/12m/3h/2d) instead of raw seconds. No fields removed;
  `--json` shapes untouched.

### Session event surface: `events`, `state`, all-chats gates, `registry-advance`

Session truth comes from the host's own events and state, first-hand. All
of it is READ tier on the host; none of it reads a registry, ledger, board
or run log for liveness.

- **`events`.** A stream of one JSON line per session event on stdout:
  `{ts, session, kind, via, ...}`. Kinds: `snapshot` (already in motion
  at start), `created`, `turn-started`, `turn-completed` (with `outcome`
  and `terminal`, true when no turn is left in flight in any chat of the
  session), `input-needed` / `input-cleared` (aggregated across all chats
  from the host's own `inputNeeded`, naming the chat URI and gate id to
  answer on), `title-changed`, `archived`, `unarchived`, `closed`,
  `error`. Control lines (`session: null`): `stream-up`, `heartbeat`,
  `stream-down`, `gap`. `ts` is when the CLI learned of the change;
  `via` says how (`push` = root notification, `sweep` = the periodic
  catalog re-read, `catch-up` = reconciled after a drop).
- **A dropped stream is loud.** A closed socket or unanswered pings
  (two in a row) print a stderr warning and a `stream-down` line, then
  reconnect with backoff; on return a `gap` line states the window and
  every difference is re-read from the host and emitted as `catch-up`
  events. `heartbeat` lines (default every 30 s) tell a quiet stream from
  a dead consumer. Exit 1 after `--max-down` (default 300 s).
- **Inconclusive reads are not evidence.** A session whose chat will not
  subscribe, or that is missing from one listing page, is never reported
  as turn-completed or closed; the prior state stands and the stream
  warns. `closed` comes from the host's `sessionRemoved` notification.
- **`state`.** A host-only state read: per session, `turnInFlight` /
  `turnsInFlight`, `activity`, `waiting` (host `inputNeeded`, all chats),
  `lastEvent {kind, at, atSource}`, `terminal {archived, closed,
  archivedSource, catalogArchived, disagree}`, plus `counts` computed
  from that read. `--now` keeps only sessions with a turn in flight or
  waiting. A catalog that disagrees with the session channel about
  archived is flagged, not hidden.
- **Gates on every chat.** `gates`, `wait --until gate`, `sessions
  --blocked` and attend now read all of a session's chats (default,
  subagent, tool, side), not only the default chat. Each gate carries its
  `chat` URI; `answer` finds the gate on its own chat and dispatches
  there (`--chat` restricts the lookup if two chats share a gate id).
  `gates --json` gains `chats` and `unreadableChats`; each gate gains
  `chat`.
- **`registry-advance`.** A reference consumer: tails `events` and
  advances build-registry entries by the session URI they carry. Each
  event stamps `motion{}`; a terminal event (`turn-completed` with
  `terminal`, `archived`, `closed`) moves `state` off `running` and sets
  `finished_at` and `closed_by: "event-stream"`. At start and after every
  gap it reconciles still-running entries against the host's state.
- **`state --now` / `--label`.** `--now --json` adds `now {turnsInFlight,
  gates}` (all chats, host-sourced, with last-event age; no seats, since
  the host has none). `--label` finds sessions by their own channel
  title, confirmed by a read.
- **Landing harvest.** `registry-advance` pairs terminal events with the
  entry's expected landing, closes a row on its landing, and raises
  `terminal-without-landing` and `landing-without-close` exceptions to a
  JSONL feed (`--exceptions-file`, `--landing-grace`, `--no-landing`).
- **`spawn` label, `steer`.** `title` in a spawn spec is applied as the
  native session title at spawn. `steer` is a keyed-ticket send addressed
  by session URI or label with a verified receipt.

### Attend: follow mode — the host stream as input, poll as alarmed fallback (B1b)

- **`attend --follow`.** Attend keeps one long-lived root-channel
  connection (READ tier: initialize + ping; clientId role
  `attend-follow`) and treats each `root/sessionSummaryChanged` as a
  wake. Each wake triggers an immediate targeted read of that session,
  which goes through the unchanged decision path. A gate is decided when
  it is raised, not on the next poll: the live demonstration on an
  isolated ahpd 0.17 measured about 0.12 s from gate open to decision.
  Attend does a full reconcile read at start and on every stream
  recovery, and does not poll while the stream is up.
- **Poll only as the alarmed fallback.** When the stream closes, errors,
  stops answering `ping`, or never connects, attend:
  - appends `driver_mode_alarm` to the gate event file;
  - sets the heartbeat's `driverAlarm: "DRIVER-MODE-FALLBACK"`;
  - polls at once, then every `cadenceS`.

  When the stream is back, attend appends `driver_mode_cleared` (with
  `alarmRaisedAt` and `fallback_ms`) and reconciles. An outage raises one
  alarm.
- **Additive record fields.** In follow runs only, `gate_opened` gains
  `observed_via` (`stream|reconcile|poll`) and `wake_ts`. The heartbeat
  gains `driverMode` and `driverAlarm` in every run (poll runs say
  `"poll"`), and `lastCycle.via` in follow runs.
- **Unchanged.** Without `--follow`, attend polls exactly as before and
  its event lines are byte-identical. Policy, classification, the answer
  verb and the payload are unchanged too: the same gates get the same
  answers in every mode.

### Security: `token`-scheme Authorization values fully redact

- The secret scrubber now redacts the `token` authorization scheme
  (`Authorization: token <secret>`) on both scrub surfaces. Before
  this fix the scheme word was consumed as a key/value pair's value
  and the real secret survived in scrubbed output — including gate
  `command_shape` records. Operators on 0.5.4 or earlier who may
  have captured `Authorization: token` headers in scrubbed output
  should treat those values as exposed and rotate them.

### Attend: gate lifecycle events (emission; polling unchanged)

- **Attend now records each gate it sees as events.** It writes them as
  JSONL to `gate-events.jsonl` in the state dir (path override: policy
  key `gateEventFile`, which must stay inside the state dir), using
  schema `gate-event/1` (the `v: 1` field is the schema tag). Each gate gets one
  `gate_opened` when attend first sees it, a `gate_escalated` at the same
  moment when attend's decision is escalate, and a `gate_resolved` when
  it clears. The resolve event's `how`/`answerer` are taken only from
  attend's own reads, and are `unknown` when attend cannot tell. This
  lets a subscriber route an escalation as soon as attend's poll sees it,
  instead of waiting for a person to notice. `gate_opened` is once per
  gate per attend run; subscribers dedupe by gate identity.
- **Turn deaths are now recorded.** A `gate_died` event replaces
  `gate_resolved` when attend escalated a gate, attend saw no answer to
  it, and the gate is gone with its turn over — the session settled, or a
  new turn already running. `gate_died` means "attend saw no answer", not
  "nothing answered it". A `turn_ended` event is written once per turn,
  when the turn is over after all of that turn's gates have closed. It carries the turn's gate history and any activity seen
  after the last gate, so a router can tell "answered but the turn never
  continued" apart from a turn that carried on.
- Dry-run events carry `"dry_run": true`; the heartbeat and the attend
  result name the gate event file (`gateEventFile`).
- The event file is confined: each append refuses a symlink, a file
  outside the state dir, a file not owned by attend's user, or a
  group/other-writable file. `command_shape` is redacted by a
  command-line scrubber (secret-named flags with spaced values and URI
  userinfo included); its boundary is documented in docs/details.md.
- Answering is unchanged: same policy, same ticketed `answer` path, same
  payload. Emission is append-only and failure-isolated. A failed append
  is logged to the action log and never blocks an answer. The 20 s poll
  stays: gate discovery is still poll-based. Consuming the host's follow
  stream (with an alarmed fallback when it degrades to polling) is a
  separate follow-on.

### Lane core pin: xdev-core 0.2.0 (single emission path)

- **`xdev-core.pin` now binds xdev-core 0.2.0** (interface `xdev-core/1`,
  unchanged; digest `757b7211…8f8f`). The lane core now sends every
  lane-file write through one gated append, which re-checks the charter gate
  on every call. That covers entries, checkpoints and the Registrar's
  rule-of-two records, so a checkpoint or a record is refused after a
  charter exit or a revocation, exactly as an entry is. Three core files
  changed (the interface module, the lane module, the rule-of-two module).
  A 0.1.0 core now refuses with `core-hash-mismatch`. Install the 0.2.0
  core with the core's own install target.
- **Registrar contract note:** the rule-of-two book writes its settlement
  and refused-expired records only when it is given the own lane's charter
  gate. Without one it writes none, failing closed. The test fixture
  Registrar now hands its book the gate it already serves through
  `gate-read`.

### Build registration: host class is declared, never guessed from a name

- **A build's host class now comes from a declaration, not from the
  host label's spelling.** Registration used to class a host mac when
  its label was exactly `mac` or ended in `-mac` and linux otherwise,
  so a Mac daemon labelled e.g. `mac-spike` classed as linux and its
  `/Users/…` build artifacts were refused as unobservable. A target
  policy entry can now declare its host —
  `"host": {"label": "mac-spike", "class": "mac"}` — and that declared
  label → class mapping is what the artifact-family check uses.
- **With a target policy in force, a build-carrying `spawn` /
  `spawn-send` to a tunnel or non-loopback target with no declared
  host fails with a `usage` error** naming the remedy, instead of
  stamping this machine's hostname onto a remote daemon. A spec's
  `build.ahpdHost` still overrides the label, but under a policy its
  class must be declared for that label. Bare policy entries (no
  `host`) stay valid for every other command, and a spawn without a
  build block is unchanged.
- **A loopback direct target classes by the local OS** (macOS →
  mac-class, anything else linux): the daemon is on this machine, so
  the label's spelling no longer decides. A host declared for the
  loopback target in the policy still wins.
- **Registration preflight now runs before any ticket is consumed.**
  A registry-name or host-class refusal used to burn the run's
  single-use tickets; it now leaves both the primary and the
  host-bound confirm ticket unconsumed, in both `spawn` and
  `spawn-send`, for tunnel and direct targets alike.
- Smaller fixes in the same round: an empty `build.label` falls back
  to the build name on the record (instead of stamping an empty
  label), and a `build.doneCondition` that is a case-variant of the
  unconditioned literal (`None`, `NONE`, …) is refused at parse time
  instead of being stored as a condition no watcher can satisfy.

### Health and error-handling fixes

- **An invalid rig URL no longer reads as a usage exit.** The health
  help and the health section below called a `ws://` rig naming a host
  name "rejected as a usage-rule error"; with no target policy in
  force the entry is only reported on its own line and the run's exit
  status is unchanged. The wording now says so in both places.
- **The "creates nothing" claim for `health` is qualified** (health
  section below): health creates no state directory, but in an
  existing one an envelope refusal may append to `.action-log.jsonl`,
  and the tunnel sweep's token refresh may persist to an existing
  `.tokens.json`.
- **`health`'s refusal logging no longer creates the state
  directory.** Its action-log attempt now resolves the directory
  without creating it. On a machine with no state directory a refusal
  keeps its class and exit; the failed log append surfaces as the
  loud ACTION LOG WRITE FAILED warning instead of a directory created
  just to hold the log line.
- **An unreadable `--token-file` is a `usage` error on every path.**
  Only health mapped read failures outside the not-there family
  (permissions, symlink loops, and the like) to `usage`; the direct
  and bind-token paths let the raw filesystem error escape, where it
  classified as `host-error`. Every path now refuses with `usage`
  naming the file.
- **`enrich` parses `--sessions-file` before resolving the host**, so
  a malformed sessions file is a usage error ahead of any token load
  or host work, not discovered after it.

### Attend: transient refusals retry; stale ticket regimes surface

- **A `gate-disabled` answer refusal no longer ends attend's interest
  in a gate.** Attend decided each gate once per run and treated every
  non-ok answer as final, including the refusal that means "another
  process holds the shared `.write-enabled` flag right now" — a manual
  send or archive-confirm in the same state dir. One such collision
  left a gate pending for over an hour until it was answered by hand.
  That refusal class is now a deferral: the attempt is logged as
  `deferred` (never as an escalation), the gate is un-decided, and a
  later cycle retries it while it still pends. The gate's own lifetime
  bounds the retries; every other refusal keeps the decide-once,
  escalate-on-failure behaviour.
- **The heartbeat and the start line carry the CLI version**, and the
  heartbeat gains an `alert` field.
- **A streak of three consecutive `sha-mismatch` answer refusals is
  named `STALE-TICKET-REGIME`**: logged once per episode and carried
  in the heartbeat's `alert` field until an answer lands differently.
  Consecutive mismatches mean attend's derived tickets no longer
  verify under the answer verb's regime (the ticket secret rotated,
  or the state dirs diverged) — a condition no per-gate escalation
  could distinguish from ordinary failures.
- Smaller fixes in the same round: consumed-ticket records are pruned
  only past the ticket TTL plus the future-skew allowance (a record
  inside the margin can still belong to a verifiable ticket); the
  write-gate EEXIST refusal now names the `.write-sessions` cleanup a
  stale flag needs alongside it; spawn / spawn-send (and send) recheck
  the host-bound confirm's consumed status immediately before burning
  the primary ticket, so a confirm spent since its verification
  refuses the run with neither ticket burned; a corrupt token-binding
  sidecar's refusal now names its remedy (remove the file, then
  re-bind with `bind-token`).

### Hardening batch

- **Write-gate flag creation is exclusive, and cleanup is ownership-checked.**
  `withWriteFlag` / `withWriteGateFiles` used to check `existsSync` and then
  write `.write-enabled` non-exclusively: two processes could both observe
  "no flag", both create it, and either's cleanup could remove the other's
  gate. The flag is now created with O_EXCL and carries a random owner
  token; a process removes the flag only when the content still matches its
  token, so a later send's gate survives an earlier send's cleanup.
- **The read-only latch can no longer be bypassed by state-dir selection,
  and is re-checked at dispatch time.** An unpinned run now honours a
  `.read-only` latch in the legacy package root as well as in the resolved
  state dir — the same scoping as the `.disconnected` kill switch (a pinned
  `AHP_DEVTUNNEL_HOME` dir stays self-contained). `ActionAttempt.intent()`
  (and `dispatchAgain()`) re-read the latch immediately before the first
  write frame, so a latch dropped after the front-door check still refuses
  the mutation before anything is dispatched.
- **Gate inspection escapes host-supplied text.** `gates` output rendered
  tool names, invocation messages, and string tool inputs raw: terminal
  control sequences and embedded newlines could inject into the operator's
  terminal or forge gate lines. All raw interpolations in the human render
  now pass through an escaper that turns control characters into visible
  escapes (`\e`, `\n`, `\xHH`, …). JSON output was already escape-safe.
- **`health`'s rig token is host-binding-checked per rig.** The
  direct-mode binding below bound `--token-file` tokens to a host
  origin on the `--url` path, but `health` resolved its rig token on
  a separate path and sent it to every rig. A token file is now
  checked against each rig before that rig is probed (bound elsewhere,
  or unbound and non-loopback → a per-rig error, no socket opened;
  a corrupt binding sidecar refuses the whole run). This is the one
  account of rig-token coverage: the binding applies to `health`
  exactly as it does to `--url` runs.
  `--allow-host-mismatch` overrides per run and is recorded in the action
  log, as on the `--url` path; it requires `--token-file`.
- The audit log's fail-closed-under-policy behaviour (a failed intent
  write refuses the mutation before dispatch) was verified against the
  existing end-to-end coverage; no change was needed.

### Tickets are keyed, fully bound, single-use, and expiring

**Breaking change (every ticketed mutation: `send`, `prompt`, `answer`,
`archive`, `spawn`, `spawn-send`, and the host-bound `--confirm-sha256`)**

- **Tickets are now HMACs, not hashes.** Before, a ticket was an unkeyed
  sha256 of the payload — anyone who could invoke the CLI could compute
  one, so the ticket only proved the payload had not changed since it
  was approved. A ticket is now
  `v1.<issuedAtMs>.<nonce>.<hmac-sha256>` over the same canonical
  payload, keyed by a per-install secret (`.ticket-secret` in the state
  dir, mode 0600, generated on first use). **A bare 64-hex ticket is
  refused as an unkeyed legacy ticket — there is no legacy fallback.**
  Mint a fresh ticket with the command's `--dry-run`; every dry-run now
  mints (and `send`'s dry-run plans the send first, so the ticket covers
  the resolved plan).
- **`send`'s ticket covers the full envelope**: host scope, session,
  text hash, attachments (label + content hash), mode, the resolved
  agent (uri + model pin), the model selection, and the turn a
  stop-and-send cancels. Before, it covered the text only. The ticket is
  verified against the live run's own plan after the read-only canary
  and before any dispatch; a refusal dispatches nothing and restores the
  gate files.
- **Tickets are single-use and expire after 15 minutes.** A verified
  live ticket is consumed (its digest is recorded as a per-digest file
  under `consumed/` in the state dir, created exclusively so two
  concurrent processes cannot both consume it) and can never verify
  again; replay refuses with `sha-mismatch`. Dry-runs verify a supplied
  ticket without consuming it — and verification never creates the
  ticket secret as a side effect.
- **Rotation**: delete `.ticket-secret` — the next mint generates a
  fresh secret and every outstanding ticket (at most 15 minutes old)
  stops verifying. A malformed secret file fails closed with the remedy
  rather than silently re-keying.
- The flag names are unchanged (`--ticket-sha256`, `--confirm-sha256`);
  only the value's shape changed. `--attach-sha256` is unchanged (a
  file-integrity check, not a ticket; the send envelope binds the
  resulting hash).

### Direct mode: token files are bound to a host origin

**Breaking change (direct mode, `--token-file` only)**

- **A token file can be bound to one host origin** with the new
  `bind-token` command, which writes `<token-file>.binding` (mode 0600)
  holding the normalized origin (`scheme://host:port`) of `--url`. No
  connection is made. Re-binding to a different origin requires
  `--allow-host-mismatch`.
- **A bound token file refuses any other origin.** A direct use whose
  `--url` origin differs from the binding aborts with a `usage` error
  before any socket opens.
- **An unbound token file now only reaches loopback.** Without a
  binding, a token file's token is sent only to a loopback IP literal
  (127.0.0.0/8, ::1 — host *names*, including `localhost`, do not
  count); a non-loopback target refuses and names the `bind-token`
  step. Before, an unbound token file could be sent to any `--url`
  target the invocation named.
- **`--allow-host-mismatch`** (accepted on every `--url` command)
  overrides either refusal for one run. Every override use is recorded
  in the action log (`params.allowHostMismatch`), and a mutating run's
  own log lines also carry `params.tokenBinding`.
- Env tokens (`AHP_DEVTUNNEL_TOKEN`) have no file and are unchanged.
  `health`'s rig token resolves on a separate path; it is covered by
  the same binding, checked per rig — see the hardening batch above.

### `health`: scoped, authenticated, with a state-directory roll-up

**Breaking changes**

- **Direct-WebSocket rigs now follow the `--url` rules and authenticate.**
  Before, each `AHP_HEALTH_RIGS` entry was opened as a bare WebSocket with
  no `Authorization` header and no URL validation. Now:
  - a `ws://` rig URL that names a host name (not an IP literal) fails
    the `--url` rules: `wss://` is required for host names, `ws://` only
    to loopback/private IP literals; userinfo, a query string, or a
    fragment is likewise not accepted. With no policy in force the entry
    is reported as `<invalid-url>` on its own line (its text is never
    echoed) and the run's exit status is unchanged; under a target
    policy it refuses the whole run (`not-allowlisted`);
  - with no token configured, a rig that is not a loopback IP literal
    (`127.0.0.0/8`, `::1`) is reported as an error on its line and no
    socket is opened — only loopback literals are probed unauthenticated.
- **One token goes to every rig.** When `--token-file` or
  `AHP_DEVTUNNEL_TOKEN` is set, that one token is sent as
  `Authorization: Bearer` to **every** rig probed — subject to the
  host binding: a token file is checked against each rig first (see
  the hardening batch above), so a rig the token is not bound to gets
  an error, not the token. With no target policy
  in force that is every `AHP_HEALTH_RIGS` host — list only hosts that
  should receive it. A configured token that is empty, malformed, or
  unreadable is now a `usage` error before any connection (never a quiet
  fall back to unauthenticated).
- **Under a target policy `health` runs instead of refusing.** It probes
  only the policy's targets — its tunnels and, as rigs, its urls
  (`AHP_HEALTH_RIGS` may name a subset of those urls; any other entry
  refuses the run). An empty policy (`{"targets": []}`) prints the
  roll-up only and exits 0.
- **Output gains a leading roll-up.** Human output starts with the
  state-directory lines (`state`, `policy`, `latch`, `switch`, `log`)
  before the host table; `--json` gains `stateDir` and `tunnelSweep`, rigs
  gain `auth` (`"bearer"` / `"none"`), hosts may be `not-found` (a policy
  selector with no matching tunnel), and whole-run errors carry
  `stateDir`. While disconnected, human-mode `health` now prints the
  roll-up on stdout before the error.

**Added**

- `health --rigs-only`: skip the tunnel sweep entirely — no sign-in read,
  no token refresh, no Dev Tunnels call.
- `health --token-file <path>`: the rig token (else `AHP_DEVTUNNEL_TOKEN`).
- The state-directory roll-up: resolved directory and source, target
  policy state with tunnel/url counts (never the targets), the
  `.read-only` latch, the kill switch and which flag holds it, and a
  bounded action-log summary (last 20 distinct attempts by result and
  certainty, from at most the last 64 KiB; a symlinked log is not
  followed). `health` creates no state directory: in an existing state
  directory an envelope refusal may append to `.action-log.jsonl`, and
  the tunnel sweep's token refresh may persist to an existing
  `.tokens.json`; on a machine with no state directory it creates
  nothing.

**Fixed**

- The tunnel sweep listed the account's tunnels once per online host on
  top of the first listing; it now makes exactly one list call.
- Rig probes are bounded as a sweep: probed concurrently, each with a
  5 s limit covering open and initialize.
