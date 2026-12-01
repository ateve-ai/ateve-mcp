/**
 * Streamable HTTP 端到端验证：
 * - 带 Authorization Bearer → 正常返回扁平文本；
 * - 不带 Key → 缺 Key 错误；
 * - 非法 Key（mock 401）→ 认证失败映射。
 */
const BASE = process.env.ATEVE_HTTP_URL || "http://127.0.0.1:3081/mcp";

let passed = 0;
let failed = 0;
function assert(cond, label) {
  if (cond) { passed++; console.log(`  ✔ ${label}`); }
  else { failed++; console.log(`  ✘ ${label}`); }
}

async function rpc(body, headers = {}) {
  const res = await fetch(BASE, {
    signal: AbortSignal.timeout(10_000),
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* SSE 场景 */ }
  return { status: res.status, contentType: res.headers.get("content-type"), body: parsed ?? text };
}

console.log("=== Streamable HTTP 端到端验证 ===");

// initialize
const init = await rpc({
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "demo-http", version: "0" } },
});
assert(init.status === 200 && init.body?.result?.serverInfo?.name === "Ateve", "initialize 成功");

// 带合法 Key（mock ok）
const ok = await rpc(
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ateve_web_search", arguments: { query: "demo", max_results: 2 } } },
  { authorization: "Bearer sk_http_demo" },
);
const okText = ok.body?.result?.content?.[0]?.text ?? "";
assert(!ok.body?.result?.isError && okText.includes("Title:"), "带 Key：扁平文本返回");
assert(!okText.includes("sk_http_demo"), "Key 值未泄漏进输出");

// 不带 Key（env 里也没有）
const noKey = await rpc(
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ateve_web_search", arguments: { query: "demo" } } },
);
assert(noKey.body?.result?.isError && (noKey.body?.result?.content?.[0]?.text ?? "").includes("Missing API key"), "无 Key：拒绝调用");

// 401 场景（mock：key=sk_invalid 触发 401）
const badKey = await rpc(
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ateve_web_search", arguments: { query: "demo" } } },
  { authorization: "Bearer sk_invalid" },
);
assert(badKey.body?.result?.isError && (badKey.body?.result?.content?.[0]?.text ?? "").includes("error (401)"), "401：认证失败映射");

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
