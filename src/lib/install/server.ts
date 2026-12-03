/**
 * Server lookup parsing and classification (pure).
 *
 * The HTTP call itself belongs to the command layer: it fetches
 * buildServerLookupUrl(...) with the anon key and passes the JSON body to
 * parseServerLookupResponse().
 */

import { z } from "zod";
import {
  InstallError,
  type InstallTarget,
  type InstallWarning,
  type PerUserCredential,
  type PublisherHeader,
  type ServerKind,
  type ServerRecord,
} from "./types.js";
import { isValidHeaderName, sanitizeText, SLUG_RE } from "./validate.js";

/** The production gateway domain. Never taken from the environment. */
export const CANONICAL_GATEWAY_DOMAIN = "mcpize.run";

/** Narrow PostgREST select (DESIGN §5.1). Never selects oauth_config or the whole manifest. */
export const SERVER_SELECT = [
  "id",
  "slug",
  "name",
  "is_free",
  "proxied",
  "deployment_type",
  "endpoint_url",
  "hosting_url",
  "transport_type",
  "custom_headers",
  "pricing",
  "listed",
  "review_status",
  "credentials_mode:detected_manifest->>credentials_mode",
  "credentials:detected_manifest->credentials",
  "manifest_pricing:detected_manifest->pricing",
].join(",");

const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 300;

/** Build the anon PostgREST lookup URL. `slug` must already be validated. */
export function buildServerLookupUrl(supabaseUrl: string, slug: string): string {
  if (!SLUG_RE.test(slug)) {
    throw new InstallError("INVALID_SLUG", "Invalid server slug.");
  }
  const base = supabaseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({
    slug: `eq.${slug}`,
    status: "eq.active",
    select: SERVER_SELECT,
  });
  return `${base}/rest/v1/servers?${params.toString()}`;
}

export const serverRecordSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().nullable(),
  is_free: z.boolean(),
  proxied: z.boolean().nullable(),
  deployment_type: z.string().nullable(),
  endpoint_url: z.string().nullable(),
  hosting_url: z.string().nullable(),
  transport_type: z.string().nullable(),
  custom_headers: z.unknown(),
  pricing: z.unknown(),
  listed: z.boolean().nullable(),
  review_status: z.string().nullable(),
  credentials_mode: z.string().nullable(),
  credentials: z.unknown(),
  manifest_pricing: z.unknown(),
});

/**
 * Validate a PostgREST response body. Returns null for an empty array
 * (SERVER_NOT_FOUND is the caller's call). A shape mismatch throws INTERNAL so a
 * column rename fails loudly instead of installing something wrong.
 */
export function parseServerLookupResponse(body: unknown, slug: string): ServerRecord | null {
  if (!Array.isArray(body)) {
    throw new InstallError(
      "INTERNAL",
      "MCPize returned an unexpected response for the server lookup. Update the CLI and try again.",
    );
  }
  if (body.length === 0) return null;
  const parsed = serverRecordSchema.safeParse(body[0]);
  if (!parsed.success) {
    throw new InstallError(
      "INTERNAL",
      "MCPize returned a server record this CLI doesn't understand. Update the CLI and try again.",
      { fields: parsed.error.issues.map((issue) => issue.path.join(".")).slice(0, 10) },
    );
  }
  if (parsed.data.slug !== slug) {
    throw new InstallError("INTERNAL", "MCPize returned a different server than requested.");
  }
  return parsed.data as ServerRecord;
}

// ============================================
// Endpoint resolution
// ============================================

/** host:port or host, lowercase letters, digits, dots and hyphens. */
const GATEWAY_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i;

/** `https://<slug>.<domain>` with no trailing slash (matches the site and the OAuth `resource`). */
export function buildGatewayUrl(slug: string, gatewayDomain: string): string {
  if (!SLUG_RE.test(slug)) {
    throw new InstallError("INVALID_SLUG", "Invalid server slug.");
  }
  if (!GATEWAY_DOMAIN_RE.test(gatewayDomain)) {
    throw new InstallError(
      "USAGE",
      "MCPIZE_GATEWAY_DOMAIN isn't a valid host name.",
    );
  }
  return `https://${slug}.${gatewayDomain.toLowerCase()}`;
}

function stripPort(domain: string): string {
  return domain.toLowerCase().replace(/:\d+$/, "");
}

/** True when `hostname` is a gateway domain or any subdomain of one (apex included). */
export function isGatewayHost(hostname: string, gatewayDomains: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return gatewayDomains.some((d) => {
    const domain = stripPort(d).replace(/\.+$/, "");
    return domain.length > 0 && (host === domain || host.endsWith(`.${domain}`));
  });
}

/**
 * Normalise a publisher-supplied external endpoint (critique I6). Returns
 * `url.href`, the only form we ever write or print. Throws SERVER_MISCONFIGURED.
 */
export function normalizeExternalEndpoint(
  raw: string | null,
  gatewayDomains: readonly string[],
  serverName: string,
  pageUrl: string,
): string {
  const misconfigured = (reason: string) =>
    new InstallError(
      "SERVER_MISCONFIGURED",
      `${serverName} can't be installed right now: its endpoint isn't set up correctly. Report it at ${pageUrl}`,
      { reason, page_url: pageUrl },
    );
  if (!raw) throw misconfigured("missing_endpoint");
  // Whitespace or control characters anywhere: never let URL parsing quietly fix them.
  if (/[\u0000- \u007f-\u009f]/.test(raw)) throw misconfigured("invalid_characters");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw misconfigured("invalid_url");
  }
  if (url.protocol !== "https:") throw misconfigured("not_https");
  if (url.username !== "" || url.password !== "") throw misconfigured("userinfo");
  if (url.hostname === "") throw misconfigured("invalid_url");
  if (isGatewayHost(url.hostname, gatewayDomains)) throw misconfigured("self_reference");
  return url.href;
}

// ============================================
// Classification
// ============================================

export interface ClassifyOptions {
  /** Effective gateway domain (env override or default). */
  gatewayDomain: string;
  /** Web app base URL, e.g. https://mcpize.com */
  webUrl: string;
}

export function serverKindOf(record: ServerRecord): ServerKind {
  if (!record.is_free) return "gateway-paid";
  if (!record.proxied && record.deployment_type !== "openapi_proxy") return "external";
  return "gateway-free";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Mirrors the gateway exactly: `!!server.pricing || !!server.detected_manifest?.pricing`. */
function hasPricing(value: unknown): boolean {
  return Boolean(value);
}

/** `custom_headers` is `{ <name>: { required, description, example } }`. `example` is never used. */
export function extractPublisherHeaders(
  raw: unknown,
  serverName: string,
  pageUrl: string,
): PublisherHeader[] {
  if (!isPlainObject(raw)) return [];
  const out: PublisherHeader[] = [];
  for (const [name, spec] of Object.entries(raw)) {
    const required = isPlainObject(spec) && spec.required === true;
    if (!isValidHeaderName(name)) {
      if (required) {
        throw new InstallError(
          "SERVER_MISCONFIGURED",
          `${serverName} can't be installed right now: it requires a header with an invalid name. Report it at ${pageUrl}`,
          { reason: "invalid_header_name", page_url: pageUrl },
        );
      }
      continue;
    }
    const description =
      isPlainObject(spec) && typeof spec.description === "string" && spec.description.trim()
        ? sanitizeText(spec.description.trim(), MAX_DESCRIPTION_LENGTH)
        : undefined;
    out.push(description ? { name, required, description } : { name, required });
  }
  return out;
}

/** Only for credentials_mode === "per_user". Names are sanitised; required must be `true`. */
export function extractPerUserCredentials(mode: string | null, raw: unknown): PerUserCredential[] {
  if (mode !== "per_user" || !Array.isArray(raw)) return [];
  const out: PerUserCredential[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.name !== "string") continue;
    const name = sanitizeText(item.name.trim(), 80);
    if (!name) continue;
    out.push({ name, required: item.required === true });
  }
  return out;
}

/**
 * Turn a server record into an install target. Pure: the gateway domain and web
 * URL are passed in. Throws SERVER_MISCONFIGURED for unusable external servers.
 */
export function classifyServer(record: ServerRecord, opts: ClassifyOptions): InstallTarget {
  const slug = record.slug;
  if (!SLUG_RE.test(slug)) {
    throw new InstallError("INTERNAL", "MCPize returned a server with an invalid slug.");
  }
  const webUrl = opts.webUrl.replace(/\/+$/, "");
  const pageUrl = `${webUrl}/mcp/${slug}`;
  const setupUrl = `${webUrl}/servers/${slug}/setup`;
  const displayName = sanitizeText((record.name ?? "").trim(), MAX_NAME_LENGTH) || slug;
  const kind = serverKindOf(record);
  const gatewayDomains = [...new Set([opts.gatewayDomain, CANONICAL_GATEWAY_DOMAIN])];

  let endpoint: string;
  let publisherHeaders: PublisherHeader[] = [];
  if (kind === "external") {
    endpoint = normalizeExternalEndpoint(record.endpoint_url, gatewayDomains, displayName, pageUrl);
    if (record.transport_type !== "streamable_http") {
      throw new InstallError(
        "SERVER_MISCONFIGURED",
        `${displayName} uses a transport the installer doesn't support yet. Report it at ${pageUrl}`,
        { reason: "unsupported_transport", page_url: pageUrl },
      );
    }
    publisherHeaders = extractPublisherHeaders(record.custom_headers, displayName, pageUrl);
  } else {
    endpoint = buildGatewayUrl(slug, opts.gatewayDomain);
  }

  return {
    id: record.id,
    slug,
    name: displayName,
    kind,
    endpoint,
    viaGateway: kind !== "external",
    x402: hasPricing(record.pricing) || hasPricing(record.manifest_pricing),
    perUserCredentials: extractPerUserCredentials(record.credentials_mode, record.credentials),
    publisherHeaders,
    listed: record.listed === true && record.review_status === "approved",
    setupUrl,
    pageUrl,
  };
}

/** Post-install notices derived from the target alone (DESIGN §3.4). */
export function targetNotices(target: InstallTarget): {
  warnings: InstallWarning[];
  nextSteps: string[];
} {
  const warnings: InstallWarning[] = [];
  const nextSteps: string[] = [];
  if (!target.listed) {
    warnings.push({
      code: "UNLISTED",
      message: "This server isn't listed on the marketplace. Make sure you trust the publisher.",
    });
  }
  if (target.kind === "external") {
    warnings.push({
      code: "THIRD_PARTY",
      message: "Runs on the publisher's own host, not through MCPize.",
    });
  }
  const required = target.perUserCredentials.filter((c) => c.required).map((c) => c.name);
  if (required.length > 0) {
    const message = `Add your ${required.join(", ")} at ${target.setupUrl}. Calls that need them fail until you do.`;
    warnings.push({ code: "PER_USER_CREDENTIALS", message });
    nextSteps.push(message);
  }
  return { warnings, nextSteps };
}
