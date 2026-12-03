/**
 * In-memory InstallDeps for orchestrator and runner tests. Nothing here
 * touches the real filesystem, network, processes or prompts: prompt fakes
 * throw unless a test provides an answer.
 */

import type { ClientChoice, InstallDeps, RunOptions, RunOutcome } from "../deps.js";
import type { ApplyJsonEditInput, ApplyJsonEditResult } from "../file-writer.js";
import { planJsonEdit } from "../json-config.js";
import type { EnsuredKey, PlatformApi, TokenKind } from "../platform-api.js";
import { InstallError, type ClientId, type ServerRecord } from "../types.js";
import { record } from "./fixtures.js";

export const HOME = "/home/tester";
export const TEST_KEY = "sk_TESTSECRET_0123456789abcdef";

export interface RunCall {
  cmd: string;
  args: string[];
  opts: RunOptions;
}

export type RunHandler = (cmd: string, args: string[], opts: RunOptions) => RunOutcome | Promise<RunOutcome>;

export function ok(stdout = "", stderr = ""): RunOutcome {
  return { code: 0, signal: null, stdout, stderr };
}

export function fail(code: number, stderr = "", stdout = ""): RunOutcome {
  return { code, signal: null, stdout, stderr };
}

export function enoent(): RunOutcome {
  return { code: null, signal: null, stdout: "", stderr: "", spawnError: "ENOENT" };
}

export const CLAUDE_MISSING = fail(1, 'No MCP server named "x". Run `claude mcp add` to add one.');
export const CODEX_MISSING = fail(1, "Error: No MCP server named 'x' found.");

export interface FakeOptions {
  server?: ServerRecord | null;
  interactive?: boolean;
  env?: Record<string, string | undefined>;
  files?: Record<string, string>;
  dirs?: string[];
  run?: RunHandler;
  tokenKind?: TokenKind;
  hasSubscription?: boolean | (() => Promise<boolean>);
  ensureKey?: () => Promise<EnsuredKey>;
  selectClient?: (choices: readonly ClientChoice[]) => Promise<ClientId>;
  confirm?: (message: string) => Promise<boolean>;
  platform?: NodeJS.Platform;
}

export interface Fake {
  deps: InstallDeps;
  files: Map<string, string>;
  runCalls: RunCall[];
  applyCalls: ApplyJsonEditInput[];
  apiCalls: string[];
  progress: string[];
  prompts: string[];
  opened: string[];
}

export function fakeDeps(o: FakeOptions = {}): Fake {
  const files = new Map<string, string>(Object.entries(o.files ?? {}));
  const dirs = new Set(o.dirs ?? []);
  const runCalls: RunCall[] = [];
  const applyCalls: ApplyJsonEditInput[] = [];
  const apiCalls: string[] = [];
  const progress: string[] = [];
  const prompts: string[] = [];
  const opened: string[] = [];

  const api: PlatformApi = {
    async lookupServer(slug) {
      apiCalls.push(`lookup:${slug}`);
      return o.server === undefined ? record({ slug }) : o.server;
    },
    async tokenKind() {
      apiCalls.push("tokenKind");
      return o.tokenKind ?? "session";
    },
    async hasSubscription(slug) {
      apiCalls.push(`hasSubscription:${slug}`);
      const h = o.hasSubscription ?? true;
      return typeof h === "function" ? h() : h;
    },
    async ensureKey(serverId) {
      apiCalls.push(`ensureKey:${serverId}`);
      return o.ensureKey ? o.ensureKey() : { apiKey: TEST_KEY, organizationId: null };
    },
  };

  const deps: InstallDeps = {
    platform: o.platform ?? "darwin",
    env: o.env ?? {},
    homedir: HOME,
    interactive: o.interactive ?? false,
    now: () => new Date("2026-12-03T10:15:00.123Z"),
    endpoints: { gatewayDomain: o.env?.MCPIZE_GATEWAY_DOMAIN ?? "mcpize.run", webUrl: "https://mcpize.com" },
    files: {
      async readText(p) {
        return files.has(p) ? (files.get(p) as string) : null;
      },
      async exists(p) {
        if (files.has(p) || dirs.has(p)) return true;
        return [...files.keys()].some((k) => k.startsWith(`${p}/`));
      },
      async applyJsonEdit(input): Promise<ApplyJsonEditResult> {
        applyCalls.push(input);
        const current = files.has(input.path) ? (files.get(input.path) as string) : null;
        const plan = planJsonEdit(current, input.serversKey, input.name, input.entry, {
          displayPath: input.displayPath,
        });
        if (plan.existing === "different" && !input.allowReplace) {
          throw new InstallError("CONFIG_CHANGED_DURING_INSTALL", "changed");
        }
        if (plan.action === "noop" || plan.newText === undefined) {
          return { action: "noop", writtenPath: input.path, backupPath: null, warnings: [] };
        }
        files.set(input.path, plan.newText);
        return {
          action: plan.action,
          writtenPath: input.path,
          backupPath: current ? `${input.path}.mcpize-backup-20261203T101500123Z` : null,
          warnings: [],
        };
      },
      async procVersion() {
        return null;
      },
    },
    async run(cmd, args, opts = {}) {
      runCalls.push({ cmd, args: [...args], opts });
      if (!o.run) throw new Error(`unexpected run: ${cmd} ${args.join(" ")}`);
      return o.run(cmd, [...args], opts);
    },
    api,
    prompt: {
      async selectClient(choices) {
        prompts.push("selectClient");
        if (!o.selectClient) throw new Error("selectClient must not be called");
        return o.selectClient(choices);
      },
      async confirm(message) {
        prompts.push(`confirm:${message}`);
        if (!o.confirm) throw new Error("confirm must not be called");
        return o.confirm(message);
      },
    },
    async openUrl(url) {
      opened.push(url);
      return true;
    },
    progress: {
      start: (t) => progress.push(`start:${t}`),
      succeed: (t) => progress.push(`succeed:${t}`),
      stop: () => {},
    },
  };

  return { deps, files, runCalls, applyCalls, apiCalls, progress, prompts, opened };
}

export const CURSOR_PATH = `${HOME}/.cursor/mcp.json`;
export const CLAUDE_STATE_PATH = `${HOME}/.claude.json`;
