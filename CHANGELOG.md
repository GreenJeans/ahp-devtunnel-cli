# Changelog

## Unreleased

### `attend`: a slow host is still watched, and a stale lock no longer blocks

- **A failed read no longer blinds `attend --follow`.** After any failed
  read the next one was always another full read, so on a host too slow to
  be read in full inside the 30 s bound attend looped on full reads and saw
  no gate at all. A changed session is now read by itself at once, whatever
  became of the read before it. A full read that failed is tried again later,
  backing off, and events cannot each start another one.
- **A read that hits its bound is cancelled**, not abandoned: its connection
  is dropped, so reads no longer pile up on a slow host. The bounds
  themselves are unchanged.
- **Partial results are used.** What a cancelled read got to is decided;
  the sessions it missed are read next, in short reads that let changes in
  between. Sessions listed as waiting for input are read first.
- **`READ-FAILING`** on the heartbeat (`alert`, `readAlarm`) and the log
  after three failed cycles in a row, or three full reads in a row that never
  got through the host's listing. The heartbeat also gains `failedInARow` and
  `lastCycle.unread`.
- **The lock checks who holds it.** A lock is honored only while its pid is
  alive and is an attend for the same target. A dead pid, or one since
  reused by another process, no longer stops attend from starting. The
  heartbeat-path check follows the same rule.

### Reads are no longer all-or-nothing

- **`sessions` and `state`** keep what they read when the connection is lost
  part-way, or the host's listing stops half-way: unread sessions say so in
  `readError`, and `enumeration.limit` / `listError` say the listing is
  partial. A partial listing is never recorded as the host's catalogue.
- **`sessions` rows report `unreadableChats`** when a chat of a session could
  not be read. Such a session used to look as if it had no gate there.

### Spawn specs: a folder can no longer be dropped silently

- **Unknown top-level spec keys are refused.** `cwd`, a singular
  `workingDirectory` or any typo used to vanish, and the session started
  without its folder. The `usage` error names the keys and lists the
  accepted set. It applies wherever a spec is parsed: `spawn`,
  `spawn-send`, `exec`, `resolve` and `serve-mcp`'s `new_session` /
  `spawn_preflight`.
- **The folders are read back after the create.** `spawn`, `spawn-send`
  and `new_session` fail with `host-error` when the new session's record
  does not carry the spec's `workingDirectories`. The error names the
  created session so it can be archived; no chat or first turn is sent.

### Held rows: an empty listing no longer hides missing sessions

- **`state`, `sessions` and the `serve-mcp` `list_sessions` tool report
  `heldRows`** when the host lists nothing, or its listing fails, and this
  client saw sessions there that it did not close. A host that silently
  lost its catalogue answers with a clean zero, the same as a host with no
  sessions; the held rows name what was there before.
- Each good listing is recorded per host in `.previously-seen.json` in the
  state dir; the spawn ledger, action log and serve-mcp lifecycle file add
  sessions seen since. Sessions this client disposed or archived are never
  held. A genuinely empty host reports no `heldRows`.
- `state` and `list_sessions` add a `heldRows` count to `counts`. Exit
  codes are unchanged.
- The action log's `archive` lines now carry `params.archived`, so an
  `--unarchive` can be told from an archive.

### `resume`: run a failed turn again

- **`resume --session <uri>`** dispatches `chat/turnResume` for a
  session's failed turn. A turn that ended in a resumable error (a
  provider limit) holds every message queued behind it, and sending
  another never moves the queue; until now nothing here could.
- The failed turn is read from chat state, never passed in. `--dry-run`
  mints a keyed ticket in a new `resume` domain over the host scope,
  session and exact turn id; the live run consumes it with
  `--ticket-sha256`, under `answer`'s gates.
- Verified by the host's echo of the dispatch: the turn was reopened, not
  that it ended well.

### `serve-mcp`: a message that was never sent no longer reports UNKNOWN

- **`send_turn` reports `outcome: "NOT-SENT"`** when `stop-and-send`
  could not clear the running turn, so the message was never dispatched.
  It used to report `timeout` / outcome UNKNOWN. The error names the
  reason and carries the `dispatch` record; its class is `not-sent`.
- **A refused cancel is NOT-SENT too.** The class stays `host-refused`,
  but the message now says the host refused the cancel, not the send; the
  turn id moves from `turn` to `dispatch.turnId`.
- UNKNOWN is unchanged for a message that was dispatched and not read
  back: do not resend until a read-back shows it absent.

### Known issue: `publish_bundle` can lose its hold on a host error

`publish_bundle` promises to hold a bundle until unpublish or server
exit, but the bundle is served on the connection a `host-error` can
retire; nothing republishes it, so a held bundle can silently stop
being served. Not yet reproduced deterministically. Until it is fixed,
re-publish after any host error if the hold matters.

### `serve-mcp`: a delivered send no longer reports UNKNOWN

- **The lifecycle poll can no longer cut off a send's verify.** Both use
  one connection, where an unsubscribe ends every reader of the channel,
  so a poll finishing mid-verify made a delivered `send_turn` or
  `queue_turn` (any mode) report `timeout` / outcome UNKNOWN. Each tool
  call and each poll now holds its own subscription lease
  (`src/mcp/subscriptions.ts`); the host is told to unsubscribe when the
  last one lets go. The gate guard's last look before a send had the same
  exposure and is covered too.
- **Another call's failure can no longer cut it off either.** A tool call
  failing with `host-error` (a read of a session the host does not have
  is enough) closed the host connection under every other call on it: a
  send mid-verify reported UNKNOWN, a `stop-and-send` could cancel the
  running turn and never send its message, and a `send_turn` waiting on
  its turn sat until its timeout. The next call still reconnects, but the
  failed call's connection now closes only once the calls already on it
  have settled. A retired connection can therefore stay open as long as
  its longest in-flight call — up to `send_turn`'s 900-second default —
  and the host sees two clients until it drains; the close is no longer
  awaited.
- **`gateStateUnknown`.** After `--abort-gate`, a gate on a chat that
  cannot be read back is logged as `gateStateUnknown` (`--json`:
  `gatesStateUnknown`) instead of `gateStillOpen` / `gatesStillOpen`.

### Gate guard follow-on: ticket binding, unreadable chats, timeout class

- **`--abort-gate` is part of the ticket** for `send`, `steer` and
  `prompt`. A ticket minted without it is refused when the flag is given,
  and the reverse; neither spends the ticket. Steer and stop-and-send
  tickets minted by `send`/`steer` before this change no longer verify
  (re-mint). Queue and immediate tickets are unchanged.
- **An unreadable chat refuses**. Steer and stop-and-send used to
  warn and proceed when a chat of the session could not be read and the
  host listed no gate on it. They now refuse with `gate-open`, naming the
  chat in `unreadableChats`; `--abort-gate` proceeds, and the log records
  the chat with `abortGate: "none seen"`.
- **A steer that aborted its gate no longer reports `timeout`.** With
  `abortedGate` on record the send succeeds as `settledBy:
  "aborted-gate"`, certainty `reported`. A gate another client answered
  in the meantime is now logged as `gateAnswered`, not `abortedGate`, and
  does not count.
- **Result confirmations are guarded**. A tool result awaiting
  confirmation now refuses a guarded send like any other gate. Only the
  guard sees them; `gates`, `answer` and `attend` are unchanged.

### A competing cancel no longer settles a lost steer

- **`abortedGate` now needs evidence that this send closed the gate.** Any
  gate that vanished unanswered used to count, so another client cancelling
  the turn, or starting one over it, could turn a lost `--abort-gate` steer into `settledBy:
  "aborted-gate"`. Without evidence the gate is logged as
  `gateClosedUnattributed` (`--json`: `gatesClosedUnattributed`, with a
  `cause`) and the outcome stays `timeout` / UNKNOWN. This includes gates
  on other chats of the session, where the cause cannot be seen.

### Gate guard: a send that would abort an open gate is refused

- **`prompt`/`send`/`steer` in `--mode steer` or `stop-and-send`**
  refuse (`gate-open`) while any chat of the session holds an open
  gate. The refusal names the gate, spends no ticket, dispatches
  nothing, and is logged with `refusedGate`. Dry-run still mints and
  shows the gate. `planPrompt` applies the guard by default, so
  `exec`, `spawn-send` and `serve-mcp` are covered too.
- **`--abort-gate`** proceeds. The action log names the gate on the
  intent line (`abortGate`) and what became of it on the outcome line
  (`abortedGate` / `gateStillOpen`). A usage error in any other mode;
  `serve-mcp` has no equivalent.
- **`immediate`** already refused over a running turn; with a gate open
  the refusal is now `gate-open` and names it. **`queue`** (the `steer`
  verb's default) is unchanged.
- **`prompt`** in a guarded mode consumes its ticket after the plan
  instead of before it, so a gate refusal leaves it unspent.

### Envelope mint on a fresh state directory

- **`envelope mint` creates the state directory when it does not exist
  yet.** Minting into a brand-new state home used to fail with ENOENT on
  the ticket secret; the mint path now creates the directory (0700)
  before writing the secret (0600), like every other mint command.

### Attend read bounds

- **The attend cycle's read path is bounded at every layer.** One
  channel whose subscribe a wedged host never answered could stall
  the loop's read forever — the loop stopped heartbeating while its
  follow stream kept pinging on a separate connection. Subscribes
  now time out at 10s (landing on the existing no-snapshot /
  unreadable paths), and one cycle's whole read is bounded at 30s:
  on expiry the cycle takes the ordinary failed-cycle path and the
  loop keeps beating. The answer dispatch was already bounded
  (120s) and is unchanged.

### MCP server over stdio: `serve-mcp`

- **`serve-mcp --seat <seat> (--tunnel <id>|--url <ws> | --hosts-file <json>)`**
  — the CLI as an MCP server over stdio (hand-rolled JSON-RPC core,
  no SDK dependency; stdout is MCP only, diagnostics to stderr).
  One held host connection per configured host, built through the
  existing direct/tunnel connection path; hosts-file entries carry
  `tokenFile` paths, never token values. 33 tools: 14 READ (free),
  7 INTERACT and 12 MANAGE/SPAWN/files-write (ticketed).
- **No mint operation, structurally.** No tool mints or dry-runs;
  every write requires a presented pre-minted per-action ticket
  (existing CLI ticket domains/preimages, so operator `--dry-run`
  tickets verify here; host-bound `confirmTicket` under target
  policy). Missing/wrong-action tickets refuse before dispatch and
  burn nothing; presented tickets are logged only as sha256 digests.
  A structural test scans `src/mcp/**` for mint imports/calls.
- **Seat attribution.** `--seat` is server-start configuration; every
  action-log line (reads, refusals, intent/outcome pairs) carries
  `seat` + per-process `server` id.
- **Lifecycle emission.** Server-spawned (and driven) sessions emit
  `created` / `turn-started` / `turn-completed` / `input-needed` /
  `disposed` events to `.mcp-lifecycle.jsonl` (configurable via
  `--lifecycle-file`), runner-of-record stamped.
- **Never exposed:** tool-call confirmations (`answer_question`
  refuses tool-confirmation payloads/gates), changeset operations,
  automation writes, terminals, `root/configChanged`, `set_title`.
  `send_turn` blocks with progress; timeout leaves the turn running;
  caller cancellation stops the turn that call started (the one
  ticketless write, action-logged as `mcp:send_turn:cancel-on-abort`).
- **Gate discipline.** The server never raises gate files: writes
  require pre-existing `.write-enabled`, session writes require the
  `.write-sessions` allowlist, re-read per call; dispatch opens an
  exact channel/URI capability window per call. `publish_bundle`
  holds for the server lifetime (`holdSeconds: 0` = until unpublish
  or exit, diverging from one-shot publish by necessity).
- **`cancel` CLI verb** — cancel a session's active turn by id,
  ticketed in a new `cancel` domain; dry-run may omit `--turn` and
  mints against the active turn. `cancel_turn` is its MCP twin.
- Tool schemas carry no fleet-internal vocabulary (checked against
  the tool table in tests).

### Standing envelopes for `serve-mcp`: `envelope`

- **`envelope mint|show|revoke`** — the operator-side issuer for
  standing envelopes: a signed mandate in the state dir
  (`envelopes/<id>.json`, HMAC over the canonical contents, keyed
  by the per-install ticket secret) binding one seat, one host, a
  covered-action set, a budget (default 200), and an expiry
  (default 24h). Mint IS the approval act (no `--dry-run`); the
  MCP server only checks and spends — the no-mint structural
  property is unchanged.
- **Covered classes (ruled):** the seven INTERACT tools,
  `archive_session`, `publish_bundle`, `toggle_customization`,
  `reorder_queue`, and the files constructive four
  (`files_write|mkdir|move|copy`), the files actions additionally
  bound by the envelope's URI allowlist (an entry covers itself
  and everything under it at a `/` boundary; move/copy check both
  ends). `new_session`, `dispose_session`, `dispose_chat`, and
  `files_delete` are never enveloped: minting one that names them
  refuses, and presenting an envelope to them refuses by name.
- **Enveloped calls** present `envelope: <id>` instead of a ticket
  (both together refuse). Admission checks — binding, seat, host,
  revoked, expired, action covered, URI allowlist, budget — run at
  the present point inside the write lock; the spend is recorded
  only after the dispatch settles verified, as one claim file per
  spend under `envelopes/<id>.spends/`, so the countdown survives
  restarts and a host refusal burns nothing. One active envelope
  per (seat, host) per server process; a second refuses
  (`envelope-binding`) until the first expires or is revoked.
  Refusals carry their own classes: `envelope-expired`,
  `envelope-exhausted`, `envelope-revoked`, `envelope-forged`,
  `envelope-not-found`, `envelope-seat-mismatch`,
  `envelope-host-mismatch`, `envelope-action-not-covered`,
  `envelope-uri-not-allowed`. There is no ticketless fallback;
  the per-action ticket path is unchanged. `confirmTicket` does
  not apply under an envelope (the mandate is the host-bound
  authorization).
- **Attribution:** enveloped action-log lines carry the envelope
  id (a reference, not a secret) plus the action and target;
  enveloped `publish_bundle` lines also carry the bundle's sha256
  content nonce. Gate files (`.write-enabled`, `.write-sessions`)
  still apply to enveloped calls, and `answer_question` still
  refuses tool-confirmation payloads under an envelope — before
  admission, spending nothing.

### The file channel: `files`

- **`files list|resolve|read|watch` (READ)** — host-side resources
  by URI over `resourceList` / `resourceResolve` / `resourceRead` /
  `createResourceWatch`. List entries carry derived hand-back-able
  URIs (root parents keep `//`; names percent-encode); resolve
  reports kind/size/mtime/etag (absent is a read result, a `-32009`
  is not); read returns exact bytes with sha256 (`--out` writes the
  file; decoding follows the result's encoding, which the host
  chooses); watch waits for one `resourceWatch/changed` batch and
  verifies it by resolving each changed URI. A scheme the host
  does not serve refuses as `host-refused`, never as an empty
  directory.
- **`files write|mkdir|move|copy|delete` (WRITE)** — one `files`
  ticket domain; the operation and every conditional
  (`createOnly`, `ifMatch`, `failIfExists`, `recursive`) are inside
  the envelope, so operations and guards are non-substitutable.
  Canary-checked (kind mismatches, stale etags, existing
  destinations under `--fail-if-exists` each refuse by name) and
  verified by readback (write: resolve + read sha256 equals the
  envelope's). Write content rides in `--from-file`, never argv,
  never printed. Delete's dry-run names the actual contents
  (direct-entry count + names); recursive removal of a non-empty
  directory requires `--recursive` in the ticket, never implied.
- **URI-targeted write gate.** Resource requests carry the
  constant `ahp-root://` channel, so the capability gate learned
  exact-URI targets: a resource write frame is admitted only with
  the write flag and every target URI (both `source` and
  `destination` for move/copy) in the gate's allowlist. A test
  proves a same-channel/different-URI frame is refused at the
  transport, before bytes reach the socket.
- **No `resourceRequest` verb, decided on the record.** On the reference host it
  grants nothing (logs and returns `{}` for non-client schemes;
  its `-32009`s never carry an unlock payload), so shipping it
  would be theatre that looks like an unlock — and a silent
  refusal→grant→retry loop is what the gate discipline exists to
  prevent. The method is absent from every capability set. Host
  `-32009` refusals (scheme grants, `fileAccess: controlled`)
  surface as `host-refused` with the reason, never retried around.
- Conformance lane gained files legs (list/write/read/watch/
  delete against the demo host's served directory, no model).

### Pre-flight, automations read half, dispose-chat, reorder, VS Code publish interop

- **`resolve` (READ) and `spawn --check`: spawn pre-flight via
  `resolveSessionConfig`.** `resolve` renders the effective session
  configuration a host computes for a spec — per-property rows with
  provenance (`spec` / `host-default` / `schema-default` /
  `unresolved`), the provider line first, and a spec key the host's
  schema does not know named as unknown instead of silently dropped.
  When the spec names no provider, the render says so in terms: the
  provider is a HOST DEFAULT, inherited at create time (the Dec-18
  inheritance case). `resolve --property <key> --query <text>` lists
  `sessionConfigCompletions` for one property. `spawn --check` runs
  the same resolution and stops: no ticket is minted, verified, or
  consumed, and nothing is created. Posture fence, unchanged:
  pre-flight informs the ticket; the ticket hash and the host's
  create-time decision remain the authority.
- **`automations list|triggers|runs` (READ)** — the read half of the
  automations surface: trigger definitions
  (`listAutomationTriggerDefinitions`), the automation catalogue
  (root subscription + `automationReducer`), and run history
  (`fetchAutomationRuns` — an empty ack; the page lands as
  `automation/set` state and is read from the tracker). No automation
  writes exist in this build; `runAutomation` stays refused at the
  capability layer.
- **`dispose-chat --session <uri> [--chat <uri>] [--force]` (WRITE)**
  — dispose one chat of a session via `disposeChat`, with dispose's
  ticket discipline (new `dispose-chat` domain). The canary resolves
  the exact chat (default chat when `--chat` is omitted), refuses a
  chat the session does not hold, and refuses a chat with a turn in
  flight unless the ticket was minted with `--force`; verified by
  reading the chat back out of the session's chat list. Host fact:
  a session's DEFAULT chat cannot be disposed this way — hosts
  answer the dispatch and change nothing (verified live against the
  demo host; the VS Code reference host behaves the same), so the
  live-verified target is a non-default chat.
- **`reorder --session <uri> --order <pending-id,…>` (WRITE)** —
  reorder a chat's queued messages via
  `chat/queuedMessagesReordered`. The canary demands an exact
  permutation of the live queue: unknown, missing, or duplicated ids
  and a no-op order each refuse by name before anything is minted.
  Keyed ticket in the new `reorder` domain over the full target
  order; verified by reading the queue order back.
- **Negotiation breadth.** The `initialize` offer is now the pinned
  list `[1.1.0, 1.0.0, 0.10.0, 0.9.0, 0.8.0, 0.7.0]` — the library's
  current version first, then the reference client's (ahpc) list in
  its order — so older hosts still find a version they speak. A unit
  test pins the exact list.
- **Wait convergence (F1).** `waitForSessionStatus` re-subscribes on
  a refresh interval (default 1s): hosts whose action stream goes
  quiet settle waits from fresh snapshot read-back instead of timing
  out against stale state. Verified live against both the demo host
  and the reference host.
- **`agents` read-back (F2).** The root catalogue's `activeSessions`
  is not one shape: the SDK host announces a COUNT, other hosts an
  array or an id-keyed object. All three are read; when the root
  yields no session the verb falls back to the newest listed session,
  then to this CLI's own spawn ledger for the host, before refusing.
- **Host-gone presentation (F3).** A session the host has disposed
  (state lifecycle `disposed`, or the session channel refuses with
  "No agent for session") renders as `host-gone` in `sessions` rows,
  is counted in the head line, and is excluded by `--blocked` — a
  reaped provisional is no longer indistinguishable from a stuck one.
- **Gate-park surfacing (F4).** `spawn-send` names a parked turn the
  moment it parks — status plus the pending gates (kind:id) — again
  when the gate set changes, and again when it clears; the JSON head
  carries `parked` while parked and `settled.parked` at exit. No more
  silent waits indistinguishable from a hung host.
- **Watch accounting (F5).** `watch` counts envelopes RECEIVED
  separately from events EMITTED (post-filter); the end line and the
  timeout error carry both, so a quiet stream and a filtered stream
  no longer look alike.
- **Publish interop with the VS Code host (item 14).** Two defects,
  both ours, diagnosed from a live wire capture against a standalone
  VS Code agent host: (1) the bundle resource handlers did not
  implement `resourceResolve` — the first request that host sends —
  so its sync died with `-32601` before any list/read; the handler
  now stats the bundle (canonical URI, type, size, mtime, file etag;
  `NotFound` -32008 outside the bundle or missing). (2) The VS Code
  host's plugin entries carry no `id` — they are keyed by `uri` —
  and `flattenCustomizations` dropped id-less entries, so publish's
  read-back reported failure for a sync the host had completed;
  flattening now falls back to the entry's `uri` as its identity.
  Live proof: a marker bundle published to a standalone VS Code host
  verifies (`pluginId` = the bundle URI, skill expanded as a child).
  Noted, not fixed here: that host also sends `ping` requests the
  client package leaves unanswered (-32601); hosts tolerate it.
- **Direct-mode token forms (items 12–13).** A direct `--url` may
  carry a lone `?tkn=<token>` query — the form standalone hosts print
  in their banner — as the connection's credential: it is used for
  that connection only, never sent as a Bearer header alongside
  (that host refuses Bearer with 403), and never appears in the
  target label, listings, or `--wire` output; any other query is
  still refused. Tokenless direct mode is a DECISION, recorded:
  allowed only as the explicit `--no-token` flag, never as the
  silent result of a missing token (an absent token is far more
  often an operator error than intent, and a token-requiring loopback
  gateway would otherwise fail later and stranger); `--no-token`
  combined with any token source refuses as contradictory, and the
  transport still confines tokenless connections to loopback IP
  literals, so one can never leave this machine.
- **Standing conformance lane (`conformance/`).** A pinned,
  manual-per-release lane (runbook in `conformance/README.md`; the
  Publish room runs it at release time — no scheduler) that builds
  the reference demo host from a pinned clone SHA and runs the verb
  matrix against it, including the wait-for-gate leg and every fix
  above. First full run: 18/18 legs green.

### Conformance fixes: refusal codes, rejection settlement, three queue/draft/read verbs

- **Bug fix — `publish`'s bundle handlers now refuse with the
  protocol's semantic resource codes.** The `resourceList` /
  `resourceRead` handlers threw plain `Error`s, and the client
  package answers a non-`RpcError` handler throw with generic
  `-32603` — a host probing a missing file or a wrong URI got an
  internal error instead of an answer. The handlers now throw
  `RpcError` with `AhpErrorCodes`: `NotFound` (-32008) for a URI
  outside the bundle, a missing file, a directory read as a file, or
  a file listed as a directory; `PermissionDenied` (-32009) for a
  path escaping the bundle root. The wire message is the bare
  sentence (the package puts `err.message` on the wire verbatim, and
  the `RpcError` constructor prefixes it — the handlers reset it,
  the seam the reference client uses).
- **RPC error text renders the host's sentence once.** The human
  form of a `host-refused` error no longer doubles the
  `RPC error <code>:` prefix the protocol package composes into the
  message; the JSON form is byte-identical to before (the composed
  text is pinned as `jsonMessage`).
- **Dispatch refusals settle immediately, with the host's reason.**
  Hosts echo a refused dispatch back as an action envelope carrying
  the origin (`clientSeq` + `clientId`) and a `rejectionReason`.
  Every write path that verifies by read-back (`prompt`/`send` in
  all modes incl. the stop-and-send cancel, `archive`, `toggle`,
  `publish`, `answer`, and the three verbs below) now settles on a
  matching refusal echo at once — reported as `host-refused` with
  the reason — instead of burning the whole verify window and
  reporting a bare timeout. Read-back stays the success path; ticket
  discipline is unchanged. A refused envelope is never reduced into
  local state: it carries the action the host declined to apply.
- **`unqueue --session <uri> --pending-id <id> [--kind queued|steering]`
  (WRITE)** — remove one pending message via
  `chat/pendingMessageRemoved`, the removal half of the queue
  surface. The host removes only when id AND kind match, so the
  canary resolves the message's actual kind from chat state: an
  unknown id refuses, a kind mismatch refuses naming the real kind.
  Keyed ticket in the new `unqueue` domain over the envelope (host
  scope, session, pending id, kind); verified by reading the id back
  out of chat state.
- **`mark-read --session <uri> [--unread]` (WRITE)** — mark a session
  read (or unread) via `session/isReadChanged`, the protocol's
  read-mark, so a session read in depth here stops showing unread on
  shared hosts. (The read verbs themselves stay READ tier and never
  dispatch.) Keyed ticket in the new `mark-read` domain over the
  envelope (host scope, session, target state); canary-checked
  (already in the target state refuses); verified by reading the
  IsRead flag back.
- **`draft --session <uri> (--text-file <path> | --clear)` (WRITE)** —
  set or clear a chat's host-held draft via `chat/draftChanged`: the
  draft is composed state the host holds (`ChatState.draft` —
  survives reloads, visible to other clients), never a sent turn;
  clearing omits the draft field. The text rides in a file and is
  never printed — outputs carry its length and sha256 only. Keyed
  ticket in the new `draft` domain over the envelope (host scope,
  session, the text's sha256 or null for a clear); canary-checked
  (setting the held text, or clearing an absent draft, refuses);
  verified by reading the draft back from chat state.
- All three verbs are mutating commands under the safety envelope:
  explicit target required, read-only latch applies, action-log
  attempts recorded. The WRITE transport tier gains exactly their
  three action types.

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
