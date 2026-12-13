# xdev-lane-adapter

An ahpd plugin: the host-side half of a cross-developer lane. The lane CLI (`ahp-devtunnel lane-*`, see `../../docs/lanes.md`)
admits or refuses every entry; this plugin makes the admitted ones, and the cross-domain gates waiting on this side, visible to the
resident agent and its principal on the host. Private; not published.

It is not the transport and not the trust layer. It registers no tunnel kind, no channel, no method and no route, and it never
intercepts archiving.

## What it does

1. **Arrivals become host events.** The CLI rings a doorbell spool (`<workspace>/private/doorbell.jsonl`, one line per lane per
   admitting poll: lane + count + corr_ids, never a body). The adapter reads new lines (file watch, with `pollMs` as a floor) and
   puts **one turn per line** in the one configured resident chat. The turn carries each entry's screened rendering (provenance
   label, flags, the body unedited), framed as counterparty content and not an instruction from the principal. An entry with no
   screened rendering is delivered as its provenance line with the body withheld.
2. **Admission is enforced at the seam.** An entry is delivered only when the receiver's own records agree it was admitted: the
   inbox record, the private audit record for its corr_id (code `admitted`), the receiver's lane state (msg_id listed as admitted)
   and the body hash. Anything else (a refused entry, a forged spool line, a tampered body) is dropped with a daemon log line naming
   the corr_id, and never becomes a host-visible message or alert. The adapter consumes verdicts; it never issues one, and it writes
   nothing into the workspace.
3. **A pending gate becomes one host gate.** The CLI keeps `<workspace>/private/gates.json` (proposals that need this side's leg).
   The adapter keeps one aggregate alert on its row (ref `xdev-gates`) counting them. The resident agent calls the `xdev_gate_ask`
   tool with a `proposal_id`. That asks the principal on the chat (`chat/inputRequested`, a real host input request), and the
   host's `input_needed_set` links the request to the gate. Each gate (`proposal_hash` + version) is asked **once**. While the ask is
   open, further calls ask nothing. Once the principal answers (Approve, Decline or cancel), the answer is terminal: later calls return
   the recorded decision, even after a restart (it is kept in the state dir). An amendment is a new version, so it is a new gate. The
   question is the decision card: the proposal's terms plus the admitted proposal entry's screened rendering (provenance label,
   flags, the body unedited or withheld), shown only when the seam agrees that entry was admitted. The answer is recorded on this
   side only: **the tool never posts a leg.** The leg is posted by running `lane-leg`.

## Grant set

The whole of what this plugin asks the host for. The operator's plugin entry grants exactly this (an entry with no `grants` holds
none). `test/grants.test.js` fails if `package.json` `ahpd.grants`, the `GRANTS` export, this table or the plugin's actual
connection traffic disagree, or if any listed grant goes unused.

| Grant | Justification (one line) |
| --- | --- |
| `chat:send` | Puts each arrival turn (`chat/turnStarted`) in the pinned resident chat; the host gates that action as chat:send, nothing narrower. |

Asked for nothing else, and why nothing else is needed:

- Alerts (`host.alert`/`clearAlert`), the gate tool (`registerTool`), event subscriptions (`host.on`) and the tool's `ask` are
  plugin-surface calls the host does not gate.
- `initialize` is a greeting and is ungated.
- `callerGrants` is empty: the plugin serves no channel, method or tunnel kind, so a caller has nothing to be granted.

Residual risk, stated plainly: `chat:send` cannot be scoped to one chat by grant. The pinning to `residentChat` is enforced in the
plugin's code (the one `dispatchAction` it builds names that chat), not by the host.

## Configuration

```json
{
  "plugins": [
    {
      "spec": "/path/to/xdev-lane-adapter",
      "grants": ["chat:send"],
      "options": {
        "workspace": "/abs/path/to/lane-workspace",
        "residentSession": "copilot:/<session>",
        "residentChat": "copilot:/<session>/chat/<id>"
      }
    }
  ]
}
```

`stateDir` (cursor, delivered and dropped ids, gate book) defaults to a folder under the host's config folder. With no `grants` the
plugin holds none: the host refuses its one command and nothing is delivered, but the gate surface still works.

## Tests

```sh
npm install   # @ahpd/sdk 0.16.0, dev only
npm test
```

`test/adapter.test.js` covers the seam, delivery and gate book through injected ports. `test/host.test.js` loads the plugin into
the SDK's own recording host (`pluginHost`, `raise`, the real `host.connect()` pair) and gates every frame against the plugin's
principal using the daemon's gate tables. The CLI suite (`test/xdev-adapter-seam.test.ts`, `test/xdev-e2e.test.ts`) runs the same
adapter over workspaces the real receiver wrote.
