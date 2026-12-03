import { describe, it, expect } from "vitest";
import {
  authRequiredError,
  buildEnsureKeyBody,
  decideAuth,
  notSubscribedError,
  orgEntitlementWarning,
  resolvePublisherHeaders,
  type AuthFlags,
} from "../auth.js";
import { CLIENTS } from "../clients.js";
import { InstallError, type AuthFlag, type InstallTarget } from "../types.js";
import { target } from "./fixtures.js";

const cursor = CLIENTS.cursor;

function flags(auth: AuthFlag, extra: Partial<AuthFlags> = {}): AuthFlags {
  return { auth, headers: [], skipSubscriptionCheck: false, ...extra };
}

function errorOf(fn: () => unknown): InstallError {
  try {
    fn();
  } catch (e) {
    if (e instanceof InstallError) return e;
    throw e;
  }
  throw new Error("expected an InstallError");
}

const external = target({
  kind: "external",
  endpoint: "https://api.example.com/mcp",
  viaGateway: false,
});
const externalWithRequired = target({
  ...external,
  publisherHeaders: [
    { name: "X-Api-Key", required: true },
    { name: "X-Region", required: false },
  ],
});
const freeServer = target();
const freeX402 = target({ x402: true });
const paid = target({ kind: "gateway-paid" });
const paidX402 = target({ kind: "gateway-paid", x402: true });

describe("decideAuth: the SCOPE-V1 table, one case per cell", () => {
  it("external, no required headers: auto and oauth are url_only, key is KEY_NOT_AVAILABLE", () => {
    for (const a of ["auto", "oauth"] as const) {
      const plan = decideAuth(external, flags(a), cursor);
      expect(plan.mode).toBe("url_only");
      expect(plan.subscriptionCheck).toBe("none");
      expect(plan.subscription).toBe("not_required");
      expect(plan.secretStored).toBe("none");
    }
    const err = errorOf(() => decideAuth(external, flags("key"), cursor));
    expect(err.code).toBe("KEY_NOT_AVAILABLE");
    expect(err.exitCode).toBe(2);
    expect(err.message).toContain("publisher's host");
  });

  it("external, required headers: publisher_headers when given, HEADER_REQUIRED when missing", () => {
    for (const a of ["auto", "oauth"] as const) {
      const plan = decideAuth(
        externalWithRequired,
        flags(a, { headers: [{ name: "x-api-key", value: "pub-secret-value" }] }),
        cursor,
      );
      expect(plan.mode).toBe("publisher_headers");
      expect(plan.headers).toEqual({ "X-Api-Key": "pub-secret-value" });
      expect(plan.secretStored).toBe("config_file");
      expect(plan.subscriptionCheck).toBe("none");
    }
    const err = errorOf(() => decideAuth(externalWithRequired, flags("auto"), cursor));
    expect(err.code).toBe("HEADER_REQUIRED");
    expect(err.exitCode).toBe(2);
    expect(err.details.required_headers).toEqual(["X-Api-Key"]);
    expect(err.message).toContain('--header "X-Api-Key: <value>"');
    expect(errorOf(() => decideAuth(externalWithRequired, flags("key"), cursor)).code).toBe("KEY_NOT_AVAILABLE");
  });

  it("gateway-free, no x402: url_only; key is KEY_NOT_AVAILABLE", () => {
    for (const a of ["auto", "oauth"] as const) {
      const plan = decideAuth(freeServer, flags(a), cursor);
      expect(plan.mode).toBe("url_only");
      expect(plan.subscriptionCheck).toBe("none");
      expect(plan.warnings).toEqual([]);
    }
    const err = errorOf(() => decideAuth(freeServer, flags("key"), cursor));
    expect(err.code).toBe("KEY_NOT_AVAILABLE");
    expect(err.message).toContain("is free");
  });

  it("gateway-free, x402: url_only + X402_PAID_TOOLS; key is KEY_NOT_AVAILABLE", () => {
    for (const a of ["auto", "oauth"] as const) {
      const plan = decideAuth(freeX402, flags(a), cursor);
      expect(plan.mode).toBe("url_only");
      expect(plan.warnings.map((w) => w.code)).toEqual(["X402_PAID_TOOLS"]);
      // --auth key is refused here, so the warning must not suggest an API key.
      expect(plan.warnings[0].message).not.toMatch(/api key/i);
    }
    expect(errorOf(() => decideAuth(freeX402, flags("key"), cursor)).code).toBe("KEY_NOT_AVAILABLE");
  });

  it("gateway-paid, no x402: auto/oauth url_only via read-only setup_status; key is api_key via ensure", () => {
    for (const a of ["auto", "oauth"] as const) {
      const plan = decideAuth(paid, flags(a), cursor);
      expect(plan.mode).toBe("url_only");
      expect(plan.subscriptionCheck).toBe("setup_status");
      expect(plan.subscription).toBe("not_checked");
    }
    const key = decideAuth(paid, flags("key"), cursor);
    expect(key.mode).toBe("api_key");
    expect(key.subscriptionCheck).toBe("ensure");
    expect(key.secretStored).toBe("config_file");
  });

  it("gateway-paid, x402: auto api_key; oauth url_only + OAUTH_WONT_TRIGGER; key api_key", () => {
    expect(decideAuth(paidX402, flags("auto"), cursor).mode).toBe("api_key");
    const oauth = decideAuth(paidX402, flags("oauth"), cursor);
    expect(oauth.mode).toBe("url_only");
    expect(oauth.subscriptionCheck).toBe("setup_status");
    expect(oauth.warnings.map((w) => w.code)).toEqual(["OAUTH_WONT_TRIGGER"]);
    expect(decideAuth(paidX402, flags("key"), cursor).subscriptionCheck).toBe("ensure");
  });
});

describe("decideAuth: --skip-subscription-check (critique M2)", () => {
  it("url_only skips the check and warns", () => {
    const plan = decideAuth(paid, flags("auto", { skipSubscriptionCheck: true }), cursor);
    expect(plan.subscriptionCheck).toBe("none");
    expect(plan.subscription).toBe("not_checked");
    expect(plan.warnings.map((w) => w.code)).toEqual(["SUBSCRIPTION_NOT_CHECKED"]);
  });

  it("with --auth key is a USAGE error pointing at --auth oauth", () => {
    const err = errorOf(() => decideAuth(paid, flags("key", { skipSubscriptionCheck: true }), cursor));
    expect(err.code).toBe("USAGE");
    expect(err.exitCode).toBe(2);
    expect(err.message).toContain("--auth oauth");
  });

  it("with auto on an x402 server (auto = api_key) is a USAGE error pointing at --auth oauth", () => {
    const err = errorOf(() => decideAuth(paidX402, flags("auto", { skipSubscriptionCheck: true }), cursor));
    expect(err.code).toBe("USAGE");
    expect(err.message).toContain("--auth oauth --skip-subscription-check");
  });

  it("oauth on x402 with skip is allowed", () => {
    const plan = decideAuth(paidX402, flags("oauth", { skipSubscriptionCheck: true }), cursor);
    expect(plan.subscriptionCheck).toBe("none");
    expect(plan.warnings.map((w) => w.code)).toEqual(["OAUTH_WONT_TRIGGER", "SUBSCRIPTION_NOT_CHECKED"]);
  });
});

describe("decideAuth: headers and client support", () => {
  it("--header on a gateway server is HEADER_NOT_ALLOWED", () => {
    for (const t of [freeServer, paid, paidX402]) {
      const err = errorOf(() =>
        decideAuth(t, flags("auto", { headers: [{ name: "X-MCP-Token", value: "v" }] }), cursor),
      );
      expect(err.code).toBe("HEADER_NOT_ALLOWED");
      expect(err.exitCode).toBe(2);
    }
  });

  it("key mode is supported for claude-code and cursor only", () => {
    expect(decideAuth(paidX402, flags("auto"), CLIENTS["claude-code"]).mode).toBe("api_key");
    for (const id of ["codex", "vscode", "claude-desktop"] as const) {
      const err = errorOf(() => decideAuth(paidX402, flags("auto"), CLIENTS[id]));
      expect(err.code).toBe("CLIENT_UNSUPPORTED_FOR_SERVER");
      expect(err.exitCode).toBe(2);
      expect(err.message).toContain("--client claude-code or --client cursor");
    }
  });

  it("publisher headers are supported for claude-code and cursor only", () => {
    const f = flags("auto", { headers: [{ name: "X-Api-Key", value: "v" }] });
    expect(decideAuth(externalWithRequired, f, CLIENTS["claude-code"]).mode).toBe("publisher_headers");
    for (const id of ["codex", "vscode", "claude-desktop"] as const) {
      expect(errorOf(() => decideAuth(externalWithRequired, f, CLIENTS[id])).code).toBe(
        "CLIENT_UNSUPPORTED_FOR_SERVER",
      );
    }
  });

  it("url_only works on every client", () => {
    for (const id of ["claude-code", "codex", "cursor", "vscode", "claude-desktop"] as const) {
      expect(decideAuth(freeServer, flags("auto"), CLIENTS[id]).mode).toBe("url_only");
    }
  });
});

describe("resolvePublisherHeaders", () => {
  it("matches case-insensitively and keeps the publisher's casing", () => {
    const r = resolvePublisherHeaders(
      [
        { name: "X-Api-Key", required: true },
        { name: "X-Region", required: false },
      ],
      [
        { name: "X-API-KEY", value: "k" },
        { name: "X-Extra", value: "e" },
      ],
    );
    expect(r).toEqual({ values: { "X-Api-Key": "k", "X-Extra": "e" }, missing: [] });
  });

  it("lists every missing required header", () => {
    const r = resolvePublisherHeaders(
      [
        { name: "A", required: true },
        { name: "B", required: true },
        { name: "C", required: false },
      ],
      [],
    );
    expect(r.missing).toEqual(["A", "B"]);
  });
});

describe("error builders", () => {
  const t: InstallTarget = paid;

  it("AUTH_REQUIRED variants (exit 3)", () => {
    const none = authRequiredError("no_token", t, "url_only");
    expect(none.exitCode).toBe(3);
    expect(none.message).toContain("--skip-subscription-check");
    expect(none.message).toContain("mcpize login");
    expect(authRequiredError("cli_token", t, "url_only").message).toBe(
      "CLI tokens can't check subscriptions yet. Run mcpize login, or add --skip-subscription-check to install without the check.",
    );
    expect(authRequiredError("cli_token", t, "api_key").message).not.toContain("--skip-subscription-check");
    expect(authRequiredError("expired", t, "url_only").message).toBe("Your MCPize session expired. Run: mcpize login");
  });

  it("NOT_SUBSCRIBED owner hint depends on x402 (exit 4)", () => {
    const plain = notSubscribedError(paid);
    expect(plain.exitCode).toBe(4);
    expect(plain.message).toContain("https://mcpize.com/mcp/github-mcp#pricing-section");
    expect(plain.message).toContain("re-run with --skip-subscription-check.");
    expect(notSubscribedError(paidX402).message).toContain("--auth oauth --skip-subscription-check");
  });

  it("ORG_ENTITLEMENT warning", () => {
    expect(orgEntitlementWarning().code).toBe("ORG_ENTITLEMENT");
  });

  it("ensure body always carries action ensure (guards against key rotation)", () => {
    expect(buildEnsureKeyBody("srv-1")).toEqual({ server_id: "srv-1", action: "ensure" });
  });
});
