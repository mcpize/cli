# mcpize

Deploy and monetize MCP servers in the cloud.

## Installation

The CLI requires Node.js 20.19 or later. Use a current Node.js LTS release for new projects. The TypeScript OpenAPI generator requires at least 22.19. Python templates require Python 3.11+ and `uv`.

```bash
npm install -g mcpize
```

## Quick Start

```bash
# Login to MCPize
mcpize login

# Create a new MCP server
mcpize init my-server

# Deploy to the cloud
cd my-server
mcpize deploy

# Or analyze an existing project
cd existing-mcp-server
mcpize analyze
mcpize deploy
```

## Authentication

```bash
# Browser login (recommended) - opens mcpize.com
mcpize login

# Email/password login
mcpize login --email
```

Browser login opens mcpize.com, you sign in with Google/GitHub/email, and the CLI receives your session automatically.

## Commands

| Command | Description |
|---------|-------------|
| `mcpize login` | Authenticate via browser (recommended) |
| `mcpize login --email` | Authenticate with email/password |
| `mcpize logout` | Log out from MCPize |
| `mcpize init [name]` | Create a new MCP server project |
| `mcpize analyze` | Generate mcpize.yaml from existing project |
| `mcpize link` | Link current directory to an existing server |
| `mcpize deploy` | Deploy to MCPize Cloud |
| `mcpize status` | Show server status and deployments |
| `mcpize logs` | View runtime and build logs |
| `mcpize secrets list` | List environment secrets |
| `mcpize secrets set <name>` | Set a secret |
| `mcpize secrets delete <name>` | Delete a secret (alias: `rm`) |
| `mcpize doctor` | Run pre-deploy diagnostics |
| `mcpize whoami` | Show current authenticated user |
| `mcpize publish` | Manage marketplace listing (SEO, pricing, logo) |
| `mcpize run` | Run MCP server tools via REST API |
| `mcpize install <slug>` | Add a marketplace server to your MCP client |
| `mcpize dev` | Run local dev server with hot reload |

## Local Development

Run your MCP server locally with hot reload:

```bash
# Start local dev server
mcpize dev

# With custom entry point
mcpize dev src/server.ts

# Custom port (default 3000, passed to the server as PORT)
mcpize dev --port 8080

# Discover events on the local server without creating a subscription
mcpize dev --events

# Expose via public tunnel (for testing with Claude/clients)
mcpize dev --tunnel

# Open MCPize Playground for interactive testing
mcpize dev --playground

# Choose tunnel provider (localtunnel, ngrok, cloudflared)
mcpize dev --tunnel --provider ngrok
```

What `mcpize dev` runs per runtime:

| Runtime | Command |
|---------|---------|
| TypeScript | `npm run dev` (or `tsx watch <entry>`) |
| Python | `uv run fastmcp run -m <module> --reload` for FastMCP projects whose `startCommand` is `.venv/bin/python -m <module>`; otherwise the `startCommand` from `mcpize.yaml` |
| Node.js webhook example | `npm run dev` locally. The deployed container uses its Dockerfile. |

The `--playground` flag automatically creates a tunnel and opens the [MCPize Playground](https://mcpize.com/playground) where you can test your server's tools interactively.

## Templates

Create a new project from a template:

```bash
# Interactive: prompts for the template
mcpize init my-server

# TypeScript (typescript/default)
mcpize init my-server --template typescript

# Generate from OpenAPI spec
mcpize init my-api --template openapi --from-url https://api.example.com/openapi.json

# Python
mcpize init my-server --template python
```

The [GitHub templates repository](https://github.com/mcpize/templates) supplies the interactive menu and the files in one download. Use `typescript` or `python` for the default template, or `openapi` for `typescript/openapi`. For OpenAPI, pass exactly one specification via `--from-file` or `--from-url`. If a specification requires credentials, download it privately first and pass a local file.

| Template | Description |
|----------|-------------|
| `typescript/default` | TypeScript v2 SDK server with modern discovery and legacy client support |
| `typescript/events` | Poll `clock-tick` events with the TypeScript v2 SDK |
| `typescript/billing-events` | TypeScript MCP server with event billing |
| `typescript/openapi` | Generate an MCP server from an OpenAPI spec (`--from-url` / `--from-file`) |
| `python/default` | Python MCP server with FastMCP |
| `python/events` | Poll `clock-tick` events with FastMCP and `fastmcp-events` |
| `python/openapi` | Generate a Python FastMCP server from an OpenAPI spec (`--from-url` / `--from-file`, `--api-base-url`) |
| `node/chatgpt-webhook-clock` | Trigger a ChatGPT task via a signed `clock.tick` webhook |

Use a fresh directory. `init` refuses to overwrite an existing project. To add MCPize to an existing server, use `mcpize analyze`. The PHP starter has been retired. Existing PHP manifests still work with the CLI.

Before deploying, check the project link and Git remote. With no `.mcpize/project.json`, `deploy` can still find and update an existing server associated with the repository. Start experiments outside existing Git repositories.

Use `--dir <path>` to choose another folder. `--no-git` skips Git initialization. `--no-install` skips the final dependency installation. Template setup still runs and may download generator tools or update lockfiles. To work on templates, export `MCPIZE_TEMPLATES_DIR` in your shell and point it at a trusted checkout. The CLI ignores the parent project's `.env` when running `init`.

### MCP Events

Start with the [ChatGPT webhook clock](https://github.com/mcpize/templates/tree/main/node/chatgpt-webhook-clock).

```bash
mcpize init my-clock --template node/chatgpt-webhook-clock
cd my-clock
npm test
mcpize dev --events
```

Look for `clock.tick (webhook)`. The CLI calls `server/discover` and `events/list` locally. It never polls, subscribes or sends a test event during this check. Keep this demo on loopback. For a live task, deploy behind the authenticated MCPize gateway and follow the [ChatGPT setup guide](https://mcpize.com/docs/mcp-events) to connect with OAuth, subscribe, send one tick and pause the task.

For polling, use [typescript/events](https://github.com/mcpize/templates/tree/main/typescript/events) or [python/events](https://github.com/mcpize/templates/tree/main/python/events). Both examples provide `clock_now` to clients using the older protocol. The separate `typescript/billing-events` template shows how to charge for operations.

Starter, Pro and Team hosting automatically include MCP Events on compatible native Streamable HTTP servers. Clients must authenticate. Free hosting excludes Events. [Request and webhook limits](https://mcpize.com/docs/mcp-events#limits) apply across your account. The gateway does not relay `events/stream`.

### Packaging local files

Deploy and analyze archives exclude `.env` and `.env.*` files at every depth, except `.env.example`. Only put placeholders in examples. Use a root `.mcpizeignore` to exclude other sensitive files. Each line can contain a name, a directory such as `local-data/`, a relative path, or a filename pattern like `*.pem`. Negation rules do not restore excluded files.

## Analyze

Generate `mcpize.yaml` from an existing MCP server project:

```bash
# Analyze current directory
mcpize analyze

# Preview without saving
mcpize analyze --dry-run

# Overwrite existing mcpize.yaml
mcpize analyze --force

# Skip confirmation prompt
mcpize analyze --yes
```

The analyze command:
- Detects runtime (TypeScript, Python, Container)
- Extracts start command from package.json/Dockerfile
- Identifies required credentials from code
- Generates a ready-to-deploy manifest

## Secrets Management

```bash
# Set a secret
mcpize secrets set API_KEY sk-xxx

# Set from file
mcpize secrets set CREDENTIALS --from-file ./credentials.json

# List secrets (names only)
mcpize secrets list

# Export secrets
mcpize secrets export --format env
```

## Logs

```bash
# View runtime logs
mcpize logs

# View build logs
mcpize logs --type build

# Follow logs in real-time
mcpize logs --follow

# Filter by severity
mcpize logs --severity ERROR
```

## Linking

```bash
# Link current directory to an existing server
mcpize link

# Link to a specific server
mcpize link --server <server-id>

# Force re-link
mcpize link --force
```

## Publish

Manage your marketplace listing — SEO, pricing, logo, and publish status:

```bash
# Full autopilot (generate SEO, logo, mark free, publish)
mcpize publish --auto

# Autopilot with paid pricing
mcpize publish --auto --pricing "Free 100 req/day, Pro $10/mo"

# Granular control
mcpize publish --generate-seo        # AI generates SEO metadata
mcpize publish --free                # Mark as free
mcpize publish --pricing "Free 100 req/day, Pro $10/mo"  # AI generates pricing tiers
mcpize publish --generate-logo       # AI generates logo
mcpize publish --show                # Show current listing status
mcpize publish --unpublish           # Take down from marketplace
mcpize publish --unlist              # Hide from marketplace (API still works)
mcpize publish --list                # Show in marketplace again

# Interactive (walks through each step)
mcpize publish
```

## Run

Call any MCP server's tools directly from the terminal:

```bash
# List available tools
mcpize run github-mcp
mcpize run github-mcp --list

# Call a tool with inline JSON
mcpize run github-mcp/search-repos '{"query": "mcp server", "limit": 5}'

# Use --set for simple key=value arguments
mcpize run weather/get-forecast -s city="San Francisco" -s units=metric

# Pipe input from stdin
echo '{"url": "https://example.com"}' | mcpize run scraper/extract-content

# Read arguments from file
mcpize run analytics/run-query --file query.json

# Raw JSON output (pipeable to jq)
mcpize run github-mcp/search-repos '{"query":"mcp"}' --json | jq '.data.items[].name'

# Preview request without executing
mcpize run github-mcp/search-repos '{"query":"test"}' --dry-run

# Use API key instead of session (for CI/CD)
mcpize run github-mcp/search-repos '{"query":"test"}' --api-key sk_live_xxx
```

### Run Options

| Option | Short | Description |
|--------|-------|-------------|
| `--list` | `-l` | List available tools for the server |
| `--json` | `-j` | Raw JSON output (pipeable) |
| `--api-key <key>` | `-k` | API key (overrides session) |
| `--file <path>` | `-f` | Read arguments from JSON file (`-` for stdin) |
| `--set <k=v>` | `-s` | Set argument key=value (repeatable) |
| `--dry-run` | | Show request without executing |
| `--verbose` | `-v` | Show request/response headers and timing |

## Install

Add a marketplace server to your MCP client in one command:

```bash
# Pick a client interactively
mcpize install github-mcp

# Or name it
mcpize install github-mcp --client claude-code
mcpize install github-mcp --client cursor

# Preview without changing anything
mcpize install github-mcp --client cursor --dry-run

# For scripts and AI agents: never prompts, prints one JSON object
mcpize install github-mcp --client cursor --json
```

| Client | `--client` | How it's added |
|--------|------------|----------------|
| Claude Code | `claude-code` | `claude mcp add --scope user` (available in every project) |
| Codex | `codex` | `codex mcp add` (opens your browser to sign in, so run it in a terminal) |
| Cursor | `cursor` | `~/.cursor/mcp.json` |
| VS Code (GitHub Copilot) | `vscode` | Prints the entry and the file to add it to (`~/.copilot/mcp-config.json`, or `$COPILOT_HOME`); nothing is written yet, so it exits `9` |
| Claude Desktop / claude.ai | `claude-desktop` | Prints a link that fills in the custom connector form |

**Sign-in.** Most servers are added with just their URL. The first time your client connects, it asks you to sign in with MCPize, and no key is stored on your machine. Servers that charge per call (x402) need an API key instead, and so does `--auth key`. The CLI fetches yours (run `mcpize login` first) and saves it in the Claude Code or Cursor config with owner-only permissions. Key mode works with `claude-code` and `cursor` only.

**Paid servers.** If you aren't subscribed, the command stops and links to the plans. Add `--skip-subscription-check` to install anyway and pick a plan when your client signs in (this is also how owners add their own paid servers). The subscription check needs a `mcpize login` session: CLI tokens (`MCPIZE_TOKEN`) can't check subscriptions or fetch keys yet.

**Servers hosted by their publisher.** Some free servers run on the publisher's own host and need a header, such as an API key from the publisher. Pass it with `--header "Name: value"` (repeatable). The value is written to the client config and never printed.

**Your config is safe.** Before editing a file, the CLI saves a copy next to it (`<file>.mcpize-backup-<timestamp>`, owner-only, newest 5 kept), writes atomically, and keeps your other servers, settings and comments. If the file can't be parsed, nothing is written. An existing entry with the same name is never replaced silently: you're asked, or you pass `--force`.

**Environment.** `mcpize install` ignores everything in a `.env` file in the current directory, so a cloned repository can't redirect your key, move the install into the repo (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) or inject options into the client CLIs it runs (`NODE_OPTIONS`). Endpoint overrides set in your real environment print a warning, and the CLI refuses to write a key or header for a non-MCPize host unless you pass `--allow-endpoint-override`.

### Install Options

| Option | Description |
|--------|-------------|
| `--client <id>` | `claude-code`, `codex`, `cursor`, `vscode`, `claude-desktop` (asked when interactive) |
| `--name <name>` | Entry name in the client (default: the server slug) |
| `--auth <mode>` | `auto` (default), `oauth` (URL only), `key` (API key) |
| `--header "Name: value"` | Header for servers hosted by their publisher (repeatable) |
| `--skip-subscription-check` | Install a paid server without checking your subscription |
| `--force` | Replace an existing entry with the same name |
| `--dry-run` | Show what would change; write nothing and fetch no key |
| `--json` | Machine-readable output; never prompts |
| `--allow-endpoint-override` | Write credentials even when `MCPIZE_*` endpoint overrides are set |

Exit codes: `0` done, `1` unexpected error, `2` invalid command, `3` sign in to MCPize, `4` not subscribed, `5` server not found, `6` entry already exists, `7` client not installed, `8` config file can't be edited safely (including a read-only file), `9` finish the printed step yourself (Codex without a terminal, VS Code), `130` cancelled at a prompt.

## Options

```bash
# Use specific server
mcpize status --server <server-id>

# Output as JSON
mcpize status --json

# Deploy without waiting
mcpize deploy --no-wait

# Auto-create server if not linked
mcpize deploy --yes

# Skip post-deploy setup wizard
mcpize deploy --skip-wizard

# Force refresh (ignore cache)
mcpize status --refresh
```

## Global Options

| Option | Description |
|--------|-------------|
| `--token <token>` | API token (overrides `MCPIZE_TOKEN` env and saved session) |

## Requests from MCPize

Every request from a signed-in user carries `X-MCPize-User-ID`, a stable per-person ID you can key state, rate limits and analytics on. It can be missing for anonymous calls, so handle that.

Don't identify users by `Authorization`. On MCPize hosting it's the gateway's Cloud Run token and it's the same for everyone.

Full list and code samples: [Headers MCPize sends to your server](docs/request-headers.md).

## Environment Variables

| Variable | Description |
|----------|-------------|
| `MCPIZE_TOKEN` | API token (alternative to `mcpize login`) |

## mcpize.yaml Reference

The `mcpize.yaml` file configures your MCP server deployment:

```yaml
version: 1
name: my-server
description: My MCP server
runtime: typescript  # typescript, python, container
entry: src/index.ts

build:
  install: npm ci
  command: npm run build
  # dockerfile: Dockerfile  # for container runtime

startCommand:
  type: http  # http, sse, stdio
  command: node dist/index.js
  # args: ["--port", "8080"]

# For STDIO servers (auto-bridged to HTTP)
# bridge:
#   mode: stdio

# Publisher secrets (infrastructure credentials)
secrets:
  - name: OPENAI_API_KEY
    required: true
    description: OpenAI API key

# Subscriber credentials (per-user API keys)
# credentials:
#   - name: USER_TOKEN
#     required: true
#     docs_url: https://example.com/docs
#     mapping:
#       env: API_TOKEN
# credentials_mode: per_user
```

### Fields

| Field | Required | Description |
|-------|----------|-------------|
| `version` | Yes | Schema version (always `1`) |
| `runtime` | Yes | `typescript`, `python`, or `container`. Existing projects may use `php`. |
| `entry` | No | Entry point file |
| `build.install` | No | Install command (e.g., `npm ci`) |
| `build.command` | No | Build command (e.g., `npm run build`) |
| `startCommand.type` | No | Transport: `http`, `sse`, or `stdio` |
| `startCommand.command` | No | Start command |
| `bridge.mode` | No | STDIO bridging mode (auto-wraps with mcp-proxy) |
| `secrets` | No | Publisher infrastructure secrets |
| `credentials` | No | Subscriber BYOK credentials |

## IDE Autocomplete

Add this to `.vscode/settings.json` for mcpize.yaml autocomplete:

```json
{
  "yaml.schemas": {
    "https://raw.githubusercontent.com/mcpize/cli/main/schemas/mcpize.schema.json": "mcpize.yaml"
  }
}
```

## Links

- [Website](https://mcpize.com)
- [mcpize.yaml Reference](https://mcpize.com/case/mcpize-yaml)
- [JSON Schema](https://raw.githubusercontent.com/mcpize/cli/main/schemas/mcpize.schema.json)
- [Headers MCPize sends to your server](docs/request-headers.md)

## License

MIT
