/** Stdio transport for serve-mcp: one JSON value per line on stdin,
 *  one JSON value per line on stdout. Stdout carries MCP JSON-RPC
 *  only — every human diagnostic goes to stderr. */
import type { McpCore } from "./core.js";

export function serveStdio(core: McpCore, input: NodeJS.ReadableStream, writeLine: (line: string) => void, warn: (s: string) => void): Promise<void> {
  return new Promise((resolve) => {
    let buf = "";
    input.setEncoding?.("utf8");
    input.on("data", (chunk: string | Buffer) => {
      buf += chunk.toString();
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: unknown;
        try { msg = JSON.parse(line); }
        catch {
          writeLine(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error: line is not JSON" } }));
          continue;
        }
        try { core.handle(msg); }
        catch (e) { warn(`serve-mcp: handler error: ${e instanceof Error ? e.message : String(e)}`); }
      }
    });
    input.on("end", () => resolve());
    input.on("error", (e) => { warn(`serve-mcp: stdin error: ${(e as Error).message}`); resolve(); });
  });
}
