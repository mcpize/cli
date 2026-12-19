import { createRequire } from "node:module";

const protocol = "2026-07-28";
const extension = "io.modelcontextprotocol/events";
const clientInfo = { name: "mcpize-cli", version: createRequire(import.meta.url)("../../package.json").version };
type Method = "initialize" | "server/discover" | "events/list";

// Accept an actual response to our request, ignoring SSE comments and notifications.
export function readProbeResult(text: string) {
  const messages = text.trimStart().startsWith("{")
    ? [text]
    : text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5));
  for (const message of messages) {
    try {
      const rpc = JSON.parse(message);
      if (rpc.jsonrpc === "2.0" && rpc.id === 1 && !rpc.error && rpc.result && typeof rpc.result === "object") {
        return rpc.result;
      }
    } catch {
      // Ignore SSE keep-alive frames.
    }
  }
  throw new Error("Missing successful JSON-RPC response");
}

async function probe(url: string, method: Method, timeout: number) {
  const legacy = method === "initialize";
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(!legacy && { "MCP-Protocol-Version": protocol, "Mcp-Method": method }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method,
      params: legacy ? { protocolVersion: "2025-06-18", capabilities: {}, clientInfo } : {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocol,
          "io.modelcontextprotocol/clientInfo": clientInfo,
          "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } },
        },
      },
    }),
    signal: AbortSignal.timeout(timeout),
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${method} returned HTTP ${response.status}`);
  }
  return readProbeResult(await response.text());
}

export async function serverReady(url: string, timeout: number): Promise<boolean> {
  try {
    const result = await probe(url, "initialize", timeout);
    if (typeof result.protocolVersion === "string") return true;
  } catch (error) {
    // When the server isn't listening, there's no point in a second request.
    if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")) return false;
  }
  try {
    const result = await probe(url, "server/discover", timeout);
    return result.supportedVersions?.includes(protocol) === true;
  } catch {
    return false;
  }
}

// An explicit local check only. No subscription, webhook, or polling side effects.
export async function listLocalEvents(port: number): Promise<string[]> {
  const url = `http://localhost:${port}/mcp`;
  const { capabilities } = await probe(url, "server/discover", 3000);
  if (!capabilities?.extensions?.[extension] && !capabilities?.events) {
    throw new Error("The server does not advertise MCP Events.");
  }
  const { events } = await probe(url, "events/list", 3000);
  if (!Array.isArray(events)) throw new Error("Invalid events/list response");
  return events.map((event) => {
    if (typeof event?.name !== "string" || !Array.isArray(event.delivery)
        || !event.delivery.every((d: unknown) => typeof d === "string")) {
      throw new Error("Invalid event definition");
    }
    return `${event.name} (${event.delivery.join(", ")})`.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  });
}
