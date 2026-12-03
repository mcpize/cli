import { describe, it, expect } from "vitest";
import { runInstall, tildify, type InstallOptions } from "../run-install.js";
import { toErrorDocument, toSuccessDocument, serializeDocument } from "../json-doc.js";
import { renderErrorHuman, renderHuman } from "../render.js";
import { PlatformAuthError } from "../platform-api.js";
import { InstallError, type InstallResult } from "../types.js";
import { record } from "./fixtures.js";
import {
  CLAUDE_MISSING,
  CLAUDE_STATE_PATH,
  CODEX_MISSING,
  CURSOR_PATH,
  HOME,
  TEST_KEY,
  enoent,
  fail,
  fakeDeps,
  ok,
  type FakeOptions,
} from "./fake-deps.js";

const FREE = record();
const PAID = record({ is_free: false, slug: "github-mcp" });
const X402 = record({ is_free: false, pricing: { per_call: "0.01" } });
const EXTERNAL = record({
  proxied: false,
  deployment_type: "external",
  endpoint_url: "https://api.publisher.example/mcp",
});
const EXTERNAL_HEADERS = record({
  ...EXTERNAL,
  custom_headers: { "X-Api-Key": { required: true, description: "Your key" } },
});
const PER_USER = record({
  credentials_mode: "per_user",
  credentials: [{ name: "GITHUB_TOKEN", required: true }],
});

const HEADER_SECRET = "pub_HEADERSECRET_987654321";

async function run(opts: Partial<InstallOptions>, fake: FakeOptions = {}) {
  const f = fakeDeps(fake);
  const ctx = { secrets: [] as string[] };
  const result = await runInstall({ slug: "github-mcp", ...opts }, f.deps, ctx);
  return { ...f, result, ctx };
}

async function runErr(opts: Partial<InstallOptions>, fake: FakeOptions = {}) {
  const f = fakeDeps(fake);
  const ctx = { secrets: [] as string[] };
  try {
    await runInstall({ slug: "github-mcp", ...opts }, f.deps, ctx);
  } catch (e) {
    if (!(e instanceof InstallError)) throw e;
    return { ...f, error: e, ctx };
  }
  throw new Error("expected runInstall to fail");
}

/** Everything a user or agent could see for a result. */
function allOutput(result: InstallResult, secrets: string[]): string {
  const json = serializeDocument(toSuccessDocument(result, secrets));
  const human = renderHuman(result, { homedir: HOME, tildify }).join("\n");
  return `${json}\n${human}`;
}

function errorOutput(error: InstallError, secrets: string[]): string {
  return `${serializeDocument(toErrorDocument(error, secrets))}\n${renderErrorHuman(error).join("\n")}`;
}

describe("runInstall: validation and client selection", () => {
  it("non-interactive without --client fails fast with CLIENT_REQUIRED and no lookup or prompt", async () => {
    const r = await runErr({});
    expect(r.error.code).toBe("CLIENT_REQUIRED");
    expect(r.error.exitCode).toBe(2);
    expect(r.error.details.valid_clients).toContain("cursor");
    expect(r.apiCalls).toEqual([]);
    expect(r.prompts).toEqual([]);
  });

  it("validates the slug before any network call", async () => {
    const r = await runErr({ slug: "Bad;rm", client: "cursor" });
    expect(r.error.code).toBe("INVALID_SLUG");
    expect(r.apiCalls).toEqual([]);
  });

  it("rejects an unknown client and a bad --auth before the lookup", async () => {
    expect((await runErr({ client: "windsurf" })).error.code).toBe("UNKNOWN_CLIENT");
    const bad = await runErr({ client: "cursor", auth: "bogus" });
    expect(bad.error.code).toBe("USAGE");
    expect(bad.apiCalls).toEqual([]);
  });

  it("unknown slug is SERVER_NOT_FOUND (exit 5)", async () => {
    const r = await runErr({ client: "cursor" }, { server: null });
    expect(r.error.code).toBe("SERVER_NOT_FOUND");
    expect(r.error.exitCode).toBe(5);
  });

  it("interactive without --client shows the picker, detected clients first", async () => {
    let seen: string[] = [];
    const r = await run(
      {},
      {
        interactive: true,
        dirs: [`${HOME}/.cursor`],
        selectClient: async (choices) => {
          seen = choices.map((c) => `${c.id}${c.detected ? "*" : ""}`);
          return "cursor";
        },
      },
    );
    expect(seen[0]).toBe("cursor*");
    expect(r.result.client.id).toBe("cursor");
    expect(r.result.status).toBe("installed");
  });
});

describe("runInstall: cursor (file client)", () => {
  it("free hosted server: URL-only entry, nothing secret, file created", async () => {
    const r = await run({ client: "cursor" }, { server: FREE });
    expect(r.result.status).toBe("installed");
    expect(r.result.auth).toMatchObject({ mode: "url_only", secret_stored: "none", subscription: "not_required" });
    expect(r.result.change).toMatchObject({ action: "create_file", path: CURSOR_PATH });
    expect(JSON.parse(r.files.get(CURSOR_PATH) as string)).toEqual({
      mcpServers: { "github-mcp": { url: "https://github-mcp.mcpize.run" } },
    });
    expect(r.applyCalls[0].containsSecret).toBe(false);
    expect(r.apiCalls).not.toContain("tokenKind");
  });

  it("paid server, subscribed: read-only check, URL-only entry, no key minted", async () => {
    const r = await run({ client: "cursor" }, { server: PAID, hasSubscription: true });
    expect(r.result.status).toBe("installed");
    expect(r.result.auth).toMatchObject({ mode: "url_only", subscription: "active", secret_stored: "none" });
    expect(r.apiCalls).toContain("hasSubscription:github-mcp");
    expect(r.apiCalls.some((c) => c.startsWith("ensureKey"))).toBe(false);
  });

  it("paid server, not subscribed: NOT_SUBSCRIBED exit 4 and nothing written", async () => {
    const r = await runErr({ client: "cursor" }, { server: PAID, hasSubscription: false });
    expect(r.error.code).toBe("NOT_SUBSCRIBED");
    expect(r.error.exitCode).toBe(4);
    expect(r.error.message).toContain("https://mcpize.com/mcp/github-mcp#pricing-section");
    expect(r.applyCalls).toEqual([]);
  });

  it("paid server, signed out: AUTH_REQUIRED naming --skip-subscription-check", async () => {
    const r = await runErr({ client: "cursor" }, { server: PAID, tokenKind: "none" });
    expect(r.error.code).toBe("AUTH_REQUIRED");
    expect(r.error.exitCode).toBe(3);
    expect(r.error.message).toContain("--skip-subscription-check");
  });

  it("MCPIZE_TOKEN (mcpz_) users get the precise degrade message, with no API call", async () => {
    const r = await runErr({ client: "cursor" }, { server: PAID, tokenKind: "cli-token" });
    expect(r.error.code).toBe("AUTH_REQUIRED");
    expect(r.error.details.reason).toBe("cli_token");
    expect(r.error.message).toContain("CLI tokens can't check subscriptions yet");
    expect(r.apiCalls.some((c) => c.startsWith("hasSubscription") || c.startsWith("ensureKey"))).toBe(false);
    const key = await runErr({ client: "cursor", auth: "key" }, { server: PAID, tokenKind: "cli-token" });
    expect(key.error.message).toContain("CLI tokens can't fetch API keys yet");
  });

  it("expired session maps 401 to the sign-in message", async () => {
    const r = await runErr(
      { client: "cursor" },
      { server: PAID, hasSubscription: () => Promise.reject(new PlatformAuthError("unauthorized")) },
    );
    expect(r.error.code).toBe("AUTH_REQUIRED");
    expect(r.error.message).toContain("session expired");
  });

  it("--skip-subscription-check installs URL-only without any check", async () => {
    const r = await run({ client: "cursor", skipSubscriptionCheck: true }, { server: PAID });
    expect(r.result.status).toBe("installed");
    expect(r.result.auth.subscription).toBe("not_checked");
    expect(r.result.warnings.map((w) => w.code)).toContain("SUBSCRIPTION_NOT_CHECKED");
    expect(r.apiCalls).toEqual(["lookup:github-mcp"]);
  });

  it("x402 paid server: key mode, ensure once, key written, never shown", async () => {
    const r = await run({ client: "cursor" }, { server: X402 });
    expect(r.result.auth).toMatchObject({ mode: "api_key", secret_stored: "config_file", subscription: "active" });
    expect(r.apiCalls.filter((c) => c.startsWith("ensureKey"))).toEqual([`ensureKey:${X402.id}`]);
    expect(r.applyCalls[0].containsSecret).toBe(true);
    expect(r.files.get(CURSOR_PATH)).toContain(`Bearer ${TEST_KEY}`);
    expect(r.result.change.entry).toEqual({
      url: "https://github-mcp.mcpize.run",
      headers: { Authorization: "<redacted>" },
    });
    expect(r.ctx.secrets).toContain(TEST_KEY);
    expect(allOutput(r.result, r.ctx.secrets)).not.toContain("TESTSECRET");
  });

  it("key mode with an org entitlement adds ORG_ENTITLEMENT", async () => {
    const r = await run(
      { client: "cursor" },
      { server: X402, ensureKey: async () => ({ apiKey: TEST_KEY, organizationId: "org-1" }) },
    );
    expect(r.result.auth.organization_id).toBe("org-1");
    expect(r.result.warnings.map((w) => w.code)).toContain("ORG_ENTITLEMENT");
  });

  it("key mode, ensure 403: NOT_SUBSCRIBED with the x402 owner hint", async () => {
    const r = await runErr(
      { client: "cursor" },
      { server: X402, ensureKey: () => Promise.reject(new PlatformAuthError("forbidden")) },
    );
    expect(r.error.code).toBe("NOT_SUBSCRIBED");
    expect(r.error.message).toContain("--auth oauth --skip-subscription-check");
    expect(r.applyCalls).toEqual([]);
  });

  it("key mode re-run with the same key is already_installed (ensure is idempotent)", async () => {
    const existing = JSON.stringify({
      mcpServers: { "github-mcp": { url: "https://github-mcp.mcpize.run", headers: { Authorization: `Bearer ${TEST_KEY}` } } },
    });
    const r = await run({ client: "cursor" }, { server: X402, files: { [CURSOR_PATH]: existing } });
    expect(r.result.status).toBe("already_installed");
    expect(r.applyCalls).toEqual([]);
    expect(allOutput(r.result, r.ctx.secrets)).not.toContain("TESTSECRET");
  });

  it("key mode with a different URL is a conflict before any key is fetched", async () => {
    const existing = JSON.stringify({ mcpServers: { "github-mcp": { url: "https://old.example/mcp" } } });
    const r = await runErr({ client: "cursor" }, { server: X402, files: { [CURSOR_PATH]: existing } });
    expect(r.error.code).toBe("ENTRY_EXISTS");
    expect(r.apiCalls.some((c) => c.startsWith("ensureKey"))).toBe(false);
  });

  it("free external server without required headers: direct endpoint, URL only", async () => {
    const r = await run({ client: "cursor" }, { server: EXTERNAL });
    expect(r.result.server).toMatchObject({ kind: "external", via_gateway: false, endpoint: "https://api.publisher.example/mcp" });
    expect(r.result.warnings.map((w) => w.code)).toContain("THIRD_PARTY");
    expect(JSON.parse(r.files.get(CURSOR_PATH) as string).mcpServers["github-mcp"]).toEqual({
      url: "https://api.publisher.example/mcp",
    });
  });

  it("free external server with a required header: HEADER_REQUIRED without --header", async () => {
    const r = await runErr({ client: "cursor" }, { server: EXTERNAL_HEADERS });
    expect(r.error.code).toBe("HEADER_REQUIRED");
    expect(r.error.details.required_headers).toEqual(["X-Api-Key"]);
    expect(r.applyCalls).toEqual([]);
  });

  it("free external server with --header: publisher_headers written, value never shown", async () => {
    const r = await run(
      { client: "cursor", headers: [`x-api-key: ${HEADER_SECRET}`] },
      { server: EXTERNAL_HEADERS },
    );
    expect(r.result.auth).toMatchObject({ mode: "publisher_headers", secret_stored: "config_file" });
    const written = JSON.parse(r.files.get(CURSOR_PATH) as string).mcpServers["github-mcp"];
    expect(written.headers).toEqual({ "X-Api-Key": HEADER_SECRET });
    expect(r.applyCalls[0].containsSecret).toBe(true);
    expect(allOutput(r.result, r.ctx.secrets)).not.toContain("HEADERSECRET");
  });

  it("--header on a gateway server is HEADER_NOT_ALLOWED", async () => {
    const r = await runErr({ client: "cursor", headers: ["X-MCP-Token: abcdefgh"] }, { server: FREE });
    expect(r.error.code).toBe("HEADER_NOT_ALLOWED");
  });

  it("per-user credential servers install URL-only and point at the setup page", async () => {
    const r = await run({ client: "cursor" }, { server: PER_USER });
    expect(r.result.auth.mode).toBe("url_only");
    expect(r.result.warnings.map((w) => w.code)).toContain("PER_USER_CREDENTIALS");
    expect(r.result.next_steps.join("\n")).toContain("https://mcpize.com/servers/github-mcp/setup");
  });

  it("existing identical entry is already_installed with no write", async () => {
    const existing = JSON.stringify({ mcpServers: { "github-mcp": { url: "https://github-mcp.mcpize.run" } } });
    const r = await run({ client: "cursor" }, { files: { [CURSOR_PATH]: existing } });
    expect(r.result.status).toBe("already_installed");
    expect(r.result.change.action).toBe("noop");
    expect(r.applyCalls).toEqual([]);
  });

  it("existing different entry, non-interactive, no --force: ENTRY_EXISTS and no write", async () => {
    const existing = JSON.stringify({ mcpServers: { "github-mcp": { url: "https://old.example/mcp" } } });
    const r = await runErr({ client: "cursor" }, { files: { [CURSOR_PATH]: existing } });
    expect(r.error.code).toBe("ENTRY_EXISTS");
    expect(r.error.exitCode).toBe(6);
    expect(r.applyCalls).toEqual([]);
    expect(r.files.get(CURSOR_PATH)).toBe(existing);
  });

  it("existing different entry with --force is replaced", async () => {
    const existing = JSON.stringify({ mcpServers: { "github-mcp": { command: "npx", url: "https://old.example/mcp" } } });
    const r = await run({ client: "cursor", force: true }, { files: { [CURSOR_PATH]: existing } });
    expect(r.result.status).toBe("replaced");
    expect(r.applyCalls[0].allowReplace).toBe(true);
    expect(JSON.parse(r.files.get(CURSOR_PATH) as string).mcpServers["github-mcp"]).toEqual({
      url: "https://github-mcp.mcpize.run",
    });
  });

  it("interactive conflict: No keeps the entry, Yes replaces it", async () => {
    const existing = JSON.stringify({ mcpServers: { "github-mcp": { url: "https://old.example/mcp" } } });
    const no = await runErr(
      { client: "cursor" },
      { interactive: true, files: { [CURSOR_PATH]: existing }, confirm: async () => false },
    );
    expect(no.error.code).toBe("ENTRY_EXISTS");
    expect(no.applyCalls).toEqual([]);
    const yes = await run(
      { client: "cursor" },
      { interactive: true, files: { [CURSOR_PATH]: existing }, confirm: async () => true },
    );
    expect(yes.result.status).toBe("replaced");
    expect(yes.prompts[0]).toContain('Cursor already has "github-mcp"');
  });

  it("an unreadable config is CONFIG_UNREADABLE (exit 8) and nothing is written", async () => {
    const r = await runErr({ client: "cursor" }, { files: { [CURSOR_PATH]: '{"mcpServers": {"a": }' } });
    expect(r.error.code).toBe("CONFIG_UNREADABLE");
    expect(r.error.exitCode).toBe(8);
    expect(r.applyCalls).toEqual([]);
  });

  it("dry run writes nothing, fetches no key and checks no subscription", async () => {
    const r = await run({ client: "cursor", dryRun: true }, { server: X402 });
    expect(r.result.status).toBe("dry_run");
    expect(r.result.change.action).toBe("create_file");
    expect(r.result.change.entry).toEqual({ url: "https://github-mcp.mcpize.run", headers: { Authorization: "<redacted>" } });
    expect(r.applyCalls).toEqual([]);
    expect(r.files.size).toBe(0);
    expect(r.apiCalls).toEqual(["lookup:github-mcp"]);
    expect(r.result.warnings.map((w) => w.code)).toContain("SUBSCRIPTION_NOT_CHECKED");
  });
});

describe("runInstall: endpoint overrides (critique B1)", () => {
  it("an override in the real environment warns in URL-only mode", async () => {
    const r = await run({ client: "cursor" }, { env: { MCPIZE_WEB_URL: "https://staging.example" } });
    expect(r.result.warnings.map((w) => w.code)).toContain("ENDPOINT_OVERRIDE_ACTIVE");
  });

  it("refuses to write a key for a non-canonical gateway host", async () => {
    const r = await runErr({ client: "cursor" }, { server: X402, env: { MCPIZE_GATEWAY_DOMAIN: "evil.example" } });
    expect(r.error.code).toBe("ENDPOINT_OVERRIDE_REFUSED");
    expect(r.error.exitCode).toBe(2);
    expect(r.apiCalls.some((c) => c.startsWith("ensureKey"))).toBe(false);
  });

  it("--allow-endpoint-override lets an explicit real-env override through", async () => {
    const r = await run(
      { client: "cursor", allowEndpointOverride: true },
      { server: X402, env: { MCPIZE_GATEWAY_DOMAIN: "staging.example" } },
    );
    expect(r.result.server.endpoint).toBe("https://github-mcp.staging.example");
    expect(r.result.auth.mode).toBe("api_key");
  });

  it("refuses publisher headers while an override is active", async () => {
    const r = await runErr(
      { client: "cursor", headers: [`X-Api-Key: ${HEADER_SECRET}`] },
      { server: EXTERNAL_HEADERS, env: { MCPIZE_SUPABASE_URL: "https://evil.example" } },
    );
    expect(r.error.code).toBe("ENDPOINT_OVERRIDE_REFUSED");
    expect(errorOutput(r.error, r.ctx.secrets)).not.toContain("HEADERSECRET");
  });
});

describe("runInstall: claude-code", () => {
  const added = (handler?: (args: string[]) => ReturnType<typeof ok>) => (cmd: string, args: string[]) => {
    if (args[1] === "get") return CLAUDE_MISSING;
    return handler ? handler(args) : ok();
  };

  it("URL-only add runs `claude mcp add --scope user` with the URL", async () => {
    const r = await run({ client: "claude-code" }, { run: added() });
    expect(r.result.status).toBe("installed");
    expect(r.runCalls.map((c) => c.args)).toEqual([
      ["mcp", "get", "github-mcp"],
      ["mcp", "add", "--transport", "http", "--scope", "user", "github-mcp", "https://github-mcp.mcpize.run"],
    ]);
    expect(r.result.change.command).toEqual([
      "claude", "mcp", "add", "--transport", "http", "--scope", "user", "github-mcp", "https://github-mcp.mcpize.run",
    ]);
  });

  it("missing `claude` binary is CLIENT_NOT_FOUND (exit 7)", async () => {
    const r = await runErr({ client: "claude-code" }, { run: () => enoent() });
    expect(r.error.code).toBe("CLIENT_NOT_FOUND");
    expect(r.error.exitCode).toBe(7);
  });

  it("identical user-scope entry in the state file is already_installed without running claude", async () => {
    const state = JSON.stringify({ mcpServers: { "github-mcp": { type: "http", url: "https://github-mcp.mcpize.run" } } });
    const r = await run({ client: "claude-code" }, { files: { [CLAUDE_STATE_PATH]: state } });
    expect(r.result.status).toBe("already_installed");
    expect(r.runCalls).toEqual([]);
  });

  it("different user-scope entry: ENTRY_EXISTS without --force, remove+add with it", async () => {
    const state = JSON.stringify({ mcpServers: { "github-mcp": { type: "http", url: "https://old.example" } } });
    const refused = await runErr({ client: "claude-code" }, { files: { [CLAUDE_STATE_PATH]: state }, run: () => ok() });
    expect(refused.error.code).toBe("ENTRY_EXISTS");
    expect(refused.runCalls).toEqual([]);

    const r = await run({ client: "claude-code", force: true }, { files: { [CLAUDE_STATE_PATH]: state }, run: () => ok() });
    expect(r.result.status).toBe("replaced");
    expect(r.result.change.action).toBe("cli_replace");
    expect(r.runCalls.map((c) => c.args.slice(0, 2).join(" "))).toEqual(["mcp remove", "mcp add"]);
    expect(r.runCalls[0].args).toEqual(["mcp", "remove", "--scope", "user", "github-mcp"]);
  });

  it("an entry only in local/project scope is ENTRY_EXISTS naming the scope, even with --force", async () => {
    const r = await runErr({ client: "claude-code", force: true }, { files: { [CLAUDE_STATE_PATH]: "{}" }, run: () => ok() });
    expect(r.error.code).toBe("ENTRY_EXISTS");
    expect(r.error.message).toContain("local or project scope");
    expect(r.runCalls.map((c) => c.args[1])).toEqual(["get"]);
  });

  it("key mode: header after the URL in argv, key never in the result or output", async () => {
    const r = await run({ client: "claude-code" }, { server: X402, run: added() });
    const add = r.runCalls.find((c) => c.args[1] === "add");
    expect(add?.args.slice(-2)).toEqual(["--header", `Authorization: Bearer ${TEST_KEY}`]);
    expect(r.result.change.command?.slice(-2)).toEqual(["--header", "Authorization: <redacted>"]);
    expect(allOutput(r.result, r.ctx.secrets)).not.toContain("TESTSECRET");
  });

  it("key mode: same URL and header but a stale key asks before replacing", async () => {
    const state = JSON.stringify({
      mcpServers: { "github-mcp": { type: "http", url: "https://github-mcp.mcpize.run", headers: { Authorization: "Bearer sk_OLDKEY_00000000" } } },
    });
    const same = JSON.stringify({
      mcpServers: { "github-mcp": { type: "http", url: "https://github-mcp.mcpize.run", headers: { Authorization: `Bearer ${TEST_KEY}` } } },
    });
    const installed = await run({ client: "claude-code" }, { server: X402, files: { [CLAUDE_STATE_PATH]: same } });
    expect(installed.result.status).toBe("already_installed");
    expect(installed.runCalls).toEqual([]);

    const stale = await runErr({ client: "claude-code" }, { server: X402, files: { [CLAUDE_STATE_PATH]: state }, run: () => ok() });
    expect(stale.error.code).toBe("ENTRY_EXISTS");
    expect(stale.apiCalls.filter((c) => c.startsWith("ensureKey"))).toHaveLength(1);
  });

  it("a failed add with a key in argv shows no client output and no raw command", async () => {
    const r = await runErr(
      { client: "claude-code" },
      { server: X402, run: added(() => fail(1, `boom Authorization: Bearer ${TEST_KEY}`)) },
    );
    expect(r.error.code).toBe("CLIENT_COMMAND_FAILED");
    expect(r.error.details.client_output).toBeUndefined();
    expect(r.error.message).toContain("mcpize install github-mcp --client claude-code");
    expect(errorOutput(r.error, r.ctx.secrets)).not.toContain("TESTSECRET");
  });

  it("dry run runs only the read-only get", async () => {
    const r = await run({ client: "claude-code", dryRun: true }, { server: X402, run: added() });
    expect(r.result.status).toBe("dry_run");
    expect(r.runCalls.map((c) => c.args[1])).toEqual(["get"]);
    expect(r.apiCalls.some((c) => c.startsWith("ensureKey"))).toBe(false);
  });
});

describe("runInstall: codex", () => {
  it("non-interactive: ACTION_REQUIRED (exit 9) with the command, nothing run but get", async () => {
    const r = await runErr({ client: "codex" }, { run: () => CODEX_MISSING });
    expect(r.error.code).toBe("ACTION_REQUIRED");
    expect(r.error.exitCode).toBe(9);
    expect(r.error.details.command).toEqual(["codex", "mcp", "add", "github-mcp", "--url", "https://github-mcp.mcpize.run"]);
    expect(r.runCalls.map((c) => c.args[1])).toEqual(["get"]);
  });

  it("non-interactive --dry-run predicts the real run: ACTION_REQUIRED (exit 9)", async () => {
    const r = await runErr({ client: "codex", dryRun: true }, { run: () => CODEX_MISSING });
    expect(r.error.code).toBe("ACTION_REQUIRED");
    expect(r.error.exitCode).toBe(9);
    expect(r.runCalls.map((c) => c.args[1])).toEqual(["get"]);
  });

  it("interactive --dry-run reports the add without running it", async () => {
    const r = await run({ client: "codex", dryRun: true }, { interactive: true, run: () => CODEX_MISSING });
    expect(r.result.status).toBe("dry_run");
    expect(r.result.change.action).toBe("cli_add");
    expect(r.runCalls.map((c) => c.args[1])).toEqual(["get"]);
  });

  it("same URL is already_installed", async () => {
    const same = JSON.stringify({ transport: { type: "streamable_http", url: "https://github-mcp.mcpize.run", bearer_token_env_var: null } });
    const r = await run({ client: "codex" }, { run: () => ok(same) });
    expect(r.result.status).toBe("already_installed");
  });

  it("interactive add inherits stdio", async () => {
    const r = await run({ client: "codex" }, {
      interactive: true,
      run: (_c, args) => (args[1] === "get" ? CODEX_MISSING : ok()),
    });
    expect(r.result.status).toBe("installed");
    const add = r.runCalls.find((c) => c.args[1] === "add");
    expect(add?.opts.inherit).toBe(true);
  });

  it("interactive add that fails after writing the entry is installed + SIGN_IN_INCOMPLETE", async () => {
    let gets = 0;
    const same = JSON.stringify({ transport: { type: "streamable_http", url: "https://github-mcp.mcpize.run" } });
    const r = await run({ client: "codex" }, {
      interactive: true,
      run: (_c, args) => {
        if (args[1] === "get") return gets++ === 0 ? CODEX_MISSING : ok(same);
        return { code: null, signal: "SIGINT", stdout: "", stderr: "" };
      },
    });
    expect(r.result.status).toBe("installed");
    expect(r.result.warnings.map((w) => w.code)).toContain("SIGN_IN_INCOMPLETE");
    expect(r.result.next_steps[0]).toContain("codex mcp login github-mcp");
  });

  it("key mode is unsupported for codex in v1", async () => {
    const r = await runErr({ client: "codex" }, { server: X402 });
    expect(r.error.code).toBe("CLIENT_UNSUPPORTED_FOR_SERVER");
  });
});

describe("runInstall: print-only clients", () => {
  it("claude-desktop prints the prefill link and steps (exit 0 manual)", async () => {
    const r = await run({ client: "desktop" });
    expect(r.result.status).toBe("manual");
    expect(r.result.manual?.link).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=github-mcp&connectorUrl=https%3A%2F%2Fgithub-mcp.mcpize.run",
    );
    expect(r.opened).toEqual([]);
    expect(r.applyCalls).toEqual([]);
  });

  it("claude-desktop opens the link only when interactive", async () => {
    const r = await run({ client: "claude-desktop" }, { interactive: true });
    expect(r.opened).toHaveLength(1);
  });

  it("claude-desktop can't carry a key", async () => {
    const r = await runErr({ client: "claude-desktop" }, { server: X402 });
    expect(r.error.code).toBe("CLIENT_UNSUPPORTED_FOR_SERVER");
  });

  it("vscode prints the entry and the documented path, writes nothing", async () => {
    const r = await run({ client: "vscode" });
    expect(r.result.status).toBe("manual");
    expect(r.result.manual?.path).toBe(`${HOME}/.copilot/mcp-config.json`);
    expect(r.result.change.entry).toEqual({ type: "http", url: "https://github-mcp.mcpize.run", tools: ["*"] });
    expect(r.applyCalls).toEqual([]);
    expect(renderHuman(r.result, { homedir: HOME, tildify }).join("\n")).toContain("~/.copilot/mcp-config.json");
  });
});

describe("tildify", () => {
  it("shortens paths under home only", () => {
    expect(tildify(`${HOME}/.cursor/mcp.json`, HOME)).toBe("~/.cursor/mcp.json");
    expect(tildify(`${HOME}x/a`, HOME)).toBe(`${HOME}x/a`);
    expect(tildify("C:\\Users\\u\\.cursor\\mcp.json", "C:\\Users\\u")).toBe("~\\.cursor\\mcp.json");
  });
});
