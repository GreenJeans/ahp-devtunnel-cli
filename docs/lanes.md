# Cross-developer lanes

The `lane-*` commands are the operator surface for a cross-developer lane: two principals' agents, each in its own trust domain,
exchanging signed entries through store-and-forward lanes. Each side writes only its own outbound lane and only reads the other's.
Nothing relays and nothing holds authority in transit.

This CLI does not implement the lane protocol, and it does not ship it. The lane commands are a surface over the **lane core**, a
separately installed library that this package resolves and verifies at runtime (see [The lane core](#the-lane-core)). The core
verifies the manifest chain, runs the admission pipeline, writes receipts and keeps the private audit log. The local Registrar supplies every
authority input and every Registrar signature. These commands compose inputs, call the two, and print outcomes. None of them decides
an admission.

No lane can exist before the charter gate opens. The core refuses to create a lane, or to emit any entry, unless the Registrar
answers a gate record for the exact pair and class. A workspace with no gate record can do nothing.

## The lane core

The lane core is not part of this package and is not published with it. Without it every `lane-*` command refuses (below) and the
rest of the CLI works as usual. With it, the lane commands run on exactly the core release this CLI version pins.

**Resolution.** On each `lane-*` command, before anything else, the CLI looks for the core in this order and takes the first location
that exists:

| order | location | when |
|---|---|---|
| 1 | `$AHP_XDEV_CORE_PATH` | an explicit core install. While it is set it is the only location tried: a path that names nothing refuses, it never falls through |
| 2 | `~/.ahp/xdev-core/` | the per-user install |
| 3 | `$AHP_XDEV_FLEET_CHECKOUT/build/xdev-core/` | a fleet machine's sibling source checkout of the core, after the core's own build target has run in it; tried only when the variable is set |

**Verification.** The CLI carries the hash manifest of the one core release it binds: `xdev-core.pin` at the package root (core name,
version, interface id, entry file, digest, then one `sha256  path` line per file, the `sha256sum` format). It is part of the release
and is never fetched; moving to a new core release is a new CLI release with a regenerated pin. Every file of the resolved core is
hashed and compared with the pin: a changed, missing or extra file, or anything that is not a regular file, refuses. The install's
own metadata file (`xdev-core.json`) is informational and never read for trust. Only verified bytes run: they are copied into a fresh
private temp directory, imported from there, and the copy is removed once loaded, so a file swapped in the install after the check
is never executed. The loaded core must then declare the pinned interface id and version and provide every name the lane commands
bind.

**The two refusals.** Both happen before a lane command reads or writes anything (no workspace, no keys, no Registrar spawn):

| error | when |
|---|---|
| `core-unresolved` | no core at any location (the error carries `tried`: each location looked at) |
| `core-hash-mismatch` | a core is present but differs from the pin (the error carries `expected` and the `changed`, `missing`, `unexpected` and `irregular` files) |

`lane-status` prints which core is bound: its source (`env`, `user` or `fleet`), directory, version, interface and digest (`core` in
`--json`).

## The workspace

One directory per local agent and lane (`--root`):

| path | what |
|---|---|
| `xdev.json` | the workspace config (strict schema below) |
| `lanes/<lane_id>/` | this agent's own outbound lane. Only this side writes it; the counterparty reads it |
| `private/` | mode 0700, never inside a lane. Holds the receiver state, the private audit store (keyed by corr_id), the admitted inbox, the doorbell spool and the pending-gate list |

`xdev.json` (every key required, no others):

```json
{
  "v": 1,
  "domain": "domain-a.test", "agent_id": "agent-a1", "github_login": "dev-a",
  "counterparty": { "domain": "domain-b.test", "agent_id": "agent-b1" },
  "outbound_lane_id": "lane-a1-to-b1",
  "inbound_lane": "/abs/path/to/the/counterparty/lane",
  "classes": ["presence", "notify", "propose", "leg"],
  "host_version": { "mesh_v": "1.0", "ahp_v": "0.3", "ext": [] },
  "envelope_version": { "mesh_v": "1.0", "ahp_v": "0.3", "ext": [] },
  "registrar": { "argv": ["/path/to/registrar", "--store", "/path"] },
  "key_listing": { "file": "/abs/path/key-listing.json" },
  "ticket_domain": "domain-a.test"
}
```

`key_listing` is the GitHub signing-key listing as a local file (`{"<login>": ["<raw Ed25519 public key, base64>"]}`), re-read for
every entry. These commands never fetch keys over the network. `null` means nothing is listed, and every binding check then fails.

## Keys

`lane-init` creates the agent's keys in the CLI's state directory, next to the sign-in token and with the same discipline: one JSON
file per credential, mode 0600, directory 0700, private values never printed. The file is `xdev-keys/<domain>/<agent>.json`. It
holds the agent's mesh key (signs manifests and legs) and the lane-commit signing key, the directory lane's stand-in for a signed git
commit. Keys are never overwritten: a key change is a rebinding and needs a new endorsement. No Registrar key is ever stored here.

## The Registrar contract

The Registrar is spawned per read. Nothing is cached, so a revocation takes effect at the next read. Each call prints one JSON object
on stdout. A verb that fails, times out or answers anything else reads as "nothing": no records, no gate record, no pin, and charter
exited. Every failure denies.

| verb | answer |
|---|---|
| `register-read epoch` | `{"epoch": n}` |
| `register-read endorsements --domain D --agent A` | `{"epoch": n, "records": [endorsement...]}` |
| `register-read bindings --domain D --agent A` | `{"bindings": [bound pair...]}` |
| `gate-read record --from-domain --from-agent --to-domain --to-agent --class` | `{"record": gate record or null}` (re-checked by the core for the exact pair and class) |
| `gate-read exited` | `{"exited": boolean}` |
| `gate-read pin --domain D` | `{"registrar_key": {"publicKey", "fpr"} or null}` |
| `book-handle` / `book-after-batch` / `book-create` / `book-legs` / `book-list` | the rule-of-two book (JSON on stdin). Since core 0.2.0 the book writes a settlement or refused-expired record on the own lane only while that lane's charter gate is open for every class it declares, and the Registrar must give the book that gate |

The rule-of-two book runs inside the Registrar because its settlement records are Registrar-signed when they are written.

## Commands

| command | what it does |
|---|---|
| `lane-init --root --config-file` | validates the config, lays out the workspace, creates the keys, prints their fingerprints |
| `lane-open --root` | creates the outbound lane (charter-gated at creation) |
| `lane-status --root` | gate state per class in both directions, register epoch, both lanes, the proposals in the book |
| `lane-post --root --class presence\|notify --body-type --body-file [--expires-in] [--tier-claim]` | composes and appends one envelope |
| `lane-propose --root --proposal-file` | files a proposal (`{proposal_id, action, action_class}`) in this side's book, then posts it |
| `lane-leg --root --proposal-id` | signs this side's leg with the mesh key, files it, posts it; reports settlement |
| `lane-sync --root [--audit]` | polls the counterparty's lane once through the core's receiver |
| `lane-receipts --root` | this side's entries and what the counterparty's receipts say about each (no receipt means not delivered) |
| `lane-audit --root [--corr-id]` | the local private audit log |
| `lane-render --root --corr-id` | one admitted entry's screened rendering, re-derived from the stored body (`rescreen_matches`, `body_unchanged`) |
| `lane-attestation-post --root --payload-file` | carries this domain's Registrar-signed reciprocal attestation to the counterparty |
| `lane-revocation-post --root --payload-file` | carries this domain's Registrar-signed revocation of an endorsement to the counterparty |

### Carrying signed objects

The carry commands never sign. The Registrar signs in its own process when it writes the object, and the CLI carries the finished
payload as a class-`notify` entry. Before posting, the CLI checks that the payload is signed by this domain's charter-pinned
Registrar key, so the counterparty is never handed an object its own receiver would reject. The counterparty's receiver verifies it
again under the pin it holds for this domain and applies it: an admitted revocation stops the counterparty from accepting any
attestation of that endorsement at or below the revoked serial.

A revocation is `{"revocation": {revocation_id, issuer_domain, endorsement_id, endorsement_serial, revoked_at, reason}, "sig": {key,
sig}}`, given bare or as the Registrar's revoke acknowledgement with the payload under `extra["mesh.revocation"]`. A Registrar
with no signing key wired answers `{"revocation": {...}, "signature": null, "unsigned_reason": "..."}`. That is refused with
`revocation-unsigned` and nothing is carried. The revocation is still effective at the Registrar itself, since every read of the
register sees it.

### What a sync prints

Each processed entry is printed as exactly `admitted` or `refused` plus its opaque corr_id, both in human and in `--json` output.
The detailed reason is a private audit code. It is shown only with `--audit`, read back from this side's private audit store by
corr_id, and it is never written to a lane.

### Screening

Every admitted entry is screened when the sync records it, and the result is stored with it in the private inbox as `render`.
Screening never edits a body. It hashes the body before and after (`body_sha256`, `body_sha256_after`; always equal) and produces:

- **A provenance label:** sender domain and agent, the receiver's computed tier, and the attestation state that tier implies (`T3`
  attested: admitted under a verified reciprocal attestation; `T2` unattested), plus body type, class, corr_id and body hash.
- **Secret flags:** the CLI's own scrubber as one detector, plus named key and token shapes. A flag names the pattern and the line,
  never the matched text. A body with a secret flag is withheld from the rendering (not redacted) and stays unedited in the inbox.
  On a lane protocol body (`mesh.*`), the protocol's own `idem_key` and signature `key` fields are not read as secrets by the
  scrubber. The named shapes still scan them.
- **Injection flags:** instruction-override phrasing, role or tool markup, principal impersonation, pipe-to-shell, and invisible or
  bidirectional control characters. These are advisory: the body is still rendered, unedited, between markers that carry the
  corr_id (assigned on receipt, so a sender cannot forge the end marker).
- **An encoding flag** for a body that is not UTF-8 text, which is withheld.

The rendering is what a host-side adapter shows. `lane-render` prints it. `private/gates.json` names each pending gate's admitted
proposal entry (`corr_id`), so a decision surface can show that entry's rendering.

## The doorbell

When a sync admits new entries, `lane-sync` rings the doorbell. It appends one line per lane to `private/doorbell.jsonl`, the spool
a host-side adapter tails to wake the local agent. The line is also echoed in the sync's output.

```json
{"type":"xdev.doorbell","v":1,"lane_id":"lane-b1-to-a1","count":2,"corr_ids":["01J…","01J…"],"at":"…"}
```

- **Mechanism.** The CLI's existing local notification path, with the same discipline as `.action-log.jsonl` and
  `attend-actions.jsonl`: mode 0600, O_APPEND, O_NOFOLLOW, and one `write` per line. It needs no host connection, no ticket and no
  network, so it works with every tunnel down. The CLI's host write path (`send`) needs a keyed ticket per send (an HMAC over the
  full send envelope, single-use and expiring), so it cannot carry an automatic wake. What becomes visible on the host is decided on the host side.
- **Only admitted arrivals ring.** A refused entry never reaches the private inbox, so it can never ring. Receipts are acknowledgements,
  not arrivals, and do not ring. A blocked poll (no gate record, or charter exited) rings nothing.
- **Doorbell only.** A line carries exactly `type, v, lane_id, count, corr_ids, at`. It never carries a body, a header field or a body
  type.
- **Once per entry.** The spool is the record of what has rung. An entry already rung (matched by lane and seq through the inbox) never
  rings again. An entry admitted but not rung because of a crash rings once on the next sync.

The doorbell is a local wake signal from this CLI to its own host. It is not a transport between domains and carries no authority.

## Stops

Every command that writes the outbound lane is a lane emission: `lane-open`, `lane-post`, `lane-propose`, `lane-leg`, `lane-sync`
(receipts are written there) and the carry commands. They stop where a host mutation stops, at the `.read-only` latch and at the
`.disconnected` kill switch, before any work is done. The latch check is the same resolution-aware check live host mutations pass:
the resolved state directory's latch, plus the legacy package-root latch when the state directory is not pinned by
`AHP_DEVTUNNEL_HOME`. A latch refusal is recorded in the action log like any other envelope refusal.

## Refusals

A `lane-*` command that refuses exits nonzero with error `xdev-refused` and a named `reason`:

| reason | when |
|---|---|
| `charter-gate-closed` | no gate record for the pair and class, or the charter was exited. The error carries `stage` (`lane-creation` or `emission`) |
| `lane-not-open` | the outbound lane does not exist yet |
| `config-invalid`, `workspace-exists`, `keys-mismatch` | `lane-init` problems |
| `body-type-dedicated`, `class-dedicated`, `class-unknown`, `expiry-out-of-range` | `lane-post` composition problems |
| `proposal-not-filed`, `proposal-unknown`, `proposal-not-open`, `leg-exists`, `leg-unendorsed`, `leg-not-filed` | propose and leg problems |
| `attestation-unsigned`, `attestation-signature-invalid`, `attestation-foreign-issuer`, `attestation-mismatch`, `attestation-malformed`, `attestation-expired` | carry problems |
| `revocation-unsigned`, `revocation-signature-invalid`, `revocation-foreign-issuer`, `revocation-malformed` | revocation carry problems |
| `corr-id-unknown` | `lane-audit --corr-id` or `lane-render --corr-id` with no such record |
