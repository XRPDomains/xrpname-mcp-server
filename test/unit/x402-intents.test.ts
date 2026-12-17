/**
 * XRP-01 (quotes bound to domain + payment terms) and XRP-07 (durable intents,
 * exactly-once settlement/mint, recovery). Real route via Fastify inject; fake
 * backend/facilitator; no wallet, settlement or mint.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { newWorld, makeApp, quote, pay, PAYER, PAYTO, type World } from '../helpers/x402-harness.js';
import { IntentStore } from '../../src/lib/x402-intents.js';

const T0 = new Date('2026-12-15T00:00:00Z'); // inside the RELAUNCH window (70% off)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const noCharge = (w: World) => {
  expect(w.settleCalls).toBe(0);
  expect(w.createOrderCalls).toBe(0);
};

describe('XRP-01 quotes are bound to the domain and payment terms', () => {
  it('a stored XRP quote pays exactly the quoted terms', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp'); // 5 chars: 20 XRP list, 6 XRP net
    expect(q.status).toBe(402);
    expect(q.body).toMatchObject({ price_xrp: 6, reference: q.body.accepts[0].extra.invoiceId });
    const r = await pay(app, 'abcde.xrp', q.body.accepts[0]);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ minted: true, offer_id: 'OFFER1', paid_currency: 'XRP', payment_tx: 'PAYTX1' });
    expect(w.settleBodies[0]?.paymentRequirements).toMatchObject({ asset: 'XRP', amount: '6000000', payTo: PAYTO });
    expect(w.createOrderBodies[0]).toMatchObject({ domain: 'abcde.xrp', amount: 6, price: 20, payment_currency: 'XRP' });
  });

  it('a stored RLUSD quote pays the locked USD amount and rate', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    const rl = q.body.accepts.find((a: { asset: string }) => a.asset !== 'XRP');
    expect(rl.amount).toBe('12.00'); // 6 XRP x 2 USD
    const r = await pay(app, 'abcde.xrp', rl);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ paid_currency: 'RLUSD', paid_amount: '12.00', locked_rate: 2 });
    expect(w.settleBodies[0]?.paymentRequirements).toMatchObject({ amount: '12.00', extra: { issuer: rl.extra.issuer } });
    expect(w.createOrderBodies[0]).toMatchObject({ payment_currency: 'RLUSD', rlusd_amount: '12.00', locked_rate: 2, amount: 12, price: 40 });
  });

  it('rejects an invoice issued for another domain, even at the same price', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'aaaaa.xrp');
    const r = await pay(app, 'bbbbb.xrp', q.body.accepts[0]); // same length, same price
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('QUOTE_MISMATCH');
    noCharge(w);
  });

  it('blocks paying a cheap stable quote for an expensive domain', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'cheapname.xrp');
    const rl = q.body.accepts.find((a: { asset: string }) => a.asset !== 'XRP');
    const r = await pay(app, 'x.xrp', rl);
    expect(r.body.error).toBe('QUOTE_MISMATCH');
    noCharge(w);
  });

  it('rejects expired, unknown and sample (GET) invoices before the facilitator', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    vi.setSystemTime(new Date(T0.getTime() + 601_000));
    expect((await pay(app, 'abcde.xrp', q.body.accepts[0])).body.error).toBe('QUOTE_EXPIRED');

    const forged = { ...q.body.accepts[0], extra: { ...q.body.accepts[0].extra, invoiceId: 'XRPNAME-abcde.xrp-forged' } };
    expect((await pay(app, 'abcde.xrp', forged)).body.error).toBe('QUOTE_UNKNOWN');

    const sample = await app.inject({ method: 'GET', url: '/mcp/x402/register' });
    expect(sample.statusCode).toBe(402);
    expect(sample.json().sample).toBe(true);
    expect((await pay(app, 'abcde.xrp', sample.json().accepts[0])).body.error).toBe('QUOTE_UNKNOWN');
    noCharge(w);
  });

  it('rejects payment terms that differ from the quote', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    const xrp = q.body.accepts[0];
    const rl = q.body.accepts.find((a: { asset: string }) => a.asset !== 'XRP');
    const cases = [
      { ...xrp, amount: '1' }, // underpay
      { ...xrp, payTo: PAYER }, // other destination
      { ...xrp, network: 'xrpl:1' }, // other network
      { ...rl, extra: { ...rl.extra, issuer: PAYER } }, // other issuer
      { ...xrp, asset: 'USD' }, // asset not offered
    ];
    for (const c of cases) expect((await pay(app, 'abcde.xrp', c)).body.error).toBe('QUOTE_MISMATCH');
    noCharge(w);
  });
});

describe('XRP-07 exactly-once settlement and mint, recovery', () => {
  it('unknown settlement -> reconciliation, never retried', async () => {
    const w = newWorld({ settleMode: 'timeout' });
    const { app, deps } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    const r1 = await pay(app, 'abcde.xrp', q.body.accepts[0]);
    expect(r1.status).toBe(502);
    expect(r1.body).toMatchObject({ error: 'RECONCILIATION_REQUIRED', state: 'settle_unknown', reference: q.body.reference });
    w.settleMode = 'ok';
    const r2 = await pay(app, 'abcde.xrp', q.body.accepts[0]);
    expect(r2.status).toBe(409);
    expect(r2.body.state).toBe('settle_unknown');
    expect(w.settleCalls).toBe(1);
    expect(w.createOrderCalls).toBe(0);
    // durable: visible after reload
    expect(new IntentStore({ file: deps.config.x402.intentsFile }).get(q.body.reference)?.state).toBe('settle_unknown');
  });

  it('declined settlement charges nothing and can be retried', async () => {
    const w = newWorld({ settleMode: 'declined' });
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    expect((await pay(app, 'abcde.xrp', q.body.accepts[0])).body.error).toBe('PAYMENT_FAILED');
    w.settleMode = 'ok';
    expect((await pay(app, 'abcde.xrp', q.body.accepts[0])).status).toBe(200);
    expect(w.createOrderCalls).toBe(1);
  });

  it('a failing availability re-check after payment parks the intent, no mint', async () => {
    const w = newWorld({ checkFailFrom: 3 }); // quote, pre-settle ok; post-settle check fails
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    const r = await pay(app, 'abcde.xrp', q.body.accepts[0]);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'AVAILABILITY_UNKNOWN_AFTER_PAYMENT', payment_tx: 'PAYTX1', state: 'needs_reconciliation' });
    expect((await pay(app, 'abcde.xrp', q.body.accepts[0])).body.error).toBe('RECONCILIATION_REQUIRED');
    expect(w.settleCalls).toBe(1);
    expect(w.createOrderCalls).toBe(0);
  });

  it('mint succeeded but the response was lost -> recovered, not minted twice', async () => {
    const w = newWorld({ createOrderMode: 'lost-response' });
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    const r = await pay(app, 'abcde.xrp', q.body.accepts[0]);
    expect(r.status).toBe(200);
    expect(r.body.offer_id).toBe('OFFER-REC');
    expect(w.createOrderCalls).toBe(1);
  });

  it('failed mint is parked with a payment reference; retries do not mint again', async () => {
    const w = newWorld({ createOrderMode: 'fail' });
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    const r = await pay(app, 'abcde.xrp', q.body.accepts[0]);
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ error: 'MINT_FAILED', payment_tx: 'PAYTX1', reference: q.body.reference });
    w.createOrderMode = 'ok';
    expect((await pay(app, 'abcde.xrp', q.body.accepts[0])).status).toBe(409);
    expect(w.createOrderCalls).toBe(1);
    expect(w.settleCalls).toBe(1);
  });

  it('a retry after success replays the result without charging or minting again', async () => {
    const w = newWorld();
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    const a = await pay(app, 'abcde.xrp', q.body.accepts[0]);
    const b = await pay(app, 'abcde.xrp', q.body.accepts[0]);
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(w.settleCalls).toBe(1);
    expect(w.createOrderCalls).toBe(1);
  });

  it('two concurrent requests for one invoice: exactly one settles', async () => {
    const w = newWorld({ settleDelayMs: 50 });
    const { app } = await makeApp(w);
    const q = await quote(app, 'abcde.xrp');
    const [a, b] = await Promise.all([pay(app, 'abcde.xrp', q.body.accepts[0]), pay(app, 'abcde.xrp', q.body.accepts[0])]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(w.settleCalls).toBe(1);
    expect(w.createOrderCalls).toBe(1);
  });

  describe('restart recovery (journal replay)', () => {
    /** Journal an intent in `state` as if a previous process stopped there. */
    function seed(file: string, state: 'paid' | 'minting' | 'settling') {
      const s = new IntentStore({ file });
      const it = s.addQuote({
        invoiceId: 'XRPNAME-abcde.xrp-seeded',
        purpose: 'register',
        item: 'abcde.xrp',
        network: 'MAINNET',
        payTo: PAYTO,
        sourceTag: 804681468,
        maxTimeoutSeconds: 600,
        options: [{ currency: 'XRP', asset: 'XRP', issuer: null, amount: '6000000' }],
        priceXrp: 6,
        grossXrp: 20,
        stableLock: null,
        createdAt: Date.now(),
        expiresAt: Date.now() + 600_000,
      });
      s.transition(it.invoiceId, ['quoted'], 'settling', { chosen: it.options[0] });
      if (state !== 'settling') s.transition(it.invoiceId, ['settling'], 'paid', { payer: PAYER, paymentTx: 'PAYTX-OLD' });
      if (state === 'minting') s.transition(it.invoiceId, ['paid'], 'minting');
      return { accepted: { scheme: 'exact', network: 'xrpl:0', asset: 'XRP', payTo: PAYTO, amount: '6000000', extra: { invoiceId: it.invoiceId } } };
    }

    it('paid before the crash -> resumes the mint once, no new settlement', async () => {
      const w = newWorld();
      const first = await makeApp(w);
      const { accepted } = seed(first.deps.config.x402.intentsFile, 'paid');
      const { app } = await makeApp(w, {}, first.dataDir);
      const r = await pay(app, 'abcde.xrp', accepted);
      expect(r.status).toBe(200);
      expect(r.body.payment_tx).toBe('PAYTX-OLD');
      expect(w.settleCalls).toBe(0);
      expect(w.createOrderCalls).toBe(1);
    });

    it('mint in flight at the crash -> recovered if the offer exists, else parked; never re-minted', async () => {
      const w = newWorld();
      const first = await makeApp(w);
      const { accepted } = seed(first.deps.config.x402.intentsFile, 'minting');
      vi.setSystemTime(new Date(T0.getTime() + 180_000)); // stale (> 2 min)
      const { app } = await makeApp(w, {}, first.dataDir);
      const r = await pay(app, 'abcde.xrp', accepted);
      expect(r.status).toBe(502);
      expect(r.body.state).toBe('needs_reconciliation');
      expect(w.createOrderCalls).toBe(0);
    });

    it('settlement in flight at the crash -> settle_unknown, never settled again', async () => {
      const w = newWorld();
      const first = await makeApp(w);
      const { accepted } = seed(first.deps.config.x402.intentsFile, 'settling');
      vi.setSystemTime(new Date(T0.getTime() + 180_000));
      const { app } = await makeApp(w, {}, first.dataDir);
      const r = await pay(app, 'abcde.xrp', accepted);
      expect(r.body).toMatchObject({ error: 'RECONCILIATION_REQUIRED', state: 'settle_unknown' });
      expect(w.settleCalls).toBe(0);
    });
  });

  it('operator endpoint lists open intents behind the stats token', async () => {
    const w = newWorld({ settleMode: 'timeout' });
    const { app } = await makeApp(w, { MCP_STATS_TOKEN: 'op-secret' });
    const q = await quote(app, 'abcde.xrp');
    await pay(app, 'abcde.xrp', q.body.accepts[0]);
    expect((await app.inject({ method: 'GET', url: '/mcp/x402/intents' })).statusCode).toBe(401);
    const ok = await app.inject({ method: 'GET', url: '/mcp/x402/intents', headers: { authorization: 'Bearer op-secret' } });
    expect(ok.json().open.map((i: { invoiceId: string; state: string }) => [i.invoiceId, i.state])).toEqual([[q.body.reference, 'settle_unknown']]);
  });
});

it('journal file lives where configured', async () => {
  const w = newWorld();
  const { deps, dataDir } = await makeApp(w);
  expect(deps.config.x402.intentsFile).toBe(join(dataDir, 'x402-intents.jsonl'));
});
