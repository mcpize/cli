import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyJsonEdit, readConfigText, type ApplyJsonEditInput } from "../file-writer.js";
import { InstallError } from "../types.js";

const NOW = new Date("2026-12-03T10:15:00.123Z");
const ENTRY = { url: "https://github-mcp.mcpize.run" };
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const posixIt = process.platform === "win32" ? it.skip : it;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mcpize-install-fw-"));
});

afterEach(async () => {
  await chmod(dir, 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

function input(p: string, over: Partial<ApplyJsonEditInput> = {}): ApplyJsonEditInput {
  return {
    path: p,
    displayPath: "~/.cursor/mcp.json",
    serversKey: "mcpServers",
    name: "github-mcp",
    entry: ENTRY,
    plannedText: null,
    allowReplace: false,
    containsSecret: false,
    clientLabel: "Cursor",
    platform: process.platform,
    now: () => NOW,
    ...over,
  };
}

async function mode(p: string): Promise<number> {
  return (await stat(p)).mode & 0o777;
}

async function leftovers(d: string): Promise<string[]> {
  return (await readdir(d)).filter((n) => n.endsWith(".tmp"));
}

describe("readConfigText", () => {
  it("returns null for a missing file and text otherwise", async () => {
    expect(await readConfigText(path.join(dir, "nope.json"), "x")).toBeNull();
    await writeFile(path.join(dir, "a.json"), "{}");
    expect(await readConfigText(path.join(dir, "a.json"), "x")).toBe("{}");
  });

  it("any other read error is CONFIG_UNREADABLE", async () => {
    await expect(readConfigText(dir, "~/dir")).rejects.toMatchObject({ code: "CONFIG_UNREADABLE", exitCode: 8 });
  });
});

describe("applyJsonEdit", () => {
  posixIt("creates the file 0600 and its directory 0700, with CLIENT_DIR_CREATED", async () => {
    const p = path.join(dir, ".cursor", "mcp.json");
    const res = await applyJsonEdit(input(p));
    expect(res.action).toBe("create_file");
    expect(res.backupPath).toBeNull();
    expect(res.warnings.map((w) => w.code)).toEqual(["CLIENT_DIR_CREATED"]);
    expect(JSON.parse(await readFile(p, "utf-8"))).toEqual({ mcpServers: { "github-mcp": ENTRY } });
    expect(await mode(p)).toBe(0o600);
    expect(await mode(path.dirname(p))).toBe(0o700);
    expect(await leftovers(path.dirname(p))).toEqual([]);
  });

  posixIt("backs up the planned text 0600 before editing, keeps comments and the file mode", async () => {
    const p = path.join(dir, "mcp.json");
    const original = '{\n  // mine\n  "mcpServers": {\n    "other": { "command": "x" } // note\n  }\n}\n';
    await writeFile(p, original, { mode: 0o644 });
    await chmod(p, 0o644);
    const res = await applyJsonEdit(input(p, { plannedText: original }));
    expect(res.action).toBe("add_entry");
    expect(res.backupPath).toBe(`${p}.mcpize-backup-20261203T101500123Z`);
    expect(await readFile(res.backupPath as string, "utf-8")).toBe(original);
    expect(await mode(res.backupPath as string)).toBe(0o600);
    const text = await readFile(p, "utf-8");
    expect(text).toContain("// mine");
    // The sibling keeps its text and trailing comment; only a separating comma is added.
    expect(text).toContain('"other": { "command": "x" }, // note');
    expect(await mode(p)).toBe(0o644);
    expect(res.warnings).toEqual([]);
  });

  posixIt("tightens a group/world-readable file to 0600 when writing a secret", async () => {
    const p = path.join(dir, "mcp.json");
    await writeFile(p, "{}\n");
    await chmod(p, 0o644);
    const res = await applyJsonEdit(
      input(p, {
        plannedText: "{}\n",
        containsSecret: true,
        entry: { url: ENTRY.url, headers: { Authorization: "Bearer sk_x" } },
      }),
    );
    expect(await mode(p)).toBe(0o600);
    expect(res.warnings.map((w) => w.code)).toContain("MODE_TIGHTENED");
  });

  it("an identical entry is a noop: no backup, no write", async () => {
    const p = path.join(dir, "mcp.json");
    const text = JSON.stringify({ mcpServers: { "github-mcp": ENTRY } });
    await writeFile(p, text);
    const res = await applyJsonEdit(input(p, { plannedText: text }));
    expect(res.action).toBe("noop");
    expect(await readdir(dir)).toEqual(["mcp.json"]);
  });

  it("re-plans once when the file changed since planning, keeping the new content", async () => {
    const p = path.join(dir, "mcp.json");
    const onDisk = JSON.stringify({ mcpServers: { added: { url: "https://a.example" } } });
    await writeFile(p, onDisk);
    const res = await applyJsonEdit(input(p, { plannedText: "{}" }));
    expect(res.action).toBe("add_entry");
    const parsed = JSON.parse(await readFile(p, "utf-8"));
    expect(Object.keys(parsed.mcpServers)).toEqual(["added", "github-mcp"]);
    expect(await readFile(res.backupPath as string, "utf-8")).toBe(onDisk);
  });

  it("refuses when the re-plan would replace an entry the caller didn't accept", async () => {
    const p = path.join(dir, "mcp.json");
    const onDisk = JSON.stringify({ mcpServers: { "github-mcp": { url: "https://someone-else.example" } } });
    await writeFile(p, onDisk);
    await expect(applyJsonEdit(input(p, { plannedText: "{}" }))).rejects.toMatchObject({
      code: "CONFIG_CHANGED_DURING_INSTALL",
      exitCode: 8,
    });
    expect(await readFile(p, "utf-8")).toBe(onDisk);
  });

  it("replaces an entry wholesale when allowed (no stale fields)", async () => {
    const p = path.join(dir, "mcp.json");
    const text = JSON.stringify({ mcpServers: { "github-mcp": { command: "npx", args: ["x"], url: "https://old" } } }, null, 2);
    await writeFile(p, text);
    const res = await applyJsonEdit(input(p, { plannedText: text, allowReplace: true }));
    expect(res.action).toBe("replace_entry");
    expect(JSON.parse(await readFile(p, "utf-8")).mcpServers["github-mcp"]).toEqual(ENTRY);
  });

  it("refuses invalid JSON and leaves the file untouched", async () => {
    const p = path.join(dir, "mcp.json");
    const bad = '{"mcpServers": {"a": }';
    await writeFile(p, bad);
    await expect(applyJsonEdit(input(p, { plannedText: bad }))).rejects.toMatchObject({ code: "CONFIG_UNREADABLE" });
    expect(await readFile(p, "utf-8")).toBe(bad);
    expect(await readdir(dir)).toEqual(["mcp.json"]);
  });

  posixIt("follows a symlink: the link stays a link, the target is updated, secret warning", async () => {
    const real = path.join(dir, "dotfiles", "mcp.json");
    await mkdir(path.dirname(real));
    await writeFile(real, "{}\n");
    const link = path.join(dir, "mcp.json");
    await symlink(real, link);
    const res = await applyJsonEdit(
      input(link, {
        plannedText: "{}\n",
        containsSecret: true,
        entry: { url: ENTRY.url, headers: { Authorization: "Bearer sk_x" } },
      }),
    );
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(real, "utf-8")).mcpServers["github-mcp"].url).toBe(ENTRY.url);
    expect(res.warnings.map((w) => w.code)).toContain("SECRET_IN_SYMLINK_TARGET");
    // The backup sits next to the link, not in the dotfiles directory.
    expect(path.dirname(res.backupPath as string)).toBe(dir);
    expect(await readdir(path.dirname(real))).toEqual(["mcp.json"]);
  });

  it("no symlink warning for a plain file without a secret", async () => {
    const p = path.join(dir, "mcp.json");
    const res = await applyJsonEdit(input(p));
    expect(res.warnings.map((w) => w.code)).not.toContain("SECRET_IN_SYMLINK_TARGET");
  });

  it("an existing backup name gets a -1 suffix (O_EXCL), never overwritten", async () => {
    const p = path.join(dir, "mcp.json");
    await writeFile(p, "{}");
    const taken = `${p}.mcpize-backup-20261203T101500123Z`;
    await writeFile(taken, "older");
    const res = await applyJsonEdit(input(p, { plannedText: "{}" }));
    expect(res.backupPath).toBe(`${taken}-1`);
    expect(await readFile(taken, "utf-8")).toBe("older");
  });

  it("keeps only the newest 5 backups", async () => {
    const p = path.join(dir, "mcp.json");
    await writeFile(p, "{}");
    for (let i = 1; i <= 6; i++) {
      await writeFile(`${p}.mcpize-backup-2026010${i}T000000000Z`, "old");
    }
    await applyJsonEdit(input(p, { plannedText: "{}" }));
    const backups = (await readdir(dir)).filter((n) => n.includes(".mcpize-backup-")).sort();
    expect(backups).toHaveLength(5);
    expect(backups[backups.length - 1]).toBe("mcp.json.mcpize-backup-20261203T101500123Z");
    expect(backups[0]).toBe("mcp.json.mcpize-backup-20260103T000000000Z");
  });

  posixIt("a read-only directory is CONFIG_WRITE_FAILED (exit 8) and the file is untouched", async () => {
    if (isRoot) return; // root ignores directory permissions
    const sub = path.join(dir, "ro");
    await mkdir(sub);
    const p = path.join(sub, "mcp.json");
    await writeFile(p, "{}");
    await chmod(sub, 0o500);
    try {
      await applyJsonEdit(input(p, { plannedText: "{}" }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InstallError);
      expect((e as InstallError).code).toBe("CONFIG_WRITE_FAILED");
      expect((e as InstallError).exitCode).toBe(8);
    } finally {
      await chmod(sub, 0o700);
    }
    expect(await readFile(p, "utf-8")).toBe("{}");
    expect(await leftovers(sub)).toEqual([]);
  });
});

describe("applyJsonEdit under concurrency and edge cases (review fixes)", () => {
  it("parallel installs of different names all land in the file (lock)", async () => {
    const p = path.join(dir, "mcp.json");
    await writeFile(p, "{}\n");
    const names = Array.from({ length: 8 }, (_, i) => `n${i + 1}`);
    const results = await Promise.all(
      names.map((name) =>
        applyJsonEdit(
          input(p, {
            name,
            entry: { url: `https://${name}.mcpize.run` },
            plannedText: "{}\n",
            now: () => new Date(),
          }),
        ),
      ),
    );
    expect(results.every((r) => r.action === "add_entry")).toBe(true);
    const servers = JSON.parse(await readFile(p, "utf-8")).mcpServers;
    expect(Object.keys(servers).sort()).toEqual(names);
    expect((await readdir(dir)).filter((n) => n.endsWith(".mcpize-lock"))).toEqual([]);
  });

  it("a stale lock from a crashed run is taken over", async () => {
    const p = path.join(dir, "mcp.json");
    await writeFile(p, "{}\n");
    const lock = `${p}.mcpize-lock`;
    await writeFile(lock, "crashed");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const res = await applyJsonEdit(input(p, { plannedText: "{}\n" }));
    expect(res.action).toBe("add_entry");
    expect(await readdir(dir)).not.toContain("mcp.json.mcpize-lock");
  });

  it("a live lock held by another run times out with exit 8 and writes nothing", async () => {
    const p = path.join(dir, "mcp.json");
    await writeFile(p, "{}\n");
    await writeFile(`${p}.mcpize-lock`, "other-run");
    await expect(
      applyJsonEdit(input(p, { plannedText: "{}\n", lockWaitMs: 100, lockStaleMs: 60_000 })),
    ).rejects.toMatchObject({ code: "CONFIG_CHANGED_DURING_INSTALL", exitCode: 8 });
    expect(await readFile(p, "utf-8")).toBe("{}\n");
    // Someone else's lock is never removed.
    expect(await readFile(`${p}.mcpize-lock`, "utf-8")).toBe("other-run");
  });

  it("same-millisecond backups never delete the one just written", async () => {
    const p = path.join(dir, "mcp.json");
    await writeFile(p, "{}\n");
    const counts: number[] = [];
    for (let i = 0; i < 8; i++) {
      const text = await readFile(p, "utf-8");
      const res = await applyJsonEdit(
        input(p, { name: `s${i}`, entry: { url: `https://s${i}.mcpize.run` }, plannedText: text }),
      );
      // The reported backup exists and holds the state before this run.
      const backup = JSON.parse(await readFile(res.backupPath as string, "utf-8"));
      counts.push(Object.keys(backup.mcpServers ?? {}).length);
    }
    expect(counts).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    const left = (await readdir(dir)).filter((n) => n.includes(".mcpize-backup-"));
    const kept = await Promise.all(
      left.map(async (n) => Object.keys(JSON.parse(await readFile(path.join(dir, n), "utf-8")).mcpServers ?? {}).length),
    );
    expect(kept.sort()).toEqual([3, 4, 5, 6, 7]);
  });

  posixIt("a read-only config is refused with exit 8 and left as it was", async () => {
    const p = path.join(dir, "mcp.json");
    await writeFile(p, "{}\n");
    await chmod(p, 0o444);
    await expect(applyJsonEdit(input(p, { plannedText: "{}\n" }))).rejects.toMatchObject({
      code: "CONFIG_WRITE_FAILED",
      exitCode: 8,
    });
    expect(await readFile(p, "utf-8")).toBe("{}\n");
    expect(await mode(p)).toBe(0o444);
    expect((await readdir(dir)).filter((n) => n.includes(".mcpize-backup-"))).toEqual([]);
  });

  posixIt("a secret written through a linked folder below home warns (critique M4)", async () => {
    const home = path.join(dir, "home");
    const dotfiles = path.join(dir, "dotfiles", "cursor");
    await mkdir(home);
    await mkdir(dotfiles, { recursive: true });
    await writeFile(path.join(dotfiles, "mcp.json"), "{}\n");
    await symlink(dotfiles, path.join(home, ".cursor"));
    const p = path.join(home, ".cursor", "mcp.json");
    const res = await applyJsonEdit(
      input(p, {
        plannedText: "{}\n",
        containsSecret: true,
        homedir: home,
        entry: { url: ENTRY.url, headers: { Authorization: "Bearer sk_x" } },
      }),
    );
    const warning = res.warnings.find((w) => w.code === "SECRET_IN_SYMLINK_TARGET");
    expect(warning?.message).toContain(await realpath(path.join(dotfiles, "mcp.json")));
  });

  posixIt("no link warning when only the home directory itself resolves elsewhere", async () => {
    // tmpdir() is under a symlink on macOS (/var -> /private/var); home is not linked below itself.
    const home = path.join(dir, "home");
    await mkdir(path.join(home, ".cursor"), { recursive: true });
    const p = path.join(home, ".cursor", "mcp.json");
    const res = await applyJsonEdit(
      input(p, {
        containsSecret: true,
        homedir: home,
        entry: { url: ENTRY.url, headers: { Authorization: "Bearer sk_x" } },
      }),
    );
    expect(res.warnings.map((w) => w.code)).not.toContain("SECRET_IN_SYMLINK_TARGET");
  });
});
