/** Per-command flag validation. Runs before any gate, token, or network
 *  work: a valueless value-flag (`--model` at the end, or followed by another
 *  `--flag`), an unknown/unsupported flag (e.g. `--agent` on spawn-send,
 *  whose agent rides in the ticketed spec), a repeated flag, a stray
 *  positional, or `--effort` without `--model` aborts with the command's
 *  usage line instead of being silently dropped or defaulted. */

export interface CommandFlags {
  /** Flags that take exactly one value. */
  values: readonly string[];
  /** Boolean switches (no value). */
  bools: readonly string[];
  usage: string;
  /** Extra text for `help <command>` / `<command> --help` (after the usage line). */
  notes?: string;
  /** Non-flag arguments the command takes (default 0: any stray
   *  positional is a usage error). `toggle` takes <sessionUri>
   *  <customizationId>; `exec` takes <text>. */
  positionals?: number;
}

const T = "--tunnel";
/** Host targeting: a Dev Tunnel (--tunnel) or a direct WebSocket URL
 *  (--url, with --token-file or env AHP_DEVTUNNEL_TOKEN). Mutually
 *  exclusive; checked in cli.ts (resolveHost). Every command that takes
 *  --url also takes --allow-host-mismatch: the explicit override
 *  for a token file whose host binding does not match --url (or that
 *  has no binding and a non-loopback target). It is accepted here via
 *  the --url rule in validateFlags rather than repeated in each
 *  command's bools; each use is recorded in the action log. `health`
 *  is the one exception: it takes no --url (its targets are rigs), so
 *  it lists the flag in its own bools for its per-rig binding check.
 *  Every host command also takes --wire <file>: append every protocol
 *  frame (both directions, credentials redacted — src/wire.ts) to the
 *  file as JSON lines. */
const HOST = [T, "--url", "--token-file", "--wire"] as const;
const TGT = "(--tunnel <name|id> | --url <ws(s)://host:port> [--token-file <path>])";
const TGT_OPT = "[--tunnel <name|id> | --url <ws(s)://host:port> [--token-file <path>]]";
const ATTACH = ["--attach-file", "--attach-sha256"] as const;
const MODEL = ["--model", "--effort"] as const;

export const COMMANDS: Record<string, CommandFlags> = {
  auth: { values: [], bools: [], usage: "ahp-devtunnel-cli auth" },
  hosts: { values: [], bools: ["--json"], usage: "ahp-devtunnel-cli hosts [--json]" },
  health: {
    values: ["--token-file", "--wire"], bools: ["--rigs-only", "--allow-host-mismatch", "--json"], usage: "ahp-devtunnel-cli health [--rigs-only] [--token-file <path>] [--allow-host-mismatch] [--wire <file>] [--json]",
    notes: [
      "Prints the state-directory roll-up first (target policy, read-only latch, kill switch, recent action-log outcomes), then probes:",
      "  tunnels  every agent-host Dev Tunnel on the account, or only the target policy's tunnels when a policy is in force;",
      "           skipped (no sign-in read, no Dev Tunnels call) with --rigs-only or when the policy lists no tunnel",
      "  rigs     direct-WebSocket hosts: the target policy's url targets when a policy is in force (AHP_HEALTH_RIGS may name",
      "           a subset of them; any other entry refuses the run), else AHP_HEALTH_RIGS (comma-separated ws(s):// URLs)",
      "Rig auth: the --token-file token, else AHP_DEVTUNNEL_TOKEN, is sent as Authorization: Bearer to EVERY rig probed — with",
      "no policy in force that is every AHP_HEALTH_RIGS host. With no token configured, only loopback IP literals",
      "(127.0.0.0/8, ::1) are probed, unauthenticated; any other rig is reported as an error without connecting.",
      "A --token-file token is checked against its host binding (bind-token) per rig before that rig is probed:",
      "a rig the file is not bound to — or any non-loopback rig while the file is unbound — is an error for that rig",
      "and is never connected to; --allow-host-mismatch overrides per run and each use is recorded in the action log.",
      "An env token has no file to bind and skips the check. --allow-host-mismatch requires --token-file.",
      "A configured token that is empty, malformed, or unreadable is a usage error before any connection.",
      "Changed: rig URLs follow the --url rules (wss:// for host names; ws:// only to loopback/private IP literals; no",
      "userinfo or fragment, and no query except a lone ?tkn=<token>) — a ws:// rig naming a host name is reported as an error on that rig's own line and",
      "the run's exit status is unchanged; a non-loopback rig with no token configured is an error for that rig",
      "(both were probed unauthenticated before).",
    ].join("\n"),
  },
  connect: { values: [], bools: [], usage: "ahp-devtunnel-cli connect" },
  disconnect: { values: [], bools: [], usage: "ahp-devtunnel-cli disconnect" },
  connection: { values: [], bools: [], usage: "ahp-devtunnel-cli connection" },
  "bind-token": {
    values: ["--url", "--token-file"], bools: ["--allow-host-mismatch", "--json"],
    usage: "ahp-devtunnel-cli bind-token --url <ws(s)://host:port> --token-file <path> [--allow-host-mismatch] [--json]",
    notes: [
      "Bind a direct-mode token file to one host origin: writes <token-file>.binding (mode 0600) holding the",
      "normalized origin of --url. No connection is made. Afterwards, any direct use of that token file whose",
      "--url origin differs refuses, and an unbound token file may be sent only to a loopback IP literal — in",
      "both cases --allow-host-mismatch overrides for a single run and the override is recorded in the action",
      "log. Re-binding to a different origin also requires --allow-host-mismatch. Env tokens",
      "(AHP_DEVTUNNEL_TOKEN) have no file and cannot be bound.",
    ].join("\n"),
  },
  probe: { values: [...HOST], bools: ["--json"], usage: `ahp-devtunnel-cli probe ${TGT_OPT} [--json]` },
  sync: { values: [...HOST], bools: ["--dry-run", "--json"], usage: `ahp-devtunnel-cli sync --dry-run ${TGT_OPT} [--json]` },
  enrich: { values: [...HOST, "--sessions-file", "--out"], bools: ["--json"], usage: `ahp-devtunnel-cli enrich ${TGT_OPT} [--sessions-file <path>] [--out <path>] [--json]` },
  read: { values: [...HOST, "--session", "--turns", "--out"], bools: ["--full", "--json"], usage: `ahp-devtunnel-cli read ${TGT} --session <ahp-session:/…> [--turns <n>] [--out <path>] [--full] [--json]`, notes: "--full adds the session's config in force to the result: the config value keys set and the config schema's keys, as the host reports them in session state." },
  fanout: { values: [...HOST, "--anchor"], bools: ["--json"], usage: `ahp-devtunnel-cli fanout ${TGT} --anchor <ahp-session:/…> [--json]` },
  models: { values: [...HOST], bools: ["--json"], usage: `ahp-devtunnel-cli models ${TGT} [--json]` },
  agents: { values: [...HOST, "--session"], bools: ["--json"], usage: `ahp-devtunnel-cli agents ${TGT} [--session <uri>] [--json]` },
  wait: { values: [...HOST, "--session", "--until", "--timeout"], bools: ["--json"], usage: `ahp-devtunnel-cli wait ${TGT} --session <ahp-session:/…> [--until idle|input-needed|gate|any] [--timeout <secs>] [--json]` },
  watch: {
    values: [...HOST, "--session", "--until", "--timeout", "--max-events"], bools: ["--jsonl", "--include-deltas", "--follow"],
    usage: `ahp-devtunnel-cli watch ${TGT} --session <ahp-session:/…> [--until idle|input-needed|gate|any] [--timeout <secs> | --follow] [--max-events <n>] [--include-deltas] [--jsonl]`,
  },
  term: { values: [...HOST, "--terminal", "--lines", "--max-bytes"], bools: ["--raw", "--json"], usage: `ahp-devtunnel-cli term ${TGT} --terminal <ahp-terminal:/…|agenthost-terminal:/…> [--lines <n>] [--max-bytes <n>] [--raw] [--json]` },
  gates: {
    values: [...HOST, "--session"], bools: ["--json"], usage: `ahp-devtunnel-cli gates ${TGT} --session <ahp-session:/…> [--json]`,
    notes: "Reads every chat of the session (default, subagent, tool and side chats): each gate line carries its chat URI, and `answer` dispatches to that chat.",
  },
  events: {
    values: [...HOST, "--session", "--heartbeat", "--sweep", "--max-events", "--duration", "--max-down"], bools: ["--no-snapshot"],
    usage: `ahp-devtunnel-cli events ${TGT} [--session <ahp-session:/…>] [--no-snapshot] [--heartbeat <secs>] [--sweep <secs>] [--max-down <secs>] [--max-events <n>] [--duration <secs>]`,
    notes: [
      "Session event stream (READ tier): one JSON line per event on stdout, {ts, session, kind, via, …}.",
      "Kinds: snapshot (session already in motion at start) · created · turn-started · turn-completed · input-needed · input-cleared ·",
      "title-changed · archived · unarchived · closed · error. input-needed/-cleared aggregate ALL of a session's chats (the host's own",
      "inputNeeded list) and name the chat URI to answer on. turn-completed carries terminal:true when the session has no turn left in flight.",
      "Control lines (session null): stream-up, heartbeat (every --heartbeat secs, default 30, 0 = off — a quiet stream with heartbeats means",
      "no events; no heartbeat means the consumer is dead), stream-down, gap (what was missed and how it was reconciled).",
      "ts = when this process learned of the change (via push = root notification, sub-second; via sweep = the --sweep catalog re-read, default 15s).",
      "A dropped connection is loud: stderr warning, a stream-down line, reconnect with backoff, then a gap line and catch-up events",
      "(via catch-up) reconciled from the host's state. Exit 1 if down longer than --max-down (default 300s; 0 = retry forever).",
      "Exit 0 on SIGINT/SIGTERM/--max-events/--duration.",
    ].join("\n"),
  },
  "registry-advance": {
    values: [...HOST, "--builds-dir", "--sweep", "--max-down", "--duration", "--landing-grace", "--exceptions-file"], bools: ["--reconcile-only", "--no-landing"],
    usage: `ahp-devtunnel-cli registry-advance ${TGT} [--builds-dir <dir>] [--reconcile-only] [--no-landing] [--landing-grace <secs>] [--exceptions-file <path>] [--sweep <secs>] [--max-down <secs>] [--duration <secs>]`,
    notes: [
      "Reference consumer of the event stream: tails the host's session events and advances build-registry entries keyed by the",
      "ahpd_session URI each entry carries. Every event stamps motion{} (live_state, last_event_kind/at/via, turns_in_flight, waiting) plus",
      "last_progress_at / last_signal; a terminal event (turn-completed with terminal=true, archived, closed) moves state off `running`",
      "(done, or failed when the last turn errored/was cancelled) and stamps finished_at and closed_by=event-stream. A later turn-started on an",
      "entry this consumer closed returns it to running. At start and after every gap, still-`running` entries are reconciled against the",
      "host's state read (sessions that finished before the stream began). --reconcile-only does that one pass and exits.",
      "Landing harvest (on unless --no-landing): each row's landing (record.landing {type,path}, else its artifact file path; non-empty and not older than the row's start) is checked. A landing that appears closes its row done (closed_by landing-harvest). A session that ended with no landing leaves running as failed (landing_state absent) and, after --landing-grace (default 120 s), appends a terminal-without-landing exception; a landing found while the row is still running past the grace appends landing-without-close; a landing arriving after a failure appends landing-appeared-late. Exceptions go to --exceptions-file (default <builds-dir>/.landing-exceptions.jsonl): {ts, kind, session, dispatch_row, expected_landing, terminal_event_ts, evidence, detail}, once per row and kind.",
      "Builds dir: --builds-dir, else $AHP_BUILDS_DIR, else ~/workspace/builds. Writes only registry JSON entries (atomic); host access is READ tier.",
    ].join("\n"),
  },
  state: {
    values: [...HOST, "--session", "--label"], bools: ["--now", "--include-archived", "--verify-archived", "--json"],
    usage: `ahp-devtunnel-cli state ${TGT} [--session <ahp-session:/…> | --label <title>] [--now] [--include-archived] [--verify-archived] [--json]`,
    notes: [
      "Motion-true session state, host-sourced only (catalog + session/chat channels; no registry, ledger, board or run-log file is read).",
      "Per session: turnInFlight/turnsInFlight, activity, waiting (host inputNeeded across ALL chats), lastEvent{kind,at,atSource},",
      "terminal{archived,closed,archivedSource,catalogArchived,disagree}. counts{} are computed from this read, never cached.",
      "An empty or failed listing is checked against this client's own records: heldRows names sessions it saw there before and did not close (never mixed into sessions).",
      "--now: only sessions with a turn in flight or waiting. Archived rows come from the catalog bits unless --verify-archived reads each channel.",
    ].join("\n"),
  },
  sessions: { values: [...HOST, "--session", "--policy"], bools: ["--blocked", "--json"], usage: `ahp-devtunnel-cli sessions ${TGT} [--blocked | --session <ahp-session:/…>] [--policy <attend policy path>] [--json]` },
  attend: {
    values: [...HOST, "--policy", "--max-cycles"], bools: ["--dry-run", "--follow", "--json"],
    usage: "ahp-devtunnel-cli attend (--tunnel <id> | --url <ws(s)://host:port> [--token-file <path>]) [--policy <path>] [--follow] [--dry-run] [--max-cycles <n>] [--json]",
  },
  answer: {
    values: [...HOST, "--session", "--gate", "--answer-file", "--ticket-sha256", "--chat"], bools: ["--dry-run", "--json"],
    usage: "ahp-devtunnel-cli answer (--tunnel <id> | --url <ws(s)://host:port> [--token-file <path>]) --session <ahp-session:/…> --gate <id> --answer-file <path> --ticket-sha256 <ticket> [--chat <chat URI>] [--dry-run] [--json]",
    notes: "The gate is looked up on every chat of the session and the answer is dispatched to the gate's own chat. --chat restricts the lookup to one chat (needed only if two chats carry the same gate id).",
  },
  prompt: {
    values: [...HOST, "--session", "--text-file", "--confirm-sha256", "--expect-title", ...ATTACH, ...MODEL, "--agent", "--mode"], bools: ["--dry-run", "--abort-gate", "--json"],
    usage: `ahp-devtunnel-cli prompt ${TGT} --session <ahp-session:/…> --text-file <path> (--dry-run | --confirm-sha256 <ticket>) [--expect-title <title>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send] [--abort-gate] [--json]`,
  },
  send: {
    values: [...HOST, "--session", "--text-file", "--ticket-sha256", "--confirm-sha256", "--expect-title", ...ATTACH, ...MODEL, "--agent", "--mode"], bools: ["--dry-run", "--abort-gate", "--json"],
    usage: `ahp-devtunnel-cli send ${TGT} --session <ahp-session:/…> --text-file <path> --ticket-sha256 <ticket> [--confirm-sha256 <host-bound ticket>] [--expect-title <title>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send] [--abort-gate] [--dry-run] [--json]`,
  },
  archive: {
    values: [...HOST, "--session", "--confirm-sha256", "--expect-title"], bools: ["--dry-run", "--unarchive", "--json"],
    usage: `ahp-devtunnel-cli archive ${TGT} --session <ahp-session:/…> [--unarchive] (--dry-run | --confirm-sha256 <ticket>) [--expect-title <title>] [--json]`,
  },
  steer: {
    values: [...HOST, "--session", "--label", "--text-file", "--ticket-sha256", "--confirm-sha256", "--expect-title", ...ATTACH, ...MODEL, "--agent", "--mode"], bools: ["--dry-run", "--abort-gate", "--json"],
    usage: `ahp-devtunnel-cli steer ${TGT} (--session <ahp-session:/…> | --label <title>) --text-file <path> (--dry-run | --ticket-sha256 <ticket> [--confirm-sha256 <host-bound ticket>]) [--expect-title <title>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send] [--abort-gate] [--json]`,
    notes: [
      "Send a prompt to an existing session through the keyed-ticket flow, addressed by session URI or by label.",
      "Same tickets and gates as `send` (a --dry-run mints the ticket and host-bound confirm; the live run takes them; the session must be in .write-sessions).",
      "--label is the session's title as the host reports it, matched exactly among non-archived sessions; none or several matches abort before anything is sent (use --session).",
      "The label is resolved to a URI first and the URI is what the tickets cover. Default --mode is queue (runs at once on an idle chat, after the current turn otherwise).",
      "The result carries the verified receipt: dispatched, verified, the turn id.",
      "A --mode steer or stop-and-send into a session with an open gate, or with a chat that cannot be read, is refused (gate-open: nothing sent, no ticket spent) unless --abort-gate is given; --mode queue leaves the gate alone.",
      "The ticket covers --abort-gate: give it on the --dry-run that mints the ticket as well as on the live run, or on neither.",
    ].join("\n"),
  },
  spawn: { values: [...HOST, "--spec-file", "--ticket-sha256", "--confirm-sha256"], bools: ["--dry-run", "--check", "--json"], usage: `ahp-devtunnel-cli spawn ${TGT} --spec-file <path> --ticket-sha256 <ticket> [--confirm-sha256 <host-bound ticket>] [--dry-run] [--check] [--json]`, notes: "Spec \"title\" (else build.label, else build.name) is the session's label: it is applied as the session's native title (session/titleChanged) in the same act as creation, so the session is findable by it (state --label, steer --label) from birth. With a build block the registration is written in the same act too. Returns the session URI and `labelled`. --check is pre-flight only: resolve the spec against the host (resolveSessionConfig) and render the effective config — provider, resolved defaults, host-unknown fields named — creating nothing and consuming no ticket; it is the read the ticket decision is made from." },
  resolve: {
    values: [...HOST, "--spec-file", "--provider", "--working-directory", "--config-file", "--property", "--query"], bools: ["--json"],
    usage: `ahp-devtunnel-cli resolve ${TGT} (--spec-file <path> | [--provider <id>] [--working-directory <uri>] [--config-file <path>]) [--property <id> [--query <text>]] [--json]`,
    notes: "READ tier. Spawn pre-flight: resolve a prospective session config against the host (resolveSessionConfig) and render the effective config WITHOUT creating a session — every value the host supplied that the spec did not (above all a host-defaulted provider, the 2026-12-18 inheritance failure) renders as its own line, and spec keys the host's schema does not know are named. --property answers one schema property's dynamic values (sessionConfigCompletions, for enumDynamic properties). Pre-flight informs the ticket; it does not replace the host's decision at create or the ticket's hash over the spec.",
  },
  automations: {
    values: [...HOST, "--provider", "--automation"], bools: ["--json"], positionals: 1,
    usage: `ahp-devtunnel-cli automations ${TGT} (list | triggers [--provider <id>] | runs --automation <ahp-automation:/…>) [--json]`,
    notes: "READ tier. Visibility into host-side work no client spawned: `list` renders the host's automation catalogue (definition, enabled, triggers, next run, run counts), `triggers` the event-trigger types available for authoring (schedule triggers are protocol-defined and do not appear), `runs` one automation's retained run history (fetchAutomationRuns pages older runs in). No automation writes: creating, editing, removing, or running an automation is not a verb here.",
  },
  "spawn-send": {
    // No --agent: spawn-send takes the agent from the spec JSON so the ticket covers it.
    values: [...HOST, "--spec-file", "--text-file", "--ticket-sha256", "--confirm-sha256", "--timeout-ms", ...ATTACH, ...MODEL], bools: ["--dry-run", "--json"],
    usage: `ahp-devtunnel-cli spawn-send ${TGT} --spec-file <path> --text-file <path> --ticket-sha256 <ticket> [--confirm-sha256 <host-bound ticket>] [--timeout-ms <ms>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--dry-run] [--json]  (agent: set "agent" in the spec JSON)`,
  },
  export: {
    values: [...HOST, "--session", "--format", "--out"], bools: ["--json"],
    usage: `ahp-devtunnel-cli export ${TGT} --session <ahp-session:/…> [--format json|md] [--out <path>] [--json]`,
    notes: "READ tier. The whole session as one document: session state (status, provider, config in force, customizations) + chat turns in order. --format json = the structured record; md (default) = a human document with a header block (session URI, host scope, exported-at, state digest). Prints to stdout unless --out names a file. Under --json the run's one JSON value is the export record itself.",
  },
  customizations: {
    values: [...HOST, "--session"], bools: ["--json"],
    usage: `ahp-devtunnel-cli customizations ${TGT} [--session <ahp-session:/…>] [--json]`,
    notes: "READ tier. Without --session: the host's agent-level customization catalogue (containers + children, enablement, load state), merged across agents the way the mobile picker merges (first agent wins an id collision). With --session: that session's customization set. Human output: one line per entry — container/leaf, type, id, on/off, one-line description.",
  },
  toggle: {
    values: [...HOST, "--confirm-sha256"], bools: ["--off", "--dry-run", "--json"], positionals: 2,
    usage: `ahp-devtunnel-cli toggle ${TGT} <sessionUri> <customizationId> [--off] --confirm-sha256 <ticket> [--dry-run] [--json]`,
    notes: "WRITE tier — the steal round's only write. Turn one customization on in a session (or off, with --off) via session/customizationToggled. The protocol replaces the entry's WHOLE enablement decision list, so the replacement is computed from a prior read (a leading session-scoped decision; existing global/workspace decisions are preserved underneath). Gates: keyed ticket in the toggle domain over the full envelope (host scope, session, customization id, target state), the write flag, and the session allowlist; canary-checked (unknown id, or already in the target state, refuses); verified by reading the effective state back — a mismatch fails the run. Mint the ticket with --dry-run (no connection is made).",
  },
  publish: {
    values: [...HOST, "--session", "--bundle", "--name", "--confirm-sha256", "--hold"], bools: ["--off", "--dry-run", "--json"],
    usage: `ahp-devtunnel-cli publish ${TGT} --session <ahp-session:/…> --bundle <dir> [--name <name>] [--off] [--hold <secs>] (--dry-run | --confirm-sha256 <ticket>) [--json]`,
    notes: "WRITE tier. Publish a customization bundle (an Open Plugins directory tree) into a session via session/activeClientSet: this client joins the session as an active client carrying the bundle as one plugin customization, and serves its files to the host over resourceList/resourceRead for the life of the run. The bundle descriptor is minimal and local: the name (from .claude-plugin/plugin.json, the directory name, or --name), the version when the manifest declares one, and a content nonce (sha256 over the file listing + contents — the protocol's change token; no manifest format or set identity is minted here). Gates: keyed ticket in the publish domain over the full envelope (host scope, session, bundle URI, name, nonce, target state, hold), the write flag, and the session allowlist; canary-checked (unknown session, or this exact bundle content already published, refuses — changed content is a new nonce and publishes as an update); verified by reading the session's customization state back (the plugin present, expanded to children when the bundle carries discoverable content) — a mismatch fails the run. A publication lives while a client holds it: --hold <secs> keeps the run connected after verification; without it the run publishes, verifies, and exits, and the host reaps the entry on its own schedule. Mint the ticket with --dry-run.",
  },
  dispose: {
    values: [...HOST, "--session", "--confirm-sha256"], bools: ["--dry-run", "--force", "--json"],
    usage: `ahp-devtunnel-cli dispose ${TGT} --session <ahp-session:/…> [--force] (--dry-run | --confirm-sha256 <ticket>) [--json]`,
    notes: "WRITE tier. DELETE a session via the disposeSession request — not archive: archive is the reversible state flag, dispose removes the session and its server-side resources. Gates: keyed ticket in the dispose domain over the envelope (host scope, session, force), the write flag, and the session allowlist; canary-checked before the request — a session with a turn in flight (in progress, or parked on input) refuses unless --force was ticketed. Verified by reading the host's catalogue back: the session gone is the success, never the request's ack alone; still listed at the deadline fails the run. A host refusal (not the owner, already gone server-side) surfaces as the host-refused error class, distinct from a transport failure. Mint the ticket with --dry-run.",
  },
  unqueue: {
    values: [...HOST, "--session", "--pending-id", "--kind", "--confirm-sha256"], bools: ["--dry-run", "--json"],
    usage: `ahp-devtunnel-cli unqueue ${TGT} --session <ahp-session:/…> --pending-id <id> [--kind queued|steering] (--dry-run | --confirm-sha256 <ticket>) [--json]`,
    notes: "WRITE tier. Remove one pending message (queued by default, or --kind steering) from a session's chat via chat/pendingMessageRemoved — the removal half of the queue surface (prompt/send --mode queue|steer sets them). The host removes only when id AND kind match, so the canary resolves the message's actual kind from chat state: an unknown id refuses, and a kind mismatch refuses naming the real kind (re-mint with it). Gates: keyed ticket in the unqueue domain over the envelope (host scope, session, pending id, kind), the write flag, and the session allowlist; verified by reading the id back out of chat state. A host refusal of the dispatch settles immediately as host-refused with the host's reason. Mint the ticket with --dry-run.",
  },
  "mark-read": {
    values: [...HOST, "--session", "--confirm-sha256"], bools: ["--unread", "--dry-run", "--json"],
    usage: `ahp-devtunnel-cli mark-read ${TGT} --session <ahp-session:/…> [--unread] (--dry-run | --confirm-sha256 <ticket>) [--json]`,
    notes: "WRITE tier. Mark a session read (or unread, with --unread) via session/isReadChanged — the protocol's read-mark, so a session read in depth here stops showing unread on shared hosts. The read verbs themselves stay READ tier and never dispatch; this verb is the explicit mark. Gates: keyed ticket in the mark-read domain over the envelope (host scope, session, target state), the write flag, and the session allowlist; canary-checked (already in the target state refuses); verified by reading the IsRead flag back. A host refusal settles immediately as host-refused with the host's reason. Mint the ticket with --dry-run.",
  },
  draft: {
    values: [...HOST, "--session", "--text-file", "--confirm-sha256"], bools: ["--clear", "--dry-run", "--json"],
    usage: `ahp-devtunnel-cli draft ${TGT} --session <ahp-session:/…> (--text-file <path> | --clear) (--dry-run | --confirm-sha256 <ticket>) [--json]`,
    notes: "WRITE tier. Set or clear a chat's host-held draft via chat/draftChanged: the draft is composed state the host holds (ChatState.draft — survives reloads, visible to other clients of the chat), never a sent turn. Clearing omits the draft field (an empty-text draft is not the clear). The text rides in a file and is never printed — outputs carry its length and sha256 only, and the dry-run envelope redacts it the same way. Gates: keyed ticket in the draft domain over the envelope (host scope, session, the text's sha256 or null for a clear), the write flag, and the session allowlist; canary-checked (setting the held text, or clearing an absent draft, refuses); verified by reading the draft back from chat state. A host refusal settles immediately as host-refused with the host's reason. Mint the ticket with --dry-run.",
  },
  "dispose-chat": {
    values: [...HOST, "--session", "--chat", "--confirm-sha256"], bools: ["--dry-run", "--force", "--json"],
    usage: `ahp-devtunnel-cli dispose-chat ${TGT} --session <ahp-session:/…> [--chat <ahp-chat:/…>] [--force] (--dry-run | --confirm-sha256 <ticket>) [--json]`,
    notes: "WRITE tier. DELETE one chat of a session via the disposeChat request — the chat-level counterpart to dispose (sessions accumulate subagent/tool/side chats; this is their removal; there is no chat archive). --chat omitted = the session's default chat, resolved at dry-run time so the ticket names the exact chat. Gates: keyed ticket in the dispose-chat domain over the envelope (host scope, session, chat, force), the write flag, and the session allowlist; canary-checked before the request — a chat with a turn in flight refuses unless --force was ticketed. Verified by reading the session's chat list back: the chat gone is the success, never the request's ack alone. Mint the ticket with --dry-run.",
  },
  reorder: {
    values: [...HOST, "--session", "--order", "--confirm-sha256"], bools: ["--dry-run", "--json"],
    usage: `ahp-devtunnel-cli reorder ${TGT} --session <ahp-session:/…> --order <id,id,…> (--dry-run | --confirm-sha256 <ticket>) [--json]`,
    notes: "WRITE tier. Reorder a chat's pending queue via chat/queuedMessagesReordered — the third leg of the queue surgery (prompt/send sets, unqueue removes, reorder permutes). The ticketed --order must name the queue's pending ids EXACTLY (a full permutation): host semantics silently ignore unknown ids and append omitted ones, so the canary refuses an order that adds, omits, duplicates, or merely repeats the current order. Gates: keyed ticket in the reorder domain over the envelope (host scope, session, the full order), the write flag, and the session allowlist; verified by reading the queue order back. A host refusal settles immediately as host-refused with the host's reason. Mint the ticket with --dry-run.",
  },
  files: {
    values: [...HOST, "--uri", "--from-file", "--out", "--source", "--destination", "--confirm-sha256", "--if-match", "--timeout"],
    bools: ["--dry-run", "--json", "--create-only", "--fail-if-exists", "--recursive"], positionals: 1,
    usage: `ahp-devtunnel-cli files ${TGT} (list|resolve|read --uri <uri> [--out <path>] | watch --uri <uri> [--recursive] [--timeout <secs>] | write --uri <uri> --from-file <path> [--create-only | --if-match <etag>] | mkdir --uri <uri> | move|copy --source <uri> --destination <uri> [--fail-if-exists] | delete --uri <uri> [--recursive]) [--dry-run | --confirm-sha256 <ticket>] [--json]`,
    notes: [
      "The file channel: host-side resources by URI (file://… or any scheme the host serves), no agent turn involved.",
      "READ tier: list (entries with hand-back-able URIs), resolve (kind/size/mtime/etag — the etag is write's --if-match source), read (bytes to --out, or text/base64 in the result with sha256), watch (wait for one change batch under a URI — createResourceWatch + subscribe, verified by resolving each changed URI; --timeout secs, default 30, timeout exits as the timeout class). A scheme the host does not serve refuses as host-refused, never as an empty directory.",
      "WRITE tier: write/mkdir/move/copy/delete are ticketed (one `files` ticket domain; the operation and every conditional — createOnly, ifMatch, failIfExists, recursive — are inside the envelope, so operations and guards are non-substitutable), gated at the transport on the exact target URI(s) (both ends for move/copy), canary-checked, and verified by readback. write's content rides in --from-file, never argv, and is never printed (sha256 + byte count only). delete's dry-run names the actual contents it would remove (entry count + names) — the ticket decision is made from the contents, not the path; recursive removal of a non-empty directory requires --recursive in the ticket, never implied.",
      "Host-side authorization is a second, independent refusal surface: a -32009 (scheme grant, fileAccess: controlled) surfaces as host-refused with the host's reason. This client never converts a refusal into granted access — there is no resourceRequest verb and no retry-around.",
      "Mint write tickets with --dry-run (it connects, canaries, and mints; it sends no write).",
    ].join("\n"),
  },
  changes: {
    values: [...HOST, "--session", "--file"], bools: ["--json"],
    usage: `ahp-devtunnel-cli changes ${TGT} --session <ahp-session:/…> [--file <path>] [--json]`,
    notes: "READ tier. List the session's changesets (scope, files, per-file state). --file <path> prints one file's content as the host serves it (the after side; the before side for a deletion; binary content is reported, not dumped). Review-marking and commit are protocol operations this verb deliberately does not expose. Templated changesets (per-turn) are listed from the catalogue but not expanded.",
  },
  cancel: {
    values: [...HOST, "--session", "--turn", "--confirm-sha256"], bools: ["--dry-run", "--json"],
    usage: `ahp-devtunnel-cli cancel ${TGT} --session <ahp-session:/…> [--turn <turnId>] (--dry-run | --confirm-sha256 <ticket>) [--json]`,
    notes: "WRITE tier. Cancel the session's in-flight turn via chat/turnCancelled and send nothing after it (stop-and-send is the composed form). --dry-run resolves the active turn when --turn is omitted and mints a keyed ticket in the cancel domain over the envelope (host scope, session, exact turn id); a live run whose active turn has moved on refuses in the canary. Gates: the ticket, the write flag, and the session allowlist; verified by reading the active turn back. A host refusal settles as host-refused with the host's reason.",
  },
  resume: {
    values: [...HOST, "--session", "--ticket-sha256"], bools: ["--dry-run", "--json"],
    usage: `ahp-devtunnel-cli resume ${TGT} --session <ahp-session:/…> --ticket-sha256 <ticket> [--dry-run] [--json]`,
    notes: "WRITE tier. Run a session's failed turn again via chat/turnResume, adding no message. A turn that ended in a resumable error (a provider limit) holds every message queued behind it, and another send only joins that queue; this is what lets it go. The failed turn is read from the session's default chat, never passed in: it must be the latest turn, in error, with a resumable error last, and no turn in flight — anything else refuses in the canary. Gates, as answer's: keyed ticket in the resume domain over the envelope (host scope, session, exact turn id), the session allowlist, and .write-enabled raised for this one call; a live run that finds a different failed turn than the ticket names is refused with the ticket unspent. Verified by the host's echo of this dispatch: the turn was reopened, not that it ended well — if the limit still stands it fails again and the queue stays held, so read state afterwards. A host refusal settles as host-refused with the host's reason. Mint the ticket with --dry-run.",
  },
  "serve-mcp": {
    values: [...HOST, "--seat", "--hosts-file", "--lifecycle-file"], bools: [],
    usage: `ahp-devtunnel-cli serve-mcp --seat <seat> (${TGT} | --hosts-file <path>) [--lifecycle-file <path>] [--wire <file>]`,
    notes: [
      "Long-lived MCP server over stdio (one JSON-RPC value per line; stdout is MCP only, diagnostics on stderr). One host connection per configured host, opened lazily through the usual direct/tunnel path.",
      "--seat is required server-start configuration, recorded in every action-log line the server emits; it is never a per-call argument. Single host: the usual --tunnel/--url targeting. Multiple hosts: --hosts-file <path> with a JSON array of {name?, tunnel?|url?, tokenFile?, noToken?, allowHostMismatch?} — never token values in the file.",
      "READ tools are free. Every write tool requires a presented per-action ticket minted outside caller control through the CLI --dry-run path; the server exposes no mint operation, no gate-answer tool, and no changeset/automation writes. Writes also need the pre-existing .write-enabled flag (the server never raises gate files) and, for session-targeted writes, the session in .write-sessions — both re-read per call.",
      "Sessions the server spawns emit lifecycle events (created/turn/input/disposed) to --lifecycle-file (default .mcp-lifecycle.jsonl in the state dir) with this server as runner of record.",
    ].join("\n"),
  },
  envelope: {
    values: [...HOST, "--seat", "--actions", "--uri", "--budget", "--expires-in", "--id"], bools: ["--json"], positionals: 1,
    usage: `ahp-devtunnel-cli envelope mint --seat <seat> ${TGT} --actions <tool,tool,…> [--uri <uri,uri,…>] [--budget <n>] [--expires-in <dur>] | envelope show [--id <envelope id>] | envelope revoke --id <envelope id> [--json]`,
    notes: [
      "Standing envelopes (Cluster H slice 2): the operator-side issuer for the MCP server's envelope authorization. mint IS the approval act (like bind-token): it writes a signed mandate into the state dir — seat, one host, covered MCP tool names, budget, expiry, and for files actions a URI allowlist — and prints the envelope id. There is deliberately no --dry-run: nothing is previewed, the mint is the act.",
      "Mintable actions are the ruled set only: the INTERACT tools (send_turn, queue_turn, unqueue, cancel_turn, answer_question, set_draft, mark_read), archive_session, publish_bundle, toggle_customization, reorder_queue, and the files constructive four (files_write, files_mkdir, files_move, files_copy — these REQUIRE --uri). new_session, dispose_session, dispose_chat, and files_delete are never enveloped: minting one that names them refuses. Defaults: budget 200, expiry 24h.",
      "show lists envelopes with status (active/expired/revoked/exhausted) and spend counts; revoke drops the marker the server checks on every call — a revoked (or deleted, or expired, or exhausted) envelope authorizes nothing further, and there is no ticketless fallback: the per-action ticket path is unchanged.",
    ].join("\n"),
  },
  exec: {
    values: [...HOST, "--ticket-sha256", "--confirm-sha256", "--timeout-ms", "--agent", ...MODEL], bools: ["--dry-run", "--json"], positionals: 1,
    usage: `ahp-devtunnel-cli exec ${TGT} <text> [--agent <ahp-agent:/…>] [--model <id>] --ticket-sha256 <ticket> [--confirm-sha256 <digest>] [--timeout-ms <ms>] [--dry-run] [--json]`,
    notes: "One-shot question: spawn a session, send <text> as one turn, wait for the turn to settle, print the reply + the session URI, then ARCHIVE the session (the protocol has no delete verb — archive is the dispose). Composes the spawn-send machinery; the spawn-send ticket covers the whole composite (spec + text digests; a policy-mode host also requires --confirm-sha256). If the turn does not settle in time the run fails and the session is left unarchived, named in the error.",
  },
  // Cross-developer lane verbs (local lane workspace; no host connection). See docs/lanes.md.
  "lane-init": { values: ["--root", "--config-file"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-init --root <dir> --config-file <path> [--json]" },
  "lane-open": { values: ["--root"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-open --root <dir> [--json]" },
  "lane-status": { values: ["--root"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-status --root <dir> [--json]" },
  "lane-post": {
    values: ["--root", "--class", "--body-type", "--body-file", "--expires-in", "--tier-claim"], bools: ["--json"],
    usage: "ahp-devtunnel-cli lane-post --root <dir> --class presence|notify --body-type <type> --body-file <path> [--expires-in <secs>] [--tier-claim <T0..T3>] [--json]",
  },
  "lane-propose": { values: ["--root", "--proposal-file", "--expires-in"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-propose --root <dir> --proposal-file <path> [--expires-in <secs>] [--json]" },
  "lane-leg": { values: ["--root", "--proposal-id"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-leg --root <dir> --proposal-id <id> [--json]" },
  "lane-sync": {
    values: ["--root"], bools: ["--audit", "--json"], usage: "ahp-devtunnel-cli lane-sync --root <dir> [--audit] [--json]",
    notes: "Prints each processed entry as exactly `admitted` or `refused` plus its opaque corr_id. --audit (local only) adds the private audit code and computed tier, read back from this side's private audit store by corr_id.",
  },
  "lane-receipts": { values: ["--root"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-receipts --root <dir> [--json]" },
  "lane-audit": { values: ["--root", "--corr-id"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-audit --root <dir> [--corr-id <id>] [--json]" },
  "lane-attestation-post": { values: ["--root", "--payload-file"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-attestation-post --root <dir> --payload-file <path> [--json]" },
  "lane-revocation-post": { values: ["--root", "--payload-file"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-revocation-post --root <dir> --payload-file <path> [--json]" },
  "lane-render": { values: ["--root", "--corr-id"], bools: ["--json"], usage: "ahp-devtunnel-cli lane-render --root <dir> --corr-id <id> [--json]" },
};

/** Top-level help grouping (P1): verbs grouped by what they operate
 *  on, one line each. generalUsage renders these groups in order and
 *  appends an "Other" group for any command not listed here, so a new
 *  verb can never silently vanish from help. */
export const COMMAND_GROUPS: readonly { name: string; commands: readonly string[] }[] = [
  { name: "Sessions", commands: ["state", "sessions", "export", "archive", "toggle", "publish", "dispose", "dispose-chat", "mark-read"] },
  { name: "Turns", commands: ["prompt", "send", "steer", "cancel", "resume", "unqueue", "reorder", "draft", "spawn", "spawn-send", "exec", "wait", "watch"] },
  { name: "Answering", commands: ["gates", "answer", "attend"] },
  { name: "Harness", commands: ["models", "agents", "customizations", "changes", "files", "read", "fanout", "term", "events", "registry-advance", "resolve", "automations"] },
  { name: "Hosts", commands: ["serve-mcp", "envelope", "auth", "hosts", "probe", "sync", "enrich", "health", "bind-token", "connect", "disconnect", "connection"] },
  { name: "Lane", commands: ["lane-init", "lane-open", "lane-status", "lane-post", "lane-propose", "lane-leg", "lane-sync", "lane-receipts", "lane-audit", "lane-attestation-post", "lane-revocation-post", "lane-render"] },
];

export class FlagError extends Error {
  constructor(message: string, readonly usage: string) { super(message); this.name = "FlagError"; }
}

const isFlag = (s: string | undefined): boolean => s !== undefined && s.startsWith("--");

/** Validate `rest` (argv after the command) against the command's flag
 *  spec. Throws FlagError on the first problem. Unknown commands are not
 *  validated here (main prints the general usage for those). */
export function validateFlags(cmd: string, rest: readonly string[]): void {
  if (!Object.hasOwn(COMMANDS, cmd)) return;
  const spec = COMMANDS[cmd];
  const seen = new Set<string>();
  let positionals = 0;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (!isFlag(tok)) {
      positionals++;
      if (positionals > (spec.positionals ?? 0)) throw new FlagError(`unexpected argument: ${JSON.stringify(tok)}`, spec.usage);
      continue;
    }
    const name = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
    if (tok.includes("=")) throw new FlagError(`use "${name} <value>", not "${tok}"`, spec.usage);
    if (seen.has(name)) throw new FlagError(`${name} given more than once`, spec.usage);
    seen.add(name);
    if (spec.values.includes(name)) {
      const v = rest[i + 1];
      if (v === undefined || isFlag(v)) throw new FlagError(`${name} requires a value`, spec.usage);
      i++;
    } else if (spec.bools.includes(name) || ((name === "--allow-host-mismatch" || name === "--no-token") && spec.values.includes("--url"))) {
      // --allow-host-mismatch and --no-token: valid on every --url
      // command (see HOST above). --no-token is the
      // explicit opt-in to a tokenless direct connection; it never
      // combines with any token source (checked in resolveHost).
    } else {
      throw new FlagError(`unknown or unsupported flag for ${cmd}: ${name}`, spec.usage);
    }
  }
  if (seen.has("--effort") && !seen.has("--model")) throw new FlagError("--effort requires --model", spec.usage);
}
