# Headers MCPize sends to your server

Read the HTTP request on a trusted server. The [full reference](https://mcpize.com/docs/request-headers) covers transport headers, troubleshooting and runnable access checks.

| Header | When present | How to use it |
|---|---|---|
| `X-MCPize-User-ID` | MCPize identified the caller | Use this stable user ID for per-user state or rate limits. |
| `X-MCPize-Server-ID` | Sent with the user ID | Separate listings on a shared backend. |
| [`X-MCPize-Org-ID`](https://mcpize.com/docs/request-headers#org-id) | The gateway verified the organization’s subscription and the caller’s current membership | Scope shared data by server ID and organization ID together. |
| `X-MCPize-Subscription-ID` | The gateway resolved a subscription | Group usage by subscription. Organization members can share one. |
| `X-MCPize-Plan-ID` | The subscription has a plan | Match this UUID against your server’s allowed plan IDs on each call. It does not contain a plan name or the publisher’s hosting tier. |
| `X-MCPize-Proxy-Secret` | Self-hosted with Firewall Protection enabled | Verify the configured secret at the origin before trusting IDs. Reject missing or mismatched values. |
| `X-MCP-*` | Client-supplied headers or injected credentials | Treat as sensitive input. These cannot establish a caller’s identity. |

## Check a subscription plan

Open your server in the dashboard. Under **Grow → Monetize**, choose **Public Plans** or **Private Plans**, then select **Copy plan ID**. Map the copied ID to your allowed features. If the ID is missing or unknown, deny plan-restricted operations. The [access examples](https://mcpize.com/docs/request-headers#plan-id) show how to read the plan and the user together.

## Notes

- **Check organization access.** Each member keeps their own `X-MCPize-User-ID`. For global API keys and OAuth, an active personal subscription takes priority. If `X-MCPize-Org-ID` is absent, deny access to organization data.
- **Handle missing IDs.** Anonymous x402 calls can lack all IDs. An owner testing a server without a subscription can receive a user ID and server ID alone.
- **Verify the origin.** Keep hosted ingress private. On a self-hosted endpoint, verify the proxy secret before reading identity headers. Anyone with direct access can supply fake IDs.
- **Keep credentials separate.** On hosted servers `Authorization` authenticates the gateway to Cloud Run. Never use it as the user ID or print it in tool output. See [credential mappings](./mcpize-yaml-reference.md#httpsse-servers--direct-mode-per-user-via-headers).
- **HTTP only.** A stdio tool does not receive HTTP request headers.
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
