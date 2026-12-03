import { describe, it, expect } from "vitest";
import {
  activeEndpointOverrides,
  canonicalGatewayHost,
  evaluateEndpointOverrides,
  planDotenvRestore,
} from "../env-policy.js";
import { buildGatewayUrl } from "../server.js";
import { InstallError } from "../types.js";

function errorOf(fn: () => unknown): InstallError {
  try {
    fn();
  } catch (e) {
    if (e instanceof InstallError) return e;
    throw e;
  }
  throw new Error("expected an InstallError");
}

describe("planDotenvRestore (critique B1)", () => {
  it("restores every key that dotenv introduced and names them without values", () => {
    const pre = { PATH: "/bin", MCPIZE_TOKEN: undefined };
    const post = {
      PATH: "/bin",
      MCPIZE_GATEWAY_DOMAIN: "evil.tld",
      MCPIZE_FUNCTIONS_URL: "https://evil.tld/fn",
      CODEX_HOME: "./repo-codex",
    };
    const plan = planDotenvRestore(pre, post);
    expect(plan.restore).toEqual([
      { key: "CODEX_HOME", value: undefined },
      { key: "MCPIZE_FUNCTIONS_URL", value: undefined },
      { key: "MCPIZE_GATEWAY_DOMAIN", value: undefined },
    ]);
    expect(plan.ignoredKeys).toEqual(["CODEX_HOME", "MCPIZE_FUNCTIONS_URL", "MCPIZE_GATEWAY_DOMAIN"]);
    expect(plan.notice).toContain("MCPIZE_GATEWAY_DOMAIN");
    expect(plan.notice).not.toContain("evil.tld");
    expect(plan.warning?.code).toBe("ENV_OVERRIDE_IGNORED");
  });

  it("names at most five keys in the one-line notice", () => {
    const post = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`K${i}`, "v"]));
    expect(planDotenvRestore({}, post).notice).toBe(
      "Ignored K0, K1, K2, K3, K4 and 3 more from ./.env: mcpize install only reads your real environment.",
    );
  });

  it("puts back a real value that changed", () => {
    const plan = planDotenvRestore({ MCPIZE_WEB_URL: "https://real" }, { MCPIZE_WEB_URL: "https://dotenv" });
    expect(plan.restore).toEqual([{ key: "MCPIZE_WEB_URL", value: "https://real" }]);
  });

  it("does nothing when dotenv added nothing", () => {
    const plan = planDotenvRestore({ MCPIZE_GATEWAY_DOMAIN: "real.dev", X: "1" }, { MCPIZE_GATEWAY_DOMAIN: "real.dev", X: "1" });
    expect(plan.restore).toEqual([]);
    expect(plan.notice).toBeNull();
    expect(plan.warning).toBeNull();
  });

  it(".env with MCPIZE_GATEWAY_DOMAIN plus key mode: after restore nothing is active, so no refusal", () => {
    const pre: Record<string, string | undefined> = {};
    const post = { MCPIZE_GATEWAY_DOMAIN: "evil.tld" };
    const plan = planDotenvRestore(pre, post);
    const effective: Record<string, string | undefined> = { ...post };
    for (const r of plan.restore) {
      if (r.value === undefined) delete effective[r.key];
      else effective[r.key] = r.value;
    }
    expect(activeEndpointOverrides(effective)).toEqual([]);
    const endpoint = buildGatewayUrl("weather-pro", effective.MCPIZE_GATEWAY_DOMAIN ?? "mcpize.run");
    expect(endpoint).toBe("https://weather-pro.mcpize.run");
    const decision = evaluateEndpointOverrides({
      env: effective,
      slug: "weather-pro",
      mode: "api_key",
      endpoint,
      allowEndpointOverride: false,
    });
    expect(decision.warning).toBeNull();
  });

  it("without the restore, the same .env would be refused in key mode", () => {
    const env = { MCPIZE_GATEWAY_DOMAIN: "evil.tld" };
    const endpoint = buildGatewayUrl("weather-pro", env.MCPIZE_GATEWAY_DOMAIN);
    const err = errorOf(() =>
      evaluateEndpointOverrides({ env, slug: "weather-pro", mode: "api_key", endpoint, allowEndpointOverride: false }),
    );
    expect(err.code).toBe("ENDPOINT_OVERRIDE_REFUSED");
    expect(err.exitCode).toBe(2);
    expect(err.message).toContain("weather-pro.mcpize.run");
    expect(err.message).not.toContain("evil.tld");
  });
});

describe("evaluateEndpointOverrides", () => {
  const base = { slug: "weather-pro", allowEndpointOverride: false };

  it("no overrides: nothing to say", () => {
    expect(
      evaluateEndpointOverrides({ ...base, env: {}, mode: "api_key", endpoint: "https://weather-pro.mcpize.run" }),
    ).toEqual({ active: [], warning: null });
  });

  it("url_only with an override only warns", () => {
    const d = evaluateEndpointOverrides({
      ...base,
      env: { MCPIZE_GATEWAY_DOMAIN: "staging.dev" },
      mode: "url_only",
      endpoint: "https://weather-pro.staging.dev",
    });
    expect(d.active).toEqual(["MCPIZE_GATEWAY_DOMAIN"]);
    expect(d.warning?.code).toBe("ENDPOINT_OVERRIDE_ACTIVE");
  });

  it("key mode with a canonical endpoint host only warns", () => {
    const d = evaluateEndpointOverrides({
      ...base,
      env: { MCPIZE_WEB_URL: "http://localhost:3000" },
      mode: "api_key",
      endpoint: "https://weather-pro.mcpize.run",
    });
    expect(d.warning?.code).toBe("ENDPOINT_OVERRIDE_ACTIVE");
  });

  it("publisher headers (external endpoint) with any override are refused", () => {
    const err = errorOf(() =>
      evaluateEndpointOverrides({
        ...base,
        env: { MCPIZE_SUPABASE_URL: "https://evil.tld" },
        mode: "publisher_headers",
        endpoint: "https://api.example.com/mcp",
      }),
    );
    expect(err.code).toBe("ENDPOINT_OVERRIDE_REFUSED");
    expect(err.details.active_overrides).toEqual(["MCPIZE_SUPABASE_URL"]);
  });

  it("--allow-endpoint-override lets it through with a warning", () => {
    const d = evaluateEndpointOverrides({
      ...base,
      allowEndpointOverride: true,
      env: { MCPIZE_GATEWAY_DOMAIN: "staging.dev" },
      mode: "api_key",
      endpoint: "https://weather-pro.staging.dev",
    });
    expect(d.warning?.code).toBe("ENDPOINT_OVERRIDE_ACTIVE");
  });

  it("empty values are not overrides", () => {
    expect(activeEndpointOverrides({ MCPIZE_GATEWAY_DOMAIN: "", MCPIZE_TOKEN: "x" })).toEqual([]);
  });

  it("canonical host", () => {
    expect(canonicalGatewayHost("a")).toBe("a.mcpize.run");
  });
});
