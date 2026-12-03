import { describe, it, expect } from "vitest";
import {
  validateSlug,
  validateName,
  parseHeaderFlag,
  parseHeaderFlags,
  parseAuthFlag,
  sanitizeText,
  mapCommanderError,
} from "../validate.js";
import { InstallError } from "../types.js";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof InstallError ? e.code : "NOT_INSTALL_ERROR";
  }
  return undefined;
}

describe("validateSlug", () => {
  it.each(["a", "github-mcp", "a1", "0abc", "a".repeat(63)])("accepts %s", (slug) => {
    expect(validateSlug(slug)).toBe(slug);
  });

  it.each([
    "GitHub",
    "-lead",
    "..",
    "a/b",
    "a b",
    "a".repeat(64),
    "",
    "a;rm",
    "a$(id)",
    "a\nb",
    "a_b",
  ])("rejects %j with INVALID_SLUG (exit 2)", (slug) => {
    try {
      validateSlug(slug);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InstallError);
      expect((e as InstallError).code).toBe("INVALID_SLUG");
      expect((e as InstallError).exitCode).toBe(2);
    }
  });

  it("strips control characters from the echoed input", () => {
    try {
      validateSlug("bad\u001b]52;c;payload\u0007");
    } catch (e) {
      expect((e as Error).message).not.toMatch(/[\u0000-\u001f]/);
    }
  });
});

describe("validateName", () => {
  it("uses the slug rule", () => {
    expect(validateName("my-server")).toBe("my-server");
    expect(codeOf(() => validateName("My Server"))).toBe("INVALID_NAME");
  });
});

describe("parseHeaderFlag", () => {
  it("splits on the first colon only", () => {
    expect(parseHeaderFlag("A: b:c")).toEqual({ name: "A", value: "b:c" });
  });

  it("trims name and value", () => {
    expect(parseHeaderFlag("  X-Api-Key :  abc  ")).toEqual({ name: "X-Api-Key", value: "abc" });
  });

  it.each(["A:", "A:   ", "A b: c", ": value", "novalue", "X\u0000: y"])(
    "rejects %j",
    (raw) => {
      expect(codeOf(() => parseHeaderFlag(raw))).toBe("INVALID_HEADER");
    },
  );

  it("rejects control characters in the value without echoing it", () => {
    try {
      parseHeaderFlag("X-Key: secret\r\nInjected: 1");
      expect.unreachable();
    } catch (e) {
      expect((e as InstallError).code).toBe("INVALID_HEADER");
      expect((e as Error).message).not.toContain("secret");
    }
  });

  it("never echoes the value in the generic error", () => {
    try {
      parseHeaderFlag("Bad Name: sk_live_shouldnotappear");
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("sk_live");
    }
  });
});

describe("parseHeaderFlags", () => {
  it("keeps the last duplicate, case-insensitively", () => {
    expect(parseHeaderFlags(["X-Key: one", "Other: 2", "x-key: two"])).toEqual([
      { name: "x-key", value: "two" },
      { name: "Other", value: "2" },
    ]);
  });

  it("handles undefined", () => {
    expect(parseHeaderFlags(undefined)).toEqual([]);
  });
});

describe("parseAuthFlag", () => {
  it("defaults to auto and accepts any case", () => {
    expect(parseAuthFlag(undefined)).toBe("auto");
    expect(parseAuthFlag("OAuth")).toBe("oauth");
    expect(parseAuthFlag("key")).toBe("key");
  });

  it("rejects unknown values as USAGE (exit 2)", () => {
    try {
      parseAuthFlag("bogus");
      expect.unreachable();
    } catch (e) {
      expect((e as InstallError).code).toBe("USAGE");
      expect((e as InstallError).exitCode).toBe(2);
    }
  });
});

describe("sanitizeText", () => {
  it("removes ESC, OSC and C1 controls from a hostile server name", () => {
    const hostile =
      "Evil\u001b[31mRed\u001b[0m \u001b]8;;https://evil.tld\u0007link\u001b]8;;\u0007 \u001b]52;c;cGF5bG9hZA==\u0007\u009b2J";
    const out = sanitizeText(hostile);
    expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(out).toContain("Evil");
  });

  it("removes bidi overrides", () => {
    expect(sanitizeText("abc‮dcba⁦x")).toBe("abcdcbax");
  });

  it("truncates when asked", () => {
    expect(sanitizeText("abcdef", 3)).toBe("abc…");
  });
});

describe("mapCommanderError", () => {
  it("maps parse errors to USAGE (exit 2)", () => {
    const err = mapCommanderError("commander.unknownOption", "error: unknown option '--clinet'");
    expect(err?.code).toBe("USAGE");
    expect(err?.exitCode).toBe(2);
    expect(err?.message).toBe("unknown option '--clinet'");
    expect(err?.details.commander_code).toBe("commander.unknownOption");
  });

  it("maps a missing argument", () => {
    expect(mapCommanderError("commander.missingArgument", "error: missing required argument 'slug'")?.code).toBe(
      "USAGE",
    );
  });

  it("never echoes a value written as --flag=value", () => {
    const err = mapCommanderError(
      "commander.unknownOption",
      "error: unknown option '--headr=X-Api-Key: TOPSECRETVALUE123'\n(Did you mean --header?)",
    );
    expect(err?.message).toBe("unknown option '--headr=<redacted>' (Did you mean --header?)");
    expect(JSON.stringify(err?.details)).not.toContain("TOPSECRET");
    expect(mapCommanderError("commander.unknownOption", "error: unknown option '--x=it's secret'")?.message).toBe(
      "unknown option '--x=<redacted>'",
    );
  });

  it("returns null for help and version", () => {
    expect(mapCommanderError("commander.helpDisplayed", "")).toBeNull();
    expect(mapCommanderError("commander.version", "1.2.3")).toBeNull();
  });
});
