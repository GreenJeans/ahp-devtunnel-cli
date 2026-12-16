/** Secret scrubber for text read off a host (terminal output, command
 *  lines). Redacts values and keeps the line structure: no pattern spans a
 *  newline, so line counts are unchanged.
 *
 *  Pattern classes:
 *  - `Bearer <token>` (and `Basic <token>`, `token <token>`) authorization values;
 *  - provider key shapes: `sk-…` keys, GitHub `gh?_…` tokens;
 *  - secret-looking `key=value` / `KEY: value` pairs, where the key name
 *    ends in key / token / secret / password / credential(s) / auth /
 *    authorization (e.g. `API_KEY=…`, `"client_secret": "…"`,
 *    `Authorization: …`). */
export const REDACTED = "[REDACTED]";

const AUTH_SCHEME_RE = /\b(Bearer|Basic|token)(\s+)[A-Za-z0-9][A-Za-z0-9\-._~+/]*=*/gi;
const PROVIDER_KEY_RES: RegExp[] = [
  /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{7,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
];
const SECRET_NAME = "[A-Za-z0-9_.-]*?(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|key|token|secret|password|passwd|pwd|credentials?|auth|authorization)";
/** name, optional closing quote of a quoted name, separator, optional
 *  opening quote, the value (stops at whitespace, quotes, `&`, `,`, `;`). */
const PAIR_RE = new RegExp(`(?<![A-Za-z0-9])(${SECRET_NAME})(["']?)(\\s*[=:]\\s*)(["']?)((?:Bearer|Basic|token)\\s+)?([^\\s"'&,;]+)`, "gi");

/** Redact secrets in `text`. Idempotent: scrubbing twice is a no-op. */
export function scrubSecrets(text: string): string {
  let out = text.replace(AUTH_SCHEME_RE, (_m, scheme: string, ws: string) => `${scheme}${ws}${REDACTED}`);
  for (const re of PROVIDER_KEY_RES) out = out.replace(re, REDACTED);
  out = out.replace(PAIR_RE, (_m, name: string, nameQuote: string, sep: string, valueQuote: string, scheme: string | undefined) =>
    `${name}${nameQuote}${sep}${valueQuote}${scheme ?? ""}${REDACTED}`);
  return out;
}

/** `--name value` / `-name value`: a CLI flag whose name ends in a secret
 *  word (SECRET_NAME), whitespace, then a value that is not another flag —
 *  a double- or single-quoted string (to its closing quote) or a bare word. */
const FLAG_VALUE_RE = new RegExp(`(?<![A-Za-z0-9_-])(-{1,2}${SECRET_NAME})(?=\\s)(\\s+)("[^"\\n]*"|'[^'\\n]*'|[^\\s"'\\-][^\\s"']*)`, "gi");
/** `scheme://userinfo@`: userinfo is the run before `@` with no `/ ? # @`
 *  or whitespace; an optional `:password` part. */
const USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@:"']+)(?::([^\s/?#@"']*))?@/gi;
/** Schemes whose bare user part is a login name, not a credential. */
const LOGIN_USER_SCHEMES = new Set(["ssh://", "git+ssh://", "ssh+git://", "sftp://", "scp://"]);

/** Redact secrets in a command line (attend's gate-event `command_shape`).
 *  Everything `scrubSecrets` redacts, plus two command-line shapes:
 *  - a secret-named flag with a space-separated value: `--token v`,
 *    `--password "a b"`, `-api-key v` → the value is redacted. The flag name
 *    must END in a secret word (`--token-file x`, `--max-tokens 5` are kept);
 *    a following `-…` is another flag and is kept.
 *  - URI userinfo: `scheme://user:pass@` → `scheme://user:[REDACTED]@`;
 *    a bare `scheme://user@` → `scheme://[REDACTED]@`, except for
 *    ssh/sftp/scp schemes, where the user is a login name (`ssh://git@…`).
 *  Boundary (not redacted): attached short-flag values (`-pSECRET`), a
 *  secret passed positionally or via a flag whose name does not end in a
 *  secret word, `user@host` without a scheme, and secrets inside files or
 *  env the command reads. Idempotent. */
export function scrubCommandLine(text: string): string {
  let out = text.replace(USERINFO_RE, (m, scheme: string, user: string, pass: string | undefined) => {
    if (pass !== undefined) return `${scheme}${user}:${REDACTED}@`;
    return LOGIN_USER_SCHEMES.has(scheme.toLowerCase()) ? m : `${scheme}${REDACTED}@`;
  });
  out = scrubSecrets(out);
  return out.replace(FLAG_VALUE_RE, (_m, flag: string, ws: string, value: string) => {
    const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
    return `${flag}${ws}${q}${REDACTED}${q}`;
  });
}
