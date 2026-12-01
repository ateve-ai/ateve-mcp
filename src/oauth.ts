/**
 * OAuth protected-resource configuration and credential resolution.
 * This module deliberately does not cache credentials: Team membership and key
 * state must be checked by the configured resolver for every MCP request.
 */
import { z } from "zod";
import { isIP } from "node:net";
import { isAllowedInternalHttpOrigin, loadInternalHttpOrigins } from "./searchClient.js";
const DEFAULT_TIMEOUT_MS = 3_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
export class OAuthError extends Error {
    status;
    code;
    retryAfter;
    constructor(status, code, message, retryAfter?: string) {
        super(message);
        this.status = status;
        this.code = code;
        this.retryAfter = retryAfter;
        this.name = "OAuthError";
    }
}
function configError() {
    // Do not include an environment variable's value in startup errors.
    throw new Error("Invalid OAuth configuration.");
}
function nonEmptyEnv(value) {
    if (!value || value !== value.trim() || /[\r\n]/.test(value))
        configError();
    return value;
}
function isLoopback(hostname) {
    const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host === "::1")
        return true;
    return isIP(host) === 4 && host.split(".")[0] === "127";
}
function validateUrl(value, purpose = "issuer", internalHttpOrigins = loadInternalHttpOrigins()) {
    const raw = nonEmptyEnv(value);
    if (/[\u0000-\u001f\u007f]/.test(raw) || raw.includes("?") || raw.includes("#"))
        configError();
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        configError();
    }
    const allowsHttp = isLoopback(url.hostname)
        || (purpose === "resolver" && isAllowedInternalHttpOrigin(url, internalHttpOrigins));
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && allowsHttp))
        || url.username || url.password || url.search || url.hash)
        configError();
    if (purpose === "resource" && url.pathname !== "/" && url.pathname.endsWith("/"))
        configError();
    return url;
}
function parseTimeout(value) {
    if (value == null || value === "")
        return DEFAULT_TIMEOUT_MS;
    if (!/^\d+$/.test(value))
        configError();
    const timeout = Number(value);
    // Bound the value so a configuration typo cannot make every request hang.
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60_000)
        configError();
    return timeout;
}
const idSchema = z.string().max(256).refine((value) => value.trim().length > 0);
const bearerTokenSchema = z.string().min(1).max(8192).regex(/^[A-Za-z0-9\-._~+/]+=*$/);
/** Existing API-key deployments remain the default. Hybrid gates each OAuth tool by scope. */
export function loadOAuthConfig(env = process.env) {
    const mode = env.ATEVE_MCP_AUTH_MODE ?? "api_key";
    if (mode === "api_key")
        return undefined;
    if (mode !== "hybrid")
        configError();
    let internalHttpOrigins;
    try {
        internalHttpOrigins = loadInternalHttpOrigins(env.ATEVE_MCP_INTERNAL_HTTP_ORIGINS ?? "");
    }
    catch {
        configError();
    }
    const resourceUrl = validateUrl(env.ATEVE_MCP_RESOURCE_URL, "resource", internalHttpOrigins);
    validateUrl(env.ATEVE_OAUTH_ISSUER, "issuer", internalHttpOrigins);
    const resolveUrl = validateUrl(env.ATEVE_OAUTH_RESOLVE_URL, "resolver", internalHttpOrigins);
    const serviceToken = nonEmptyEnv(env.ATEVE_MCP_SERVICE_TOKEN);
    // A Bearer token cannot safely contain whitespace and must remain bounded.
    if (serviceToken.length < 32 || !bearerTokenSchema.safeParse(serviceToken).success)
        configError();
    // Resource is canonicalized by URL; issuer remains the exact configured value
    // because OAuth issuer matching is string-exact.
    const resource = resourceUrl.toString();
    const resourcePath = resourceUrl.pathname === "/" ? "" : resourceUrl.pathname;
    const metadataPath = `/.well-known/oauth-protected-resource${resourcePath}`;
    return {
        resource,
        issuer: env.ATEVE_OAUTH_ISSUER,
        resolveUrl: resolveUrl.toString(),
        serviceToken,
        scope: "search",
        supportedScopes: ["search", "fetch", "decisions"],
        mode,
        timeoutMs: parseTimeout(env.ATEVE_OAUTH_RESOLVE_TIMEOUT_MS),
        metadataPath,
        metadataUrl: new URL(metadataPath, resourceUrl.origin).toString(),
    };
}
const credentialSchema = z.object({
    active: z.literal(true),
    user_id: idSchema,
    team_id: idSchema,
    client_id: idSchema,
    resource: z.string().min(1),
    scopes: z.array(z.enum(["search", "fetch", "decisions"])).min(1).max(3)
        .refine(scopes => new Set(scopes).size === scopes.length),
    access_token_expires_at: z.string().datetime(),
    search_api_key: bearerTokenSchema,
    request_id: idSchema,
    grant_id: idSchema.optional(),
});
function safeRetryAfter(value) {
    // Forward only a bounded delta-seconds value, never a free-form upstream header.
    if (!value || !/^\d{1,5}$/.test(value))
        return undefined;
    const seconds = Number(value);
    return seconds <= 86_400 ? String(seconds) : undefined;
}
async function readBodyLimited(response) {
    const length = response.headers.get("content-length");
    if (length && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
        void response.body?.cancel().catch(() => undefined);
        throw new OAuthError(502, "oauth_resolver_protocol_error", "OAuth credential resolver returned an invalid response.");
    }
    if (!response.body)
        return "";
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > MAX_RESPONSE_BYTES) {
                try {
                    await reader.cancel();
                }
                catch { /* cancelling an untrusted peer is best-effort */ }
                throw new OAuthError(502, "oauth_resolver_protocol_error", "OAuth credential resolver returned an invalid response.");
            }
            chunks.push(value);
        }
    }
    finally {
        reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
}
function parseJson(body) {
    try {
        return JSON.parse(body);
    }
    catch {
        return undefined;
    }
}
function upstreamError(response, payload) {
    const retryAfter = safeRetryAfter(response.headers.get("retry-after"));
    const code = payload && typeof payload === "object" && !Array.isArray(payload)
        && "error" in payload && payload.error
        && typeof payload.error === "object"
        ? (payload.error.code) : undefined;
    const upstreamCode = typeof code === "string" ? code : undefined;
    if (response.status === 401 && upstreamCode === "invalid_token")
        return new OAuthError(401, "invalid_token", "OAuth access token is invalid or expired.");
    if (response.status === 403 && upstreamCode === "insufficient_scope")
        return new OAuthError(403, "insufficient_scope", "OAuth access token is not authorized for this resource.");
    if (response.status === 403 && upstreamCode === "team_unavailable")
        return new OAuthError(403, "team_unavailable", "OAuth access token is not authorized for this resource.");
    if (response.status === 403 && upstreamCode === "service_forbidden")
        return new OAuthError(502, "oauth_service_identity_invalid", "OAuth credential resolver rejected its service identity.");
    if (response.status === 401 && upstreamCode === "invalid_service_identity")
        return new OAuthError(502, "oauth_service_identity_invalid", "OAuth credential resolver rejected its service identity.");
    if (upstreamCode === "search_credential_unavailable")
        return new OAuthError(503, "search_credential_unavailable", "OAuth search credential is temporarily unavailable.");
    if (response.status === 429)
        return new OAuthError(429, "oauth_resolver_rate_limited", "OAuth credential resolver is rate limited.", retryAfter);
    if (response.status === 500 || response.status === 503)
        return new OAuthError(503, "oauth_resolver_unavailable", "OAuth credential resolver is temporarily unavailable.", retryAfter);
    return new OAuthError(502, "oauth_resolver_protocol_error", "OAuth credential resolver returned an invalid response.");
}
function validateCredential(value, config) {
    const parsed = credentialSchema.safeParse(value);
    if (!parsed.success
        || parsed.data.resource !== config.resource
        || !parsed.data.scopes.includes(config.scope)
        || !Number.isFinite(Date.parse(parsed.data.access_token_expires_at))
        || Date.parse(parsed.data.access_token_expires_at) <= Date.now()
        || /[\r\n]/.test(parsed.data.search_api_key)) {
        throw new OAuthError(502, "oauth_resolver_protocol_error", "OAuth credential resolver returned an invalid response.");
    }
    return parsed.data;
}
/** Resolve an OAuth access token into the per-Team Search API key for one request. */
export async function resolveCredential(config, accessToken, requestId, signal) {
    if (!bearerTokenSchema.safeParse(accessToken).success || !idSchema.safeParse(requestId).success) {
        throw new OAuthError(401, "invalid_token", "OAuth access token is invalid or expired.");
    }
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), config.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
    try {
        let response;
        try {
            response = await fetch(config.resolveUrl, {
                method: "POST",
                redirect: "error",
                signal: combined,
                headers: {
                    authorization: `Bearer ${config.serviceToken}`,
                    "content-type": "application/json",
                    "x-request-id": requestId,
                },
                body: JSON.stringify({ access_token: accessToken, resource: config.resource, required_scope: config.scope }),
            });
        }
        catch (error) {
            if (timeoutController.signal.aborted) {
                throw new OAuthError(503, "oauth_resolver_timeout", "OAuth credential resolver is temporarily unavailable.");
            }
            if (signal?.aborted)
                throw error;
            throw new OAuthError(503, "oauth_resolver_unavailable", "OAuth credential resolver is temporarily unavailable.");
        }
        let body;
        try {
            body = await readBodyLimited(response);
        }
        catch (error) {
            if (error instanceof OAuthError)
                throw error;
            if (timeoutController.signal.aborted) {
                throw new OAuthError(503, "oauth_resolver_timeout", "OAuth credential resolver is temporarily unavailable.");
            }
            if (signal?.aborted)
                throw error;
            throw new OAuthError(503, "oauth_resolver_unavailable", "OAuth credential resolver is temporarily unavailable.");
        }
        const payload = parseJson(body);
        if (response.status !== 200)
            throw upstreamError(response, payload);
        return validateCredential(payload, config);
    }
    finally {
        clearTimeout(timer);
    }
}
