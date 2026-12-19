import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { list } from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTarball } from "../tarball.js";

describe("deploy and analyze archives", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "mcpize-tar-"));
    await mkdir(join(cwd, "nested"));
  });
  afterEach(async () => {
    await rm(cwd, { force: true, recursive: true });
  });

  async function archive() {
    const data = await createTarball({ cwd });
    const file = join(cwd, "test.tar.gz");
    await writeFile(file, data);
    const entries: string[] = [];
    await list({ file, onReadEntry: (entry) => entries.push(entry.path) });
    return entries.sort();
  }

  it("omits local environments at any depth but preserves examples and unrelated files", async () => {
    for (const dir of ["", "nested"]) {
      for (const f of [".env", ".env.local", ".env.production", ".env.example.local", ".env.example", "file.ts"]) {
        await writeFile(join(cwd, dir, f), "synthetic");
      }
    }
    if (process.platform !== "win32") {
      await symlink(join(cwd, ".env.production"), join(cwd, "config"));
    }
    expect(await archive()).toEqual([".env.example", "file.ts", "nested/.env.example", "nested/file.ts"]);
  });

  it("keeps .mcpizeignore exclusions and prevents negations from exposing secrets", async () => {
    await writeFile(join(cwd, ".mcpizeignore"), ".env.example\nnested/\n!.env.local\n*.tmp\n");
    for (const name of [".env.example", "nested/file.ts", ".env.local", "my.tmp", "index.js"]) {
      await writeFile(join(cwd, name), "synthetic");
    }
    expect(await archive()).toEqual([".mcpizeignore", "index.js"]);
  });
});
