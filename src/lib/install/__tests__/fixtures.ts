import type { InstallTarget, ServerRecord } from "../types.js";

export function record(overrides: Partial<ServerRecord> = {}): ServerRecord {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    slug: "github-mcp",
    name: "GitHub MCP",
    is_free: true,
    proxied: true,
    deployment_type: "hosted",
    endpoint_url: "https://run-abc.a.run.app",
    hosting_url: "https://run-abc.a.run.app",
    transport_type: "streamable_http",
    custom_headers: null,
    pricing: null,
    listed: true,
    review_status: "approved",
    credentials_mode: null,
    credentials: null,
    manifest_pricing: null,
    ...overrides,
  };
}

export function target(overrides: Partial<InstallTarget> = {}): InstallTarget {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    slug: "github-mcp",
    name: "GitHub MCP",
    kind: "gateway-free",
    endpoint: "https://github-mcp.mcpize.run",
    viaGateway: true,
    x402: false,
    perUserCredentials: [],
    publisherHeaders: [],
    listed: true,
    setupUrl: "https://mcpize.com/servers/github-mcp/setup",
    pageUrl: "https://mcpize.com/mcp/github-mcp",
    ...overrides,
  };
}

export const OPTS = { gatewayDomain: "mcpize.run", webUrl: "https://mcpize.com" };
