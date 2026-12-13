# Changelog

## Unreleased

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
  - a `ws://` rig URL that names a host name (not an IP literal) is
    rejected by the `--url` rules (`usage` class): `wss://` is required
    for host names, `ws://` only to loopback/private IP literals; userinfo,
    a query string, or a fragment is refused. With no policy the entry is
    reported as `<invalid-url>` on its own line (its text is never
    echoed); under a target policy it refuses the whole run
    (`not-allowlisted`);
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
  followed). `health` creates no files and no state directory.

**Fixed**

- The tunnel sweep listed the account's tunnels once per online host on
  top of the first listing; it now makes exactly one list call.
- Rig probes are bounded as a sweep: probed concurrently, each with a
  5 s limit covering open and initialize.
