import { describe, expect, it } from "vitest";
import {
  claudeAdd,
  claudeGet,
  claudeRemove,
  codexAddInteractive,
  codexGet,
  commandFailed,
  readClaudeStateEntry,
  safeClientOutput,
  sameEntryShape,
  type ClientCallContext,
} from "../cli-runner.js";
import { CLIENTS } from "../clients.js";
import { runProcess } from "../deps.js";
import { InstallError } from "../types.js";
import { CLAUDE_MISSING, CODEX_MISSING, TEST_KEY, enoent, fail, fakeDeps, ok, type RunHandler } from "./fake-deps.js";

function ctx(run: RunHandler, client: "claude-code" | "codex" = "claude-code", secrets: string[] = []) {
  const f = fakeDeps({ run });
  const c: ClientCallContext = {
    deps: f.deps,
    client: CLIENTS[client],
    secrets,
    retryCommand: `mcpize install github-mcp --client ${client}`,
  };
  return { ...f, c };
}

async function rejectsWith(p: Promise<unknown>): Promise<InstallError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof InstallError) return e;
    throw e;
  }
  throw new Error("expected a rejection");
}

const URL = "https://github-mcp.mcpize.run";

describe("safeClientOutput", () => {
  it("never returns output when argv held a secret", () => {
    expect(safeClientOutput(fail(1, "plain error"), true, [])).toBeNull();
  });

  it("strips control characters and redacts sk_ keys", () => {
    const out = safeClientOutput(fail(1, `\u001b[31mbad\u001b[0m sk_abcdefgh12345678`), false, []);
    expect(out).toBe("[31mbad[0m sk_…redacted");
  });

  it("drops output that still leaks part of a secret", () => {
    const secret = "pubheader_value_1234567890";
    expect(safeClientOutput(fail(1, `echo ${secret.slice(2, 14)}`), false, [secret])).toBeNull();
  });
});

describe("claude runners", () => {
  it("get: exit 0 exists, exit 1 + message missing, ENOENT not found", async () => {
    expect(await claudeGet(ctx(() => ok("details")).c, "x")).toBe("exists");
    expect(await claudeGet(ctx(() => CLAUDE_MISSING).c, "x")).toBe("missing");
    const notFound = await rejectsWith(claudeGet(ctx(() => enoent()).c, "x"));
    expect(notFound.code).toBe("CLIENT_NOT_FOUND");
    expect(notFound.message).toContain('"claude"');
  });

  it("get: other failures are CLIENT_COMMAND_FAILED and never show get output", async () => {
    const e = await rejectsWith(claudeGet(ctx(() => fail(2, "Authorization: Bearer whatever")).c, "x"));
    expect(e.code).toBe("CLIENT_COMMAND_FAILED");
    expect(e.details.client_output).toBeUndefined();
  });

  it("get uses a timeout and captured stdio", async () => {
    const t = ctx(() => CLAUDE_MISSING);
    await claudeGet(t.c, "x");
    expect(t.runCalls[0]).toMatchObject({ cmd: "claude", args: ["mcp", "get", "x"] });
    expect(t.runCalls[0].opts.timeoutMs).toBeGreaterThan(0);
    expect(t.runCalls[0].opts.inherit).toBeUndefined();
  });

  it("add without a secret may show sanitized client stderr", async () => {
    const e = await rejectsWith(claudeAdd(ctx(() => fail(1, "already exists")).c, "x", URL, {}, { afterRemove: false }));
    expect(e.code).toBe("CLIENT_COMMAND_FAILED");
    expect(e.details.client_output).toBe("already exists");
  });

  it("add with a key never shows client output, retries through mcpize", async () => {
    const t = ctx(() => fail(1, `oops ${TEST_KEY}`), "claude-code", [TEST_KEY]);
    const e = await rejectsWith(
      claudeAdd(t.c, "x", URL, { Authorization: `Bearer ${TEST_KEY}` }, { afterRemove: true }),
    );
    expect(e.details.client_output).toBeUndefined();
    expect(e.message).toContain("mcpize install github-mcp --client claude-code");
    expect(e.message).toContain("already removed");
    expect(JSON.stringify(e.details)).not.toContain(TEST_KEY);
    expect(e.message).not.toContain(TEST_KEY);
  });

  it("remove: a miss in user scope means the entry lives in another scope", async () => {
    const e = await rejectsWith(claudeRemove(ctx(() => fail(1, 'No MCP server named "x" in user scope')).c, "x"));
    expect(e.code).toBe("ENTRY_EXISTS");
    expect(e.message).toContain("claude mcp remove x -s local");
  });
});

describe("codex runners", () => {
  it("get compares transport.url; missing and ENOENT are handled", async () => {
    const same = JSON.stringify({ transport: { type: "streamable_http", url: URL } });
    expect(await codexGet(ctx(() => ok(same), "codex").c, "x", URL)).toBe("same");
    expect(await codexGet(ctx(() => ok("not json"), "codex").c, "x", URL)).toBe("different");
    expect(await codexGet(ctx(() => CODEX_MISSING, "codex").c, "x", URL)).toBe("missing");
    expect((await rejectsWith(codexGet(ctx(() => enoent(), "codex").c, "x", URL))).code).toBe("CLIENT_NOT_FOUND");
  });

  it("interactive add inherits stdio and needs no timeout", async () => {
    const t = ctx(() => ok(), "codex");
    expect(await codexAddInteractive(t.c, "x", URL)).toBe("added");
    expect(t.runCalls[0]).toMatchObject({ cmd: "codex", args: ["mcp", "add", "x", "--url", URL], opts: { inherit: true } });
  });

  it("a failed add whose entry was written is sign_in_incomplete", async () => {
    const same = JSON.stringify({ transport: { type: "streamable_http", url: URL } });
    const t = ctx((_c, args) => (args[1] === "add" ? fail(1) : ok(same)), "codex");
    expect(await codexAddInteractive(t.c, "x", URL)).toBe("sign_in_incomplete");
  });

  it("a failed add with no entry is CLIENT_COMMAND_FAILED and never claims nothing changed", async () => {
    const t = ctx((_c, args) => (args[1] === "add" ? fail(1) : CODEX_MISSING), "codex");
    const e = await rejectsWith(codexAddInteractive(t.c, "x", URL));
    expect(e.code).toBe("CLIENT_COMMAND_FAILED");
    expect(e.message).not.toMatch(/nothing was changed/i);
    expect(e.message).toContain("codex mcp add x --url");
  });
});

describe("helpers", () => {
  it("commandFailed maps ENOENT to CLIENT_NOT_FOUND", () => {
    const e = commandFailed(enoent(), {
      client: CLIENTS.codex,
      subcommand: "mcp add",
      argv: [],
      argvHadSecret: false,
      secrets: [],
      retry: "",
    });
    expect(e.code).toBe("CLIENT_NOT_FOUND");
  });

  it("readClaudeStateEntry reads user scope only, tolerating JSONC", () => {
    expect(readClaudeStateEntry(null, "x")).toEqual({ state: "missing" });
    expect(readClaudeStateEntry(undefined, "x")).toEqual({ state: "unknown" });
    expect(readClaudeStateEntry("{oops", "x")).toEqual({ state: "unknown" });
    expect(readClaudeStateEntry('{"projects": {"/a": {"mcpServers": {"x": {}}}}}', "x")).toEqual({ state: "missing" });
    expect(readClaudeStateEntry('{"mcpServers": {"x": {"url": "u"},}}', "x")).toEqual({ state: "present", value: { url: "u" } });
  });

  it("sameEntryShape compares URL and header names, not values", () => {
    const a = { url: URL, headers: { Authorization: "Bearer one" } };
    expect(sameEntryShape(a, { url: URL, headers: { authorization: "Bearer two" } })).toBe(true);
    expect(sameEntryShape(a, { url: URL })).toBe(false);
    expect(sameEntryShape(a, { url: "https://other", headers: { Authorization: "x" } })).toBe(false);
    expect(sameEntryShape("nope", { url: URL })).toBe(false);
  });
});

describe("runProcess (real child processes, no shell)", () => {
  it("captures stdout, stderr and the exit code", async () => {
    const out = await runProcess(process.execPath, ["-e", "process.stdout.write('o'); process.stderr.write('e'); process.exit(3)"]);
    expect(out).toMatchObject({ code: 3, stdout: "o", stderr: "e" });
    expect(out.spawnError).toBeUndefined();
  });

  it("reports ENOENT for a missing binary", async () => {
    const out = await runProcess("mcpize-definitely-not-a-binary-xyz", ["--version"]);
    expect(out.spawnError).toBe("ENOENT");
  });

  it("passes arguments verbatim (no shell interpretation)", async () => {
    const out = await runProcess(process.execPath, ["-e", "process.stdout.write(process.argv[1])", "a;echo pwned $(id)"]);
    expect(out.stdout).toBe("a;echo pwned $(id)");
  });

  it("uses the environment it is given, not process.env", async () => {
    process.env.MCPIZE_TEST_PARENT_ONLY = "leak";
    try {
      const out = await runProcess(
        process.execPath,
        ["-e", "process.stdout.write(String(process.env.MCPIZE_TEST_PARENT_ONLY) + ':' + process.env.ONLY_HERE)"],
        { env: { PATH: process.env.PATH, ONLY_HERE: "yes" } },
      );
      expect(out.stdout).toBe("undefined:yes");
    } finally {
      delete process.env.MCPIZE_TEST_PARENT_ONLY;
    }
  });

  it("kills the child on timeout", async () => {
    const out = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
    expect(out.timedOut).toBe(true);
    expect(out.code).toBeNull();
  });
});
