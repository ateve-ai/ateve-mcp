/** MCP Server tool registration. */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AteveApiError, formatToolError, retryWithBackoff, withTimeout } from "./errorHandler.js";
import { EMPTY_RESULTS_TEXT, formatResults } from "./format.js";
import { callMediaApi, MediaKind, structuredMediaResponse } from "./mediaClient.js";
import { emptyMediaResults, formatMediaResults } from "./mediaFormat.js";
import { callSearchApi } from "./searchClient.js";
import { callProductApi } from "./productClient.js";
import { redact } from "./redact.js";
import {
  DEFAULT_MAX_RESULTS,
  MAX_RESULTS_LOWER,
  MAX_RESULTS_UPPER,
  MAX_DOMAIN_COUNT,
  MAX_QUERY_LENGTH,
  MCP_VERSION,
  SearchToolArgs,
  SEARCH_TIMEOUT_MS,
} from "./types.js";

const TOOL_NAME = "ateve_web_search";

const SERVER_DESCRIPTION = "Ateve provides web search for AI Agents, returning relevant web results with source URLs and concise excerpts. Additionally, it retrieves enhanced search details from tens of billions of web documents across news, papers, categories, weather, code, wiki, people, and other supported information types.";
const SERVER_ICONS = [
  { src: "https://cdn.ateve.ai/mcp/ateve-48.png", mimeType: "image/png", sizes: ["48x48"] },
  { src: "https://cdn.ateve.ai/mcp/ateve-96.png", mimeType: "image/png", sizes: ["96x96"] },
];

const TOOL_DESCRIPTION = SERVER_DESCRIPTION;

export interface ServerExtra {
  signal?: AbortSignal;
  requestInfo?: { headers?: unknown };
}

/**
 * Key 提取（决策 11/12）：
 * - Streamable HTTP：Authorization: Bearer <key>（每请求独立上下文）；
 * - stdio：ATEVE_API_KEY 环境变量。
 * Key 仅用于本次调用，不进入任何日志或返回内容。
 */
function getHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (typeof headers === "object") {
    const rec = headers as Record<string, unknown>;
    const value = Object.entries(rec).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

export function extractApiKey(mode: "stdio" | "http", extra?: ServerExtra): string | undefined {
  if (mode === "stdio") return process.env.ATEVE_API_KEY || undefined;
  const headers = extra?.requestInfo?.headers;
  const auth = getHeaderValue(headers, "authorization");
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim()) return match[1].trim();
  }
  return undefined;
}

export function createServer(options: { mode: "stdio" | "http"; apiKey?: string; signal?: AbortSignal;
  oauthScopes?: readonly string[] } = { mode: "stdio" }): McpServer {
  const server = new McpServer({
    name: "Ateve",
    title: "Ateve Search",
    version: MCP_VERSION,
    description: SERVER_DESCRIPTION,
    websiteUrl: "https://ateve.ai/",
    icons: SERVER_ICONS,
  });

  server.tool(
    TOOL_NAME,
    TOOL_DESCRIPTION,
    {
      query: z
        .string()
        .trim()
        .min(1)
        .max(MAX_QUERY_LENGTH)
        .describe(
          `Search query describes the information to find. Must include relevant names and context. Must contain 1–${MAX_QUERY_LENGTH} characters after trimming.`,
        ),
      max_results: z
        .number()
        .int()
        .min(MAX_RESULTS_LOWER)
        .max(MAX_RESULTS_UPPER)
        .default(DEFAULT_MAX_RESULTS)
        .describe("Optional integer specifying the maximum number of results to return. Defaults to 10 and accepts values from 1 to 100. Fewer results may be returned."),
      highlights: z
        .boolean()
        .default(false)
        .describe("Return query-matching excerpts in Highlights when available. Defaults to false. Does not change the Snippet field."),
      date_range: z
        .string()
        .trim()
        .optional()
        .describe("Restricts results by recency. Use day, week, month, year, YYYY-MM-DD, YYYY-MM-DD..YYYY-MM-DD, YYYY-MM-DD.., or ..YYYY-MM-DD."),
      include_domains: z
        .array(z.string().trim().min(1))
        .max(MAX_DOMAIN_COUNT)
        .optional()
        .describe(`Restrict results to these domains. Accepts up to ${MAX_DOMAIN_COUNT} entries.`),
      exclude_domains: z
        .array(z.string().trim().min(1))
        .max(MAX_DOMAIN_COUNT)
        .optional()
        .describe(`Exclude results from these domains. Accepts up to ${MAX_DOMAIN_COUNT} entries.`),
    },
    { title: "Ateve Web Search", readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true },
    async (args: SearchToolArgs, extra?: ServerExtra) => {
      const apiKey = options.mode === "http" ? options.apiKey : extractApiKey("stdio");
      if (!apiKey) {
        return formatToolError(new AteveApiError(401, "Missing API key."), TOOL_NAME);
      }

      const maxResults = args.max_results ?? DEFAULT_MAX_RESULTS;

      try {
        const response = await withTimeout(
          (signal) =>
            retryWithBackoff(() =>
              callSearchApi({
                query: args.query,
                maxResults,
                highlights: args.highlights,
                dateRange: args.date_range,
                includeDomains: args.include_domains,
                excludeDomains: args.exclude_domains,
                apiKey,
                signal,
              }),
              2, 1000, signal,
            ),
          SEARCH_TIMEOUT_MS,
          TOOL_NAME,
          options.signal && extra?.signal ? AbortSignal.any([options.signal, extra.signal]) : options.signal ?? extra?.signal,
        );

        const text = redact(response.results.length === 0 ? EMPTY_RESULTS_TEXT : formatResults(response.results), [apiKey]);
        const content: Record<string, unknown> = { type: "text", text };
        if (typeof response.searchTime === "number") {
          content._meta = { searchTime: response.searchTime };
        }
        return { content: [content] as Array<{ type: "text"; text: string }> };
      } catch (error) {
        return formatToolError(error, TOOL_NAME, apiKey);
      }
    },
  );

  for (const [kind, name, title] of [
    ["image", "ateve_image_search", "Ateve Image Search"],
    ["video", "ateve_video_search", "Ateve Video Search"],
  ] as const) {
    server.tool(
      name,
      `Search ${kind}s with Ateve and return source URLs and available media details.`,
      {
        query: z.string().trim().min(1).max(1000)
          .describe("Search query, 1–1000 characters after trimming."),
        max_results: z.number().int().min(1).max(10).default(10)
          .describe("Maximum number of results, 1–10. Defaults to 10."),
      },
      { title, readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true },
      async (args: { query: string; max_results?: number }, extra?: ServerExtra) => {
        const apiKey = options.mode === "http" ? options.apiKey : extractApiKey("stdio");
        if (!apiKey) return formatToolError(new AteveApiError(401, "Missing API key."), name);
        try {
          const response = await withTimeout(
            signal => retryWithBackoff(
              () => callMediaApi({ kind: kind as MediaKind, query: args.query,
                maxResults: args.max_results ?? 10, apiKey, signal }),
              2, 1000, signal,
            ),
            SEARCH_TIMEOUT_MS,
            name,
            options.signal && extra?.signal ? AbortSignal.any([options.signal, extra.signal]) : options.signal ?? extra?.signal,
          );
          const text = redact(response.results.length
            ? formatMediaResults(kind, response.results) : emptyMediaResults(kind), [apiKey]);
          const content: Record<string, unknown> = { type: "text", text };
          content._meta = { requestId: redact(response.requestId, [apiKey]),
            ...(typeof response.searchTime === "number" ? { searchTime: response.searchTime } : {}) };
          return { content: [content] as Array<{ type: "text"; text: string }>,
            structuredContent: structuredMediaResponse(response, apiKey) };
        } catch (error) {
          return formatToolError(error, name, apiKey);
        }
      },
    );
  }
  // OAuth permissions come from Open for this request. An old Search-only grant
  // stays Search-only even when the client is later allowed broader scopes.
  const productSignal = (extra?: ServerExtra) => options.signal && extra?.signal
    ? AbortSignal.any([options.signal, extra.signal]) : options.signal ?? extra?.signal;
  const productKey = () => options.mode === "http" ? options.apiKey : extractApiKey("stdio");

  if (!options.oauthScopes || options.oauthScopes.includes("fetch")) server.tool("ateve_fetch", "Read the Markdown content and title of one known HTTP(S) URL.", {
    url: z.string().min(1).max(8192).refine(value => {
      try {
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) && !!url.hostname && !url.username && !url.password;
      } catch { return false; }
    }, "Expected an HTTP(S) URL with a host and no credentials"),
  }, { title: "Ateve Fetch", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  async ({ url }, extra?: ServerExtra) => {
    const apiKey = productKey();
    if (!apiKey) return formatToolError(new AteveApiError(401, "Missing API key."), "ateve_fetch");
    try {
      const result = await withTimeout(signal => callProductApi("/v1/fetch", apiKey, { url }, signal),
        25_000, "ateve_fetch", productSignal(extra));
      if (typeof result.title !== "string" || typeof result.content !== "string")
        throw new AteveApiError(502, "Ateve Fetch returned an invalid response.", false);
      const safe = { title: redact(result.title, [apiKey]), content: redact(result.content, [apiKey]) };
      return { content: [{ type: "text" as const, text: JSON.stringify(safe) }], structuredContent: safe };
    } catch (error) { return formatToolError(error, "ateve_fetch", apiKey); }
  });

  if (!options.oauthScopes || options.oauthScopes.includes("decisions")) server.tool("ateve_jev", "Evaluate structured choice, score, or noul questions about a shared state.", {
    model: z.enum(["ateve-jev-v1", "ateve-jev-latest", "jev-latest"]).optional(),
    state: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
    questions: z.record(z.string(), z.object({
      type: z.enum(["choice", "score", "noul"]),
      instructions: z.union([z.string().max(8192), z.record(z.string(), z.unknown()),
        z.array(z.unknown()), z.null()]).optional(),
      criteria: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown()), z.null()]).optional(),
    }).strict()).refine(value => Object.keys(value).length >= 1 && Object.keys(value).length <= 32),
  }, { title: "Ateve Jev", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  async (args, extra?: ServerExtra) => {
    const apiKey = productKey();
    if (!apiKey) return formatToolError(new AteveApiError(401, "Missing API key."), "ateve_jev");
    try {
      const result = await withTimeout(signal => callProductApi("/v1/systemone", apiKey, args, signal),
        70_000, "ateve_jev", productSignal(extra));
      if (typeof result.model !== "string" || !result.answers || typeof result.answers !== "object"
        || !result.usage || typeof result.usage !== "object")
        throw new AteveApiError(502, "Ateve Jev returned an invalid response.", false);
      const safe = JSON.parse(redact(JSON.stringify({
        ...(typeof result.id === "string" ? { id: result.id } : {}),
        model: result.model, answers: result.answers, usage: result.usage,
      }), [apiKey]));
      return { content: [{ type: "text" as const, text: JSON.stringify(safe) }], structuredContent: safe };
    } catch (error) { return formatToolError(error, "ateve_jev", apiKey); }
  });
  return server;
}
