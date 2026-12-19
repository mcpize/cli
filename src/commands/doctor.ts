import chalk from "chalk";
import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { join } from "node:path";
import { hasManifest, loadManifest, loadPackageJson } from "../lib/project.js";
import { validateManifest } from "../lib/validation.js";
import { loadProjectConfig } from "../lib/project.js";
import { getToken } from "../lib/config.js";

export interface DoctorOptions {
  manifest?: boolean;
  dockerfile?: boolean;
  fix?: boolean;
}

interface CheckResult {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
  fix?: string;
}

function check(
  name: string,
  condition: boolean,
  passMessage: string,
  failMessage: string,
  fix?: string,
): CheckResult {
  return {
    name,
    status: condition ? "pass" : "fail",
    message: condition ? passMessage : failMessage,
    fix: condition ? undefined : fix,
  };
}

function warn(name: string, message: string, fix?: string): CheckResult {
  return { name, status: "warn", message, fix };
}

function formatResult(result: CheckResult): void {
  const icon =
    result.status === "pass"
      ? chalk.green("✓")
      : result.status === "warn"
        ? chalk.yellow("!")
        : chalk.red("✗");

  const color =
    result.status === "pass"
      ? chalk.green
      : result.status === "warn"
        ? chalk.yellow
        : chalk.red;

  console.log(`  ${icon} ${result.name}: ${color(result.message)}`);

  if (result.fix) {
    console.log(chalk.dim(`      Fix: ${result.fix}`));
  }
}

function getNodeVersion(): string | null {
  try {
    const version = execSync("node --version", { encoding: "utf-8" }).trim();
    return version.replace("v", "");
  } catch {
    return null;
  }
}

function getNpmVersion(): string | null {
  try {
    return execSync("npm --version", { encoding: "utf-8" }).trim();
  } catch {
    return null;
  }
}

function getDockerVersion(): string | null {
  try {
    const output = execSync("docker --version", { encoding: "utf-8" }).trim();
    const match = output.match(/Docker version (\d+\.\d+\.\d+)/);
    return match ? match[1] : output;
  } catch {
    return null;
  }
}

function checkRuntimeEnvironment(): CheckResult[] {
  const results: CheckResult[] = [];

  // Node.js version
  const nodeVersion = getNodeVersion();
  if (nodeVersion) {
    const [major, minor] = nodeVersion.split(".").map(Number);
    if (major > 20 || (major === 20 && minor >= 19)) {
      results.push(check("Node.js", true, `v${nodeVersion}`, ""));
    } else {
      results.push(
        check(
          "Node.js",
          false,
          "",
          `v${nodeVersion} (requires v20.19+)`,
          "Install a current Node.js LTS release from https://nodejs.org/",
        ),
      );
    }
  } else {
    results.push(
      check(
        "Node.js",
        false,
        "",
        "Not installed",
        "Install a current Node.js LTS release from https://nodejs.org/",
      ),
    );
  }

  // npm version
  const npmVersion = getNpmVersion();
  if (npmVersion) {
    results.push(check("npm", true, `v${npmVersion}`, ""));
  } else {
    results.push(check("npm", false, "", "Not installed"));
  }

  // Docker (optional but recommended)
  const dockerVersion = getDockerVersion();
  if (dockerVersion) {
    results.push(check("Docker", true, `v${dockerVersion}`, ""));
  } else {
    results.push(
      warn("Docker", "Not installed (optional for local testing)", "Install Docker: https://docker.com/"),
    );
  }

  return results;
}

function checkProject(cwd: string): CheckResult[] {
  const results: CheckResult[] = [];

  // mcpize.yaml
  const manifest = loadManifest(cwd);
  if (hasManifest(cwd)) {
    if (manifest) {
      const validation = validateManifest(manifest);
      results.push(check("mcpize.yaml", validation.valid, "Found and valid", validation.errors.join(", ")));

      // Check required fields
      if (manifest.runtime === "php") {
        results.push(warn("Manifest: runtime", "Legacy PHP server. New projects should use TypeScript, Python or a custom container."));
      } else if (manifest.runtime && validation.valid) {
        results.push(check("Manifest: runtime", true, manifest.runtime, ""));
      } else if (!manifest.runtime) {
        results.push(
          check(
            "Manifest: runtime",
            false,
            "",
            "Missing 'runtime' field",
            "Set runtime to typescript, python or container in mcpize.yaml",
          ),
        );
      }

      if (manifest.entry) {
        results.push(check("Manifest: entry", true, manifest.entry, ""));
      } else if (manifest.runtime !== "container") {
        results.push(
          warn("Manifest: entry", "Not specified (will use default)"),
        );
      }
    } else {
      results.push(
        check(
          "mcpize.yaml",
          false,
          "",
          "Invalid YAML syntax",
          "Check mcpize.yaml for syntax errors",
        ),
      );
    }
  } else {
    results.push(
      check(
        "mcpize.yaml",
        false,
        "",
        "Not found",
        "Run: mcpize init",
      ),
    );
  }

  // package.json
  const packageJson = loadPackageJson(cwd);
  if (packageJson) {
    results.push(check("package.json", true, "Found", ""));

    // Check for main/entry
    if (packageJson.main || packageJson.exports) {
      results.push(check("Package entry", true, packageJson.main || "exports defined", ""));
    } else if (!manifest?.entry && manifest?.runtime !== "container") {
      results.push(warn("Package entry", "No 'main' or 'exports' field"));
    }
  } else if (manifest?.runtime === "typescript") {
    results.push(warn("package.json", "Missing from the TypeScript project"));
  }

  // .mcpize/project.json (linked server)
  const projectConfig = loadProjectConfig(cwd);
  if (projectConfig?.serverId) {
    results.push(
      check("Project linked", true, `Server: ${projectConfig.serverName || projectConfig.serverId.slice(0, 8)}`, ""),
    );
  } else {
    results.push(
      warn("Project linked", "Not linked to server", "Run: mcpize link or mcpize deploy"),
    );
  }

  return results;
}

function checkAuth(): CheckResult[] {
  const results: CheckResult[] = [];

  const token = getToken();
  if (token) {
    results.push(check("Authentication", true, "Logged in", ""));
  } else {
    results.push(
      check(
        "Authentication",
        false,
        "",
        "Not logged in",
        "Run: mcpize login",
      ),
    );
  }

  return results;
}

function checkDockerfile(cwd: string): CheckResult[] {
  const results: CheckResult[] = [];
  const dockerfilePath = join(cwd, "Dockerfile");

  if (!existsSync(dockerfilePath)) {
    results.push(
      warn("Dockerfile", "Not found (will use auto-generated)", "Create Dockerfile for custom builds"),
    );
    return results;
  }

  results.push(check("Dockerfile", true, "Found", ""));

  // Basic Dockerfile checks (without parsing)
  try {
    const content = readFileSync(dockerfilePath, "utf-8");

    // Check for EXPOSE 8080
    if (content.includes("EXPOSE 8080")) {
      results.push(check("Dockerfile: PORT", true, "EXPOSE 8080 configured", ""));
    } else {
      results.push(
        warn("Dockerfile: PORT", "EXPOSE 8080 not found. Make sure your process listens on PORT."),
      );
    }

    // Check for non-root user
    if (content.includes("USER ") && !content.includes("USER root")) {
      results.push(check("Dockerfile: USER", true, "Non-root user configured", ""));
    } else {
      results.push(
        warn("Dockerfile: USER", "Running as root (consider adding USER directive)", "Add 'USER node' or 'USER nobody'"),
      );
    }

    // Check for health check
    if (content.includes("HEALTHCHECK")) {
      results.push(check("Dockerfile: HEALTHCHECK", true, "Health check configured", ""));
    } else {
      results.push(
        warn("Dockerfile: HEALTHCHECK", "No health check (recommended for production)"),
      );
    }
  } catch {
    results.push(warn("Dockerfile", "Could not read file"));
  }

  return results;
}

export async function doctorCommand(options: DoctorOptions): Promise<void> {
  const cwd = process.cwd();

  console.log(chalk.bold("\nMCPize Doctor - Local Diagnostics\n"));

  let allResults: CheckResult[] = [];
  let hasErrors = false;

  // Runtime Environment
  if (!options.manifest && !options.dockerfile) {
    console.log(chalk.bold("Runtime Environment:"));
    const runtimeResults = checkRuntimeEnvironment();
    runtimeResults.forEach(formatResult);
    allResults = allResults.concat(runtimeResults);
    console.log();
  }

  // Authentication
  if (!options.manifest && !options.dockerfile) {
    console.log(chalk.bold("Authentication:"));
    const authResults = checkAuth();
    authResults.forEach(formatResult);
    allResults = allResults.concat(authResults);
    console.log();
  }

  // Project Configuration
  if (!options.dockerfile) {
    console.log(chalk.bold("Project Configuration:"));
    const projectResults = checkProject(cwd);
    projectResults.forEach(formatResult);
    allResults = allResults.concat(projectResults);
    console.log();
  }

  // Dockerfile (if --dockerfile or found)
  if (options.dockerfile || existsSync(join(cwd, "Dockerfile"))) {
    console.log(chalk.bold("Dockerfile:"));
    const dockerResults = checkDockerfile(cwd);
    dockerResults.forEach(formatResult);
    allResults = allResults.concat(dockerResults);
    console.log();
  }

  // Summary
  const passed = allResults.filter((r) => r.status === "pass").length;
  const warnings = allResults.filter((r) => r.status === "warn").length;
  const failed = allResults.filter((r) => r.status === "fail").length;

  console.log(chalk.bold("Summary:"));
  console.log(
    `  ${chalk.green(passed + " passed")}, ${chalk.yellow(warnings + " warnings")}, ${chalk.red(failed + " failed")}`,
  );

  if (failed > 0) {
    console.log(chalk.red("\nSome checks failed. Please fix the issues above before deploying."));
    hasErrors = true;
  } else if (warnings > 0) {
    console.log(chalk.yellow("\nAll checks passed with warnings."));
  } else {
    console.log(chalk.green("\nAll checks passed! Ready to deploy."));
  }

  console.log();

  if (hasErrors) {
    process.exit(1);
  }
}
