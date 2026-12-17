/**
 * XRP-03 - availability data must be validated: only a well-formed row for the
 * exact requested domain with status "available" counts as available. Anything
 * missing, malformed, unknown or contradictory is "unknown" and never cached.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { XrpDomainsApi, parseCheckDomains } from '../../src/clients/xrpdomains-api.js';
import { createCache } from '../../src/clients/cache.js';
import { createXrpDomainsAdapter } from '../../src/adapters/xrpdomains-adapter.js';
import { XrplNameProvider } from '../../src/providers/xrpl-provider.js';
import { snapshotPricing } from '../../src/lib/pricing-source.js';
import { parseDomain, type ValidDomain } from '../../src/lib/domain-validator.js';
import { loadConfig } from '../../src/config.js';
import type { Deps } from '../../src/types/deps.js';
import type { XrplClient } from '../../src/clients/xrpl-client.js';

const OWNER = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

describe('parseCheckDomains', () => {
  const want = ['a.xrp', 'b.xrp'];
  const st = (json: unknown) => parseCheckDomains(json, want).checks.map((c) => c.status);

  it('accepts well-formed rows for the requested names', () => {
    const r = parseCheckDomains(
      { data: [{ domain: 'a.xrp', status: 'available' }, { domain: 'B.XRP', status: 'registered', owner: OWNER, nftoken_id: 'N1' }] },
      want,
    );
    expect(r.complete).toBe(true);
    expect(r.checks).toEqual([
      { domain: 'a.xrp', status: 'available', owner: null, nftokenId: null },
      { domain: 'b.xrp', status: 'registered', owner: OWNER, nftokenId: 'N1' },
    ]);
  });

  it('treats empty, malformed or non-array data as unknown', () => {
    expect(st({ data: [] })).toEqual(['unknown', 'unknown']);
    expect(st({ data: 'nope' })).toEqual(['unknown', 'unknown']);
    expect(st(null)).toEqual(['unknown', 'unknown']);
    expect(st({ data: [null, 42, 'a.xrp'] })).toEqual(['unknown', 'unknown']);
  });

  it('treats a missing or unrecognised status as unknown, never available', () => {
    expect(st({ data: [{ domain: 'a.xrp' }, { domain: 'b.xrp', status: 'pending' }] })).toEqual(['unknown', 'unknown']);
  });

  it('ignores rows for other domains and marks missing names unknown', () => {
    const r = parseCheckDomains({ data: [{ domain: 'zzz.xrp', status: 'available' }, { domain: 'a.xrp', status: 'available' }] }, want);
    expect(r.checks.map((c) => c.status)).toEqual(['available', 'unknown']);
    expect(r.complete).toBe(false);
  });

  it('treats contradictory duplicate rows as unknown, agreeing duplicates as valid', () => {
    expect(
      st({ data: [{ domain: 'a.xrp', status: 'available' }, { domain: 'a.xrp', status: 'registered' }, { domain: 'b.xrp', status: 'available' }, { domain: 'b.xrp', status: 'available' }] }),
    ).toEqual(['unknown', 'available']);
  });
});

describe('XrpDomainsApi.checkDomains caching', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFetch(...bodies: unknown[]) {
    const fn = vi.fn();
    for (const b of bodies) fn.mockResolvedValueOnce(new Response(JSON.stringify(b), { status: 200 }));
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  it('does not cache an incomplete answer', async () => {
    const fetch = stubFetch({ data: [] }, { data: [{ domain: 'a.xrp', status: 'available' }] });
    const api = new XrpDomainsApi('https://x.test', createCache(null));
    expect((await api.checkDomains(['a.xrp']))[0]?.status).toBe('unknown');
    expect((await api.checkDomains(['a.xrp']))[0]?.status).toBe('available');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('caches a complete answer', async () => {
    const fetch = stubFetch({ data: [{ domain: 'a.xrp', status: 'available' }] });
    const api = new XrpDomainsApi('https://x.test', createCache(null));
    await api.checkDomains(['a.xrp']);
    await api.checkDomains(['a.xrp']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

/** Fake API whose checkDomains returns a fixed status for every name. */
function fakeApi(status: 'available' | 'registered' | 'unknown' | 'missing') {
  return {
    checkDomains: vi.fn(async (domains: string[]) =>
      status === 'missing' ? [] : domains.map((domain) => ({ domain, status, owner: null, nftokenId: null })),
    ),
    getPricing: async () => snapshotPricing(),
    getXrpUsdRate: async () => null,
    getAddress: async () => ({ owner: null, nftokenId: null, profile: null, addresses: null, history: null, raw: {} }),
  } as unknown as XrpDomainsApi;
}

describe('consumers never treat unknown as available', () => {
  it('x402 adapter quote: unknown / missing rows are not quotable', async () => {
    for (const s of ['unknown', 'missing'] as const) {
      const adapter = createXrpDomainsAdapter({ config: loadConfig({}), api: fakeApi(s) } as unknown as Deps);
      expect(await adapter.quote('alice.xrp')).toMatchObject({ available: false, state: 'unknown' });
    }
    const ok = createXrpDomainsAdapter({ config: loadConfig({}), api: fakeApi('available') } as unknown as Deps);
    expect(await ok.quote('alice.xrp')).toMatchObject({ available: true, state: 'available' });
    const taken = createXrpDomainsAdapter({ config: loadConfig({}), api: fakeApi('registered') } as unknown as Deps);
    expect(await taken.quote('alice.xrp')).toMatchObject({ available: false, state: 'taken' });
  });

  it('XRPL provider: unknown rows are not available and carry no price', async () => {
    for (const s of ['unknown', 'missing'] as const) {
      const p = new XrplNameProvider(fakeApi(s), {} as XrplClient, 'https://x.test');
      const [row] = await p.checkDomains([parseDomain('alice.xrp') as ValidDomain]);
      expect(row).toMatchObject({ available: false, stage: 'unknown', price: null });
    }
  });
});
