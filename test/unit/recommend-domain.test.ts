import { describe, it, expect } from 'vitest';
import { buildRecommendations } from '../../src/tools/recommend-domain.js';

import { quotePrice, snapshotPricing } from '../../src/lib/pricing-source.js';

// Snapshot pricing during the RELAUNCH promotion (70% off).
const TABLE = snapshotPricing();
const NOW = new Date('2026-12-15T00:00:00Z');
const OPTS = {
  price: (tld: string, length: number, isSubname: boolean) => {
    const q = quotePrice(TABLE, tld, length, isSubname, NOW);
    return q ? { ...q, rlusd: null } : null;
  },
  webBase: 'https://xrpdomains.xyz',
};

describe('buildRecommendations', () => {
  it('merges availability + price + register link', () => {
    const out = buildRecommendations(
      [
        { name: 'tomxrp', tld: '.xrp', category: 'prefix' },
        { name: 'tomfi', tld: '.xrpfi', category: 'related' },
      ],
      [
        { domain: 'tomxrp.xrp', status: 'available' },
        { domain: 'tomfi.xrpfi', status: 'registered' },
      ],
      OPTS,
    );

    expect(out[0]).toMatchObject({
      domain: 'tomxrp.xrp',
      tld: '.xrp',
      category: 'prefix',
      available: true,
      price_xrp: 6, // 6 chars: tier 5-6 = 20 XRP, -70% = 6
    });
    expect(out[0]?.register_url).toContain('/search?q=tomxrp.xrp');
    expect(out[1]).toMatchObject({ domain: 'tomfi.xrpfi', available: false, price_xrp: null });
  });

  it('does not treat a name missing from the checks as available (XRP-03)', () => {
    const out = buildRecommendations(
      [{ name: 'brandnew', tld: '.xrp', category: 'brand' }],
      [],
      OPTS,
    );
    expect(out[0]?.available).toBe(false);
    expect(out[0]?.price_xrp).toBeNull();
    const unknown = buildRecommendations([{ name: 'x1', tld: '.xrp', category: null }], [{ domain: 'x1.xrp', status: 'unknown' }], OPTS);
    expect(unknown[0]?.available).toBe(false);
  });
});
