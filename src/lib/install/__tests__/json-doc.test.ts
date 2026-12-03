import { describe, it, expect } from "vitest";
import { serializeDocument, toErrorDocument, toSuccessDocument, toWithheldDocument } from "../json-doc.js";
import { InstallError, type InstallResult } from "../types.js";

const KEY = "sk_TESTSECRET_0123456789";

function result(overrides: Partial<InstallResult> = {}): InstallResult {
  return {
    status: "installed",
    server: {
      slug: "weather-pro",
      name: "Weather Pro",
      id: "id-1",
      endpoint: "https://weather-pro.mcpize.run",
      via_gateway: true,
      listed: true,
      kind: "gateway-paid",
      x402: true,
    },
    client: { id: "cursor", label: "Cursor", method: "file" },
    entry_name: "weather-pro",
    auth: {
      mode: "api_key",
      secret_stored: "config_file",
      env_var: null,
      subscription: "active",
      organization_id: null,
    },
    change: {
      action: "add_entry",
      path: "/h/.cursor/mcp.json",
      backup_path: null,
      command: null,
      entry: { url: "https://weather-pro.mcpize.run", headers: { Authorization: `Bearer ${KEY}` } },
    },
    manual: null,
    next_steps: ["Restart Cursor, or toggle the server in Settings → MCP"],
    warnings: [],
    ...overrides,
  };
}

describe("toSuccessDocument", () => {
  it("schema_version first, ok true, entry headers redacted", () => {
    const doc = toSuccessDocument(result(), [KEY]);
    expect(Object.keys(doc)[0]).toBe("schema_version");
    expect(doc.ok).toBe(true);
    expect(doc.change.entry).toEqual({
      url: "https://weather-pro.mcpize.run",
      headers: { Authorization: "<redacted>" },
    });
    const text = serializeDocument(doc);
    expect(text).not.toContain("TESTSECRET");
    expect(text.endsWith("}\n")).toBe(true);
  });

  it("redacts a command argv", () => {
    const doc = toSuccessDocument(
      result({
        client: { id: "claude-code", label: "Claude Code", method: "cli" },
        change: {
          action: "cli_add",
          path: null,
          backup_path: null,
          command: ["claude", "mcp", "add", "x", "u", "--header", `Authorization: Bearer ${KEY}`],
          entry: null,
        },
      }),
      [KEY],
    );
    expect(doc.change.command?.at(-1)).toBe("Authorization: <redacted>");
  });

  it("throws rather than print a secret that slipped into another field", () => {
    expect(() => toSuccessDocument(result({ next_steps: [`use ${KEY}`] }), [KEY])).toThrow(InstallError);
  });

  it.each([
    ["X-Jira-Url", "https://acme.atlassian.net", "https://jira-mcp.example.com/mcp"],
    ["X-Tenant", "acme-production", "https://acme-production.example.com/mcp"],
    ["X-Debug", "true", "https://x.example.com/mcp"],
  ])("publisher header %s that shares text with the output is not a false leak", (name, value, endpoint) => {
    const r = result({
      server: { ...result().server, endpoint, via_gateway: false, kind: "external", x402: false },
      auth: { ...result().auth, mode: "publisher_headers" },
      change: { ...result().change, entry: { url: endpoint, headers: { [name]: value } } },
    });
    const doc = toSuccessDocument(r, [value]);
    expect(doc.change.entry?.headers).toEqual({ [name]: "<redacted>" });
    expect(doc.server.endpoint).toBe(endpoint);
  });

  it("withheld summary: ok true, status and path only", () => {
    const doc = toWithheldDocument(result({ change: { ...result().change, backup_path: "/h/b" } }));
    expect(doc).toEqual({
      schema_version: 1,
      ok: true,
      status: "installed",
      client: { id: "cursor", label: "Cursor", method: "file" },
      entry_name: "weather-pro",
      change: { action: "add_entry", path: "/h/.cursor/mcp.json", backup_path: "/h/b" },
      warnings: [expect.objectContaining({ code: "OUTPUT_WITHHELD" })],
    });
    expect(JSON.stringify(doc)).not.toContain(KEY);
  });
});

describe("toErrorDocument", () => {
  it("shape and redaction", () => {
    const err = new InstallError("NOT_SUBSCRIBED", "You're not subscribed", { page_url: "https://mcpize.com/mcp/x" });
    const doc = toErrorDocument(err);
    expect(Object.keys(doc)[0]).toBe("schema_version");
    expect(doc).toEqual({
      schema_version: 1,
      ok: false,
      error: {
        code: "NOT_SUBSCRIBED",
        exit_code: 4,
        message: "You're not subscribed",
        details: { page_url: "https://mcpize.com/mcp/x" },
      },
    });
  });

  it("ACTION_REQUIRED exits 9 and carries the command", () => {
    const err = new InstallError("ACTION_REQUIRED", "Run this yourself in a terminal", {
      command: ["codex", "mcp", "add", "gh", "--url", "https://gh.mcpize.run"],
    });
    const doc = toErrorDocument(err);
    expect(doc.error.exit_code).toBe(9);
    expect(doc.error.details.command).toEqual(["codex", "mcp", "add", "gh", "--url", "https://gh.mcpize.run"]);
  });

  it("redacts secrets in message and details", () => {
    const err = new InstallError("CLIENT_COMMAND_FAILED", `failed with ${KEY}`, { stderr: `Bearer ${KEY}` });
    const text = serializeDocument(toErrorDocument(err, [KEY]));
    expect(text).not.toContain("TESTSECRET");
  });
});
