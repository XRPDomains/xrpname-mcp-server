/**
 * HTTP entrypoint — Fastify + MCP Streamable HTTP transport (stateless).
 * Endpoints:
 *   POST /mcp     — JSON-RPC (initialize / tools/list / tools/call), rate-limited
 *   GET  /health  — liveness (Redis optional + XRPL reachability)
 *   GET  /ready   — readiness
 *   GET  /metrics — Prometheus exposition (§13.3)
 *
 * Stateless pattern: a fresh McpServer + transport per request, so no
 * session affinity is needed behind a load balancer. OAuth (Buoc 3) will
 * hook in as a Fastify preHandler that resolves Bearer → authAddress.
 */
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { pino } from 'pino';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { buildDeps, closeDeps } from './deps.js';
import { loadConfig } from './config.js';
import { metrics } from './lib/metrics.js';
import { checkRateLimit, resolveLimit } from './lib/rate-limit.js';
import { Analytics } from './lib/analytics.js';
import { STATS_HTML } from './lib/stats-page.js';
import { requestToken, secretEquals } from './lib/secret-compare.js';
import { registerX402Route } from './routes/x402-register.js';
import { registerGatewayRoutes } from './routes/x402-gateway.js';

/** Parsed view of a JSON-RPC body used by both metrics and analytics. */
interface ParsedReq {
  method: string;
  tool: string | null;
  agentName: string | null;
  agentVersion: string | null;
  args: unknown;
}

function parseReq(body: unknown): ParsedReq {
  const b = body as
    | {
        method?: unknown;
        params?: { name?: unknown; arguments?: unknown; clientInfo?: { name?: unknown; version?: unknown } };
      }
    | undefined;
  const method = typeof b?.method === 'string' ? b.method : 'unknown';
  const tool = method === 'tools/call' && typeof b?.params?.name === 'string' ? b.params.name : null;
  const ci = method === 'initialize' ? b?.params?.clientInfo : undefined;
  return {
    method,
    tool,
    agentName: typeof ci?.name === 'string' ? ci.name : null,
    agentVersion: typeof ci?.version === 'string' ? ci.version : null,
    args: tool ? b?.params?.arguments : undefined,
  };
}

/** Metrics label: tool name for tools/call, else the method. */
function requestLabel(p: ParsedReq): string {
  return p.tool ?? p.method;
}

/** Real client IP behind Cloudflare/IIS reverse proxy. */
function clientIp(req: { headers: Record<string, unknown>; ip: string }): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf;
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return (xff.split(',')[0] ?? '').trim() || req.ip;
  return req.ip;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.logLevel });
  const deps = buildDeps(config);
  const analytics = new Analytics({ file: config.analytics.file, enabled: config.analytics.enabled });

  const app = Fastify({ logger: false });
  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
    exposedHeaders: ['Mcp-Session-Id'],
  });

  app.post('/mcp', async (req, reply) => {
    const parsed = parseReq(req.body);
    // Rate limit (§12.1) — keyed by DEV_ADDRESS when set, else by IP.
    if (config.rateLimit.enabled) {
      // Key by the real client IP: behind IIS/Cloudflare req.ip is always the
      // proxy (127.0.0.1), which would make every caller share one bucket.
      const { key, limit } = resolveLimit(config.rateLimit, deps.authAddress, clientIp(req));
      const rl = await checkRateLimit(deps.cache, key, limit, config.rateLimit.windowSec);
      reply.header('RateLimit-Limit', String(rl.limit));
      reply.header('RateLimit-Remaining', String(rl.remaining));
      reply.header('RateLimit-Reset', String(rl.resetSec));
      if (!rl.allowed) {
        metrics.recordRequest(requestLabel(parsed), 'error', 0);
        analytics.record({ method: parsed.method, tool: parsed.tool, outcome: 'error' });
        return reply
          .code(429)
          .header('Retry-After', String(rl.retryAfterSec))
          .send({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: `Too many requests — try again in ${rl.retryAfterSec} seconds`,
            },
            id: null,
          });
      }
    }

    // Stateless: new server + transport per request.
    const startMs = Date.now();
    const label = requestLabel(parsed);
    const ip = clientIp(req);
    const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;
    const country = typeof req.headers['cf-ipcountry'] === 'string' ? req.headers['cf-ipcountry'] : null;
    let outcome: 'ok' | 'error' = 'ok';
    const server = createMcpServer(deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
      reply.raw.on('close', () => {
        metrics.recordRequest(label, outcome, (Date.now() - startMs) / 1000);
        analytics.record({
          method: parsed.method,
          tool: parsed.tool,
          outcome,
          agentName: parsed.agentName,
          agentVersion: parsed.agentVersion,
          ip,
          ua,
          country,
          args: parsed.args,
        });
        void transport.close();
        void server.close();
      });
    } catch (err) {
      outcome = 'error';
      metrics.recordRequest(label, 'error', (Date.now() - startMs) / 1000);
      analytics.record({
        method: parsed.method,
        tool: parsed.tool,
        outcome: 'error',
        agentName: parsed.agentName,
        agentVersion: parsed.agentVersion,
        ip,
        ua,
        country,
        args: parsed.args,
      });
      logger.error({ err }, 'mcp request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'Content-Type': 'application/json' });
        reply.raw.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          }),
        );
      }
    }
  });

  // Stateless mode: GET (SSE notifications) and DELETE (session teardown)
  // are not applicable — respond 405 per MCP spec guidance.
  const methodNotAllowed = async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) =>
    reply.code(405).send({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless mode' },
      id: null,
    });
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  app.get('/health', async (_req, reply) => {
    const xrplOk = await deps.xrpl.isReachable();
    const status = xrplOk ? 200 : 503;
    return reply.code(status).send({
      name: SERVER_NAME,
      version: SERVER_VERSION,
      xrpl: xrplOk ? 'ok' : 'unreachable',
      uptime_s: Math.round(process.uptime()),
    });
  });

  app.get('/ready', async (_req, reply) => reply.code(200).send({ ready: true }));

  // Prometheus exposition (§13.3). text/plain; version 0.0.4 is the standard
  // content type scrapers expect.
  app.get('/metrics', async (_req, reply) =>
    reply
      .code(200)
      .header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
      .send(metrics.render()),
  );

  // --- Usage dashboard (reachable via the existing /mcp reverse-proxy rule) ---
  // JSON feed: public summary, or detailed when the request carries MCP_STATS_TOKEN
  // (Authorization: Bearer <token>, or ?token= for the dashboard link). Constant-time compare.
  app.get('/mcp/stats.json', async (req, reply) => {
    const detail = secretEquals(requestToken(req.headers, req.query), config.analytics.token);
    return reply
      .code(200)
      .header('Cache-Control', 'no-store')
      .header('Access-Control-Allow-Origin', '*')
      .send(analytics.snapshot(detail));
  });
  // Lightweight HTML dashboard.
  app.get('/mcp/stats', async (_req, reply) =>
    reply.code(200).header('Content-Type', 'text/html; charset=utf-8').send(STATS_HTML),
  );
  // Embeddable live x402 badge (SVG). Others can <img> it anywhere.
  app.get('/mcp/badge.svg', async (_req, reply) => {
    const snap = analytics.snapshot(false) as { x402?: { payments?: number; xrpVolume?: number } };
    const x = snap.x402 ?? {};
    const label = 'x402 on XRPL';
    const value = (x.payments ?? 0) + ' pays · ' + Math.round((x.xrpVolume ?? 0) * 100) / 100 + ' XRP';
    const lw = 96;
    const vw = Math.max(120, 12 + value.length * 7);
    const w = lw + vw;
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="28" role="img" aria-label="' + label + ': ' + value + '">' +
      '<rect width="' + w + '" height="28" rx="6" fill="#0b0f19"/>' +
      '<rect x="' + lw + '" width="' + vw + '" height="28" fill="#0d1526"/>' +
      '<rect width="' + w + '" height="28" rx="6" fill="none" stroke="#233047"/>' +
      '<text x="10" y="18" fill="#8b98b0" font-family="Segoe UI,Arial,sans-serif" font-size="12">' + label + '</text>' +
      '<text x="' + (lw + 10) + '" y="18" fill="#33bbff" font-family="Segoe UI,Arial,sans-serif" font-size="12" font-weight="bold">' + value + '</text>' +
      '</svg>';
    return reply.code(200).header('Content-Type', 'image/svg+xml; charset=utf-8').header('Cache-Control', 'max-age=300').send(svg);
  });
  // Health summary for the dashboard chip (reachable via the /mcp proxy rule).
  app.get('/mcp/health', async (_req, reply) => {
    const xrplOk = await deps.xrpl.isReachable();
    return reply
      .code(200)
      .header('Cache-Control', 'no-store')
      .header('Access-Control-Allow-Origin', '*')
      .send({
        version: SERVER_VERSION,
        uptime_s: Math.round(process.uptime()),
        xrpl: xrplOk ? 'ok' : 'unreachable',
        // Which TLDs/chains this server serves (refresh retries a pending XahauName deployment).
        providers: await deps.providers.refresh().then(() => deps.providers.summary()),
      });
  });

  // Agentic registration via x402 (experimental, gated by config.x402.enabled).
  registerX402Route(app, deps, analytics);

  // x402 Gateway for XRPL — Phase 1 pay-only, multi-tenant (gated by config.gateway.enabled).
  registerGatewayRoutes(app, deps, analytics);

  const shutdown = async () => {
    logger.info('shutting down');
    analytics.flush();
    await app.close();
    await closeDeps(deps);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: config.port, host: config.host });
  // Warm providers (e.g. fetch the XahauName mainnet deployment) and log their state.
  void deps.providers.refresh().then(() => logger.info({ providers: deps.providers.summary() }, 'name providers'));
  logger.info({ port: config.port, host: config.host }, `${SERVER_NAME} v${SERVER_VERSION} listening`);
}

main().catch((err) => {
  console.error('[xrpname-mcp] fatal:', err);
  process.exit(1);
});
