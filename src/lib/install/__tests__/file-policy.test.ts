import { describe, it, expect } from "vitest";
import {
  backupPathFor,
  backupsToPrune,
  backupTimestamp,
  decideFileMode,
  isWslProcVersion,
  mapWriteError,
  nextBackupAttempt,
  readOnlyRefusal,
  symlinkSecretWarning,
} from "../file-policy.js";

const NOW = new Date("2026-12-03T10:15:00.123Z");

describe("backups (critique M3)", () => {
  it("millisecond timestamp and collision suffix", () => {
    expect(backupTimestamp(NOW)).toBe("20261203T101500123Z");
    expect(backupPathFor("/h/.cursor/mcp.json", NOW)).toBe("/h/.cursor/mcp.json.mcpize-backup-20261203T101500123Z");
    expect(backupPathFor("/h/.cursor/mcp.json", NOW, 2)).toBe(
      "/h/.cursor/mcp.json.mcpize-backup-20261203T101500123Z-2",
    );
  });

  it("keeps the newest 5 of ours and ignores other files", () => {
    const names = [
      "mcp.json",
      "other.json.mcpize-backup-20260101T000000000Z",
      "mcp.json.mcpize-backup-20261203T101500123Z-1",
      "mcp.json.mcpize-backup-20261203T101500123Z",
      "mcp.json.mcpize-backup-20261201T000000000Z",
      "mcp.json.mcpize-backup-20261202T000000000Z",
      "mcp.json.mcpize-backup-20261130T000000000Z",
      "mcp.json.mcpize-backup-20261129T000000000Z",
      "mcp.json.mcpize-backup-garbage",
    ];
    // Six of ours: the oldest one goes.
    expect(backupsToPrune(names, "mcp.json")).toEqual(["mcp.json.mcpize-backup-20261129T000000000Z"]);
    expect(backupsToPrune(names, "mcp.json", 3)).toEqual([
      "mcp.json.mcpize-backup-20261129T000000000Z",
      "mcp.json.mcpize-backup-20261130T000000000Z",
      "mcp.json.mcpize-backup-20261201T000000000Z",
    ]);
    expect(backupsToPrune(names.slice(0, 3), "mcp.json")).toEqual([]);
  });

  it("never prunes the protected (just written) backup", () => {
    const names = [0, 1, 2, 3, 4, 5].map((n) => `mcp.json.mcpize-backup-20261203T101500123Z${n ? `-${n}` : ""}`);
    expect(backupsToPrune(names, "mcp.json", 5, names[0])).toEqual([names[1]]);
  });

  it("the next suffix grows past every backup with the same timestamp", () => {
    expect(nextBackupAttempt([], "mcp.json", NOW)).toBe(0);
    expect(nextBackupAttempt(["mcp.json.mcpize-backup-20261203T101500123Z"], "mcp.json", NOW)).toBe(1);
    // The base name was pruned but -3 survives: never reuse a lower suffix.
    expect(nextBackupAttempt(["mcp.json.mcpize-backup-20261203T101500123Z-3"], "mcp.json", NOW)).toBe(4);
    expect(nextBackupAttempt(["mcp.json.mcpize-backup-20261202T000000000Z-7"], "mcp.json", NOW)).toBe(0);
  });

  it("read-only configs are refused, except on Windows", () => {
    expect(readOnlyRefusal(0o100444, "darwin", "~/.cursor/mcp.json")).toMatchObject({ code: "CONFIG_WRITE_FAILED", exitCode: 8 });
    expect(readOnlyRefusal(0o100644, "darwin", "x")).toBeNull();
    expect(readOnlyRefusal(null, "linux", "x")).toBeNull();
    expect(readOnlyRefusal(0o100444, "win32", "x")).toBeNull();
  });
});

describe("decideFileMode", () => {
  const base = { platform: "darwin" as const, displayPath: "~/.cursor/mcp.json" };

  it("new file is 0600", () => {
    expect(decideFileMode({ ...base, existingMode: null, containsSecret: false })).toEqual({ mode: 0o600, warning: null });
  });

  it("0644 plus a secret is tightened with a warning", () => {
    const d = decideFileMode({ ...base, existingMode: 0o100644, containsSecret: true });
    expect(d.mode).toBe(0o600);
    expect(d.warning?.code).toBe("MODE_TIGHTENED");
  });

  it("0644 without a secret is kept", () => {
    expect(decideFileMode({ ...base, existingMode: 0o100644, containsSecret: false })).toEqual({
      mode: 0o644,
      warning: null,
    });
  });

  it("Windows skips mode logic", () => {
    expect(
      decideFileMode({ ...base, platform: "win32", existingMode: 0o100666, containsSecret: true }),
    ).toEqual({ mode: null, warning: null });
  });
});

describe("misc", () => {
  it("symlink + secret warns (critique M4)", () => {
    expect(symlinkSecretWarning("/h/a", "/h/dotfiles/a", true)?.code).toBe("SECRET_IN_SYMLINK_TARGET");
    expect(symlinkSecretWarning("/h/a", "/h/dotfiles/a", false)).toBeNull();
    expect(symlinkSecretWarning("/h/a", "/h/a", true)).toBeNull();
  });

  it("WSL detection", () => {
    expect(isWslProcVersion("Linux version 5.15.0-microsoft-standard-WSL2")).toBe(true);
    expect(isWslProcVersion("Linux version 6.1.0")).toBe(false);
    expect(isWslProcVersion(null)).toBe(false);
  });

  it("maps EPERM/EBUSY/EACCES to exit 8", () => {
    for (const code of ["EPERM", "EBUSY", "EACCES"]) {
      const err = mapWriteError(code, "Cursor", "~/.cursor/mcp.json");
      expect(err?.code).toBe("CONFIG_WRITE_FAILED");
      expect(err?.exitCode).toBe(8);
      expect(err?.message).toContain("Close Cursor and retry");
    }
    expect(mapWriteError("ENOSPC", "Cursor", "x")).toBeNull();
  });
});
