import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initCommand } from "../../commands/init.js";
import { fetchTemplatesList } from "../degit.js";

describe("MCP Events templates", () => {
  const previous = process.env.MCPIZE_TEMPLATES_DIR;
  let directory: string;
  let checkout: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "mcpize-events-init-"));
    checkout = join(directory, "templates");
    await mkdir(checkout);
    process.env.MCPIZE_TEMPLATES_DIR = checkout;
  });

  afterEach(async () => {
    if (previous === undefined) delete process.env.MCPIZE_TEMPLATES_DIR;
    else process.env.MCPIZE_TEMPLATES_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });

  it("offers both polling examples and the webhook clock without PHP", async () => {
    const names = (await fetchTemplatesList()).map(({ name }) => name);
    expect(names[0]).toBe("typescript/default");
    expect(names).toEqual(
      expect.arrayContaining([
        "typescript/events",
        "python/events",
        "typescript/billing-events",
        "typescript/openapi",
        "python/default",
        "python/openapi",
        "node/chatgpt-webhook-clock",
      ]),
    );
    expect(names).not.toContain("php/default");
  });

  it.each([
    ["typescript/events", "index.ts", "package-lock.json"],
    ["python/events", "server.py", "uv.lock"],
    ["node/chatgpt-webhook-clock", "server.mjs", "package-lock.json"],
  ])("scaffolds %s without local credentials or generated files", async (template, entry, lock) => {
    // Keep this test runnable with a standalone CLI checkout and no network.
    const source = join(checkout, template);
    const target = join(directory, "clock");
    await mkdir(join(source, "src"), { recursive: true });
    const manifest = template === "python/events" ? "pyproject.toml" : "package.json";
    await writeFile(join(source, manifest), manifest === "package.json" ? "{}" : "[project]");
    await writeFile(join(source, "template.config.json"), JSON.stringify({ description: "Clock" }));
    await writeFile(join(source, "src", entry), "clock");
    await writeFile(join(source, lock), "lock");
    await writeFile(join(source, ".env.example"), "TICK_MS=5000");
    for (const name of [".env", ".env.local", ".env.production", ".npmrc", ".pypirc"]) {
      await writeFile(join(source, name), "private");
    }
    for (const name of [".mcpize", ".venv", "node_modules", "dist", "build"]) {
      await mkdir(join(source, name));
      await writeFile(join(source, name, "local"), "private");
    }
    if (process.platform !== "win32") {
      await symlink(join(source, ".env"), join(source, "src", "local"));
    }

    expect(await fetchTemplatesList()).toEqual([{ name: template, description: "Clock" }]);
    await initCommand("clock", { template, dir: target, git: false, install: false });
    expect((await readdir(target)).sort()).toEqual([".env.example", lock, manifest, "src"].sort());
    expect(await readdir(join(target, "src"))).toEqual([entry]);
    expect(await readFile(join(target, "src", entry), "utf8")).toBe("clock");
  });
});
