/**
 * Auth decision for `mcpize install` (pure). SCOPE-V1 table:
 *
 * | Server                       | auto                     | oauth                         | key          |
 * |------------------------------|--------------------------|-------------------------------|--------------|
 * | external, no required hdrs   | url_only (or headers)    | same                          | KEY_N/A      |
 * | external, required hdrs      | publisher_headers        | same                          | KEY_N/A      |
 * | gateway-free                 | url_only (+X402 warning) | same                          | KEY_N/A      |
 * | gateway-paid, no x402        | url_only + setup_status  | url_only + setup_status       | api_key      |
 * | gateway-paid, x402           | api_key (ensure)         | url_only + OAUTH_WONT_TRIGGER | api_key      |
 *
 * The network calls (get-setup-status, regenerate-api-key ensure) are made by
 * the command layer according to `plan.subscriptionCheck`.
 */

import type { ClientDefinition } from "./clients.js";
import {
  InstallError,
  type AuthFlag,
  type AuthMode,
  type AuthPlan,
  type InstallTarget,
  type InstallWarning,
  type ParsedHeader,
  type PublisherHeader,
} from "./types.js";

export interface AuthFlags {
  auth: AuthFlag;
  headers: readonly ParsedHeader[];
  skipSubscriptionCheck: boolean;
}

const KEY_CAPABLE_CLIENTS_HINT = "Use --client claude-code or --client cursor.";

/**
 * Match user `--header` values against the publisher's declared headers,
 * case-insensitively. Declared names keep the publisher's casing; extra user
 * headers keep the user's casing.
 */
export function resolvePublisherHeaders(
  declared: readonly PublisherHeader[],
  provided: readonly ParsedHeader[],
): { values: Record<string, string>; missing: string[] } {
  const byLower = new Map<string, ParsedHeader>();
  for (const h of provided) byLower.set(h.name.toLowerCase(), h);
  const values: Record<string, string> = {};
  const missing: string[] = [];
  const declaredLower = new Set<string>();
  for (const d of declared) {
    const lower = d.name.toLowerCase();
    declaredLower.add(lower);
    const match = byLower.get(lower);
    if (match) values[d.name] = match.value;
    else if (d.required) missing.push(d.name);
  }
  for (const h of provided) {
    if (!declaredLower.has(h.name.toLowerCase())) values[h.name] = h.value;
  }
  return { values, missing };
}

function keyNotAvailable(target: InstallTarget): InstallError {
  const message =
    target.kind === "external"
      ? `${target.name} runs on its publisher's host, so it has no MCPize key.`
      : `${target.name} is free, so there's no per-server API key. Install without --auth key and sign in when your client asks.`;
  return new InstallError("KEY_NOT_AVAILABLE", message);
}

/** Throws CLIENT_UNSUPPORTED_FOR_SERVER when the client can't carry the mode in v1. */
export function assertClientSupportsAuth(
  client: ClientDefinition,
  mode: AuthMode,
  target: InstallTarget,
): void {
  if (client.supportedAuthModes.includes(mode)) return;
  const what =
    mode === "api_key"
      ? "the API key this server needs"
      : `the headers ${target.name} needs from its publisher`;
  throw new InstallError(
    "CLIENT_UNSUPPORTED_FOR_SERVER",
    `${client.label} can't be set up with ${what} by this CLI yet. ${KEY_CAPABLE_CLIENTS_HINT}`,
    { client: client.id, auth_mode: mode, supported_clients: ["claude-code", "cursor"] },
  );
}

/**
 * Decide the auth mode, the subscription check and the publisher headers.
 * Pure; throws InstallError for every usage problem.
 */
export function decideAuth(
  target: InstallTarget,
  flags: AuthFlags,
  client: ClientDefinition,
): AuthPlan {
  const warnings: InstallWarning[] = [];

  if (flags.headers.length > 0 && target.kind !== "external") {
    throw new InstallError(
      "HEADER_NOT_ALLOWED",
      `--header only applies to servers hosted by their publisher. ${target.name} runs on MCPize; credentials go at ${target.setupUrl}`,
      { setup_url: target.setupUrl },
    );
  }

  let plan: AuthPlan;

  if (target.kind === "external") {
    if (flags.auth === "key") throw keyNotAvailable(target);
    const { values, missing } = resolvePublisherHeaders(target.publisherHeaders, flags.headers);
    if (missing.length > 0) {
      const example = missing[0];
      throw new InstallError(
        "HEADER_REQUIRED",
        `${target.name} needs these headers from its publisher: ${missing.join(", ")}. Pass them with --header "${example}: <value>". See ${target.pageUrl}`,
        { required_headers: missing, page_url: target.pageUrl },
      );
    }
    const hasHeaders = Object.keys(values).length > 0;
    plan = {
      mode: hasHeaders ? "publisher_headers" : "url_only",
      subscriptionCheck: "none",
      subscription: "not_required",
      headers: values,
      secretStored: hasHeaders ? "config_file" : "none",
      warnings,
    };
  } else if (target.kind === "gateway-free") {
    if (flags.auth === "key") throw keyNotAvailable(target);
    if (target.x402) {
      warnings.push({
        code: "X402_PAID_TOOLS",
        message: "Some tools on this server charge per call (x402); those calls need a payment-capable client.",
      });
    }
    plan = {
      mode: "url_only",
      subscriptionCheck: "none",
      subscription: "not_required",
      headers: {},
      secretStored: "none",
      warnings,
    };
  } else {
    // gateway-paid
    const wantsKey = flags.auth === "key" || (flags.auth === "auto" && target.x402);
    if (wantsKey) {
      if (flags.skipSubscriptionCheck) {
        throw new InstallError(
          "USAGE",
          target.x402 && flags.auth === "auto"
            ? `${target.name} needs an API key, which requires a subscription check. To install without the check, use --auth oauth --skip-subscription-check.`
            : "--skip-subscription-check can't be combined with --auth key. Use --auth oauth to install without the check.",
        );
      }
      plan = {
        mode: "api_key",
        subscriptionCheck: "ensure",
        subscription: "not_checked",
        headers: {},
        secretStored: "config_file",
        warnings,
      };
    } else {
      if (target.x402) {
        warnings.push({
          code: "OAUTH_WONT_TRIGGER",
          message: `${target.name} lets anonymous calls through to per-call payment, so your client may never ask you to sign in. Use --auth key to connect with your subscription.`,
        });
      }
      if (flags.skipSubscriptionCheck) {
        warnings.push({
          code: "SUBSCRIPTION_NOT_CHECKED",
          message: `When your client asks you to sign in, pick a plan on the MCPize screen. Calls fail with "Subscribe at …" until you do.`,
        });
      }
      plan = {
        mode: "url_only",
        subscriptionCheck: flags.skipSubscriptionCheck ? "none" : "setup_status",
        subscription: "not_checked",
        headers: {},
        secretStored: "none",
        warnings,
      };
    }
  }

  assertClientSupportsAuth(client, plan.mode, target);
  return plan;
}

// ============================================
// Error builders for the effectful checks
// ============================================

export type AuthRequiredReason = "no_token" | "cli_token" | "expired";

export function authRequiredError(
  reason: AuthRequiredReason,
  target: InstallTarget,
  mode: AuthMode,
): InstallError {
  const keyMode = mode === "api_key";
  let message: string;
  if (reason === "expired") {
    message = "Your MCPize session expired. Run: mcpize login";
  } else if (reason === "cli_token") {
    message = keyMode
      ? "CLI tokens can't fetch API keys yet. Run mcpize login, then try again."
      : "CLI tokens can't check subscriptions yet. Run mcpize login, or add --skip-subscription-check to install without the check.";
  } else {
    message = keyMode
      ? `${target.name} needs your API key. Sign in so the CLI can fetch it: mcpize login`
      : `${target.name} is a paid server. Sign in so the CLI can check your subscription: mcpize login. Or install now and pick a plan when your client signs in: add --skip-subscription-check`;
  }
  return new InstallError("AUTH_REQUIRED", message, { reason });
}

/** Owner hint depends on x402 (critique M2). */
export function notSubscribedError(target: InstallTarget): InstallError {
  const ownerHint = target.x402
    ? "If you own this server, re-run with --auth oauth --skip-subscription-check."
    : "If you own this server, re-run with --skip-subscription-check.";
  return new InstallError(
    "NOT_SUBSCRIBED",
    `You're not subscribed to ${target.name}. Pick a plan: ${target.pageUrl}#pricing-section, then run this again. ${ownerHint}`,
    { page_url: target.pageUrl },
  );
}

export function orgEntitlementWarning(): InstallWarning {
  return {
    code: "ORG_ENTITLEMENT",
    message: "Access comes from your organization; it stops if you leave it.",
  };
}

/** The ensure request body. Always carries action "ensure": without it the key is rotated. */
export function buildEnsureKeyBody(serverId: string): { server_id: string; action: "ensure" } {
  return { server_id: serverId, action: "ensure" };
}
