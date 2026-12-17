/**
 * Test harness for the x402 register route: the real route, adapter and API
 * client run inside Fastify (inject, no sockets); every outbound HTTP call
 * (backend, facilitator, rate sources) goes to an in-memory fake world. No real
 * wallet, settlement or mint.
 */
import { vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerX402Route } from '../../src/routes/x402-register.js';
import { loadConfig } from '../../src/config.js';
import { createCache } from '../../src/clients/cache.js';
import { XrpDomainsApi } from '../../src/clients/xrpdomains-api.js';
import { PRICING_SNAPSHOT } from '../../src/lib/pricing-snapshot.js';
import { encodeHeader, type PaymentRequirement } from '../../src/lib/x402.js';
import type { Deps } from '../../src/types/deps.js';

export const PAYER = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
export const PAYTO = 'rrsh8CaXZu7kWiSZA2ivEtGPnK8xCRE9Ld';

export interface World {
  /** Backend availability per domain; anything not listed is "available". */
  status: Record<string, 'available' | 'registered' | 'invalid'>;
  /** Status changes applied after the N-th checkDomains call (1-based). */
  flips: Array<{ afterCall: number; domain: string; to: 'available' | 'registered' | 'invalid' }>;
  checkCalls: number;
  verifyCalls: number;
  settleCalls: number;
  settleMode: 'ok' | 'declined' | 'timeout';
  settleBodies: Array<{ paymentRequirements: PaymentRequirement }>;
  createOrderCalls: number;
  createOrderMode: 'ok' | 'fail' | 'lost-response';
  createOrderBodies: Array<Record<string, unknown>>;
  /** Offers the backend reports for recovery (getPendingDomains incoming). */
  pendingOffers: Array<Record<string, unknown>>;
  xrpUsd: number;
  txCounter: number;
  /** Delay the facilitator settle reply (ms) to overlap concurrent requests. */
  settleDelayMs: number;
  /** checkDomains answers HTTP 500 from this call number on (0 = never). */
  checkFailFrom: number;
}

export function newWorld(over: Partial<World> = {}): World {
  return {
    status: {},
    flips: [],
    checkCalls: 0,
    verifyCalls: 0,
    settleCalls: 0,
    settleMode: 'ok',
    settleBodies: [],
    createOrderCalls: 0,
    createOrderMode: 'ok',
    createOrderBodies: [],
    pendingOffers: [],
    xrpUsd: 2,
    txCounter: 0,
    settleDelayMs: 0,
    checkFailFrom: 0,
    ...over,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Install the fake world as global fetch. */
export function stubWorld(w: World): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.host === 'api.test') {
      if (url.pathname === '/config/app.config.json') return json({ version: 1, pricing: PRICING_SNAPSHOT });
      if (url.pathname.endsWith('/checkDomains')) {
        w.checkCalls += 1;
        if (w.checkFailFrom && w.checkCalls >= w.checkFailFrom) return json({ error: 'down' }, 500);
        const names = (url.searchParams.get('domain') ?? '').split(',').filter(Boolean);
        const rows = names.map((d) => {
          const s = w.status[d] ?? 'available';
          return s === 'invalid' ? { domain: d } : { domain: d, status: s, owner: s === 'registered' ? PAYER : null };
        });
        for (const f of w.flips) if (f.afterCall === w.checkCalls) w.status[f.domain] = f.to;
        return json({ data: rows });
      }
      if (url.pathname.endsWith('/createOrder')) {
        w.createOrderCalls += 1;
        w.createOrderBodies.push(body);
        if (w.createOrderMode === 'lost-response') {
          w.pendingOffers.push({ domain: body.domain, destination: body.buyer, offer_id: 'OFFER-REC', nftoken_id: 'NFT-REC' });
          throw new Error('socket hang up');
        }
        if (w.createOrderMode === 'fail') return json({ status: false, data: { isOK: false } });
        return json({
          status: true,
          data: { isOK: true, domain: body.domain, owner: body.buyer, nftoken_id: 'NFT1', offer_id: 'OFFER1', mint_tx: 'MINT1' },
        });
      }
      if (url.pathname.endsWith('/getPendingDomains')) return json({ data: { mint: [], incoming: w.pendingOffers, outgoing: [] } });
      if (url.pathname.endsWith('/add2Queue')) return json({ ok: true });
    }
    if (url.host === 'fac.test') {
      if (url.pathname === '/verify') {
        w.verifyCalls += 1;
        return json({ isValid: true, payer: PAYER });
      }
      if (url.pathname === '/settle') {
        w.settleCalls += 1;
        w.settleBodies.push(body);
        if (w.settleDelayMs) await new Promise((r) => setTimeout(r, w.settleDelayMs));
        if (w.settleMode === 'timeout') throw new Error('The operation was aborted due to timeout');
        if (w.settleMode === 'declined') return json({ success: false, errorReason: 'insufficient_funds' });
        w.txCounter += 1;
        return json({ success: true, transaction: `PAYTX${w.txCounter}`, payer: PAYER, network: 'xrpl:0' });
      }
    }
    // XRP/USD rate sources from the pricing snapshot.
    if (url.host.includes('coingecko')) return json({ ripple: { usd: w.xrpUsd } });
    return json({ error: `unexpected ${url.href}` }, 404);
  });
}

export interface Harness {
  app: FastifyInstance;
  deps: Deps;
  dataDir: string;
}

/** Build the route on a fresh Fastify app. `dataDir` persists between harnesses to simulate a restart. */
export async function makeApp(w: World, env: Record<string, string> = {}, dataDir?: string): Promise<Harness> {
  stubWorld(w);
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'x402-'));
  const config = loadConfig({
    XRPDOMAINS_API_BASE: 'https://api.test',
    XRPDOMAINS_WEB_BASE: 'https://web.test',
    XRPDOMAINS_CONTRACT_ADDRESS: PAYTO,
    X402_ENABLED: 'true',
    X402_FACILITATOR_URL: 'https://fac.test',
    X402_RLUSD_ENABLED: 'true',
    X402_USDC_ENABLED: 'false',
    X402_INTENTS_FILE: join(dir, 'x402-intents.jsonl'),
    ...env,
  });
  const cache = createCache(null);
  const api = new XrpDomainsApi(config.apiBase, cache);
  const deps = { config, cache, api, authAddress: null } as unknown as Deps;
  const app = Fastify({ logger: false });
  registerX402Route(app, deps);
  await app.ready();
  return { app, deps, dataDir: dir };
}

/** POST without a signature -> 402 quote. */
export async function quote(app: FastifyInstance, domain: string) {
  const r = await app.inject({ method: 'POST', url: '/mcp/x402/register', payload: { domain } });
  return { status: r.statusCode, body: r.json() as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** POST with a PAYMENT-SIGNATURE carrying `accepted`. */
export async function pay(app: FastifyInstance, domain: string, accepted: unknown, blob = 'SIGNEDBLOB') {
  const header = encodeHeader({ x402Version: 2, accepted, payload: { signedTxBlob: blob } });
  const r = await app.inject({
    method: 'POST',
    url: '/mcp/x402/register',
    payload: { domain },
    headers: { 'payment-signature': header },
  });
  return { status: r.statusCode, body: r.json() as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
