import { extractUpstreamAttribution, MCP_USER_AGENT, type UpstreamAttribution } from "./anonymous.js";
import { AteveApiError, delay, throwIfCancelled } from "./errorHandler.js";
import { resolveApiEndpoint } from "./searchClient.js";
import { redact } from "./redact.js";

export type MediaKind = "image" | "video";

export interface MediaResult {
  id?: string;
  title?: string;
  url?: string;
  publishedAt?: string;
  width?: number;
  height?: number;
  alt?: string;
  hostPageUrl?: string;
  siteName?: string;
  description?: string;
  summary?: string;
  durationSeconds?: number;
  embeddingUrl?: string;
}

export interface MediaResponse {
  requestId: string;
  created: number;
  queryOriginal: string;
  results: MediaResult[];
  searchTime: number;
}

export interface MediaCall {
  kind: MediaKind;
  query: string;
  maxResults: number;
  apiKey: string;
  signal?: AbortSignal;
  requestId?: string;
  onRequestId?: (id: string) => void;
  onAttribution?: (attr: UpstreamAttribution) => void;
}

const STRING_FIELDS = {
  id: "id",
  title: "title",
  url: "url",
  published_at: "publishedAt",
  alt: "alt",
  host_page_url: "hostPageUrl",
  site_name: "siteName",
  description: "description",
  summary: "summary",
  embedding_url: "embeddingUrl",
} as const;

const NUMBER_FIELDS = {
  width: "width",
  height: "height",
  duration_seconds: "durationSeconds",
} as const;

/** Keep only the public media fields. Null or missing optional fields are omitted. */
export function parseMediaResponse(value: unknown): MediaResponse | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const envelope = value as Record<string, unknown>;
  if (typeof envelope.id !== "string" || !envelope.id.trim()) return undefined;
  if (typeof envelope.created !== "number" || !Number.isSafeInteger(envelope.created) || envelope.created < 0) return undefined;
  if (typeof envelope.latency_ms !== "number" || !Number.isFinite(envelope.latency_ms) || envelope.latency_ms < 0) return undefined;
  if (!envelope.query || typeof envelope.query !== "object" || Array.isArray(envelope.query)
    || typeof (envelope.query as Record<string, unknown>).original !== "string") return undefined;
  if (!Array.isArray(envelope.results)) return undefined;
  const results: MediaResult[] = [];
  for (const item of envelope.results) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const raw = item as Record<string, unknown>;
    const result: Record<string, string | number> = {};
    for (const [wire, field] of Object.entries(STRING_FIELDS)) {
      if (raw[wire] == null) continue;
      if (typeof raw[wire] !== "string") return undefined;
      result[field] = raw[wire];
    }
    for (const [wire, field] of Object.entries(NUMBER_FIELDS)) {
      if (raw[wire] == null) continue;
      if (typeof raw[wire] !== "number" || !Number.isFinite(raw[wire]) || raw[wire] < 0) return undefined;
      result[field] = raw[wire];
    }
    results.push(result);
  }
  return { requestId: envelope.id, created: envelope.created,
    queryOriginal: (envelope.query as Record<string, string>).original,
    searchTime: envelope.latency_ms, results };
}

/** Public API fields only, with credentials removed from every string field. */
export function structuredMediaResponse(response: MediaResponse, secrets: string | string[]): Record<string, unknown> {
  const redactions = Array.isArray(secrets) ? secrets : [secrets];
  const wireNames: Record<string, string> = {
    publishedAt: "published_at", hostPageUrl: "host_page_url", siteName: "site_name",
    durationSeconds: "duration_seconds", embeddingUrl: "embedding_url",
  };
  return {
    id: redact(response.requestId, redactions),
    request_id: redact(response.requestId, redactions),
    created: response.created,
    latency_ms: response.searchTime,
    query: { original: redact(response.queryOriginal, redactions) },
    results: response.results.map(result => Object.fromEntries(
      Object.entries(result).map(([key, value]) => [wireNames[key] ?? key,
        typeof value === "string" ? redact(value, redactions) : value]),
    )),
  };
}

function mockMedia(call: MediaCall, scenario: string): MediaResponse {
  if (scenario === "empty") return { requestId: "mock-request", created: 1,
    queryOriginal: call.query, results: [], searchTime: 12 };
  if (["401", "403", "429", "500", "502", "503", "504"].includes(scenario)) {
    throw new AteveApiError(Number(scenario), "Service temporarily unavailable");
  }
  if (call.apiKey === "sk_invalid") throw new AteveApiError(401, "Invalid API key");
  return {
    requestId: "mock-request",
    created: 1,
    queryOriginal: call.query,
    results: call.kind === "image"
      ? [{ title: "Example image", url: "https://example.com/image.jpg", hostPageUrl: "https://example.com/page" }]
      : [{ title: "Example video", url: "https://example.com/watch", durationSeconds: 120 }],
    searchTime: 42,
  };
}

export async function callMediaApi(call: MediaCall): Promise<MediaResponse> {
  throwIfCancelled(call.signal);
  const scenario = process.env.ATEVE_MOCK_SCENARIO;
  if (scenario) {
    await delay(30, call.signal);
    return mockMedia(call, scenario);
  }

  const path = call.kind === "image" ? "/v1/images" : "/v1/videos";
  const url = resolveApiEndpoint(path, process.env.ATEVE_API_BASE_URL);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${call.apiKey}`,
      "user-agent": MCP_USER_AGENT,
      ...(call.requestId ? { "x-request-id": call.requestId } : {}) },
    body: JSON.stringify({ query: call.query, max_results: call.maxResults }),
    redirect: "error",
    signal: call.signal,
  });
  throwIfCancelled(call.signal);
  const recordRequestId = (id: unknown) => {
    if (typeof id === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(id)) call.onRequestId?.(id);
  };
  recordRequestId(res.headers.get("x-request-id"));
  call.onAttribution?.(extractUpstreamAttribution(res.headers));
  if (!res.ok) {
    let message = `Ateve Search API returned ${res.status}`;
    try {
      const body = await res.json() as Record<string, unknown>;
      recordRequestId(body?.id);
      const error = body && typeof body.error === "object" && body.error !== null
        ? body.error as Record<string, unknown> : undefined;
      if (error) {
        const safeError: Record<string, string> = {};
        for (const key of ["code", "message", "param", "type"]) {
          if (typeof error[key] === "string") safeError[key] = error[key] as string;
        }
        const envelope: Record<string, unknown> = { error: safeError };
        if (typeof body.id === "string") envelope.id = body.id;
        if (Object.keys(safeError).length) message = JSON.stringify(envelope);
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
  if (raw && typeof raw === "object") recordRequestId((raw as Record<string, unknown>).id);
  const parsed = parseMediaResponse(raw);
  if (!parsed) throw new AteveApiError(502, "Ateve Search API returned an invalid media response.", false);
  return parsed;
}
