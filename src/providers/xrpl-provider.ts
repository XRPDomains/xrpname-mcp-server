/**
 * XRPName on XRPL (.xrp / .xrpl / .xrpfi / .rlusd, plus any TLD the site
 * activates in app.config.json). Backed by the xrpdomains.xyz REST API for name
 * data and an XRPL node for transaction status.
 */
import { TLDS, type ValidDomain } from '../lib/domain-validator.js';
import { loadPricer } from '../lib/pricing.js';
import { mapLimit } from '../lib/async.js';
import { searchUrl, profileUrl, myDomainsUrl } from '../lib/web-fallback-url.js';
import type { XrpDomainsApi } from '../clients/xrpdomains-api.js';
import type { XrplClient } from '../clients/xrpl-client.js';
import type { TxStatusResult } from '../lib/tx-status.js';
import type {
  DomainProfile,
  NameCheck,
  NameProvider,
  OrderStatus,
  OwnedNames,
  PendingOps,
  ProviderLinks,
  ProviderStatus,
} from './types.js';

const PROFILE_CONCURRENCY = 10;

export class XrplNameProvider implements NameProvider {
  readonly id = 'xrpname';
  readonly brand = 'XRPName';
  readonly chain = 'xrpl' as const;
  readonly chainLabel = 'XRPL';
  readonly currency = 'XRP';
  readonly supportsSubnames = true;
  readonly supportsHistory = true;
  readonly links: ProviderLinks;

  /** Static defaults until the site config has been read once. */
  private known: string[] = [...TLDS];

  constructor(
    private readonly api: XrpDomainsApi,
    private readonly xrpl: XrplClient,
    private readonly webBase: string,
  ) {
    const web = { webBase };
    this.links = {
      register: (domain, refcode) => searchUrl(domain, web, refcode),
      profile: (domain) => profileUrl(domain, web),
      manage: () => myDomainsUrl(web),
      lookup: (address) => `${webBase}/lookup?address=${encodeURIComponent(address)}`,
      explorerAccount: (address) => `https://bithomp.com/explorer/${encodeURIComponent(address)}`,
      explorerTx: (hash) => `https://livenet.xrpl.org/transactions/${encodeURIComponent(hash)}`,
    };
  }

  tlds(): readonly string[] {
    return this.known;
  }

  /** Pick up TLDs the site config knows about (active or not - existing names stay resolvable). */
  async refresh(): Promise<void> {
    const table = await this.api.getPricing();
    const fromConfig = Object.keys(table.tlds);
    this.known = [...new Set([...TLDS, ...fromConfig])];
  }

  status(): ProviderStatus {
    return { ready: true, reason: null };
  }

  async checkDomains(names: ValidDomain[]): Promise<NameCheck[]> {
    if (names.length === 0) return [];
    // One batch availability call, then getAddress only for registered names (profile).
    const checks = await this.api.checkDomains(names.map((d) => d.domain));
    const byDomain = new Map(checks.map((c) => [c.domain, c]));
    const registered = names.filter((d) => byDomain.get(d.domain)?.status === 'registered');
    const profiles = new Map<string, Record<string, unknown> | null>();
    await mapLimit(registered, PROFILE_CONCURRENCY, async (d) => {
      const record = await this.api.getAddress(d.domain);
      profiles.set(d.domain, record.profile);
    });

    const { price } = await loadPricer(this.api, { withRlusd: true });

    return names.map((d) => {
      // Only a validated "available" row counts (XRP-03); missing/invalid = unknown.
      const check = byDomain.get(d.domain);
      const status = check?.status ?? 'unknown';
      const available = status === 'available';
      const q = available ? price(d.tld, d.length, d.isSubname) : null;
      return {
        domain: d.domain,
        available,
        stage: status,
        price: q?.net ?? null,
        list_price: q?.gross ?? null,
        discount:
          q && q.discountPct > 0
            ? { pct: q.discountPct, code: q.promo?.code ?? null, valid_until: q.promo?.validUntil ?? null }
            : null,
        owner: check?.owner ?? null,
        token_id: check?.nftokenId ?? null,
        profile: available ? null : (profiles.get(d.domain) ?? null),
        web_url: status === 'registered' ? this.links.profile(d.domain) : this.links.register(d.domain),
        extra: {
          ...(status === 'unknown' ? { note: 'Availability could not be verified right now - try again shortly.' } : {}),
          // Legacy field names kept for existing clients.
          price_xrp: q?.net ?? null,
          price_rlusd: q?.rlusd ?? null,
          nftoken_id: check?.nftokenId ?? null,
        },
      };
    });
  }

  async getProfile(name: ValidDomain, opts: { includeHistory: boolean }): Promise<DomainProfile> {
    const record = await this.api.getAddress(name.domain, opts.includeHistory);
    return {
      exists: !!record.owner,
      owner: record.owner,
      token_id: record.nftokenId,
      profile: record.profile,
      addresses: record.addresses,
      history: opts.includeHistory ? (record.history ?? []) : null,
      extra: { nftoken_id: record.nftokenId },
    };
  }

  getOwnedNames(address: string): Promise<OwnedNames> {
    return this.api.getPortfolioEntries(address);
  }

  getPendingOps(address: string): Promise<PendingOps> {
    return this.api.getPendingDomains(address);
  }

  async getOrderStatus(name: ValidDomain): Promise<OrderStatus | null> {
    const order = await this.api.getOrderByDomain(name.domain);
    if (!order) return null;
    return {
      status: str(order, 'status'),
      payment_tx: str(order, 'payment_tx'),
      offer_id: str(order, 'offer_id'),
      mint_tx: str(order, 'mint_tx'),
      created_at: str(order, 'created_at'),
      raw: order,
    };
  }

  getTxStatus(hash: string): Promise<TxStatusResult> {
    return this.xrpl.getTxStatus(hash);
  }

  isReachable(): Promise<boolean> {
    return this.xrpl.isReachable();
  }

  async close(): Promise<void> {
    await this.xrpl.close();
  }
}

function str(o: Record<string, unknown>, key: string): string | null {
  const v = o[key];
  if (typeof v === 'string' && v) return v;
  if (typeof v === 'number') return String(v);
  return null;
}
