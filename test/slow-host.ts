/** Host double for reads that cannot finish: a local WebSocketServer that
 *  works through its requests one at a time, each taking as long as the test
 *  says, or never answers some at all. It keeps the facts the tests assert
 *  on: which read connections are open, and what was asked on them. */
import { WebSocketServer, type WebSocket } from "ws";

export const IDLE = 1, BUSY = 8, INPUT = 24, ARCHIVED = 64;
export const TOKEN = "slow-host-token-3307";
export const chatOf = (uri: string): string => `ahp-chat:/${uri.split("/").pop()}`;
export const toolGate = (turnId: string, id: string) => ({ activeTurn: { id: turnId, startedAt: "2026-12-26T08:00:00.000Z", message: {}, responseParts: [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: id, toolName: "bash", displayName: "Bash", toolInput: `echo ${id}`, options: [{ id: "allow-once", label: "Allow once", kind: "approve" }] } }], usage: undefined } });

/** `role` is null until the connection has said what it is (initialize). */
export interface Conn { ws: WebSocket; role: "follow" | "read" | null; open: boolean; asked: { method: string; channel: string }[] }

export class SlowHost {
  readonly states = new Map<string, any>();
  /** Sessions in listing order. */
  readonly listed: string[] = [];
  readonly gone = new Set<string>();
  readonly conns: Conn[] = [];
  /** Work per subscribe; requests of all connections queue behind each other. */
  subscribeMs = 0;
  pageSize = 100;
  /** Never answer the listing from this page on (0 = not at all). */
  listHangsFromPage = Infinity;
  /** Never answer a subscribe to these channels. */
  readonly stuck = new Set<string>();
  /** Drop a read connection once it has asked for this many subscribes. */
  dropAfterSubscribes = Infinity;
  private wss!: WebSocketServer; port = 0;
  private work: Promise<void> = Promise.resolve();

  add(uri: string, status = IDLE, chat: Record<string, unknown> = {}): void {
    this.states.set(uri, { resource: uri, provider: "copilotcli", title: uri, status, lifecycle: "ready", activeClients: [], chats: [{ resource: chatOf(uri) }], defaultChat: chatOf(uri), customizations: [] });
    this.states.set(chatOf(uri), { resource: chatOf(uri), turns: [], ...chat });
    this.listed.push(uri);
  }
  /** Open a gate on a session and push its summary change to every follower. */
  raiseGate(uri: string, gateId: string, turnId = "turn-1"): void {
    this.states.set(uri, { ...this.states.get(uri), status: INPUT });
    this.states.set(chatOf(uri), { ...this.states.get(chatOf(uri)), ...toolGate(turnId, gateId) });
    this.touch(uri);
  }
  touch(uri: string): void {
    for (const c of this.conns) if (c.role === "follow" && c.open) c.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "root/sessionSummaryChanged", params: { channel: "ahp-root://", session: uri, changes: { status: this.states.get(uri).status } } }));
  }
  get reads(): Conn[] { return this.conns.filter((c) => c.role === "read"); }
  get url(): string { return `ws://127.0.0.1:${this.port}`; }

  async start(): Promise<void> {
    this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1", verifyClient: (i: any, cb: any) => cb(i.req.headers.authorization === `Bearer ${TOKEN}`, 401) });
    await new Promise<void>((r) => this.wss.on("listening", r));
    this.port = (this.wss.address() as { port: number }).port;
    this.wss.on("connection", (ws: WebSocket) => {
      const conn: Conn = { ws, role: null, open: true, asked: [] };
      this.conns.push(conn); let subscribes = 0;
      ws.on("close", () => { conn.open = false; });
      const send = (o: Record<string, unknown>) => { if (ws.readyState === 1) ws.send(JSON.stringify({ jsonrpc: "2.0", ...o })); };
      ws.on("message", (data) => {
        const f = JSON.parse(data.toString()) as { id?: number; method: string; params?: { channel?: string; clientId?: string; cursor?: string } };
        const channel = f.params?.channel ?? "";
        if (f.method !== "initialize" && f.method !== "ping") conn.asked.push({ method: f.method, channel });
        if (f.method === "initialize") {
          conn.role = f.params?.clientId?.includes("attend-follow") ? "follow" : "read";
          return send({ id: f.id, result: { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] } });
        }
        if (f.method === "listSessions") {
          const from = Number(f.params?.cursor ?? 0);
          if (from / this.pageSize + 1 >= this.listHangsFromPage) return;
          const items = this.listed.slice(from, from + this.pageSize).map((u) => ({ resource: u, provider: "copilotcli", title: u, status: this.states.get(u).status, createdAt: "2026-12-26T07:00:00.000Z", modifiedAt: "2026-12-26T08:00:00.000Z" }));
          return send({ id: f.id, result: { items, ...(from + this.pageSize < this.listed.length ? { nextCursor: String(from + this.pageSize) } : {}) } });
        }
        if (f.method === "subscribe") {
          if (++subscribes > this.dropAfterSubscribes) return ws.terminate();
          if (this.stuck.has(channel)) return;
          if (this.gone.has(channel)) return send({ id: f.id, error: { code: -32001, message: `No agent for session: ${channel}` } });
          const answer = () => { const s = this.states.get(channel); send({ id: f.id, result: s ? { snapshot: { state: structuredClone(s), serverSeq: 1 } } : {} }); };
          if (!this.subscribeMs) return answer();
          // Like a real host, it does not notice that whoever asked has gone.
          this.work = this.work.then(() => new Promise((r) => setTimeout(r, this.subscribeMs))).then(answer);
          return;
        }
        if (f.id !== undefined) send({ id: f.id, result: {} });
      });
    });
  }
  async stop(): Promise<void> { for (const c of this.wss.clients) c.terminate(); await new Promise<void>((r) => this.wss.close(() => r())); }
}

export async function until(pred: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 10)); }
}
