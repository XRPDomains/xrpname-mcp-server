import { describe, it, expect } from 'vitest';
import {
  parsePricing,
  snapshotPricing,
  quotePrice,
  priceXrpFromTable,
  activeTlds,
  activePromo,
} from '../../src/lib/pricing-source.js';
import { loadPricer } from '../../src/lib/pricing.js';
import { PRICING_SNAPSHOT } from '../../src/lib/pricing-snapshot.js';

// app.config.json pricing v2: 4000/2000/300/60/20/15/10, RELAUNCH 70% until 2026-12-31.
const DURING = new Date('2026-12-15T00:00:00Z');
const AFTER = new Date('2027-01-01T00:00:00Z');

describe('pricing snapshot (app.config.json)', () => {
  const t = snapshotPricing();

  it('parses the snapshot', () => {
    expect(t.source).toBe('snapshot');
    expect(activeTlds(t).sort()).toEqual(['.rlusd', '.xrp', '.xrpfi', '.xrpl']);
    expect(t.rlusdActive).toBe(false);
    expect(t.subnameXrp).toBe(1);
  });

  it('applies the global promotion while it is valid', () => {
    expect(quotePrice(t, '.xrp', 10, false, DURING)).toEqual({
      gross: 10,
      net: 3,
      discountPct: 70,
      promo: { pct: 70, code: 'RELAUNCH', validUntil: '2026-12-31T23:59:59Z' },
    });
    expect(priceXrpFromTable(t, '.xrp', 1, false, DURING)).toBe(1200);
    expect(priceXrpFromTable(t, '.xrpfi', 3, false, DURING)).toBe(90);
    expect(priceXrpFromTable(t, '.xrpl', 4, false, DURING)).toBe(18);
    expect(priceXrpFromTable(t, '.rlusd', 6, false, DURING)).toBe(6);
    expect(priceXrpFromTable(t, '.xrp', 8, false, DURING)).toBe(4.5);
  });

  it('uses base prices once the promotion expires', () => {
    expect(activePromo(t, AFTER)).toBeNull();
    expect(quotePrice(t, '.xrp', 10, false, AFTER)).toMatchObject({ gross: 10, net: 10, discountPct: 0, promo: null });
    expect(priceXrpFromTable(t, '.xrp', 2, false, AFTER)).toBe(2000);
  });

  it('subnames are a flat fee without discount', () => {
    expect(quotePrice(t, '.xrp', 4, true, DURING)).toMatchObject({ gross: 1, net: 1, discountPct: 0 });
  });

  it('unknown or inactive TLDs have no price', () => {
    expect(priceXrpFromTable(t, '.xah', 5, false, DURING)).toBeNull();
    const off = parsePricing({
      pricing: { ...PRICING_SNAPSHOT, tlds: { '.xrp': { ...PRICING_SNAPSHOT.tlds['.xrp'], active: false } } },
    });
    expect(off && priceXrpFromTable(off, '.xrp', 5, false, DURING)).toBeNull();
  });
});

describe('parsePricing', () => {
  it('accepts the full app.config.json (nested pricing)', () => {
    const t = parsePricing({ version: 1, issuer: 'r', pricing: PRICING_SNAPSHOT });
    expect(t?.source).toBe('live');
    expect(Object.keys(t?.tlds ?? {})).toContain('.xrpfi');
  });

  it('still accepts the legacy flat pricing.json', () => {
    const t = parsePricing({
      tiers: { '10': { min_length: 1, max_length: null } },
      tlds: { xrp: { prices_xrp: { '10': 8 } } },
      global_discount: { pct: 50 },
    });
    expect(t && priceXrpFromTable(t, '.xrp', 3, false, DURING)).toBe(4);
    expect(t?.rlusdActive).toBe(true);
  });

  it('rejects unusable input', () => {
    expect(parsePricing(null)).toBeNull();
    expect(parsePricing({ pricing: { tlds: {} } })).toBeNull();
  });
});

describe('loadPricer', () => {
  it('skips the RLUSD rate when the site has RLUSD disabled', async () => {
    let rateCalls = 0;
    const api = {
      getPricing: async () => snapshotPricing(),
      getXrpUsdRate: async () => {
        rateCalls++;
        return 2;
      },
    };
    const { price } = await loadPricer(api, { withRlusd: true, now: DURING });
    expect(price('.xrp', 10, false)).toMatchObject({ net: 3, rlusd: null });
    expect(rateCalls).toBe(0);
  });

  it('adds an RLUSD equivalent when enabled', async () => {
    const live = parsePricing({ pricing: { ...PRICING_SNAPSHOT, currencies: { RLUSD: { active: true } } } })!;
    const api = { getPricing: async () => live, getXrpUsdRate: async () => 2.5 };
    const { price } = await loadPricer(api, { withRlusd: true, now: DURING });
    expect(price('.xrp', 10, false)).toMatchObject({ net: 3, rlusd: 7.5 });
  });
});
