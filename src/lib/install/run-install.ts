/**
 * `mcpize install` orchestrator (DESIGN §7 flow with SCOPE-V1 and critique fixes).
 *
 *  1. validate inputs (before any network call)
 *  2. look up and classify the server
 *  3. pick the client (flag, or picker when interactive, else CLIENT_REQUIRED)
 *  4. decide auth; endpoint-override policy (B1)
 *  5. read-only subscription check (url_only paid) or sign-in precheck (key mode)
 *  6. check for an existing entry: already installed / conflict / confirm
 *  7. stop for --dry-run
 *  8. key mode only: regenerate-api-key {action:"ensure"} (after 6, critique M1)
 *  9. write (file) or run the client CLI, then build the result
 *
 * All effects go through InstallDeps. Every secret that becomes known is pushed
 * to ctx.secrets so the renderer can redact and verify its output.
 */

import {
  authRequiredError,
  decideAuth,
  notSubscribedError,
  orgEntitlementWarning,
} from "./auth.js";
import {
  CLIENT_LIST,
  buildClaudeAddArgs,
  buildClaudeDesktopSteps,
  buildClaudeStateEntry,
  buildCodexAddArgs,
  buildCodexLoginArgs,
  buildCursorEntry,
  buildVscodeManual,
  claudeStatePath,
  clientRequiredError,
  compareClaudeStateEntry,
  getClient,
  orderClientChoices,
  resolveClientId,
  type ClientDefinition,
  type PathEnv,
} from "./clients.js";
import {
  claudeAdd,
  claudeGet,
  claudeOtherScopeError,
  claudeRemove,
  codexAddInteractive,
  codexGet,
  readClaudeStateEntry,
  sameEntryShape,
  type ClientCallContext,
} from "./cli-runner.js";
import type { InstallDeps } from "./deps.js";
import { evaluateEndpointOverrides } from "./env-policy.js";
import { isWslProcVersion, wslWarning } from "./file-policy.js";
import { planJsonEdit } from "./json-config.js";
import { PlatformAuthError } from "./platform-api.js";
import { formatCommand, redactArgv, redactEntry } from "./redact.js";
import { classifyServer, targetNotices } from "./server.js";
import {
  InstallError,
  type AuthPlan,
  type ChangeAction,
  type ClientId,
  type InstallResult,
  type InstallStatus,
  type InstallTarget,
  type InstallWarning,
  type JsonObject,
  type SubscriptionState,
} from "./types.js";
import { parseAuthFlag, parseHeaderFlags, validateName, validateSlug } from "./validate.js";

export interface InstallOptions {
  slug: string;
  client?: string;
  name?: string;
  auth?: string;
  headers?: readonly string[];
  skipSubscriptionCheck?: boolean;
  allowEndpointOverride?: boolean;
  force?: boolean;
  dryRun?: boolean;
  /** Warnings raised before the run (the dotenv restore notice). */
  initialWarnings?: readonly InstallWarning[];
}

export interface InstallContext {
  /** Every secret value seen during the run (header values, the API key). */
  secrets: string[];
}

/** Placeholder used only to plan and compare before the key is fetched. Never written. */
const PENDING_KEY = "<pending>";

// ============================================
// Helpers
// ============================================

export function tildify(p: string, home: string): string {
  if (!home) return p;
  if (p === home) return "~";
  for (const sep of ["/", "\\"]) {
    if (p.startsWith(home + sep)) return `~${sep}${p.slice(home.length + 1)}`;
  }
  return p;
}

function pushUnique(list: InstallWarning[], w: InstallWarning | null | undefined): void {
  if (!w) return;
  if (!list.some((x) => x.code === w.code && x.message === w.message)) list.push(w);
}

async function detectClients(deps: InstallDeps, pe: PathEnv): Promise<Set<ClientId>> {
  const found = new Set<ClientId>();
  for (const client of CLIENT_LIST) {
    for (const p of client.detectPaths(pe)) {
      try {
        if (await deps.files.exists(p)) {
          found.add(client.id);
          break;
        }
      } catch {
        // Detection only orders the picker; an unreadable path just isn't "detected".
      }
    }
  }
  return found;
}

function entryExists(client: ClientDefinition, name: string): InstallError {
  return new InstallError(
    "ENTRY_EXISTS",
    `${client.label} already has a server named "${name}" with different settings. Re-run with --force to replace it, or pick another name with --name.`,
    { client: client.id, entry_name: name },
  );
}

function mapPlatformError(error: unknown, target: InstallTarget, plan: AuthPlan): never {
  if (error instanceof PlatformAuthError) {
    if (error.kind === "unauthorized") throw authRequiredError("expired", target, plan.mode);
    if (error.kind === "forbidden") throw notSubscribedError(target);
    throw new InstallError("SERVER_NOT_FOUND", `No active server "${target.slug}" on MCPize. Check the name with: mcpize search <query>`, {
      slug: target.slug,
    });
  }
  throw error;
}

function authHeaderFor(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

// ============================================
// Orchestrator
// ============================================

export async function runInstall(
  opts: InstallOptions,
  deps: InstallDeps,
  ctx: InstallContext,
): Promise<InstallResult> {
  // 1. Validate everything before any network call, hostname, config key or argv use.
  const slug = validateSlug(opts.slug);
  const name = opts.name !== undefined ? validateName(opts.name) : slug;
  const authFlag = parseAuthFlag(opts.auth);
  const headerFlags = parseHeaderFlags(opts.headers);
  for (const h of headerFlags) ctx.secrets.push(h.value);
  let clientId: ClientId | undefined = opts.client !== undefined ? resolveClientId(opts.client) : undefined;
  if (!clientId && !deps.interactive) throw clientRequiredError();
  const dryRun = opts.dryRun === true;
  const force = opts.force === true;
  const pe: PathEnv = { env: deps.env, homedir: deps.homedir, platform: deps.platform };
  const display = (p: string) => tildify(p, deps.homedir);
  const retryCommand = (id: ClientId) =>
    `mcpize install ${slug} --client ${id}${name !== slug ? ` --name ${name}` : ""}`;

  // 2. Lookup and classify.
  deps.progress.start(`Looking up ${slug}`);
  let target: InstallTarget;
  try {
    const record = await deps.api.lookupServer(slug);
    if (!record) {
      throw new InstallError(
        "SERVER_NOT_FOUND",
        `No active server "${slug}" on MCPize. Check the name with: mcpize search <query>`,
        { slug },
      );
    }
    target = classifyServer(record, deps.endpoints);
  } finally {
    deps.progress.stop();
  }
  deps.progress.succeed(`Found ${target.name}`);

  // 3. Client.
  if (!clientId) {
    const detected = await detectClients(deps, pe);
    clientId = await deps.prompt.selectClient(orderClientChoices(detected));
  }
  const client = getClient(clientId);

  // 4. Auth decision and endpoint-override policy.
  const plan = decideAuth(
    target,
    { auth: authFlag, headers: headerFlags, skipSubscriptionCheck: opts.skipSubscriptionCheck === true },
    client,
  );
  const override = evaluateEndpointOverrides({
    env: deps.env,
    slug,
    mode: plan.mode,
    endpoint: target.endpoint,
    allowEndpointOverride: opts.allowEndpointOverride === true,
  });

  const warnings: InstallWarning[] = [];
  for (const w of opts.initialWarnings ?? []) pushUnique(warnings, w);
  pushUnique(warnings, override.warning);
  const notices = targetNotices(target);
  for (const w of notices.warnings) pushUnique(warnings, w);
  for (const w of plan.warnings) pushUnique(warnings, w);
  const nextSteps: string[] = [...notices.nextSteps];

  // 5. Subscription / sign-in.
  let subscription: SubscriptionState = plan.subscription;
  let organizationId: string | null = null;
  if (plan.subscriptionCheck !== "none") {
    if (dryRun) {
      pushUnique(warnings, {
        code: "SUBSCRIPTION_NOT_CHECKED",
        message: "Dry run: your subscription wasn't checked.",
      });
    } else {
      const kind = await deps.api.tokenKind();
      if (kind === "none") throw authRequiredError("no_token", target, plan.mode);
      if (kind === "cli-token") throw authRequiredError("cli_token", target, plan.mode);
      if (plan.subscriptionCheck === "setup_status") {
        deps.progress.start("Checking your subscription");
        let has: boolean;
        try {
          has = await deps.api.hasSubscription(slug);
        } catch (error) {
          deps.progress.stop();
          mapPlatformError(error, target, plan);
        }
        deps.progress.stop();
        if (!has) throw notSubscribedError(target);
        subscription = "active";
        deps.progress.succeed("Subscription active");
      }
    }
  }

  let apiKey: string | null = null;
  const ensureKey = async (): Promise<string> => {
    if (apiKey) return apiKey;
    deps.progress.start("Fetching your API key");
    try {
      const ensured = await deps.api.ensureKey(target.id);
      apiKey = ensured.apiKey;
      ctx.secrets.push(ensured.apiKey);
      organizationId = ensured.organizationId;
      if (organizationId) pushUnique(warnings, orgEntitlementWarning());
    } catch (error) {
      deps.progress.stop();
      mapPlatformError(error, target, plan);
    }
    deps.progress.stop();
    subscription = "active";
    deps.progress.succeed("Subscription active");
    return apiKey as string;
  };

  /** Ask (interactive), accept (--force) or refuse (ENTRY_EXISTS). */
  const resolveConflict = async (): Promise<true> => {
    if (force) return true;
    if (deps.interactive) {
      if (dryRun) return true; // a dry run reports the replace without asking
      deps.progress.stop();
      const ok = await deps.prompt.confirm(
        `${client.label} already has "${name}" with different settings. Replace it?`,
      );
      if (ok) return true;
    }
    throw entryExists(client, name);
  };

  const result = (
    status: InstallStatus,
    change: InstallResult["change"],
    extra: { manual?: InstallResult["manual"]; nextSteps?: string[] } = {},
  ): InstallResult => ({
    status,
    server: {
      slug: target.slug,
      name: target.name,
      id: target.id,
      endpoint: target.endpoint,
      via_gateway: target.viaGateway,
      listed: target.listed,
      kind: target.kind,
      x402: target.x402,
    },
    client: { id: client.id, label: client.label, method: client.method },
    entry_name: name,
    auth: {
      mode: plan.mode,
      secret_stored: plan.secretStored,
      env_var: null,
      subscription,
      organization_id: organizationId,
    },
    change,
    manual: extra.manual ?? null,
    next_steps: [...new Set([...nextSteps, ...(extra.nextSteps ?? [])])],
    warnings,
  });

  const noChange = (action: ChangeAction, entry: JsonObject | null, filePath: string | null, command: string[] | null) => ({
    action,
    path: filePath,
    backup_path: null,
    command,
    entry: entry ? redactEntry(entry, ctx.secrets) : null,
  });

  const url = target.endpoint;
  const clientCtx: ClientCallContext = { deps, client, secrets: ctx.secrets, retryCommand: retryCommand(client.id) };

  // ============================================
  // Print-only clients
  // ============================================
  if (client.id === "claude-desktop") {
    const { steps, link } = buildClaudeDesktopSteps(name, url);
    if (deps.interactive && !dryRun) await deps.openUrl(link);
    return result("manual", noChange("none", null, null, null), { manual: { steps, link } });
  }
  if (client.id === "vscode") {
    const manual = buildVscodeManual(pe, name, url);
    return result("manual", noChange("none", manual.entry, null, null), {
      // The last step already says to reload VS Code.
      manual: { steps: manual.steps, link: null, path: manual.path },
    });
  }

  // ============================================
  // Cursor (safe JSON writer)
  // ============================================
  if (client.method === "file" && client.configPath && client.serversKey) {
    const configPath = client.configPath(pe);
    const displayPath = display(configPath);
    const serversKey = client.serversKey;
    const keyMode = plan.mode === "api_key";
    const containsSecret = plan.mode !== "url_only";
    const entryWith = (key: string | null) =>
      buildCursorEntry(url, keyMode ? authHeaderFor(key ?? PENDING_KEY) : plan.headers);

    const text = await deps.files.readText(configPath, displayPath);
    const firstPlan = planJsonEdit(text, serversKey, name, entryWith(null), { displayPath });
    let replaceAccepted = false;
    if (!keyMode && firstPlan.action === "noop") {
      return result("already_installed", noChange("noop", entryWith(null), configPath, null), {
        nextSteps: client.nextSteps(name),
      });
    }
    if (firstPlan.existing === "different" && !(keyMode && sameEntryShape(firstPlan.existingEntry, entryWith(null)))) {
      replaceAccepted = await resolveConflict();
    }

    if (dryRun) {
      return result("dry_run", noChange(firstPlan.action, entryWith(null), configPath, null));
    }

    let entry = entryWith(null);
    if (keyMode) {
      entry = entryWith(await ensureKey());
      const realPlan = planJsonEdit(text, serversKey, name, entry, { displayPath });
      if (realPlan.action === "noop") {
        return result("already_installed", noChange("noop", entry, configPath, null), {
          nextSteps: client.nextSteps(name),
        });
      }
      if (realPlan.existing === "different" && !replaceAccepted) replaceAccepted = await resolveConflict();
    }

    deps.progress.start(`Writing ${displayPath}`);
    let applied;
    try {
      applied = await deps.files.applyJsonEdit({
        path: configPath,
        displayPath,
        serversKey,
        name,
        entry,
        plannedText: text,
        allowReplace: replaceAccepted,
        containsSecret,
        clientLabel: client.label,
        platform: deps.platform,
        now: deps.now,
        homedir: deps.homedir,
      });
    } finally {
      deps.progress.stop();
    }
    for (const w of applied.warnings) pushUnique(warnings, w);
    if (deps.platform === "linux" && isWslProcVersion(await deps.files.procVersion())) {
      pushUnique(warnings, wslWarning(client.label));
    }
    const change = {
      action: applied.action,
      path: configPath,
      backup_path: applied.backupPath,
      command: null,
      entry: redactEntry(entry, ctx.secrets),
    };
    const status: InstallStatus =
      applied.action === "noop" ? "already_installed" : applied.action === "replace_entry" ? "replaced" : "installed";
    return result(status, change, { nextSteps: client.nextSteps(name) });
  }

  // ============================================
  // Claude Code (claude mcp add, user scope)
  // ============================================
  if (client.id === "claude-code") {
    const keyMode = plan.mode === "api_key";
    const headersWith = (key: string | null): Record<string, string> =>
      keyMode ? authHeaderFor(key ?? PENDING_KEY) : plan.headers;
    const commandWith = (key: string | null) =>
      ["claude", ...redactArgv(buildClaudeAddArgs(name, url, headersWith(key)), ctx.secrets)];

    const statePath = claudeStatePath(pe);
    let stateText: string | null | undefined;
    try {
      stateText = await deps.files.readText(statePath, display(statePath));
    } catch {
      // Unreadable state file: fall back to the conservative ENTRY_EXISTS behaviour.
      stateText = undefined;
    }
    const userEntry = readClaudeStateEntry(stateText, name);
    const pendingExpected = buildClaudeStateEntry(url, headersWith(null));

    let replace = false;
    let deferCompare = false;
    if (userEntry.state === "present") {
      const cmp = keyMode ? "different" : compareClaudeStateEntry(stateText ?? null, name, pendingExpected);
      if (cmp === "same") {
        return result("already_installed", noChange("noop", null, null, commandWith(null)), {
          nextSteps: client.nextSteps(name),
        });
      }
      if (keyMode && sameEntryShape(userEntry.value, pendingExpected)) {
        deferCompare = true;
      } else {
        replace = await resolveConflict();
      }
    } else {
      // Missing from user scope, or unknown: `get` also tells us whether `claude` exists.
      deps.progress.start("Checking Claude Code");
      let found: "exists" | "missing";
      try {
        found = await claudeGet(clientCtx, name);
      } finally {
        deps.progress.stop();
      }
      if (found === "exists") {
        if (userEntry.state === "missing") throw claudeOtherScopeError(name);
        replace = await resolveConflict();
      }
    }

    if (dryRun) {
      return result("dry_run", noChange(replace ? "cli_replace" : "cli_add", null, null, commandWith(null)));
    }

    let headers = headersWith(null);
    if (keyMode) {
      const key = await ensureKey();
      headers = headersWith(key);
      if (deferCompare) {
        const cmp = compareClaudeStateEntry(stateText ?? null, name, buildClaudeStateEntry(url, headers));
        if (cmp === "same") {
          return result("already_installed", noChange("noop", null, null, commandWith(key)), {
            nextSteps: client.nextSteps(name),
          });
        }
        replace = await resolveConflict();
      }
    }

    deps.progress.start(replace ? "Replacing the Claude Code entry" : "Adding to Claude Code");
    try {
      if (replace) await claudeRemove(clientCtx, name);
      await claudeAdd(clientCtx, name, url, headers, { afterRemove: replace });
    } finally {
      deps.progress.stop();
    }
    return result(replace ? "replaced" : "installed", noChange(replace ? "cli_replace" : "cli_add", null, null, commandWith(apiKey)), {
      nextSteps: client.nextSteps(name),
    });
  }

  // ============================================
  // Codex (codex mcp add, URL only)
  // ============================================
  if (client.id === "codex") {
    const argv = buildCodexAddArgs(name, url);
    const command = ["codex", ...argv];
    deps.progress.start("Checking Codex");
    let existing;
    try {
      existing = await codexGet(clientCtx, name, url);
    } finally {
      deps.progress.stop();
    }
    if (existing === "same") {
      return result("already_installed", noChange("noop", null, null, command), { nextSteps: client.nextSteps(name) });
    }
    const replace = existing === "different" || existing === "unknown" ? await resolveConflict() : false;
    if (!deps.interactive) {
      // Codex may open a browser for OAuth: never run it without a terminal (critique I2).
      // Checked before --dry-run so a dry run predicts the real run (exit 9, nothing written).
      throw new InstallError(
        "ACTION_REQUIRED",
        `Codex opens a browser to sign in, so run this yourself in a terminal: ${formatCommand("codex", argv)}`,
        { command, client: "codex", entry_name: name },
      );
    }
    if (dryRun) {
      return result("dry_run", noChange(replace ? "cli_replace" : "cli_add", null, null, command));
    }
    deps.progress.succeed(`Running: ${formatCommand("codex", argv)}`);
    const outcome = await codexAddInteractive(clientCtx, name, url);
    const loginCommand = formatCommand("codex", buildCodexLoginArgs(name));
    const extraSteps: string[] = [];
    if (outcome === "sign_in_incomplete") {
      pushUnique(warnings, {
        code: "SIGN_IN_INCOMPLETE",
        message: `Codex saved "${name}" but the sign-in didn't finish. Run: ${loginCommand}`,
      });
      extraSteps.push(`Finish signing in: ${loginCommand}`);
    }
    return result(replace ? "replaced" : "installed", noChange(replace ? "cli_replace" : "cli_add", null, null, command), {
      nextSteps: [...extraSteps, ...client.nextSteps(name)],
    });
  }

  throw new InstallError("INTERNAL", `No installer for ${client.label}.`);
}
