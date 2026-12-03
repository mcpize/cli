/**
 * MCPize API calls for `mcpize install`.
 *
 * - Server lookup: anon PostgREST read with the narrow select (DESIGN §5.1).
 *   No user token is ever sent there.
 * - Subscription check (url_only): read-only `get-setup-status?slug=` (critique M1).
 * - Key retrieval (api_key): `regenerate-api-key` with action "ensure" only.
 *
 * Both authenticated calls need a Supabase session JWT. CLI tokens (mcpz_) are
 * rejected by those functions today, so the caller degrades with a precise
 * message before calling (SCOPE-V1).
 */

import { z } from "zod";
import { getValidToken } from "../auth.js";
import { APIError, withRetry } from "../api.js";
import { getFunctionsUrl, getSupabaseAnonKey, getSupabaseUrl } from "../config.js";
import { buildEnsureKeyBody } from "./auth.js";
import { buildServerLookupUrl, parseServerLookupResponse } from "./server.js";
import { InstallError, type ServerRecord } from "./types.js";

export type TokenKind = "session" | "cli-token" | "none";

export interface EnsuredKey {
  apiKey: string;
  organizationId: string | null;
}

/** Outcome of an authenticated call, mapped to messages by the orchestrator. */
export type AuthCallFailure = "unauthorized" | "forbidden" | "not_found";

export class PlatformAuthError extends Error {
  constructor(readonly kind: AuthCallFailure) {
    super(kind);
    this.name = "PlatformAuthError";
  }
}

export interface PlatformApi {
  lookupServer(slug: string): Promise<ServerRecord | null>;
  tokenKind(): Promise<TokenKind>;
  /** true/false from get-setup-status. Throws PlatformAuthError on 401/403/404. */
  hasSubscription(slug: string): Promise<boolean>;
  /** regenerate-api-key {action:"ensure"}. Throws PlatformAuthError on 401/403/404. */
  ensureKey(serverId: string): Promise<EnsuredKey>;
}

export interface PlatformApiOptions {
  fetchImpl?: typeof fetch;
  getToken?: () => Promise<string | null>;
  supabaseUrl?: () => string;
  functionsUrl?: () => string;
  anonKey?: () => string;
  /** Retry wrapper; tests pass an identity function to avoid backoff sleeps. */
  retry?: <T>(fn: () => Promise<T>) => Promise<T>;
}

const REQUEST_TIMEOUT_MS = 20_000;

/** Characters an API key may contain; anything else could break argv or a header. */
const API_KEY_RE = /^[A-Za-z0-9_-]{8,256}$/;

const setupStatusSchema = z.object({ hasSubscription: z.boolean() });
const ensureSchema = z.object({
  api_key: z.string(),
  organization_id: z.string().nullable().optional(),
});

function networkError(): InstallError {
  return new InstallError("NETWORK_ERROR", "Can't reach MCPize. Check your connection and try again.");
}

export function tokenKindOf(token: string | null): TokenKind {
  if (!token) return "none";
  return token.startsWith("mcpz_") ? "cli-token" : "session";
}

export function createPlatformApi(opts: PlatformApiOptions = {}): PlatformApi {
  const doFetch = opts.fetchImpl ?? fetch;
  const getToken = opts.getToken ?? getValidToken;
  const supabaseUrl = opts.supabaseUrl ?? getSupabaseUrl;
  const functionsUrl = opts.functionsUrl ?? getFunctionsUrl;
  const anonKey = opts.anonKey ?? getSupabaseAnonKey;
  const retry = opts.retry ?? (<T>(fn: () => Promise<T>) => withRetry(fn));

  /** fetch with timeout; network failures and 429/5xx become NETWORK_ERROR after retries. */
  async function request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await retry(async () => {
        const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (res.status === 429 || res.status >= 500) {
          // Drain the body so the connection can be reused; its content is never shown.
          await res.text().catch(() => "");
          // APIError lets withRetry back off on 429/503/504 like the rest of the CLI.
          throw new APIError(`HTTP ${res.status}`, res.status, undefined, true);
        }
        return res;
      });
    } catch (error) {
      if (error instanceof InstallError) throw error;
      throw networkError();
    }
  }

  async function readJson(res: Response, what: string): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      throw new InstallError("INTERNAL", `MCPize returned an unreadable response for the ${what}.`);
    }
  }

  async function sessionToken(): Promise<string> {
    const token = await getToken();
    if (!token) throw new PlatformAuthError("unauthorized");
    return token;
  }

  function failureFor(status: number): PlatformAuthError | InstallError {
    if (status === 401) return new PlatformAuthError("unauthorized");
    if (status === 403) return new PlatformAuthError("forbidden");
    if (status === 404) return new PlatformAuthError("not_found");
    return new InstallError("INTERNAL", `MCPize answered with HTTP ${status}. Try again later.`);
  }

  return {
    async lookupServer(slug) {
      const url = buildServerLookupUrl(supabaseUrl(), slug);
      const key = anonKey();
      const res = await request(url, {
        method: "GET",
        headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" },
      });
      if (!res.ok) {
        throw new InstallError(
          "INTERNAL",
          `MCPize answered the server lookup with HTTP ${res.status}. Try again later.`,
        );
      }
      return parseServerLookupResponse(await readJson(res, "server lookup"), slug);
    },

    async tokenKind() {
      return tokenKindOf(await getToken());
    },

    async hasSubscription(slug) {
      const token = await sessionToken();
      const url = `${functionsUrl().replace(/\/+$/, "")}/get-setup-status?${new URLSearchParams({ slug })}`;
      const res = await request(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (!res.ok) throw failureFor(res.status);
      const parsed = setupStatusSchema.safeParse(await readJson(res, "subscription check"));
      if (!parsed.success) {
        throw new InstallError("INTERNAL", "MCPize returned an unexpected subscription status. Update the CLI and try again.");
      }
      return parsed.data.hasSubscription;
    },

    async ensureKey(serverId) {
      const token = await sessionToken();
      const url = `${functionsUrl().replace(/\/+$/, "")}/regenerate-api-key`;
      const res = await request(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        // Always action "ensure": without it the function rotates the key.
        body: JSON.stringify(buildEnsureKeyBody(serverId)),
      });
      if (!res.ok) throw failureFor(res.status);
      const parsed = ensureSchema.safeParse(await readJson(res, "API key request"));
      if (!parsed.success || !API_KEY_RE.test(parsed.data.api_key)) {
        throw new InstallError("INTERNAL", "MCPize returned an API key this CLI can't use. Update the CLI and try again.");
      }
      return { apiKey: parsed.data.api_key, organizationId: parsed.data.organization_id ?? null };
    },
  };
}
