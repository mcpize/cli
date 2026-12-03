/**
 * Effectful side of the safe JSON writer (DESIGN §8, critique M3, M4, M6).
 *
 * Hand-rolled per SCOPE-V1 (no write-file-atomic): resolve symlinks first,
 * take a lock file so parallel mcpize runs edit the config one at a time,
 * re-read and re-plan once if the file moved under us, write a backup from the
 * in-memory text with O_EXCL and 0600, keep the newest 5 backups, write a temp
 * file in the same directory with the final mode, fsync, rename, then re-read
 * and verify. The pure decisions live in json-config.ts and file-policy.ts.
 */

import { randomBytes } from "node:crypto";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import {
  BACKUP_MODE,
  LOCK_STALE_MS,
  LOCK_SUFFIX,
  LOCK_WAIT_MS,
  NEW_DIR_MODE,
  backupPathFor,
  backupsToPrune,
  decideFileMode,
  mapWriteError,
  nextBackupAttempt,
  readOnlyRefusal,
  symlinkSecretWarning,
} from "./file-policy.js";
import { planJsonEdit, type JsonEditAction, type JsonEditPlan } from "./json-config.js";
import { InstallError, type InstallWarning, type JsonObject } from "./types.js";

export interface ApplyJsonEditInput {
  /** Config path as the client knows it (may be a symlink). */
  path: string;
  /** Path shown to the user (for example with ~). */
  displayPath: string;
  serversKey: string;
  name: string;
  entry: JsonObject;
  /** Text the caller planned against (null: file didn't exist). */
  plannedText: string | null;
  /** The caller accepted replacing an existing entry with different settings. */
  allowReplace: boolean;
  /** The entry holds a secret (API key or publisher header values). */
  containsSecret: boolean;
  clientLabel: string;
  platform: NodeJS.Platform;
  now: () => Date;
  /** Home directory: a linked folder between it and the config counts as a symlink (critique M4). */
  homedir?: string;
  /** Lock timing; tests shorten these. */
  lockWaitMs?: number;
  lockStaleMs?: number;
}

export interface ApplyJsonEditResult {
  action: JsonEditAction;
  /** The file actually written (symlinks resolved). */
  writtenPath: string;
  backupPath: string | null;
  warnings: InstallWarning[];
}

const MAX_BACKUP_ATTEMPTS = 50;
const WIN_RENAME_RETRIES = 3;
const WIN_RENAME_DELAY_MS = 100;
const LOCK_POLL_MIN_MS = 20;
const LOCK_POLL_JITTER_MS = 40;

function errnoOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** True when the path exists (any type). */
export async function pathExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch (error) {
    if (errnoOf(error) === "ENOENT" || errnoOf(error) === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * Read a config file. null on ENOENT; any other failure (EACCES, EISDIR...) is
 * CONFIG_UNREADABLE, and nothing is written.
 */
export async function readConfigText(p: string, displayPath: string): Promise<string | null> {
  try {
    return await readFile(p, "utf-8");
  } catch (error) {
    const code = errnoOf(error);
    if (code === "ENOENT") return null;
    throw new InstallError(
      "CONFIG_UNREADABLE",
      `Can't read ${displayPath} (${code ?? "unknown error"}). Nothing was changed.`,
      { path: displayPath, errno: code ?? null },
    );
  }
}

/**
 * Resolve the file to write. A symlink is followed (so a dotfiles link stays a
 * link); a dangling symlink resolves to its target.
 */
async function resolveTarget(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
  }
  try {
    const st = await lstat(p);
    if (st.isSymbolicLink()) {
      const link = await readlink(p);
      return path.resolve(path.dirname(p), link);
    }
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
  }
  // Missing file: resolve the parent if it exists so the temp file lands next to the real target.
  try {
    return path.join(await realpath(path.dirname(p)), path.basename(p));
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
    return p;
  }
}

async function readOrNull(p: string): Promise<string | null> {
  try {
    return await readFile(p, "utf-8");
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return null;
    throw error;
  }
}

function changedDuringInstall(displayPath: string, backupPath: string | null): InstallError {
  const message = backupPath
    ? `${displayPath} changed while installing. Check it, then run this again. Backup: ${backupPath}`
    : `${displayPath} changed while installing. Nothing was written.`;
  return new InstallError("CONFIG_CHANGED_DURING_INSTALL", message, {
    path: displayPath,
    backup_path: backupPath,
  });
}

function writeFailure(error: unknown, input: ApplyJsonEditInput): InstallError {
  if (error instanceof InstallError) return error;
  const code = errnoOf(error);
  const mapped = mapWriteError(code, input.clientLabel, input.displayPath);
  if (mapped) return mapped;
  return new InstallError(
    "CONFIG_WRITE_FAILED",
    `Couldn't write ${input.displayPath} (${code ?? "unknown error"}). Nothing was written.`,
    { path: input.displayPath, errno: code ?? null },
  );
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return []; // Only used to pick names and prune; O_EXCL still guards the write.
  }
}

/**
 * Backup from the in-memory text, created exclusively with 0600 (critique M3).
 * The suffix only ever grows for a given timestamp, so a name freed by pruning
 * is never reused for a newer backup.
 */
async function writeBackup(configPath: string, text: string, now: Date): Promise<string> {
  const first = nextBackupAttempt(await listDir(path.dirname(configPath)), path.basename(configPath), now);
  for (let attempt = first; attempt < first + MAX_BACKUP_ATTEMPTS; attempt++) {
    const backupPath = backupPathFor(configPath, now, attempt);
    let handle;
    try {
      handle = await open(backupPath, "wx", BACKUP_MODE);
    } catch (error) {
      if (errnoOf(error) === "EEXIST") continue;
      throw error;
    }
    try {
      await handle.writeFile(text, "utf-8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    // open() applies the umask; make sure the backup is owner-only regardless.
    await chmod(backupPath, BACKUP_MODE);
    return backupPath;
  }
  throw new InstallError("CONFIG_WRITE_FAILED", "Couldn't create a unique backup file. Nothing was written.");
}

/**
 * Keep only the newest BACKUPS_TO_KEEP backups, never the one this run just
 * wrote. Best effort: a failed prune never fails the install.
 */
async function pruneBackups(configPath: string, justWritten: string): Promise<void> {
  const dir = path.dirname(configPath);
  const names = await listDir(dir);
  for (const name of backupsToPrune(names, path.basename(configPath), undefined, path.basename(justWritten))) {
    try {
      await unlink(path.join(dir, name));
    } catch {
      // An old backup that can't be removed is left in place; the new one exists.
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(from: string, to: string, platform: NodeJS.Platform): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = errnoOf(error);
      const transient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (platform !== "win32" || !transient || attempt >= WIN_RENAME_RETRIES) throw error;
      await sleep(WIN_RENAME_DELAY_MS * (attempt + 1));
    }
  }
}

/** Temp file in the same directory, final mode, fsync, rename. Cleans up on failure. */
async function writeAtomic(
  target: string,
  text: string,
  mode: number | null,
  owner: { uid: number; gid: number } | null,
  platform: NodeJS.Platform,
): Promise<void> {
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.mcpize-${randomBytes(6).toString("hex")}.tmp`,
  );
  let created = false;
  try {
    const handle = await open(tmp, "wx", mode ?? 0o666);
    created = true;
    try {
      await handle.writeFile(text, "utf-8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (mode !== null) await chmod(tmp, mode);
    if (owner) {
      try {
        await chown(tmp, owner.uid, owner.gid);
      } catch {
        // Only attempted as root; keeping root ownership is the safe fallback.
      }
    }
    await renameWithRetry(tmp, target, platform);
    created = false;
  } finally {
    if (created) {
      try {
        await unlink(tmp);
      } catch {
        // The temp file may already be gone; nothing else to clean up.
      }
    }
  }
}

/**
 * Exclusive lock next to the config (O_EXCL), so two mcpize runs never
 * interleave read, backup, write and verify. The editor itself can't be locked
 * out; the re-read and verify below cover that. A lock older than `staleMs` is
 * left over from a crashed run and is taken over. Returns the release function.
 */
async function acquireLock(
  target: string,
  displayPath: string,
  waitMs: number,
  staleMs: number,
): Promise<() => Promise<void>> {
  const lockPath = `${target}${LOCK_SUFFIX}`;
  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(token, "utf-8");
      } finally {
        await handle.close();
      }
      return async () => {
        // Only remove our own lock (a stale-lock takeover may have replaced it).
        const held = await readFile(lockPath, "utf-8").catch(() => null);
        if (held === token) await unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      if (errnoOf(error) !== "EEXIST") throw error;
    }
    const age = await stat(lockPath).then(
      (st) => Date.now() - st.mtimeMs,
      (error: unknown) => {
        if (errnoOf(error) === "ENOENT") return null; // released meanwhile: retry now
        throw error;
      },
    );
    if (age === null) continue;
    if (age > staleMs) {
      await unlink(lockPath).catch((error: unknown) => {
        if (errnoOf(error) !== "ENOENT") throw error;
      });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new InstallError(
        "CONFIG_CHANGED_DURING_INSTALL",
        `Another mcpize install is editing ${displayPath}. Nothing was written; run this again.`,
        { path: displayPath, reason: "locked" },
      );
    }
    await sleep(LOCK_POLL_MIN_MS + Math.floor(Math.random() * LOCK_POLL_JITTER_MS));
  }
}

/**
 * True when the config is reached through a linked folder below the home
 * directory (stow-style ~/.cursor -> ~/dotfiles/cursor). Comparing against the
 * resolved home keeps macOS /tmp -> /private/tmp from counting.
 */
async function isUnderLinkedDir(configPath: string, target: string, home: string | undefined): Promise<boolean> {
  if (!home) return false;
  const rel = path.relative(home, configPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  try {
    return target !== path.join(await realpath(home), rel);
  } catch {
    return false; // An unresolvable home can't tell us anything.
  }
}

/**
 * Apply `<serversKey>.<name> = entry` to a JSONC config safely. Re-reads the
 * file first and re-plans once if it changed since planning; refuses when the
 * re-plan would replace an entry the caller didn't agree to replace.
 */
export async function applyJsonEdit(input: ApplyJsonEditInput): Promise<ApplyJsonEditResult> {
  const warnings: InstallWarning[] = [];
  let target: string;
  let isLink = false;
  try {
    isLink = (await lstat(input.path).catch(() => null))?.isSymbolicLink() ?? false;
    target = await resolveTarget(input.path);
  } catch (error) {
    throw writeFailure(error, input);
  }

  const planFor = (text: string | null): JsonEditPlan => {
    const plan = planJsonEdit(text, input.serversKey, input.name, input.entry, {
      displayPath: input.displayPath,
    });
    if (plan.existing === "different" && !input.allowReplace) {
      throw changedDuringInstall(input.displayPath, null);
    }
    return plan;
  };

  // The lock lives next to the real file, so its folder must exist first.
  try {
    const dir = path.dirname(target);
    if (!(await pathExists(dir))) {
      await mkdir(dir, { recursive: true, mode: NEW_DIR_MODE });
      warnings.push({
        code: "CLIENT_DIR_CREATED",
        message: `${input.clientLabel} doesn't look installed; created ${path.dirname(input.displayPath)} anyway.`,
      });
    }
  } catch (error) {
    throw writeFailure(error, input);
  }

  let release: () => Promise<void>;
  try {
    release = await acquireLock(
      target,
      input.displayPath,
      input.lockWaitMs ?? LOCK_WAIT_MS,
      input.lockStaleMs ?? LOCK_STALE_MS,
    );
  } catch (error) {
    throw writeFailure(error, input);
  }
  try {
    return await editLocked(input, target, isLink, planFor, warnings);
  } finally {
    await release();
  }
}

async function editLocked(
  input: ApplyJsonEditInput,
  target: string,
  isLink: boolean,
  planFor: (text: string | null) => JsonEditPlan,
  warnings: InstallWarning[],
): Promise<ApplyJsonEditResult> {
  // Optimistic re-read: the editor (or a run that held the lock before us) may
  // have rewritten the config since the caller planned.
  let basis = input.plannedText;
  let plan = planFor(basis);
  for (let attempt = 0; ; attempt++) {
    let current: string | null;
    try {
      current = await readOrNull(target);
    } catch (error) {
      throw new InstallError(
        "CONFIG_UNREADABLE",
        `Can't read ${input.displayPath} (${errnoOf(error) ?? "unknown error"}). Nothing was changed.`,
        { path: input.displayPath, errno: errnoOf(error) ?? null },
      );
    }
    if (current === basis) break;
    if (attempt >= 1) throw changedDuringInstall(input.displayPath, null);
    basis = current;
    plan = planFor(basis);
  }

  if (plan.action === "noop" || plan.newText === undefined) {
    return { action: "noop", writtenPath: target, backupPath: null, warnings };
  }
  const newText = plan.newText;

  let backupPath: string | null = null;
  let existingStat: Awaited<ReturnType<typeof stat>> | null = null;
  try {
    if (basis !== null) {
      existingStat = await stat(target).catch((error: unknown) => {
        if (errnoOf(error) === "ENOENT") return null;
        throw error;
      });
    }
    const readOnly = readOnlyRefusal(existingStat ? existingStat.mode : null, input.platform, input.displayPath);
    if (readOnly) throw readOnly;

    if (basis !== null && basis.trim() !== "") {
      // Next to the path the client uses, so a dotfiles symlink target doesn't collect backups.
      backupPath = await writeBackup(input.path, basis, input.now());
      await pruneBackups(input.path, backupPath);
    }

    const modeDecision = decideFileMode({
      existingMode: existingStat ? existingStat.mode : null,
      containsSecret: input.containsSecret,
      platform: input.platform,
      displayPath: input.displayPath,
    });
    if (modeDecision.warning) warnings.push(modeDecision.warning);

    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const owner =
      existingStat && isRoot && input.platform !== "win32"
        ? { uid: existingStat.uid, gid: existingStat.gid }
        : null;

    await writeAtomic(target, newText, modeDecision.mode, owner, input.platform);
  } catch (error) {
    throw writeFailure(error, input);
  }

  // Verify: the file on disk is exactly what we planned.
  let written: string | null;
  try {
    written = await readOrNull(target);
  } catch {
    written = null;
  }
  if (written !== newText) throw changedDuringInstall(input.displayPath, backupPath);

  // Compare against the link itself: realpath also expands /tmp -> /private/tmp on macOS.
  // A linked folder below the home directory counts too (critique M4).
  const viaDir = !isLink && (await isUnderLinkedDir(input.path, target, input.homedir));
  const linkWarning = symlinkSecretWarning(
    input.path,
    isLink || viaDir ? target : input.path,
    input.containsSecret,
    viaDir ? "dir" : "file",
  );
  if (linkWarning) warnings.push(linkWarning);

  return { action: plan.action, writtenPath: target, backupPath, warnings };
}
