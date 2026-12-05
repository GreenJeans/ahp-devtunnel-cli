# Custom agent selection

Hosts expose custom agents in session state `customizations`: a tree
whose `type: "agent"` entries carry `id`, `name`, `uri`, and
`description`. Enumeration needs a session subscription (root state does
not carry customizations). User-level agents are stable across sessions;
workspace-scoped agents may vary by working directory.

Selection is per message, parallel to model selection:
`Message.agent = { uri }`, where the URI matches an
`AgentCustomization.uri`. Absent = provider default. It works on the
first turn of a spawned session; no createSession/createChat change.

## CLI surface

- `cli agents --tunnel <id> [--session <uri>] [--json]` (READ tier):
  subscribes a session (given, else most recently modified) and prints
  custom agents (name, id, uri, first description line).
- `--agent <name|id|uri>` on `send` and `prompt` only: resolved against
  the target session's customizations at plan time (match on id or
  name — they can differ). **Unknown agent aborts** — the tool never
  silently sends with the wrong agent. The ticket hash covers the text
  only, not `--agent`; the dry-run prints the resolved agent alongside
  model/effort, and that print is what you approve.
- `spawn-send` does **not** accept `--agent` (passing it aborts with a
  usage line). The agent goes in the spec JSON
  (`{"agent": "my-agent"}`), so the ticket hash covers it.

Pick agents intentionally per task, the same way you pick `--model`.
This tool ships no default task→agent map; `--agent` is explicit per
send.
