/**
 * Claude Code and Codex, driven through their own CLIs (DESIGN §2.1, §2.2 with
 * critique I3, I4, I5, M5). Every call goes through deps.run with an argument
 * array. Client stdout is never printed (it can hold header values), and
 * client stderr is never printed when the argv held a secret.
 */

import jsonc from "jsonc-parser";
import type { ParseError } from "jsonc-parser";
import {
  buildClaudeAddArgs,
  buildClaudeGetArgs,
  buildClaudeRemoveArgs,
  buildCodexAddArgs,
  buildCodexGetArgs,
  classifyClaudeGet,
  classifyCodexGet,
  type ClientDefinition,
  type EntryComparison,
} from "./clients.js";
import type { InstallDeps, RunOutcome } from "./deps.js";
import { findSecretLeak, formatCommand, redactArgv, redactText } from "./redact.js";
import { sanitizeText } from "./validate.js";
import { InstallError } from "./types.js";

/** `claude mcp get` health-checks approved servers, so it can take a while. */
export const CLAUDE_GET_TIMEOUT_MS = 30_000;
export const CLAUDE_WRITE_TIMEOUT_MS = 60_000;
export const CODEX_GET_TIMEOUT_MS = 30_000;

const MAX_CLIENT_OUTPUT = 500;

export function clientNotFound(client: ClientDefinition): InstallError {
  const cmd = client.binary ?? client.id;
  return new InstallError(
    "CLIENT_NOT_FOUND",
    `Couldn't find the "${cmd}" command. Install ${client.label} or add it to your PATH, then try again.`,
    { command: cmd },
  );
}

/**
 * Client stderr that is safe to show: only when the argv held no secret, with
 * control characters stripped, redacted, short, and passing the leak check.
 */
export function safeClientOutput(
  outcome: RunOutcome,
  argvHadSecret: boolean,
  secrets: readonly string[],
): string | null {
  if (argvHadSecret) return null;
  const text = sanitizeText(redactText(outcome.stderr.trim(), secrets), MAX_CLIENT_OUTPUT);
  if (!text) return null;
  return findSecretLeak(text, secrets, { partialForAllSecrets: true }) ? null : text;
}

function exitLabel(outcome: RunOutcome): string {
  if (outcome.timedOut) return "timed out";
  if (outcome.code !== null) return `exit ${outcome.code}`;
  return outcome.signal ? `signal ${outcome.signal}` : "no exit code";
}

interface FailureContext {
  client: ClientDefinition;
  /** "mcp add", "mcp get"... */
  subcommand: string;
  argv: readonly string[];
  argvHadSecret: boolean;
  secrets: readonly string[];
  /** Safe retry hint (never a raw command carrying a secret). */
  retry: string;
  /** Extra sentence, for example that the old entry was removed. */
  note?: string;
  /** Include client stderr when safe. Never for `get`, whose output describes existing entries. */
  showOutput?: boolean;
}

export function commandFailed(outcome: RunOutcome, ctx: FailureContext): InstallError {
  if (outcome.spawnError === "ENOENT") return clientNotFound(ctx.client);
  const cmd = ctx.client.binary ?? ctx.client.id;
  const output = ctx.showOutput ? safeClientOutput(outcome, ctx.argvHadSecret, ctx.secrets) : null;
  const parts = [`"${cmd} ${ctx.subcommand}" failed (${outcome.spawnError ?? exitLabel(outcome)}).`];
  if (ctx.note) parts.push(ctx.note);
  parts.push(ctx.retry);
  const details: Record<string, unknown> = {
    command: [cmd, ...redactArgv(ctx.argv, ctx.secrets)],
    exit_code: outcome.code,
  };
  if (output) details.client_output = output;
  return new InstallError("CLIENT_COMMAND_FAILED", parts.join(" "), details);
}

// ============================================
// Claude Code
// ============================================

export type ClaudeStateEntry =
  | { state: "missing" }
  | { state: "present"; value: unknown }
  | { state: "unknown" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read-only: the user-scope entry in Claude Code's state file (never written). */
export function readClaudeStateEntry(stateText: string | null | undefined, name: string): ClaudeStateEntry {
  if (stateText === undefined) return { state: "unknown" };
  if (stateText === null) return { state: "missing" };
  const errors: ParseError[] = [];
  const root: unknown = jsonc.parse(stateText.replace(/^﻿/, ""), errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isPlainObject(root)) return { state: "unknown" };
  const servers = root.mcpServers;
  if (servers === undefined) return { state: "missing" };
  if (!isPlainObject(servers)) return { state: "unknown" };
  return Object.prototype.hasOwnProperty.call(servers, name)
    ? { state: "present", value: servers[name] }
    : { state: "missing" };
}

/**
 * Same URL and the same header names (values ignored). Used in key mode before
 * the key is known (critique M1): a different shape is a conflict right away,
 * the same shape is compared again once the key has been fetched.
 */
export function sameEntryShape(existing: unknown, expected: Record<string, unknown>): boolean {
  if (!isPlainObject(existing)) return false;
  if (existing.url !== expected.url) return false;
  const names = (h: unknown) =>
    isPlainObject(h) ? Object.keys(h).map((k) => k.toLowerCase()).sort() : [];
  const a = names(existing.headers);
  const b = names(expected.headers);
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

export interface ClientCallContext {
  deps: InstallDeps;
  client: ClientDefinition;
  secrets: readonly string[];
  /** e.g. "mcpize install github-mcp --client claude-code" */
  retryCommand: string;
}

/** `claude mcp get <name>`: "exists" | "missing". ENOENT means Claude Code isn't installed. */
export async function claudeGet(ctx: ClientCallContext, name: string): Promise<"exists" | "missing"> {
  const argv = buildClaudeGetArgs(name);
  const outcome = await ctx.deps.run("claude", argv, { timeoutMs: CLAUDE_GET_TIMEOUT_MS });
  if (outcome.spawnError === "ENOENT") throw clientNotFound(ctx.client);
  const state = classifyClaudeGet(outcome);
  if (state === "error") {
    throw commandFailed(outcome, {
      client: ctx.client,
      subcommand: "mcp get",
      argv,
      argvHadSecret: false,
      secrets: ctx.secrets,
      retry: `Check that Claude Code works (claude mcp list), then run: ${ctx.retryCommand}`,
    });
  }
  return state;
}

/** `claude mcp add --transport http --scope user <name> <url> [--header ...]`. */
export async function claudeAdd(
  ctx: ClientCallContext,
  name: string,
  url: string,
  headers: Record<string, string>,
  opts: { afterRemove: boolean },
): Promise<void> {
  const argv = buildClaudeAddArgs(name, url, headers);
  const argvHadSecret = Object.keys(headers).length > 0;
  const outcome = await ctx.deps.run("claude", argv, { timeoutMs: CLAUDE_WRITE_TIMEOUT_MS });
  if (outcome.code === 0 && !outcome.spawnError) return;
  throw commandFailed(outcome, {
    client: ctx.client,
    subcommand: "mcp add",
    argv,
    argvHadSecret,
    secrets: ctx.secrets,
    showOutput: true,
    note: opts.afterRemove ? `The old "${name}" entry was already removed.` : undefined,
    // Never a raw `claude mcp add` with a key in it (critique I5).
    retry: `Run this again: ${ctx.retryCommand}`,
  });
}

/** `claude mcp remove --scope user <name>`. A miss in user scope means the entry lives elsewhere. */
export async function claudeRemove(ctx: ClientCallContext, name: string): Promise<void> {
  const argv = buildClaudeRemoveArgs(name);
  const outcome = await ctx.deps.run("claude", argv, { timeoutMs: CLAUDE_WRITE_TIMEOUT_MS });
  if (outcome.code === 0 && !outcome.spawnError) return;
  if (outcome.code !== null && /no .*(mcp )?server/i.test(outcome.stderr)) {
    throw claudeOtherScopeError(name);
  }
  throw commandFailed(outcome, {
    client: ctx.client,
    subcommand: "mcp remove",
    argv,
    argvHadSecret: false,
    secrets: ctx.secrets,
    showOutput: true,
    retry: `Nothing was changed. Run this again: ${ctx.retryCommand}`,
  });
}

export function claudeOtherScopeError(name: string): InstallError {
  return new InstallError(
    "ENTRY_EXISTS",
    `Claude Code already has a server named "${name}" in its local or project scope. Remove it first (claude mcp remove ${name} -s local, or -s project), or pick another name with --name.`,
    { client: "claude-code", entry_name: name, scope: "local_or_project" },
  );
}

// ============================================
// Codex
// ============================================

/** `codex mcp get <name> --json`, compared on transport.url and friends (critique M5). */
export async function codexGet(ctx: ClientCallContext, name: string, url: string): Promise<EntryComparison> {
  const argv = buildCodexGetArgs(name);
  const outcome = await ctx.deps.run("codex", argv, { timeoutMs: CODEX_GET_TIMEOUT_MS });
  if (outcome.spawnError === "ENOENT") throw clientNotFound(ctx.client);
  // stdout may hold plaintext http_headers values: it is parsed, never printed.
  const state = classifyCodexGet(outcome, url);
  if (state === "error") {
    throw commandFailed(outcome, {
      client: ctx.client,
      subcommand: "mcp get",
      argv,
      argvHadSecret: false,
      secrets: ctx.secrets,
      retry: `Check that Codex works (codex mcp list), then run: ${ctx.retryCommand}`,
    });
  }
  return state;
}

export type CodexAddOutcome = "added" | "sign_in_incomplete";

/**
 * Interactive `codex mcp add <name> --url <url>` with inherited stdio. Codex
 * writes the entry before its OAuth flow, so after any failure (including
 * Ctrl-C) we look again: our entry present means "added, sign-in incomplete".
 */
export async function codexAddInteractive(
  ctx: ClientCallContext,
  name: string,
  url: string,
): Promise<CodexAddOutcome> {
  const argv = buildCodexAddArgs(name, url);
  const outcome = await ctx.deps.run("codex", argv, { inherit: true });
  if (outcome.spawnError === "ENOENT") throw clientNotFound(ctx.client);
  if (outcome.code === 0 && !outcome.spawnError) return "added";

  let after: EntryComparison | "error";
  try {
    after = await codexGet(ctx, name, url);
  } catch {
    after = "error";
  }
  if (after === "same") return "sign_in_incomplete";
  throw commandFailed(outcome, {
    client: ctx.client,
    subcommand: "mcp add",
    argv,
    argvHadSecret: false,
    secrets: ctx.secrets,
    // Codex printed its own error above; a launched client may have changed its config.
    retry: `Run it yourself to see why: ${formatCommand("codex", argv)}`,
  });
}
