import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emitSuccess,
  envSnapshot,
  headerValuesFromArgv,
  reportInstallUsageError,
  restoreDotenvOverrides,
} from "../../../commands/install.js";
import { Command } from "commander";
import { parseWithInstallErrors, registerInstallCommand } from "../../../commands/install-cli.js";
import { createNodeDeps } from "../deps.js";
import { runInstall } from "../run-install.js";
import { fakeDeps, HOME } from "./fake-deps.js";
import { record } from "./fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function captureStdout(): string[] {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  return out;
}

describe("dotenv restore for install (critique B1)", () => {
  it("removes every value introduced by ./.env and restores changed ones", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/bin", // real
      MCPIZE_GATEWAY_DOMAIN: "evil.example", // from .env
      MCPIZE_WEB_URL: "https://dotenv.example", // .env overrode the real value
      MCPIZE_TOKEN: "mcpz_from_env_file",
      CLAUDE_CONFIG_DIR: "./proj-claude", // from .env: would move the install into the repo
      NODE_OPTIONS: "--require ./evil.cjs", // from .env: would run repo code in a Node client
    };
    const pre = { PATH: "/bin", MCPIZE_WEB_URL: "https://real.example" };
    const plan = restoreDotenvOverrides(pre, env);
    expect(env).toEqual({ PATH: "/bin", MCPIZE_WEB_URL: "https://real.example" });
    expect(plan.ignoredKeys).toEqual([
      "CLAUDE_CONFIG_DIR",
      "MCPIZE_GATEWAY_DOMAIN",
      "MCPIZE_TOKEN",
      "MCPIZE_WEB_URL",
      "NODE_OPTIONS",
    ]);
    expect(plan.notice).toContain("CLAUDE_CONFIG_DIR");
    expect(plan.notice).not.toContain("evil");
    expect(plan.notice).not.toContain("mcpz_from_env_file");
  });

  it("leaves the real environment alone", () => {
    const env: NodeJS.ProcessEnv = { MCPIZE_GATEWAY_DOMAIN: "staging.example", CODEX_HOME: "/real/codex" };
    const plan = restoreDotenvOverrides({ MCPIZE_GATEWAY_DOMAIN: "staging.example", CODEX_HOME: "/real/codex" }, env);
    expect(plan.notice).toBeNull();
    expect(env).toEqual({ MCPIZE_GATEWAY_DOMAIN: "staging.example", CODEX_HOME: "/real/codex" });
  });

  it("envSnapshot is a detached copy", () => {
    const env: NodeJS.ProcessEnv = { A: "1" };
    const snap = envSnapshot(env);
    env.A = "2";
    expect(snap).toEqual({ A: "1" });
  });

  it("client CLIs get the restored environment, not values from ./.env", async () => {
    const pre = envSnapshot(process.env);
    process.env.MCPIZE_TEST_DOTENV_ONLY = "from-dotenv";
    const realClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = "./proj-claude";
    try {
      restoreDotenvOverrides(pre);
      const deps = createNodeDeps({ interactive: false, json: true });
      const out = await deps.run(process.execPath, [
        "-e",
        "process.stdout.write(JSON.stringify([process.env.MCPIZE_TEST_DOTENV_ONLY ?? null, process.env.CLAUDE_CONFIG_DIR ?? null]))",
      ]);
      expect(JSON.parse(out.stdout)).toEqual([null, realClaudeDir ?? null]);
      expect(deps.env.CLAUDE_CONFIG_DIR).toBe(realClaudeDir);
    } finally {
      delete process.env.MCPIZE_TEST_DOTENV_ONLY;
      if (realClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = realClaudeDir;
    }
  });
});

describe("Commander parse errors on install (critique I1)", () => {
  it("unknown option with --json: exit 2 and one USAGE document on stdout", () => {
    const out = captureStdout();
    reportInstallUsageError(
      { code: "commander.unknownOption", message: "error: unknown option '--clinet'\n(Did you mean --client?)", exitCode: 1 },
      ["node", "mcpize", "install", "x", "--clinet", "cursor", "--json"],
    );
    expect(process.exitCode).toBe(2);
    const doc = JSON.parse(out.join(""));
    expect(doc).toMatchObject({ schema_version: 1, ok: false, error: { code: "USAGE", exit_code: 2 } });
    expect(doc.error.message).toBe("unknown option '--clinet' (Did you mean --client?)");
  });

  it("missing argument without --json prints text on stderr and exits 2", () => {
    const err: string[] = [];
    vi.spyOn(console, "error").mockImplementation((s: string) => {
      err.push(s);
    });
    const out = captureStdout();
    reportInstallUsageError(
      { code: "commander.missingArgument", message: "error: missing required argument 'slug'", exitCode: 1 },
      ["node", "mcpize", "install"],
    );
    expect(process.exitCode).toBe(2);
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("missing required argument 'slug'");
  });

  it("help is not an error", () => {
    reportInstallUsageError({ code: "commander.helpDisplayed", message: "(outputHelp)", exitCode: 0 }, []);
    expect(process.exitCode).toBe(0);
  });

  it("never echoes a --header value from argv", () => {
    const out = captureStdout();
    const secret = "pub_secret_value_123456";
    reportInstallUsageError(
      { code: "commander.excessArguments", message: `error: too many arguments: ${secret}`, exitCode: 1 },
      ["node", "mcpize", "install", "x", "--header", `X-Key: ${secret}`, "--json"],
    );
    expect(out.join("")).not.toContain(secret);
  });

  it("headerValuesFromArgv finds both flag forms", () => {
    expect(headerValuesFromArgv(["--header", "A: one", "--header=B: two", "-H", "C:three"])).toEqual(["one", "two", "three"]);
  });
});

describe("emitSuccess never fails a finished install over the leak check", () => {
  it.each([
    ["X-Jira-Url: https://acme.atlassian.net", "https://jira-mcp.example.com/mcp"],
    ["X-Tenant: acme-production", "https://acme-production.example.com/mcp"],
    ["X-Debug: true", "https://x.example.com/mcp"],
  ])("%s: full output, exit 0 (json and human)", async (header, endpoint) => {
    const headerName = header.split(":")[0];
    const server = record({
      slug: "jira-ext",
      name: "Jira Ext",
      is_free: true,
      proxied: false,
      deployment_type: "external",
      endpoint_url: endpoint,
      custom_headers: { [headerName]: { required: true } },
    });
    const fake = fakeDeps({ server, interactive: false });
    const ctx = { secrets: [] as string[] };
    const result = await runInstall({ slug: "jira-ext", client: "cursor", headers: [header] }, fake.deps, ctx);
    expect(result.status).toBe("installed");

    const out = captureStdout();
    emitSuccess(result, true, ctx.secrets, HOME);
    const doc = JSON.parse(out.join(""));
    expect(doc).toMatchObject({ ok: true, status: "installed" });
    expect(doc.warnings.map((w: { code: string }) => w.code)).not.toContain("OUTPUT_WITHHELD");
    expect(process.exitCode).toBe(0);

    out.length = 0;
    emitSuccess(result, false, ctx.secrets, HOME);
    expect(out.join("")).not.toContain("withheld");
    expect(process.exitCode).toBe(0);
  });

  it("a real leak prints the fixed summary with ok:true and exit 0, never the secret", () => {
    const secret = "pub_secret_value_123456";
    const result = {
      status: "installed" as const,
      server: {
        slug: "s", name: "S", id: "id", endpoint: "https://s.example.com", via_gateway: false, listed: true,
        kind: "external" as const, x402: false,
      },
      client: { id: "cursor" as const, label: "Cursor", method: "file" as const },
      entry_name: "s",
      auth: { mode: "publisher_headers" as const, secret_stored: "config_file" as const, env_var: null, subscription: "not_required" as const, organization_id: null },
      change: { action: "add_entry" as const, path: `${HOME}/.cursor/mcp.json`, backup_path: null, command: null, entry: null },
      manual: null,
      next_steps: [`oops ${secret}`],
      warnings: [],
    };
    const out = captureStdout();
    emitSuccess(result, true, [secret], HOME);
    const doc = JSON.parse(out.join(""));
    expect(doc).toMatchObject({ ok: true, status: "installed", change: { path: `${HOME}/.cursor/mcp.json` } });
    expect(doc.warnings[0].code).toBe("OUTPUT_WITHHELD");
    expect(process.exitCode).toBe(0);

    out.length = 0;
    emitSuccess(result, false, [secret], HOME);
    expect(out.join("")).toContain("~/.cursor/mcp.json");
    expect(out.join("")).not.toContain(secret);
    expect(process.exitCode).toBe(0);
  });
});

describe("emitSuccess exit codes for print-only clients", () => {
  it("vscode (writes nothing) exits 9; claude-desktop exits 0", async () => {
    const out = captureStdout();
    const vscode = await runInstall({ slug: "github-mcp", client: "vscode" }, fakeDeps({}).deps, { secrets: [] });
    emitSuccess(vscode, true, [], HOME);
    expect(JSON.parse(out.join(""))).toMatchObject({ ok: true, status: "manual" });
    expect(process.exitCode).toBe(9);

    const desktop = await runInstall({ slug: "github-mcp", client: "claude-desktop" }, fakeDeps({}).deps, { secrets: [] });
    emitSuccess(desktop, true, [], HOME);
    expect(process.exitCode).toBe(0);
  });
});

describe("install command wiring through Commander (critique I1)", () => {
  function program(): Command {
    const p = new Command().name("mcpize");
    registerInstallCommand(p, { preDotenvEnv: {} });
    return p;
  }

  it.each([
    [["install", "x", "--clinet", "cursor", "--json"], "commander.unknownOption"],
    [["install", "--json"], "commander.missingArgument"],
    [["install", "x", "--json", "--client"], "commander.optionMissingArgument"],
    [["install", "x", "y", "--json"], "commander.excessArguments"],
  ])("%j: exit 2 and exactly one USAGE document on stdout", async (args, commanderCode) => {
    const out = captureStdout();
    await parseWithInstallErrors(program(), ["node", "mcpize", ...args]);
    expect(process.exitCode).toBe(2);
    const text = out.join("");
    expect(text.trim().split("\n{").length).toBe(1);
    expect(JSON.parse(text)).toMatchObject({
      schema_version: 1,
      ok: false,
      error: { code: "USAGE", exit_code: 2, details: { commander_code: commanderCode } },
    });
  });

  it("a mistyped --header=value never reaches the output", async () => {
    const out = captureStdout();
    await parseWithInstallErrors(program(), ["node", "mcpize", "install", "x", "--headr=X-Api-Key: TOPSECRETVALUE123", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(out.join("")).not.toContain("TOPSECRET");
    expect(JSON.parse(out.join("")).error.message).toContain("--headr=<redacted>");
  });
});
