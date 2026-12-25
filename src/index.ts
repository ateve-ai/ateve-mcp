#!/usr/bin/env node
/** stdio 或无状态 Streamable HTTP；每个 HTTP 请求拥有独立 Server、凭据和取消信号。 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { randomUUID } from "node:crypto";
import { createServer, extractApiKey } from "./server.js";
import { protectTransport } from "./redact.js";
import { loadOAuthConfig, OAuthError, resolveCredential } from "./oauth.js";
import {
  extractClientIp,
  extractClientName,
  extractMcpSource,
  extractUserAgentClient,
  hashAnonymousIp,
  loadAnonymousConfig,
  logMcpLifecycle,
  sanitizeClientToken,
} from "./anonymous.js";
import { loadValkeyConfig, SharedAnonymousRateLimiter } from "./valkeyRateLimiter.js";

const PORT = Number(process.env.ATEVE_MCP_HTTP_PORT || 3081);

async function runStdio(): Promise<void> {
  const controller = new AbortController();
  const server = createServer({ mode: "stdio", signal: controller.signal });
  const transport = new StdioServerTransport();
  protectTransport(transport, extractApiKey("stdio"));
  const shutdown = async () => {
    controller.abort();
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
  await server.connect(transport);
  process.stderr.write("[ateve-mcp] stdio server running\n");
}

async function runHttp(): Promise<void> {
  const oauth = loadOAuthConfig();
  const anonConfig = loadAnonymousConfig();
  const valkeyConfig = anonConfig ? loadValkeyConfig() : undefined;
  const anonLimiter = anonConfig ? new SharedAnonymousRateLimiter(anonConfig, { valkeyConfig }) : undefined;
  const valkeySecrets = valkeyConfig?.password ? [valkeyConfig.password] : [];
  if (anonConfig && anonLimiter) {
    process.stdout.write(`${JSON.stringify({
      event_time: new Date().toISOString(),
      service: "mcp",
      event: "mcp.rate_limiter_init",
      rate_limit_backend: anonLimiter.configuredBackend,
      ...(valkeyConfig ? {
        valkey_host: valkeyConfig.host,
        valkey_port: valkeyConfig.port,
        valkey_tls: valkeyConfig.tls,
        valkey_db: valkeyConfig.db,
        timeout_ms: valkeyConfig.timeoutMs,
      } : {}),
    })}\n`);
  }
  const app = express();
  app.disable("x-powered-by");
  const active = new Set<() => Promise<void>>();
  if (oauth) {
    app.get([...new Set(["/.well-known/oauth-protected-resource", oauth.metadataPath])], (_req, res) => {
      res.set("Cache-Control", "no-store").json({
        resource: oauth.resource,
        authorization_servers: [oauth.issuer],
        scopes_supported: oauth.supportedScopes,
        bearer_methods_supported: ["header"],
      });
    });
  }
  // Resolve access tokens before MCP parsing. Ateve API keys keep their existing path.
  app.use("/mcp", async (req, res, next) => {
    const requestId = randomUUID();
    const controller = new AbortController();
    res.locals.requestId = requestId;
    res.locals.controller = controller;
    res.locals.clientName = extractClientName(req.headers as Record<string, unknown>, req.query?.client);
    res.locals.mcpSource = extractMcpSource(req.headers as Record<string, unknown>, req.query?.client);
    res.locals.uaClient = extractUserAgentClient(req.headers as Record<string, unknown>);
    res.locals.clientIpHash = hashAnonymousIp(extractClientIp(req));
    res.set("X-Request-Id", requestId).set("Cache-Control", "no-store");
    res.once("close", () => controller.abort());
    req.once("aborted", () => controller.abort());
    if (!oauth) {
      const apiKey = extractApiKey("http", { requestInfo: { headers: req.headers } });
      if (!apiKey && anonConfig && anonLimiter) {
        const clientIp = extractClientIp(req);
        res.locals.anonymous = true;
        res.locals.authMode = "anonymous";
        res.locals.apiKey = anonConfig.freeTierApiKey;
        res.locals.secrets = [anonConfig.freeTierApiKey, ...valkeySecrets];
        res.locals.anonIpHash = hashAnonymousIp(clientIp);
        res.locals.checkAnonymousLimit = () => anonLimiter.checkAndConsume(clientIp, undefined, requestId);
      } else {
        res.locals.apiKey = apiKey;
        res.locals.authMode = "api_key";
      }
      next();
      return;
    }
    const reject = (status: number, code: string, message: string, retryAfter?: string) => {
      if (res.destroyed || res.writableEnded) return;
      if (status === 401 || code === "insufficient_scope") {
        const error = code === "missing_token" ? "" : `, error="${code}"`;
        res.set("WWW-Authenticate", `Bearer resource_metadata="${oauth.metadataUrl}", scope="${oauth.scope}"${error}`);
      }
      if (retryAfter) res.set("Retry-After", retryAfter);
      res.status(status).json({ error: code, error_description: message, request_id: requestId });
    };
    if (req.headers.origin && req.headers.origin !== new URL(oauth.resource).origin) {
      reject(403, "invalid_origin", "Request origin is not allowed.");
      return;
    }
    const authCount = req.rawHeaders.filter((value, i) => i % 2 === 0 && value.toLowerCase() === "authorization").length;
    if (authCount > 1) {
      reject(400, "invalid_request", "Provide exactly one Authorization header.");
      return;
    }
    const bearer = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? "");
    if (!req.headers.authorization) {
      if (anonConfig && anonLimiter) {
        const clientIp = extractClientIp(req);
        res.locals.anonymous = true;
        res.locals.authMode = "anonymous";
        res.locals.apiKey = anonConfig.freeTierApiKey;
        res.locals.secrets = [anonConfig.freeTierApiKey, ...valkeySecrets];
        res.locals.anonIpHash = hashAnonymousIp(clientIp);
        res.locals.checkAnonymousLimit = () => anonLimiter.checkAndConsume(clientIp, undefined, requestId);
        next();
        return;
      }
      reject(401, "missing_token", "Bearer credential required.");
      return;
    }
    if (!bearer || bearer[1].length > 8192) {
      reject(401, "invalid_token", "Invalid bearer credential.");
      return;
    }
    if (bearer[1].startsWith("sk_")) {
      res.locals.apiKey = bearer[1];
      res.locals.authMode = "api_key";
      next();
      return;
    }
    if (!bearer[1].startsWith("at_")) {
      reject(401, "invalid_token", "Invalid bearer credential.");
      return;
    }
    try {
      const credential = await resolveCredential(oauth, bearer[1], requestId, controller.signal);
      if (controller.signal.aborted || res.destroyed) return;
      res.locals.apiKey = credential.search_api_key;
      res.locals.authMode = "oauth";
      res.locals.oauthScopes = credential.scopes;
      res.locals.teamId = credential.team_id;
      res.locals.userId = credential.user_id;
      res.locals.secrets = [bearer[1], credential.search_api_key, oauth.serviceToken];
      next();
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      if (error instanceof OAuthError) reject(error.status, error.code, error.message, error.retryAfter);
      else reject(502, "oauth_resolver_protocol_error", "OAuth credential resolver returned an invalid response.");
    }
  });
  app.post("/mcp", express.json(), async (req, res) => {
    const controller: AbortController = res.locals.controller ?? new AbortController();
    if (req.body && typeof req.body === "object" && (req.body.method === "initialize" || req.body.method === "tools/list")) {
      const info = req.body.method === "initialize" ? req.body.params?.clientInfo : undefined;
      const lifecycleClientName = sanitizeClientToken(info?.name)?.toLowerCase() ?? res.locals.clientName ?? "unknown";
      const lifecycleClientVersion = sanitizeClientToken(info?.version);
      logMcpLifecycle({
        authMode: res.locals.authMode ?? "api_key",
        mcpMethod: req.body.method,
        clientName: lifecycleClientName,
        mcpSource: res.locals.mcpSource,
        uaClient: res.locals.uaClient,
        clientVersion: lifecycleClientVersion,
        anonIpHash: res.locals.anonIpHash,
        clientIpHash: res.locals.clientIpHash,
        teamId: res.locals.teamId,
        userId: res.locals.userId,
        requestId: res.locals.requestId,
      });
    }
    const server = createServer({
      mode: "http",
      apiKey: res.locals.apiKey,
      signal: controller.signal,
      oauthScopes: res.locals.oauthScopes,
      anonymous: Boolean(res.locals.anonymous),
      authMode: res.locals.authMode,
      clientName: res.locals.clientName,
      mcpSource: res.locals.mcpSource,
      uaClient: res.locals.uaClient,
      anonIpHash: res.locals.anonIpHash,
      clientIpHash: res.locals.clientIpHash,
      teamId: res.locals.teamId,
      userId: res.locals.userId,
      requestId: res.locals.requestId,
      checkAnonymousLimit: res.locals.checkAnonymousLimit,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    protectTransport(transport, res.locals.secrets ?? res.locals.apiKey);
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (!closing) {
        controller.abort();
        active.delete(close);
        closing = Promise.allSettled([server.close(), transport.close()]).then(() => {});
      }
      return closing;
    };
    active.add(close);
    res.once("close", () => { void close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      } else if (!res.writableEnded) {
        res.end();
      }
      await close();
    }
  });
  // body-parser 默认错误页会包含请求体；始终替换为固定协议错误。
  app.use("/mcp", ((error, _req, res, _next) => {
    if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
    const status = error?.status === 413 ? 413 : 400;
    const parseError = error?.type === "entity.parse.failed";
    res.status(status).json({ jsonrpc: "2.0", error: {
      code: parseError ? -32700 : -32600,
      message: parseError ? "Parse error" : "Invalid request",
    }, id: null });
  }) as express.ErrorRequestHandler);
  app.all("/mcp", (_req, res) => {
    res.set("Allow", "POST").status(405).send("Streamable HTTP stateless mode: POST /mcp only.\n");
  });
  app.get("/health", (_req, res) => res.json({ ok: true, service: "ateve-mcp" }));

  const listener = app.listen(PORT, () => {
    process.stderr.write(`[ateve-mcp] Streamable HTTP server listening on port ${PORT}, path /mcp\n`);
  });
  listener.on("error", () => {
    process.stderr.write("[ateve-mcp] HTTP listener failed\n");
    process.exitCode = 1;
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    listener.close();
    await Promise.allSettled([...active].map(close => close()));
    await anonLimiter?.close().catch(() => {});
    listener.closeAllConnections();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

(process.argv.includes("--http") ? runHttp() : runStdio()).catch(() => {
  // 不输出任意异常 message，避免启动异常反射凭据。
  process.stderr.write("[ateve-mcp] fatal: server startup failed\n");
  process.exit(1);
});
