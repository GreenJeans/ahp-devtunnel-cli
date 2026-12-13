// Loads the host adapter (plugins/xdev-lane-adapter/src/adapter.js, plain JavaScript) by path, with recording ports.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const ADAPTER_URL = pathToFileURL(join(import.meta.dirname, "..", "plugins", "xdev-lane-adapter", "src", "adapter.js")).href;
export const loadAdapter = async (): Promise<any> => import(ADAPTER_URL);

export function recordingPorts() {
  const seen = { delivered: [] as string[], alerts: [] as { level: string; text: string; ref?: string }[], cleared: [] as string[], logs: [] as string[] };
  return {
    seen,
    ports: {
      deliver: async (t: string) => { seen.delivered.push(t); },
      alert: (a: { level: string; text: string; ref?: string }) => { seen.alerts.push(a); },
      clearAlert: (r: string) => { seen.cleared.push(r); },
      log: (l: string) => { seen.logs.push(l); },
    },
  };
}
