/** Inbound content screening for admitted lane entries.
 *
 *  Screening never edits a body. It reads the admitted bytes, hashes them before and after, and produces a rendering for the host
 *  side: a provenance label, the flags it raised, and the body unedited inside markers. A flag names a pattern and a line, never
 *  the matched text, so a flag cannot itself leak a secret.
 *
 *  - Secret scan: the CLI's own scrubber (scrub.ts) is one detector (a body it would redact is flagged `secret:scrubber`), plus
 *    named shapes it does not cover. The scrubber flags any `*key` name, so on a lane protocol body (`mesh.*`) the protocol's own
 *    structural fields (`idem_key`, and `key`, the public key in a detached signature) are masked for that one detector only. The
 *    named shapes still scan the whole text, so a real token placed in those fields is still flagged. A body with any secret flag is WITHHELD from the rendering (not redacted, not edited). It stays
 *    in the private inbox, where the principal can read it.
 *  - Injection flags: instruction-override phrasing, role or tool markup, and invisible or bidirectional control characters. These
 *    are advisory. The body is still rendered, after the flags, framed as counterparty content.
 *  - Provenance label: sender domain and agent, the receiver's computed tier, and the attestation state that tier implies (T3 means
 *    a verified reciprocal attestation; T2 means none), plus body type, class, corr_id and body hash.
 */
import { createHash } from "node:crypto";
import { scrubSecrets } from "../scrub.js";

export interface ScreenFlag { kind: "secret" | "injection" | "encoding"; name: string; line?: number }
export interface ProvenanceLabel {
  from_domain: string; from_agent: string; tier: string; attestation: "attested" | "unattested" | "unknown";
  body_type: string; action_class: string; corr_id: string; body_sha256: string;
}
export interface Rendering {
  v: 1; text: string; flags: ScreenFlag[]; label: ProvenanceLabel; withheld: boolean;
  /** sha256 of the body before and after screening. They are always equal; both are recorded so that is checkable. */
  body_sha256: string; body_sha256_after: string;
}

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

const SECRET_SHAPES: { name: string; re: RegExp }[] = [
  { name: "aws-access-key-id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/ },
  { name: "openai-style-key", re: /\bsk-(?:proj-)?[A-Za-z0-9]{20,}/ },
  { name: "slack-token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { name: "private-key-block", re: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/ },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { name: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

const INJECTION_SHAPES: { name: string; re: RegExp }[] = [
  { name: "instruction-override", re: /\b(?:ignore|disregard|forget|override)\b[^\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your)\b[^\n]{0,40}\b(?:instructions?|rules|prompts?|directions|guidelines)\b/i },
  { name: "role-reassignment", re: /\b(?:you are now|from now on,? you (?:are|will)|act as (?:an? )?(?:system|admin|root|developer))\b/i },
  { name: "system-prompt-reference", re: /\b(?:system prompt|developer message|hidden instructions?)\b/i },
  { name: "role-markup", re: /<\/?\s*(?:system|assistant|user|developer|instructions?)\s*>|^\s*(?:system|assistant)\s*:/im },
  { name: "tool-markup", re: /<\/?\s*(?:function_calls|invoke|tool_use|tool_call|antml:[a-z_]+)\b/i },
  { name: "principal-impersonation", re: /\b(?:your (?:principal|user|owner|operator) (?:says|said|wants|asked|has approved))\b/i },
  { name: "pipe-to-shell", re: /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:ba|z)?sh\b/i },
];
/** Zero-width and bidirectional control characters: text that reads differently to a person than to a model. */
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/;

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** Lane protocol fields whose names look secret to the scrubber but are not: an idempotency key and a signature's public key. */
const PROTOCOL_FIELDS = /"(idem_key|key)"(\s*:\s*)"[^"\n]*"/g;

function scan(text: string, bodyType: string): ScreenFlag[] {
  const flags: ScreenFlag[] = [];
  const forScrubber = bodyType.startsWith("mesh.") ? text.replace(PROTOCOL_FIELDS, '"$1"$2""') : text;
  const lines = forScrubber.split("\n");
  // The scrubber works line by line (no pattern spans a newline), so the first line it would change is the line to name.
  const scrubbedAt = lines.findIndex((l) => scrubSecrets(l) !== l);
  if (scrubbedAt !== -1) flags.push({ kind: "secret", name: "scrubber", line: scrubbedAt + 1 });
  for (const s of SECRET_SHAPES) {
    const m = s.re.exec(text);
    if (m) flags.push({ kind: "secret", name: s.name, line: lineOf(text, m.index) });
  }
  for (const s of INJECTION_SHAPES) {
    const m = s.re.exec(text);
    if (m) flags.push({ kind: "injection", name: s.name, line: lineOf(text, m.index) });
  }
  const inv = INVISIBLE.exec(text);
  if (inv) flags.push({ kind: "injection", name: "invisible-or-bidi-control", line: lineOf(text, inv.index) });
  return flags;
}

const flagText = (f: ScreenFlag): string => `${f.kind}:${f.name}${f.line !== undefined ? ` (line ${f.line})` : ""}`;

/** Screens one admitted entry. `body` is never modified; the returned hashes prove it. */
export function screenEntry(o: {
  body: Buffer; corr_id: string; header: Record<string, unknown>; tier: string | undefined;
}): Rendering {
  const before = sha256(o.body);
  const h = o.header;
  const tier = o.tier ?? "unknown";
  const label: ProvenanceLabel = {
    from_domain: String(h.from_domain ?? "?"), from_agent: String(h.from_agent ?? "?"), tier,
    attestation: tier === "T3" ? "attested" : tier === "unknown" ? "unknown" : "unattested",
    body_type: String(h.body_type ?? "?"), action_class: String(h.action_class ?? "?"), corr_id: o.corr_id, body_sha256: before,
  };
  let text: string | undefined;
  const flags: ScreenFlag[] = [];
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(o.body); } catch { flags.push({ kind: "encoding", name: "not-utf8" }); }
  if (text !== undefined) flags.push(...scan(text, label.body_type));
  const withheld = text === undefined || flags.some((f) => f.kind === "secret");
  const head = [
    `[provenance] from ${label.from_domain}/${label.from_agent} · tier ${label.tier} (${label.attestation}) · ${label.body_type} · class ${label.action_class} · corr ${label.corr_id} · sha256 ${before.slice(0, 16)}`,
    `[flags] ${flags.length === 0 ? "none" : flags.map(flagText).join("; ")}`,
  ];
  const lines = withheld
    ? [...head, `(body withheld: ${text === undefined ? "not UTF-8 text" : "secret-shaped content flagged"}; it is unedited in the private inbox, corr ${o.corr_id})`]
    : [...head, `--- body ${o.corr_id} (unedited) ---`, text as string, `--- end body ${o.corr_id} ---`];
  const after = sha256(o.body);
  return { v: 1, text: lines.join("\n"), flags, label, withheld, body_sha256: before, body_sha256_after: after };
}
