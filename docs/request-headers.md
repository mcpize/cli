# Headers MCPize sends to your server

When a request comes through the MCPize gateway, it adds a few headers so your server knows who's calling.

| Header | When it's there | Use it for |
|--------|-----------------|------------|
| `X-MCPize-User-ID` | Every request from a signed-in MCPize user | A stable ID for that person. It's the same across sessions and MCP clients, and different for every user. Key per-user state, rate limits and analytics on it. |
| `X-MCPize-Server-ID` | Sent together with `X-MCPize-User-ID` | Your server's MCPize ID. Handy if one backend serves several MCPize servers. |
| `X-MCPize-Subscription-ID` | Only when the request comes with a subscription | Tying usage to a subscription. It's optional, so don't require it. |
| `X-MCPize-Proxy-Secret` | Self-hosted servers only (your own endpoint URL, not MCPize hosting), after you turn on the "Firewall Protection" card in the server dashboard | Proving the request came from MCPize. Reject requests where it doesn't match. |
| `X-MCP-*` | Subscriber credentials mapped with `credentials[].mapping.header`, plus any `X-MCP-*` header the client sends | Per-user API keys and tokens. See [mcpize.yaml reference](./mcpize-yaml-reference.md#httpsse-servers--direct-mode-per-user-via-headers). |

## Notes

- **`X-MCPize-User-ID` can be missing.** Requests with no signed-in user (for example anonymous x402 pay-per-call) don't carry it. Handle that case instead of crashing.
- **Don't key users on `Authorization`.** On MCPize hosting it carries the gateway's Cloud Run IAM token, and that's identical for everyone.
- **You can trust these headers.** Clients can't set `X-MCPize-*`. The gateway only forwards client headers with the `X-MCP-` prefix and builds `X-MCPize-*` itself. Hosted servers only accept traffic from the gateway (Cloud Run IAM). Self-hosted servers should check `X-MCPize-Proxy-Secret`.
- **HTTP servers only.** This applies to `startCommand.type: http`. STDIO servers don't see HTTP headers.
- **One redeploy for older per_user servers.** Hosted HTTP servers with `credentials_mode: per_user` deployed before November 21, 2026 need one `mcpize deploy` to start getting these headers.

## Reading the user ID in a tool

**TypeScript v2** (`@modelcontextprotocol/server`, used by the [default starter](https://github.com/mcpize/templates/tree/main/typescript/default))

```typescript
server.registerTool(
  "whoami",
  { description: "Show the caller's MCPize user ID" },
  (ctx) => {
    const userId = ctx.http?.req?.headers.get("X-MCPize-User-ID");
    const text = userId ? `Your user ID: ${userId}` : "No signed-in user";
    return { content: [{ type: "text", text }] };
  }
);
```

In v2 the HTTP context exposes a Web Request. For tools with an input schema use `(args, ctx)`. The SDK passes the context first when the tool takes no arguments.

**TypeScript** (`@modelcontextprotocol/sdk` 1.x with `StreamableHTTPServerTransport`):

```typescript
server.registerTool(
  "whoami",
  { description: "Show the caller's MCPize user ID" },
  async (extra) => {
    const userId = extra.requestInfo?.headers["x-mcpize-user-id"];
    if (typeof userId !== "string") {
      return { content: [{ type: "text", text: "No signed-in user" }] };
    }
    return { content: [{ type: "text", text: `Your user ID: ${userId}` }] };
  }
);
```

**Python** (FastMCP 4):

```python
from fastmcp.server.dependencies import get_http_headers

@mcp.tool()
def whoami() -> str:
    """Show the caller's MCPize user ID."""
    user_id = get_http_headers().get("x-mcpize-user-id")
    if not user_id:
        return "No signed-in user"
    return f"Your user ID: {user_id}"
```

`get_http_headers()` returns an empty dict when there's no HTTP request, so it won't throw.
