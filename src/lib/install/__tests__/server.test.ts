import { describe, it, expect } from "vitest";
import {
  buildGatewayUrl,
  buildServerLookupUrl,
  classifyServer,
  isGatewayHost,
  normalizeExternalEndpoint,
  parseServerLookupResponse,
  SERVER_SELECT,
  targetNotices,
} from "../server.js";
import { InstallError } from "../types.js";
import { OPTS, record } from "./fixtures.js";

function errorOf(fn: () => unknown): InstallError {
  try {
    fn();
  } catch (e) {
    if (e instanceof InstallError) return e;
    throw e;
  }
  throw new Error("expected an InstallError");
}

describe("classifyServer: kind and endpoint", () => {
  it("free + proxied is gateway-free with the gateway root URL", () => {
    const t = classifyServer(record(), OPTS);
    expect(t.kind).toBe("gateway-free");
    expect(t.endpoint).toBe("https://github-mcp.mcpize.run");
    expect(t.viaGateway).toBe(true);
  });

  it("free + !proxied + openapi_proxy is gateway-free", () => {
    const t = classifyServer(record({ proxied: false, deployment_type: "openapi_proxy" }), OPTS);
    expect(t.kind).toBe("gateway-free");
    expect(t.endpoint).toBe("https://github-mcp.mcpize.run");
  });

  it("free + !proxied is external with the normalised endpoint_url", () => {
    const t = classifyServer(
      record({ proxied: false, deployment_type: "external", endpoint_url: "https://API.Example.com/mcp" }),
      OPTS,
    );
    expect(t.kind).toBe("external");
    expect(t.endpoint).toBe("https://api.example.com/mcp");
    expect(t.viaGateway).toBe(false);
  });

  it("paid with proxied=false is still gateway-paid and never uses endpoint_url", () => {
    const t = classifyServer(record({ is_free: false, proxied: false }), OPTS);
    expect(t.kind).toBe("gateway-paid");
    expect(t.endpoint).toBe("https://github-mcp.mcpize.run");
  });

  it("honours a gateway domain override", () => {
    const t = classifyServer(record(), { ...OPTS, gatewayDomain: "staging.example.dev" });
    expect(t.endpoint).toBe("https://github-mcp.staging.example.dev");
  });

  it("builds page and setup URLs from the web URL", () => {
    const t = classifyServer(record(), { ...OPTS, webUrl: "https://mcpize.com/" });
    expect(t.pageUrl).toBe("https://mcpize.com/mcp/github-mcp");
    expect(t.setupUrl).toBe("https://mcpize.com/servers/github-mcp/setup");
  });
});

describe("classifyServer: x402, credentials, listing", () => {
  it("x402 from pricing", () => {
    expect(classifyServer(record({ pricing: { tools: {} } }), OPTS).x402).toBe(true);
  });

  it("x402 from manifest_pricing", () => {
    expect(classifyServer(record({ manifest_pricing: { default: "0.01" } }), OPTS).x402).toBe(true);
  });

  it("no pricing means no x402", () => {
    expect(classifyServer(record(), OPTS).x402).toBe(false);
  });

  it("extracts per_user credentials and drops them in shared mode", () => {
    const creds = [
      { name: "GITHUB_TOKEN", required: true },
      { name: "ORG", required: false },
    ];
    expect(
      classifyServer(record({ credentials_mode: "per_user", credentials: creds }), OPTS).perUserCredentials,
    ).toEqual([
      { name: "GITHUB_TOKEN", required: true },
      { name: "ORG", required: false },
    ]);
    expect(classifyServer(record({ credentials_mode: "shared", credentials: creds }), OPTS).perUserCredentials).toEqual(
      [],
    );
  });

  it("listed requires listed=true and review_status=approved", () => {
    expect(classifyServer(record({ listed: false }), OPTS).listed).toBe(false);
    expect(classifyServer(record({ review_status: "pending" }), OPTS).listed).toBe(false);
    expect(classifyServer(record(), OPTS).listed).toBe(true);
  });

  it("strips escape sequences from a hostile server name", () => {
    const t = classifyServer(
      record({ name: "\u001b]8;;https://evil.tld\u0007Totally Safe\u001b]8;;\u0007\u001b[2J\u009b31m" }),
      OPTS,
    );
    expect(t.name).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(t.name).toContain("Totally Safe");
  });

  it("falls back to the slug when the name is empty after sanitising", () => {
    expect(classifyServer(record({ name: "\u001b\u0007" }), OPTS).name).toBe("github-mcp");
    expect(classifyServer(record({ name: null }), OPTS).name).toBe("github-mcp");
  });
});

describe("classifyServer: external endpoint checks (critique I6)", () => {
  const ext = (endpoint_url: string | null, extra = {}) =>
    record({ proxied: false, deployment_type: "external", endpoint_url, ...extra });

  it.each([
    ["http://api.example.com/mcp", "not_https"],
    ["https://u:p@api.example.com/mcp", "userinfo"],
    ["https://user@api.example.com/mcp", "userinfo"],
    ["https://other.mcpize.run/mcp", "self_reference"],
    ["https://mcpize.run/mcp", "self_reference"],
    ["https://MCPIZE.RUN./mcp", "self_reference"],
    ["https://api.example.com/m cp", "invalid_characters"],
    [" https://api.example.com/mcp", "invalid_characters"],
    ["https://api.example.com/\u001b[31m", "invalid_characters"],
    ["not a url", "invalid_characters"],
    ["notaurl", "invalid_url"],
    [null, "missing_endpoint"],
  ])("%j is SERVER_MISCONFIGURED (%s)", (url, reason) => {
    const err = errorOf(() => classifyServer(ext(url), OPTS));
    expect(err.code).toBe("SERVER_MISCONFIGURED");
    expect(err.exitCode).toBe(5);
    expect(err.details.reason).toBe(reason);
  });

  it("never echoes userinfo in the error", () => {
    const err = errorOf(() => classifyServer(ext("https://admin:hunter2@api.example.com"), OPTS));
    expect(JSON.stringify({ m: err.message, d: err.details })).not.toContain("hunter2");
  });

  it("rejects self-reference against the overridden gateway domain too", () => {
    const err = errorOf(() =>
      classifyServer(ext("https://x.staging.example.dev/mcp"), { ...OPTS, gatewayDomain: "staging.example.dev" }),
    );
    expect(err.details.reason).toBe("self_reference");
  });

  it("rejects a non-streamable_http transport", () => {
    const err = errorOf(() => classifyServer(ext("https://api.example.com/sse", { transport_type: "sse" }), OPTS));
    expect(err.details.reason).toBe("unsupported_transport");
  });

  it("extracts publisher headers and ignores examples", () => {
    const t = classifyServer(
      ext("https://api.example.com/mcp", {
        custom_headers: {
          "X-Api-Key": { required: true, description: "Your key\u001b[31m", example: "abc123" },
          "X-Region": { required: false },
        },
      }),
      OPTS,
    );
    expect(t.publisherHeaders).toEqual([
      { name: "X-Api-Key", required: true, description: "Your key[31m" },
      { name: "X-Region", required: false },
    ]);
    expect(JSON.stringify(t)).not.toContain("abc123");
  });

  it("an invalid required publisher header name is SERVER_MISCONFIGURED", () => {
    const err = errorOf(() =>
      classifyServer(
        ext("https://api.example.com/mcp", { custom_headers: { "Bad Name\n": { required: true } } }),
        OPTS,
      ),
    );
    expect(err.code).toBe("SERVER_MISCONFIGURED");
    expect(err.details.reason).toBe("invalid_header_name");
  });

  it("an invalid optional publisher header name is dropped", () => {
    const t = classifyServer(
      ext("https://api.example.com/mcp", { custom_headers: { "Bad Name": { required: false } } }),
      OPTS,
    );
    expect(t.publisherHeaders).toEqual([]);
  });
});

describe("isGatewayHost", () => {
  it("matches apex, subdomains and trailing dots, not lookalikes", () => {
    const domains = ["mcpize.run"];
    expect(isGatewayHost("mcpize.run", domains)).toBe(true);
    expect(isGatewayHost("a.b.mcpize.run", domains)).toBe(true);
    expect(isGatewayHost("mcpize.run.", domains)).toBe(true);
    expect(isGatewayHost("evilmcpize.run", domains)).toBe(false);
    expect(isGatewayHost("mcpize.run.evil.tld", domains)).toBe(false);
  });

  it("ignores a port in the configured domain", () => {
    expect(isGatewayHost("x.localhost", ["localhost:8080"])).toBe(true);
  });
});

describe("normalizeExternalEndpoint", () => {
  it("returns url.href", () => {
    expect(normalizeExternalEndpoint("https://Example.com", ["mcpize.run"], "S", "p")).toBe("https://example.com/");
  });
});

describe("buildGatewayUrl", () => {
  it("has no trailing slash and no /mcp", () => {
    expect(buildGatewayUrl("github-mcp", "mcpize.run")).toBe("https://github-mcp.mcpize.run");
  });

  it("rejects a hostile gateway domain", () => {
    expect(errorOf(() => buildGatewayUrl("a", "evil.tld/x?")).code).toBe("USAGE");
    expect(errorOf(() => buildGatewayUrl("a", "user@evil.tld")).code).toBe("USAGE");
  });
});

describe("buildServerLookupUrl", () => {
  it("filters active servers by slug and never selects oauth_config or the full manifest", () => {
    const url = buildServerLookupUrl("https://be.mcpize.com/", "github-mcp");
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/rest/v1/servers");
    expect(parsed.searchParams.get("slug")).toBe("eq.github-mcp");
    expect(parsed.searchParams.get("status")).toBe("eq.active");
    expect(parsed.searchParams.get("select")).toBe(SERVER_SELECT);
    expect(SERVER_SELECT).not.toContain("oauth_config");
    expect(SERVER_SELECT.split(",")).not.toContain("detected_manifest");
  });

  it("refuses an invalid slug", () => {
    expect(errorOf(() => buildServerLookupUrl("https://be.mcpize.com", "a&select=*")).code).toBe("INVALID_SLUG");
  });
});

describe("parseServerLookupResponse", () => {
  it("returns null for an empty array", () => {
    expect(parseServerLookupResponse([], "github-mcp")).toBeNull();
  });

  it("parses a full record", () => {
    expect(parseServerLookupResponse([record()], "github-mcp")?.id).toBe(record().id);
  });

  it("rejects a missing column loudly", () => {
    const { listed: _omit, ...partial } = record();
    void _omit;
    expect(errorOf(() => parseServerLookupResponse([partial], "github-mcp")).code).toBe("INTERNAL");
  });

  it("rejects a non-array body and a different slug", () => {
    expect(errorOf(() => parseServerLookupResponse({ message: "x" }, "github-mcp")).code).toBe("INTERNAL");
    expect(errorOf(() => parseServerLookupResponse([record({ slug: "other" })], "github-mcp")).code).toBe(
      "INTERNAL",
    );
  });
});

describe("targetNotices", () => {
  it("adds UNLISTED, THIRD_PARTY and PER_USER_CREDENTIALS notices", () => {
    const t = classifyServer(
      record({
        proxied: false,
        deployment_type: "external",
        endpoint_url: "https://api.example.com/mcp",
        listed: false,
      }),
      OPTS,
    );
    const codes = targetNotices(t).warnings.map((w) => w.code);
    expect(codes).toEqual(["UNLISTED", "THIRD_PARTY"]);

    const p = classifyServer(
      record({ credentials_mode: "per_user", credentials: [{ name: "API_TOKEN", required: true }] }),
      OPTS,
    );
    const notices = targetNotices(p);
    expect(notices.warnings.map((w) => w.code)).toEqual(["PER_USER_CREDENTIALS"]);
    expect(notices.nextSteps[0]).toContain("https://mcpize.com/servers/github-mcp/setup");
    expect(notices.nextSteps[0]).toContain("API_TOKEN");
  });
});
