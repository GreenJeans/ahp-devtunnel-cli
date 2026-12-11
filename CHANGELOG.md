# Changelog

## Unreleased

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
  `Authorization: Bearer` to **every** rig probed. With no target policy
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
