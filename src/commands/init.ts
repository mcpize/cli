import chalk from "chalk";
import ora from "ora";
import Enquirer from "enquirer";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { copyTemplate, fetchTemplatesList, isTemplatePath, withTemplates } from "../lib/degit.js";

const { prompt } = Enquirer;

export interface InitOptions {
  template?: string;
  dir?: string;
  // Commander maps --no-install / --no-git to install: false / git: false
  install?: boolean;
  git?: boolean;
  // All other options passed through to template post-init
  [key: string]: unknown;
}

interface TemplateConfig {
  postInit?: string;
  options?: Record<
    string,
    {
      description?: string;
      required?: boolean;
    }
  >;
}

/**
 * Convert options to environment variables for post-init script
 * --from-url -> MCPIZE_INIT_FROM_URL
 * --some-option -> MCPIZE_INIT_SOME_OPTION
 */
function optionsToEnv(options: InitOptions): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(options)) {
    // Skip internal options
    if (["template", "dir", "install", "git"].includes(key)) {
      continue;
    }

    if (value !== undefined && value !== null && value !== false) {
      // Convert camelCase to SCREAMING_SNAKE_CASE
      const envKey =
        "MCPIZE_INIT_" +
        key
          .replace(/([A-Z])/g, "_$1")
          .toUpperCase()
          .replace(/^_/, "");

      // post-init runs with cwd=targetDir, so relative paths must be resolved against the user's cwd
      env[envKey] = key === "fromFile" ? path.resolve(String(value)) : String(value);
    }
  }

  return env;
}

function validateTemplate(name: string, options: InitOptions): void {
  if (/^php\//i.test(name)) {
    throw new Error("The PHP template has been retired. Choose typescript or python. Existing PHP servers can still deploy.");
  }
  if (!isTemplatePath(name)) {
    throw new Error("Use a template path such as typescript/default or python/events.");
  }
  if (name !== "typescript/openapi" && name !== "python/openapi") return;
  if (Boolean(options.fromFile) === Boolean(options.fromUrl)) {
    throw new Error("OpenAPI requires exactly one input. Use --from-file ./openapi.yaml or --from-url https://example.com/openapi.json.");
  }
  if (options.fromFile && !fs.statSync(String(options.fromFile), { throwIfNoEntry: false })?.isFile()) {
    throw new Error("OpenAPI file not found. Check the --from-file path.");
  }
  if (options.fromUrl) {
    const url = URL.canParse(String(options.fromUrl)) && new URL(String(options.fromUrl));
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Use an HTTP(S) URL without embedded credentials or supply a local file.");
    }
  }
}

async function scaffold(targetDir: string, options: InitOptions) {
  let template = options.template;
  if (template) {
    if (!template.includes("/")) template += "/default";
    if (template === "openapi/default") template = "typescript/openapi";
    validateTemplate(template, options);
  }

  const spinner = ora("Loading templates...").start();
  try {
    await withTemplates(async (root) => {
      const templates = await fetchTemplatesList(root);
      if (!template) {
        spinner.stop();
        const response = await prompt<{ template: string }>({
          type: "select",
          name: "template",
          message: "Select template:",
          choices: templates.map((t) => ({
            name: t.name,
            message: `${t.name} - ${t.description}`,
          })),
        });
        template = response.template;
        validateTemplate(template, options);
        spinner.start("Creating project...");
      }
      if (!templates.some((t) => t.name === template)) {
        throw new Error(`Unknown template. Available templates: ${templates.map((t) => t.name).join(", ")}`);
      }
      copyTemplate(root, template, targetDir);
    });
    spinner.succeed(`Copied ${template}`);
  } catch (error) {
    spinner.fail("Could not create project");
    throw error;
  }
}

function runPostInit(targetDir: string, projectName: string, options: InitOptions): void {
  const configPath = path.join(targetDir, "template.config.json");
  const config: TemplateConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  fs.unlinkSync(configPath);
  if (!config.postInit) return;

  const spinner = ora("Running post-init script...").start();
  try {
    const env = { ...process.env };
    // A previous shell session must not silently override an explicit spec.
    for (const key of Object.keys(env)) {
      if (key.startsWith("MCPIZE_INIT_")) delete env[key];
    }
    execSync(config.postInit, {
      cwd: targetDir,
      stdio: "inherit",
      env: {
        ...env,
        ...optionsToEnv(options),
        MCPIZE_PROJECT_DIR: targetDir,
        MCPIZE_PROJECT_NAME: projectName,
      },
    });
    spinner.succeed("Post-init completed");
  } catch {
    spinner.fail("Post-init failed");
    throw new Error("Project setup stopped. Review the error above before deploying. Files have been left in place.");
  }
}

function installCommand(dir: string): string | undefined {
  if (fs.existsSync(path.join(dir, "pyproject.toml"))) return "uv sync";
  if (!fs.existsSync(path.join(dir, "package.json"))) return undefined;
  if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return "pnpm install";
  if (fs.existsSync(path.join(dir, "yarn.lock"))) return "yarn install";
  return "npm install";
}

export async function initCommand(
  name: string | undefined,
  options: InitOptions,
): Promise<void> {
  console.log(chalk.bold("\nMCPize Init\n"));

  let targetDir = path.resolve(options.dir || name || ".");
  let projectName = path.basename(name && name !== "." ? name : targetDir);
  if (!name) {
    const response = await prompt<{ name: string }>({
      type: "input",
      name: "name",
      message: "Project name:",
      initial: projectName,
    });
    if (!options.dir && response.name !== projectName) {
      targetDir = path.resolve(response.name);
    }
    projectName = path.basename(response.name);
  }

  await scaffold(targetDir, options);

  const packageJsonPath = path.join(targetDir, "package.json");
  if (fs.existsSync(packageJsonPath)) {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
    pkg.name = projectName;
    fs.writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2) + "\n");
  }

  runPostInit(targetDir, projectName, options);

  if (options.git !== false && !fs.existsSync(path.join(targetDir, ".git"))) {
    try {
      execSync("git init", { cwd: targetDir, stdio: "pipe" });
      console.log(chalk.dim("Initialized git repository"));
    } catch {
      console.warn(chalk.yellow("Git initialization skipped. Check the target server before deploying."));
    }
  }

  const install = installCommand(targetDir);
  if (options.install !== false && install) {
    const spinner = ora("Installing dependencies...").start();
    try {
      execSync(install, { cwd: targetDir, stdio: "pipe" });
      spinner.succeed("Dependencies installed");
    } catch {
      spinner.fail("Failed to install dependencies");
      throw new Error(`Run '${install}' in the project directory to diagnose the failure before deploying.`);
    }
  }

  console.log(chalk.bold.green(`\n✓ Project "${projectName}" created!\n`));
  console.log("Next steps:");
  const relative = path.relative(process.cwd(), targetDir);
  if (relative) console.log(chalk.dim(`  cd ${JSON.stringify(relative)}`));
  if (options.install === false && install) console.log(chalk.dim(`  ${install}`));
  console.log(chalk.dim("  mcpize dev         # Start local development"));
  console.log(chalk.dim("  mcpize deploy      # Deploy to MCPize"));
  console.log();
}
