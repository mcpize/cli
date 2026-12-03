/**
 * Commander wiring for `mcpize install` (kept out of src/index.ts so tests can
 * build the real command and parse argv through it, critique I1).
 *
 * Parse errors on `install` (unknown option, missing slug...) are caught via
 * exitOverride and rendered by the install command as USAGE (exit 2), as text
 * or as one --json document. The heavy install module is imported lazily.
 */

import type { Command, CommanderError } from "commander";
import type { InstallCommandContext, InstallCommandOptions } from "./install.js";

/** Carries a Commander parse error on `install` out of program.parse(). */
class InstallParseError extends Error {
  constructor(readonly commanderError: CommanderError) {
    super(commanderError.message);
  }
}

export const INSTALL_EXIT_CODES_HELP = `Exit codes: 0 done, 1 unexpected error, 2 invalid command, 3 sign in to MCPize,
4 not subscribed, 5 server not found, 6 entry already exists, 7 client not
installed, 8 config file can't be edited safely, 9 finish the printed step
yourself (Codex without a terminal, VS Code), 130 cancelled at a prompt.`;

export function registerInstallCommand(program: Command, context: InstallCommandContext): Command {
  return program
    .command("install <slug>")
    .description("Add a marketplace MCP server to your MCP client")
    .option(
      "-c, --client <id>",
      "claude-code | codex | cursor | vscode | claude-desktop (asked when interactive)",
    )
    .option("--name <name>", "Entry name in the client config (default: the slug)")
    .option("--auth <mode>", "auto | oauth | key (default: auto)")
    .option(
      "--header <header>",
      'Header for servers hosted by their publisher, "Name: value" (repeatable)',
      (value: string, previous: string[] | undefined) => [...(previous ?? []), value],
    )
    .option(
      "--skip-subscription-check",
      "Install a paid server without checking your subscription",
    )
    .option("--force", "Replace an existing entry with the same name")
    .option("--dry-run", "Show what would change; write nothing and fetch no key")
    .option("--json", "Print one JSON result on stdout; never prompts")
    .option(
      "--allow-endpoint-override",
      "Write credentials even when MCPIZE_* endpoint overrides are set",
    )
    .addHelpText(
      "after",
      `
Examples:
  $ mcpize install github-mcp
  $ mcpize install github-mcp --client claude-code
  $ mcpize install github-mcp --client cursor --dry-run
  $ mcpize install github-mcp --client cursor --json

${INSTALL_EXIT_CODES_HELP}`,
    )
    .configureOutput({
      // Parse errors are rendered by the install command (text or --json).
      outputError: () => {},
    })
    .exitOverride((err) => {
      if (
        err.code === "commander.helpDisplayed" ||
        err.code === "commander.help" ||
        err.code === "commander.version"
      ) {
        process.exit(err.exitCode);
      }
      throw new InstallParseError(err);
    })
    .action(async (slug: string, options: InstallCommandOptions) => {
      const { installCommand } = await import("./install.js");
      await installCommand(slug, options, context);
    });
}

/**
 * `program.parse()` that turns a parse error on `install` into the install
 * USAGE output. Other commands keep Commander's default handling.
 */
export async function parseWithInstallErrors(program: Command, argv?: readonly string[]): Promise<void> {
  try {
    if (argv) program.parse([...argv]);
    else program.parse();
  } catch (error) {
    if (!(error instanceof InstallParseError)) throw error;
    const { reportInstallUsageError } = await import("./install.js");
    reportInstallUsageError(error.commanderError, argv ?? process.argv);
  }
}
