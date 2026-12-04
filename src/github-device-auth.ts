/** GitHub OAuth device flow for the Dev Tunnels GitHub App.
 *  Port of Hostline's GitHubDeviceAuth.kt. No client secret (device flow).
 *  Token values are never logged; Secret.toString() redacts. */
export const DEV_TUNNELS_GITHUB_APP_CLIENT_ID = "Iv1.e7b89e013f801f03";
const GRANT_DEVICE = "urn:ietf:params:oauth:grant-type:device_code";

export class Secret {
  #v: string;
  constructor(v: string) { this.#v = v; }
  reveal(): string { return this.#v; }
  toString(): string { return "***"; }
  toJSON(): string { return "***"; }
}
export interface DeviceCode { deviceCode: Secret; userCode: string; verificationUri: string; expiresInSeconds: number; intervalSeconds: number; }
export interface GitHubToken { access: Secret; refresh: Secret | null; expiresAt: Date | null; }
export type DeviceFlowResult =
  | { kind: "success"; token: GitHubToken }
  | { kind: "expired" }
  | { kind: "denied" }
  | { kind: "failed"; error: string; description: string | null };
export type RefreshResult =
  | { kind: "renewed"; token: GitHubToken }
  | { kind: "rejected"; error: string };
export class GitHubAuthError extends Error { name = "GitHubAuthError"; }

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
interface Opts { baseUrl?: string; clientId?: string; fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void>; now?: () => Date; }

export class GitHubDeviceAuth {
  private baseUrl: string; private clientId: string; private fetchFn: FetchFn;
  private sleep: (ms: number) => Promise<void>; private now: () => Date;
  constructor(opts: Opts = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://github.com").replace(/\/$/, "");
    this.clientId = opts.clientId ?? DEV_TUNNELS_GITHUB_APP_CLIENT_ID;
    this.fetchFn = opts.fetchFn ?? ((u, i) => fetch(u, i));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? (() => new Date());
  }
  async start(): Promise<DeviceCode> {
    const body = await this.postForm("/login/device/code", { client_id: this.clientId });
    if (typeof body.error === "string") throw new GitHubAuthError(`GitHub refused the device flow: ${body.error} ${body.error_description ?? ""}`.trim());
    return {
      deviceCode: new Secret(reqStr(body, "device_code")), userCode: reqStr(body, "user_code"),
      verificationUri: reqStr(body, "verification_uri"),
      expiresInSeconds: num(body.expires_in) ?? 900, intervalSeconds: num(body.interval) ?? 5,
    };
  }
  async poll(code: DeviceCode): Promise<DeviceFlowResult> {
    let intervalMs = code.intervalSeconds * 1000; let waited = 0; const limit = code.expiresInSeconds * 1000;
    while (waited < limit) {
      await this.sleep(intervalMs); waited += intervalMs;
      let body: Record<string, unknown>;
      try {
        body = await this.postForm("/login/oauth/access_token", { client_id: this.clientId, device_code: code.deviceCode.reveal(), grant_type: GRANT_DEVICE });
      } catch { continue; } // network blip must not abort a flow the user is completing
      if (typeof body.access_token === "string") return { kind: "success", token: this.toToken(body) };
      switch (body.error) {
        case "authorization_pending": break;
        case "slow_down": intervalMs = num(body.interval) ? num(body.interval)! * 1000 : intervalMs + 5000; break;
        case "expired_token": return { kind: "expired" };
        case "access_denied": return { kind: "denied" };
        default: return { kind: "failed", error: typeof body.error === "string" ? body.error : "unexpected response", description: typeof body.error_description === "string" ? body.error_description : null };
      }
    }
    return { kind: "expired" };
  }
  async refresh(refreshToken: Secret): Promise<RefreshResult> {
    const body = await this.postForm("/login/oauth/access_token", { client_id: this.clientId, grant_type: "refresh_token", refresh_token: refreshToken.reveal() });
    if (typeof body.access_token === "string") return { kind: "renewed", token: this.toToken(body) };
    return { kind: "rejected", error: typeof body.error === "string" ? body.error : "unexpected response" };
  }
  private toToken(b: Record<string, unknown>): GitHubToken {
    const exp = num(b.expires_in);
    return { access: new Secret(reqStr(b, "access_token")), refresh: typeof b.refresh_token === "string" ? new Secret(b.refresh_token) : null, expiresAt: exp ? new Date(this.now().getTime() + exp * 1000) : null };
  }
  private async postForm(path: string, fields: Record<string, string>): Promise<Record<string, unknown>> {
    const res = await this.fetchFn(this.baseUrl + path, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
    const text = await res.text();
    try { const j = JSON.parse(text) as unknown; if (j && typeof j === "object") return j as Record<string, unknown>; throw new Error("not object"); }
    catch (e) { if (e instanceof GitHubAuthError) throw e; throw new GitHubAuthError(`GitHub returned a non-JSON response (HTTP ${res.status})`); }
  }
}
function num(v: unknown): number | null { return typeof v === "number" ? v : null; }
function reqStr(b: Record<string, unknown>, k: string): string { const v = b[k]; if (typeof v !== "string") throw new GitHubAuthError(`GitHub response is missing '${k}'`); return v; }
