/**
 * Injected effects for `mcpize install` (DESIGN §7).
 *
 * The orchestrator (run-install.ts) and the client runners (cli-runner.ts)
 * only ever touch the outside world through InstallDeps, so unit tests run
 * with fakes. createNodeDeps() is the single place that wires the real
 * filesystem, cross-spawn, the MCPize API, prompts and the spinner.
 */

import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import spawn from "cross-spawn";
import Enquirer from "enquirer";
import ora, { type Ora } from "ora";
import { getGatewayDomain, getWebAppUrl } from "../config.js";
import { applyJsonEdit, pathExists, readConfigText } from "./file-writer.js";
import type { ApplyJsonEditInput, ApplyJsonEditResult } from "./file-writer.js";
import { createPlatformApi, type PlatformApi } from "./platform-api.js";
import { InstallError, type ClientId } from "./types.js";

export interface RunOptions {
  /** Inherit stdio (interactive client flows such as Codex OAuth). Output is not captured. */
  inherit?: boolean;
  /** Kill the child after this many ms (captured runs only). */
  timeoutMs?: number;
  /**
   * Environment for the child. createNodeDeps always passes the restored one,
   * so nothing from ./.env (NODE_OPTIONS, CLAUDE_CONFIG_DIR...) reaches it.
   */
  env?: Record<string, string | undefined>;
}

export interface RunOutcome {
  /** Exit code, or null when killed by a signal or a timeout. */
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** "ENOENT" when the binary isn't on PATH; another errno for other spawn failures. */
  spawnError?: string;
  timedOut?: boolean;
}

export interface ClientChoice {
  id: ClientId;
  label: string;
  detected: boolean;
}

export interface ProgressReporter {
  /** Show a transient status line (spinner on stderr). */
  start(text: string): void;
  /** Replace the transient line with a persistent "done" line. */
  succeed(text: string): void;
  /** Remove the transient line without output (before prompts and errors). */
  stop(): void;
}

export interface InstallDeps {
  platform: NodeJS.Platform;
  /** Effective environment (after the dotenv restore). */
  env: Record<string, string | undefined>;
  homedir: string;
  /** stdin and stdout are TTYs and --json is off. Never prompt otherwise. */
  interactive: boolean;
  now(): Date;
  /** Effective endpoints, from the CLI's config helpers. */
  endpoints: { gatewayDomain: string; webUrl: string };
  files: {
    /** File text, or null when it doesn't exist. Other read errors throw CONFIG_UNREADABLE. */
    readText(path: string, displayPath: string): Promise<string | null>;
    exists(path: string): Promise<boolean>;
    applyJsonEdit(input: ApplyJsonEditInput): Promise<ApplyJsonEditResult>;
    /** Contents of /proc/version, or null (non-Linux or unreadable). */
    procVersion(): Promise<string | null>;
  };
  run(cmd: string, args: readonly string[], opts?: RunOptions): Promise<RunOutcome>;
  api: PlatformApi;
  prompt: {
    selectClient(choices: readonly ClientChoice[]): Promise<ClientId>;
    /** Default No. */
    confirm(message: string): Promise<boolean>;
  };
  /** Open a URL in the browser (claude-desktop prefill link). Best effort. */
  openUrl(url: string): Promise<boolean>;
  progress: ProgressReporter;
}

// ============================================
// Process runner (cross-spawn, argument arrays only, never a shell)
// ============================================

const MAX_CAPTURE_BYTES = 1024 * 1024;

export function runProcess(
  cmd: string,
  args: readonly string[],
  opts: RunOptions = {},
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    // With inherited stdio the child owns the terminal: Ctrl-C goes to the
    // whole foreground process group, and the child handles it (critique I3).
    const ignoreSigint = () => {};
    if (opts.inherit) process.on("SIGINT", ignoreSigint);

    const finish = (outcome: RunOutcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (opts.inherit) process.removeListener("SIGINT", ignoreSigint);
      resolve(outcome);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, [...args], {
        stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
        shell: false,
        ...(opts.env ? { env: opts.env as NodeJS.ProcessEnv } : {}),
        windowsHide: true,
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "SPAWN_FAILED";
      finish({ code: null, signal: null, stdout: "", stderr: "", spawnError: code });
      return;
    }

    const append = (current: string, chunk: Buffer): string =>
      current.length >= MAX_CAPTURE_BYTES ? current : current + chunk.toString("utf-8");
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({ code: null, signal: null, stdout, stderr, spawnError: error.code ?? "SPAWN_FAILED" });
    });
    child.on("close", (code, signal) => {
      finish({ code, signal, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    });

    if (!opts.inherit && opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, opts.timeoutMs);
    }
  });
}

// ============================================
// Prompts (enquirer) and progress (ora on stderr)
// ============================================

function cancelled(): InstallError {
  return new InstallError("CANCELLED", "Cancelled. Nothing was changed.");
}

async function promptSelectClient(choices: readonly ClientChoice[]): Promise<ClientId> {
  try {
    const answer = (await new Enquirer().prompt({
      type: "select",
      name: "client",
      message: "Which MCP client should get this server?",
      choices: choices.map((c) => ({
        name: c.id,
        message: c.detected ? `${c.label} (detected)` : c.label,
      })),
    })) as { client: ClientId };
    return answer.client;
  } catch {
    // enquirer rejects (with no error object) on Ctrl-C / Esc.
    throw cancelled();
  }
}

async function promptConfirm(message: string): Promise<boolean> {
  try {
    const answer = (await new Enquirer().prompt({
      type: "confirm",
      name: "ok",
      message,
      initial: false,
    })) as { ok: boolean };
    return answer.ok;
  } catch {
    throw cancelled();
  }
}

function createProgress(enabled: boolean): ProgressReporter {
  let spinner: Ora | null = null;
  return {
    start(text) {
      if (!enabled) return;
      if (spinner) spinner.text = text;
      else spinner = ora({ text, stream: process.stderr }).start();
    },
    succeed(text) {
      if (!enabled) return;
      if (!spinner) spinner = ora({ text, stream: process.stderr });
      spinner.succeed(text);
      spinner = null;
    },
    stop() {
      spinner?.stop();
      spinner = null;
    },
  };
}

async function readProcVersion(platform: NodeJS.Platform): Promise<string | null> {
  if (platform !== "linux") return null;
  try {
    return await readFile("/proc/version", "utf-8");
  } catch {
    // Not WSL detection-worthy: treat an unreadable /proc/version as "not WSL".
    return null;
  }
}

async function openInBrowser(url: string): Promise<boolean> {
  try {
    const { default: open } = await import("open");
    await open(url);
    return true;
  } catch {
    // The link is printed anyway; failing to open a browser is not an error.
    return false;
  }
}

export interface NodeDepsOptions {
  interactive: boolean;
  json: boolean;
}

/**
 * Real dependencies. Call after the dotenv restore: the environment is copied
 * here and handed explicitly to every child process.
 */
export function createNodeDeps(opts: NodeDepsOptions): InstallDeps {
  const env: Record<string, string | undefined> = { ...process.env };
  return {
    platform: process.platform,
    env,
    homedir: homedir(),
    interactive: opts.interactive,
    now: () => new Date(),
    endpoints: { gatewayDomain: getGatewayDomain(), webUrl: getWebAppUrl() },
    files: {
      readText: readConfigText,
      exists: pathExists,
      applyJsonEdit,
      procVersion: () => readProcVersion(process.platform),
    },
    run: (cmd, args, runOpts = {}) => runProcess(cmd, args, { ...runOpts, env }),
    api: createPlatformApi(),
    prompt: { selectClient: promptSelectClient, confirm: promptConfirm },
    openUrl: openInBrowser,
    progress: createProgress(!opts.json),
  };
}
