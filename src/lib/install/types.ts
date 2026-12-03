/**
 * Shared types for `mcpize install`.
 *
 * Everything here is data only. Effects (fs, spawn, network, prompts) live in
 * the command layer and are injected into the pure modules.
 */

// ============================================
// Clients
// ============================================

export const CLIENT_IDS = [
  "claude-code",
  "codex",
  "cursor",
  "vscode",
  "claude-desktop",
] as const;

export type ClientId = (typeof CLIENT_IDS)[number];

/** cli: run the client's own CLI. file: our safe JSON writer. manual: print steps only. */
export type ClientMethod = "cli" | "file" | "manual";

// ============================================
// Server and auth
// ============================================

export type ServerKind = "external" | "gateway-free" | "gateway-paid";

export const AUTH_FLAGS = ["auto", "oauth", "key"] as const;
export type AuthFlag = (typeof AUTH_FLAGS)[number];

export type AuthMode = "url_only" | "api_key" | "publisher_headers";

/** How the subscription is checked before writing anything. */
export type SubscriptionCheck = "none" | "setup_status" | "ensure";

export type SubscriptionState = "active" | "not_checked" | "not_required";

export type SecretStored = "none" | "config_file" | "env_var_reference";

/** Raw row from `GET /rest/v1/servers` (see server.ts SERVER_SELECT). */
export interface ServerRecord {
  id: string;
  slug: string;
  name: string | null;
  is_free: boolean;
  proxied: boolean | null;
  deployment_type: string | null;
  endpoint_url: string | null;
  hosting_url: string | null;
  transport_type: string | null;
  custom_headers: unknown;
  pricing: unknown;
  listed: boolean | null;
  review_status: string | null;
  credentials_mode: string | null;
  credentials: unknown;
  manifest_pricing: unknown;
}

export interface PublisherHeader {
  /** Validated header token, as the publisher declared it. */
  name: string;
  required: boolean;
  /** Sanitised (control characters stripped). */
  description?: string;
}

export interface PerUserCredential {
  /** Sanitised. */
  name: string;
  required: boolean;
}

export interface InstallTarget {
  id: string;
  slug: string;
  /** Display name, sanitised (no control characters). Falls back to the slug. */
  name: string;
  kind: ServerKind;
  /** Gateway root (`https://<slug>.<domain>`) or the normalised `endpoint_url` for "external". */
  endpoint: string;
  viaGateway: boolean;
  x402: boolean;
  /** Only populated when credentials_mode === "per_user". */
  perUserCredentials: PerUserCredential[];
  /** Only populated for "external". */
  publisherHeaders: PublisherHeader[];
  /** listed && review_status === "approved" */
  listed: boolean;
  setupUrl: string;
  pageUrl: string;
}

export interface ParsedHeader {
  name: string;
  value: string;
}

export interface AuthPlan {
  mode: AuthMode;
  subscriptionCheck: SubscriptionCheck;
  /** Initial state. The command layer sets "active" after a successful check. */
  subscription: SubscriptionState;
  /** Publisher header values to write (secrets). Empty unless mode === "publisher_headers". */
  headers: Record<string, string>;
  secretStored: SecretStored;
  warnings: InstallWarning[];
}

// ============================================
// Warnings
// ============================================

export type WarningCode =
  | "UNLISTED"
  | "THIRD_PARTY"
  | "X402_PAID_TOOLS"
  | "OAUTH_WONT_TRIGGER"
  | "ORG_ENTITLEMENT"
  | "MODE_TIGHTENED"
  | "CLIENT_DIR_CREATED"
  | "SUBSCRIPTION_NOT_CHECKED"
  | "PER_USER_CREDENTIALS"
  | "SIGN_IN_INCOMPLETE"
  | "SECRET_IN_SYMLINK_TARGET"
  | "WSL_WINDOWS_CLIENT"
  | "ENV_OVERRIDE_IGNORED"
  | "ENDPOINT_OVERRIDE_ACTIVE"
  | "OUTPUT_WITHHELD";

export interface InstallWarning {
  code: WarningCode;
  message: string;
}

// ============================================
// Errors and exit codes
// ============================================

export const EXIT_CODES = {
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  AUTH_REQUIRED: 3,
  NOT_SUBSCRIBED: 4,
  NOT_FOUND: 5,
  ENTRY_EXISTS: 6,
  CLIENT_NOT_FOUND: 7,
  CONFIG_UNSAFE: 8,
  ACTION_REQUIRED: 9,
  CANCELLED: 130,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export type ErrorCode =
  // exit 1
  | "NETWORK_ERROR"
  | "CLIENT_COMMAND_FAILED"
  | "INTERNAL"
  // exit 2
  | "USAGE"
  | "INVALID_SLUG"
  | "INVALID_NAME"
  | "INVALID_HEADER"
  | "UNKNOWN_CLIENT"
  | "CLIENT_REQUIRED"
  | "HEADER_REQUIRED"
  | "HEADER_NOT_ALLOWED"
  | "KEY_NOT_AVAILABLE"
  | "CLIENT_UNSUPPORTED_FOR_SERVER"
  | "ENDPOINT_OVERRIDE_REFUSED"
  // exit 3
  | "AUTH_REQUIRED"
  // exit 4
  | "NOT_SUBSCRIBED"
  // exit 5
  | "SERVER_NOT_FOUND"
  | "SERVER_MISCONFIGURED"
  // exit 6
  | "ENTRY_EXISTS"
  // exit 7
  | "CLIENT_NOT_FOUND"
  // exit 8
  | "CONFIG_UNREADABLE"
  | "CONFIG_CHANGED_DURING_INSTALL"
  | "CONFIG_WRITE_FAILED"
  // exit 9
  | "ACTION_REQUIRED"
  // exit 130
  | "CANCELLED";

export const ERROR_EXIT_CODES: Record<ErrorCode, ExitCode> = {
  NETWORK_ERROR: EXIT_CODES.FAILURE,
  CLIENT_COMMAND_FAILED: EXIT_CODES.FAILURE,
  INTERNAL: EXIT_CODES.FAILURE,
  USAGE: EXIT_CODES.USAGE,
  INVALID_SLUG: EXIT_CODES.USAGE,
  INVALID_NAME: EXIT_CODES.USAGE,
  INVALID_HEADER: EXIT_CODES.USAGE,
  UNKNOWN_CLIENT: EXIT_CODES.USAGE,
  CLIENT_REQUIRED: EXIT_CODES.USAGE,
  HEADER_REQUIRED: EXIT_CODES.USAGE,
  HEADER_NOT_ALLOWED: EXIT_CODES.USAGE,
  KEY_NOT_AVAILABLE: EXIT_CODES.USAGE,
  CLIENT_UNSUPPORTED_FOR_SERVER: EXIT_CODES.USAGE,
  ENDPOINT_OVERRIDE_REFUSED: EXIT_CODES.USAGE,
  AUTH_REQUIRED: EXIT_CODES.AUTH_REQUIRED,
  NOT_SUBSCRIBED: EXIT_CODES.NOT_SUBSCRIBED,
  SERVER_NOT_FOUND: EXIT_CODES.NOT_FOUND,
  SERVER_MISCONFIGURED: EXIT_CODES.NOT_FOUND,
  ENTRY_EXISTS: EXIT_CODES.ENTRY_EXISTS,
  CLIENT_NOT_FOUND: EXIT_CODES.CLIENT_NOT_FOUND,
  CONFIG_UNREADABLE: EXIT_CODES.CONFIG_UNSAFE,
  CONFIG_CHANGED_DURING_INSTALL: EXIT_CODES.CONFIG_UNSAFE,
  CONFIG_WRITE_FAILED: EXIT_CODES.CONFIG_UNSAFE,
  ACTION_REQUIRED: EXIT_CODES.ACTION_REQUIRED,
  CANCELLED: EXIT_CODES.CANCELLED,
};

/** Values in details are rendered into --json as-is, so they must never hold a secret. */
export type ErrorDetails = Record<string, unknown>;

export class InstallError extends Error {
  readonly code: ErrorCode;
  readonly exitCode: ExitCode;
  readonly details: ErrorDetails;

  constructor(code: ErrorCode, message: string, details: ErrorDetails = {}) {
    super(message);
    this.name = "InstallError";
    this.code = code;
    this.exitCode = ERROR_EXIT_CODES[code];
    this.details = details;
  }
}

export function isInstallError(value: unknown): value is InstallError {
  return value instanceof InstallError;
}

// ============================================
// Result and --json document (DESIGN §9.4)
// ============================================

export type InstallStatus =
  | "installed"
  | "replaced"
  | "already_installed"
  | "dry_run"
  | "manual";

export type ChangeAction =
  | "create_file"
  | "add_entry"
  | "replace_entry"
  | "noop"
  | "cli_add"
  | "cli_replace"
  | "none";

export type JsonObject = { [key: string]: unknown };

/**
 * Result of a successful run. Field names match the --json document so the
 * renderer does no mapping. `change.entry` and `change.command` must already be
 * redacted; json-doc.ts redacts them again defensively.
 */
export interface InstallResult {
  status: InstallStatus;
  server: {
    slug: string;
    name: string;
    id: string;
    endpoint: string;
    via_gateway: boolean;
    listed: boolean;
    kind: ServerKind;
    x402: boolean;
  };
  client: { id: ClientId; label: string; method: ClientMethod };
  entry_name: string;
  auth: {
    mode: AuthMode;
    secret_stored: SecretStored;
    env_var: string | null;
    subscription: SubscriptionState;
    organization_id: string | null;
  };
  change: {
    action: ChangeAction;
    path: string | null;
    backup_path: string | null;
    command: string[] | null;
    entry: JsonObject | null;
  };
  manual: { steps: string[]; link: string | null; path?: string | null } | null;
  next_steps: string[];
  warnings: InstallWarning[];
}

export const JSON_SCHEMA_VERSION = 1;

export type InstallJsonSuccess = {
  schema_version: typeof JSON_SCHEMA_VERSION;
  ok: true;
} & InstallResult;

/** Success summary printed when the full document failed the secret check. */
export interface InstallJsonWithheld {
  schema_version: typeof JSON_SCHEMA_VERSION;
  ok: true;
  status: InstallStatus;
  client: InstallResult["client"];
  entry_name: string;
  change: Pick<InstallResult["change"], "action" | "path" | "backup_path">;
  warnings: InstallWarning[];
}

export interface InstallJsonFailure {
  schema_version: typeof JSON_SCHEMA_VERSION;
  ok: false;
  error: {
    code: ErrorCode;
    exit_code: ExitCode;
    message: string;
    details: ErrorDetails;
  };
}

export type InstallJsonDocument = InstallJsonSuccess | InstallJsonFailure;
