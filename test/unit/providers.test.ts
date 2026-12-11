import { describe, it, expect } from 'vitest';
import { ProviderRegistry } from '../../src/providers/registry.js';
import {
  XahauNameProvider,
  resolveSdkConfig,
  validateDeployment,
  dropsToXah,
  fill,
  type XahauReader,
} from '../../src/providers/xahau-provider.js';
import { loadXahauSettings, type XahauSettings } from '../../src/config.js';
import { toCheckRow } from '../../src/tools/check-domains.js';
import type { NameProvider, NameCheck } from '../../src/providers/types.js';

const ADDR = 'rLhi87eXFZNueP4Kg1jUuHmm7pWZBoT3Yn';

function settings(over: Partial<XahauSettings> = {}): XahauSettings {
  return { ...loadXahauSettings({ XAHAUNAME_NETWORK: 'testnet' }), ...over };
}

/** Minimal fake provider for registry tests. */
function fakeProvider(over: Partial<NameProvider> & Pick<NameProvider, 'chain'>): NameProvider {
  const tlds = over.chain === 'xrpl' ? ['.xrp', '.xrpl', '.xrpfi', '.rlusd'] : ['.xah'];
  const nul = () => null;
  return {
    id: over.chain,
    brand: over.chain === 'xrpl' ? 'XRPName' : 'XahauName',
    chainLabel: over.chain === 'xrpl' ? 'XRPL' : 'Xahau',
    currency: over.chain === 'xrpl' ? 'XRP' : 'XAH',
    supportsSubnames: over.chain === 'xrpl',
    supportsHistory: false,
    links: { register: nul, profile: nul, manage: nul, lookup: nul, explorerAccount: nul, explorerTx: nul },
    tlds: () => tlds,
    status: () => ({ ready: true, reason: null }),
    checkDomains: async () => [],
    getProfile: async () => ({ exists: false, owner: null, token_id: null, profile: null, addresses: null, history: null }),
    getOwnedNames: async () => ({ entries: [], primaryDomain: null, reportedTotal: null, truncated: false }),
    getPendingOps: async () => ({ mint: [], incoming: [], outgoing: [] }),
    getOrderStatus: async () => null,
    getTxStatus: async (h) => ({ tx_hash: h, status: 'not_found', engine_result: null, validated: false, ledger_index: null }),
    isReachable: async () => true,
    close: async () => {},
    ...over,
  } as NameProvider;
}

describe('ProviderRegistry routing', () => {
  const xrpl = fakeProvider({ chain: 'xrpl' });
  const xah = fakeProvider({ chain: 'xahau' });
  const reg = new ProviderRegistry([xrpl, xah]);

  it('routes by TLD and defaults bare names to .xrp', () => {
    expect(reg.route('alice.xah')).toMatchObject({ ok: true, domain: 'alice.xah', tld: '.xah', provider: xah });
    expect(reg.route('Alice')).toMatchObject({ ok: true, domain: 'alice.xrp', provider: xrpl });
    expect(reg.route('foo.xrpl')).toMatchObject({ ok: true, tld: '.xrpl', provider: xrpl });
  });

  it('rejects subnames on providers without subname support', () => {
    expect(reg.route('mail.alice.xah')).toMatchObject({ ok: false });
    expect(reg.route('mail.alice.xrp')).toMatchObject({ ok: true, isSubname: true });
  });

  it('describes TLDs per provider', () => {
    expect(reg.describeTlds()).toBe('.xrp, .xrpl, .xrpfi, .rlusd (XRPName on XRPL); .xah (XahauName on Xahau)');
  });

  it('require() throws TLD_NOT_CONFIGURED for a provider that is not ready', () => {
    const off = fakeProvider({ chain: 'xahau', status: () => ({ ready: false, reason: 'no deployment' }) });
    const r = new ProviderRegistry([xrpl, off]);
    expect(() => r.require('alice.xah')).toThrow(/TLD_NOT_CONFIGURED|not available on this server/);
    expect(r.require('alice.xrp').provider).toBe(xrpl);
  });

  it('fanOut keeps answering when one chain fails or is not configured', async () => {
    const broken = fakeProvider({
      chain: 'xahau',
      getOwnedNames: async () => {
        throw new Error('ws down');
      },
    });
    const r1 = await new ProviderRegistry([xrpl, broken]).fanOut('all', (p) => p.getOwnedNames(ADDR));
    expect(r1.results.map((r) => r.provider.chain)).toEqual(['xrpl']);
    expect(r1.errors).toEqual([{ chain: 'xahau', brand: 'XahauName', error: 'ws down' }]);

    const off = fakeProvider({ chain: 'xahau', status: () => ({ ready: false, reason: 'off' }) });
    const r2 = await new ProviderRegistry([xrpl, off]).fanOut('all', (p) => p.getOwnedNames(ADDR));
    expect(r2.skipped).toEqual([{ chain: 'xahau', brand: 'XahauName', reason: 'off' }]);

    const r3 = await reg.fanOut('xahau', (p) => p.getOwnedNames(ADDR));
    expect(r3.results.map((r) => r.provider.chain)).toEqual(['xahau']);
  });
});

describe('XahauName settings', () => {
  it('mainnet defaults to the published deployment URL', () => {
    const s = loadXahauSettings({});
    expect(s.network).toBe('mainnet');
    expect(s.deploymentUrl).toBe('https://xrpdomains.xyz/xah/mainnet-client.json');
    expect(loadXahauSettings({ XAHAUNAME_DEPLOYMENT_URL: 'none' }).deploymentUrl).toBeNull();
    expect(loadXahauSettings({ XAHAUNAME_NETWORK: 'testnet' }).deploymentUrl).toBeNull();
    expect(resolveSdkConfig(s).state.reason).toMatch(/XAHAUNAME_DEPLOYMENT_URL/);
  });

  it('testnet uses the deployment bundled in the SDK', () => {
    const r = resolveSdkConfig(settings());
    expect(r.state).toEqual({ ready: true, reason: null });
    expect(r.cfg?.wss).toContain('xahau-test');
  });

  it('can be disabled, and reports a bad inline deployment', () => {
    expect(resolveSdkConfig(settings({ enabled: false })).state.reason).toMatch(/disabled/);
    const bad = loadXahauSettings({ XAHAUNAME_DEPLOYMENT: '{oops' });
    expect(bad.deploymentError).toMatch(/XAHAUNAME_DEPLOYMENT/);
    expect(resolveSdkConfig(bad).state.ready).toBe(false);
  });

  it('accepts a full report wrapping clientDeployment and custom TLDs', () => {
    const s = loadXahauSettings({
      XAHAUNAME_DEPLOYMENT: JSON.stringify({ clientDeployment: { treasury: 'rT', namespaceId: 'ab' } }),
      XAHAUNAME_TLDS: 'xah, .hooks',
    });
    expect(s.deployment).toEqual({ treasury: 'rT', namespaceId: 'ab' });
    expect(s.tlds).toEqual(['.xah', '.hooks']);
  });
});

describe('XahauNameProvider (fake SDK client)', () => {
  const quotes: Record<string, unknown> = {
    'free.xah': { status: { stage: 'available', uritokenId: '' }, priceDrops: 12_500_000n, tldEnabled: true, issuancePaused: false },
    'taken.xah': { status: { stage: 'claimed', uritokenId: 'U1', owner: ADDR }, priceDrops: 0n, tldEnabled: true, issuancePaused: false },
    'early.xah': { status: { stage: 'available', uritokenId: '' }, priceDrops: 1n, tldEnabled: false, issuancePaused: false },
  };
  const snapshot = {
    getNames: async ({ cursor }: { cursor?: string }) =>
      cursor
        ? { items: [{ domain: 'b.xah', tokenId: 'T2', uri: '', primary: false }], nextCursor: null }
        : { items: [{ domain: 'a.xah', tokenId: 'T1', uri: '', primary: true, mintedAt: 1700000000 }], nextCursor: 'c1' },
    getName: async () => 'a.xah',
    getProfile: async () => ({
      ledgerHash: 'L',
      tokenId: 'T1',
      uri: 'ipfs://x',
      transferOffer: null,
      profile: { owner: ADDR, primary: true, locked: false, mintedAt: 1700000000, texts: { description: 'hi' } },
    }),
    getRecords: async () => ({ owner: ADDR, texts: { description: 'hi' }, addresses: { '144': { value: ADDR, format: 'address' } }, ledgerHash: 'L' }),
  };
  const fake = {
    connect: async () => {},
    disconnect: async () => {},
    isConnected: () => true,
    read: {
      getQuote: async ({ name }: { name: string }) => quotes[name],
      getOwner: async () => ADDR,
      snapshot: async () => snapshot,
      getDomain: async ({ name }: { name: string }) =>
        name === 'free.xah'
          ? { stage: 'available', uritokenId: '', ledgerHash: 'L' }
          : { stage: 'awaitingClaim', uritokenId: 'U9', ledgerHash: 'L', recipient: ADDR, amountDrops: 5_000_000n },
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

  const p = new XahauNameProvider(
    settings({ registerUrl: 'https://app.example/buy?d={domain}', profileUrl: 'https://app.example/n/{domain}' }),
    () => fake,
  );
  const reg = new ProviderRegistry([p]);
  const name = (d: string) => reg.require(d);

  it('quotes availability and XAH price', async () => {
    const rows = await p.checkDomains([name('free.xah'), name('taken.xah'), name('early.xah')]);
    expect(rows[0]).toMatchObject({
      domain: 'free.xah',
      available: true,
      stage: 'available',
      price: 12.5,
      web_url: 'https://app.example/buy?d=free.xah',
      extra: { price_xah: 12.5, price_drops: '12500000' },
    });
    expect(rows[1]).toMatchObject({ available: false, stage: 'registered', owner: ADDR, token_id: 'U1', price: null });
    expect(rows[2]).toMatchObject({ available: false, price: null });
    expect(rows[2]?.extra?.note).toMatch(/not enabled/);
  });

  it('builds a check_domains row with chain + currency', async () => {
    const d = name('free.xah');
    const [c] = await p.checkDomains([d]);
    expect(toCheckRow(d, c as NameCheck)).toMatchObject({
      domain: 'free.xah',
      chain: 'xahau',
      currency: 'XAH',
      price: 12.5,
      price_xah: 12.5,
      tld: '.xah',
      is_subname: false,
    });
  });

  it('reads a profile from one pinned snapshot', async () => {
    const r = await p.getProfile(name('a.xah'));
    expect(r).toMatchObject({
      exists: true,
      owner: ADDR,
      token_id: 'T1',
      profile: { description: 'hi', is_primary: true, locked: false },
      extra: { token_uri: 'ipfs://x' },
    });
  });

  it('pages through owned names and finds the primary', async () => {
    const r = await p.getOwnedNames(ADDR);
    expect(r.entries.map((e) => e.domain)).toEqual(['a.xah', 'b.xah']);
    expect(r.primaryDomain).toBe('a.xah');
    expect(r.entries[0]).toMatchObject({ nftokenId: 'T1', isPrimary: true, mintedAt: 1700000000 });
  });

  it('maps incoming offers, order lifecycle and tx not-found', async () => {
    const ops = await p.getPendingOps(ADDR);
    expect(ops.incoming).toEqual([{ domain: 'gift.xah', uritoken_id: 'U5', sender: 'rSender', kind: 'transfer', uri: null }]);
    expect(await p.getOrderStatus(name('free.xah'))).toBeNull();
    expect(await p.getOrderStatus(name('taken.xah'))).toMatchObject({
      status: 'awaitingClaim',
      raw: { amount_drops: '5000000', recipient: ADDR },
    });
    const tx = await p.getTxStatus('A'.repeat(64));
    expect(tx.status).toBe('not_found');
  });

  it('fails clearly when not configured', async () => {
    const off = new XahauNameProvider(loadXahauSettings({ XAHAUNAME_DEPLOYMENT_URL: 'none' }), () => fake);
    await expect(off.checkDomains([name('free.xah')])).rejects.toThrow(/not available on this server/);
    expect(await off.isReachable()).toBe(false);
  });
});

describe('helpers', () => {
  it('converts drops to XAH exactly', () => {
    expect(dropsToXah(1n)).toBe(0.000001);
    expect(dropsToXah(12_345_678n)).toBe(12.345678);
  });

  it('fills URL templates with encoded values', () => {
    expect(fill('https://x/{domain}?a={address}', { domain: 'a b.xah', address: 'r1' })).toBe('https://x/a%20b.xah?a=r1');
    expect(fill(null, { domain: 'x' })).toBeNull();
  });
});

describe('XahauName deployment from URL', () => {
  const H = (c: string) => c.repeat(64);
  const DEP = {
    expectedNetworkId: 21337,
    treasury: 'rBSL7ebFGUt6yEMfJjCfu51xKKgR74cnRC',
    namespaceId: H('A'),
    hookHashes: { issuance: H('B'), claim: H('C') },
  };

  it('validates network, addresses and hashes', () => {
    expect(validateDeployment(DEP, 'mainnet')).toEqual(DEP);
    expect(validateDeployment({ clientDeployment: DEP }, 'mainnet')).toEqual(DEP);
    expect(() => validateDeployment(DEP, 'testnet')).toThrow(/does not match testnet/);
    expect(() => validateDeployment({ ...DEP, treasury: 'nope' }, 'mainnet')).toThrow(/treasury/);
    expect(() => validateDeployment({ ...DEP, hookHashes: { claim: 'zz' } }, 'mainnet')).toThrow(/claim/);
    expect(() => validateDeployment([], 'mainnet')).toThrow(/object/);
  });

  it('becomes ready after refresh() loads the deployment', async () => {
    const urls: string[] = [];
    const p = new XahauNameProvider(loadXahauSettings({}), undefined, async (u) => {
      urls.push(u);
      return DEP;
    });
    expect(p.status()).toMatchObject({ ready: false });
    expect(p.status().reason).toMatch(/not been loaded yet/);
    await p.refresh();
    expect(urls).toEqual(['https://xrpdomains.xyz/xah/mainnet-client.json']);
    expect(p.status()).toEqual({ ready: true, reason: null });
    await p.refresh(); // loaded once, never refetched
    expect(urls).toHaveLength(1);
  });

  it('reports a failed fetch and throttles retries', async () => {
    let calls = 0;
    const p = new XahauNameProvider(loadXahauSettings({}), undefined, async () => {
      calls++;
      throw new Error('HTTP 404');
    });
    await p.refresh();
    await p.refresh();
    expect(calls).toBe(1);
    expect(p.status().reason).toMatch(/HTTP 404.*will retry/);
  });

  it('a pinned file/inline deployment wins over the URL', () => {
    const s = loadXahauSettings({ XAHAUNAME_DEPLOYMENT: JSON.stringify(DEP) });
    expect(s.deploymentUrl).toBeNull();
    expect(resolveSdkConfig(s).state.ready).toBe(true);
  });
});
