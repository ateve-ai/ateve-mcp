/**
 * Shared Valkey/Redis-backed anonymous MCP rate limiter with atomic Lua enforcement
 * and automatic fallback to local in-memory limiting when Valkey is unavailable.
 */
import { randomBytes } from "node:crypto";
import { Redis, type RedisOptions } from "ioredis";
import {
  AnonymousRateLimiter,
  buildDailyLimitMessage,
  buildQpsLimitMessage,
  buildSignupUrlForIp,
  hashAnonymousIp,
  utcDayKey,
  type AnonymousConfig,
  type RateLimitResult,
} from "./anonymous.js";

export const VALKEY_KEY_PREFIX = "mcp:anon:";
export const DEFAULT_VALKEY_PORT = 6379;
export const DEFAULT_VALKEY_DB = 0;
export const DEFAULT_VALKEY_TIMEOUT_MS = 100;
export const QPS_WINDOW_MS = 1_000;
export const QPS_KEY_TTL_MS = 5_000;
export const DAILY_TTL_BUFFER_SECONDS = 3_600;
const ERROR_LOG_THROTTLE_MS = 30_000;

/**
 * Atomically checks daily UTC quota and 1-second sliding window QPS,
 * and consumes both ONLY when the request is allowed.
 *
 * KEYS[1]: daily counter key (mcp:anon:daily:<YYYY-MM-DD>:<ip_hash>)
 * KEYS[2]: QPS sliding window ZSET key (mcp:anon:qps:<ip_hash>)
 * ARGV[1]: nowMs (epoch milliseconds)
 * ARGV[2]: qpsWindowMs (1000)
 * ARGV[3]: qpsLimit
 * ARGV[4]: dailyLimit
 * ARGV[5]: dailyTtlSec (seconds until next UTC midnight + buffer)
 * ARGV[6]: qpsTtlMs (short TTL in ms for QPS ZSET)
 * ARGV[7]: uniqueMember ("<nowMs>:<randomHex>")
 *
 * Returns {allowed (0|1), reasonCode (0=ok, 1=daily_quota, 2=qps), remainingDaily}
 */
export const VALKEY_RATE_LIMIT_LUA = `
local dailyKey = KEYS[1]
local qpsKey = KEYS[2]
local nowMs = tonumber(ARGV[1])
local qpsWindowMs = tonumber(ARGV[2])
local qpsLimit = tonumber(ARGV[3])
local dailyLimit = tonumber(ARGV[4])
local dailyTtlSec = tonumber(ARGV[5])
local qpsTtlMs = tonumber(ARGV[6])
local member = ARGV[7]

local dailyCount = tonumber(redis.call('GET', dailyKey) or '0')
if dailyCount >= dailyLimit then
  return {0, 1, 0}
end

local cutoff = nowMs - qpsWindowMs
redis.call('ZREMRANGEBYSCORE', qpsKey, '-inf', cutoff)
local recentCount = redis.call('ZCARD', qpsKey)
if recentCount >= qpsLimit then
  local remaining = dailyLimit - dailyCount
  if remaining < 0 then remaining = 0 end
  return {0, 2, remaining}
end

redis.call('ZADD', qpsKey, nowMs, member)
redis.call('PEXPIRE', qpsKey, qpsTtlMs)

local newDaily = redis.call('INCR', dailyKey)
if newDaily == 1 or redis.call('TTL', dailyKey) < 0 then
  redis.call('EXPIRE', dailyKey, dailyTtlSec)
end

local remaining = dailyLimit - newDaily
if remaining < 0 then remaining = 0 end
return {1, 0, remaining}
`.trim();

export interface ValkeyConfig {
  host: string;
  port: number;
  username?: string;
  password?: string;
  tls: boolean;
  db: number;
  timeoutMs: number;
}

export interface ValkeyEvalClient {
  readonly status?: string;
  anonRateLimit?(
    dailyKey: string,
    qpsKey: string,
    nowMs: number,
    qpsWindowMs: number,
    qpsLimit: number,
    dailyLimit: number,
    dailyTtlSec: number,
    qpsTtlMs: number,
    member: string,
  ): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

type ValkeyCommandClient = Redis & {
  anonRateLimit(
    dailyKey: string,
    qpsKey: string,
    nowMs: number,
    qpsWindowMs: number,
    qpsLimit: number,
    dailyLimit: number,
    dailyTtlSec: number,
    qpsTtlMs: number,
    member: string,
  ): Promise<unknown>;
};

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number, label: string): number {
  if (raw == null || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid Valkey ${label} configuration.`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid Valkey ${label} configuration.`);
  }
  return value;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw == null || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error("Invalid Valkey TLS configuration.");
}

/**
 * Loads Valkey connection configuration from environment variables.
 * Returns undefined when neither ATEVE_MCP_VALKEY_HOST nor ATEVE_MCP_VALKEY_URL is configured.
 */
export function loadValkeyConfig(env: NodeJS.ProcessEnv = process.env): ValkeyConfig | undefined {
  const rawHost = env.ATEVE_MCP_VALKEY_HOST?.trim();
  const rawUrl = env.ATEVE_MCP_VALKEY_URL?.trim();
  if (!rawHost && !rawUrl) {
    return undefined;
  }

  let host = rawHost;
  let port = DEFAULT_VALKEY_PORT;
  let tls = true;
  let username = env.ATEVE_MCP_VALKEY_USERNAME?.trim() || undefined;
  let password = env.ATEVE_MCP_VALKEY_PASSWORD?.trim() || undefined;
  let db = DEFAULT_VALKEY_DB;

  if (!host && rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("Invalid Valkey URL configuration.");
    }
    if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
      throw new Error("Invalid Valkey URL protocol.");
    }
    host = parsed.hostname;
    if (!host) {
      throw new Error("Invalid Valkey URL host.");
    }
    if (parsed.port) {
      port = parseBoundedInt(parsed.port, DEFAULT_VALKEY_PORT, 1, 65535, "port");
    }
    tls = parsed.protocol === "rediss:";
    if (!username && parsed.username) username = decodeURIComponent(parsed.username);
    if (!password && parsed.password) password = decodeURIComponent(parsed.password);
    if (parsed.pathname && parsed.pathname !== "/") {
      db = parseBoundedInt(parsed.pathname.slice(1), DEFAULT_VALKEY_DB, 0, 15, "db");
    }
  }

  if (!host || /[\r\n\s]/.test(host)) {
    throw new Error("Invalid Valkey host configuration.");
  }

  if (env.ATEVE_MCP_VALKEY_PORT?.trim()) {
    port = parseBoundedInt(env.ATEVE_MCP_VALKEY_PORT, port, 1, 65535, "port");
  }
  if (env.ATEVE_MCP_VALKEY_TLS?.trim()) {
    tls = parseBool(env.ATEVE_MCP_VALKEY_TLS, tls);
  }
  if (env.ATEVE_MCP_VALKEY_DB?.trim()) {
    db = parseBoundedInt(env.ATEVE_MCP_VALKEY_DB, db, 0, 15, "db");
  }
  const timeoutMs = parseBoundedInt(env.ATEVE_MCP_VALKEY_TIMEOUT_MS, DEFAULT_VALKEY_TIMEOUT_MS, 10, 5_000, "timeout");

  return {
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    tls,
    db,
    timeoutMs,
  };
}

export function buildDailyValkeyKey(utcDay: string, ipHash: string): string {
  return `${VALKEY_KEY_PREFIX}daily:${utcDay}:${ipHash}`;
}

export function buildQpsValkeyKey(ipHash: string): string {
  return `${VALKEY_KEY_PREFIX}qps:${ipHash}`;
}

/**
 * Computes seconds until next UTC 00:00 plus a safety buffer so keys always expire cleanly
 * after the UTC day rolls over.
 */
export function secondsUntilNextUtcMidnightWithBuffer(
  nowMs: number,
  bufferSeconds: number = DAILY_TTL_BUFFER_SECONDS,
): number {
  const now = new Date(nowMs);
  const nextMidnightMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
  const remainingSec = Math.max(1, Math.ceil((nextMidnightMs - nowMs) / 1_000));
  return remainingSec + bufferSeconds;
}

function defaultLogWriter(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sanitizeErrorReason(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,48}$/.test(code)) {
      return code;
    }
    if (error.name === "ValkeyTimeoutError" || /timed out/i.test(error.message)) {
      return "timeout";
    }
    if (/NOAUTH|WRONGPASS|AUTH/i.test(error.message)) {
      return "auth_error";
    }
    if (/Stream isn't writeable|enableOfflineQueue|Connection is closed/i.test(error.message)) {
      return "not_connected";
    }
    if (/ECONNREFUSED/i.test(error.message)) return "ECONNREFUSED";
    if (/ENOTFOUND/i.test(error.message)) return "ENOTFOUND";
    if (/ETIMEDOUT/i.test(error.message)) return "ETIMEDOUT";
    if (/ECONNRESET/i.test(error.message)) return "ECONNRESET";
    return error.name && /^[A-Za-z0-9_.-]{1,48}$/.test(error.name) ? error.name : "valkey_error";
  }
  return "valkey_error";
}

export function createValkeyClient(
  config: ValkeyConfig,
  logWriter: (payload: Record<string, unknown>) => void = defaultLogWriter,
): ValkeyCommandClient {
  const options: RedisOptions = {
    host: config.host,
    port: config.port,
    db: config.db,
    ...(config.username ? { username: config.username } : {}),
    ...(config.password ? { password: config.password } : {}),
    ...(config.tls ? { tls: { servername: config.host } } : {}),
    connectTimeout: 2_000,
    commandTimeout: config.timeoutMs,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    retryStrategy(times: number) {
      return Math.min(times * 200, 5_000);
    },
  };

  const client = new Redis(options) as ValkeyCommandClient;
  client.defineCommand("anonRateLimit", {
    numberOfKeys: 2,
    lua: VALKEY_RATE_LIMIT_LUA,
  });

  let lastErrorLogAt = 0;
  let lastErrorCode = "";

  client.on("ready", () => {
    logWriter({
      event_time: new Date().toISOString(),
      service: "mcp",
      event: "mcp.rate_limiter_valkey_ready",
      rate_limit_backend: "valkey",
      valkey_host: config.host,
      valkey_port: config.port,
      valkey_tls: config.tls,
      valkey_db: config.db,
    });
    process.stderr.write(
      `[ateve-mcp] anonymous rate limiter connected to Valkey (${config.host}:${config.port}, tls=${config.tls})\n`,
    );
  });

  client.on("error", (err: unknown) => {
    const code = sanitizeErrorReason(err);
    const now = Date.now();
    if (code !== lastErrorCode || now - lastErrorLogAt >= ERROR_LOG_THROTTLE_MS) {
      lastErrorCode = code;
      lastErrorLogAt = now;
      logWriter({
        event_time: new Date().toISOString(),
        service: "mcp",
        level: "warn",
        event: "mcp.rate_limiter_valkey_error",
        rate_limit_backend: "valkey",
        valkey_host: config.host,
        valkey_port: config.port,
        error_code: code,
      });
    }
  });

  return client;
}

export interface SharedAnonymousRateLimiterOptions {
  valkeyConfig?: ValkeyConfig;
  client?: ValkeyEvalClient;
  timeoutMs?: number;
  nowFn?: () => number;
  logWriter?: (payload: Record<string, unknown>) => void;
}

function parseLuaReply(raw: unknown): [number, number, number] {
  if (!Array.isArray(raw) || raw.length !== 3) {
    throw new Error("Malformed Valkey rate-limit reply");
  }
  const allowed = Number(raw[0]);
  const reason = Number(raw[1]);
  const remaining = Number(raw[2]);
  if (!Number.isInteger(allowed) || !Number.isInteger(reason) || !Number.isInteger(remaining)) {
    throw new Error("Malformed Valkey rate-limit reply");
  }
  return [allowed, reason, remaining];
}

function withCommandTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error("Valkey command timed out");
      err.name = "ValkeyTimeoutError";
      reject(err);
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Distributed anonymous rate limiter backed by Valkey with atomic Lua execution.
 * Falls back transparently to local in-memory AnonymousRateLimiter when Valkey is
 * unavailable or exceeds timeoutMs, emitting a structured warning log.
 */
export class SharedAnonymousRateLimiter {
  private readonly anonConfig: AnonymousConfig;
  private readonly fallback: AnonymousRateLimiter;
  private readonly client?: ValkeyEvalClient;
  private readonly ownsClient: boolean;
  private readonly timeoutMs: number;
  private readonly nowFn: () => number;
  private readonly logWriter: (payload: Record<string, unknown>) => void;

  constructor(anonConfig: AnonymousConfig, options: SharedAnonymousRateLimiterOptions = {}) {
    this.anonConfig = anonConfig;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.logWriter = options.logWriter ?? defaultLogWriter;
    this.fallback = new AnonymousRateLimiter(anonConfig, this.nowFn);
    this.timeoutMs = options.timeoutMs ?? options.valkeyConfig?.timeoutMs ?? DEFAULT_VALKEY_TIMEOUT_MS;

    if (options.client) {
      this.client = options.client;
      this.ownsClient = false;
    } else if (options.valkeyConfig) {
      this.client = createValkeyClient(options.valkeyConfig, this.logWriter);
      this.ownsClient = true;
    } else {
      this.ownsClient = false;
    }
  }

  get configuredBackend(): "valkey" | "memory" {
    return this.client ? "valkey" : "memory";
  }

  async checkAndConsume(
    ip: string,
    nowMs: number = this.nowFn(),
    requestId?: string,
  ): Promise<RateLimitResult> {
    if (!this.client) {
      return this.fallback.checkAndConsume(ip, nowMs);
    }

    const ipHash = hashAnonymousIp(ip);

    // Fast-fail when the managed Redis client is not ready (e.g. connecting/reconnecting).
    if (typeof this.client.status === "string" && this.client.status !== "ready") {
      return this.fallbackWithWarning(ip, ipHash, nowMs, `client_${this.client.status}`, requestId);
    }

    const day = utcDayKey(nowMs);
    const dailyKey = buildDailyValkeyKey(day, ipHash);
    const qpsKey = buildQpsValkeyKey(ipHash);
    const dailyTtlSec = secondsUntilNextUtcMidnightWithBuffer(nowMs);
    const member = `${nowMs}:${randomBytes(6).toString("hex")}`;

    try {
      const execPromise = typeof this.client.anonRateLimit === "function"
        ? this.client.anonRateLimit(
            dailyKey,
            qpsKey,
            nowMs,
            QPS_WINDOW_MS,
            this.anonConfig.qpsLimit,
            this.anonConfig.dailyLimit,
            dailyTtlSec,
            QPS_KEY_TTL_MS,
            member,
          )
        : this.client.eval(
            VALKEY_RATE_LIMIT_LUA,
            2,
            dailyKey,
            qpsKey,
            nowMs,
            QPS_WINDOW_MS,
            this.anonConfig.qpsLimit,
            this.anonConfig.dailyLimit,
            dailyTtlSec,
            QPS_KEY_TTL_MS,
            member,
          );

      const raw = await withCommandTimeout(execPromise, this.timeoutMs);
      const [allowed, reasonCode, remainingDaily] = parseLuaReply(raw);

      if (allowed === 1) {
        return {
          allowed: true,
          remainingDaily: Math.max(0, remainingDaily),
          backend: "valkey",
        };
      }

      const { url } = buildSignupUrlForIp(this.anonConfig.signupUrl, ipHash);
      if (reasonCode === 1) {
        return {
          allowed: false,
          limitType: "daily_quota",
          message: buildDailyLimitMessage(url),
          remainingDaily: 0,
          backend: "valkey",
        };
      }
      if (reasonCode === 2) {
        return {
          allowed: false,
          limitType: "qps",
          message: buildQpsLimitMessage(url),
          remainingDaily: Math.max(0, remainingDaily),
          backend: "valkey",
        };
      }

      throw new Error("Unexpected Valkey rate-limit reason code");
    } catch (error) {
      return this.fallbackWithWarning(ip, ipHash, nowMs, sanitizeErrorReason(error), requestId);
    }
  }

  private fallbackWithWarning(
    ip: string,
    ipHash: string,
    nowMs: number,
    reason: string,
    requestId?: string,
  ): RateLimitResult {
    this.logWriter({
      event_time: new Date().toISOString(),
      service: "mcp",
      level: "warn",
      event: "mcp.rate_limit_fallback",
      rate_limit_backend: "memory",
      fallback_from: "valkey",
      fallback_reason: reason,
      client_ip_hash: ipHash,
      ...(requestId ? { request_id: requestId } : {}),
    });
    return this.fallback.checkAndConsume(ip, nowMs);
  }

  async close(): Promise<void> {
    if (!this.ownsClient || !this.client) return;
    if (this.client.status === "ready" && typeof this.client.quit === "function") {
      try {
        await withCommandTimeout(this.client.quit(), 300);
        return;
      } catch {
        // Fall through to immediate disconnect on shutdown.
      }
    }
    this.client.disconnect?.();
  }
}
