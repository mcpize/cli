# Changelog

All notable changes to MCPize CLI.

## [1.4.0] - 2026-12-19

### Added
- `mcpize dev --events` lists local event names and delivery modes without starting a subscription.
- `mcpize init` uses one GitHub snapshot for both its menu and project files, including TypeScript and Python polling examples and the ChatGPT webhook clock.

### Fixed
- Exclude local environment files from deploy and analyze archives at every depth. Preserve `.env.example` unless explicitly excluded.
- Keep secrets, symlinks, build output and local project links out of template copies. Ignore the parent project's `.env` when selecting and running templates.
- Resolve `--dir` and `--from-file` before post-init. Prevent overwriting existing projects, require a specification for OpenAPI and report failed setup or installation with a nonzero exit.
- Check MCP responses during startup and support modern discovery alongside legacy initialization. Read Dockerfiles correctly in `doctor`.

### Compatibility
- The PHP starter has been retired. Existing PHP deployments and manifests retain their legacy behavior.
- The CLI requires Node.js 20.19+ to match the minimum required by its dependencies.

## [1.3.0] - 2026-12-03

### Added
- `mcpize install <slug>` - Add a marketplace MCP server to your MCP client
  - `--client <id>` - `claude-code` (runs `claude mcp add --scope user`), `codex` (runs `codex mcp add`), `cursor` (edits `~/.cursor/mcp.json`), `vscode` (prints the entry), `claude-desktop` (prints the connector link); asked interactively when omitted
  - URL-only by default: the client signs in with MCPize OAuth and no key is stored
  - `--auth auto|oauth|key` - API key mode for x402-priced servers or on request (Claude Code and Cursor)
  - `--header "Name: value"` - Headers for free servers hosted by their publisher (repeatable)
  - `--skip-subscription-check` - Install a paid server without the subscription check
  - `--name`, `--force`, `--dry-run`, `--json` (one JSON document, never prompts)
  - `--allow-endpoint-override` - Allow writing credentials while `MCPIZE_*` endpoint overrides are set
  - Safe config edits: comments and other servers kept, owner-only backup (newest 5 kept), atomic write, refuses unparseable files
  - Re-running the same install reports "already installed"; a different entry is never replaced without `--force` or a confirmation
  - Documented exit codes 0-9 and 130 for scripts and AI agents

### Security
- `mcpize install` ignores every value loaded from a `.env` file in the current directory (for itself and the client CLIs it runs), and never prints keys or header values

## [1.0.49] - 2026-03-17

### Added
- `mcpize run` - Call MCP server tools directly from the CLI via REST API
  - `mcpize run <server>` - List available tools
  - `mcpize run <server>/<tool> '{...}'` - Call a tool with inline JSON
  - `-s, --set <key=value>` - Set arguments as key=value pairs (repeatable, dot notation for nested)
  - `-f, --file <path>` - Read arguments from JSON file (`-` for stdin)
  - `-j, --json` - Raw JSON output (pipeable to jq)
  - `-k, --api-key <key>` - Use API key instead of session (for CI/CD)
  - `--dry-run` - Preview request without executing
  - `-v, --verbose` - Show request/response headers and timing
  - Stdin pipe support: `echo '{}' | mcpize run server/tool`

## [1.0.47] - 2026-03-16

### Added
- `mcpize publish` - Manage marketplace listing from the CLI
  - `--auto` - Full autopilot: generate SEO, logo, mark free, publish
  - `--auto --pricing "..."` - Autopilot with AI-generated paid pricing tiers
  - `--generate-seo` - AI generates display name, category, tags, description
  - `--free` - Mark server as free for everyone
  - `--pricing <description>` - AI generates pricing tiers from natural language
  - `--generate-logo` - AI generates server logo
  - `--show` - Show current listing status (SEO, pricing)
  - `--unpublish` - Take down from marketplace
  - Interactive mode (no flags) walks through each step
- `mcpize deploy --skip-wizard` - Skip post-deploy setup wizard
- Shared `command-utils.ts` with `requireAuth()` and `resolveServerId()` for DRY
- `generateLogo()` and `saveLogoUrl()` API functions
- `logo_url` support in `update-server` edge function (with HTTPS validation)
- `publish` route in `hosting-deploy` edge function

### Changed
- `setupMonetization()` and `setupSEO()` exported from `post-deploy-wizard.ts` for reuse

## [1.0.40] - 2025-02-11

### Added
- **Rich output for `mcpize analyze`**: Now shows detection summary with confidence level, warnings, detected secrets/credentials, and private registry hints
- Confidence bar visualization (e.g., `████████░░ 85% (High)`)
- Color-coded confidence levels: green (high), yellow (medium), red (low)
- Low confidence prompts user to review before saving
- Private npm registry detection triggers NPM_TOKEN hint

### Changed
- `analyzeProject()` API now returns rich `AnalyzeResult` with full detection metadata
- Simplified terminal output format to avoid ANSI alignment issues

## [1.0.15] - 2025-12-06

### Added
- `mcpize delete` - Delete an MCP server permanently
  - Interactive server selection or `--server <id>`
  - Safety confirmation: type server slug to confirm
  - `--force` flag for CI/automation (requires `--server`)
  - Validates no active subscriptions before deletion
  - Cleans up storage (logos) before deletion

## [1.0.14] - 2025-12-05

### Added
- Multi-runtime support for `mcpize init`:
  - Python projects: auto-detect `pyproject.toml`, use `uv sync`
  - PHP projects: auto-detect `composer.json`, use `composer install`
  - Runtime-specific "Next steps" instructions
- New templates:
  - `python/openapi` - Generate MCP server from OpenAPI spec using FastMCP
  - `php/default` - PHP MCP server using official mcp/sdk

### Changed
- Dependency installation now detects project type automatically
- "Next steps" output shows correct commands for each runtime

## [1.0.13] - 2025-12-02

### Fixed
- Remove internal GCP URL from rollback output (security)

## [1.0.12] - 2025-12-02

### Added
- `mcpize rollback` - Rollback to previous deployment
  - `--to <deployment_id>` - Rollback to specific deployment
  - `--steps <n>` - Rollback N deployments back (default: 1)
  - `--reason <reason>` - Add rollback reason
  - `-y, --yes` - Skip confirmation prompt

## [1.0.11] - 2025-12-02

### Fixed
- `mcpize logs --help` now shows accurate description for `-f` option

## [1.0.10] - 2025-12-02

### Changed
- `mcpize logs -f` polling interval changed from 2s to 10s (Cloud Logging has ~30s delay)
- Better messaging for follow mode: shows polling interval and delay warning

## [1.0.9] - 2025-12-02

### Fixed
- `mcpize --version` now shows correct version from package.json

## [1.0.8] - 2025-12-02

### Added
- `mcpize logs -f` / `--follow` - Log streaming with polling

## [1.0.7] - 2025-12-02

### Added
- `mcpize dev` - Local development server with hot reload
  - Auto-detects runtime (TypeScript, Python, PHP)
  - Loads environment variables from `.env` / `.env.local`
  - MCP Inspector integration (opens in browser)
  - Configurable port via `--port`

## [1.0.6] - 2025-12-01

### Added
- Pre-deploy validation: detect hardcoded ports (warns if not using `process.env.PORT`)
- Pre-deploy validation: detect missing secrets (scans code for `process.env.XXX`)
- Modular error analyzers architecture for multi-runtime support (Node.js, Python)
- Runtime-specific error analysis with actionable suggestions on deploy failure

### Changed
- `mcpize status` now shows public URLs (Marketplace + Gateway) instead of internal GCP URL
- Status cache TTL reduced from 5 minutes to 1 minute

## [1.0.5] - 2024-11-30

### Added
- Auto-discover MCP capabilities (tools, resources, prompts) after successful deploy
- Post-deploy wizard with monetization and SEO setup prompts

### Fixed
- Improved error logging for MCP discovery

## [1.0.1] - 2024-11-29

### Added
- `whoami` API validation with better auth error messages

## [1.0.0] - 2024-11-28

### Added
- `mcpize init` - Project scaffolding with TypeScript and OpenAPI templates
- `mcpize login` / `logout` / `whoami` - Authentication with auto-refresh tokens
- `mcpize deploy` - Deploy with auto-create server, `--yes`, `--wait`, `--notes`
- `mcpize status` - Server info, deployments, stats
- `mcpize logs` - Log streaming with `--type`, `--severity`, `--since` filters
- `mcpize secrets` - Secret management (`list`, `set`, `delete`, `export`)
- `mcpize doctor` - Comprehensive diagnostics
- `mcpize link` - Link project to existing server
