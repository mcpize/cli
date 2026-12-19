import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { extract } from "tar";
import { isLocalEnv } from "./local-files.js";

// GitHub repo for templates
const TEMPLATES_REPO = "mcpize/templates";

// Cache directory
const CACHE_DIR = path.join(os.homedir(), ".mcpize", "templates-cache");

// Retry config
const RETRY_CONFIG = {
  maxAttempts: 3,
  baseDelayMs: 1000,
};

export interface DownloadOptions {
  onProgress?: (downloaded: number, total: number | null) => void;
}

/**
 * Download with retry logic
 */
async function fetchWithRetry(
  url: string,
  options: {
    onProgress?: (downloaded: number, total: number | null) => void;
  } = {},
): Promise<Buffer> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < RETRY_CONFIG.maxAttempts; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "mcpize-cli",
        },
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const contentLength = response.headers.get("content-length");
      const total = contentLength ? parseInt(contentLength, 10) : null;

      // Read response with progress
      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error("No response body");
      }

      const chunks: Uint8Array[] = [];
      let downloaded = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        chunks.push(value);
        downloaded += value.length;

        if (options.onProgress) {
          options.onProgress(downloaded, total);
        }
      }

      // Combine chunks
      const buffer = Buffer.concat(chunks);
      return buffer;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      // Check if offline
      if (
        lastError.message.includes("ENOTFOUND") ||
        lastError.message.includes("ENETUNREACH") ||
        lastError.message.includes("fetch failed")
      ) {
        throw new Error(
          "Cannot connect to GitHub. Check your internet connection and try again.",
        );
      }

      // Retry with exponential backoff
      if (attempt < RETRY_CONFIG.maxAttempts - 1) {
        const delay = RETRY_CONFIG.baseDelayMs * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  throw lastError || new Error("Download failed");
}

/**
 * Read the catalog and copy the selected project from the very same GitHub snapshot.
 */
export async function withTemplates<T>(
  use: (root: string) => Promise<T>,
  options: DownloadOptions = {},
): Promise<T> {
  const local = getLocalTemplatesPath();
  if (local) return use(local);

  const tarballBuffer = await fetchWithRetry(
    `https://github.com/${TEMPLATES_REPO}/archive/refs/heads/main.tar.gz`,
    options,
  );
  // Create temp file for tarball
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpize-"));
  const tarPath = path.join(tempDir, "template.tar.gz");

  try {
    // Write buffer to temp file
    fs.writeFileSync(tarPath, tarballBuffer);

    // Extract tarball
    const extractDir = path.join(tempDir, "extracted");
    fs.mkdirSync(extractDir, { recursive: true });

    await extract({
      file: tarPath,
      cwd: extractDir,
    });

    // Find the extracted folder (GitHub adds repo-branch prefix)
    const entries = fs.readdirSync(extractDir);
    if (entries.length !== 1) {
      throw new Error("Unexpected tarball structure");
    }

    const repoRoot = path.join(extractDir, entries[0]);
    if (!fs.lstatSync(repoRoot).isDirectory()) throw new Error("Invalid templates archive");
    return await use(repoRoot);
  } finally {
    // Cleanup temp files
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// Entries never copied into a new project
const SKIP_ENTRIES = [
  ".git",
  ".mcpize",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".aws",
  "node_modules",
  "dist",
  "build",
  ".venv",
  "venv",
  "vendor",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
];

/**
 * Copy directory recursively
 */
function copyDirectory(src: string, dest: string): void {
  const entries = fs.readdirSync(src, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    // Keep sample settings. Never dereference a link to a local credential file.
    if (entry.isSymbolicLink() || isLocalEnv(entry.name) || SKIP_ENTRIES.includes(entry.name)) {
      continue;
    }

    if (entry.isDirectory()) {
      fs.mkdirSync(destPath);
      copyDirectory(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_EXCL);
    }
  }
}

/**
 * Get local templates path (for development fallback)
 *
 * MCPIZE_TEMPLATES_DIR points at a local checkout of mcpize/templates.
 * Otherwise a sibling checkout is used when the CLI runs from the monorepo
 * (cli/dist/lib or cli/src/lib -> ../../../templates).
 */
function getLocalTemplatesPath(): string | null {
  const envPath = process.env.MCPIZE_TEMPLATES_DIR;
  if (envPath) {
    const resolved = path.resolve(envPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`MCPIZE_TEMPLATES_DIR not found: ${resolved}`);
    }
    return resolved;
  }

  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const devPath = path.resolve(cliRoot, "../templates");

  // An installed CLI must never execute a post-init script from a sibling npm package.
  if (fs.existsSync(path.join(cliRoot, ".git")) &&
      fs.existsSync(path.join(devPath, "typescript/default/template.config.json"))) {
    return devPath;
  }

  return null;
}

export function copyTemplate(root: string, template: string, dest: string): void {
  if (!isTemplatePath(template)) throw new Error("Invalid or retired template");
  const [language] = template.split("/");
  const source = path.join(root, template);
  if (!fs.lstatSync(path.join(root, language), { throwIfNoEntry: false })?.isDirectory()
      || !fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory()
      || !fs.lstatSync(path.join(source, "template.config.json"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Template "${template}" not found in repository.`);
  }
  const existing = fs.existsSync(dest) ? fs.readdirSync(dest) : [];
  for (const name of existing) {
    // Fail before writing anything, including when a target is a symlink.
    if (name === ".git" || name === ".DS_Store") continue;
    if (/^readme(?:\.md)?$/i.test(name)
        && fs.lstatSync(path.join(dest, name)).isFile()
        && !fs.existsSync(path.join(source, name))) continue;
    throw new Error(`Directory contains "${name}". Choose an empty directory or use mcpize analyze for an existing server.`);
  }
  fs.mkdirSync(dest, { recursive: true });
  const from = fs.realpathSync(source);
  const to = fs.realpathSync(dest);
  if (to === from || to.startsWith(from + path.sep)) {
    throw new Error("Create the project outside its source template.");
  }
  copyDirectory(source, dest);
}

export interface TemplateInfo {
  name: string;
  description: string;
}

/**
 * Templates published in mcpize/templates (each folder has a template.config.json).
 * Fallback for help and catalog ordering. Init reads the actual repository snapshot.
 */
export const KNOWN_TEMPLATES: TemplateInfo[] = [
  {
    name: "typescript/default",
    description: "TypeScript MCP server with the v2 SDK (recommended)",
  },
  {
    name: "typescript/events",
    description: "TypeScript MCP Events server with polling and a resumable clock",
  },
  {
    name: "typescript/billing-events",
    description: "TypeScript MCP server with event billing",
  },
  {
    name: "typescript/openapi",
    description: "Generate MCP server from OpenAPI specification",
  },
  { name: "python/default", description: "Python MCP server with FastMCP" },
  {
    name: "python/events",
    description: "Python MCP Events server with polling and a resumable clock",
  },
  {
    name: "python/openapi",
    description: "Generate Python MCP server from OpenAPI specification using FastMCP",
  },
  { name: "node/chatgpt-webhook-clock", description: "Send a signed clock.tick webhook to a ChatGPT task" },
];

export function isTemplatePath(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/i.test(name) && !/^php\//i.test(name);
}

/**
 * Read templates from a local checkout: every <language>/<name>/template.config.json
 */
function readLocalTemplates(root: string): TemplateInfo[] {
  const templates: TemplateInfo[] = [];

  for (const lang of fs.readdirSync(root, { withFileTypes: true })) {
    if (!lang.isDirectory() || lang.name.startsWith(".")) continue;

    for (const tpl of fs.readdirSync(path.join(root, lang.name), {
      withFileTypes: true,
    })) {
      if (!tpl.isDirectory() || !isTemplatePath(`${lang.name}/${tpl.name}`)) continue;
      const configPath = path.join(root, lang.name, tpl.name, "template.config.json");
      if (!fs.lstatSync(configPath, { throwIfNoEntry: false })?.isFile()) continue;

      let description = "";
      try {
        description =
          JSON.parse(fs.readFileSync(configPath, "utf-8")).description ?? "";
      } catch {
        // Keep the template, just without a description
      }
      templates.push({ name: `${lang.name}/${tpl.name}`, description });
    }
  }

  // Same order as the published list (known first), then anything new
  const rank = (name: string) => {
    const i = KNOWN_TEMPLATES.findIndex((t) => t.name === name);
    return i === -1 ? KNOWN_TEMPLATES.length : i;
  };
  return templates.sort(
    (a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name),
  );
}

/**
 * Fetch available templates
 * Uses the local templates checkout when present (development), otherwise the
 * known list of templates published in mcpize/templates.
 */
export async function fetchTemplatesList(localPath = getLocalTemplatesPath()): Promise<TemplateInfo[]> {
  if (localPath) {
    const local = readLocalTemplates(localPath);
    if (local.length > 0) return local;
  }

  return KNOWN_TEMPLATES;
}

/**
 * Clear the templates cache
 */
export function clearCache(): void {
  if (fs.existsSync(CACHE_DIR)) {
    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  }
}
