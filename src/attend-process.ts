/** Is the process a lock names really an attend for this target?
 *
 *  A pid alone proves nothing: after a crash or a reboot the number a lock
 *  names can be free, or belong to something else entirely. "Alive" is
 *  therefore only the first question; the second is what the process is,
 *  read from its command line (/proc on Linux, `ps` on other POSIX systems,
 *  the process table on Windows).
 *
 *  An attend is a Node process whose arguments hold the `attend` command and
 *  a `--url` / `--tunnel` target. The entry file's name is not part of the
 *  test: an install can call it anything. An attend for a DIFFERENT target is
 *  not this lock's holder either (its pid was reused). */
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseDirectUrl } from "./direct.js";

/** `unknown`: alive, but its command line cannot be read. */
export type PidIdentity = "dead" | "attend" | "other" | "unknown";

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}

const PROBE: ExecFileSyncOptionsWithStringEncoding = { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };

/** The process's arguments; [] when it has none (a kernel thread, a zombie),
 *  null when they cannot be read. */
export function processArgs(pid: number): string[] | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    if (process.platform === "win32") {
      // Name first: a protected process hides its command line, never its name.
      const [name = "", line = ""] = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.Name; $p.CommandLine }`], PROBE).split(/\r?\n/);
      if (line.trim()) return splitCommandLine(line);
      return name.trim() && !isNode(name.trim()) ? [name.trim()] : null;
    }
    const line = execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], PROBE).trim();
    return line ? splitCommandLine(line) : null;
  } catch { return null; }
}

/** Split a command line on blanks, keeping double-quoted parts whole. */
export function splitCommandLine(line: string): string[] {
  return (line.match(/(?:"[^"]*"|[^\s"])+/g) ?? []).map((t) => t.replaceAll('"', ""));
}

const isNode = (file: string): boolean => {
  const name = basename(file.replaceAll("\\", "/")).toLowerCase().replace(/\.exe$/, "");
  return name === "node" || name === "nodejs" || name === basename(process.execPath.replaceAll("\\", "/")).toLowerCase().replace(/\.exe$/, "");
};

/** Do these arguments run attend against `target` (attend's own target
 *  string: a normalized URL, or `tunnel:<id>`)? */
export function isAttendArgs(args: string[], target: string): boolean {
  const cmd = args.indexOf("attend");
  // A path with blanks splits apart in a `ps` line: look for Node anywhere before the command.
  if (cmd < 1 || !args.slice(0, cmd).some(isNode)) return false;
  const after = (flag: string): string | undefined => { const i = args.indexOf(flag, cmd); return i === -1 ? undefined : args[i + 1]; };
  const tunnel = after("--tunnel"), url = after("--url");
  if (tunnel !== undefined) return `tunnel:${tunnel}` === target;
  if (url === undefined) return false;
  try { return parseDirectUrl(url).url === target; } catch { return true; } // an attend, target unreadable: honor it
}

/** What the process with this pid is, as far as `target`'s lock goes. */
export function identifyPid(pid: number, target: string): PidIdentity {
  if (!pidAlive(pid)) return "dead";
  const args = processArgs(pid);
  if (args === null) return pidAlive(pid) ? "unknown" : "dead"; // it may have ended while being read
  return isAttendArgs(args, target) ? "attend" : "other";
}
