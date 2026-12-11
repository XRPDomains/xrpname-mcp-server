/**
 * pricing.ts - one place that prices XRPL names for every tool and the x402
 * adapter, so check_domains, register_domain, recommend_domain and x402 always
 * quote the same amount.
 *
 * Source: live `pricing` block of xrpdomains.xyz/config/app.config.json, or the
 * bundled snapshot when the site is unreachable (see XrpDomainsApi.getPricing).
 * RLUSD is shown only while the site marks RLUSD active.
 */
import type { XrpDomainsApi } from '../clients/xrpdomains-api.js';
import { quotePrice, priceRlusd, type PriceQuote, type PricingTable } from './pricing-source.js';

export interface NamePrice extends PriceQuote {
  /** USD-pegged RLUSD equivalent of `net`, or null when RLUSD is off / no rate. */
  rlusd: number | null;
}

export type Pricer = (tld: string, length: number, isSubname: boolean) => NamePrice | null;

/**
 * Load pricing once for a batch of names. `withRlusd` also fetches the XRP/USD
 * rate (skipped when the site has RLUSD disabled).
 */
export async function loadPricer(
  api: Pick<XrpDomainsApi, 'getPricing' | 'getXrpUsdRate'>,
  opts: { withRlusd?: boolean; now?: Date } = {},
): Promise<{ table: PricingTable; price: Pricer }> {
  const table = await api.getPricing();
  const rate = opts.withRlusd && table.rlusdActive ? await api.getXrpUsdRate(table).catch(() => null) : null;
  const price: Pricer = (tld, length, isSubname) => {
    const q = quotePrice(table, tld, length, isSubname, opts.now);
    if (!q) return null;
    return { ...q, rlusd: rate ? priceRlusd(q.net, rate) : null };
  };
  return { table, price };
}
