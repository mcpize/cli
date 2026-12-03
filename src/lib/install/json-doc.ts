/**
 * Builders for the --json document (DESIGN §9.4). Pure. `schema_version` is the
 * first key in both shapes. Entries and commands are redacted again here, and
 * the serialised document is checked for secrets before it is returned.
 */

import { redactArgv, redactEntry, assertNoSecret, redactText, stringLeaves } from "./redact.js";
import {
  InstallError,
  JSON_SCHEMA_VERSION,
  type InstallJsonFailure,
  type InstallJsonSuccess,
  type InstallJsonWithheld,
  type InstallResult,
} from "./types.js";

/**
 * Values in a result that are public anyway: the endpoint, names, ids, paths
 * and the connector link. Leak checks blank these first (see LeakCheckOptions).
 */
export function publicValuesOf(result: InstallResult, extra: readonly string[] = []): string[] {
  const values = [
    result.server.endpoint,
    result.server.name,
    result.server.slug,
    result.server.id,
    result.client.label,
    result.entry_name,
    result.change.path,
    result.change.backup_path,
    result.manual?.link,
    result.manual?.path,
    ...extra,
  ];
  return values.filter((v): v is string => typeof v === "string" && v.length > 0);
}

export function toSuccessDocument(
  result: InstallResult,
  secrets: readonly string[] = [],
): InstallJsonSuccess {
  const doc: InstallJsonSuccess = {
    schema_version: JSON_SCHEMA_VERSION,
    ok: true,
    ...result,
    change: {
      ...result.change,
      command: result.change.command ? redactArgv(result.change.command, secrets) : null,
      entry: result.change.entry ? redactEntry(result.change.entry, secrets) : null,
    },
  };
  assertNoSecret(stringLeaves(doc), secrets, { publicValues: publicValuesOf(result) });
  return doc;
}

export const OUTPUT_WITHHELD_WARNING = {
  code: "OUTPUT_WITHHELD",
  message: "The full summary was withheld because it might show a secret header value. The install itself finished.",
} as const;

/**
 * Fixed-shape success summary for when the full document failed the leak
 * check. The install already happened, so this is still ok:true; it carries
 * only fields that never hold a header value.
 */
export function toWithheldDocument(result: InstallResult): InstallJsonWithheld {
  return {
    schema_version: JSON_SCHEMA_VERSION,
    ok: true,
    status: result.status,
    client: result.client,
    entry_name: result.entry_name,
    change: { action: result.change.action, path: result.change.path, backup_path: result.change.backup_path },
    warnings: [OUTPUT_WITHHELD_WARNING],
  };
}

export function toErrorDocument(
  error: InstallError,
  secrets: readonly string[] = [],
): InstallJsonFailure {
  const details = JSON.parse(redactText(JSON.stringify(error.details ?? {}), secrets)) as Record<
    string,
    unknown
  >;
  const doc: InstallJsonFailure = {
    schema_version: JSON_SCHEMA_VERSION,
    ok: false,
    error: {
      code: error.code,
      exit_code: error.exitCode,
      message: redactText(error.message, secrets),
      details,
    },
  };
  assertNoSecret(stringLeaves(doc), secrets);
  return doc;
}

/** Exactly one JSON object plus a newline, for stdout. */
export function serializeDocument(doc: InstallJsonSuccess | InstallJsonFailure | InstallJsonWithheld): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}
