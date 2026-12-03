/**
 * Human output for `mcpize install` (DESIGN §9.3). Pure: returns lines; the
 * command layer checks them with assertNoSecret before printing. Entries and
 * commands in the result are already redacted.
 */

import chalk from "chalk";
import { formatCommand } from "./redact.js";
import { InstallError, type InstallResult } from "./types.js";

export interface RenderOptions {
  homedir: string;
  tildify: (p: string, home: string) => string;
}

function label(text: string): string {
  return chalk.dim(text.padEnd(9));
}

function authLine(result: InstallResult): string {
  const client = result.client.label;
  switch (result.auth.mode) {
    case "api_key":
      return `${label("Auth")} API key (Authorization: Bearer sk_…redacted) saved in the ${result.client.method === "file" ? "config file" : `${client} config`}`;
    case "publisher_headers": {
      const names = Object.keys((result.change.entry?.headers as Record<string, unknown> | undefined) ?? {});
      const what = names.length > 0 ? `Headers (${names.join(", ")})` : "Publisher headers";
      return `${label("Auth")} ${what} saved in the ${result.client.method === "file" ? "config file" : `${client} config`}`;
    }
    default:
      return result.server.via_gateway
        ? `${label("Sign-in")} ${client} asks you to sign in with MCPize the first time it connects. No key is stored.`
        : `${label("Sign-in")} No credentials stored. The publisher's server handles any sign-in.`;
  }
}

function commandText(command: string[] | null): string | null {
  if (!command || command.length === 0) return null;
  return formatCommand(command[0], command.slice(1));
}

function warningLines(result: InstallResult): string[] {
  return result.warnings.map((w) => `  ${chalk.yellow("!")} ${w.message}`);
}

function nextLines(result: InstallResult): string[] {
  if (result.next_steps.length === 0) return [];
  const [first, ...rest] = result.next_steps;
  return ["", `  ${chalk.bold("Next:")} ${first}`, ...rest.map((s) => `        ${s}`)];
}

export function renderHuman(result: InstallResult, opts: RenderOptions): string[] {
  const t = (p: string) => opts.tildify(p, opts.homedir);
  const client = result.client.label;
  const lines: string[] = [];

  if (result.status === "manual") {
    if (result.client.id === "claude-desktop") {
      lines.push(chalk.bold(`Add ${result.server.name} to Claude Desktop or claude.ai:`));
    } else {
      lines.push(chalk.bold(`Add ${result.server.name} to ${client} by hand (this CLI doesn't edit that file yet):`));
    }
    const steps = (result.manual?.steps ?? []).map((step) =>
      result.manual?.path ? step.split(result.manual.path).join(t(result.manual.path)) : step,
    );
    if (result.client.id === "claude-desktop") {
      steps.forEach((step, i) => lines.push(`  ${i + 1}. ${step}`));
    } else {
      // VS Code: path line, the entry to paste (indented), then the reload hint.
      steps.forEach((step, i) => lines.push(i === 1 ? `      ${step}` : `  ${step}`));
    }
    if (result.warnings.length > 0) lines.push("", ...warningLines(result));
    lines.push(...nextLines(result));
    return lines;
  }

  if (result.status === "already_installed") {
    lines.push(chalk.green(`✔ ${result.entry_name} is already set up in ${client}. Nothing to change.`));
    if (result.warnings.length > 0) lines.push("", ...warningLines(result));
    lines.push(...nextLines(result));
    return lines;
  }

  if (result.status === "dry_run") {
    lines.push(chalk.bold("Dry run. Nothing was written."), "");
    if (result.client.method === "file" && result.change.path) {
      const verb = result.change.action === "replace_entry" ? "replace" : "add";
      const backup = result.change.action === "create_file" ? "" : " (backup first)";
      lines.push(`  Would ${verb} "${result.entry_name}" ${verb === "add" ? "to" : "in"} ${t(result.change.path)}${backup}:`);
      lines.push(`    "${result.entry_name}": ${JSON.stringify(result.change.entry)}`);
    } else {
      const cmd = commandText(result.change.command);
      if (result.change.action === "cli_replace") {
        lines.push(
          result.client.id === "claude-code"
            ? `  Would remove the existing "${result.entry_name}" entry from ${client}, then run:`
            : `  Would replace the existing "${result.entry_name}" entry in ${client} by running:`,
        );
      } else {
        lines.push("  Would run:");
      }
      if (cmd) lines.push(`    ${cmd}`);
    }
    lines.push("", `  ${label("Endpoint")} ${result.server.endpoint}`, `  ${authLine(result)}`);
    if (result.warnings.length > 0) lines.push("", ...warningLines(result));
    return lines;
  }

  // installed / replaced
  const scope = result.client.id === "claude-code" ? " (user scope)" : "";
  lines.push(
    chalk.green(
      result.status === "replaced"
        ? `✔ Replaced "${result.entry_name}" in ${client}${scope}`
        : `✔ Added to ${client}${scope}`,
    ),
    "",
  );
  if (result.change.path) lines.push(`  ${label("Config")} ${t(result.change.path)}`);
  if (result.change.backup_path) lines.push(`  ${label("Backup")} ${t(result.change.backup_path)}`);
  lines.push(`  ${label("Endpoint")} ${result.server.endpoint}`);
  lines.push(`  ${authLine(result)}`);
  if (result.warnings.length > 0) lines.push(...warningLines(result));
  lines.push(...nextLines(result));
  return lines;
}

/** Error lines for stderr. The message is the catalogue text; a few codes add a hint. */
export function renderErrorHuman(error: InstallError): string[] {
  // Nothing failed: the user has one step to do themselves (exit 9).
  if (error.code === "ACTION_REQUIRED") return [chalk.yellow(`! ${error.message}`)];
  const lines = [chalk.red(`✖ ${error.message}`)];
  if (error.code === "USAGE") lines.push(chalk.dim("  See: mcpize install --help"));
  if (typeof error.details.client_output === "string") {
    lines.push(chalk.dim(`  ${error.details.client_output}`));
  }
  return lines;
}
