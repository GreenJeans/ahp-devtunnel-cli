/** Secret scrubber for text read off a host (terminal output, command
 *  lines). Redacts values and keeps the line structure: no pattern spans a
 *  newline, so line counts are unchanged.
 *
 *  Pattern classes:
 *  - `Bearer <token>` (and `Basic <token>`) authorization values;
 *  - provider key shapes: `sk-…` keys, GitHub `gh?_…` tokens;
 *  - secret-looking `key=value` / `KEY: value` pairs, where the key name
 *    ends in key / token / secret / password / credential(s) / auth /
 *    authorization (e.g. `API_KEY=…`, `"client_secret": "…"`,
 *    `Authorization: …`). */
export const REDACTED = "[REDACTED]";

const AUTH_SCHEME_RE = /\b(Bearer|Basic)(\s+)[A-Za-z0-9\-._~+/]+=*/gi;
const PROVIDER_KEY_RES: RegExp[] = [
  /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{7,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
];
const SECRET_NAME = "[A-Za-z0-9_.-]*?(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|key|token|secret|password|passwd|pwd|credentials?|auth|authorization)";
/** name, optional closing quote of a quoted name, separator, optional
 *  opening quote, the value (stops at whitespace, quotes, `&`, `,`, `;`). */
const PAIR_RE = new RegExp(`(?<![A-Za-z0-9])(${SECRET_NAME})(["']?)(\\s*[=:]\\s*)(["']?)((?:Bearer|Basic)\\s+)?([^\\s"'&,;]+)`, "gi");

/** Redact secrets in `text`. Idempotent: scrubbing twice is a no-op. */
export function scrubSecrets(text: string): string {
  let out = text.replace(AUTH_SCHEME_RE, (_m, scheme: string, ws: string) => `${scheme}${ws}${REDACTED}`);
  for (const re of PROVIDER_KEY_RES) out = out.replace(re, REDACTED);
  out = out.replace(PAIR_RE, (_m, name: string, nameQuote: string, sep: string, valueQuote: string, scheme: string | undefined) =>
    `${name}${nameQuote}${sep}${valueQuote}${scheme ?? ""}${REDACTED}`);
  return out;
}
