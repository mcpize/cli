import { describe, it, expect } from "vitest";
import jsonc from "jsonc-parser";
import {
  detectEol,
  detectIndentUnit,
  planJsonEdit,
  readJsonEntry,
} from "../json-config.js";
import { buildCursorEntry, buildVscodeEntry } from "../clients.js";
import { InstallError } from "../types.js";

const URL_ = "https://github-mcp.mcpize.run";

function errorOf(fn: () => unknown): InstallError {
  try {
    fn();
  } catch (e) {
    if (e instanceof InstallError) return e;
    throw e;
  }
  throw new Error("expected an InstallError");
}

function parse(text: string): unknown {
  const errors: jsonc.ParseError[] = [];
  const value = jsonc.parse(text.replace(/^﻿/, ""), errors, { allowTrailingComma: true });
  expect(errors).toEqual([]);
  return value;
}

const formats = [
  { label: "cursor", entry: buildCursorEntry(URL_) },
  { label: "vscode", entry: buildVscodeEntry(URL_) },
];

describe.each(formats)("planJsonEdit ($label entry)", ({ entry }) => {
  it("missing file -> create_file with exactly our entry and a trailing newline", () => {
    const plan = planJsonEdit(null, "mcpServers", "gh", entry);
    expect(plan.action).toBe("create_file");
    expect(plan.existing).toBe("missing");
    expect(plan.newText?.endsWith("\n")).toBe(true);
    expect(JSON.parse(plan.newText!)).toEqual({ mcpServers: { gh: entry } });
  });

  it.each(["", "   ", "\n\n", " \r\n "])("empty or whitespace file %j is treated as {}", (text) => {
    const plan = planJsonEdit(text, "mcpServers", "gh", entry);
    expect(plan.action).toBe("add_entry");
    expect(parse(plan.newText!)).toEqual({ mcpServers: { gh: entry } });
  });

  it("adds next to other servers and keeps them byte-identical", () => {
    const sibling = '    "other": { "command": "npx", "args": ["-y", "x"] }';
    const text = `{\n  "mcpServers": {\n${sibling}\n  }\n}\n`;
    const plan = planJsonEdit(text, "mcpServers", "gh", entry);
    expect(plan.action).toBe("add_entry");
    expect(plan.newText).toContain(`${sibling},\n`);
    expect(parse(plan.newText!)).toEqual({
      mcpServers: { other: { command: "npx", args: ["-y", "x"] }, gh: entry },
    });
    // Everything before the insertion point is untouched.
    expect(plan.newText!.startsWith(`{\n  "mcpServers": {\n${sibling}`)).toBe(true);
  });

  it("identical existing entry -> noop with no text", () => {
    const text = JSON.stringify({ mcpServers: { gh: entry } }, null, 2);
    const plan = planJsonEdit(text, "mcpServers", "gh", entry);
    expect(plan).toEqual({ action: "noop", existing: "same" });
  });
});

describe("planJsonEdit: preservation", () => {
  const entry = buildCursorEntry(URL_);

  it("keeps comments (line and block, top level and inside a sibling server) and trailing commas", () => {
    const text = [
      "{",
      "  // my servers",
      '  "theme": "dark", /* inline */',
      '  "mcpServers": {',
      '    "a": { "url": "https://a.example" }, // keep me',
      '    "b": {',
      "      // comment inside sibling",
      '      "url": "https://b.example",',
      "    },",
      "  },",
      "}",
      "",
    ].join("\n");
    const plan = planJsonEdit(text, "mcpServers", "gh", entry);
    const out = plan.newText!;
    for (const line of text.split("\n").slice(0, 9)) {
      expect(out).toContain(line);
    }
    expect(out).toContain("// keep me");
    expect(out).toContain("// comment inside sibling");
    expect(out).toContain("/* inline */");
    expect(parse(out)).toEqual({
      theme: "dark",
      mcpServers: { a: { url: "https://a.example" }, b: { url: "https://b.example" }, gh: entry },
    });
    // The new entry goes after the existing trailing comma; no ",," anywhere.
    expect(out).not.toContain(",,");
    expect(out).toContain('    },\n    "gh": {\n      "url": "https://github-mcp.mcpize.run"\n    }\n  },\n}');
  });

  it("keeps the same-line comment on the previous sibling's line", () => {
    const text = '{\n  "mcpServers": {\n    "a": { "url": "x" } // note\n  }\n}\n';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out).toBe(
      '{\n  "mcpServers": {\n    "a": { "url": "x" }, // note\n    "gh": {\n      "url": "https://github-mcp.mcpize.run"\n    }\n  }\n}\n',
    );
  });

  it("leaves nested unrelated keys untouched", () => {
    const text = JSON.stringify(
      {
        editor: { fontSize: 14, nested: { deep: [1, { x: null }] } },
        mcpServers: { a: { url: "https://a", headers: { Authorization: "Bearer other-secret" } } },
        list: [1, 2, 3],
      },
      null,
      2,
    );
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    const before = text.slice(0, text.indexOf('"mcpServers"'));
    expect(out.startsWith(before)).toBe(true);
    expect(out).toContain('"list": [\n    1,\n    2,\n    3\n  ]');
    const parsed = parse(out) as Record<string, unknown>;
    expect(parsed.editor).toEqual({ fontSize: 14, nested: { deep: [1, { x: null }] } });
    expect(parsed.list).toEqual([1, 2, 3]);
  });

  it("keeps tab indentation", () => {
    const text = '{\n\t"mcpServers": {\n\t\t"a": {\n\t\t\t"url": "x"\n\t\t}\n\t}\n}\n';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out).toBe(
      '{\n\t"mcpServers": {\n\t\t"a": {\n\t\t\t"url": "x"\n\t\t},\n\t\t"gh": {\n\t\t\t"url": "https://github-mcp.mcpize.run"\n\t\t}\n\t}\n}\n',
    );
  });

  it("keeps 4-space indentation", () => {
    const text = '{\n    "mcpServers": {\n        "a": {\n            "url": "x"\n        }\n    }\n}\n';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out).toContain('\n        "gh": {\n            "url": "https://github-mcp.mcpize.run"\n        }\n    }\n}\n');
  });

  it("keeps CRLF line endings", () => {
    const text = '{\r\n  "mcpServers": {\r\n    "a": {\r\n      "url": "x"\r\n    }\r\n  }\r\n}\r\n';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    expect(out.startsWith('{\r\n  "mcpServers": {\r\n    "a": {\r\n      "url": "x"\r\n    },\r\n')).toBe(true);
    expect(out.endsWith("}\r\n")).toBe(true);
  });

  it("keeps a BOM", () => {
    const text = '﻿{\n  "mcpServers": {}\n}\n';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out.startsWith("﻿{")).toBe(true);
    expect(parse(out)).toEqual({ mcpServers: { gh: entry } });
  });

  it("creates the servers key when absent, after other keys", () => {
    const text = '{\n  "other": 1 // c\n}\n';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out).toBe(
      '{\n  "other": 1, // c\n  "mcpServers": {\n    "gh": {\n      "url": "https://github-mcp.mcpize.run"\n    }\n  }\n}\n',
    );
  });

  it("fills an empty servers object", () => {
    const out = planJsonEdit('{\n  "mcpServers": {}\n}\n', "mcpServers", "gh", entry).newText!;
    expect(out).toBe('{\n  "mcpServers": {\n    "gh": {\n      "url": "https://github-mcp.mcpize.run"\n    }\n  }\n}\n');
  });

  it("fills an empty servers object that only holds a comment", () => {
    const text = '{\n  "mcpServers": {\n    // nothing yet\n  }\n}\n';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out).toContain("// nothing yet");
    expect(parse(out)).toEqual({ mcpServers: { gh: entry } });
  });

  it("expands a bare {} file", () => {
    const out = planJsonEdit("{}", "mcpServers", "gh", entry).newText!;
    expect(out).toBe('{\n  "mcpServers": {\n    "gh": {\n      "url": "https://github-mcp.mcpize.run"\n    }\n  }\n}\n');
  });

  it("appends compactly to a single-line servers object", () => {
    const text = '{"mcpServers": {"a": {"url": "x"}}}';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out).toBe('{"mcpServers": {"a": {"url": "x"}, "gh": {"url":"https://github-mcp.mcpize.run"}}}\n');
  });

  it("appends to a single-line object with a trailing comma", () => {
    const out = planJsonEdit('{"mcpServers": {"a": 1,}}', "mcpServers", "gh", entry).newText!;
    expect(parse(out)).toEqual({ mcpServers: { a: 1, gh: entry } });
    expect(out).not.toContain(",,");
  });
});

describe("planJsonEdit: replace", () => {
  const entry = buildCursorEntry(URL_);

  it("different entry -> replace_entry with no stale fields, siblings untouched", () => {
    const text = [
      "{",
      '  "mcpServers": {',
      '    "gh": { "command": "old", "args": ["x"], "disabled": true, "env": { "K": "v" } },',
      '    "z": { "url": "https://z" } // after',
      "  }",
      "}",
      "",
    ].join("\n");
    const plan = planJsonEdit(text, "mcpServers", "gh", entry);
    expect(plan.action).toBe("replace_entry");
    expect(plan.existing).toBe("different");
    expect(plan.existingEntry).toEqual({ command: "old", args: ["x"], disabled: true, env: { K: "v" } });
    const parsed = parse(plan.newText!) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers.gh).toEqual(entry);
    expect(plan.newText).toContain('    "z": { "url": "https://z" } // after\n');
    expect(plan.newText).not.toContain("disabled");
  });

  it("replacing a value that shares its line with other properties stays compact", () => {
    const text = '{\n  "mcpServers": { "a": 1, "gh": { "url": "old" } }\n}\n';
    const out = planJsonEdit(text, "mcpServers", "gh", entry).newText!;
    expect(out).toBe('{\n  "mcpServers": { "a": 1, "gh": {"url":"https://github-mcp.mcpize.run"} }\n}\n');
  });
});

describe("planJsonEdit: refusals (nothing to write, no file content in errors)", () => {
  const entry = buildCursorEntry(URL_);
  const SECRET = "sk_live_DO_NOT_LEAK_0123456789";

  it.each([
    ["invalid value", `{"token": "${SECRET}", "a": }`],
    ["truncated", `{"mcpServers": {"x": {"headers": {"Authorization": "Bearer ${SECRET}"`],
    ["missing comma", `{"a": "${SECRET}" "b": 2}`],
    ["garbage", `${SECRET}`],
    ["unterminated comment", `{"a": "${SECRET}" /* x`],
  ])("%s -> CONFIG_UNREADABLE with line/column, no content", (_label, text) => {
    const err = errorOf(() => planJsonEdit(text, "mcpServers", "gh", entry, { displayPath: "/h/.cursor/mcp.json" }));
    expect(err.code).toBe("CONFIG_UNREADABLE");
    expect(err.exitCode).toBe(8);
    expect(typeof err.details.line).toBe("number");
    expect(typeof err.details.column).toBe("number");
    expect(err.message).toMatch(/at line \d+, column \d+/);
    expect(err.message).toContain("/h/.cursor/mcp.json");
    expect(err.message).toContain("Nothing was changed");
    const everything = JSON.stringify({ m: err.message, d: err.details });
    expect(everything).not.toContain("DO_NOT_LEAK");
    expect(everything).not.toContain("token");
  });

  it("reports the position of the error", () => {
    const err = errorOf(() => planJsonEdit('{\n  "a": 1,\n  "b": }\n', "mcpServers", "gh", entry));
    expect(err.details.line).toBe(3);
    expect(err.details.parse_error).toBe("ValueExpected");
  });

  it.each([
    ["root is an array", "[]"],
    ["root is a string", '"x"'],
    ["servers is an array", '{"mcpServers": []}'],
    ["servers is a string", '{"mcpServers": "x"}'],
    ["servers is null", '{"mcpServers": null}'],
  ])("%s -> CONFIG_UNREADABLE (unexpected shape)", (_label, text) => {
    const err = errorOf(() => planJsonEdit(text, "mcpServers", "gh", entry));
    expect(err.code).toBe("CONFIG_UNREADABLE");
    expect(err.details.parse_error).toBe("UnexpectedShape");
  });

  it("duplicate keys are refused", () => {
    expect(
      errorOf(() => planJsonEdit('{"mcpServers": {}, "mcpServers": {}}', "mcpServers", "gh", entry)).details
        .parse_error,
    ).toBe("DuplicateKey");
    expect(
      errorOf(() => planJsonEdit('{"mcpServers": {"gh": {}, "gh": {}}}', "mcpServers", "gh", entry)).details
        .parse_error,
    ).toBe("DuplicateKey");
  });

  it("a faulty edit fails the self-check with INTERNAL", () => {
    const text = '{\n  "keep": 1,\n  "mcpServers": {}\n}\n';
    const err = errorOf(() =>
      planJsonEdit(text, "mcpServers", "gh", entry, {
        applyEditsImpl: (t) => t.replace('"keep": 1', '"keep": 2').replace("{}", '{"gh": {"url": "https://github-mcp.mcpize.run"}}'),
      }),
    );
    expect(err.code).toBe("INTERNAL");
  });

  it("a faulty edit that drops a sibling server fails the self-check", () => {
    const text = '{"mcpServers": {"a": {"url": "x"}}}';
    const err = errorOf(() =>
      planJsonEdit(text, "mcpServers", "gh", entry, {
        applyEditsImpl: () => '{"mcpServers": {"gh": {"url": "https://github-mcp.mcpize.run"}}}',
      }),
    );
    expect(err.code).toBe("INTERNAL");
  });
});

describe("helpers", () => {
  it("detectIndentUnit", () => {
    expect(detectIndentUnit('{\n\t"a": 1\n}')).toBe("\t");
    expect(detectIndentUnit('{\n    "a": 1\n}')).toBe("    ");
    expect(detectIndentUnit('{"a": 1}')).toBe("  ");
  });

  it("detectEol", () => {
    expect(detectEol("a\r\nb")).toBe("\r\n");
    expect(detectEol("a\nb")).toBe("\n");
  });

  it("readJsonEntry", () => {
    expect(readJsonEntry(null, "mcpServers", "gh")).toEqual({ state: "missing" });
    expect(readJsonEntry("  ", "mcpServers", "gh")).toEqual({ state: "missing" });
    expect(readJsonEntry('{"mcpServers": {"gh": {"url": "u"}}}', "mcpServers", "gh")).toEqual({
      state: "present",
      value: { url: "u" },
    });
    expect(errorOf(() => readJsonEntry("{", "mcpServers", "gh")).code).toBe("CONFIG_UNREADABLE");
  });
});

describe("jsonc-parser runtime contract", () => {
  it("scanner token values used by json-config match the installed jsonc-parser", () => {
    const kinds = (jsonc as unknown as { SyntaxKind: Record<string, number> }).SyntaxKind;
    expect(kinds.CloseBraceToken).toBe(2);
    expect(kinds.CommaToken).toBe(5);
    expect(kinds.LineCommentTrivia).toBe(12);
    expect(kinds.BlockCommentTrivia).toBe(13);
    expect(kinds.LineBreakTrivia).toBe(14);
    expect(kinds.Trivia).toBe(15);
    expect(kinds.EOF).toBe(17);
  });
});
