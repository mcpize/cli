/**
 * Client registry for `mcpize install` v1 (pure data plus pure helpers).
 *
 * Paths are resolved from an injected PathEnv so tests never read the real
 * home directory or environment.
 */

import path from "node:path";
import jsonc from "jsonc-parser";
import type { ParseError } from "jsonc-parser";
import { isDeepStrictEqual } from "node:util";
import {
  CLIENT_IDS,
  InstallError,
  type AuthMode,
  type ClientId,
  type ClientMethod,
  type JsonObject,
} from "./types.js";
import { sanitizeText } from "./validate.js";

export interface PathEnv {
  env: Record<string, string | undefined>;
  homedir: string;
  platform: NodeJS.Platform;
}

export interface ClientDefinition {
  id: ClientId;
  label: string;
  aliases: readonly string[];
  method: ClientMethod;
  /** Executable for method "cli". */
  binary?: "claude" | "codex";
  /** Auth modes this client can be installed with in v1. */
  supportedAuthModes: readonly AuthMode[];
  /** Exit code when the run ends with printed steps only (method "manual"). */
  manualExitCode?: 0 | 9;
  /** Config file we write (cursor) or document (vscode, print-only). */
  configPath?: (pe: PathEnv) => string;
  /** Key holding the servers object in that file. */
  serversKey?: "mcpServers";
  /** Paths whose existence suggests the client is installed (for the picker). */
  detectPaths: (pe: PathEnv) => string[];
  /** Human next steps after a successful install. */
  nextSteps: (entryName: string) => string[];
}

function pathFor(pe: PathEnv): path.PlatformPath {
  return pe.platform === "win32" ? path.win32 : path.posix;
}

/** Non-empty env value, else undefined (an empty string behaves as unset). */
function envValue(pe: PathEnv, name: string): string | undefined {
  const value = pe.env[name];
  return value !== undefined && value !== "" ? value : undefined;
}

/** Per-OS application config dir: macOS Application Support, %APPDATA%, $XDG_CONFIG_HOME or ~/.config. */
export function appConfigDir(pe: PathEnv): string {
  const p = pathFor(pe);
  if (pe.platform === "darwin") return p.join(pe.homedir, "Library", "Application Support");
  if (pe.platform === "win32") {
    return envValue(pe, "APPDATA") ?? p.join(pe.homedir, "AppData", "Roaming");
  }
  return envValue(pe, "XDG_CONFIG_HOME") ?? p.join(pe.homedir, ".config");
}

/** ~/.cursor/mcp.json (homedir on every OS). */
export function cursorConfigPath(pe: PathEnv): string {
  return pathFor(pe).join(pe.homedir, ".cursor", "mcp.json");
}

/** $COPILOT_HOME/mcp-config.json, else ~/.copilot/mcp-config.json. Print-only in v1. */
export function vscodeConfigPath(pe: PathEnv): string {
  const p = pathFor(pe);
  const copilotHome = envValue(pe, "COPILOT_HOME") ?? p.join(pe.homedir, ".copilot");
  return p.join(copilotHome, "mcp-config.json");
}

/** Claude Code's config dir: $CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudeConfigDir(pe: PathEnv): string {
  return envValue(pe, "CLAUDE_CONFIG_DIR") ?? pathFor(pe).join(pe.homedir, ".claude");
}

/**
 * Claude Code's state file holding user-scope MCP servers. Read-only, only for
 * the idempotency comparison (critique I4). Verified in a sandbox with Claude
 * Code 2.1.x: `$CLAUDE_CONFIG_DIR/.claude.json` when set, else `~/.claude.json`.
 */
export function claudeStatePath(pe: PathEnv): string {
  const p = pathFor(pe);
  const dir = envValue(pe, "CLAUDE_CONFIG_DIR");
  return dir ? p.join(dir, ".claude.json") : p.join(pe.homedir, ".claude.json");
}

/** $CODEX_HOME, else ~/.codex. */
export function codexHome(pe: PathEnv): string {
  return envValue(pe, "CODEX_HOME") ?? pathFor(pe).join(pe.homedir, ".codex");
}

export function codexConfigPath(pe: PathEnv): string {
  return pathFor(pe).join(codexHome(pe), "config.toml");
}

export const CLIENTS: Readonly<Record<ClientId, ClientDefinition>> = {
  "claude-code": {
    id: "claude-code",
    label: "Claude Code",
    aliases: ["claude", "claudecode", "claude_code"],
    method: "cli",
    binary: "claude",
    supportedAuthModes: ["url_only", "api_key", "publisher_headers"],
    detectPaths: (pe) => [claudeStatePath(pe), claudeConfigDir(pe)],
    nextSteps: (name) => [
      `Start a new Claude Code session, then run /mcp (or: claude mcp login ${name})`,
    ],
  },
  codex: {
    id: "codex",
    label: "Codex",
    aliases: ["openai-codex", "codex-cli"],
    method: "cli",
    binary: "codex",
    supportedAuthModes: ["url_only"],
    detectPaths: (pe) => [codexHome(pe)],
    nextSteps: () => ["Restart Codex (CLI: new session; app: Restart; IDE: restart the extension)"],
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    aliases: [],
    method: "file",
    supportedAuthModes: ["url_only", "api_key", "publisher_headers"],
    configPath: cursorConfigPath,
    serversKey: "mcpServers",
    detectPaths: (pe) => [pathFor(pe).dirname(cursorConfigPath(pe))],
    nextSteps: () => ["Restart Cursor, or toggle the server in Settings → MCP"],
  },
  vscode: {
    id: "vscode",
    label: "VS Code (GitHub Copilot)",
    aliases: ["code", "copilot", "vs-code", "visual-studio-code"],
    method: "manual",
    // Print-only in v1: nothing is written, so a script checking only $? must
    // not read this as installed (critique I2; 0 is kept for claude-desktop only).
    manualExitCode: 9,
    supportedAuthModes: ["url_only"],
    configPath: vscodeConfigPath,
    serversKey: "mcpServers",
    detectPaths: (pe) => [
      pathFor(pe).dirname(vscodeConfigPath(pe)),
      pathFor(pe).join(appConfigDir(pe), "Code"),
    ],
    nextSteps: () => [
      "Reload VS Code (Developer: Reload Window), then open Copilot Chat in Agent mode",
    ],
  },
  "claude-desktop": {
    id: "claude-desktop",
    label: "Claude Desktop and claude.ai",
    aliases: ["desktop", "claude-ai", "claudeai", "claude.ai"],
    method: "manual",
    manualExitCode: 0,
    supportedAuthModes: ["url_only"],
    detectPaths: (pe) => [pathFor(pe).join(appConfigDir(pe), "Claude")],
    nextSteps: () => [],
  },
};

export const CLIENT_LIST: readonly ClientDefinition[] = CLIENT_IDS.map((id) => CLIENTS[id]);

/** Resolve `--client` (id or alias, case-insensitive). Throws UNKNOWN_CLIENT. */
export function resolveClientId(input: string): ClientId {
  const needle = input.trim().toLowerCase();
  for (const def of CLIENT_LIST) {
    if (def.id === needle || def.aliases.includes(needle)) return def.id;
  }
  throw new InstallError(
    "UNKNOWN_CLIENT",
    `Unknown client "${sanitizeText(input, 40)}". Use one of: ${CLIENT_IDS.join(", ")}`,
    { valid_clients: [...CLIENT_IDS] },
  );
}

export function getClient(id: ClientId): ClientDefinition {
  return CLIENTS[id];
}

export function clientRequiredError(): InstallError {
  return new InstallError(
    "CLIENT_REQUIRED",
    `Choose a client with --client <id>. Options: ${CLIENT_IDS.join(", ")}`,
    { valid_clients: [...CLIENT_IDS] },
  );
}

/** Picker order: detected clients first, registry order otherwise. */
export function orderClientChoices(
  detected: ReadonlySet<ClientId>,
): { id: ClientId; label: string; detected: boolean }[] {
  const all = CLIENT_LIST.map((c) => ({ id: c.id, label: c.label, detected: detected.has(c.id) }));
  return [...all.filter((c) => c.detected), ...all.filter((c) => !c.detected)];
}

// ============================================
// Entry builders
// ============================================

function withHeaders(entry: JsonObject, headers: Record<string, string> | undefined): JsonObject {
  return headers && Object.keys(headers).length > 0 ? { ...entry, headers: { ...headers } } : entry;
}

/** Cursor: `{url}` or `{url, headers}`. Remote entries take no `type`. */
export function buildCursorEntry(url: string, headers?: Record<string, string>): JsonObject {
  return withHeaders({ url }, headers);
}

/** VS Code / Copilot entry, printed only in v1. */
export function buildVscodeEntry(url: string): JsonObject {
  return { type: "http", url, tools: ["*"] };
}

/** The entry `claude mcp add --transport http` writes, for the read-only comparison. */
export function buildClaudeStateEntry(url: string, headers?: Record<string, string>): JsonObject {
  return withHeaders({ type: "http", url }, headers);
}

/** `claude mcp add`: headers MUST follow the URL because `-H` is variadic. */
export function buildClaudeAddArgs(
  name: string,
  url: string,
  headers?: Record<string, string>,
): string[] {
  const args = ["mcp", "add", "--transport", "http", "--scope", "user", name, url];
  for (const [key, value] of Object.entries(headers ?? {})) {
    args.push("--header", `${key}: ${value}`);
  }
  return args;
}

export function buildClaudeGetArgs(name: string): string[] {
  return ["mcp", "get", name];
}

export function buildClaudeRemoveArgs(name: string): string[] {
  return ["mcp", "remove", "--scope", "user", name];
}

/** `codex mcp add <name> --url <url>`: URL only in v1. */
export function buildCodexAddArgs(name: string, url: string): string[] {
  return ["mcp", "add", name, "--url", url];
}

export function buildCodexGetArgs(name: string): string[] {
  return ["mcp", "get", name, "--json"];
}

export function buildCodexLoginArgs(name: string): string[] {
  return ["mcp", "login", name];
}

/** Documented prefill link (DESIGN §2.5). Both values are encoded. */
export function buildClaudeDesktopLink(connectorName: string, url: string): string {
  return (
    "https://claude.ai/customize/connectors?modal=add-custom-connector" +
    `&connectorName=${encodeURIComponent(connectorName)}` +
    `&connectorUrl=${encodeURIComponent(url)}`
  );
}

export function buildClaudeDesktopSteps(
  connectorName: string,
  url: string,
): { steps: string[]; link: string } {
  const link = buildClaudeDesktopLink(connectorName, url);
  return {
    link,
    steps: [
      `Open this link (it fills in the form): ${link}`,
      "Click Add, then Connect, and sign in with MCPize.",
      `Or by hand: Customize → Connectors → Add custom connector, name ${connectorName}, URL ${url}`,
    ],
  };
}

export function buildVscodeManual(
  pe: PathEnv,
  entryName: string,
  url: string,
): { steps: string[]; path: string; entry: JsonObject } {
  const configPath = vscodeConfigPath(pe);
  const entry = buildVscodeEntry(url);
  return {
    path: configPath,
    entry,
    steps: [
      `Add this under "mcpServers" in ${configPath}:`,
      `"${entryName}": ${JSON.stringify(entry)}`,
      "Then reload VS Code (Developer: Reload Window) and open Copilot Chat in Agent mode.",
    ],
  };
}

// ============================================
// Reading client state (comparison only, never written)
// ============================================

export type EntryComparison = "missing" | "same" | "different" | "unknown";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizedHeaders(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

/**
 * Compare the user-scope entry in Claude Code's state file with what we would
 * add (critique I4). `null` text means the file doesn't exist. Any parse
 * problem returns "unknown" so the caller keeps the ENTRY_EXISTS behaviour.
 */
export function compareClaudeStateEntry(
  stateText: string | null,
  name: string,
  expected: JsonObject,
): EntryComparison {
  if (stateText === null) return "missing";
  const errors: ParseError[] = [];
  const root: unknown = jsonc.parse(stateText.replace(/^﻿/, ""), errors, {
    allowTrailingComma: true,
  });
  if (errors.length > 0 || !isPlainObject(root)) return "unknown";
  const servers = root.mcpServers;
  if (servers === undefined) return "missing";
  if (!isPlainObject(servers)) return "unknown";
  if (!Object.prototype.hasOwnProperty.call(servers, name)) return "missing";
  const existing = servers[name];
  if (!isPlainObject(existing)) return "different";
  const sameType = existing.type === "http" || existing.type === "streamable-http";
  const sameUrl = existing.url === expected.url;
  const sameHeaders = isDeepStrictEqual(
    normalizedHeaders(existing.headers),
    normalizedHeaders(expected.headers),
  );
  return sameType && sameUrl && sameHeaders ? "same" : "different";
}

export interface CommandOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** `claude mcp get <name>`: exit 0 exists, exit 1 + "No MCP server named" missing. */
export function classifyClaudeGet(outcome: CommandOutcome): "exists" | "missing" | "error" {
  if (outcome.code === 0) return "exists";
  if (outcome.code === 1 && outcome.stderr.includes("No MCP server named")) return "missing";
  return "error";
}

/**
 * `codex mcp get <name> --json`. Same only when the transport is streamable
 * HTTP with our URL, no bearer env var and no static headers (critique M5).
 * stdout can hold plaintext header values: callers must never print it.
 */
export function classifyCodexGet(outcome: CommandOutcome, url: string): EntryComparison | "error" {
  if (outcome.code === 1 && outcome.stderr.includes("No MCP server named")) return "missing";
  if (outcome.code !== 0) return "error";
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.stdout);
  } catch {
    return "different";
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.transport)) return "different";
  const t = parsed.transport;
  const noHeaders =
    Object.keys(normalizedHeaders(t.http_headers)).length === 0 &&
    Object.keys(normalizedHeaders(t.env_http_headers)).length === 0;
  const same =
    t.type === "streamable_http" &&
    t.url === url &&
    (t.bearer_token_env_var === null || t.bearer_token_env_var === undefined) &&
    noHeaders;
  return same ? "same" : "different";
}
