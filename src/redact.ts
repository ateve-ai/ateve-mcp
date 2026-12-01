import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/** 每次调用显式传入当前请求的 Key；不保留跨请求凭据。 */
export function redact(text: string, keys: readonly string[] = []): string {
  const variants = keys.filter(Boolean).flatMap(key => [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)]);
  const unique = [...new Set(variants)].sort((a, b) => b.length - a.length);
  let result = text;
  if (unique.length) {
    const pattern = unique.map(key => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    result = result.replace(new RegExp(pattern, "g"), "[REDACTED]");
  }
  // Recognizable Ateve-style credentials are also removed when echoed indirectly.
  return result.replace(/\bsk_[A-Za-z0-9_-]{16,}/g, "[REDACTED]");
}

/** SDK 也可能生成含输入值的错误；只清洗响应文本，不改变路由 ID 或 schema。 */
export function protectTransport(transport: Transport, credentials?: string | readonly string[]): void {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const keys = typeof credentials === "string" ? [credentials] : credentials ?? [];
    if ("error" in message) {
      // Arbitrary SDK error data may contain request headers/body; omit it.
      message = { ...message, error: { code: message.error.code, message: redact(message.error.message, keys) } };
    } else if ("result" in message && keys.length) {
      // Structured tool results also cross this boundary; redact every output field.
      message = { ...message, result: JSON.parse(redact(JSON.stringify(message.result), keys)) };
    }
    return send(message, options);
  };
}
