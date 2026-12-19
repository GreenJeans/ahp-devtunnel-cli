# Gates: inspecting and answering pending input

A running turn can stop and wait for its client. It does this in two ways:

- **Input request (elicitation).** The agent asks a question, such as a
  plan choice or a yes/no. On the wire this is an `inputRequest` response
  part with no `response` yet. The client answers it with
  `chat/inputCompleted`.
- **Tool confirmation.** A tool call, such as a terminal command or a
  file write, waits for approval. On the wire this is a `toolCall`
  response part whose status is `pending-confirmation`. The client answers
  it with `chat/toolCallConfirmed`.

This tool calls both of these a **gate**. Three commands work with gates:

| Command | Tier | What it does |
|---|---|---|
| `gates` | READ | Lists the open gates on a session's active turn. |
| `wait --until gate` | READ | Blocks until the active turn has at least one open gate. |
| `answer` | WRITE | Answers one gate by id from a ticketed answer file. |

A typical orchestration flow:

```
spawn → send → wait --until gate → gates → answer → wait --until any → archive
```

## Reading gates

```sh
ahp-devtunnel-cli gates --url ws://127.0.0.1:9191 --token-file ~/.config/ahp/host.token \
  --session ahp-session:/… --json
```

Gates are read from the chat's `activeTurn.responseParts` only. A
question left unanswered in a finished turn can no longer be answered,
so it is not listed. Each `Gate` in the `gates` array has one of two
shapes:

```
input:             { kind: "input", id, turnId, message?, url?,
                     questions: [{ id, kind, title?, message, required?,
                                   options?: [{ id, label, description?, recommended? }],
                                   allowFreeformInput?, min?, max? }],
                     fingerprint }
tool-confirmation: { kind: "tool-confirmation", id, turnId, toolName, displayName,
                     confirmationTitle?, intention?, invocationMessage?, toolInput?,
                     edits?, options?: [{ id, label, kind: "approve"|"deny", group? }],
                     fingerprint }
```

- For an input gate, `id` is the input request id.
- For a tool gate, `id` is the tool call id.
- `fingerprint` is a sha256 of the response part as read. It changes if
  anything in the part changes.

`toolInput` is printed in full, because it is the thing you are
approving.

## Waiting for a gate

`wait --until gate` watches the chat's active turn for an open gate. It
does not watch the session's status bits, because those can lag behind
the part appearing or miss the change entirely. Like the other `wait`
targets:

- On success it exits 0. The `--json` result also carries `chat` and
  `gates`.
- On `--timeout` it exits 2 with a `timeout` error.

## Answering a gate

```sh
ahp-devtunnel-cli answer --tunnel <tunnel-id> --session ahp-session:/… \
  --gate <gate id> --answer-file answer.json --ticket-sha256 <ticket> [--dry-run] [--json]
```

### Answer file

The answer file is a JSON object in exactly one of these forms:

| Gate | Answer file |
|---|---|
| tool confirmation | `{"approve": true}` or `{"approve": false}`, optionally with `"option": "<option id>"` from the gate's `options` (the option's kind must match: an approve option with `true`, a deny option with `false`) |
| input request | `{"response": "accept" \| "decline" \| "cancel"}`, optionally (accept only) with `"answers": {"<question id>": <answer>}` |

An input answer must match its question's kind:

- **single-select:** one option id (a string).
- **multi-select:** an array of distinct option ids, within the
  question's `min`/`max`.
- **boolean:** `true` or `false`.

Approval is approve or deny only. An answer file that tries to edit the
tool input (`editedToolInput` or `toolInput`) is refused. Only choice
answers are supported. Text and number questions, and free-form text in
place of an option, are refused. Unknown keys are refused too.

### Ticket

```
ticket = keyed ticket over "<hostScope>\n<sessionUri>\n<gateId>\n" + <answer file as a UTF-8 string>
```

Tickets are keyed (an HMAC under a per-install secret), single-use,
and expire 15 minutes after they are minted, so a ticket cannot be
computed by hand. Mint one with the dry-run: `answer ... --dry-run`
prints the ticket to present on the live run. For the operator
workflow — why tickets cannot be staged ahead of an approval, the
two-ticket `send` recipe, and what each refusal means — see
"Ticket workflow for operators" in details.md.

The host scope names the host the answer is approved for:

- **Tunnel mode:** `tunnel:<the --tunnel value as typed>`. `answer`
  targets tunnels **by id only**. After the tool picks the host from the
  tunnel list, it aborts with a `usage` error unless the picked tunnel's
  id is exactly the value you typed. A tunnel name, or anything else that
  resolves to a different id, never gets a connection. There is no
  default host: `--tunnel <id>` or `--url` is required.
- **Direct mode:** the normalized `--url`: `scheme://host:port` plus the
  path, for example `ws://127.0.0.1:9191/`. The dry-run prints it as
  `hostScope`.


### Order of checks

Before any network I/O, in this order:

1. Flag validation and the kill-switch.
2. Target and token resolution.
3. The ticket check (`sha-mismatch`).
4. The answer-file parse (`usage`).
5. The `.write-sessions` allowlist (`not-allowlisted`). `answer` never
   adds the session itself: list it there first.

`--dry-run` stops after these checks. It prints the envelope (the
protocol action built from the answer file) and contacts no host, so it
works without a reachable host. It shows the chat channel and a tool
confirmation's `turnId` as `null`, because those are resolved from live
state at dispatch.

A live run then does the following:

1. Connects with the write gate closed.
2. **Canary** (reads only). Resolves the session's chat and finds the
   gate by id and kind on the active turn. Aborts if the gate is not open
   or the answer does not fit it (unknown option or question, wrong
   shape).
3. Raises `.write-enabled`. If a `.write-enabled` file is already
   present, it refuses and leaves that file alone — unless the file is
   empty or names a process on this host that no longer exists; such a
   stale flag is taken over and a `lock-takeover` line (stderr and
   action log) names its prior state. A flag held by a live process, or
   one whose holder cannot be checked (no pid recorded, another host),
   is never taken.
4. Re-reads the gate. Aborts if it closed or its fingerprint changed
   since the canary.
5. Opens the write gate for exactly that chat on this connection and
   **dispatches once**.
6. **Verify.** Watches up to 15s for the gate to clear. `resolution`
   reports what happened: the recorded input response, the tool call's
   new status, or `turn-ended`.
7. Removes `.write-enabled`, whether the run succeeded or failed.

A verify timeout returns a `timeout` error with `dispatched.verified:
false`. The outcome is unknown. The tool never retries it; do not retry
without fresh approval.
