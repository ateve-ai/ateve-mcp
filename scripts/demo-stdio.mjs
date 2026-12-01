/**
 * stdio 端到端验证：initialize → tools/list → tools/call，
 * 覆盖 正常 / 空结果 / 缺 Key / 401 / 429 / 5xx 重试 各场景（mock 驱动）。
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const SCENARIOS = ["ok", "empty", "401", "429", "503", "missing-key"];

let passed = 0;
let failed = 0;

function assert(cond, label) {
  if (cond) {
    passed++;
    console.log(`  ✔ ${label}`);
  } else {
    failed++;
    console.log(`  ✘ ${label}`);
  }
}

function runScenario(scenario) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ATEVE_API_KEY;
    if (scenario === "missing-key") {
      env.ATEVE_MOCK_SCENARIO = "ok";
    } else {
      env.ATEVE_MOCK_SCENARIO = scenario;
      env.ATEVE_API_KEY = "sk_test_demo_123456";
    }
    const child = spawn("node", [SERVER], { env, stdio: ["pipe", "pipe", "pipe"] });
    const rl = createInterface({ input: child.stdout });
    let id = 0;
    const pending = new Map();
    let stderr = "";
    const timeout = setTimeout(() => {
      for (const { reject } of pending.values()) reject(new Error("Scenario timed out"));
      child.kill();
    }, 10_000);
    const exited = new Promise((resolve) => child.once("close", resolve));

    function send(method, params) {
      const msg = { jsonrpc: "2.0", id: ++id, method, params };
      child.stdin.write(JSON.stringify(msg) + "\n");
      return new Promise((resolve, reject) => pending.set(msg.id, { resolve, reject }));
    }
    rl.on("line", (line) => {
      let parsed;
      try { parsed = JSON.parse(line); } catch { return; }
      if (parsed.id && pending.has(parsed.id)) {
        pending.get(parsed.id).resolve(parsed);
        pending.delete(parsed.id);
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", () => {
      for (const { reject } of pending.values()) reject(new Error("Server exited before replying"));
      pending.clear();
    });
    child.on("error", reject);

    (async () => {
      try {
        const init = await send("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "demo", version: "0" },
        });
        assert(!!init?.result, `${scenario}: initialize 成功`);

        const list = await send("tools/list", {});
        const tools = list?.result?.tools ?? [];
        assert(tools.some((t) => t.name === "ateve_web_search"), `${scenario}: tools/list 含 ateve_web_search`);

        const call = await send("tools/call", {
          name: "ateve_web_search",
          arguments: { query: "Ateve search demo query", max_results: 2 },
        });
        const text = call?.result?.content?.[0]?.text ?? "";
        const isError = !!call?.result?.isError;

        if (scenario === "ok") {
          assert(!isError && text.includes("Title:") && text.includes("URL:"), "正常：扁平文本含 Title/URL");
          assert(text.includes("---"), "正常：多条结果以 --- 分隔");
          assert(!text.includes("sk_test_demo_123456"), "正常：Key 值未泄漏进输出");
          assert(call?.result?.content?.[0]?._meta?.searchTime === 42, "正常：_meta.searchTime=42");
        } else if (scenario === "empty") {
          assert(!isError && text.includes("No search results found"), "空结果：成功文本，不伪装错误");
        } else if (scenario === "missing-key") {
          assert(isError && text.includes("Missing API key"), "缺 Key：拒绝调用并提示配置");
        } else if (scenario === "401") {
          assert(isError && text.includes("error (401)") && text.includes("Invalid API key"), "401：认证失败映射");
        } else if (scenario === "429") {
          assert(isError && text.includes("error (429)") && text.includes("Usage limit exceeded"), "429：可行动提示");
        } else if (scenario === "503") {
          assert(isError && text.includes("error (503)"), "503：服务异常映射（重试次数由 regression 测试验证）");
        }
      } catch (e) {
        failed++;
        console.log(`  ✘ ${scenario}: 异常 ${e?.message ?? e}`);
      } finally {
        clearTimeout(timeout);
        child.kill();
        const force = setTimeout(() => child.kill("SIGKILL"), 2000);
        await exited;
        clearTimeout(force);
        assert(child.signalCode !== "SIGKILL", `${scenario}: 进程按时退出`);
        assert(!stderr.includes("sk_test_demo_123456"), `${scenario}: stderr 不含 Key`);
        resolve();
      }
    })();
  });
}

console.log("=== stdio 端到端验证（mock 驱动）===");
for (const s of SCENARIOS) {
  await runScenario(s);
}
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
