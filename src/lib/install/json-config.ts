/**
 * Safe JSONC config editor (pure). DESIGN §8 with critique fixes.
 *
 * - Strict parse with error collection; any parse error refuses the edit and
 *   reports only an error code plus line/column, never file content.
 * - Targeted edits: only the text of our entry (or the inserted property) is
 *   touched. Comments, indentation, EOL style, BOM and every other key stay
 *   byte-identical. The whole file is never re-serialised.
 *
 * jsonc-parser's `modify()` re-formats the line of the previous sibling when it
 * inserts a property (it turned `"a": { "url": "x" }, // c` into a multi-line
 * block in a probe against 3.3.1), so insertions are computed here from
 * `parseTree` + the scanner, and applied with `applyEdits`.
 */

import { isDeepStrictEqual } from "node:util";
import jsonc from "jsonc-parser";
import type { Edit, Node, ParseError } from "jsonc-parser";
import { InstallError, type JsonObject } from "./types.js";

export type ExistingState = "missing" | "same" | "different";
export type JsonEditAction = "create_file" | "add_entry" | "replace_entry" | "noop";

export interface JsonEditPlan {
  action: JsonEditAction;
  existing: ExistingState;
  /** Present when existing === "different". May hold secrets: never print it. */
  existingEntry?: unknown;
  /** Full new file text. Undefined for "noop". */
  newText?: string;
}

export interface PlanJsonEditOptions {
  /** Path shown in error messages. */
  displayPath?: string;
  /** Test seam: replaces jsonc.applyEdits to exercise the self-check. */
  applyEditsImpl?: (text: string, edits: Edit[]) => string;
}

// Runtime enum values from jsonc-parser (also exported as objects by the UMD build).
const TOKEN = {
  CloseBrace: 2,
  Comma: 5,
  LineComment: 12,
  BlockComment: 13,
  LineBreak: 14,
  Trivia: 15,
  EOF: 17,
} as const;

const PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false } as const;
const DEFAULT_INDENT = "  ";
const MAX_SPACE_INDENT = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function where(opts: PlanJsonEditOptions): string {
  return opts.displayPath ?? "the config file";
}

/** 1-based line and column of an offset. */
export function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, offset));
  const lines = before.split("\n");
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

function unreadable(opts: PlanJsonEditOptions, detail: string, extra: Record<string, unknown> = {}): InstallError {
  return new InstallError(
    "CONFIG_UNREADABLE",
    `Can't safely edit ${where(opts)}: ${detail}. Nothing was changed. Fix the file, or add this entry by hand.`,
    { path: opts.displayPath ?? null, ...extra },
  );
}

export function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** Indent unit from the first indented line: a tab, or N spaces (1..8). Default two spaces. */
export function detectIndentUnit(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const match = /^([ \t]+)\S/.exec(line);
    if (!match) continue;
    if (match[1].startsWith("\t")) return "\t";
    const spaces = match[1].length;
    if (spaces >= 1 && spaces <= MAX_SPACE_INDENT) return " ".repeat(spaces);
    return DEFAULT_INDENT;
  }
  return DEFAULT_INDENT;
}

function lineStartOf(text: string, offset: number): number {
  const nl = text.lastIndexOf("\n", offset - 1);
  return nl === -1 ? 0 : nl + 1;
}

/** Leading whitespace of the line containing `offset`. */
function leadingWhitespace(text: string, offset: number): string {
  const start = lineStartOf(text, offset);
  return /^[ \t]*/.exec(text.slice(start))?.[0] ?? "";
}

/** Indentation before `offset` when only whitespace precedes it on its line, else null. */
function pureIndentBefore(text: string, offset: number): string | null {
  const prefix = text.slice(lineStartOf(text, offset), offset);
  return /^[ \t]*$/.test(prefix) ? prefix : null;
}

/** Pretty JSON whose continuation lines start with `baseIndent`. */
function formatValue(value: unknown, baseIndent: string, unit: string, eol: string): string {
  return JSON.stringify(value, null, unit).split("\n").join(eol + baseIndent);
}

function propertyKey(prop: Node): string | undefined {
  const keyNode = prop.children?.[0];
  return typeof keyNode?.value === "string" ? keyNode.value : undefined;
}

function findProperty(obj: Node, key: string): Node | undefined {
  return (obj.children ?? []).find((p) => propertyKey(p) === key);
}

function assertNoDuplicateKeys(body: string, obj: Node, opts: PlanJsonEditOptions, label: string): void {
  const seen = new Set<string>();
  for (const prop of obj.children ?? []) {
    const key = propertyKey(prop);
    if (key === undefined) continue;
    if (seen.has(key)) {
      const { line, column } = offsetToLineColumn(body, prop.offset);
      throw unreadable(opts, `duplicate key in ${label} at line ${line}, column ${column}`, {
        parse_error: "DuplicateKey",
        line,
        column,
      });
    }
    seen.add(key);
  }
}

/**
 * Edits that add `"key": value` as the last property of `obj`, keeping every
 * existing byte. Handles empty objects, trailing commas, trailing comments and
 * single-line objects.
 */
function insertPropertyEdits(
  text: string,
  obj: Node,
  key: string,
  value: unknown,
  unit: string,
  eol: string,
): Edit[] {
  const open = obj.offset;
  const close = obj.offset + obj.length - 1;
  const props = obj.children ?? [];
  const objText = text.slice(open, close + 1);
  const singleLine = !/[\r\n]/.test(objText);
  const parentIndent = leadingWhitespace(text, open);
  const keyText = JSON.stringify(key);

  if (props.length === 0) {
    const inner = text.slice(open + 1, close);
    const childIndent = parentIndent + unit;
    const prop = `${keyText}: ${formatValue(value, childIndent, unit, eol)}`;
    if (inner.trim() === "") {
      return [{ offset: open + 1, length: inner.length, content: `${eol}${childIndent}${prop}${eol}${parentIndent}` }];
    }
    // Only comments inside: insert right after "{" and keep them below.
    return [{ offset: open + 1, length: 0, content: `${eol}${childIndent}${prop}` }];
  }

  const last = props[props.length - 1];
  const lastEnd = last.offset + last.length;
  const scanner = jsonc.createScanner(text, false);
  scanner.setPosition(lastEnd);

  // Find a trailing comma after the last property, if any.
  let commaEnd: number | null = null;
  for (;;) {
    const kind = scanner.scan();
    if (kind === TOKEN.Trivia || kind === TOKEN.LineBreak || kind === TOKEN.LineComment || kind === TOKEN.BlockComment) {
      continue;
    }
    if (kind === TOKEN.Comma) commaEnd = scanner.getTokenOffset() + scanner.getTokenLength();
    break;
  }
  const anchor = commaEnd ?? lastEnd;

  if (singleLine) {
    const content = `${commaEnd === null ? "," : ""} ${keyText}: ${JSON.stringify(value)}`;
    return [{ offset: anchor, length: 0, content }];
  }

  // Insert at the end of the anchor's line, after any same-line comment.
  scanner.setPosition(anchor);
  let insertAt = anchor;
  for (;;) {
    const kind = scanner.scan();
    const offset = scanner.getTokenOffset();
    if (kind === TOKEN.Trivia) continue;
    if (kind === TOKEN.LineComment) continue;
    if (kind === TOKEN.BlockComment) {
      const comment = text.slice(offset, offset + scanner.getTokenLength());
      if (/[\r\n]/.test(comment)) {
        insertAt = offset;
        break;
      }
      continue;
    }
    if (kind === TOKEN.LineBreak) {
      insertAt = offset;
      break;
    }
    // Next token on the same line (e.g. "}"): insert right at the anchor.
    insertAt = anchor;
    break;
  }
  const childIndent = pureIndentBefore(text, last.offset) ?? parentIndent + unit;
  const prop = `${eol}${childIndent}${keyText}: ${formatValue(value, childIndent, unit, eol)}`;
  if (commaEnd !== null) return [{ offset: insertAt, length: 0, content: prop }];
  if (insertAt === lastEnd) return [{ offset: lastEnd, length: 0, content: `,${prop}` }];
  return [
    { offset: lastEnd, length: 0, content: "," },
    { offset: insertAt, length: 0, content: prop },
  ];
}

function freshDocument(serversKey: string, name: string, entry: JsonObject, eol: string): string {
  return formatValue({ [serversKey]: { [name]: entry } }, "", DEFAULT_INDENT, eol) + eol;
}

function parseStrict(body: string, opts: PlanJsonEditOptions): { tree: Node; root: Record<string, unknown> } {
  const errors: ParseError[] = [];
  const tree = jsonc.parseTree(body, errors, PARSE_OPTIONS);
  if (errors.length > 0 || !tree) {
    const first = errors[0];
    const offset = first?.offset ?? 0;
    const { line, column } = offsetToLineColumn(body, offset);
    const code = first ? jsonc.printParseErrorCode(first.error) : "InvalidSymbol";
    throw unreadable(opts, `${code} at line ${line}, column ${column}`, {
      parse_error: code,
      line,
      column,
    });
  }
  if (tree.type !== "object") {
    throw unreadable(opts, "unexpected shape (the top level isn't an object)", {
      parse_error: "UnexpectedShape",
    });
  }
  // jsonc.parse (not getNodeValue) so values have Object.prototype and compare
  // equal to plain objects under isDeepStrictEqual.
  const root = jsonc.parse(body, [], PARSE_OPTIONS) as Record<string, unknown>;
  return { tree, root };
}

/**
 * Plan adding or replacing `<serversKey>.<name> = entry` in a JSONC file.
 * `text === null` means the file doesn't exist. Throws CONFIG_UNREADABLE on any
 * parse error or unexpected shape, and INTERNAL if the self-check fails.
 */
export function planJsonEdit(
  text: string | null,
  serversKey: string,
  name: string,
  entry: JsonObject,
  opts: PlanJsonEditOptions = {},
): JsonEditPlan {
  if (text === null) {
    return { action: "create_file", existing: "missing", newText: freshDocument(serversKey, name, entry, "\n") };
  }

  const bom = text.startsWith("﻿") ? "﻿" : "";
  const body = bom ? text.slice(1) : text;
  const eol = detectEol(body);

  if (body.trim() === "") {
    return { action: "add_entry", existing: "missing", newText: bom + freshDocument(serversKey, name, entry, eol) };
  }

  const { tree, root } = parseStrict(body, opts);
  assertNoDuplicateKeys(body, tree, opts, "the top level");

  const unit = detectIndentUnit(body);
  const serversProp = findProperty(tree, serversKey);
  let edits: Edit[];
  let action: JsonEditAction;
  let existing: ExistingState = "missing";
  let existingEntry: unknown;
  let scope: Node;

  if (!serversProp) {
    scope = tree;
    action = "add_entry";
    edits = insertPropertyEdits(body, tree, serversKey, { [name]: entry }, unit, eol);
  } else {
    const serversNode = serversProp.children?.[1];
    if (!serversNode || serversNode.type !== "object") {
      throw unreadable(opts, `unexpected shape ("${serversKey}" isn't an object)`, {
        parse_error: "UnexpectedShape",
      });
    }
    assertNoDuplicateKeys(body, serversNode, opts, `"${serversKey}"`);
    scope = serversNode;
    const entryProp = findProperty(serversNode, name);
    const valueNode = entryProp?.children?.[1];
    if (entryProp && valueNode) {
      existingEntry = (root[serversKey] as Record<string, unknown>)[name];
      if (isDeepStrictEqual(existingEntry, entry)) {
        return { action: "noop", existing: "same" };
      }
      existing = "different";
      action = "replace_entry";
      const indent = pureIndentBefore(body, entryProp.offset);
      const content =
        indent === null ? JSON.stringify(entry) : formatValue(entry, indent, unit, eol);
      edits = [{ offset: valueNode.offset, length: valueNode.length, content }];
    } else {
      action = "add_entry";
      edits = insertPropertyEdits(body, serversNode, name, entry, unit, eol);
    }
  }

  // Edits must stay inside the object we target: never a whole-file rewrite.
  const scopeStart = scope.offset;
  const scopeEnd = scope.offset + scope.length;
  for (const e of edits) {
    if (e.offset < scopeStart || e.offset + e.length > scopeEnd) {
      throw new InstallError("INTERNAL", "Refusing an edit outside the servers block.");
    }
  }

  const apply = opts.applyEditsImpl ?? jsonc.applyEdits;
  let newBody = apply(body, edits);
  if (!newBody.endsWith("\n")) newBody += eol;
  const newText = bom + newBody;

  selfCheck(newBody, root, serversKey, name, entry);

  const plan: JsonEditPlan = { action, existing, newText };
  if (existing === "different") plan.existingEntry = existingEntry;
  return plan;
}

/** Re-parse and prove that only our entry changed (DESIGN §8 step 7). */
function selfCheck(
  newBody: string,
  oldRoot: Record<string, unknown>,
  serversKey: string,
  name: string,
  entry: JsonObject,
): void {
  const fail = () =>
    new InstallError("INTERNAL", "The config edit failed its safety check. Nothing was written.");
  const errors: ParseError[] = [];
  const newRoot: unknown = jsonc.parse(newBody, errors, PARSE_OPTIONS);
  if (errors.length > 0 || !isPlainObject(newRoot)) throw fail();

  const oldKeys = Object.keys(oldRoot).filter((k) => k !== serversKey);
  const newKeys = Object.keys(newRoot).filter((k) => k !== serversKey);
  if (!isDeepStrictEqual(oldKeys.sort(), newKeys.sort())) throw fail();
  for (const k of oldKeys) {
    if (!isDeepStrictEqual(oldRoot[k], newRoot[k])) throw fail();
  }

  const newServers = newRoot[serversKey];
  if (!isPlainObject(newServers)) throw fail();
  if (!isDeepStrictEqual(newServers[name], entry)) throw fail();
  const oldServers = isPlainObject(oldRoot[serversKey]) ? (oldRoot[serversKey] as Record<string, unknown>) : {};
  const oldNames = Object.keys(oldServers).filter((n) => n !== name).sort();
  const newNames = Object.keys(newServers).filter((n) => n !== name).sort();
  if (!isDeepStrictEqual(oldNames, newNames)) throw fail();
  for (const n of oldNames) {
    if (!isDeepStrictEqual(oldServers[n], newServers[n])) throw fail();
  }
}

/**
 * Read-only lookup of an existing entry (for callers that only need to know).
 * Returns "missing" for a missing or empty file; throws CONFIG_UNREADABLE on
 * parse errors.
 */
export function readJsonEntry(
  text: string | null,
  serversKey: string,
  name: string,
  opts: PlanJsonEditOptions = {},
): { state: "missing" } | { state: "present"; value: unknown } {
  if (text === null) return { state: "missing" };
  const body = text.replace(/^﻿/, "");
  if (body.trim() === "") return { state: "missing" };
  const { root } = parseStrict(body, opts);
  const servers = root[serversKey];
  if (servers === undefined) return { state: "missing" };
  if (!isPlainObject(servers)) {
    throw unreadable(opts, `unexpected shape ("${serversKey}" isn't an object)`, {
      parse_error: "UnexpectedShape",
    });
  }
  return Object.prototype.hasOwnProperty.call(servers, name)
    ? { state: "present", value: servers[name] }
    : { state: "missing" };
}
