import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/server.js';
import { redact, protectTransport } from '../dist/redact.js';
import { parseMediaResponse } from '../dist/mediaClient.js';
import { loadOAuthConfig } from '../dist/oauth.js';

const FAKE_KEY = 'review-fake-env-secret';
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('media tools use the public image/video contract and preserve separate result fields', async () => {
  const previous = { key: process.env.ATEVE_API_KEY, base: process.env.ATEVE_API_BASE_URL,
    mock: process.env.ATEVE_MOCK_SCENARIO };
  const oldFetch = globalThis.fetch;
  process.env.ATEVE_API_KEY = FAKE_KEY;
  process.env.ATEVE_API_BASE_URL = 'https://stub.invalid';
  delete process.env.ATEVE_MOCK_SCENARIO;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body), headers: options.headers, redirect: options.redirect });
    if (url.endsWith('/images')) return Response.json({ id: 'image-request-1', created: 1795000000,
      latency_ms: 7, query: { original: 'lighthouse' }, results: [{
      title: 'Lighthouse', url: 'https://example.com/image.jpg',
      host_page_url: 'https://example.com/source', alt: FAKE_KEY, width: 1200, height: 800,
      internal: 'must-drop',
    }] });
    return Response.json({ id: 'video-request-1', created: 1795000001,
      latency_ms: 8, query: { original: 'lighthouse' }, results: [{
      title: 'Lighthouse video', url: 'https://example.com/watch',
      embedding_url: 'https://example.com/embed', duration_seconds: 90,
      description: 'How a lighthouse works', internal: 'must-drop',
    }] });
  };
  try {
    await withClient(async client => {
      const { tools } = await client.listTools();
      for (const name of ['ateve_image_search', 'ateve_video_search']) {
        const tool = tools.find(item => item.name === name);
        assert.ok(tool);
        assert.deepEqual(tool.inputSchema.required, ['query']);
        assert.equal(tool.inputSchema.properties.query.maxLength, 1000);
        assert.equal(tool.inputSchema.properties.max_results.maximum, 10);
        assert.equal(tool.inputSchema.properties.max_results.default, 10);
        assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['max_results', 'query']);
        for (const value of [0, 11, 1.5]) {
          const bad = await client.callTool({ name, arguments: { query: 'test', max_results: value } });
          assert.equal(bad.isError, true);
        }
      }
      const image = await client.callTool({ name: 'ateve_image_search', arguments: { query: ' lighthouse ' } });
      const video = await client.callTool({ name: 'ateve_video_search', arguments: { query: 'lighthouse', max_results: 2 } });
      assert.equal(image.isError, undefined);
      assert.equal(video.isError, undefined);
      assert.equal(image.content[0]._meta.searchTime, 7);
      assert.equal(image.content[0]._meta.requestId, 'image-request-1');
      assert.equal(video.content[0]._meta.requestId, 'video-request-1');
      assert.equal(image.structuredContent.request_id, 'image-request-1');
      assert.equal(video.structuredContent.request_id, 'video-request-1');
      assert.equal(image.structuredContent.id, 'image-request-1');
      assert.equal(image.structuredContent.created, 1795000000);
      assert.equal(image.structuredContent.latency_ms, 7);
      assert.deepEqual(image.structuredContent.query, { original: 'lighthouse' });
      assert.equal(video.structuredContent.id, 'video-request-1');
      assert.equal(video.structuredContent.created, 1795000001);
      assert.equal(video.structuredContent.latency_ms, 8);
      assert.deepEqual(video.structuredContent.query, { original: 'lighthouse' });
      assert.equal(image.structuredContent.results[0].url, 'https://example.com/image.jpg');
      assert.equal(image.structuredContent.results[0].host_page_url, 'https://example.com/source');
      assert.equal(video.structuredContent.results[0].url, 'https://example.com/watch');
      assert.equal(video.structuredContent.results[0].embedding_url, 'https://example.com/embed');
      assert.match(image.content[0].text, /Image URL: https:\/\/example.com\/image.jpg/);
      assert.match(image.content[0].text, /Source Page: https:\/\/example.com\/source/);
      assert.match(video.content[0].text, /Watch URL: https:\/\/example.com\/watch/);
      assert.match(video.content[0].text, /Duration: 90 seconds/);
      assert.ok(!JSON.stringify([image, video]).includes(FAKE_KEY));
      assert.ok(!JSON.stringify([image, video]).includes('must-drop'));
      assert.deepEqual(calls.map(call => call.url),
        ['https://stub.invalid/v1/images', 'https://stub.invalid/v1/videos']);
      assert.deepEqual(calls.map(call => call.body),
        [{ query: 'lighthouse', max_results: 10 }, { query: 'lighthouse', max_results: 2 }]);
      assert.ok(calls.every(call => call.headers.authorization === `Bearer ${FAKE_KEY}` && call.redirect === 'error'));
    });
  } finally {
    globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries({ ATEVE_API_KEY: previous.key,
      ATEVE_API_BASE_URL: previous.base, ATEVE_MOCK_SCENARIO: previous.mock })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('media parser preserves the REST envelope and rejects malformed metadata', () => {
  const envelope = { id: 'media-request', created: 1795000000, latency_ms: 9,
    query: { original: 'test query' }, results: [{ title: 'Untitled source', url: null }] };
  assert.deepEqual(parseMediaResponse(envelope), { requestId: 'media-request', created: 1795000000,
    queryOriginal: 'test query', searchTime: 9, results: [{ title: 'Untitled source' }] });
  assert.equal(parseMediaResponse({ results: {} }), undefined);
  assert.equal(parseMediaResponse({ ...envelope, results: [{ width: 'large' }] }), undefined);
  assert.equal(parseMediaResponse({ ...envelope, query: undefined }), undefined);
  assert.equal(parseMediaResponse({ ...envelope, created: undefined }), undefined);
  assert.equal(parseMediaResponse({ ...envelope, latency_ms: undefined }), undefined);
});

test('HTTP transport advertises and serves image and video tools', async t => {
  const server = await startHttp(t);
  const listed = await rpc(server, { method: 'tools/list' });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.result.tools.map(tool => tool.name),
    ['ateve_web_search', 'ateve_image_search', 'ateve_video_search', 'ateve_fetch', 'ateve_jev']);
  for (const [name, field] of [
    ['ateve_image_search', 'Image URL'],
    ['ateve_video_search', 'Watch URL'],
  ]) {
    const response = await rpc(server, { toolName: name, args: { query: 'lighthouse' } });
    assert.equal(response.status, 200);
    assert.equal(response.body.result.isError, undefined);
    assert.match(response.body.result.content[0].text, new RegExp(field));
    assert.equal(response.body.result.structuredContent.id, 'mock-request');
    assert.deepEqual(response.body.result.structuredContent.query, { original: 'lighthouse' });
    assert.equal(response.body.result.structuredContent.results.length, 1);
    assert.ok(!response.text.includes(FAKE_KEY));
  }
  const missing = await rpc(server, { auth: null, toolName: 'ateve_image_search' });
  assert.ok(missing.status === 401 || missing.body.result?.isError);
});

test('hybrid OAuth advertises protected resource and rejects missing or malformed tokens', async t => {
  const config = {
    ATEVE_MCP_AUTH_MODE: 'hybrid',
    ATEVE_MCP_RESOURCE_URL: 'https://mcp.example/mcp',
    ATEVE_OAUTH_ISSUER: 'https://app.example',
    ATEVE_OAUTH_RESOLVE_URL: 'https://resolver.example/resolve',
    ATEVE_MCP_SERVICE_TOKEN: `service-${'s'.repeat(40)}`,
  };
  assert.equal(loadOAuthConfig(config).metadataPath, '/.well-known/oauth-protected-resource/mcp');
  assert.equal(loadOAuthConfig({}), undefined);
  for (const unsafe of [
    { ATEVE_OAUTH_RESOLVE_URL: 'http://untrusted.example/resolve' },
    { ATEVE_MCP_RESOURCE_URL: 'https://user:password@mcp.example/mcp' },
    { ATEVE_MCP_SERVICE_TOKEN: 'too-short' },
  ]) assert.throws(() => loadOAuthConfig({ ...config, ...unsafe }), /Invalid OAuth configuration/);
  const server = await startHttp(t, config);
  const metadata = await fetch(server.url.replace('/mcp', '/.well-known/oauth-protected-resource/mcp'));
  assert.equal(metadata.status, 200);
  assert.deepEqual((await metadata.json()).authorization_servers, ['https://app.example']);
  const scopes = await fetch(server.url.replace('/mcp', '/.well-known/oauth-protected-resource/mcp'));
  assert.deepEqual((await scopes.json()).scopes_supported, ['search', 'fetch', 'decisions']);
  const missing = await rpc(server, { auth: null, method: 'tools/list' });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error, 'missing_token');
  const invalid = await rpc(server, { auth: 'Bearer unexpected-token', method: 'tools/list' });
  assert.equal(invalid.status, 401);
  const apiKey = await rpc(server, { auth: 'Bearer sk_fixture', method: 'tools/list' });
  assert.deepEqual(apiKey.body.result.tools.map(tool => tool.name),
    ['ateve_web_search', 'ateve_image_search', 'ateve_video_search', 'ateve_fetch', 'ateve_jev']);
});

test('hybrid OAuth resolves each request and exposes only Search tools', async t => {
  const serviceToken = `service-${'s'.repeat(40)}`;
  let hits = 0;
  const resolver = http.createServer(async (req, res) => {
    hits++;
    assert.equal(req.url, '/resolve');
    assert.equal(req.headers.authorization, `Bearer ${serviceToken}`);
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.equal(request.resource, 'https://mcp.example/mcp');
    assert.equal(request.required_scope, 'search');
    if (request.access_token === 'at_invalid') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'invalid_token' } }));
      return;
    }
    assert.ok(['at_fixture', 'at_wrong_audience'].includes(request.access_token));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ active: true, user_id: 'user-1', team_id: 'team-1',
      client_id: 'client-1', resource: request.access_token === 'at_wrong_audience'
        ? 'https://other.example/mcp' : 'https://mcp.example/mcp', scopes: ['search'],
      access_token_expires_at: '2099-01-01T00:00:00Z', search_api_key: 'sk_fixture',
      request_id: 'resolver-request-1' }));
  });
  const port = await listen(resolver);
  t.after(async () => { resolver.closeAllConnections(); await new Promise(resolve => resolver.close(resolve)); });
  const server = await startHttp(t, {
    ATEVE_MCP_AUTH_MODE: 'hybrid', ATEVE_MCP_RESOURCE_URL: 'https://mcp.example/mcp',
    ATEVE_OAUTH_ISSUER: 'https://app.example',
    ATEVE_OAUTH_RESOLVE_URL: `http://127.0.0.1:${port}/resolve`,
    ATEVE_MCP_SERVICE_TOKEN: serviceToken,
  });
  const listed = await rpc(server, { auth: 'Bearer at_fixture', method: 'tools/list' });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.result.tools.map(tool => tool.name),
    ['ateve_web_search', 'ateve_image_search', 'ateve_video_search']);
  const image = await rpc(server, { auth: 'Bearer at_fixture',
    toolName: 'ateve_image_search', args: { query: 'lighthouse', max_results: 1 } });
  assert.equal(image.status, 200);
  assert.equal(image.body.result.structuredContent.results.length, 1);
  assert.equal(image.body.result.structuredContent.request_id, 'mock-request');
  assert.ok(!image.text.includes('at_fixture'));
  assert.ok(!image.text.includes(serviceToken));
  assert.ok(!image.text.includes('sk_fixture'));
  const wrongAudience = await rpc(server, { auth: 'Bearer at_wrong_audience', method: 'tools/list' });
  assert.equal(wrongAudience.status, 502);
  assert.equal(wrongAudience.body.error, 'oauth_resolver_protocol_error');
  const invalid = await rpc(server, { auth: 'Bearer at_invalid', method: 'tools/list' });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.body.error, 'invalid_token');
  assert.equal(hits, 4);
});

test('OAuth product scopes expose Fetch and Jev only after explicit expanded consent', async t => {
  const serviceToken = `service-${'s'.repeat(40)}`;
  const resolver = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${serviceToken}`);
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    assert.equal(input.required_scope, 'search');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ active: true, user_id: 'user-1', team_id: 'team-1',
      client_id: 'client-1', resource: 'https://mcp.example/mcp',
      scopes: input.access_token === 'at_full' ? ['search', 'fetch', 'decisions'] : ['search'],
      access_token_expires_at: '2099-01-01T00:00:00Z', search_api_key: 'sk_fixture',
      request_id: 'resolver-request-1' }));
  });
  const resolverPort = await listen(resolver);
  t.after(async () => { resolver.closeAllConnections(); await new Promise(resolve => resolver.close(resolve)); });
  const api = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer sk_fixture');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/fetch') res.end(JSON.stringify({ title: 'Example', content: '# Example' }));
    else if (req.url === '/v1/systemone') res.end(JSON.stringify({ id: 'jev-test',
      model: 'ateve-jev-v1', answers: { q: { noul: 0.8 } }, usage: { input_tokens: 2 } }));
    else res.end(JSON.stringify({ error: { code: 'invalid_path' } }));
  });
  const apiPort = await listen(api);
  t.after(async () => { api.closeAllConnections(); await new Promise(resolve => api.close(resolve)); });
  const server = await startHttp(t, {
    ATEVE_MCP_AUTH_MODE: 'hybrid', ATEVE_MCP_RESOURCE_URL: 'https://mcp.example/mcp',
    ATEVE_OAUTH_ISSUER: 'https://app.example',
    ATEVE_OAUTH_RESOLVE_URL: `http://127.0.0.1:${resolverPort}/resolve`,
    ATEVE_MCP_SERVICE_TOKEN: serviceToken,
    ATEVE_MOCK_SCENARIO: '', ATEVE_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
  });
  const old = await rpc(server, { auth: 'Bearer at_search', method: 'tools/list' });
  assert.deepEqual(old.body.result.tools.map(tool => tool.name),
    ['ateve_web_search', 'ateve_image_search', 'ateve_video_search']);
  const full = await rpc(server, { auth: 'Bearer at_full', method: 'tools/list' });
  assert.deepEqual(full.body.result.tools.map(tool => tool.name),
    ['ateve_web_search', 'ateve_image_search', 'ateve_video_search', 'ateve_fetch', 'ateve_jev']);
  const fetched = await rpc(server, { auth: 'Bearer at_full', toolName: 'ateve_fetch',
    args: { url: 'https://example.com' } });
  assert.deepEqual(fetched.body.result.structuredContent, { title: 'Example', content: '# Example' });
  const judged = await rpc(server, { auth: 'Bearer at_full', toolName: 'ateve_jev',
    args: { state: 'ready', questions: { q: { type: 'noul' } } } });
  assert.equal(judged.body.result.structuredContent.id, 'jev-test');
  const forbidden = await rpc(server, { auth: 'Bearer at_search', toolName: 'ateve_fetch',
    args: { url: 'https://example.com' } });
  assert.ok(forbidden.body.error || forbidden.body.result?.isError);
  assert.ok(!fetched.text.includes('sk_fixture'));
  assert.ok(!judged.text.includes('sk_fixture'));
});

async function withClient(fn) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  const client = new Client({ name: 'regression', version: '1' });
  await server.connect(st);
  await client.connect(ct);
  try { return await fn(client); }
  finally { await client.close(); await server.close(); }
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function startHttp(t, env = {}) {
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const childEnv = { ...process.env, ATEVE_MCP_HTTP_PORT: String(port), ATEVE_MOCK_SCENARIO: 'ok' };
  delete childEnv.ATEVE_API_KEY;
  delete childEnv.ATEVE_API_BASE_URL;
  Object.assign(childEnv, env);
  const child = spawn(process.execPath, ['dist/index.js', '--http'], {
    cwd: new URL('..', import.meta.url), env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await closed; } finally { clearTimeout(force); }
    assert.notEqual(child.signalCode, 'SIGKILL', 'Server shutdown exceeded two seconds');
  });
  const url = `http://127.0.0.1:${port}/mcp`;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`HTTP startup failed: ${stderr}`);
    try {
      const res = await fetch(url.replace('/mcp', '/health'), { signal: AbortSignal.timeout(500) });
      if (res.ok) return { url, stderr: () => stderr, child };
    } catch { /* Startup is asynchronous. */ }
    await sleep(20);
  }
  throw new Error(`HTTP startup timed out: ${stderr}`);
}

let nextId = 0;
async function rpc(server, { auth = `Bearer ${FAKE_KEY}`, raw, args = { query: 'demo' }, method = 'tools/call', toolName = 'ateve_web_search' } = {}) {
  const body = raw ?? JSON.stringify({
    jsonrpc: '2.0', id: ++nextId, method,
    params: method === 'tools/call' ? { name: toolName, arguments: args } : {},
  });
  const res = await fetch(server.url, {
    method: 'POST', signal: AbortSignal.timeout(3000),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(auth === null ? {} : { authorization: auth }) }, body,
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

test('request-scoped redaction handles overlap and more than eight independent keys', () => {
  const keys = Array.from({ length: 12 }, (_, i) => `fake-secret-${i}-end`);
  for (const key of keys) assert.equal(redact(key, [key]), '[REDACTED]');
  assert.equal(redact('fake-key-long-secret', ['fake-key', 'fake-key-long-secret']), '[REDACTED]');
  assert.equal(redact('unrelated', ['fake-key']), 'unrelated');
});

test('initialize and tools/list publish the approved descriptions and max_results default', async () => {
  const description = 'Ateve provides web search for AI Agents, returning relevant web results with source URLs and concise excerpts. Additionally, it retrieves enhanced search details from tens of billions of web documents across news, papers, categories, weather, code, wiki, people, and other supported information types.';
  await withClient(async client => {
    assert.equal(client.getServerVersion().description, description);
    const { tools } = await client.listTools();
    const tool = tools.find(tool => tool.name === 'ateve_web_search');
    assert.ok(tool);
    assert.equal(tool.description, description);
    const { properties, required } = tool.inputSchema;
    assert.equal(properties.query.description, 'Search query describes the information to find. Must include relevant names and context. Must contain 1–2000 characters after trimming.');
    assert.equal(properties.query.minLength, 1);
    assert.equal(properties.query.maxLength, 2000);
    assert.equal(properties.max_results.description, 'Optional integer specifying the maximum number of results to return. Defaults to 10 and accepts values from 1 to 100. Fewer results may be returned.');
    assert.equal(properties.max_results.default, 10);
    assert.equal(properties.max_results.type, 'integer');
    assert.equal(properties.max_results.minimum, 1);
    assert.equal(properties.max_results.maximum, 100);
    assert.equal(properties.highlights.type, 'boolean');
    assert.equal(properties.highlights.default, false);
    assert.ok(!Object.hasOwn(properties, 'highlight'));
    assert.deepEqual(required, ['query']);
  });
});

test('stdio schema, defaults and output whitelist use the MCP protocol', async () => {
  const previous = { key: process.env.ATEVE_API_KEY, base: process.env.ATEVE_API_BASE_URL, mock: process.env.ATEVE_MOCK_SCENARIO };
  const oldFetch = globalThis.fetch;
  process.env.ATEVE_API_KEY = FAKE_KEY;
  process.env.ATEVE_API_BASE_URL = 'https://stub.invalid';
  delete process.env.ATEVE_MOCK_SCENARIO;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://stub.invalid/v1/search');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, `Bearer ${FAKE_KEY}`);
    requests.push(JSON.parse(options.body));
    return Response.json({ results: [{ url: 'https://example.com', snippet: FAKE_KEY }],
      latency_ms: 12, requestId: 'must-drop', usage: { cost: 1 }, warnings: ['must-drop'] });
  };
  try {
    await withClient(async client => {
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map(x => x.name),
        ['ateve_web_search', 'ateve_image_search', 'ateve_video_search', 'ateve_fetch', 'ateve_jev']);
      const result = await client.callTool({ name: 'ateve_web_search', arguments: { query: ' demo ' } });
      assert.equal(result.isError, undefined);
      assert.equal(requests[0].max_results, 10);
      assert.equal(requests[0].query, 'demo');
      assert.equal(requests[0].limit, undefined);
      assert.equal(requests[0].content.raw_content, false);
      assert.equal(requests[0].content.summary, false);
      assert.equal(requests[0].content.highlights, false);
      assert.ok(!Object.hasOwn(requests[0].content, 'snippet'));
      assert.ok(!Object.hasOwn(requests[0].content, 'highlight'));
      assert.equal(result.content[0]._meta.searchTime, 12);
      assert.ok(!JSON.stringify(result).includes(FAKE_KEY));
      assert.ok(!JSON.stringify(result).includes('must-drop'));
      for (const value of [null, '', true, '2', 2.5, 0, 101]) {
        const bad = await client.callTool({ name: 'ateve_web_search', arguments: { query: 'demo', max_results: value } });
        assert.equal(bad.isError, true);
      }
      const filterCall = await client.callTool({ name: 'ateve_web_search', arguments: {
        query: 'demo', max_results: 5, date_range: 'week',
        include_domains: ['openai.com'], exclude_domains: ['pinterest.com'],
      } });
      assert.equal(filterCall.isError, undefined);
      assert.equal(requests[1].max_results, 5);
      assert.equal(requests[1].date_range, 'week');
      assert.deepEqual(requests[1].include_domains, ['openai.com']);
      assert.deepEqual(requests[1].exclude_domains, ['pinterest.com']);
      const blank = await client.callTool({ name: 'ateve_web_search', arguments: { query: ' ' } });
      assert.equal(blank.isError, true);
      const tooLong = await client.callTool({ name: 'ateve_web_search', arguments: { query: 'x'.repeat(2001) } });
      assert.equal(tooLong.isError, true);
    });
  } finally {
    globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries({ ATEVE_API_KEY: previous.key, ATEVE_API_BASE_URL: previous.base, ATEVE_MOCK_SCENARIO: previous.mock })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('Fetch and Jev tools use fixed routes, preserve safe errors and never expose the key', async () => {
  const oldFetch = globalThis.fetch;
  const previous = { key: process.env.ATEVE_API_KEY, base: process.env.ATEVE_API_BASE_URL,
    mock: process.env.ATEVE_MOCK_SCENARIO };
  process.env.ATEVE_API_KEY = FAKE_KEY;
  process.env.ATEVE_API_BASE_URL = 'https://stub.invalid';
  delete process.env.ATEVE_MOCK_SCENARIO;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body), authorization: options.headers.authorization });
    if (url.endsWith('/v1/fetch')) return Response.json({ title: 'Login', content: `Sign in ${FAKE_KEY}`, meta: { secret: 'drop' } });
    if (options.body.includes('success state')) return Response.json({ id: 'jev-request-1',
      model: 'ateve-jev-v1', answers: { q: { noul: 0.8 } }, usage: { input_tokens: 20 },
      internal: 'must-drop' });
    return Response.json({ id: 'req-1', error: { code: 'token_budget_exceeded',
      message: 'Reduce input', details: { secret: 'drop' } } }, { status: 400 });
  };
  try {
    await withClient(async client => {
      const invalid = await client.callTool({ name: 'ateve_fetch', arguments: { url: 'file:///etc/passwd' } });
      assert.equal(invalid.isError, true);
      assert.equal(requests.length, 0);
      const fetched = await client.callTool({ name: 'ateve_fetch', arguments: { url: 'https://example.com/page' } });
      assert.equal(fetched.isError, undefined);
      assert.deepEqual(JSON.parse(fetched.content[0].text), { title: 'Login', content: 'Sign in [REDACTED]' });
      assert.deepEqual(fetched.structuredContent, { title: 'Login', content: 'Sign in [REDACTED]' });
      const judgedSuccess = await client.callTool({ name: 'ateve_jev', arguments: { state: 'success state',
        questions: { q: { type: 'noul' } } } });
      assert.equal(judgedSuccess.isError, undefined);
      assert.deepEqual(judgedSuccess.structuredContent, { id: 'jev-request-1',
        model: 'ateve-jev-v1', answers: { q: { noul: 0.8 } }, usage: { input_tokens: 20 } });
      const judged = await client.callTool({ name: 'ateve_jev', arguments: { state: 'demo',
        questions: { q: { type: 'noul' } } } });
      assert.equal(judged.isError, true);
      assert.match(judged.content[0].text, /token_budget_exceeded/);
      assert.ok(!JSON.stringify(judged).includes('drop'));
      assert.deepEqual(requests.map(x => x.url), ['https://stub.invalid/v1/fetch',
        'https://stub.invalid/v1/systemone', 'https://stub.invalid/v1/systemone']);
      assert.ok(requests.every(x => x.authorization === `Bearer ${FAKE_KEY}`));
    });
  } finally {
    globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries({ ATEVE_API_KEY: previous.key,
      ATEVE_API_BASE_URL: previous.base, ATEVE_MOCK_SCENARIO: previous.mock })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('highlights validates input, maps the canonical plural API flag and renders redacted excerpts without changing snippets', async () => {
  const previous = { key: process.env.ATEVE_API_KEY, base: process.env.ATEVE_API_BASE_URL, mock: process.env.ATEVE_MOCK_SCENARIO };
  const oldFetch = globalThis.fetch;
  process.env.ATEVE_API_KEY = FAKE_KEY;
  process.env.ATEVE_API_BASE_URL = 'https://stub.invalid';
  delete process.env.ATEVE_MOCK_SCENARIO;
  const requests = [];
  let excerpts = ['First matching excerpt', `Second excerpt ${FAKE_KEY}`];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    return Response.json({ results: [{ url: 'https://example.com', snippet: 'Unchanged snippet',
      ...(body.content.highlights ? { highlights: excerpts } : {}),
    }] });
  };
  try {
    await withClient(async client => {
      const call = args => client.callTool({ name: 'ateve_web_search', arguments: { query: 'demo', ...args } });
      const enabled = await call({ highlights: true });
      assert.equal(enabled.isError, undefined);
      assert.equal(requests[0].content.highlights, true);
      assert.ok(!Object.hasOwn(requests[0].content, 'highlight'));
      assert.ok(!Object.hasOwn(requests[0], 'highlight'));
      assert.match(enabled.content[0].text, /Snippet: Unchanged snippet\nHighlights:\n- First matching excerpt\n- Second excerpt \[REDACTED\]/);
      assert.ok(!JSON.stringify(enabled).includes(FAKE_KEY));

      for (const args of [{}, { highlights: false }]) {
        const result = await call(args);
        assert.equal(result.isError, undefined);
        assert.equal(requests.at(-1).content.highlights, false);
        assert.match(result.content[0].text, /Snippet: Unchanged snippet/);
        assert.doesNotMatch(result.content[0].text, /Highlights:/);
      }
      for (const value of [[], null, undefined]) {
        excerpts = value;
        const result = await call({ highlights: true });
        assert.equal(result.isError, undefined);
        assert.match(result.content[0].text, /Snippet: Unchanged snippet/);
        assert.doesNotMatch(result.content[0].text, /Highlights:/);
      }
      for (const value of ['wrong', {}, ['valid', 42]]) {
        excerpts = value;
        const before = requests.length;
        const result = await call({ highlights: true });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /error \(502\)/);
        assert.equal(requests.length, before + 1, 'Malformed highlights must not retry');
      }
      const before = requests.length;
      for (const highlights of [null, 'true', 'false', 0, 1, [], {}]) {
        assert.equal((await call({ highlights })).isError, true);
      }
      assert.equal(requests.length, before, 'Invalid input must not reach the API');
    });
  } finally {
    globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries({ ATEVE_API_KEY: previous.key, ATEVE_API_BASE_URL: previous.base, ATEVE_MOCK_SCENARIO: previous.mock })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('HTTP maps highlights to the API and includes returned highlights', async t => {
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ results: [{ url: 'https://example.com', snippet: 'Original snippet', highlights: ['Matching excerpt'] }] }));
  });
  const port = await listen(upstream);
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const server = await startHttp(t, { ATEVE_MOCK_SCENARIO: '', ATEVE_API_BASE_URL: `http://127.0.0.1:${port}` });
  const response = await rpc(server, { args: { query: 'demo', highlights: true } });
  assert.equal(response.body.result.isError, undefined);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].content.highlights, true);
  assert.match(response.body.result.content[0].text, /Snippet: Original snippet\nHighlights:\n- Matching excerpt/);
});

test('HTTP rejects env fallback and serves concurrent calls independently', async t => {
  const server = await startHttp(t, { ATEVE_API_KEY: FAKE_KEY });
  for (const auth of [null, 'Basic invalid', 'Bearer ']) {
    const response = await rpc(server, { auth });
    assert.ok(response.status === 401 || response.body.result?.isError);
    assert.ok(!response.text.includes('Title:'));
    assert.ok(!response.text.includes(FAKE_KEY));
  }
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => rpc(server, { auth: `Bearer fake-tenant-${i}` })));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.ok(!response.body.result.isError);
    assert.ok(response.body.result.content[0].text.includes('Title:'));
  }
  const denied = await rpc(server, { auth: 'Bearer sk_invalid' });
  assert.equal(denied.body.result.isError, true);
  assert.match(denied.body.result.content[0].text, /error \(401\)/);
});

test('HTTP parsing is safe before tool execution and methods advertise POST', async t => {
  const server = await startHttp(t);
  const malformed = await rpc(server, { raw: FAKE_KEY });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, -32700);
  assert.ok(!malformed.text.includes(FAKE_KEY));
  const oversized = await rpc(server, { raw: JSON.stringify({ data: 'x'.repeat(110_000) }) });
  assert.equal(oversized.status, 413);
  assert.ok(oversized.body.error);
  const reflected = await rpc(server, { toolName: FAKE_KEY });
  assert.ok(!reflected.text.includes(FAKE_KEY));
  const invalid = await rpc(server, { raw: '{"hello":"world"}' });
  assert.equal(invalid.status, 400);
  assert.ok(invalid.body.error);
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(server.url, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  }
  await sleep(20);
  assert.ok(!server.stderr().includes(FAKE_KEY));
  assert.ok(!server.stderr().includes('SyntaxError'));
});

test('entry declares a Node shebang for npm bin', async () => {
  const entry = await readFile(new URL('../dist/index.js', import.meta.url), 'utf8');
  assert.ok(entry.startsWith('#!/usr/bin/env node\n'));
});

test('transient status whitelist and exponential retry count', async () => {
  const { AteveApiError, retryWithBackoff } = await import('../dist/errorHandler.js');
  for (const status of [400, 401, 403, 429, 500, 501, 502, 503, 504]) {
    let attempts = 0;
    await assert.rejects(retryWithBackoff(async () => {
      attempts++;
      throw new AteveApiError(status, 'mock');
    }, 2, 1));
    assert.equal(attempts, [500, 502, 503, 504].includes(status) ? 3 : 1, `status ${status}`);
  }
  const times = [];
  const value = await retryWithBackoff(async () => {
    times.push(performance.now());
    if (times.length < 3) throw new AteveApiError(503, 'mock');
    return 'recovered';
  }, 2, 15);
  assert.equal(value, 'recovered');
  assert.ok(times[1] - times[0] >= 12);
  assert.ok(times[2] - times[1] >= 27);
});

test('one deadline aborts fetch and prevents further retries', async () => {
  const { withTimeout, retryWithBackoff, AteveApiError } = await import('../dist/errorHandler.js');
  const { callSearchApi } = await import('../dist/searchClient.js');
  const oldFetch = globalThis.fetch;
  const oldBase = process.env.ATEVE_API_BASE_URL;
  const oldMock = process.env.ATEVE_MOCK_SCENARIO;
  process.env.ATEVE_API_BASE_URL = 'https://stub.invalid';
  delete process.env.ATEVE_MOCK_SCENARIO;
  let attempts = 0;
  let aborted = false;
  globalThis.fetch = async (_, options) => {
    attempts++;
    if (attempts === 1) return new Response('temporary', { status: 503 });
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
      aborted = true;
      reject(options.signal.reason);
    }, { once: true }));
  };
  try {
      await assert.rejects(withTimeout(signal => retryWithBackoff(() =>
      callSearchApi({ query: 'demo', maxResults: 1, apiKey: FAKE_KEY, signal }), 2, 1, signal), 30, 'search'),
      error => error instanceof AteveApiError && error.statusCode === 504);
    assert.equal(aborted, true);
    await sleep(40);
    assert.equal(attempts, 2);
    let backoffAttempts = 0;
    await assert.rejects(withTimeout(signal => retryWithBackoff(async () => {
      backoffAttempts++;
      throw new AteveApiError(503, 'temporary');
    }, 2, 100, signal), 15, 'search'));
    await sleep(120);
    assert.equal(backoffAttempts, 1);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldBase === undefined) delete process.env.ATEVE_API_BASE_URL; else process.env.ATEVE_API_BASE_URL = oldBase;
    if (oldMock === undefined) delete process.env.ATEVE_MOCK_SCENARIO; else process.env.ATEVE_MOCK_SCENARIO = oldMock;
  }
});

test('upstream response validation, empty metadata, and redaction before truncation', async () => {
  const oldFetch = globalThis.fetch;
  const saved = { ...process.env };
  process.env.ATEVE_API_KEY = FAKE_KEY;
  process.env.ATEVE_API_BASE_URL = 'https://stub.invalid';
  delete process.env.ATEVE_MOCK_SCENARIO;
  let payload = {};
  let failure = false;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; return failure
    ? new Response('X'.repeat(290) + FAKE_KEY, { status: 401 })
    : Response.json(payload); };
  try {
    await withClient(async client => {
      const call = () => client.callTool({ name: 'ateve_web_search', arguments: { query: 'demo' } });
      for (const invalid of [{}, { results: [{}] }, { results: 'wrong' }, { results: [{ url: 'https://example.com', snippet: 42 }] }]) {
        payload = invalid;
        const before = fetchCalls;
        const result = await call();
        assert.equal(fetchCalls - before, 1, 'Malformed responses must not retry');
        assert.equal(result.isError, true);
        assert.ok(!result.content[0].text.includes('No search results'));
      }
      process.env.ATEVE_API_BASE_URL = 'not-a-url';
      const beforeMissingConfig = fetchCalls;
      assert.equal((await call()).isError, true);
      assert.equal(fetchCalls, beforeMissingConfig);
      process.env.ATEVE_API_BASE_URL = 'https://stub.invalid';
      payload = { results: [], latency_ms: 12 };
      const empty = await call();
      assert.ok(!empty.isError);
      assert.equal(empty.content[0]._meta.searchTime, 12);
      assert.match(empty.content[0].text, /No search results/);
      failure = true;
      const denied = await call();
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /error \(401\)/);
      assert.ok(!denied.content[0].text.includes(FAKE_KEY.slice(0, 10)));
    });
  } finally {
    globalThis.fetch = oldFetch;
    for (const name of ['ATEVE_API_KEY', 'ATEVE_API_BASE_URL', 'ATEVE_MOCK_SCENARIO']) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  }
});

test('HTTP keeps tenant keys separate and cancels upstream on disconnect and shutdown', { timeout: 8000 }, async t => {
  const calls = new Map();
  const closedResponses = new Set();
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { query } = JSON.parse(body);
    calls.set(query, req.headers.authorization);
    res.once('close', () => closedResponses.add(query));
    if (query.startsWith('hang-')) return;
    await sleep(20);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ results: [{ title: query, url: 'https://example.com', snippet: req.headers.authorization }] }));
  });
  const port = await listen(upstream);
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const server = await startHttp(t, { ATEVE_MOCK_SCENARIO: '', ATEVE_API_BASE_URL: `http://127.0.0.1:${port}` });
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => rpc(server, {
    auth: `Bearer fake-isolated-${i}-secret`, args: { query: `tenant-${i}` },
  })));
  for (let i = 0; i < responses.length; i++) {
    assert.equal(calls.get(`tenant-${i}`), `Bearer fake-isolated-${i}-secret`);
    assert.match(responses[i].text, new RegExp(`Title: tenant-${i}`));
    assert.ok(!responses[i].text.includes('fake-isolated-'));
  }
  async function waitFor(condition) {
    for (let i = 0; i < 100; i++) { if (condition()) return; await sleep(10); }
    assert.fail('Expected upstream event did not occur');
  }
  const controller = new AbortController();
  const pending = fetch(server.url, {
    method: 'POST', signal: controller.signal,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${FAKE_KEY}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 300, method: 'tools/call', params: { name: 'ateve_web_search', arguments: { query: 'hang-disconnect' } } }),
  }).catch(error => error);
  await waitFor(() => calls.has('hang-disconnect'));
  controller.abort();
  await pending;
  await waitFor(() => closedResponses.has('hang-disconnect'));
  const shutdownCall = rpc(server, { args: { query: 'hang-shutdown' } }).catch(error => error);
  await waitFor(() => calls.has('hang-shutdown'));
  const exit = once(server.child, 'close');
  server.child.kill('SIGTERM');
  await exit;
  await shutdownCall;
  await waitFor(() => closedResponses.has('hang-shutdown'));
  assert.equal(calls.size, 14);
});

test('API wire response maps snippets and dates without leaking raw or internal fields', async () => {
  const { parseSearchResponse } = await import('../dist/types.js');
  const response = parseSearchResponse({
    id: 'internal', latency_ms: 23, usage: { credits: 1 }, answer: { content: 'drop' },
    results: [
      { url: 'https://example.com/1', title: 'One', published_at: '2026-09-01', snippet: 'actual snippet', raw_content: 'drop', author: 'not-in-sdk', score: 1 },
      { url: 'https://example.com/2', published_at: null, snippet: 'second snippet' },
      { url: 'https://example.com/3', snippet: 'third snippet' },
    ],
  });
  assert.deepEqual(response, { searchTime: 23, results: [
    { url: 'https://example.com/1', title: 'One', publishedDate: '2026-09-01', snippet: 'actual snippet' },
    { url: 'https://example.com/2', snippet: 'second snippet' },
    { url: 'https://example.com/3', snippet: 'third snippet' },
  ] });
});

test('endpoint allows the confirmed API and local fixtures, rejects unsafe credential destinations', async () => {
  const { resolveSearchEndpoint, loadInternalHttpOrigins } = await import('../dist/searchClient.js');
  assert.equal(resolveSearchEndpoint(), 'https://api.ateve.ai/v1/search');
  assert.equal(resolveSearchEndpoint('https://api.ateve.ai/'), 'https://api.ateve.ai/v1/search');
  assert.equal(resolveSearchEndpoint('http://127.0.0.1:1234'), 'http://127.0.0.1:1234/v1/search');
  for (const invalid of ['http://api.ateve.ai', 'https://user:fake-pass@example.com', 'https://example.com/?key=fake', 'https://example.com/#fake', 'https://api.ateve.ai/v1', 'not-a-url']) {
    assert.throws(() => resolveSearchEndpoint(invalid), error => error.statusCode === 500 && !error.retryable && !error.message.includes(invalid));
  }
  const previous = process.env.ATEVE_MCP_INTERNAL_HTTP_ORIGINS;
  process.env.ATEVE_MCP_INTERNAL_HTTP_ORIGINS = 'http://fixture-1.example-tests.svc.cluster.local:8098';
  try {
    assert.equal(resolveSearchEndpoint('http://fixture-1.example-tests.svc.cluster.local:8098'),
      'http://fixture-1.example-tests.svc.cluster.local:8098/v1/search');
    assert.throws(() => resolveSearchEndpoint('http://fixture-2.example-tests.svc.cluster.local:8098'));
    assert.throws(() => loadInternalHttpOrigins('http://untrusted.example:8098'));
  } finally {
    if (previous === undefined) delete process.env.ATEVE_MCP_INTERNAL_HTTP_ORIGINS;
    else process.env.ATEVE_MCP_INTERNAL_HTTP_ORIGINS = previous;
  }
});

test('redaction covers credential encodings and drops arbitrary SDK error details', async () => {
  const key = 'fake.+[secret]/value';
  for (const text of [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)]) {
    assert.equal(redact(text, [key]), '[REDACTED]');
  }
  const fakeAteveKey = 'sk_' + 'z'.repeat(40);
  assert.equal(redact(`Authorization: Bearer ${fakeAteveKey}`), 'Authorization: Bearer [REDACTED]');
  let sent;
  const transport = { send: async message => { sent = message; } };
  protectTransport(transport, key);
  await transport.send({ jsonrpc: '2.0', id: 42, error: { code: -32602, message: `bad ${encodeURIComponent(key)}`, data: { headers: { authorization: `Bearer ${key}` } } } });
  assert.equal(sent.id, 42);
  assert.equal(sent.error.message, 'bad [REDACTED]');
  assert.equal(sent.error.data, undefined);
});
