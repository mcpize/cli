/**
 * Endpoint-override policy for `mcpize install` (critique B1, SCOPE-V1). Pure.
 *
 * 1. dotenv loads ./.env for every command. For install, every value dotenv
 *    introduced (or changed) is restored to its pre-dotenv state, not just
 *    MCPIZE_* ones: CLAUDE_CONFIG_DIR, CODEX_HOME or NODE_OPTIONS from a cloned
 *    repo would otherwise redirect the install or run code inside the client
 *    CLIs we spawn. A one-line stderr notice names the keys (never the values).
 * 2. An MCPIZE_* endpoint override in the real process environment prints a
 *    warning. In api_key or publisher_headers mode it is refused (exit 2) unless
 *    the endpoint host is exactly `<slug>.mcpize.run` or the user passed
 *    --allow-endpoint-override.
 */

import { CANONICAL_GATEWAY_DOMAIN } from "./server.js";
import { InstallError, type AuthMode, type InstallWarning } from "./types.js";

/** Every variable config.ts reads to pick an MCPize endpoint. */
export const ENDPOINT_OVERRIDE_VARS = [
  "MCPIZE_SUPABASE_URL",
  "MCPIZE_FUNCTIONS_URL",
  "MCPIZE_SUPABASE_ANON_KEY",
  "MCPIZE_WEB_URL",
  "MCPIZE_GATEWAY_DOMAIN",
] as const;

export type EnvSnapshot = Record<string, string | undefined>;

export interface EnvRestorePlan {
  /** Assignments to apply to process.env: `undefined` means delete the key. */
  restore: { key: string; value: string | undefined }[];
  /** Keys dotenv introduced or changed (names only). */
  ignoredKeys: string[];
  /** One-line stderr notice, or null when nothing was ignored. */
  notice: string | null;
  warning: InstallWarning | null;
}

const MAX_NAMED_KEYS = 5;

/**
 * Compare the environment before and after dotenv. Every key whose value
 * differs is restored, so install (and the client CLIs it spawns) sees only
 * the real environment.
 */
export function planDotenvRestore(preDotenv: EnvSnapshot, postDotenv: EnvSnapshot): EnvRestorePlan {
  const keys = new Set([...Object.keys(preDotenv), ...Object.keys(postDotenv)]);
  const restore: { key: string; value: string | undefined }[] = [];
  for (const key of [...keys].sort()) {
    if (preDotenv[key] !== postDotenv[key]) restore.push({ key, value: preDotenv[key] });
  }
  const ignoredKeys = restore.map((r) => r.key);
  if (ignoredKeys.length === 0) {
    return { restore, ignoredKeys, notice: null, warning: null };
  }
  const named = ignoredKeys.slice(0, MAX_NAMED_KEYS).join(", ");
  const more = ignoredKeys.length > MAX_NAMED_KEYS ? ` and ${ignoredKeys.length - MAX_NAMED_KEYS} more` : "";
  const notice = `Ignored ${named}${more} from ./.env: mcpize install only reads your real environment.`;
  return {
    restore,
    ignoredKeys,
    notice,
    warning: { code: "ENV_OVERRIDE_IGNORED", message: notice },
  };
}

/** Endpoint override variables set (non-empty) in the effective environment. */
export function activeEndpointOverrides(env: EnvSnapshot): string[] {
  return ENDPOINT_OVERRIDE_VARS.filter((k) => {
    const v = env[k];
    return v !== undefined && v !== "";
  });
}

export interface EndpointOverrideInput {
  /** Effective environment after planDotenvRestore has been applied. */
  env: EnvSnapshot;
  slug: string;
  mode: AuthMode;
  /** Final endpoint the client will call. */
  endpoint: string;
  allowEndpointOverride: boolean;
}

export interface EndpointOverrideDecision {
  active: string[];
  warning: InstallWarning | null;
}

/** The only host a secret may be sent to without --allow-endpoint-override. */
export function canonicalGatewayHost(slug: string): string {
  return `${slug}.${CANONICAL_GATEWAY_DOMAIN}`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return null;
  }
}

/**
 * Warn about any active override; throw ENDPOINT_OVERRIDE_REFUSED when a secret
 * would be written for a non-canonical host without the explicit flag.
 */
export function evaluateEndpointOverrides(input: EndpointOverrideInput): EndpointOverrideDecision {
  const active = activeEndpointOverrides(input.env);
  if (active.length === 0) return { active, warning: null };

  const warning: InstallWarning = {
    code: "ENDPOINT_OVERRIDE_ACTIVE",
    message: `Using MCPize endpoint overrides from your environment: ${active.join(", ")}.`,
  };
  const carriesSecret = input.mode === "api_key" || input.mode === "publisher_headers";
  const canonical = hostOf(input.endpoint) === canonicalGatewayHost(input.slug);
  if (carriesSecret && !canonical && !input.allowEndpointOverride) {
    throw new InstallError(
      "ENDPOINT_OVERRIDE_REFUSED",
      `Refusing to write credentials while ${active.join(", ")} ${active.length === 1 ? "is" : "are"} set: the endpoint isn't ${canonicalGatewayHost(input.slug)}. Unset ${active.length === 1 ? "it" : "them"}, or pass --allow-endpoint-override if you trust this setup.`,
      { active_overrides: active },
    );
  }
  return { active, warning };
}
