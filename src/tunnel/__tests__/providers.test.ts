import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import * as ngrok from "@ngrok/ngrok";
import localtunnel from "localtunnel";
import { expect, it, vi } from "vitest";
import { cloudflaredProvider } from "../providers/cloudflared.js";
import { ngrokProvider } from "../providers/ngrok.js";
import { localtunnelProvider } from "../providers/localtunnel.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("@ngrok/ngrok", () => ({
  forward: vi.fn(async () => ({ url: () => "https://example.ngrok.app" })),
  disconnect: vi.fn(),
}));
vi.mock("localtunnel", () => ({
  default: vi.fn(async () => ({ url: "https://example.loca.lt", on: vi.fn(), close: vi.fn() })),
}));

// Upstream requests must pass localhost Host checks. Leave Origin intact:
// Playground uses a server-side proxy and does not send a browser Origin.
it("sets the cloudflared origin Host for quick tunnels", async () => {
  const stderr = new EventEmitter();
  const proc = Object.assign(new EventEmitter(), { stderr, kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(proc as unknown as ReturnType<typeof spawn>);
  const pending = cloudflaredProvider.connect(9080);
  stderr.emit("data", Buffer.from("https://example.trycloudflare.com"));
  await (await pending).close();
  expect(spawn).toHaveBeenCalledWith(
    "cloudflared",
    ["tunnel", "--url", "http://localhost:9080", "--http-host-header", "localhost:9080"],
    expect.anything(),
  );
  expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
});

it("sets only Host in the ngrok traffic policy", async () => {
  const tunnel = await ngrokProvider.connect(9080);
  await tunnel.close();
  const config = vi.mocked(ngrok.forward).mock.calls[0][0] as ngrok.Config;
  expect(config.addr).toBe(9080);
  expect(JSON.parse(config.traffic_policy!)).toEqual({
    on_http_request: [{
      actions: [{ type: "add-headers", config: { headers: { host: "localhost:9080" } } }],
    }],
  });
  expect(ngrok.disconnect).toHaveBeenCalledWith(tunnel.url);
});

it("opts into localtunnel's Host replacement", async () => {
  const tunnel = await localtunnelProvider.connect(9080);
  await tunnel.close();
  expect(localtunnel).toHaveBeenCalledWith({ port: 9080, local_host: "localhost" });
});
