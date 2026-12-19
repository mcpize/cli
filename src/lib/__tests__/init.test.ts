import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initCommand } from "../../commands/init.js";
import { fetchTemplatesList } from "../degit.js";

describe("init safety and setup", () => {
  let temp: string;
  let root: string;
  let source: string;
  let dir: string;
  const options = { template: "typescript", install: false, git: false };

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), "mcpize-init-"));
    root = join(temp, "templates");
    dir = join(temp, "project dir");
    source = join(root, "typescript/default");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "package.json"), "{}");
    await writeFile(join(source, "template.config.json"), "{}");
    vi.stubEnv("MCPIZE_TEMPLATES_DIR", root);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(temp, { recursive: true, force: true });
  });

  it("uses absolute project and spec paths in post-init and keeps a non-conflicting README", async () => {
    await mkdir(join(dir, ".git"), { recursive: true });
    await writeFile(join(dir, "README.md"), "existing");
    await writeFile(join(source, "template.config.json"), JSON.stringify({ postInit: "node check.cjs" }));
    await writeFile(join(source, "check.cjs"), [
      'const env = process.env',
      'require("node:fs").writeFileSync(env.MCPIZE_PROJECT_DIR+"/result", JSON.stringify({',
      '  name: env.MCPIZE_PROJECT_NAME, spec: env.MCPIZE_INIT_FROM_FILE, url: env.MCPIZE_INIT_FROM_URL',
      '}))',
    ].join("\n"));
    vi.stubEnv("MCPIZE_INIT_FROM_URL", "https://example.com/previous");
    const fromFile = join(temp, "my spec.json");
    await writeFile(fromFile, "{}");
    await initCommand("demo", {
      ...options, dir: relative(process.cwd(), dir), fromFile: relative(process.cwd(), fromFile),
    });
    expect(JSON.parse(await readFile(join(dir, "result"), "utf8"))).toEqual({ name: "demo", spec: fromFile });
    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("existing");
    expect(JSON.parse(await readFile(join(dir, "package.json"), "utf8")).name).toBe("demo");
  });

  it.each(["src", "openapi.json", "package.json", ".mcpize", ".env.production"])(
    "stops before copying when the target contains %s",
    async (name) => {
      await mkdir(dir);
      await writeFile(join(dir, name), "existing");
      await expect(initCommand("demo", { ...options, dir })).rejects.toThrow("empty directory");
      expect(await readdir(dir)).toEqual([name]);
      expect(await readFile(join(dir, name), "utf8")).toBe("existing");
    },
  );

  it("never overwrites a README the template would replace", async () => {
    await mkdir(dir);
    await writeFile(join(dir, "README.md"), "existing");
    await writeFile(join(source, "README.md"), "new");
    await expect(initCommand("demo", { ...options, dir })).rejects.toThrow("empty directory");
    expect(await readdir(dir)).toEqual(["README.md"]);
    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("existing");
  });

  it("keeps retired PHP templates out of the local menu and rejects explicit requests", async () => {
    const php = join(root, "php/default");
    await mkdir(php, { recursive: true });
    await writeFile(join(php, "template.config.json"), "{}");
    expect((await fetchTemplatesList()).map((t) => t.name)).toEqual(["typescript/default"]);
    for (const template of ["php", "php/default"]) {
      await expect(initCommand("demo", { ...options, dir, template })).rejects.toThrow("retired");
    }
  });

  it("rejects paths outside the catalog", async () => {
    await expect(initCommand("demo", { ...options, dir, template: "../custom" })).rejects.toThrow("template path");
    if (process.platform !== "win32") {
      await symlink(source, join(root, "typescript/alias"));
      await expect(initCommand("demo", { ...options, dir, template: "typescript/alias" })).rejects.toThrow("Unknown template");
    }
  });

  it.each(["openapi", "typescript/openapi", "python/openapi"])(
    "requires one valid specification for %s before creating any files",
    async (template) => {
      const o = { ...options, dir, template };
      await expect(initCommand("demo", o)).rejects.toThrow("exactly one");
      await expect(initCommand("demo", { ...o, fromUrl: "https://example.org", fromFile: "unknown" }))
        .rejects.toThrow("exactly one");
      await expect(initCommand("demo", { ...o, fromFile: "missing-spec-140.yaml" })).rejects.toThrow("file not found");
      await expect(initCommand("demo", { ...o, fromUrl: "file:///example" })).rejects.toThrow("HTTP(S)");
      expect(await readdir(temp)).toEqual(["templates"]);
    },
  );

  it("fails on a nonzero post-init exit without offering deploy", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await writeFile(join(source, "template.config.json"), JSON.stringify({ postInit: 'node -e "process.exit(1)"' }));
    await expect(initCommand("demo", { ...options, dir })).rejects.toThrow("Project setup stopped");
    expect(log.mock.calls.flat().join(" ")).not.toContain("mcpize deploy");
  });

  it("reports missing dependency installer as a failure", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PATH", temp);
    await expect(initCommand("demo", { ...options, dir, install: true })).rejects.toThrow("npm install");
    expect(log.mock.calls.flat().join(" ")).not.toContain("created!");
  });
});
