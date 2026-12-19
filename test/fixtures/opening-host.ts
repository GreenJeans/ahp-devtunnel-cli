/** Fake AHP host for opening-turn tests and the opening sitting (D-0393).
 *
 *  A loopback WebSocketServer speaking enough AHP for `spawn-send` and
 *  `send` to run end to end: initialize, subscribe (snapshots from the
 *  sessions/chats it created), createSession (with a default chat),
 *  createChat, dispatchAction (echoed; a `chat/turnStarted` is completed
 *  with `chat/turnComplete` after `settleMs`, so the turn settles).
 *
 *  Fault knobs (mutable between runs):
 *  - `refuseNext`: the next N upgrade requests get HTTP 503 (transient).
 *  - `unauthorizedNext`: the next N get 401 (not transient).
 *  - `dropOnCreate`: close the socket instead of answering createSession.
 *  Counters: `conns` (upgrade attempts), `frames` (method + channel). */
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";

export interface OpeningHost {
  port: number;
  url: string;
  token: string;
  refuseNext: number;
  unauthorizedNext: number;
  dropOnCreate: boolean;
  settleMs: number;
  conns: number;
  frames: { method: string; channel: string }[];
  close(): Promise<void>;
}

export async function startOpeningHost(token = "opening-token-5521"): Promise<OpeningHost> {
  const created = new Map<string, Record<string, unknown>>();
  const host: OpeningHost = {
    port: 0, url: "", token, refuseNext: 0, unauthorizedNext: 0, dropOnCreate: false, settleMs: 30, conns: 0, frames: [],
    close: () => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }),
  };
  const wss = new WebSocketServer({
    port: 0, host: "127.0.0.1",
    verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
      host.conns++;
      if (host.refuseNext > 0) { host.refuseNext--; return cb(false, 503); }
      if (host.unauthorizedNext > 0) { host.unauthorizedNext--; return cb(false, 401); }
      cb(info.req.headers.authorization === `Bearer ${token}`, 401);
    },
  });
  await new Promise<void>((r) => wss.on("listening", r));
  host.port = (wss.address() as { port: number }).port;
  host.url = `ws://127.0.0.1:${host.port}`;
  wss.on("connection", (ws: WebSocket) => {
    let serverSeq = 1;
    const reply = (id: unknown, result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    const emit = (channel: string, action: unknown, origin?: unknown) =>
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel, action, serverSeq: ++serverSeq, ...(origin ? { origin } : {}) } }));
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as { id?: number; method?: string; params?: { channel?: string; chat?: string; action?: { type?: string; turnId?: string }; clientSeq?: number; provider?: string } };
      const ch = f.params?.channel ?? "";
      if (f.method && f.method !== "initialize") host.frames.push({ method: f.method, channel: ch });
      switch (f.method) {
        case "initialize": return reply(f.id, { protocolVersion: "1.0.0", serverSeq: 1, snapshots: [] });
        case "subscribe": {
          const state = created.get(ch);
          return reply(f.id, state ? { snapshot: { state, serverSeq } } : {});
        }
        case "createSession": {
          if (host.dropOnCreate) { ws.terminate(); return; }
          const chat = `ahp-chat:/default-${created.size}`;
          created.set(chat, { resource: chat, turns: [] });
          created.set(ch, { resource: ch, provider: f.params?.provider ?? "copilotcli", title: "", status: 1, lifecycle: "ready", activeClients: [], chats: [{ resource: chat }], defaultChat: chat, customizations: [] });
          return reply(f.id, {});
        }
        case "createChat": {
          const chat = f.params?.chat ?? `ahp-chat:/c-${created.size}`;
          created.set(chat, { resource: chat, turns: [] });
          return reply(f.id, {});
        }
        case "dispatchAction": {
          const action = f.params!.action!;
          emit(ch, action, { clientId: "x", clientSeq: f.params!.clientSeq });
          if (action.type === "chat/turnStarted" && action.turnId) {
            const turnId = action.turnId;
            setTimeout(() => { if (ws.readyState === ws.OPEN) emit(ch, { type: "chat/turnComplete", turnId, duration: host.settleMs }); }, host.settleMs);
          }
          return;
        }
        default: if (f.id !== undefined) reply(f.id, {});
      }
    });
  });
  return host;
}
