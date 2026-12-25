import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  AnonymousRateLimiter,
  loadAnonymousConfig,
  hashAnonymousIp,
  extractClientName,
  extractMcpSource,
  extractUserAgentClient,
  extractUpstreamAttribution,
} from '../dist/anonymous.js';
import {
  VALKEY_KEY_PREFIX,
  VALKEY_RATE_LIMIT_LUA,
  SharedAnonymousRateLimiter,
  buildDailyValkeyKey,
  buildQpsValkeyKey,
  loadValkeyConfig,
  secondsUntilNextUtcMidnightWithBuffer,
} from '../dist/valkeyRateLimiter.js';

const FREE_KEY = 'sk_anon_pool_secret_value_never_leak';

async function startHttpServer(t, extraEnv = {}) {
  const child = spawn(process.execPath, ['dist/index.js', '--http'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ATEVE_MCP_HTTP_PORT: '0',
      ATEVE_MOCK_SCENARIO: 'success',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server start timeout. stderr=${stderr}`)), 10_000);
    // Use explicit ephemeral port by binding via ATEVE_MCP_HTTP_PORT
    child.stderr.on('data', () => {
      const m = stderr.match(/listening on port (\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}). stderr=${stderr}`));
    });
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  });

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

async function pickFreePort() {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => resolve(addr.port));
    });
    s.on('error', reject);
  });
}

async function rpcPost(url, payload, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = undefined; }
  return { status: res.status, body, text };
}

test('AnonymousRateLimiter enforces 1s sliding window QPS, UTC daily reset, and does not charge QPS-rejected calls', () => {
  const cfg = loadAnonymousConfig({
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
    ATEVE_MCP_ANON_DAILY_LIMIT: '3',
    ATEVE_MCP_ANON_QPS_LIMIT: '2',
  });
  assert.ok(cfg);
  assert.equal(cfg.dailyLimit, 3);
  assert.equal(cfg.qpsLimit, 2);
  assert.equal(cfg.signupUrl, 'https://app.ateve.ai/mcp-keys');

  let now = Date.UTC(2026, 11, 24, 23, 59, 58, 0);
  const limiter = new AnonymousRateLimiter(cfg, () => now);

  // 2 calls within 1s succeed
  assert.equal(limiter.checkAndConsume('203.0.113.10').allowed, true);
  now += 200;
  assert.equal(limiter.checkAndConsume('203.0.113.10').allowed, true);

  // 3rd call within same 1s hits QPS limit, returns exact guidance, and does NOT consume daily quota
  now += 200;
  const qpsHit = limiter.checkAndConsume('203.0.113.10');
  assert.equal(qpsHit.allowed, false);
  assert.equal(qpsHit.limitType, 'qps');
  assert.equal(qpsHit.remainingDaily, 1);
  assert.match(qpsHit.message, /free MCP rate limit/i);
  assert.match(qpsHit.message, /https:\/\/app\.ateve\.ai\/mcp-keys/);

  // Different IP is independent
  assert.equal(limiter.checkAndConsume('198.51.100.7').allowed, true);

  // After 1s sliding window expires, 3rd call succeeds (reaching daily limit of 3)
  now += 1_000;
  const third = limiter.checkAndConsume('203.0.113.10');
  assert.equal(third.allowed, true);
  assert.equal(third.remainingDaily, 0);

  // 4th call same UTC day hits daily_quota limit
  now += 100;
  const dailyHit = limiter.checkAndConsume('203.0.113.10');
  assert.equal(dailyHit.allowed, false);
  assert.equal(dailyHit.limitType, 'daily_quota');
  assert.match(dailyHit.message, /daily free MCP request limit/i);
  assert.match(dailyHit.message, /https:\/\/app\.ateve\.ai\/mcp-keys/);

  // Cross UTC midnight -> daily quota resets automatically
  now = Date.UTC(2026, 11, 25, 0, 0, 1, 0);
  const nextDay = limiter.checkAndConsume('203.0.113.10');
  assert.equal(nextDay.allowed, true);
  assert.equal(nextDay.remainingDaily, 2);
});

test('Keyless HTTP hybrid mode exposes only ateve_web_search and ateve_fetch, ignores list/init for quota, enforces IP limits, and emits structured telemetry', async t => {
  const port = await pickFreePort();
  const server = await startHttpServer(t, {
    ATEVE_MCP_HTTP_PORT: String(port),
    ATEVE_MCP_AUTH_MODE: 'hybrid',
    ATEVE_MCP_RESOURCE_URL: 'https://mcp.example/mcp',
    ATEVE_OAUTH_ISSUER: 'https://app.example',
    ATEVE_OAUTH_RESOLVE_URL: 'https://resolver.example/resolve',
    ATEVE_MCP_SERVICE_TOKEN: `service-${'s'.repeat(40)}`,
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
    ATEVE_MCP_ANON_DAILY_LIMIT: '2',
    ATEVE_MCP_ANON_QPS_LIMIT: '2',
  });

  const ipHeader = { 'x-forwarded-for': '198.51.100.1, 203.0.113.42', 'user-agent': 'Claude-Code/2.1.229' };

  // Repeated initialize & tools/list must NOT consume quota or hit QPS limit
  for (let i = 0; i < 4; i++) {
    const listed = await rpcPost(server.url, { jsonrpc: '2.0', id: i + 1, method: 'tools/list', params: {} }, ipHeader);
    assert.equal(listed.status, 200);
    const names = listed.body.result.tools.map(tool => tool.name);
    assert.deepEqual(names, ['ateve_web_search', 'ateve_fetch']);
  }

  // Tool 1: ateve_web_search succeeds without API key
  const call1 = await rpcPost(server.url, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'ateve_web_search', arguments: { query: 'ateve mcp keyless' } },
  }, ipHeader);
  assert.equal(call1.status, 200);
  assert.equal(call1.body.result.isError, undefined);
  assert.ok(!call1.text.includes(FREE_KEY));

  // Tool 2: ateve_fetch shares the same daily quota (now 2/2 used)
  const call2 = await rpcPost(server.url, {
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'ateve_fetch', arguments: { url: 'https://example.com/article' } },
  }, ipHeader);
  assert.equal(call2.status, 200);
  assert.ok(!call2.text.includes(FREE_KEY));

  // Tool 3: 3rd call from same IP hits daily_quota limit and returns signup guidance
  const call3 = await rpcPost(server.url, {
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'ateve_web_search', arguments: { query: 'over daily limit' } },
  }, ipHeader);
  assert.equal(call3.status, 200);
  assert.equal(call3.body.result.isError, true);
  assert.match(call3.body.result.content[0].text, /daily free MCP request limit/i);
  assert.match(call3.body.result.content[0].text, /https:\/\/app\.ateve\.ai\/mcp-keys/);

  // Authenticated API key call still exposes all 5 renamed tools and bypasses anonymous limit
  const authedList = await rpcPost(server.url, {
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/list',
    params: {},
  }, { authorization: 'Bearer sk_paid_user_key', ...ipHeader });
  assert.equal(authedList.status, 200);
  assert.deepEqual(
    authedList.body.result.tools.map(tool => tool.name),
    ['ateve_web_search', 'ateve_image_search', 'ateve_video_search', 'ateve_fetch', 'ateve_jev'],
  );

  // Verify structured telemetry logs on stdout (no raw IP, no API key)
  const logLines = server.getStdout().trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(logLines.length >= 3);
  const expectedHash = hashAnonymousIp('203.0.113.42');
  const rateLimitedLog = logLines.find(e => e.request_status === 'rate_limited');
  assert.ok(rateLimitedLog);
  assert.equal(rateLimitedLog.service, 'mcp');
  assert.equal(rateLimitedLog.event, 'mcp.tool_call');
  assert.equal(rateLimitedLog.request_channel, 'mcp');
  assert.equal(rateLimitedLog.auth_type, 'anonymous');
  assert.equal(rateLimitedLog.auth_mode, 'anonymous');
  assert.equal(rateLimitedLog.mcp_client_name, 'claude-code');
  assert.equal(rateLimitedLog.client_name, 'claude-code');
  assert.equal(rateLimitedLog.mcp_source, null);
  assert.equal(rateLimitedLog.mcp_ua_client, 'claude-code');
  assert.ok(typeof rateLimitedLog.event_time === 'string' && rateLimitedLog.event_time.endsWith('Z'));
  assert.equal(rateLimitedLog.anon_ip_hash, expectedHash);
  assert.equal(rateLimitedLog.rate_limit_type, 'daily_quota');
  assert.equal(rateLimitedLog.rate_limit_backend, 'memory');
  assert.equal(rateLimitedLog.signup_prompt_returned, true);
  const listLog = logLines.find(e => e.mcp_method === 'tools/list');
  assert.ok(listLog);
  assert.equal(listLog.event, 'mcp.tools_list');
  assert.equal(listLog.request_channel, 'mcp');
  assert.ok(!server.getStdout().includes('203.0.113.42'));
  assert.ok(!server.getStdout().includes(FREE_KEY));
});

test('extractClientName prioritizes query client param and identifies common coding agents safely', () => {
  assert.equal(extractClientName({ 'user-agent': 'undici' }, 'codex-plugin'), 'codex-plugin');
  assert.equal(extractClientName({ 'user-agent': 'Claude-Code/2.1.229' }), 'claude-code');
  assert.equal(extractClientName({ 'user-agent': 'codex-cli/0.177.4' }), 'codex');
  assert.equal(extractClientName({ 'user-agent': 'Cursor/0.49.0' }), 'cursor');
  assert.equal(extractClientName({}), 'unknown');
});

test('x-ateve-source header wins over ?client= and User-Agent, and is sanitized', () => {
  const ua = { 'user-agent': 'Claude-Code/2.1.229' };
  assert.equal(extractClientName({ ...ua, 'x-ateve-source': 'Claude-Code-Plugin' }, 'other'), 'claude-code-plugin');
  assert.equal(extractClientName({ ...ua }, 'codex-plugin'), 'codex-plugin');
  assert.equal(extractClientName({ ...ua, 'x-ateve-source': '  ' }, 'cursor-plugin'), 'cursor-plugin');
  assert.equal(extractMcpSource({ 'x-ateve-source': 'bad<script>name' }), 'badscriptname');
  assert.equal(extractMcpSource({ 'x-ateve-source': 'a'.repeat(80) }).length, 48);
  assert.equal(extractMcpSource({ 'x-ateve-source': ['first', 'second'] }), 'first');
  assert.equal(extractMcpSource(ua), undefined);
  assert.equal(extractUserAgentClient({ ...ua, 'x-ateve-source': 'cursor-plugin' }), 'claude-code');
});

test('tool call and lifecycle logs carry mcp_source and mcp_ua_client from the x-ateve-source header', async t => {
  const port = await pickFreePort();
  const server = await startHttpServer(t, {
    ATEVE_MCP_HTTP_PORT: String(port),
    ATEVE_MCP_AUTH_MODE: 'hybrid',
    ATEVE_MCP_RESOURCE_URL: 'https://mcp.example/mcp',
    ATEVE_OAUTH_ISSUER: 'https://app.example',
    ATEVE_OAUTH_RESOLVE_URL: 'https://resolver.example/resolve',
    ATEVE_MCP_SERVICE_TOKEN: `service-${'s'.repeat(40)}`,
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
  });
  const headers = { 'x-forwarded-for': '198.51.100.7', 'user-agent': 'codex-cli/0.180.0', 'x-ateve-source': 'codex-plugin' };
  const init = await rpcPost(server.url + '?client=ignored-by-header', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0.180.0' } } }, headers);
  assert.equal(init.status, 200);
  const call = await rpcPost(server.url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ateve_web_search', arguments: { query: 'source header' } } }, headers);
  assert.equal(call.status, 200);
  const logs = server.getStdout().trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const initLog = logs.find(e => e.event === 'mcp.initialize');
  assert.equal(initLog.mcp_client_name, 'codex-mcp-client');
  assert.equal(initLog.mcp_source, 'codex-plugin');
  assert.equal(initLog.mcp_ua_client, 'codex');
  const toolLog = logs.find(e => e.event === 'mcp.tool_call');
  assert.equal(toolLog.mcp_client_name, 'codex-plugin');
  assert.equal(toolLog.mcp_source, 'codex-plugin');
  assert.equal(toolLog.mcp_ua_client, 'codex');
});

test('extractUpstreamAttribution accepts valid 64-hex hashes and drops malformed headers', () => {
  const validTeam = 'a'.repeat(64);
  const validDev = 'b'.repeat(64);
  assert.deepEqual(
    extractUpstreamAttribution(new Headers({
      'x-ateve-team-hash': validTeam.toUpperCase(),
      'x-ateve-developer-hash': validDev,
    })),
    { teamHash: validTeam, developerHash: validDev },
  );
  assert.deepEqual(
    extractUpstreamAttribution(new Headers({
      'x-ateve-team-hash': 'not-a-hex-hash',
      'x-ateve-developer-hash': 'unknown',
    })),
    {},
  );
});

test('initialize request logs clientInfo.name and version without consuming anonymous quota', async t => {
  const port = await pickFreePort();
  const server = await startHttpServer(t, {
    ATEVE_MCP_HTTP_PORT: String(port),
    ATEVE_MCP_AUTH_MODE: 'hybrid',
    ATEVE_MCP_RESOURCE_URL: 'https://mcp.example/mcp',
    ATEVE_OAUTH_ISSUER: 'https://app.example',
    ATEVE_OAUTH_RESOLVE_URL: 'https://resolver.example/resolve',
    ATEVE_MCP_SERVICE_TOKEN: `service-${'s'.repeat(40)}`,
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
    ATEVE_MCP_ANON_DAILY_LIMIT: '1',
    ATEVE_MCP_ANON_QPS_LIMIT: '1',
  });

  const res = await rpcPost(`${server.url}?client=cursor-mcp`, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'Cursor', version: '0.49.2' },
    },
  }, { 'x-forwarded-for': '203.0.113.99', 'user-agent': 'undici' });
  assert.equal(res.status, 200);

  // Confirm initialize did not consume the 1/day quota
  const call1 = await rpcPost(`${server.url}?client=cursor-mcp`, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ateve_web_search', arguments: { query: 'hello' } },
  }, { 'x-forwarded-for': '203.0.113.99', 'user-agent': 'undici' });
  assert.equal(call1.status, 200);
  assert.equal(call1.body.result.isError, undefined);

  const logs = server.getStdout().trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const initLog = logs.find(e => e.event === 'mcp.initialize');
  assert.ok(initLog);
  assert.equal(initLog.client_name, 'cursor');
  assert.equal(initLog.client_version, '0.49.2');
  assert.equal(initLog.auth_mode, 'anonymous');

  const toolLog = logs.find(e => e.event === 'mcp.tool_call');
  assert.ok(toolLog);
  assert.equal(toolLog.client_name, 'cursor-mcp');
});

test("buildSignupUrlForIp keeps /mcp-keys and /keys clean without per-IP suffix", async () => {
  const { buildSignupUrlForIp, hashAnonymousIp } = await import("../dist/anonymous.js");
  const ipHash = hashAnonymousIp("203.0.113.42");
  const mcpKeys = buildSignupUrlForIp("https://app.ateve.ai/mcp-keys", ipHash);
  assert.equal(mcpKeys.url, "https://app.ateve.ai/mcp-keys");
  assert.equal(mcpKeys.ref, null);

  const plainKeys = buildSignupUrlForIp("https://app.ateve.ai/keys", ipHash);
  assert.equal(plainKeys.url, "https://app.ateve.ai/keys");
  assert.equal(plainKeys.ref, null);
});

/**
 * In-memory faithful emulator of VALKEY_RATE_LIMIT_LUA for deterministic unit tests.
 */
function createMockValkeyBackend() {
  const strings = new Map(); // key -> { value: number, expireAtMs: number | null }
  const zsets = new Map();   // key -> { entries: Map<string, number>, expireAtMs: number | null }
  const seenKeys = [];
  const seenTtls = [];

  const client = {
    status: 'ready',
    async eval(script, numKeys, ...args) {
      assert.equal(script, VALKEY_RATE_LIMIT_LUA);
      assert.equal(numKeys, 2);
      const [dailyKey, qpsKey, nowMs, qpsWindowMs, qpsLimit, dailyLimit, dailyTtlSec, qpsTtlMs, member] = args;
      seenKeys.push({ dailyKey, qpsKey });
      seenTtls.push({ dailyTtlSec, qpsTtlMs });

      let dailyEntry = strings.get(dailyKey);
      if (dailyEntry && dailyEntry.expireAtMs !== null && dailyEntry.expireAtMs <= nowMs) {
        strings.delete(dailyKey);
        dailyEntry = undefined;
      }
      const dailyCount = dailyEntry ? dailyEntry.value : 0;
      if (dailyCount >= dailyLimit) {
        return [0, 1, 0];
      }

      let qpsEntry = zsets.get(qpsKey);
      if (qpsEntry && qpsEntry.expireAtMs !== null && qpsEntry.expireAtMs <= nowMs) {
        zsets.delete(qpsKey);
        qpsEntry = undefined;
      }
      if (!qpsEntry) {
        qpsEntry = { entries: new Map(), expireAtMs: null };
        zsets.set(qpsKey, qpsEntry);
      }
      const cutoff = nowMs - qpsWindowMs;
      for (const [m, score] of qpsEntry.entries) {
        if (score <= cutoff) qpsEntry.entries.delete(m);
      }
      if (qpsEntry.entries.size >= qpsLimit) {
        return [0, 2, Math.max(0, dailyLimit - dailyCount)];
      }

      qpsEntry.entries.set(String(member), Number(nowMs));
      qpsEntry.expireAtMs = Number(nowMs) + Number(qpsTtlMs);

      const newDaily = dailyCount + 1;
      const expireAtMs = dailyEntry?.expireAtMs ?? (Number(nowMs) + Number(dailyTtlSec) * 1_000);
      strings.set(dailyKey, { value: newDaily, expireAtMs });

      return [1, 0, Math.max(0, dailyLimit - newDaily)];
    },
  };

  return { client, strings, zsets, seenKeys, seenTtls };
}

test('loadValkeyConfig parses host/TLS/auth/timeout and returns undefined when unconfigured', () => {
  assert.equal(loadValkeyConfig({}), undefined);

  const cfg = loadValkeyConfig({
    ATEVE_MCP_VALKEY_HOST: 'valkey.example',
    ATEVE_MCP_VALKEY_PORT: '6379',
    ATEVE_MCP_VALKEY_TLS: 'true',
    ATEVE_MCP_VALKEY_DB: '0',
    ATEVE_MCP_VALKEY_TIMEOUT_MS: '80',
    ATEVE_MCP_VALKEY_USERNAME: 'default',
    ATEVE_MCP_VALKEY_PASSWORD: 'test-token-value',
  });
  assert.deepEqual(cfg, {
    host: 'valkey.example',
    port: 6379,
    username: 'default',
    password: 'test-token-value',
    tls: true,
    db: 0,
    timeoutMs: 80,
  });

  const fromUrl = loadValkeyConfig({
    ATEVE_MCP_VALKEY_URL: 'redis://127.0.0.1:6380/2',
  });
  assert.deepEqual(fromUrl, {
    host: '127.0.0.1',
    port: 6380,
    tls: false,
    db: 2,
    timeoutMs: 100,
  });

  assert.throws(() => loadValkeyConfig({ ATEVE_MCP_VALKEY_HOST: 'localhost', ATEVE_MCP_VALKEY_TIMEOUT_MS: '5' }));
  assert.throws(() => loadValkeyConfig({ ATEVE_MCP_VALKEY_HOST: 'localhost', ATEVE_MCP_VALKEY_TLS: 'maybe' }));
});

test('SharedAnonymousRateLimiter shares daily quota and QPS across two instances, skips charging QPS rejects, and resets at UTC midnight', async () => {
  const cfg = loadAnonymousConfig({
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
    ATEVE_MCP_ANON_DAILY_LIMIT: '3',
    ATEVE_MCP_ANON_QPS_LIMIT: '2',
  });
  const backend = createMockValkeyBackend();
  let now = Date.UTC(2026, 11, 25, 23, 59, 58, 0);
  const logs = [];

  const limiterA = new SharedAnonymousRateLimiter(cfg, {
    client: backend.client,
    nowFn: () => now,
    logWriter: e => logs.push(e),
  });
  const limiterB = new SharedAnonymousRateLimiter(cfg, {
    client: backend.client,
    nowFn: () => now,
    logWriter: e => logs.push(e),
  });

  const ip = '203.0.113.55';
  const ipHash = hashAnonymousIp(ip);

  // Pod A call 1 + Pod B call 2 within 1s -> both allowed
  const r1 = await limiterA.checkAndConsume(ip);
  assert.equal(r1.allowed, true);
  assert.equal(r1.backend, 'valkey');
  assert.equal(r1.remainingDaily, 2);

  now += 200;
  const r2 = await limiterB.checkAndConsume(ip);
  assert.equal(r2.allowed, true);
  assert.equal(r2.backend, 'valkey');
  assert.equal(r2.remainingDaily, 1);

  // Pod A call 3 within same 1s -> rejected by shared QPS=2, daily quota NOT consumed
  now += 200;
  const r3 = await limiterA.checkAndConsume(ip);
  assert.equal(r3.allowed, false);
  assert.equal(r3.limitType, 'qps');
  assert.equal(r3.backend, 'valkey');
  assert.equal(r3.remainingDaily, 1);
  assert.match(r3.message, /free MCP rate limit/i);

  // Verify key prefix, no raw IP, and TTL calculations
  const expectedDailyKey = buildDailyValkeyKey('2026-12-25', ipHash);
  const expectedQpsKey = buildQpsValkeyKey(ipHash);
  assert.equal(expectedDailyKey, `${VALKEY_KEY_PREFIX}daily:2026-12-25:${ipHash}`);
  assert.equal(expectedQpsKey, `${VALKEY_KEY_PREFIX}qps:${ipHash}`);
  assert.ok(!expectedDailyKey.includes(ip));
  assert.ok(!expectedQpsKey.includes(ip));
  assert.equal(backend.seenKeys[0].dailyKey, expectedDailyKey);
  assert.equal(backend.seenKeys[0].qpsKey, expectedQpsKey);
  assert.equal(backend.seenTtls[0].dailyTtlSec, secondsUntilNextUtcMidnightWithBuffer(Date.UTC(2026, 11, 25, 23, 59, 58, 0)));
  assert.equal(backend.seenTtls[0].dailyTtlSec, 2 + 3600);
  assert.equal(backend.seenTtls[0].qpsTtlMs, 5000);

  // After 1s sliding window expires, Pod B call 4 succeeds and exhausts daily limit (3/3)
  now += 1_000;
  const r4 = await limiterB.checkAndConsume(ip);
  assert.equal(r4.allowed, true);
  assert.equal(r4.backend, 'valkey');
  assert.equal(r4.remainingDaily, 0);

  // Pod A call 5 -> rejected by shared daily_quota
  now += 100;
  const r5 = await limiterA.checkAndConsume(ip);
  assert.equal(r5.allowed, false);
  assert.equal(r5.limitType, 'daily_quota');
  assert.equal(r5.backend, 'valkey');
  assert.equal(r5.remainingDaily, 0);
  assert.match(r5.message, /daily free MCP request limit/i);

  // Cross UTC midnight -> new daily key, quota resets cleanly
  now = Date.UTC(2026, 11, 26, 0, 0, 1, 0);
  const r6 = await limiterB.checkAndConsume(ip);
  assert.equal(r6.allowed, true);
  assert.equal(r6.backend, 'valkey');
  assert.equal(r6.remainingDaily, 2);
  assert.equal(backend.seenKeys.at(-1).dailyKey, buildDailyValkeyKey('2026-12-26', ipHash));
  assert.equal(logs.length, 0);
});

test('SharedAnonymousRateLimiter degrades to local memory on Valkey error, timeout, or non-ready status with structured warnings', async () => {
  const cfg = loadAnonymousConfig({
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
    ATEVE_MCP_ANON_DAILY_LIMIT: '2',
    ATEVE_MCP_ANON_QPS_LIMIT: '2',
  });
  const logs = [];
  let now = Date.UTC(2026, 11, 25, 12, 0, 0, 0);

  // 1) Error rejection -> falls back to memory & still enforces memory daily limit (no fail-open)
  const failingClient = {
    status: 'ready',
    async eval() {
      const err = new Error('Connection reset by peer');
      err.code = 'ECONNRESET';
      throw err;
    },
  };
  const errLimiter = new SharedAnonymousRateLimiter(cfg, {
    client: failingClient,
    timeoutMs: 50,
    nowFn: () => now,
    logWriter: e => logs.push(e),
  });
  const ip = '198.51.100.88';
  const f1 = await errLimiter.checkAndConsume(ip, now, 'req-1');
  const f2 = await errLimiter.checkAndConsume(ip, now + 100, 'req-2');
  const f3 = await errLimiter.checkAndConsume(ip, now + 1_200, 'req-3');
  assert.equal(f1.allowed, true);
  assert.equal(f1.backend, 'memory');
  assert.equal(f2.allowed, true);
  assert.equal(f2.backend, 'memory');
  assert.equal(f3.allowed, false);
  assert.equal(f3.limitType, 'daily_quota');
  assert.equal(f3.backend, 'memory');
  assert.equal(logs.length, 3);
  assert.equal(logs[0].event, 'mcp.rate_limit_fallback');
  assert.equal(logs[0].level, 'warn');
  assert.equal(logs[0].rate_limit_backend, 'memory');
  assert.equal(logs[0].fallback_from, 'valkey');
  assert.equal(logs[0].fallback_reason, 'ECONNRESET');
  assert.equal(logs[0].client_ip_hash, hashAnonymousIp(ip));
  assert.equal(logs[0].request_id, 'req-1');

  // 2) Slow Valkey exceeding timeoutMs -> fast timeout and memory fallback
  const slowLogs = [];
  const slowClient = {
    status: 'ready',
    async eval() {
      await new Promise(resolve => setTimeout(resolve, 300));
      return [1, 0, 1];
    },
  };
  const slowLimiter = new SharedAnonymousRateLimiter(cfg, {
    client: slowClient,
    timeoutMs: 40,
    nowFn: () => now,
    logWriter: e => slowLogs.push(e),
  });
  const t0 = performance.now();
  const s1 = await slowLimiter.checkAndConsume(ip, now, 'req-slow');
  const elapsed = performance.now() - t0;
  assert.equal(s1.allowed, true);
  assert.equal(s1.backend, 'memory');
  assert.ok(elapsed < 200, `Expected fast timeout fallback, got ${elapsed}ms`);
  assert.equal(slowLogs[0].fallback_reason, 'timeout');

  // 3) Non-ready client status -> immediate fallback without calling eval
  const nonReadyLogs = [];
  let evalCalled = false;
  const nonReadyLimiter = new SharedAnonymousRateLimiter(cfg, {
    client: {
      status: 'reconnecting',
      async eval() {
        evalCalled = true;
        return [1, 0, 1];
      },
    },
    nowFn: () => now,
    logWriter: e => nonReadyLogs.push(e),
  });
  const nr = await nonReadyLimiter.checkAndConsume(ip, now, 'req-nr');
  assert.equal(nr.allowed, true);
  assert.equal(nr.backend, 'memory');
  assert.equal(evalCalled, false);
  assert.equal(nonReadyLogs[0].fallback_reason, 'client_reconnecting');
});

test('HTTP server starts cleanly when Valkey is unreachable, falls back to memory, and logs rate_limit_backend', async t => {
  const httpPort = await pickFreePort();
  const closedValkeyPort = await pickFreePort();
  const server = await startHttpServer(t, {
    ATEVE_MCP_HTTP_PORT: String(httpPort),
    ATEVE_MCP_AUTH_MODE: 'hybrid',
    ATEVE_MCP_RESOURCE_URL: 'https://mcp.example/mcp',
    ATEVE_OAUTH_ISSUER: 'https://app.example',
    ATEVE_OAUTH_RESOLVE_URL: 'https://resolver.example/resolve',
    ATEVE_MCP_SERVICE_TOKEN: `service-${'s'.repeat(40)}`,
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
    ATEVE_MCP_ANON_DAILY_LIMIT: '1',
    ATEVE_MCP_ANON_QPS_LIMIT: '2',
    ATEVE_MCP_VALKEY_HOST: '127.0.0.1',
    ATEVE_MCP_VALKEY_PORT: String(closedValkeyPort),
    ATEVE_MCP_VALKEY_TLS: 'false',
    ATEVE_MCP_VALKEY_TIMEOUT_MS: '50',
  });

  const headers = { 'x-forwarded-for': '203.0.113.77', 'user-agent': 'Cursor/0.50.0' };
  const c1 = await rpcPost(server.url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'ateve_web_search', arguments: { query: 'fallback ok' } },
  }, headers);
  assert.equal(c1.status, 200);
  assert.equal(c1.body.result.isError, undefined);

  const c2 = await rpcPost(server.url, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ateve_fetch', arguments: { url: 'https://example.com' } },
  }, headers);
  assert.equal(c2.status, 200);
  assert.equal(c2.body.result.isError, true);
  assert.match(c2.body.result.content[0].text, /daily free MCP request limit/i);

  const logs = server.getStdout().trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(logs.some(e => e.event === 'mcp.rate_limiter_init' && e.rate_limit_backend === 'valkey'));
  assert.ok(logs.some(e => e.event === 'mcp.rate_limit_fallback' && e.level === 'warn' && e.rate_limit_backend === 'memory'));
  const toolLogs = logs.filter(e => e.event === 'mcp.tool_call');
  assert.equal(toolLogs.length, 2);
  assert.equal(toolLogs[0].rate_limit_backend, 'memory');
  assert.equal(toolLogs[0].request_status, 'success');
  assert.equal(toolLogs[1].rate_limit_backend, 'memory');
  assert.equal(toolLogs[1].request_status, 'rate_limited');
  assert.equal(toolLogs[1].rate_limit_type, 'daily_quota');
});

async function startLocalRedisIfAvailable(t) {
  const { execFileSync } = await import('node:child_process');
  let redisBin;
  for (const bin of ['valkey-server', 'redis-server']) {
    try {
      redisBin = execFileSync('which', [bin], { encoding: 'utf8' }).trim();
      if (redisBin) break;
    } catch { /* try next */ }
  }
  if (!redisBin) return undefined;

  const port = await pickFreePort();
  const proc = spawn(redisBin, [
    '--port', String(port),
    '--bind', '127.0.0.1',
    '--save', '',
    '--appendonly', 'no',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let output = '';
  proc.stdout.on('data', d => { output += d.toString(); });
  proc.stderr.on('data', d => { output += d.toString(); });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`redis-server start timeout: ${output}`)), 5_000);
    const check = () => {
      if (/Ready to accept connections/i.test(output)) {
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stdout.on('data', check);
    proc.stderr.on('data', check);
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`redis-server exited (${code}): ${output}`));
    });
  });

  t.after(async () => {
    proc.kill('SIGTERM');
    await new Promise(resolve => proc.once('exit', resolve));
  });

  return { host: '127.0.0.1', port };
}

test('Real Valkey/Redis Lua integration: two HTTP replicas share daily quota & 2 QPS burst without charging QPS rejects', async t => {
  const redisInfo = process.env.VALKEY_TEST_HOST
    ? { host: process.env.VALKEY_TEST_HOST, port: Number(process.env.VALKEY_TEST_PORT || 6379) }
    : await startLocalRedisIfAvailable(t);
  if (!redisInfo) {
    t.skip('No local valkey-server/redis-server or VALKEY_TEST_HOST available');
    return;
  }

  const { Redis } = await import('ioredis');
  const inspector = new Redis({ host: redisInfo.host, port: redisInfo.port });
  t.after(async () => {
    await inspector.quit().catch(() => inspector.disconnect());
  });

  // Part 1: Direct Lua execution across two SharedAnonymousRateLimiter instances (6 concurrent burst)
  const cfg = loadAnonymousConfig({
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
    ATEVE_MCP_ANON_DAILY_LIMIT: '5',
    ATEVE_MCP_ANON_QPS_LIMIT: '2',
  });
  const valkeyConfig = { host: redisInfo.host, port: redisInfo.port, tls: false, db: 0, timeoutMs: 200 };
  const l1 = new SharedAnonymousRateLimiter(cfg, { valkeyConfig, logWriter: () => {} });
  const l2 = new SharedAnonymousRateLimiter(cfg, { valkeyConfig, logWriter: () => {} });
  t.after(async () => {
    await Promise.all([l1.close(), l2.close()]);
  });

  // Wait briefly for both ioredis connections to reach ready
  const waitReady = async (limiter) => {
    for (let i = 0; i < 50; i++) {
      const probe = await limiter.checkAndConsume('198.51.100.250', Date.UTC(2026, 11, 20, 10, 0, 0, 0));
      if (probe.backend === 'valkey') return;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.fail('Valkey client did not become ready');
  };
  await Promise.all([waitReady(l1), waitReady(l2)]);

  const burstIp = '198.51.100.201';
  const burstHash = hashAnonymousIp(burstIp);
  const t0 = Date.UTC(2026, 11, 25, 18, 0, 0, 0);
  const burstResults = await Promise.all([
    l1.checkAndConsume(burstIp, t0),
    l2.checkAndConsume(burstIp, t0),
    l1.checkAndConsume(burstIp, t0),
    l2.checkAndConsume(burstIp, t0),
    l1.checkAndConsume(burstIp, t0),
    l2.checkAndConsume(burstIp, t0),
  ]);
  const burstAllowed = burstResults.filter(r => r.allowed);
  const burstQpsDenied = burstResults.filter(r => !r.allowed && r.limitType === 'qps');
  assert.equal(burstAllowed.length, 2);
  assert.equal(burstQpsDenied.length, 4);
  assert.ok(burstResults.every(r => r.backend === 'valkey'));

  const dailyKey = buildDailyValkeyKey('2026-12-25', burstHash);
  const qpsKey = buildQpsValkeyKey(burstHash);
  assert.equal(await inspector.get(dailyKey), '2');
  const dailyTtl = await inspector.ttl(dailyKey);
  assert.ok(dailyTtl > 6 * 3600 && dailyTtl <= 7 * 3600 + 5, `Unexpected daily TTL: ${dailyTtl}`);
  const qpsPttl = await inspector.pttl(qpsKey);
  assert.ok(qpsPttl > 0 && qpsPttl <= 5000, `Unexpected QPS PTTL: ${qpsPttl}`);
  assert.equal(await inspector.zcard(qpsKey), 2);

  // Date rollover resets daily quota cleanly
  const nextDayRes = await l2.checkAndConsume(burstIp, Date.UTC(2026, 11, 26, 0, 0, 2, 0));
  assert.equal(nextDayRes.allowed, true);
  assert.equal(nextDayRes.remainingDaily, 4);
  assert.equal(await inspector.get(buildDailyValkeyKey('2026-12-26', burstHash)), '1');

  // Part 2: Two real HTTP server processes sharing the same Valkey backend
  const http = await import('node:http');
  const upstreamApi = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/fetch') {
      res.end(JSON.stringify({ title: 'Mock Page', content: '# Mock Content' }));
    } else {
      res.end(JSON.stringify({ results: [{ title: 'Mock Result', url: 'https://example.com', snippet: 'ok' }], latency_ms: 5 }));
    }
  });
  await new Promise(resolve => upstreamApi.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstreamApi.address().port;
  t.after(async () => {
    upstreamApi.closeAllConnections();
    await new Promise(resolve => upstreamApi.close(resolve));
  });

  const [portA, portB] = await Promise.all([pickFreePort(), pickFreePort()]);
  const sharedEnv = {
    ATEVE_MOCK_SCENARIO: '',
    ATEVE_API_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
    ATEVE_MCP_AUTH_MODE: 'hybrid',
    ATEVE_MCP_RESOURCE_URL: 'https://mcp.example/mcp',
    ATEVE_OAUTH_ISSUER: 'https://app.example',
    ATEVE_OAUTH_RESOLVE_URL: 'https://resolver.example/resolve',
    ATEVE_MCP_SERVICE_TOKEN: `service-${'s'.repeat(40)}`,
    ATEVE_MCP_FREE_TIER_API_KEY: FREE_KEY,
    ATEVE_MCP_ANON_DAILY_LIMIT: '4',
    ATEVE_MCP_ANON_QPS_LIMIT: '2',
    ATEVE_MCP_VALKEY_HOST: redisInfo.host,
    ATEVE_MCP_VALKEY_PORT: String(redisInfo.port),
    ATEVE_MCP_VALKEY_TLS: 'false',
    ATEVE_MCP_VALKEY_TIMEOUT_MS: '100',
  };
  const [podA, podB] = await Promise.all([
    startHttpServer(t, { ...sharedEnv, ATEVE_MCP_HTTP_PORT: String(portA) }),
    startHttpServer(t, { ...sharedEnv, ATEVE_MCP_HTTP_PORT: String(portB) }),
  ]);

  // Wait for both pods to emit mcp.rate_limiter_valkey_ready
  for (const pod of [podA, podB]) {
    for (let i = 0; i < 50; i++) {
      if (pod.getStdout().includes('mcp.rate_limiter_valkey_ready')) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(pod.getStdout().includes('mcp.rate_limiter_valkey_ready'));
  }

  const clientHeaders = { 'x-forwarded-for': '203.0.113.202', 'user-agent': 'Claude-Code/2.1.229' };
  const pods = [podA, podB];
  // 4 alternating calls across Pod A & Pod B, spaced >= 550ms so QPS=2 is not hit
  for (let i = 0; i < 4; i++) {
    const pod = pods[i % 2];
    const toolName = i % 2 === 0 ? 'ateve_web_search' : 'ateve_fetch';
    const args = toolName === 'ateve_web_search' ? { query: `q-${i}` } : { url: `https://example.com/${i}` };
    const res = await rpcPost(pod.url, { jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: toolName, arguments: args } }, clientHeaders);
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, undefined, `Call ${i + 1} should succeed`);
    if (i < 3) await new Promise(r => setTimeout(r, 550));
  }

  // 5th call (ateve_web_search on Pod A) and 6th call (ateve_fetch on Pod B) must BOTH hit daily_quota
  const blockSearch = await rpcPost(podA.url, {
    jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ateve_web_search', arguments: { query: 'blocked' } },
  }, clientHeaders);
  assert.equal(blockSearch.body.result.isError, true);
  assert.match(blockSearch.body.result.content[0].text, /daily free MCP request limit/i);

  const blockFetch = await rpcPost(podB.url, {
    jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'ateve_fetch', arguments: { url: 'https://example.com/blocked' } },
  }, clientHeaders);
  assert.equal(blockFetch.body.result.isError, true);
  assert.match(blockFetch.body.result.content[0].text, /daily free MCP request limit/i);

  // Verify logs across both pods show rate_limit_backend === 'valkey'
  for (const pod of [podA, podB]) {
    const toolLogs = pod.getStdout().trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.event === 'mcp.tool_call');
    assert.equal(toolLogs.length, 3);
    assert.ok(toolLogs.every(e => e.rate_limit_backend === 'valkey'));
  }
});
