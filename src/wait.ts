/** `cli wait`: block until a session reaches a target status (2026-12-03).
 *  READ tier only (subscribe/unsubscribe). Replaces the ad-hoc
 *  "poll probe until it flips" loops. Prints status/title only — never
 *  transcript content. */
import { sessionReducer } from "@microsoft/agent-host-protocol";
import type { SessionState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { decodeStatus, type AhpStatus } from "./map-session.js";

export type WaitTarget = "idle" | "input-needed" | "any";

export function statusMatches(status: AhpStatus, until: WaitTarget): boolean {
  if (until === "any") return status === "idle" || status === "input_needed" || status === "error";
  if (until === "idle") return status === "idle";
  return status === "input_needed";
}

export interface WaitResult {
  reached: boolean;
  status: AhpStatus;
  title: string;
  waitedMs: number;
}

export async function waitForSessionStatus(
  client: AhpClient,
  sessionUri: string,
  opts: { until?: WaitTarget; timeoutMs?: number; pollMs?: number } = {},
): Promise<WaitResult> {
  const until = opts.until ?? "any";
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const pollMs = opts.pollMs ?? 250;
  const { result, subscription } = await client.subscribe(sessionUri);
  let state = (result as { snapshot: { state: SessionState } }).snapshot.state;
  const pump = (async () => {
    try {
      for await (const ev of subscription) {
        if (ev.type === "action") {
          try { state = sessionReducer(state, ev.params.action as never); } catch { /* keep prior state */ }
        }
      }
    } catch { /* subscription closed */ }
  })();
  void pump;
  const t0 = Date.now();
  try {
    for (;;) {
      const status = decodeStatus(state.status as unknown as number).ahpStatus;
      if (statusMatches(status, until)) {
        return { reached: true, status, title: state.title ?? "", waitedMs: Date.now() - t0 };
      }
      if (Date.now() - t0 >= timeoutMs) {
        return { reached: false, status, title: state.title ?? "", waitedMs: Date.now() - t0 };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    try { await client.unsubscribe(sessionUri); } catch { /* best effort */ }
  }
}
