import { describe, it, expect } from "vitest";
import {
  assertNoSecret,
  containsSecret,
  findSecretLeak,
  formatCommand,
  maskSecret,
  redactArgv,
  redactEntry,
  redactHeaders,
  redactText,
  stringLeaves,
} from "../redact.js";
import { buildClaudeAddArgs } from "../clients.js";
import { InstallError } from "../types.js";

const KEY = "sk_TESTSECRET_0123456789abcdef";
const PUB = "pub-header-value-42xyz";

describe("maskSecret", () => {
  it("shows at most the sk_ prefix", () => {
    expect(maskSecret(KEY)).toBe("sk_…redacted");
    expect(maskSecret("abc")).toBe("<redacted>");
  });
});

describe("redactText", () => {
  it("redacts every known secret and any sk_ pattern", () => {
    const text = `key=${KEY} pub=${PUB} stray=sk_otherKEYvalue123`;
    const out = redactText(text, [KEY, PUB]);
    expect(out).not.toContain("TESTSECRET");
    expect(out).not.toContain(PUB);
    expect(out).not.toContain("otherKEYvalue");
  });

  it("redacts URL-encoded and JSON-escaped forms", () => {
    const weird = 'a"b/c d+e?f';
    const out = redactText(`${encodeURIComponent(weird)} ${JSON.stringify(weird)}`, [weird]);
    expect(out).not.toContain(encodeURIComponent(weird));
    expect(out).not.toContain('a\\"b');
  });

  it("ignores very short secrets rather than mangling text", () => {
    expect(redactText("abc def", ["ab"])).toBe("abc def");
  });
});

describe("findSecretLeak / assertNoSecret", () => {
  it("catches whole, partial and truncated echoes", () => {
    expect(findSecretLeak(`Bearer ${KEY}`, [KEY])).toBe("secret value");
    expect(findSecretLeak("Bearer sk_TESTSEC…", [KEY])).toBe("partial secret value");
    expect(findSecretLeak(`header ${KEY.slice(2, 12)}`, [KEY])).toBe("partial secret value");
    expect(findSecretLeak(`header ${PUB}`, [PUB])).toBe("secret value");
    expect(findSecretLeak("nothing here", [KEY, PUB])).toBeNull();
  });

  it("publisher header values match whole only (no 8-char windows)", () => {
    // "https://" is shared with every endpoint; it is not a leak of the header value.
    expect(findSecretLeak("https://jira-mcp.example.com/mcp", ["https://acme.atlassian.net"])).toBeNull();
    expect(findSecretLeak(`header ${PUB.slice(2, 12)}`, [PUB])).toBeNull();
    // Opt-in for text we don't control (client stderr).
    expect(findSecretLeak(`header ${PUB.slice(2, 12)}`, [PUB], { partialForAllSecrets: true })).toBe(
      "partial secret value",
    );
  });

  it("public values are blanked before checking", () => {
    const endpoint = "https://acme-production.example.com/mcp";
    expect(findSecretLeak(`Endpoint ${endpoint}`, ["acme-production"])).toBe("secret value");
    expect(findSecretLeak(`Endpoint ${endpoint}`, ["acme-production"], { publicValues: [endpoint] })).toBeNull();
    // A real echo outside the public value is still caught.
    expect(
      findSecretLeak(`Endpoint ${endpoint} value acme-production`, ["acme-production"], { publicValues: [endpoint] }),
    ).toBe("secret value");
  });

  it("stringLeaves ignores JSON literals and keys", () => {
    const text = stringLeaves({ ok: true, headers: { "X-Debug": "<redacted>" }, list: ["a", 1, null] });
    expect(text.split("\n")).toEqual(["<redacted>", "a"]);
    expect(findSecretLeak(text, ["true"])).toBeNull();
  });

  it("catches any sk_ key even when it isn't known", () => {
    expect(containsSecret("Authorization: Bearer sk_abcdefgh12")).toBe(true);
    expect(containsSecret("sk_…redacted")).toBe(false);
  });

  it("assertNoSecret throws INTERNAL without echoing the secret", () => {
    try {
      assertNoSecret(`x ${KEY}`, [KEY]);
      expect.unreachable();
    } catch (e) {
      expect((e as InstallError).code).toBe("INTERNAL");
      expect((e as Error).message).not.toContain("TESTSECRET");
    }
    expect(() => assertNoSecret("clean", [KEY])).not.toThrow();
  });
});

describe("redactHeaders", () => {
  it("JSON form redacts every value", () => {
    expect(redactHeaders({ Authorization: `Bearer ${KEY}`, "X-Region": "eu" })).toEqual({
      Authorization: "<redacted>",
      "X-Region": "<redacted>",
    });
  });

  it("human form keeps the scheme", () => {
    expect(redactHeaders({ Authorization: `Bearer ${KEY}` }, { keepScheme: true })).toEqual({
      Authorization: "Bearer <redacted>",
    });
  });
});

describe("redactEntry", () => {
  it("redacts headers deeply and masks stray secrets", () => {
    const entry = {
      url: "https://x.mcpize.run",
      headers: { Authorization: `Bearer ${KEY}` },
      note: `contains ${PUB}`,
    };
    const out = redactEntry(entry, [PUB]);
    expect(out).toEqual({
      url: "https://x.mcpize.run",
      headers: { Authorization: "<redacted>" },
      note: "contains <redacted>",
    });
    expect(entry.headers.Authorization).toContain(KEY); // input untouched
  });
});

describe("redactArgv / formatCommand", () => {
  it("keeps header names and redacts values", () => {
    const argv = buildClaudeAddArgs("gh", "https://gh.mcpize.run", {
      Authorization: `Bearer ${KEY}`,
      "X-Api-Key": PUB,
    });
    const out = redactArgv(argv, [KEY, PUB]);
    expect(out).toEqual([
      "mcp",
      "add",
      "--transport",
      "http",
      "--scope",
      "user",
      "gh",
      "https://gh.mcpize.run",
      "--header",
      "Authorization: <redacted>",
      "--header",
      "X-Api-Key: <redacted>",
    ]);
    const shown = formatCommand("claude", out);
    expect(shown).toBe(
      "claude mcp add --transport http --scope user gh https://gh.mcpize.run --header 'Authorization: <redacted>' --header 'X-Api-Key: <redacted>'",
    );
    expect(containsSecret(shown, [KEY, PUB])).toBe(false);
  });

  it("handles -H and --header= forms", () => {
    expect(redactArgv(["-H", `A: ${PUB}`, `--header=B: ${PUB}`], [PUB])).toEqual([
      "-H",
      "A: <redacted>",
      "--header=B: <redacted>",
    ]);
  });
});
