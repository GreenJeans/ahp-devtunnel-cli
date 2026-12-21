/** MCP protocol core for `serve-mcp` (Cluster H slice 1).
 *
 *  Hand-rolled JSON-RPC 2.0, no SDK dependency: initialize,
 *  notifications/initialized, ping, tools/list, tools/call, and
 *  notifications/cancelled. Transport-agnostic — the stdio framing
 *  lives in ./stdio.ts; this module is the publishable core (tool
 *  shapes in, tool results out) with no fleet policy in it.
 *
 *  Refusal discipline: a tool that refuses (missing ticket, gate
 *  closed, host said no) returns an MCP result with isError:true
 *  carrying the stated reason and the error class — never a JSON-RPC
 *  protocol error, which is reserved for malformed requests and
 *  unknown methods/tools. Nothing here retries anything. */

export interface ToolProgress {
  /** Send a notifications/progress for this call (no-op when the
   *  caller sent no progressToken). */
  report(message: string, progress?: number, total?: number): void;
}

export interface ToolCallContext {
  signal: AbortSignal;
  progress: ToolProgress;
}

export interface ToolResult {
  structured: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** READ tools are free; every write tool in slice 1 requires a
   *  presented per-action ticket (enforced in the tool layer). */
  write: boolean;
  run(args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolResult>;
}

/** A refusal a tool raises deliberately: error class + stated reason
 *  survive into the isError result verbatim. */
export class ToolRefusal extends Error {
  constructor(readonly errorClass: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "ToolRefusal";
  }
}

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"] as const;

export interface McpServerInfo { name: string; version: string }

type Json = Record<string, unknown>;

export class McpCore {
  private inflight = new Map<string | number, AbortController>();
  constructor(
    private readonly tools: ToolDef[],
    private readonly info: McpServerInfo,
    private readonly send: (msg: Json) => void,
  ) {}

  toolTable(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
    return this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  }

  /** Handle one parsed JSON-RPC message. Responses are sent via the
   *  constructor's send callback; notifications get no response.
   *  tools/call runs concurrently with later messages (a blocking
   *  send_turn must not stall ping or a cancel notification). */
  handle(msg: unknown): void {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      this.send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: not a JSON-RPC object" } });
      return;
    }
    const m = msg as Json;
    const id = m.id as string | number | undefined;
    const method = m.method;
    if (typeof method !== "string") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, error: { code: -32600, message: "invalid request: method must be a string" } });
      return;
    }
    if (id === undefined) {
      // Notification.
      if (method === "notifications/cancelled") {
        const params = (m.params ?? {}) as Json;
        const rid = params.requestId as string | number | undefined;
        if (rid !== undefined) this.inflight.get(rid)?.abort();
      }
      return; // initialized and anything else: accepted, no reply
    }
    const params = (m.params ?? {}) as Json;
    switch (method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
        const version = asked && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
        this.send({
          jsonrpc: "2.0", id,
          result: {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: this.info,
          },
        });
        return;
      }
      case "ping":
        this.send({ jsonrpc: "2.0", id, result: {} });
        return;
      case "tools/list":
        this.send({ jsonrpc: "2.0", id, result: { tools: this.toolTable() } });
        return;
      case "tools/call": {
        void this.callTool(id, params);
        return;
      }
      default:
        this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  }

  private async callTool(id: string | number, params: Json): Promise<void> {
    const name = params.name;
    const tool = typeof name === "string" ? this.tools.find((t) => t.name === name) : undefined;
    if (!tool) {
      this.send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${String(name)}` } });
      return;
    }
    const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments))
      ? params.arguments as Record<string, unknown> : {};
    const meta = (params._meta && typeof params._meta === "object") ? params._meta as Json : {};
    const progressToken = meta.progressToken as string | number | undefined;
    const ac = new AbortController();
    this.inflight.set(id, ac);
    const progress: ToolProgress = {
      report: (message, progress, total) => {
        if (progressToken === undefined) return;
        this.send({
          jsonrpc: "2.0", method: "notifications/progress",
          params: { progressToken, progress: progress ?? 0, ...(total !== undefined ? { total } : {}), message },
        });
      },
    };
    try {
      const r = await tool.run(args, { signal: ac.signal, progress });
      this.send({
        jsonrpc: "2.0", id,
        result: {
          content: [{ type: "text", text: JSON.stringify(r.structured) }],
          structuredContent: r.structured,
          ...(r.isError ? { isError: true } : {}),
        },
      });
    } catch (e) {
      const structured = e instanceof ToolRefusal
        ? { error: e.errorClass, message: e.message, ...e.extra }
        : { error: "host-error", message: e instanceof Error ? e.message : String(e) };
      this.send({
        jsonrpc: "2.0", id,
        result: {
          content: [{ type: "text", text: JSON.stringify(structured) }],
          structuredContent: structured,
          isError: true,
        },
      });
    } finally {
      this.inflight.delete(id);
    }
  }
}
