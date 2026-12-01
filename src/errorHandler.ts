/**
 * 错误处理：对齐 Exa errorHandler 语义（决策 24，DESIGN.md §3.5）。
 * - 仅对临时性 5xx（500/502/503/504）重试，最多 2 次，指数退避 1s 起；
 * - API 错误保留 API 的标准错误字段，不伪装成空结果；
 * - 统一错误形状：`<tool> error (<status>): <message>` + isError。
 */

import { redact } from "./redact.js";

export class AteveApiError extends Error {
  constructor(readonly statusCode: number, message: string, readonly retryable = true) {
    super(message);
    this.name = "AteveApiError";
  }
}

export const TRANSIENT_STATUS_CODES = new Set([500, 502, 503, 504]);

/** Abort reasons are controlled locally; never echo caller-supplied reasons. */
export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof AteveApiError
      ? signal.reason
      : new AteveApiError(499, "Search request cancelled.", false);
  }
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      try { throwIfCancelled(signal); } catch (error) { reject(error); }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  maxRetries = 2,
  baseDelayMs = 1000,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    throwIfCancelled(signal);
    try {
      const value = await fn();
      throwIfCancelled(signal);
      return value;
    } catch (error) {
      throwIfCancelled(signal);
      const isTransient =
        error instanceof AteveApiError && error.retryable && TRANSIENT_STATUS_CODES.has(error.statusCode);
      if (!isTransient || attempt >= maxRetries) throw error;
      await delay(baseDelayMs * 2 ** attempt, signal);
    }
  }
}

/** One deadline covers all attempts and backoff, and cancels the active work. */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let rejectCancellation: (reason: unknown) => void = () => {};
  const cancelled = new Promise<never>((_, reject) => { rejectCancellation = reject; });
  const cancel = (error: AteveApiError) => {
    controller.abort(error);
    rejectCancellation(error);
  };
  const onParentAbort = () => cancel(new AteveApiError(499, "Search request cancelled.", false));
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(
    () => cancel(new AteveApiError(504, `${label} timed out after ${timeoutMs / 1000}s`, false)),
    timeoutMs,
  );
  if (parentSignal?.aborted) onParentAbort();
  try {
    return await Promise.race([
      cancelled,
      Promise.resolve().then(() => {
        throwIfCancelled(controller.signal);
        return fn(controller.signal);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

export interface ToolErrorResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError: true;
}

export function formatToolError(error: unknown, toolName: string, apiKey?: string): ToolErrorResult {
  if (error instanceof AteveApiError) {
    return {
      content: [{ type: "text", text: `${toolName} error (${error.statusCode}): ${redact(error.message, apiKey ? [apiKey] : [])}` }],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: `${toolName} error (500): Search request failed. Check the server configuration or retry later.` }],
    isError: true,
  };
}
