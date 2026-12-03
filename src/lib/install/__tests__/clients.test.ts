import { describe, it, expect } from "vitest";
import {
  CLIENTS,
  appConfigDir,
  buildClaudeAddArgs,
  buildClaudeDesktopLink,
  buildClaudeDesktopSteps,
  buildClaudeGetArgs,
  buildClaudeRemoveArgs,
  buildClaudeStateEntry,
  buildCodexAddArgs,
  buildCodexGetArgs,
  buildCursorEntry,
  buildVscodeEntry,
  buildVscodeManual,
  claudeStatePath,
  classifyClaudeGet,
  classifyCodexGet,
  clientRequiredError,
  codexConfigPath,
  codexHome,
  compareClaudeStateEntry,
  cursorConfigPath,
  orderClientChoices,
  resolveClientId,
  vscodeConfigPath,
  type PathEnv,
} from "../clients.js";
import { InstallError } from "../types.js";

const mac: PathEnv = { env: {}, homedir: "/Users/u", platform: "darwin" };
const linux: PathEnv = { env: {}, homedir: "/home/u", platform: "linux" };
const win: PathEnv = { env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, homedir: "C:\\Users\\u", platform: "win32" };

describe("resolveClientId", () => {
  it.each([
    ["claude-code", "claude-code"],
    ["claude", "claude-code"],
    ["CLAUDE", "claude-code"],
    ["code", "vscode"],
    ["copilot", "vscode"],
    ["desktop", "claude-desktop"],
    ["Cursor", "cursor"],
    [" codex ", "codex"],
  ])("%s -> %s", (input, id) => {
    expect(resolveClientId(input)).toBe(id);
  });

  it("unknown id lists the valid ids", () => {
    try {
      resolveClientId("windsurf");
      expect.unreachable();
    } catch (e) {
      const err = e as InstallError;
      expect(err.code).toBe("UNKNOWN_CLIENT");
      expect(err.exitCode).toBe(2);
      expect(err.details.valid_clients).toEqual(["claude-code", "codex", "cursor", "vscode", "claude-desktop"]);
      expect(err.message).toContain("claude-code, codex, cursor, vscode, claude-desktop");
    }
  });

  it("CLIENT_REQUIRED lists the clients", () => {
    const err = clientRequiredError();
    expect(err.code).toBe("CLIENT_REQUIRED");
    expect(err.exitCode).toBe(2);
  });
});

describe("registry shape (SCOPE-V1)", () => {
  it("methods and auth support", () => {
    expect(CLIENTS["claude-code"].method).toBe("cli");
    expect(CLIENTS.codex.method).toBe("cli");
    expect(CLIENTS.cursor.method).toBe("file");
    expect(CLIENTS.vscode.method).toBe("manual");
    expect(CLIENTS["claude-desktop"].method).toBe("manual");
    expect(CLIENTS.codex.supportedAuthModes).toEqual(["url_only"]);
    expect(CLIENTS.vscode.supportedAuthModes).toEqual(["url_only"]);
    expect(CLIENTS["claude-desktop"].supportedAuthModes).toEqual(["url_only"]);
    expect(CLIENTS.cursor.supportedAuthModes).toContain("api_key");
    expect(CLIENTS["claude-code"].supportedAuthModes).toContain("api_key");
  });

  it("print-only exit codes: 0 only for claude-desktop, 9 for vscode (critique I2)", () => {
    expect(CLIENTS["claude-desktop"].manualExitCode).toBe(0);
    expect(CLIENTS.vscode.manualExitCode).toBe(9);
  });

  it("picker puts detected clients first", () => {
    const order = orderClientChoices(new Set(["cursor", "codex"])).map((c) => `${c.id}:${c.detected}`);
    expect(order).toEqual([
      "codex:true",
      "cursor:true",
      "claude-code:false",
      "vscode:false",
      "claude-desktop:false",
    ]);
  });
});

describe("paths", () => {
  it("cursor uses homedir on every OS", () => {
    expect(cursorConfigPath(mac)).toBe("/Users/u/.cursor/mcp.json");
    expect(cursorConfigPath(win)).toBe("C:\\Users\\u\\.cursor\\mcp.json");
  });

  it("vscode honours COPILOT_HOME", () => {
    expect(vscodeConfigPath(linux)).toBe("/home/u/.copilot/mcp-config.json");
    expect(vscodeConfigPath({ ...linux, env: { COPILOT_HOME: "/x/cp" } })).toBe("/x/cp/mcp-config.json");
  });

  it("claude state file honours CLAUDE_CONFIG_DIR, empty means unset", () => {
    expect(claudeStatePath(mac)).toBe("/Users/u/.claude.json");
    expect(claudeStatePath({ ...mac, env: { CLAUDE_CONFIG_DIR: "/sbx/cc" } })).toBe("/sbx/cc/.claude.json");
    expect(claudeStatePath({ ...mac, env: { CLAUDE_CONFIG_DIR: "" } })).toBe("/Users/u/.claude.json");
  });

  it("codex home honours CODEX_HOME", () => {
    expect(codexHome(linux)).toBe("/home/u/.codex");
    expect(codexConfigPath({ ...linux, env: { CODEX_HOME: "/c" } })).toBe("/c/config.toml");
  });

  it("app config dir per OS", () => {
    expect(appConfigDir(mac)).toBe("/Users/u/Library/Application Support");
    expect(appConfigDir(win)).toBe("C:\\Users\\u\\AppData\\Roaming");
    expect(appConfigDir(linux)).toBe("/home/u/.config");
    expect(appConfigDir({ ...linux, env: { XDG_CONFIG_HOME: "/xdg" } })).toBe("/xdg");
  });

  it("detect paths", () => {
    expect(CLIENTS["claude-desktop"].detectPaths(mac)).toEqual(["/Users/u/Library/Application Support/Claude"]);
    expect(CLIENTS.cursor.detectPaths(linux)).toEqual(["/home/u/.cursor"]);
    expect(CLIENTS.vscode.detectPaths(linux)).toEqual(["/home/u/.copilot", "/home/u/.config/Code"]);
  });
});

describe("entry builders", () => {
  const url = "https://github-mcp.mcpize.run";

  it("cursor entry has no type", () => {
    expect(buildCursorEntry(url)).toEqual({ url });
    expect(buildCursorEntry(url, { Authorization: "Bearer k" })).toEqual({
      url,
      headers: { Authorization: "Bearer k" },
    });
    expect(buildCursorEntry(url, {})).toEqual({ url });
  });

  it("vscode entry", () => {
    expect(buildVscodeEntry(url)).toEqual({ type: "http", url, tools: ["*"] });
  });

  it("claude add argv puts headers after the URL and always uses user scope", () => {
    expect(buildClaudeAddArgs("gh", url, { Authorization: "Bearer k" })).toEqual([
      "mcp",
      "add",
      "--transport",
      "http",
      "--scope",
      "user",
      "gh",
      url,
      "--header",
      "Authorization: Bearer k",
    ]);
    expect(buildClaudeAddArgs("gh", url)).toEqual(["mcp", "add", "--transport", "http", "--scope", "user", "gh", url]);
    expect(buildClaudeGetArgs("gh")).toEqual(["mcp", "get", "gh"]);
    expect(buildClaudeRemoveArgs("gh")).toEqual(["mcp", "remove", "--scope", "user", "gh"]);
  });

  it("codex argv is URL-only", () => {
    expect(buildCodexAddArgs("gh", url)).toEqual(["mcp", "add", "gh", "--url", url]);
    expect(buildCodexGetArgs("gh")).toEqual(["mcp", "get", "gh", "--json"]);
  });

  it("claude desktop link encodes name and URL", () => {
    expect(buildClaudeDesktopLink("github-mcp", url)).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=github-mcp&connectorUrl=https%3A%2F%2Fgithub-mcp.mcpize.run",
    );
    expect(buildClaudeDesktopLink("a&b=c", "https://x.y/?q=1&r=2")).toContain(
      "connectorName=a%26b%3Dc&connectorUrl=https%3A%2F%2Fx.y%2F%3Fq%3D1%26r%3D2",
    );
    const { steps, link } = buildClaudeDesktopSteps("github-mcp", url);
    expect(steps[0]).toContain(link);
  });

  it("vscode manual prints the documented path and the entry", () => {
    const m = buildVscodeManual(linux, "gh", url);
    expect(m.path).toBe("/home/u/.copilot/mcp-config.json");
    expect(m.entry).toEqual({ type: "http", url, tools: ["*"] });
    expect(m.steps.join("\n")).toContain('"gh": {"type":"http"');
  });
});

describe("compareClaudeStateEntry (critique I4)", () => {
  const url = "https://github-mcp.mcpize.run";
  const expected = buildClaudeStateEntry(url);

  it("missing file and missing entry", () => {
    expect(compareClaudeStateEntry(null, "gh", expected)).toBe("missing");
    expect(compareClaudeStateEntry('{"userID":"x"}', "gh", expected)).toBe("missing");
    expect(compareClaudeStateEntry('{"mcpServers":{"other":{}}}', "gh", expected)).toBe("missing");
  });

  it("same entry as claude writes it", () => {
    const text = JSON.stringify({ mcpServers: { gh: { type: "http", url } }, projects: {} });
    expect(compareClaudeStateEntry(text, "gh", expected)).toBe("same");
  });

  it("same with matching headers, different with other headers", () => {
    const withKey = buildClaudeStateEntry(url, { Authorization: "Bearer k1" });
    const text = JSON.stringify({ mcpServers: { gh: { type: "http", url, headers: { Authorization: "Bearer k1" } } } });
    expect(compareClaudeStateEntry(text, "gh", withKey)).toBe("same");
    expect(compareClaudeStateEntry(text, "gh", buildClaudeStateEntry(url, { Authorization: "Bearer k2" }))).toBe(
      "different",
    );
    expect(compareClaudeStateEntry(text, "gh", expected)).toBe("different");
  });

  it("different url or type", () => {
    expect(
      compareClaudeStateEntry(JSON.stringify({ mcpServers: { gh: { type: "http", url: "https://x" } } }), "gh", expected),
    ).toBe("different");
    expect(
      compareClaudeStateEntry(JSON.stringify({ mcpServers: { gh: { type: "stdio", command: "x" } } }), "gh", expected),
    ).toBe("different");
  });

  it("unparsable state is unknown", () => {
    expect(compareClaudeStateEntry("{not json", "gh", expected)).toBe("unknown");
    expect(compareClaudeStateEntry('{"mcpServers": []}', "gh", expected)).toBe("unknown");
  });
});

describe("classifyClaudeGet", () => {
  it("maps exit codes", () => {
    expect(classifyClaudeGet({ code: 0, stdout: "x", stderr: "" })).toBe("exists");
    expect(
      classifyClaudeGet({ code: 1, stdout: "", stderr: 'No MCP server named "gh". Run `claude mcp add` to add one.' }),
    ).toBe("missing");
    expect(classifyClaudeGet({ code: 1, stdout: "", stderr: "boom" })).toBe("error");
    expect(classifyClaudeGet({ code: null, stdout: "", stderr: "" })).toBe("error");
  });
});

describe("classifyCodexGet (critique M5)", () => {
  const url = "https://github-mcp.mcpize.run";
  const out = (transport: Record<string, unknown>) => ({
    code: 0,
    stdout: JSON.stringify({ name: "gh", enabled: true, transport }),
    stderr: "",
  });

  it("missing", () => {
    expect(classifyCodexGet({ code: 1, stdout: "", stderr: "Error: No MCP server named 'gh' found." }, url)).toBe(
      "missing",
    );
  });

  it("same URL, no bearer env var, no headers", () => {
    expect(
      classifyCodexGet(
        out({ type: "streamable_http", url, bearer_token_env_var: null, http_headers: null, env_http_headers: null }),
        url,
      ),
    ).toBe("same");
  });

  it("different URL, bearer env var or static headers", () => {
    expect(classifyCodexGet(out({ type: "streamable_http", url: "https://x" }), url)).toBe("different");
    expect(classifyCodexGet(out({ type: "streamable_http", url, bearer_token_env_var: "K" }), url)).toBe("different");
    expect(classifyCodexGet(out({ type: "streamable_http", url, http_headers: { A: "b" } }), url)).toBe("different");
    expect(classifyCodexGet(out({ type: "stdio", command: "x" }), url)).toBe("different");
  });

  it("unparsable stdout is different, other failures are errors", () => {
    expect(classifyCodexGet({ code: 0, stdout: "not json", stderr: "" }, url)).toBe("different");
    expect(classifyCodexGet({ code: 2, stdout: "", stderr: "x" }, url)).toBe("error");
  });
});
