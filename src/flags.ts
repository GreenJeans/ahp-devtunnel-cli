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
}

const T = "--tunnel";
/** Host targeting: a Dev Tunnel (--tunnel) or a direct WebSocket URL
 *  (--url, with --token-file or env AHP_DEVTUNNEL_TOKEN). Mutually
 *  exclusive; checked in cli.ts (resolveHost). */
const HOST = [T, "--url", "--token-file"] as const;
const TGT = "(--tunnel <name|id> | --url <ws(s)://host:port> [--token-file <path>])";
const TGT_OPT = "[--tunnel <name|id> | --url <ws(s)://host:port> [--token-file <path>]]";
const ATTACH = ["--attach-file", "--attach-sha256"] as const;
const MODEL = ["--model", "--effort"] as const;

export const COMMANDS: Record<string, CommandFlags> = {
  auth: { values: [], bools: [], usage: "ahp-devtunnel-cli auth" },
  hosts: { values: [], bools: ["--json"], usage: "ahp-devtunnel-cli hosts [--json]" },
  health: { values: [], bools: ["--json"], usage: "ahp-devtunnel-cli health [--json]" },
  connect: { values: [], bools: [], usage: "ahp-devtunnel-cli connect" },
  disconnect: { values: [], bools: [], usage: "ahp-devtunnel-cli disconnect" },
  connection: { values: [], bools: [], usage: "ahp-devtunnel-cli connection" },
  probe: { values: [...HOST], bools: ["--json"], usage: `ahp-devtunnel-cli probe ${TGT_OPT} [--json]` },
  sync: { values: [...HOST], bools: ["--dry-run", "--json"], usage: `ahp-devtunnel-cli sync --dry-run ${TGT_OPT} [--json]` },
  enrich: { values: [...HOST, "--sessions-file", "--out"], bools: ["--json"], usage: `ahp-devtunnel-cli enrich ${TGT_OPT} [--sessions-file <path>] [--out <path>] [--json]` },
  read: { values: [...HOST, "--session", "--turns", "--out"], bools: ["--json"], usage: `ahp-devtunnel-cli read ${TGT} --session <ahp-session:/…> [--turns <n>] [--out <path>] [--json]` },
  fanout: { values: [...HOST, "--anchor"], bools: ["--json"], usage: `ahp-devtunnel-cli fanout ${TGT} --anchor <ahp-session:/…> [--json]` },
  models: { values: [...HOST], bools: ["--json"], usage: `ahp-devtunnel-cli models ${TGT} [--json]` },
  agents: { values: [...HOST, "--session"], bools: ["--json"], usage: `ahp-devtunnel-cli agents ${TGT} [--session <uri>] [--json]` },
  wait: { values: [...HOST, "--session", "--until", "--timeout"], bools: ["--json"], usage: `ahp-devtunnel-cli wait ${TGT} --session <ahp-session:/…> [--until idle|input-needed|gate|any] [--timeout <secs>] [--json]` },
  watch: {
    values: [...HOST, "--session", "--until", "--timeout", "--max-events"], bools: ["--jsonl", "--include-deltas", "--follow"],
    usage: `ahp-devtunnel-cli watch ${TGT} --session <ahp-session:/…> [--until idle|input-needed|gate|any] [--timeout <secs> | --follow] [--max-events <n>] [--include-deltas] [--jsonl]`,
  },
  term: { values: [...HOST, "--terminal", "--lines", "--max-bytes"], bools: ["--raw", "--json"], usage: `ahp-devtunnel-cli term ${TGT} --terminal <ahp-terminal:/…|agenthost-terminal:/…> [--lines <n>] [--max-bytes <n>] [--raw] [--json]` },
  gates: { values: [...HOST, "--session"], bools: ["--json"], usage: `ahp-devtunnel-cli gates ${TGT} --session <ahp-session:/…> [--json]` },
  sessions: { values: [...HOST, "--session", "--policy"], bools: ["--blocked", "--json"], usage: `ahp-devtunnel-cli sessions ${TGT} [--blocked | --session <ahp-session:/…>] [--policy <attend policy path>] [--json]` },
  attend: {
    values: [...HOST, "--policy", "--max-cycles"], bools: ["--dry-run", "--json"],
    usage: "ahp-devtunnel-cli attend (--tunnel <id> | --url <ws(s)://host:port> [--token-file <path>]) [--policy <path>] [--dry-run] [--max-cycles <n>] [--json]",
  },
  answer: {
    values: [...HOST, "--session", "--gate", "--answer-file", "--ticket-sha256"], bools: ["--dry-run", "--json"],
    usage: "ahp-devtunnel-cli answer (--tunnel <id> | --url <ws(s)://host:port> [--token-file <path>]) --session <ahp-session:/…> --gate <id> --answer-file <path> --ticket-sha256 <hex> [--dry-run] [--json]",
  },
  prompt: {
    values: [...HOST, "--session", "--text-file", "--confirm-sha256", "--expect-title", ...ATTACH, ...MODEL, "--agent", "--mode"], bools: ["--dry-run", "--json"],
    usage: `ahp-devtunnel-cli prompt ${TGT} --session <ahp-session:/…> --text-file <path> (--dry-run | --confirm-sha256 <hex>) [--expect-title <title>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send] [--json]`,
  },
  send: {
    values: [...HOST, "--session", "--text-file", "--ticket-sha256", "--confirm-sha256", "--expect-title", ...ATTACH, ...MODEL, "--agent", "--mode"], bools: ["--dry-run", "--json"],
    usage: `ahp-devtunnel-cli send ${TGT} --session <ahp-session:/…> --text-file <path> --ticket-sha256 <hex> [--confirm-sha256 <host-bound hex>] [--expect-title <title>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send] [--dry-run] [--json]`,
  },
  archive: {
    values: [...HOST, "--session", "--confirm-sha256", "--expect-title"], bools: ["--dry-run", "--unarchive", "--json"],
    usage: `ahp-devtunnel-cli archive ${TGT} --session <ahp-session:/…> [--unarchive] (--dry-run | --confirm-sha256 <hex>) [--expect-title <title>] [--json]`,
  },
  spawn: { values: [...HOST, "--spec-file", "--ticket-sha256", "--confirm-sha256"], bools: ["--dry-run", "--json"], usage: `ahp-devtunnel-cli spawn ${TGT} --spec-file <path> --ticket-sha256 <hex> [--confirm-sha256 <host-bound hex>] [--dry-run] [--json]` },
  "spawn-send": {
    // No --agent: spawn-send takes the agent from the spec JSON so the ticket hash covers it.
    values: [...HOST, "--spec-file", "--text-file", "--ticket-sha256", "--confirm-sha256", "--timeout-ms", ...ATTACH, ...MODEL], bools: ["--dry-run", "--json"],
    usage: `ahp-devtunnel-cli spawn-send ${TGT} --spec-file <path> --text-file <path> --ticket-sha256 <hex> [--confirm-sha256 <host-bound hex>] [--timeout-ms <ms>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--dry-run] [--json]  (agent: set "agent" in the spec JSON)`,
  },
};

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
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (!isFlag(tok)) throw new FlagError(`unexpected argument: ${JSON.stringify(tok)}`, spec.usage);
    const name = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
    if (tok.includes("=")) throw new FlagError(`use "${name} <value>", not "${tok}"`, spec.usage);
    if (seen.has(name)) throw new FlagError(`${name} given more than once`, spec.usage);
    seen.add(name);
    if (spec.values.includes(name)) {
      const v = rest[i + 1];
      if (v === undefined || isFlag(v)) throw new FlagError(`${name} requires a value`, spec.usage);
      i++;
    } else if (!spec.bools.includes(name)) {
      throw new FlagError(`unknown or unsupported flag for ${cmd}: ${name}`, spec.usage);
    }
  }
  if (seen.has("--effort") && !seen.has("--model")) throw new FlagError("--effort requires --model", spec.usage);
}
