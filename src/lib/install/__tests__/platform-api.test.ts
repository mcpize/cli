import { describe, expect, it } from "vitest";
import { createPlatformApi, PlatformAuthError, tokenKindOf, type PlatformApiOptions } from "../platform-api.js";
import { record } from "./fixtures.js";

interface Call {
  url: string;
  init: RequestInit;
}

function api(responses: Array<Response | Error>, token: string | null = "eyJsession", over: Partial<PlatformApiOptions> = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error("no response queued");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  const client = createPlatformApi({
    fetchImpl,
    getToken: async () => token,
    supabaseUrl: () => "https://be.example",
    functionsUrl: () => "https://be.example/functions/v1",
    anonKey: () => "anon-key",
    retry: (fn) => fn(),
    ...over,
  });
  return { client, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("lookupServer", () => {
  it("uses the anon key only, the narrow select and status=active", async () => {
    const { client, calls } = api([json([record()])]);
    const rec = await client.lookupServer("github-mcp");
    expect(rec?.slug).toBe("github-mcp");
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/rest/v1/servers");
    expect(url.searchParams.get("slug")).toBe("eq.github-mcp");
    expect(url.searchParams.get("status")).toBe("eq.active");
    expect(url.searchParams.get("select")).not.toContain("oauth_config");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer anon-key");
    expect(headers.apikey).toBe("anon-key");
  });

  it("an empty array is null (not found)", async () => {
    expect(await api([json([])]).client.lookupServer("x")).toBeNull();
  });

  it("network failures and 5xx are NETWORK_ERROR", async () => {
    await expect(api([new TypeError("fetch failed")]).client.lookupServer("x")).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    await expect(api([json({}, 503)]).client.lookupServer("x")).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
});

describe("hasSubscription (get-setup-status)", () => {
  it("is a read-only GET with the session token", async () => {
    const { client, calls } = api([json({ hasSubscription: true, credentials: [] })]);
    expect(await client.hasSubscription("github-mcp")).toBe(true);
    expect(calls[0].url).toBe("https://be.example/functions/v1/get-setup-status?slug=github-mcp");
    expect(calls[0].init.method).toBe("GET");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer eyJsession");
  });

  it("401 is unauthorized; no token makes no request", async () => {
    await expect(api([json({}, 401)]).client.hasSubscription("x")).rejects.toEqual(new PlatformAuthError("unauthorized"));
    const none = api([], null);
    await expect(none.client.hasSubscription("x")).rejects.toBeInstanceOf(PlatformAuthError);
    expect(none.calls).toEqual([]);
  });
});

describe("ensureKey (regenerate-api-key)", () => {
  it("always sends action ensure (never rotates)", async () => {
    const { client, calls } = api([json({ api_key: "sk_abcdef0123456789", organization_id: null })]);
    const key = await client.ensureKey("srv-1");
    expect(key).toEqual({ apiKey: "sk_abcdef0123456789", organizationId: null });
    expect(calls[0].url).toBe("https://be.example/functions/v1/regenerate-api-key");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ server_id: "srv-1", action: "ensure" });
  });

  it("maps 403 to forbidden and 401 to unauthorized", async () => {
    await expect(api([json({}, 403)]).client.ensureKey("s")).rejects.toEqual(new PlatformAuthError("forbidden"));
    await expect(api([json({}, 401)]).client.ensureKey("s")).rejects.toEqual(new PlatformAuthError("unauthorized"));
  });

  it("refuses a key with characters that could break argv or a header", async () => {
    await expect(api([json({ api_key: "sk_bad key\n" })]).client.ensureKey("s")).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("returns the organization id", async () => {
    const { client } = api([json({ api_key: "sk_abcdef0123456789", organization_id: "org-1" })]);
    expect((await client.ensureKey("s")).organizationId).toBe("org-1");
  });
});

describe("tokenKindOf", () => {
  it("classifies tokens without inspecting more than the prefix", () => {
    expect(tokenKindOf(null)).toBe("none");
    expect(tokenKindOf("mcpz_abc")).toBe("cli-token");
    expect(tokenKindOf("eyJhbGciOi")).toBe("session");
  });
});
