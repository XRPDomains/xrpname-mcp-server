/**
 * XRP-02 - payment-path availability checks must read the source, not the
 * 60 s cache, and a mint must invalidate the cached answer.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { newWorld, makeApp, quote, pay } from '../helpers/x402-harness.js';
import { loadConfig } from '../../src/config.js';

afterEach(() => vi.unstubAllGlobals());

describe('XRP-02 fresh availability on the payment path', () => {
  it('re-reads the source before settlement: taken meanwhile -> no charge', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'fresh.xrp'); // caches "available"
    expect(q.status).toBe(402);
    w.status['fresh.xrp'] = 'registered'; // someone else registers it
    const r = await pay(app, 'fresh.xrp', q.body.accepts[0]);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('DOMAIN_TAKEN');
    expect(w.settleCalls).toBe(0); // never charged
    expect(w.checkCalls).toBe(2); // the pre-settlement check hit the source
  });

  it('taken after settlement -> no mint, payment reference returned', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'race.xrp');
    // 2nd source read (pre-settlement) still available, then it flips.
    w.flips.push({ afterCall: 2, domain: 'race.xrp', to: 'registered' });
    const r = await pay(app, 'race.xrp', q.body.accepts[0]);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'DOMAIN_TAKEN_AFTER_PAYMENT', payment_tx: 'PAYTX1' });
    expect(r.body.reference).toBeTruthy();
    expect(w.settleCalls).toBe(1);
    expect(w.createOrderCalls).toBe(0);
    expect(w.checkCalls).toBe(3); // quote, pre-settlement, post-settlement: all from source
  });

  it('a successful mint invalidates the cached availability', async () => {
    const w = newWorld();
    const { app, deps } = await makeApp(w);
    const q = await quote(app, 'minted.xrp');
    const r = await pay(app, 'minted.xrp', q.body.accepts[0]);
    expect(r.status).toBe(200);
    w.status['minted.xrp'] = 'registered';
    const [after] = await deps.api.checkDomains(['minted.xrp']); // ordinary (cached) lookup
    expect(after?.status).toBe('registered');
  });
});

describe('XRP-03 backend failure on the payment path', () => {
  it('backend down at quote time -> 503, no quote', async () => {
    const w = newWorld({ checkFailFrom: 1 });
    const { app } = await makeApp(w);
    const q = await quote(app, 'down.xrp');
    expect(q.status).toBe(503);
    expect(q.body.error).toBe('AVAILABILITY_UNKNOWN');
  });

  it('backend down before settlement -> 503, nothing charged', async () => {
    const w = newWorld({ checkFailFrom: 2 });
    const { app } = await makeApp(w);
    const q = await quote(app, 'down.xrp');
    const r = await pay(app, 'down.xrp', q.body.accepts[0]);
    expect(r.status).toBe(503);
    expect(w.settleCalls).toBe(0);
  });
});

describe('x402 is off unless explicitly enabled', () => {
  it('defaults to disabled for register and gateway', () => {
    const c = loadConfig({});
    expect(c.x402.enabled).toBe(false);
    expect(c.gateway.enabled).toBe(false);
  });

  it('disabled register route answers 404 and quotes nothing', async () => {
    const w = newWorld();
    const { app } = await makeApp(w, { X402_ENABLED: 'false' });
    expect((await app.inject({ method: 'GET', url: '/mcp/x402/register' })).statusCode).toBe(404);
    expect((await quote(app, 'abcde.xrp')).status).toBe(404);
    expect(w.checkCalls).toBe(0);
  });
});
