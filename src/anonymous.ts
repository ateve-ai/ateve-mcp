/**
 * Anonymous (keyless) MCP access configuration, IP-based rate limiting,
 * and structured MCP tool-call telemetry logging.
 */
import { createHash } from "node:crypto";
import type { Request } from "express";

export const MCP_VERSION = "0.4.0";
export const MCP_USER_AGENT = `ateve-mcp/${MCP_VERSION}`;

export type McpAuthMode = "anonymous" | "api_key" | "oauth" | "stdio";
export type RateLimitType = "qps" | "daily_quota";
export type RateLimitBackend = "valkey" | "memory";

export interface AnonymousConfig {
  freeTierApiKey: string;
  dailyLimit: number;
  qpsLimit: number;
  signupUrl: string;
}

export interface RateLimitResult {
  allowed: boolean;
  limitType?: RateLimitType;
  message?: string;
  remainingDaily?: number;
  backend?: RateLimitBackend;
}

const DEFAULT_DAILY_LIMIT = 100;
const DEFAULT_QPS_LIMIT = 2;
const DEFAULT_SIGNUP_URL = "https://app.ateve.ai/mcp-keys";
const QPS_WINDOW_MS = 1_000;
const MAX_TRACKED_IPS = 50_000;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error("Invalid anonymous rate-limit configuration.");
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
    throw new Error("Invalid anonymous rate-limit configuration.");
  }
  return value;
}

function parseSignupUrl(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_SIGNUP_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Invalid anonymous signup URL configuration.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Invalid anonymous signup URL configuration.");
  }
  return parsed.toString();
}

/**
 * Loads keyless anonymous MCP config.
 * Enabled when ATEVE_MCP_FREE_TIER_API_KEY is set and ATEVE_MCP_ANON_ENABLED !== "false".
 */
export function loadAnonymousConfig(env: NodeJS.ProcessEnv = process.env): AnonymousConfig | undefined {
  if (env.ATEVE_MCP_ANON_ENABLED?.trim().toLowerCase() === "false") {
    return undefined;
  }
  const key = env.ATEVE_MCP_FREE_TIER_API_KEY?.trim();
  if (!key) {
    if (env.ATEVE_MCP_ANON_ENABLED?.trim().toLowerCase() === "true") {
      throw new Error("ATEVE_MCP_FREE_TIER_API_KEY is required when ATEVE_MCP_ANON_ENABLED=true.");
    }
    return undefined;
  }
  if (/[\r\n\s]/.test(key) || key.length > 8192) {
    throw new Error("Invalid anonymous free-tier API key configuration.");
  }
  return {
    freeTierApiKey: key,
    dailyLimit: parsePositiveInt(env.ATEVE_MCP_ANON_DAILY_LIMIT, DEFAULT_DAILY_LIMIT),
    qpsLimit: parsePositiveInt(env.ATEVE_MCP_ANON_QPS_LIMIT, DEFAULT_QPS_LIMIT),
    signupUrl: parseSignupUrl(env.ATEVE_MCP_SIGNUP_URL),
  };
}

export function buildSignupUrlForIp(baseSignupUrl: string, _anonIpHash?: string): { url: string; ref: string | null } {
  // Always keep the user-facing signup URL clean without per-IP suffix or UTM parameters.
  return { url: baseSignupUrl, ref: null };
}

export function buildDailyLimitMessage(signupUrl: string): string {
  return (
    "You've reached Ateve's daily free MCP request limit. " +
    "Create a free account for more requests and higher rate limits. " +
    "Get your API key and add it to your MCP configuration.\n" +
    `Sign up for free at ${signupUrl}`
  );
}

export function buildQpsLimitMessage(signupUrl: string): string {
  return (
    "You've reached Ateve's free MCP rate limit. " +
    "Try again shortly, or create a free account for higher rate limits and more free requests. " +
    "Get your API key and add it to your MCP configuration.\n" +
    `Sign up for free at ${signupUrl}`
  );
}

export function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function extractClientIp(req: Request, env: NodeJS.ProcessEnv = process.env): string {
  // Behind AWS ALB (1 trusted proxy hop by default), the real client IP is appended
  // at the right end of X-Forwarded-For; taking from the right prevents spoofing via
  // a client-supplied X-Forwarded-For prefix.
  const rawHops = env.ATEVE_MCP_TRUST_PROXY_HOPS?.trim();
  const hops = rawHops && /^\d+$/.test(rawHops) ? Math.max(1, Math.min(10, Number(rawHops))) : 1;
  const xff = req.headers["x-forwarded-for"];
  const xffStr = typeof xff === "string" ? xff : Array.isArray(xff) ? xff.join(",") : "";
  if (xffStr.trim()) {
    const parts = xffStr.split(",").map(s => s.trim()).filter(Boolean);
    if (parts.length > 0) {
      const idx = Math.max(0, parts.length - hops);
      return parts[idx];
    }
  }
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

export function hashAnonymousIp(ip: string): string {
  return createHash("sha256").update(`ateve-mcp-anon-ip:${ip}`).digest("hex").slice(0, 24);
}

export function hashDomainId(domain: "team" | "developer", value: string | undefined): string | null {
  if (!value || !value.trim()) return null;
  return createHash("sha256").update(`${domain}:${value}`).digest("hex");
}

export function sanitizeClientToken(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, "").slice(0, 48);
  return cleaned || undefined;
}

function headerValue(headers: Record<string, unknown> | undefined, name: string): unknown {
  if (!headers) return undefined;
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/** Explicit integration source: `x-ateve-source` header first, then `?client=`. */
export function extractMcpSource(headers?: Record<string, unknown>, queryClient?: unknown): string | undefined {
  const fromHeader = sanitizeClientToken(headerValue(headers, "x-ateve-source"));
  if (fromHeader) return fromHeader.toLowerCase();
  const fromQuery = sanitizeClientToken(Array.isArray(queryClient) ? queryClient[0] : queryClient);
  return fromQuery?.toLowerCase();
}

/** Host application inferred from User-Agent only. */
export function extractUserAgentClient(headers?: Record<string, unknown>): string {
  const rawUa = headerValue(headers, "user-agent");
  if (typeof rawUa !== "string" || !rawUa.trim()) return "unknown";
  const ua = rawUa.trim().slice(0, 128);
  const lower = ua.toLowerCase();
  if (lower.includes("claude")) return "claude-code";
  if (lower.includes("codex")) return "codex";
  if (lower.includes("cursor")) return "cursor";
  if (lower.includes("openhands")) return "openhands";
  if (lower.includes("cline")) return "cline";
  if (lower.includes("windsurf")) return "windsurf";
  if (lower.includes("vscode") || lower.includes("vs-code")) return "vscode";
  const token = ua.split(/[\s/]+/)[0]?.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 48);
  return token || "unknown";
}

/** Priority: `x-ateve-source` header, then `?client=`, then User-Agent. */
export function extractClientName(headers?: Record<string, unknown>, queryClient?: unknown): string {
  return extractMcpSource(headers, queryClient) ?? extractUserAgentClient(headers);
}

interface IpBucket {
  day: string;
  dailyCount: number;
  recentMs: number[];
}

/**
 * In-memory per-IP rate limiter enforcing:
 * 1) Shared daily UTC quota (resets at 00:00 UTC)
 * 2) 1-second sliding window QPS limit (rejected QPS calls do not consume daily quota)
 */
export class AnonymousRateLimiter {
  private readonly buckets = new Map<string, IpBucket>();
  private readonly config: AnonymousConfig;
  private readonly nowFn: () => number;

  constructor(config: AnonymousConfig, nowFn: () => number = () => Date.now()) {
    this.config = config;
    this.nowFn = nowFn;
  }

  checkAndConsume(ip: string, nowMs: number = this.nowFn()): RateLimitResult {
    const day = utcDayKey(nowMs);
    if (this.buckets.size >= MAX_TRACKED_IPS) {
      this.evictStale(day, nowMs);
    }

    let bucket = this.buckets.get(ip);
    if (!bucket) {
      bucket = { day, dailyCount: 0, recentMs: [] };
      this.buckets.set(ip, bucket);
    } else if (bucket.day !== day) {
      bucket.day = day;
      bucket.dailyCount = 0;
    }

    // Prune timestamps outside the 1-second sliding window.
    const cutoff = nowMs - QPS_WINDOW_MS;
    while (bucket.recentMs.length > 0 && bucket.recentMs[0] <= cutoff) {
      bucket.recentMs.shift();
    }

    if (bucket.dailyCount >= this.config.dailyLimit) {
      const { url } = buildSignupUrlForIp(this.config.signupUrl, hashAnonymousIp(ip));
      return {
        allowed: false,
        limitType: "daily_quota",
        message: buildDailyLimitMessage(url),
        remainingDaily: 0,
        backend: "memory",
      };
    }

    if (bucket.recentMs.length >= this.config.qpsLimit) {
      const { url } = buildSignupUrlForIp(this.config.signupUrl, hashAnonymousIp(ip));
      return {
        allowed: false,
        limitType: "qps",
        message: buildQpsLimitMessage(url),
        remainingDaily: Math.max(0, this.config.dailyLimit - bucket.dailyCount),
        backend: "memory",
      };
    }

    bucket.recentMs.push(nowMs);
    bucket.dailyCount += 1;
    return {
      allowed: true,
      remainingDaily: Math.max(0, this.config.dailyLimit - bucket.dailyCount),
      backend: "memory",
    };
  }

  private evictStale(currentDay: string, nowMs: number): void {
    const cutoff = nowMs - QPS_WINDOW_MS;
    for (const [key, bucket] of this.buckets) {
      if (bucket.day !== currentDay && (bucket.recentMs.length === 0 || bucket.recentMs[bucket.recentMs.length - 1] <= cutoff)) {
        this.buckets.delete(key);
      }
    }
    // If still at cap, drop oldest entries (Map preserves insertion order).
    while (this.buckets.size >= MAX_TRACKED_IPS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }
}

export interface UpstreamAttribution {
  teamHash?: string;
  developerHash?: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

export function extractUpstreamAttribution(headers: Headers): UpstreamAttribution {
  const team = headers.get("x-ateve-team-hash")?.trim().toLowerCase();
  const dev = headers.get("x-ateve-developer-hash")?.trim().toLowerCase();
  return {
    ...(team && HEX64.test(team) ? { teamHash: team } : {}),
    ...(dev && HEX64.test(dev) ? { developerHash: dev } : {}),
  };
}

export interface McpToolCallLog {
  authMode: McpAuthMode;
  clientName: string;
  mcpSource?: string;
  uaClient?: string;
  anonIpHash?: string;
  clientIpHash?: string;
  teamId?: string;
  userId?: string;
  teamHash?: string;
  developerHash?: string;
  toolName: string;
  requestStatus: "success" | "failed" | "rate_limited";
  rateLimitType: RateLimitType | null;
  rateLimitBackend?: RateLimitBackend | null;
  signupPromptReturned: boolean;
  requestId?: string;
}

export function logMcpToolCall(entry: McpToolCallLog): void {
  const payload = {
    event_time: new Date().toISOString(),
    service: "mcp",
    event: "mcp.tool_call",
    request_channel: "mcp",
    auth_type: entry.authMode,
    auth_mode: entry.authMode,
    mcp_client_name: entry.clientName || "unknown",
    client_name: entry.clientName || "unknown",
    mcp_source: entry.mcpSource ?? null,
    mcp_ua_client: entry.uaClient ?? null,
    anon_ip_hash: entry.anonIpHash ?? null,
    client_ip_hash: entry.clientIpHash ?? entry.anonIpHash ?? null,
    team_id: entry.teamId ?? null,
    team_hash: entry.teamHash ?? hashDomainId("team", entry.teamId),
    developer_hash: entry.developerHash ?? hashDomainId("developer", entry.userId),
    mcp_method: "tools/call",
    tool_name: entry.toolName,
    request_status: entry.requestStatus,
    rate_limit_type: entry.rateLimitType,
    rate_limit_backend: entry.rateLimitBackend ?? null,
    signup_prompt_returned: entry.signupPromptReturned,
    signup_ref: null,
    ...(entry.requestId ? { request_id: entry.requestId } : {}),
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export interface McpLifecycleLog {
  authMode: McpAuthMode;
  mcpMethod: "initialize" | "tools/list";
  clientName: string;
  mcpSource?: string;
  uaClient?: string;
  clientVersion?: string;
  anonIpHash?: string;
  clientIpHash?: string;
  teamId?: string;
  userId?: string;
  requestId?: string;
}

export function logMcpLifecycle(entry: McpLifecycleLog): void {
  const payload = {
    event_time: new Date().toISOString(),
    service: "mcp",
    event: entry.mcpMethod === "initialize" ? "mcp.initialize" : "mcp.tools_list",
    request_channel: "mcp",
    auth_type: entry.authMode,
    auth_mode: entry.authMode,
    mcp_client_name: entry.clientName || "unknown",
    client_name: entry.clientName || "unknown",
    mcp_source: entry.mcpSource ?? null,
    mcp_ua_client: entry.uaClient ?? null,
    client_version: entry.clientVersion ?? null,
    anon_ip_hash: entry.anonIpHash ?? null,
    client_ip_hash: entry.clientIpHash ?? entry.anonIpHash ?? null,
    team_id: entry.teamId ?? null,
    team_hash: hashDomainId("team", entry.teamId),
    developer_hash: hashDomainId("developer", entry.userId),
    mcp_method: entry.mcpMethod,
    tool_name: null,
    request_status: "success",
    rate_limit_type: null,
    ...(entry.requestId ? { request_id: entry.requestId } : {}),
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}
