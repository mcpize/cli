/**
 * Pure decisions for the file writer (DESIGN §8, critique M3, M4, M6). The
 * effectful writer (temp file, fsync, rename, O_EXCL backup) lives in the
 * command layer and calls these.
 */

import { InstallError, type InstallWarning } from "./types.js";

export const BACKUP_INFIX = ".mcpize-backup-";
export const BACKUPS_TO_KEEP = 5;
export const NEW_FILE_MODE = 0o600;
export const NEW_DIR_MODE = 0o700;
export const BACKUP_MODE = 0o600;

/** Lock file next to the config, held while mcpize edits it (one mcpize at a time). */
export const LOCK_SUFFIX = ".mcpize-lock";
/** A lock older than this is left over from a crashed run and may be taken over. */
export const LOCK_STALE_MS = 5_000;
/** How long to wait for another mcpize run to release the lock. */
export const LOCK_WAIT_MS = 10_000;

/** YYYYMMDDTHHMMSSmmmZ (UTC, millisecond resolution, sortable). */
export function backupTimestamp(now: Date): string {
  const iso = now.toISOString(); // 2026-12-03T10:15:00.123Z
  return iso.replace(/[-:]/g, "").replace(".", "");
}

/**
 * `<path>.mcpize-backup-<timestamp>`; `attempt > 0` appends `-<attempt>` for an
 * O_EXCL collision (EEXIST).
 */
export function backupPathFor(configPath: string, now: Date, attempt = 0): string {
  const base = `${configPath}${BACKUP_INFIX}${backupTimestamp(now)}`;
  return attempt > 0 ? `${base}-${attempt}` : base;
}

const BACKUP_SUFFIX_RE = /^\d{8}T\d{9}Z(-\d+)?$/;

function ourBackups(fileNames: readonly string[], configBaseName: string): string[] {
  const prefix = `${configBaseName}${BACKUP_INFIX}`;
  return fileNames.filter((n) => n.startsWith(prefix) && BACKUP_SUFFIX_RE.test(n.slice(prefix.length)));
}

/**
 * First collision suffix to try for a backup taken at `now`: 0 when no backup
 * with that timestamp exists, else one past the highest suffix seen. Names
 * then sort in creation order even after pruning freed a lower suffix.
 */
export function nextBackupAttempt(
  fileNames: readonly string[],
  configBaseName: string,
  now: Date,
): number {
  const ts = backupTimestamp(now);
  let next = 0;
  for (const name of ourBackups(fileNames, configBaseName)) {
    const parsed = parseBackupName(name);
    if (parsed.ts === ts) next = Math.max(next, parsed.n + 1);
  }
  return next;
}

/**
 * Given the file names in the config's directory, return the backups of
 * `configBaseName` to delete so only the newest `keep` remain. `protect` (the
 * backup this run just wrote) is never returned.
 */
export function backupsToPrune(
  fileNames: readonly string[],
  configBaseName: string,
  keep = BACKUPS_TO_KEEP,
  protect?: string,
): string[] {
  const ours = ourBackups(fileNames, configBaseName).sort(compareBackupNames);
  const excess = Math.max(0, ours.length - keep);
  return ours.filter((n) => n !== protect).slice(0, excess);
}

function parseBackupName(n: string): { ts: string; n: number } {
  const m = /(\d{8}T\d{9}Z)(?:-(\d+))?$/.exec(n);
  return { ts: m?.[1] ?? "", n: m?.[2] ? Number(m[2]) : 0 };
}

/** Oldest first; "-N" suffixes sort after the base name of the same timestamp. */
function compareBackupNames(a: string, b: string): number {
  const pa = parseBackupName(a);
  const pb = parseBackupName(b);
  if (pa.ts !== pb.ts) return pa.ts < pb.ts ? -1 : 1;
  return pa.n - pb.n;
}

export interface ModeDecision {
  /** Mode to write with; null means "leave the OS default / keep" (Windows). */
  mode: number | null;
  warning: InstallWarning | null;
}

/**
 * New file: 0600. Existing file: keep its mode, but tighten group/other bits
 * to 0600 when we write a secret. Windows: no mode logic at all (critique M6).
 */
export function decideFileMode(input: {
  existingMode: number | null;
  containsSecret: boolean;
  platform: NodeJS.Platform;
  displayPath: string;
}): ModeDecision {
  if (input.platform === "win32") return { mode: null, warning: null };
  if (input.existingMode === null) return { mode: NEW_FILE_MODE, warning: null };
  const perm = input.existingMode & 0o777;
  if (input.containsSecret && (perm & 0o077) !== 0) {
    return {
      mode: NEW_FILE_MODE,
      warning: {
        code: "MODE_TIGHTENED",
        message: `Tightened ${input.displayPath} to owner-only (600) because it now holds a secret.`,
      },
    };
  }
  return { mode: perm, warning: null };
}

/**
 * Critique M4: a secret written through a symlink may land in a dotfiles repo.
 * `via` says whether the config file itself is a link or one of its folders is.
 */
export function symlinkSecretWarning(
  configPath: string,
  realPath: string,
  containsSecret: boolean,
  via: "file" | "dir" = "file",
): InstallWarning | null {
  if (!containsSecret || realPath === configPath) return null;
  return {
    code: "SECRET_IN_SYMLINK_TARGET",
    message:
      via === "dir"
        ? `${configPath} is inside a linked folder and is really ${realPath}. The secret and the backups were written there; keep them out of version control.`
        : `${configPath} is a link to ${realPath}. The secret was written there; keep it out of version control.`,
  };
}

/**
 * A config the user made read-only (no owner write bit) is never replaced
 * behind their back. Windows has no POSIX mode bits to go by.
 */
export function readOnlyRefusal(
  existingMode: number | null,
  platform: NodeJS.Platform,
  displayPath: string,
): InstallError | null {
  if (platform === "win32" || existingMode === null) return null;
  if ((existingMode & 0o200) !== 0) return null;
  return new InstallError(
    "CONFIG_WRITE_FAILED",
    `${displayPath} is read-only. Make it writable (chmod u+w ${displayPath}) and run this again. Nothing was written.`,
    { path: displayPath, errno: "READ_ONLY" },
  );
}

/** /proc/version contains "microsoft" under WSL (critique M6). */
export function isWslProcVersion(procVersion: string | null): boolean {
  return procVersion !== null && /microsoft/i.test(procVersion);
}

export function wslWarning(clientLabel: string): InstallWarning {
  return {
    code: "WSL_WINDOWS_CLIENT",
    message: `You're in WSL. This wrote the Linux-side config; ${clientLabel} running on Windows reads the one under %USERPROFILE%.`,
  };
}

/** Map a write/rename failure to exit 8 (critique M6). Returns null for codes we don't map. */
export function mapWriteError(
  errorCode: string | undefined,
  clientLabel: string,
  displayPath: string,
): InstallError | null {
  if (errorCode === "EPERM" || errorCode === "EBUSY" || errorCode === "EACCES") {
    return new InstallError(
      "CONFIG_WRITE_FAILED",
      `Couldn't write ${displayPath} (${errorCode}). Close ${clientLabel} and retry; nothing was written.`,
      { path: displayPath, errno: errorCode },
    );
  }
  return null;
}
