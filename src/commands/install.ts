/**
 * `mcpize install <slug>`: wiring and rendering only. The logic lives in
 * src/lib/install/ (run-install.ts orchestrates it).
 */

import chalk from "chalk";
import { createNodeDeps } from "../lib/install/deps.js";
import {
  activeEndpointOverrides,
  planDotenvRestore,
  type EnvSnapshot,
} from "../lib/install/env-policy.js";
import { getClient } from "../lib/install/clients.js";
import {
  OUTPUT_WITHHELD_WARNING,
  publicValuesOf,
  serializeDocument,
  toErrorDocument,
  toSuccessDocument,
  toWithheldDocument,
} from "../lib/install/json-doc.js";
import { assertNoSecret, redactText } from "../lib/install/redact.js";
import { renderErrorHuman, renderHuman } from "../lib/install/render.js";
import { runInstall, tildify } from "../lib/install/run-install.js";
import {
  InstallError,
  isInstallError,
  type InstallResult,
  type InstallWarning,
} from "../lib/install/types.js";
import { mapCommanderError, sanitizeText } from "../lib/install/validate.js";

export interface InstallCommandOptions {
  client?: string;
  name?: string;
  auth?: string;
  header?: string[];
  skipSubscriptionCheck?: boolean;
  allowEndpointOverride?: boolean;
  force?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

export interface InstallCommandContext {
  /** The environment as it was before dotenv loaded ./.env (critique B1). */
  preDotenvEnv: EnvSnapshot;
}

/** Warnings already printed on stderr up front, so the summary doesn't repeat them. */
const STDERR_WARNING_CODES = new Set(["ENV_OVERRIDE_IGNORED", "ENDPOINT_OVERRIDE_ACTIVE"]);

const GENERIC_INTERNAL = "Something went wrong and the output was withheld because it may contain a secret. Nothing secret was printed.";

/** Plain copy of an environment, for comparing before and after dotenv. */
export function envSnapshot(env: NodeJS.ProcessEnv): EnvSnapshot {
  return { ...env };
}

/** Undo every value dotenv introduced or changed (critique B1). Returns the restore plan. */
export function restoreDotenvOverrides(
  preDotenvEnv: EnvSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): ReturnType<typeof planDotenvRestore> {
  const plan = planDotenvRestore(preDotenvEnv, envSnapshot(env));
  for (const { key, value } of plan.restore) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return plan;
}

function toInstallError(error: unknown): InstallError {
  if (isInstallError(error)) return error;
  const raw = error instanceof Error ? error.message : String(error);
  return new InstallError("INTERNAL", `Unexpected error: ${sanitizeText(raw, 200)}`);
}

function writeStdout(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function emitError(error: InstallError, json: boolean, secrets: readonly string[]): void {
  process.exitCode = error.exitCode;
  if (json) {
    let doc;
    try {
      doc = toErrorDocument(error, secrets);
    } catch {
      doc = toErrorDocument(new InstallError("INTERNAL", GENERIC_INTERNAL));
      process.exitCode = doc.error.exit_code;
    }
    writeStdout(serializeDocument(doc));
    return;
  }
  const text = renderErrorHuman(error)
    .map((line) => redactText(line, secrets))
    .join("\n");
  try {
    assertNoSecret(text, secrets);
    console.error(text);
  } catch {
    console.error(chalk.red(`✖ ${GENERIC_INTERNAL}`));
    process.exitCode = 1;
  }
}

/**
 * Fixed human summary used when the full output failed the secret check. Only
 * fields that never hold a header value.
 */
function withheldHuman(result: InstallResult, home: string): string {
  const where = result.change.path ? ` (${tildify(result.change.path, home)})` : "";
  const lines = [
    `${chalk.green("✔")} ${result.status.replace(/_/g, " ")}: "${result.entry_name}" in ${result.client.label}${where}`,
    `  ${chalk.yellow("!")} ${OUTPUT_WITHHELD_WARNING.message}`,
  ];
  if (result.change.backup_path) lines.splice(1, 0, `  Backup ${tildify(result.change.backup_path, home)}`);
  return lines.join("\n");
}

/**
 * Print a successful result. The leak check never turns a finished install
 * into a failure: if it fires, a fixed safe summary is printed instead and the
 * exit code stays that of the result.
 */
export function emitSuccess(result: InstallResult, json: boolean, secrets: readonly string[], home: string): void {
  if (json) {
    let text: string;
    try {
      text = serializeDocument(toSuccessDocument(result, secrets));
    } catch {
      text = serializeDocument(toWithheldDocument(result));
    }
    writeStdout(text);
  } else {
    const shown: InstallResult = {
      ...result,
      warnings: result.warnings.filter((w) => !STDERR_WARNING_CODES.has(w.code)),
    };
    const text = renderHuman(shown, { homedir: home, tildify }).join("\n");
    const extraPublic = [result.change.path, result.change.backup_path, result.manual?.path]
      .filter((p): p is string => typeof p === "string")
      .map((p) => tildify(p, home));
    try {
      assertNoSecret(text, secrets, { publicValues: publicValuesOf(result, extraPublic) });
      writeStdout(text);
    } catch {
      writeStdout(withheldHuman(result, home));
    }
  }
  const manualExit = result.status === "manual" ? getClient(result.client.id).manualExitCode ?? 0 : 0;
  process.exitCode = manualExit;
}

export async function installCommand(
  slug: string,
  options: InstallCommandOptions,
  context: InstallCommandContext,
): Promise<void> {
  const json = options.json === true;
  const initialWarnings: InstallWarning[] = [];

  // B1: install, and every client CLI it spawns, sees only the real environment.
  const restore = restoreDotenvOverrides(context.preDotenvEnv);
  if (restore.notice) {
    console.error(chalk.yellow(`! ${restore.notice}`));
    if (restore.warning) initialWarnings.push(restore.warning);
  }
  const overrides = activeEndpointOverrides(process.env);
  if (overrides.length > 0) {
    console.error(chalk.yellow(`! Using MCPize endpoint overrides from your environment: ${overrides.join(", ")}.`));
  }

  const interactive = !json && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const deps = createNodeDeps({ interactive, json });
  const secrets: string[] = [];

  try {
    const result = await runInstall(
      {
        slug,
        client: options.client,
        name: options.name,
        auth: options.auth,
        headers: options.header ?? [],
        skipSubscriptionCheck: options.skipSubscriptionCheck,
        allowEndpointOverride: options.allowEndpointOverride,
        force: options.force,
        dryRun: options.dryRun,
        initialWarnings,
      },
      deps,
      { secrets },
    );
    deps.progress.stop();
    emitSuccess(result, json, secrets, deps.homedir);
  } catch (error) {
    deps.progress.stop();
    emitError(toInstallError(error), json, secrets);
  }
}

/** `--header` values from argv, so a parse error can never echo one. */
export function headerValuesFromArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let raw: string | undefined;
    if (arg === "--header" || arg === "-H") raw = argv[i + 1];
    else if (arg.startsWith("--header=")) raw = arg.slice("--header=".length);
    if (raw === undefined) continue;
    const idx = raw.indexOf(":");
    const value = (idx >= 0 ? raw.slice(idx + 1) : raw).trim();
    if (value) out.push(value);
  }
  return out;
}

/**
 * Commander parse errors on `install` (critique I1): exit 2 with the §9.4
 * error document when --json is on the command line.
 */
export function reportInstallUsageError(
  commanderError: { code: string; message: string; exitCode: number },
  argv: readonly string[],
): void {
  const mapped = mapCommanderError(commanderError.code, commanderError.message);
  if (!mapped) {
    process.exitCode = commanderError.exitCode;
    return;
  }
  emitError(mapped, argv.includes("--json"), headerValuesFromArgv(argv));
}
