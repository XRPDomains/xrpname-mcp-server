/**
 * End-to-end tool tests: every tool is called through a real MCP client over an
 * in-memory transport. XRPL uses the real XrplNameProvider over a fake backend
 * API; Xahau uses the real XahauNameProvider over a fake SDK client. No network.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/server.js';
import { loadConfig, loadXahauSettings } from '../../src/config.js';
import { snapshotPricing } from '../../src/lib/pricing-source.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { XrplNameProvider } from '../../src/providers/xrpl-provider.js';
import { XahauNameProvider, type XahauReader } from '../../src/providers/xahau-provider.js';
import type { Deps } from '../../src/types/deps.js';
import type { XrpDomainsApi } from '../../src/clients/xrpdomains-api.js';
import type { XrplClient } from '../../src/clients/xrpl-client.js';

const ADDR = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'; // valid checksum (genesis account)
const HASH = 'AB'.repeat(32);
const WEB = 'https://xrpdomains.xyz';

// ---- fake XRPName backend -------------------------------------------------
const api = {
  getPricing: async () => snapshotPricing(),
  getXrpUsdRate: async () => null,
  checkDomains: async (domains: string[]) =>
    domains.map((d) =>
      d === 'taken.xrp'
        ? { domain: d, status: 'registered' as const, owner: ADDR, nftokenId: 'NFT1' }
        : { domain: d, status: 'available' as const, owner: null, nftokenId: null },
    ),
  getAddress: async (_d: string, includeHistory = false) => ({
    owner: ADDR,
    nftokenId: 'NFT1',
    profile: { fullname: 'Taken' },
    addresses: [],
    history: includeHistory ? [{ owner: ADDR, changedAt: 1700000000, ledgerIndex: 9, txHash: 'H1' }] : null,
    raw: {},
  }),
  getPortfolioEntries: async () => ({
    entries: [{ domain: 'alice.xrp', nftokenId: 'N1', isPrimary: true, imageUrl: null, mintedAt: null }],
    reportedTotal: 1,
    primaryDomain: 'alice.xrp',
    truncated: false,
  }),
  getPendingDomains: async () => ({
    mint: [{ domain: 'mint.xrp', payment_tx: 'P1', status: 'paid' }],
    incoming: [{ domain: 'gift.xrp', owner: 'rSender', amount: '0', offer_id: 'O1' }],
    outgoing: [],
  }),
  getOrderByDomain: async (d: string) => (d === 'paid.xrp' ? { status: 'minted', payment_tx: 'P2', mint_tx: 'M2' } : null),
  recommendDomains: async () => [{ name: 'tomxrp', tld: '.xrp', category: 'prefix' }],
} as unknown as XrpDomainsApi;

const xrpl = {
  getTxStatus: async (h: string) => ({ tx_hash: h, status: 'validated', engine_result: 'tesSUCCESS', validated: true, ledger_index: 5 }),
  isReachable: async () => true,
  close: async () => {},
} as unknown as XrplClient;

// ---- fake XahauName SDK client --------------------------------------------
const quote = (name: string) =>
  name === 'taken.xah'
    ? { status: { stage: 'claimed', uritokenId: 'U1', owner: ADDR }, priceDrops: 0n, tldEnabled: true, issuancePaused: false }
    : { status: { stage: 'available', uritokenId: '' }, priceDrops: 12_500_000n, tldEnabled: true, issuancePaused: false };
const snapshot = {
  getNames: async () => ({ items: [{ domain: 'a.xah', tokenId: 'T1', uri: '', primary: true }], nextCursor: null }),
  getName: async () => 'a.xah',
  getProfile: async () => ({
    ledgerHash: 'L',
    tokenId: 'T1',
    uri: 'ipfs://x',
    transferOffer: null,
    profile: { owner: ADDR, primary: true, locked: false, mintedAt: 1, texts: { description: 'hi' } },
  }),
  getRecords: async () => ({ owner: ADDR, texts: { description: 'hi' }, addresses: {}, ledgerHash: 'L' }),
};
const reader = {
  connect: async () => {},
  disconnect: async () => {},
  isConnected: () => true,
  read: {
    getQuote: async ({ name }: { name: string }) => quote(name),
    getOwner: async () => ADDR,
    snapshot: async () => snapshot,
    getDomain: async ({ name }: { name: string }) =>
      name === 'pending.xah'
        ? { stage: 'awaitingClaim', uritokenId: 'U9', ledgerHash: 'L', recipient: ADDR, amountDrops: 5_000_000n }
        : { stage: 'available', uritokenId: '', ledgerHash: 'L' },
  },
  listIncomingDomains: async () => ({
    offers: [{ domain: 'gift.xah', uritokenId: 'U5', sender: 'rSender', recipient: ADDR, kind: 'transfer' }],
    ledgerHash: 'L',
    historyMinLedger: 1,
  }),
  rawClient: {
    request: async () => {
      throw new Error('txnNotFound');
    },
  },
} as unknown as XahauReader;

// ---- server + client ------------------------------------------------------
let client: Client;

beforeAll(async () => {
  // Inside the RELAUNCH promotion window (70% off until 2026-12-31).
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));

  const config = loadConfig({ XRPDOMAINS_WEB_BASE: WEB });
  const xahau = new XahauNameProvider(
    { ...loadXahauSettings({ XAHAUNAME_NETWORK: 'testnet' }), registerUrl: 'https://xah.example/buy?d={domain}' },
    () => reader,
  );
  const providers = new ProviderRegistry([new XrplNameProvider(api, xrpl, WEB), xahau]);
  const deps = { config, cache: {} as Deps['cache'], api, xrpl, providers, authAddress: null } as Deps;

  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(deps).connect(a);
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
});

afterAll(async () => {
  await client?.close();
  vi.useRealTimers();
});

/** Call a tool; return structured content, or `{ error }` with the text on failure. */
// Loosely-typed tool payload for assertions.
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(name: string, args: Record<string, unknown>): Promise<Row> {
  const r = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content: Array<{ type: string; text?: string }>;
  };
  if (r.isError) return { error: r.content[0]?.text ?? '' };
  return (r.structuredContent ?? JSON.parse(r.content[0]?.text ?? '{}')) as Row;
}

describe('tool catalogue', () => {
  it('lists 10 read-only tools with all four hints', async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(10);
    for (const t of tools) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
      expect(typeof t.annotations?.idempotentHint, t.name).toBe('boolean');
    }
  });
});

describe('check_domains', () => {
  it('routes XRPL and Xahau names and reports invalid ones', async () => {
    const r = await call('check_domains', { domains: ['free', 'taken.xrp', 'free.xah', 'a.b.xah'] });
    const by = Object.fromEntries(r.results.map((x: Row) => [x.domain, x]));
    expect(by['free.xrp']).toMatchObject({ chain: 'xrpl', available: true, price: 18, list_price: 60, currency: 'XRP', price_xrp: 18 });
    expect(by['free.xrp'].discount).toMatchObject({ pct: 70, code: 'RELAUNCH' });
    expect(by['taken.xrp']).toMatchObject({ available: false, owner: ADDR, nftoken_id: 'NFT1', profile: { fullname: 'Taken' } });
    expect(by['free.xah']).toMatchObject({ chain: 'xahau', available: true, price: 12.5, currency: 'XAH' });
    expect(r.invalid_domains).toEqual([{ input: 'a.b.xah', reason: expect.stringMatching(/subnames/) }]);
  });

  it('rejects an empty list (input validation)', async () => {
    expect((await call('check_domains', { domains: [] })).error).toMatch(/validation|>=1/i);
  });
});

describe('recommend_domain', () => {
  it('prices XRPL ideas and reuses them on .xah', async () => {
    const r = await call('recommend_domain', { query: 'tom', tlds: ['xrp', 'xah'] });
    const by = Object.fromEntries(r.suggestions.map((s: Row) => [s.domain, s]));
    expect(by['tomxrp.xrp']).toMatchObject({ chain: 'xrpl', available: true, price: 6, currency: 'XRP' });
    expect(by['tomxrp.xah']).toMatchObject({ chain: 'xahau', available: true, price: 12.5, currency: 'XAH' });
  });
});

describe('get_domain_profile', () => {
  it('returns an XRPL profile with mapped history', async () => {
    const r = await call('get_domain_profile', { domain: 'taken.xrp', include_history: true });
    expect(r).toMatchObject({ chain: 'xrpl', exists: true, owner: ADDR, token_id: 'NFT1' });
    expect(r.history).toEqual([expect.objectContaining({ owner: ADDR, tx_hash: 'H1', ledger_index: 9 })]);
  });

  it('returns a Xahau profile and explains missing history', async () => {
    const r = await call('get_domain_profile', { domain: 'a.xah', include_history: true });
    expect(r).toMatchObject({ chain: 'xahau', exists: true, profile: { description: 'hi', is_primary: true } });
    expect(r.history).toBeNull();
    expect(r.note).toMatch(/not available for XahauName/);
  });
});

describe('check_tx_status', () => {
  it('checks XRPL by default and Xahau on request', async () => {
    const x = await call('check_tx_status', { tx_hash: HASH });
    expect(x).toMatchObject({ chain: 'xrpl', status: 'validated', engine_result: 'tesSUCCESS' });
    expect(x.explorer_url).toContain('livenet.xrpl.org');
    expect(await call('check_tx_status', { tx_hash: HASH, chain: 'xahau' })).toMatchObject({ chain: 'xahau', status: 'not_found' });
  });

  it('rejects a malformed hash', async () => {
    expect((await call('check_tx_status', { tx_hash: 'xyz' })).error).toMatch(/64-char/);
  });
});

describe('check_order_status', () => {
  it('reads an XRPL order and the Xahau lifecycle', async () => {
    expect(await call('check_order_status', { domain: 'paid.xrp' })).toMatchObject({
      chain: 'xrpl',
      order: { status: 'minted', payment_tx: 'P2', mint_tx: 'M2' },
    });
    expect(await call('check_order_status', { domain: 'pending.xah' })).toMatchObject({
      chain: 'xahau',
      order: { status: 'awaitingClaim' },
      raw: { amount_drops: '5000000' },
    });
    expect(await call('check_order_status', { domain: 'nothing.xrp' })).toMatchObject({ order: null });
  });
});

describe('get_pending_offers', () => {
  it('merges pending operations from both chains', async () => {
    const r = await call('get_pending_offers', { address: ADDR });
    expect(r.counts).toEqual({ mint: 1, incoming: 2, outgoing: 0, total: 3 });
    expect(r.incoming.map((o: Row) => [o.chain, o.domain])).toEqual([
      ['xrpl', 'gift.xrp'],
      ['xahau', 'gift.xah'],
    ]);
    expect(r.chains.map((c: Row) => c.status)).toEqual(['ok', 'ok']);
  });

  it('can be limited to one chain and validates the address', async () => {
    expect((await call('get_pending_offers', { address: ADDR, chain: 'xahau' })).counts.total).toBe(1);
    expect((await call('get_pending_offers', { address: '0xabc' })).error).toMatch(/INVALID_INPUT/);
  });
});

describe('get_portfolio', () => {
  it('lists names on both chains with per-chain primaries', async () => {
    const r = await call('get_portfolio', { address: ADDR });
    expect(r.domains.map((d: Row) => [d.chain, d.domain, d.is_primary])).toEqual([
      ['xrpl', 'alice.xrp', true],
      ['xahau', 'a.xah', true],
    ]);
    expect(r.primary_domains).toEqual({ xrpl: 'alice.xrp', xahau: 'a.xah' });
    expect((await call('get_portfolio', { address: ADDR, filter_tld: '.xah' })).domains).toHaveLength(1);
  });
});

describe('resolve_address', () => {
  it('returns the XRPL primary plus every chain', async () => {
    const r = await call('resolve_address', { address: ADDR });
    expect(r).toMatchObject({ found: true, primary: 'alice.xrp', primaries: { xrpl: 'alice.xrp', xahau: 'a.xah' } });
    expect(r.domains.map((d: Row) => d.domain)).toEqual(['alice.xrp', 'a.xah']);
  });
});

describe('register_domain', () => {
  it('returns an XRPL link with refcode and the promo price', async () => {
    const r = await call('register_domain', { domain: 'newname.xrpfi', refcode: 'ABC' });
    expect(r).toMatchObject({ chain: 'xrpl', available: true, price: 4.5, currency: 'XRP' }); // 7 chars: 15 XRP -70%
    expect(r.register_url).toMatch(/\/search\?q=newname\.xrpfi&refcode=ABC/);
  });

  it('refuses taken names and links .xah to the configured app', async () => {
    expect(await call('register_domain', { domain: 'taken.xrp' })).toMatchObject({ available: false, owner: ADDR });
    expect(await call('register_domain', { domain: 'free.xah' })).toMatchObject({
      chain: 'xahau',
      price: 12.5,
      register_url: 'https://xah.example/buy?d=free.xah',
    });
  });
});

describe('set_primary_domain', () => {
  it('links XRPL names to My Domains and explains Xahau without an app link', async () => {
    expect(await call('set_primary_domain', { domain: 'alice.xrp' })).toMatchObject({
      chain: 'xrpl',
      manage_url: `${WEB}/mydomains`,
    });
    const x = await call('set_primary_domain', { domain: 'a.xah' });
    expect(x).toMatchObject({ chain: 'xahau', manage_url: null });
    expect(x.instructions).toMatch(/XahauName-compatible wallet/);
  });
});
