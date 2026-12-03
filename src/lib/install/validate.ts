/**
 * Input validation and sanitising for `mcpize install` (pure).
 */

import { AUTH_FLAGS, InstallError, type AuthFlag, type ParsedHeader } from "./types.js";

/** Slugs and entry names: lowercase, digits, hyphens, max 63 (DESIGN §4, SCOPE-V1). */
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** RFC 9110 token: valid HTTP header field name. */
export const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** C0 and C1 control characters (includes ESC, so ANSI/OSC sequences lose their introducer). */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Bidirectional overrides and isolates, which can visually reorder terminal text. */
const BIDI_CONTROLS_RE = /[‪-‮⁦-⁩]/g;

const MAX_ECHO_LENGTH = 80;

/** Stands in for an option value Commander would echo back. */
const REDACTED_VALUE = "<redacted>";

/**
 * Strip control and bidi characters from a server-supplied (or user-echoed)
 * string before it reaches a terminal, a config file or a link.
 */
export function sanitizeText(value: string, maxLength?: number): string {
  const cleaned = value.replace(CONTROL_CHARS_RE, "").replace(BIDI_CONTROLS_RE, "");
  if (maxLength !== undefined && cleaned.length > maxLength) {
    return `${cleaned.slice(0, maxLength)}…`;
  }
  return cleaned;
}

export function validateSlug(input: string): string {
  if (!SLUG_RE.test(input)) {
    throw new InstallError(
      "INVALID_SLUG",
      `"${sanitizeText(input, MAX_ECHO_LENGTH)}" isn't a valid server slug. Slugs use lowercase letters, numbers and hyphens, like github-mcp. Find one with: mcpize search <query>`,
    );
  }
  return input;
}

export function validateName(input: string): string {
  if (!SLUG_RE.test(input)) {
    throw new InstallError(
      "INVALID_NAME",
      "--name must use lowercase letters, numbers and hyphens (max 63).",
    );
  }
  return input;
}

export function isValidHeaderName(name: string): boolean {
  return HEADER_NAME_RE.test(name);
}

/**
 * Parse one `--header "Name: value"` flag. Splits on the first colon only, so
 * values may contain colons. The value is never echoed in errors.
 */
export function parseHeaderFlag(raw: string): ParsedHeader {
  const idx = raw.indexOf(":");
  const invalid = () =>
    new InstallError("INVALID_HEADER", '--header must look like "Name: value".');
  if (idx <= 0) throw invalid();
  const name = raw.slice(0, idx).trim();
  const value = raw.slice(idx + 1).trim();
  if (!isValidHeaderName(name) || value.length === 0) throw invalid();
  // CR, LF, NUL and other controls would allow header injection downstream.
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) {
    throw new InstallError(
      "INVALID_HEADER",
      `--header "${name}" has a control character in its value.`,
    );
  }
  return { name, value };
}

/**
 * Parse every `--header` flag. A repeated name (case-insensitive) keeps the
 * last value, in the position of its first occurrence.
 */
export function parseHeaderFlags(raw: readonly string[] | undefined): ParsedHeader[] {
  const out: ParsedHeader[] = [];
  const index = new Map<string, number>();
  for (const item of raw ?? []) {
    const parsed = parseHeaderFlag(item);
    const key = parsed.name.toLowerCase();
    const existing = index.get(key);
    if (existing === undefined) {
      index.set(key, out.length);
      out.push(parsed);
    } else {
      out[existing] = parsed;
    }
  }
  return out;
}

export function parseAuthFlag(input: string | undefined): AuthFlag {
  if (input === undefined) return "auto";
  const normalized = input.trim().toLowerCase();
  if ((AUTH_FLAGS as readonly string[]).includes(normalized)) {
    return normalized as AuthFlag;
  }
  throw new InstallError(
    "USAGE",
    `--auth must be one of: ${AUTH_FLAGS.join(", ")}.`,
    { valid_values: [...AUTH_FLAGS] },
  );
}

/** Commander error codes that mean "fix the command" (critique I1). */
const COMMANDER_USAGE_CODES = new Set([
  "commander.unknownOption",
  "commander.missingArgument",
  "commander.optionMissingArgument",
  "commander.invalidArgument",
  "commander.excessArguments",
  "commander.missingMandatoryOptionValue",
  "commander.conflictingOption",
  "commander.unknownCommand",
]);

/**
 * Map a CommanderError (code + message) to an InstallError. Returns null for
 * codes that are not errors (help, version). Anything unknown becomes USAGE,
 * since Commander only raises parse problems.
 */
export function mapCommanderError(code: string, message: string): InstallError | null {
  if (code === "commander.helpDisplayed" || code === "commander.help" || code === "commander.version") {
    return null;
  }
  // An option written as --flag=value is echoed whole ("unknown option '--headr=X-Api-Key: <secret>'"):
  // keep the flag name and drop the value. Per line, before the suggestion is joined in.
  const withoutValues = message.replace(/'(-{1,2}[^'=\s]+)=[^\n]*'/g, `'$1=${REDACTED_VALUE}'`);
  // Commander puts suggestions on a new line ("\n(Did you mean --client?)"); keep them readable.
  const text = sanitizeText(withoutValues.replace(/^error:\s*/i, "").replace(/\s*\n\s*/g, " ").trim(), 200);
  return new InstallError("USAGE", text || "Invalid command.", {
    commander_code: COMMANDER_USAGE_CODES.has(code) ? code : "commander.other",
  });
}
