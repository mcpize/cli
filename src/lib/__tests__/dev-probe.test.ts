import { afterEach, describe, expect, it, vi } from "vitest";
import { listLocalEvents, readProbeResult, serverReady } from "../dev-probe.js";

const url = "http://localhost:3000/mcp";
const response = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
const capabilities = { extensions: { "io.modelcontextprotocol/events": {} } };

describe("local MCP readiness", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("recognizes legacy SSE replies among notifications", async () => {
    const ready = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } });
    const data = `: hello\n\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\ndata: ${ready}\n\n`;
    const fetch = vi.fn().mockResolvedValueOnce(new Response(data));
    vi.stubGlobal("fetch", fetch);
    expect(await serverReady(url, 1000)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects errors, unrelated ids and invalid JSON", () => {
    for (const text of [
      '{"jsonrpc":"2.0","id":1,"error":{"code":-32601}}',
      '{"jsonrpc":"2.0","id":5,"result":{}}',
      '<p>"jsonrpc"</p>',
    ]) expect(() => readProbeResult(text)).toThrow();
  });

  it("falls back to modern discovery for a server without initialize", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(response({ supportedVersions: ["2026-07-28"] }));
    vi.stubGlobal("fetch", fetch);
    expect(await serverReady(url, 1000)).toBe(true);
    expect(fetch.mock.calls.map(([, o]) => JSON.parse(o.body).method)).toEqual(["initialize", "server/discover"]);
  });

  it("lists event types locally and does not subscribe or poll", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ capabilities }))
      .mockResolvedValueOnce(response({
        events: [{ name: "clock.tick", delivery: ["webhook"] }, { name: "clock-tick", delivery: ["poll"] }],
      }));
    vi.stubGlobal("fetch", fetch);
    expect(await listLocalEvents(3000)).toEqual(["clock.tick (webhook)", "clock-tick (poll)"]);
    expect(fetch.mock.calls.map(([, o]) => JSON.parse(o.body).method)).toEqual(["server/discover", "events/list"]);
    for (const [endpoint, options] of fetch.mock.calls) {
      expect(endpoint).toBe(url);
      expect(options.headers["MCP-Protocol-Version"]).toBe("2026-07-28");
      expect(options.headers["Mcp-Method"]).toBe(JSON.parse(options.body).method);
      expect(JSON.parse(options.body).params._meta["io.modelcontextprotocol/clientCapabilities"]).toEqual(capabilities);
    }
  });

  it("does not list events on a tool-only server", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response({ capabilities: { tools: {} } }));
    vi.stubGlobal("fetch", fetch);
    await expect(listLocalEvents(3000)).rejects.toThrow("does not advertise");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
