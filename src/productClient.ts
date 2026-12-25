import { extractUpstreamAttribution, MCP_USER_AGENT, type UpstreamAttribution } from "./anonymous.js";
import { AteveApiError, throwIfCancelled } from "./errorHandler.js";
import { resolveSearchEndpoint } from "./searchClient.js";

export type ProductPath = "/v1/fetch" | "/v1/systemone" | "/v1/models";

/** Reuse the Search client's origin guard; callers cannot supply an endpoint. */
export async function callProductApi(path: ProductPath, apiKey: string,
  body?: Record<string, unknown>, signal?: AbortSignal,
  onAttribution?: (attr: UpstreamAttribution) => void): Promise<Record<string, unknown>> {
  throwIfCancelled(signal);
  const url = new URL(resolveSearchEndpoint(process.env.ATEVE_API_BASE_URL));
  url.pathname = path;
  const response = await fetch(url.href, {
    method: path === "/v1/models" ? "GET" : "POST",
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json",
      "user-agent": MCP_USER_AGENT,
      ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "error",
    signal,
  });
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new AteveApiError(502, "Ateve API returned invalid JSON.", false); }
  throwIfCancelled(signal);
  onAttribution?.(extractUpstreamAttribution(response.headers));
  if (!response.ok) {
    const envelope = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const raw = envelope.error && typeof envelope.error === "object"
      ? envelope.error as Record<string, unknown> : {};
    const error: Record<string, string> = {};
    for (const key of ["code", "message", "param", "type"])
      if (typeof raw[key] === "string") error[key] = raw[key] as string;
    const safe: Record<string, unknown> = { error };
    if (typeof envelope.id === "string") safe.id = envelope.id;
    throw new AteveApiError(response.status, JSON.stringify(safe), false);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new AteveApiError(502, "Ateve API returned an invalid response.", false);
  return payload as Record<string, unknown>;
}
