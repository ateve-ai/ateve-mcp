/**
 * Ateve MCP 内部结果契约与 Search API wire 响应适配。
 * 仅消费 /v1/search 的白名单字段，内部使用展示所需的字段名。
 */

export interface AteveSearchResult {
  /** 页面标题；缺失时输出省略该行 */
  title?: string;
  /** 页面 URL；必须存在 */
  url: string;
  /** 页面发布时间；缺失时输出省略该行 */
  publishedDate?: string;
  /** 作者；缺失时输出省略该行 */
  author?: string;
  /** Search API 返回的查询相关片段 */
  snippet?: string;
  /** 启用 highlights 时返回的匹配片段；没有匹配时为空数组 */
  highlights?: string[];
}

export interface AteveSearchResponse {
  results: AteveSearchResult[];
  /** 上游搜索耗时（毫秒）；存在时放入 _meta.searchTime */
  searchTime?: number;
}

/** MCP Tool 输入 */
export interface SearchToolArgs {
  query: string;
  max_results?: number;
  highlights?: boolean;
  date_range?: string;
  include_domains?: string[];
  exclude_domains?: string[];
}

/** Public MCP server version and unified upstream User-Agent. */
export const MCP_VERSION = "0.4.0";
export const MCP_USER_AGENT = `ateve-mcp/${MCP_VERSION}`;

/** Public MCP result-count contract: default 10, accepted range 1–100. */
export const DEFAULT_MAX_RESULTS = 10;
export const MAX_RESULTS_LOWER = 1;
export const MAX_RESULTS_UPPER = 100;
export const MAX_DOMAIN_COUNT = 300;
export const MAX_QUERY_LENGTH = 2000;

/** Search 调用超时（对齐 Exa TOOL_TIMEOUTS.SEARCH_MS = 60s） */
export const SEARCH_TIMEOUT_MS = 60_000;

/** Validate /v1/search wire data and normalize only the fields exposed by MCP.
 * Optional null fields are omitted; malformed envelopes are never empty success.
 */
export function parseSearchResponse(value: unknown): AteveSearchResponse | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const envelope = value as Record<string, unknown>;
  if (!Array.isArray(envelope.results)) return undefined;
  const results: AteveSearchResult[] = [];
  for (const item of envelope.results) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const raw = item as Record<string, unknown>;
    if (typeof raw.url !== "string" || !raw.url.trim()) return undefined;
    const result: AteveSearchResult = { url: raw.url };
    if (raw.title != null) {
      if (typeof raw.title !== "string") return undefined;
      result.title = raw.title;
    }
    if (raw.published_at != null) {
      if (typeof raw.published_at !== "string") return undefined;
      result.publishedDate = raw.published_at;
    }
    if (raw.snippet != null) {
      if (typeof raw.snippet !== "string") return undefined;
      if (raw.snippet.trim()) result.snippet = raw.snippet;
    }
    if (raw.highlights != null) {
      if (!Array.isArray(raw.highlights) || raw.highlights.some(item => typeof item !== "string")) return undefined;
      result.highlights = raw.highlights;
    }
    // Author, summary, raw_content, scores and other wire fields are not part of this adapter.
    results.push(result);
  }
  const response: AteveSearchResponse = { results };
  if (envelope.latency_ms != null) {
    if (typeof envelope.latency_ms !== "number" || !Number.isFinite(envelope.latency_ms) || envelope.latency_ms < 0) return undefined;
    response.searchTime = envelope.latency_ms;
  }
  return response;
}
