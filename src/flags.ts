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
const ATTACH = ["--attach-file", "--attach-sha256"] as const;
const MODEL = ["--model", "--effort"] as const;

export const COMMANDS: Record<string, CommandFlags> = {
  auth: { values: [], bools: [], usage: "ahp-devtunnel-cli auth" },
  hosts: { values: [], bools: ["--json"], usage: "ahp-devtunnel-cli hosts [--json]" },
  health: { values: [], bools: ["--json"], usage: "ahp-devtunnel-cli health [--json]" },
  connect: { values: [], bools: [], usage: "ahp-devtunnel-cli connect" },
  disconnect: { values: [], bools: [], usage: "ahp-devtunnel-cli disconnect" },
  connection: { values: [], bools: [], usage: "ahp-devtunnel-cli connection" },
  probe: { values: [T], bools: ["--json"], usage: "ahp-devtunnel-cli probe [--tunnel <name|id>] [--json]" },
  sync: { values: [T], bools: ["--dry-run", "--json"], usage: "ahp-devtunnel-cli sync --dry-run [--tunnel <name|id>] [--json]" },
  enrich: { values: [T, "--sessions-file", "--out"], bools: ["--json"], usage: "ahp-devtunnel-cli enrich [--tunnel <name|id>] [--sessions-file <path>] [--out <path>] [--json]" },
  read: { values: [T, "--session", "--turns", "--out"], bools: ["--json"], usage: "ahp-devtunnel-cli read --tunnel <name|id> --session <ahp-session:/…> [--turns <n>] [--out <path>] [--json]" },
  fanout: { values: [T, "--anchor"], bools: ["--json"], usage: "ahp-devtunnel-cli fanout --tunnel <name|id> --anchor <ahp-session:/…> [--json]" },
  models: { values: [T], bools: ["--json"], usage: "ahp-devtunnel-cli models --tunnel <name|id> [--json]" },
  agents: { values: [T, "--session"], bools: ["--json"], usage: "ahp-devtunnel-cli agents --tunnel <name|id> [--session <uri>] [--json]" },
  wait: { values: [T, "--session", "--until", "--timeout"], bools: ["--json"], usage: "ahp-devtunnel-cli wait --tunnel <name|id> --session <ahp-session:/…> [--until idle|input-needed|any] [--timeout <secs>] [--json]" },
  prompt: {
    values: [T, "--session", "--text-file", "--confirm-sha256", "--expect-title", ...ATTACH, ...MODEL, "--agent", "--mode"], bools: ["--dry-run", "--json"],
    usage: "ahp-devtunnel-cli prompt --tunnel <name|id> --session <ahp-session:/…> --text-file <path> (--dry-run | --confirm-sha256 <hex>) [--expect-title <title>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send] [--json]",
  },
  send: {
    values: [T, "--session", "--text-file", "--ticket-sha256", "--expect-title", ...ATTACH, ...MODEL, "--agent", "--mode"], bools: ["--dry-run", "--json"],
    usage: "ahp-devtunnel-cli send --tunnel <name|id> --session <ahp-session:/…> --text-file <path> --ticket-sha256 <hex> [--expect-title <title>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--agent <name|id|uri>] [--mode immediate|queue|steer|stop-and-send] [--dry-run] [--json]",
  },
  archive: {
    values: [T, "--session", "--confirm-sha256", "--expect-title"], bools: ["--dry-run", "--unarchive", "--json"],
    usage: "ahp-devtunnel-cli archive --tunnel <name|id> --session <ahp-session:/…> [--unarchive] (--dry-run | --confirm-sha256 <hex>) [--expect-title <title>] [--json]",
  },
  spawn: { values: [T, "--spec-file", "--ticket-sha256"], bools: ["--dry-run", "--json"], usage: "ahp-devtunnel-cli spawn --tunnel <name|id> --spec-file <path> --ticket-sha256 <hex> [--dry-run] [--json]" },
  "spawn-send": {
    // No --agent: spawn-send takes the agent from the spec JSON so the ticket hash covers it.
    values: [T, "--spec-file", "--text-file", "--ticket-sha256", "--timeout-ms", ...ATTACH, ...MODEL], bools: ["--dry-run", "--json"],
    usage: "ahp-devtunnel-cli spawn-send --tunnel <name|id> --spec-file <path> --text-file <path> --ticket-sha256 <hex> [--timeout-ms <ms>] [--attach-file <path> --attach-sha256 <hex>] [--model <id> [--effort <level>]] [--dry-run] [--json]  (agent: set \"agent\" in the spec JSON)",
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
