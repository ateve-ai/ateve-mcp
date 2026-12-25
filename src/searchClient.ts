/**
 * Search API 客户端：集中 endpoint 拼接与上游调用。
 *
 * 配置（环境变量）：
 * - ATEVE_API_BASE_URL：Search API origin，默认 https://api.ateve.ai（不包含路径、凭据或查询参数）
 * - ATEVE_MOCK_SCENARIO：本地演示模式 ok | empty | 401 | 403 | 429 | 500 | 502 | 503 | 504
 *
 * 真实接线：POST /v1/search；响应字段与边界见 types.ts，错误语义见 errorHandler.ts。
 */

import { extractUpstreamAttribution, MCP_USER_AGENT, type UpstreamAttribution } from "./anonymous.js";
import { AteveApiError, delay, throwIfCancelled } from "./errorHandler.js";
import {
  AteveSearchResponse,
  AteveSearchResult,
  parseSearchResponse,
} from "./types.js";

const MOCK_RESULTS: AteveSearchResult[] = [
  {
    title: "Ateve Search — product updates",
    url: "https://ateve.example/blog/search-updates",
    publishedDate: "2026-08-15",
    author: "Ateve Team",
    snippet: "Ateve Search now returns an agent-friendly snippet with a source URL.",
  },
  {
    title: "Getting started with the Ateve Search API",
    url: "https://docs.ateve.example/search",
    publishedDate: "2026-07-01",
    snippet: "Send POST /v1/search with a query and a maximum result count.",
  },
  {
    title: "Example result without date or author",
    url: "https://example.com/demo",
    snippet: "Third demo snippet line.",
  },
];

function mockSearch(
  apiKey: string,
  maxResults: number,
  scenario: string,
): AteveSearchResponse {
  // mock 模式下也支持按 Key 值模拟 401（供 HTTP 场景验证）
  if (scenario === "ok" && apiKey === "sk_invalid") {
    throw new AteveApiError(401, "Invalid API key");
  }
  switch (scenario) {
    case "empty":
      return { results: [], searchTime: 12 };
    case "401":
      throw new AteveApiError(401, "Invalid API key");
    case "403":
      throw new AteveApiError(403, "API key lacks web search permission");
    case "429":
      throw new AteveApiError(429, "Usage limit exceeded");
    case "500":
    case "502":
    case "503":
    case "504":
      throw new AteveApiError(Number(scenario), "Service temporarily unavailable");
    default:
      return { results: MOCK_RESULTS.slice(0, maxResults), searchTime: 42 };
  }
}

export interface SearchCall {
  query: string;
  maxResults: number;
  highlights?: boolean;
  dateRange?: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  apiKey: string;
  signal?: AbortSignal;
  onAttribution?: (attr: UpstreamAttribution) => void;
}

/** Explicitly configured HTTP origins within the Kubernetes service network. */
export function loadInternalHttpOrigins(value = process.env.ATEVE_MCP_INTERNAL_HTTP_ORIGINS): Set<string> {
  if (value == null || value === "") return new Set();
  const origins = new Set<string>();
  for (const raw of value.split(",")) {
    const match = /^http:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.svc\.cluster\.local:([1-9]\d{0,4})$/.exec(raw);
    if (!match || Number(match[3]) > 65535 || origins.has(raw))
      throw new Error("Invalid internal HTTP origin configuration.");
    origins.add(raw);
  }
  return origins;
}

export function isAllowedInternalHttpOrigin(url: URL, origins = loadInternalHttpOrigins()): boolean {
  return url.protocol === "http:" && origins.has(url.origin);
}

/** Configuration errors must not echo the supplied URL or any embedded credentials. */
export function resolveApiEndpoint(path: "/v1/search" | "/v1/images" | "/v1/videos", baseUrl = "https://api.ateve.ai"): string {
  const invalid = () => new AteveApiError(500,
    "ATEVE_API_BASE_URL must be an HTTPS origin without credentials, path, query or fragment; HTTP is allowed only for localhost or configured internal origins.",
    false);
  let base: URL;
  try { base = new URL(baseUrl); } catch { throw invalid(); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  let internal = false;
  try { internal = isAllowedInternalHttpOrigin(base); } catch { throw invalid(); }
  if (base.username || base.password || base.search || base.hash ||
      baseUrl.includes("?") || baseUrl.includes("#") ||
      base.pathname !== "/" ||
      (base.protocol !== "https:" && !(base.protocol === "http:" && (local || internal)))) {
    throw invalid();
  }
  return new URL(path, base.origin).href;
}

export function resolveSearchEndpoint(baseUrl = "https://api.ateve.ai"): string {
  return resolveApiEndpoint("/v1/search", baseUrl);
}

export async function callSearchApi(call: SearchCall): Promise<AteveSearchResponse> {
  throwIfCancelled(call.signal);

  const scenario = process.env.ATEVE_MOCK_SCENARIO;
  if (scenario) {
    // 模拟网络延迟，便于观察重试/超时行为
    await delay(30, call.signal);
    return mockSearch(call.apiKey, call.maxResults, scenario);
  }

  const url = resolveSearchEndpoint(process.env.ATEVE_API_BASE_URL);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${call.apiKey}`,
        "user-agent": MCP_USER_AGENT,
      },
      body: JSON.stringify({
        query: call.query,
        // Search API's canonical result-count field; aliases remain API-side compatibility.
        max_results: call.maxResults,
        date_range: call.dateRange,
        include_domains: call.includeDomains,
        exclude_domains: call.excludeDomains,
        content: {
          raw_content: false, summary: false,
          highlights: call.highlights ?? false,
          images: 0, favicon: false,
        },
      }),
      redirect: "error",
      signal: call.signal,
    });

    if (res.headers) {
      call.onAttribution?.(extractUpstreamAttribution(res.headers));
    }

    if (!res.ok) {
      // Preserve only the documented API error envelope fields. Do not echo arbitrary
      // upstream data because it may contain credentials or internal diagnostics.
      let message = `Ateve Search API returned ${res.status}`;
      try {
        const body = await res.json() as Record<string, unknown>;
        const upstreamError = body && typeof body.error === "object" && body.error !== null
          ? body.error as Record<string, unknown>
          : undefined;
        if (upstreamError) {
          const safeError: Record<string, string> = {};
          for (const key of ["code", "message", "param", "type"]) {
            if (typeof upstreamError[key] === "string") safeError[key] = upstreamError[key] as string;
          }
          const safeEnvelope: Record<string, unknown> = { error: safeError };
          if (typeof body.id === "string") safeEnvelope.id = body.id;
          if (Object.keys(safeError).length > 0) message = JSON.stringify(safeEnvelope);
        }
      } catch {
        await res.body?.cancel().catch(() => {});
      }
      throw new AteveApiError(res.status, message);
    }

    let raw: unknown;
    try { raw = await res.json(); }
    catch {
      throwIfCancelled(call.signal);
      throw new AteveApiError(502, "Ateve Search API returned invalid JSON.", false);
    }
    throwIfCancelled(call.signal);
    const parsed = parseSearchResponse(raw);
    if (!parsed) throw new AteveApiError(502, "Ateve Search API returned an invalid response.", false);
    return parsed;
  } catch (error) {
    throwIfCancelled(call.signal);
    throw error;
  }
}
