/**
 * Redaction helpers (pure). No secret (API key, publisher header value, token)
 * may reach stdout, stderr, --json, --dry-run output, errors or logs.
 */

import { InstallError, type JsonObject } from "./types.js";

export const REDACTED = "<redacted>";

/** Any MCPize-style key: sk_ followed by 8+ key characters. */
export const SK_PATTERN = /sk_[A-Za-z0-9_]{8,}/g;

/** Secrets shorter than this are only matched whole (and not at all below MIN_WHOLE). */
const PARTIAL_WINDOW = 8;
const MIN_PARTIAL_SECRET = 12;
const MIN_WHOLE_SECRET = 4;

/** Short masked form: "sk_…redacted" for MCPize keys, "<redacted>" for anything else. */
export function maskSecret(value: string): string {
  return value.startsWith("sk_") ? "sk_…redacted" : REDACTED;
}

/** Forms in which a secret could appear in text: raw, JSON-escaped, URL-encoded. */
function secretForms(secret: string): string[] {
  const forms = new Set<string>([secret]);
  forms.add(JSON.stringify(secret).slice(1, -1));
  forms.add(encodeURIComponent(secret));
  return [...forms].filter((f) => f.length > 0);
}

function usableSecrets(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= MIN_WHOLE_SECRET))]
    // Longest first so a secret containing another is replaced whole.
    .sort((a, b) => b.length - a.length);
}

/**
 * Replace every known secret (raw, JSON-escaped and URL-encoded forms) and
 * every sk_ pattern with a masked form.
 */
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of usableSecrets(secrets)) {
    for (const form of secretForms(secret)) {
      out = out.split(form).join(maskSecret(secret));
    }
  }
  return out.replace(SK_PATTERN, "sk_…redacted");
}

export interface LeakCheckOptions {
  /**
   * Values that are public anyway (endpoint, server name, paths, the connector
   * link). They are blanked before checking, so a publisher header value that
   * happens to share text with the endpoint (X-Tenant: acme-production for
   * https://acme-production.example.com) is not reported as a leak.
   */
  publicValues?: readonly string[];
  /**
   * Also match 8-char windows of non-sk_ secrets. For text we don't control
   * (a client CLI's stderr), where a truncated echo is the real risk and a
   * false positive only hides that text.
   */
  partialForAllSecrets?: boolean;
}

/**
 * Blank the public values that contain one of the secrets, so an occurrence
 * inside them doesn't count. Public values without a secret are left alone:
 * stripping a short one (a one-letter slug) would erase text around a real leak.
 */
function stripPublic(text: string, secrets: readonly string[], publicValues: readonly string[] | undefined): string {
  if (!publicValues || publicValues.length === 0) return text;
  const secretFormsAll = secrets.flatMap((s) => secretForms(s));
  const forms = new Set<string>();
  for (const value of publicValues) {
    if (typeof value !== "string" || value.length === 0) continue;
    for (const form of secretForms(value)) {
      if (secretFormsAll.some((sf) => form.includes(sf))) forms.add(form);
    }
  }
  let out = text;
  // Longest first, and a separator so stripping can't splice a secret together.
  for (const form of [...forms].sort((a, b) => b.length - a.length)) out = out.split(form).join("\n");
  return out;
}

/**
 * Find a leak: a whole secret (any form), or an sk_ key. MCPize keys (sk_...)
 * are also caught as any 8-char window (partial or truncated echoes such as
 * "Bearer sk_ab…"); publisher header values are matched whole only unless
 * `partialForAllSecrets`, because they are arbitrary text that can
 * legitimately share pieces with the endpoint or other output. Returns a
 * description, never the secret.
 */
export function findSecretLeak(
  text: string,
  secrets: readonly string[] = [],
  opts: LeakCheckOptions = {},
): string | null {
  text = stripPublic(text, usableSecrets(secrets), opts.publicValues);
  for (const secret of usableSecrets(secrets)) {
    for (const form of secretForms(secret)) {
      if (text.includes(form)) return "secret value";
    }
    if ((opts.partialForAllSecrets || secret.startsWith("sk_")) && secret.length >= MIN_PARTIAL_SECRET) {
      for (let i = 0; i + PARTIAL_WINDOW <= secret.length; i++) {
        if (text.includes(secret.slice(i, i + PARTIAL_WINDOW))) return "partial secret value";
      }
    }
  }
  if (new RegExp(SK_PATTERN.source).test(text)) return "sk_ key pattern";
  return null;
}

export function containsSecret(text: string, secrets: readonly string[] = []): boolean {
  return findSecretLeak(text, secrets) !== null;
}

/**
 * Every string value inside a JSON-like value, one per line. Leak checks run on
 * this rather than on JSON.stringify, so a short header value such as "true"
 * doesn't match a JSON literal or a key name.
 */
export function stringLeaves(value: unknown): string {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) Object.values(v).forEach(walk);
  };
  walk(value);
  return out.join("\n");
}

/** Throws INTERNAL when `text` holds a secret. Use as a last guard before rendering. */
export function assertNoSecret(
  text: string,
  secrets: readonly string[] = [],
  opts: LeakCheckOptions = {},
): void {
  const leak = findSecretLeak(text, secrets, opts);
  if (leak) {
    throw new InstallError("INTERNAL", `Refusing to print output that contains a ${leak}.`);
  }
}

/**
 * Redact header values. JSON output: every value becomes "<redacted>".
 * Human output (`keepScheme`): "Bearer <redacted>" keeps the auth scheme.
 */
export function redactHeaders(
  headers: Record<string, string>,
  opts: { keepScheme?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const scheme = /^(Bearer|Basic|Token)\s+/i.exec(value);
    out[name] = opts.keepScheme && scheme ? `${scheme[1]} ${REDACTED}` : REDACTED;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep copy of a config entry with every header value redacted and any secret string masked. */
export function redactEntry(
  entry: JsonObject,
  secrets: readonly string[] = [],
  opts: { keepScheme?: boolean } = {},
): JsonObject {
  const walk = (value: unknown, key?: string): unknown => {
    if (key === "headers" && isPlainObject(value)) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(value)) headers[k] = typeof v === "string" ? v : String(v);
      return redactHeaders(headers, opts);
    }
    if (typeof value === "string") return redactText(value, secrets);
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = walk(v, k);
      return out;
    }
    return value;
  };
  return walk(entry) as JsonObject;
}

/**
 * Redact an argv: the value after --header / -H keeps only "Name: <redacted>",
 * and every other element is passed through redactText.
 */
export function redactArgv(argv: readonly string[], secrets: readonly string[] = []): string[] {
  const out: string[] = [];
  let headerNext = false;
  for (const arg of argv) {
    if (headerNext) {
      const idx = arg.indexOf(":");
      out.push(idx > 0 ? `${arg.slice(0, idx)}: ${REDACTED}` : REDACTED);
      headerNext = false;
      continue;
    }
    if (arg === "--header" || arg === "-H") {
      headerNext = true;
      out.push(arg);
      continue;
    }
    if (arg.startsWith("--header=")) {
      const value = arg.slice("--header=".length);
      const idx = value.indexOf(":");
      out.push(`--header=${idx > 0 ? `${value.slice(0, idx)}: ${REDACTED}` : REDACTED}`);
      continue;
    }
    out.push(redactText(arg, secrets));
  }
  return out;
}

/** Display form of a command for humans (POSIX-style quoting). Redact first. */
export function formatCommand(cmd: string, argv: readonly string[]): string {
  const quote = (s: string) => (/^[A-Za-z0-9_\-./:=@%+,]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  return [cmd, ...argv].map(quote).join(" ");
}
