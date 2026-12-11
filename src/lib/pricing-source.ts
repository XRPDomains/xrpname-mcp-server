/**
 * pricing-source.ts - consume the canonical pricing published by the site in
 * `xrpdomains.xyz/config/app.config.json` (`pricing` block) so the MCP never
 * drifts from the website.
 *
 * The table gives, per TLD, the XRP price for each length tier, an optional
 * per-TLD discount, and a site-wide `global_discount` (%, optional expiry).
 * RLUSD prices are derived by converting the XRP price with a live XRP/USD rate
 * (RLUSD is pegged 1:1 to USD) fetched from the table's `rate_sources`.
 *
 * When the live config cannot be fetched, the bundled snapshot
 * (`pricing-snapshot.ts`) is used instead - never hardcoded multipliers.
 */
import { PRICING_SNAPSHOT } from './pricing-snapshot.js';

export interface RateSource {
  name: string;
  endpoint: string;
  jsonPath: string; // dot/array path into the response, e.g. "ripple.usd" | "last" | "6"
  timeoutMs: number;
}

export interface GlobalDiscount {
  active: boolean;
  pct: number;
  code: string | null;
  validUntil: string | null;
}

export interface PricingTable {
  tiers: Record<string, { minLength: number; maxLength: number | null }>;
  tlds: Record<string, { active: boolean; pricesXrp: Record<string, number>; discountPct: number }>;
  subnameXrp: number;
  globalDiscount: GlobalDiscount | null;
  /** Whether the site currently accepts / shows RLUSD prices. */
  rlusdActive: boolean;
  rateSources: RateSource[];
  rateCacheTtlSec: number;
  /** 'live' when fetched from the site, 'snapshot' when from the bundled copy. */
  source: 'live' | 'snapshot';
}

/** Price breakdown for one name. All amounts in XRP. */
export interface PriceQuote {
  /** Tier price before any discount (createOrder `price`). */
  gross: number;
  /** Final amount to pay (createOrder `amount`). */
  net: number;
  /** Combined discount actually applied, in % (0 when none). */
  discountPct: number;
  /** Active promotion, if any. */
  promo: { pct: number; code: string | null; validUntil: string | null } | null;
}

/**
 * Parse pricing into a typed table. Accepts the full app.config.json (pricing
 * nested under `pricing`) or a bare pricing object (legacy /v3/data/pricing.json).
 * Returns null if unusable.
 */
export function parsePricing(json: unknown, source: PricingTable['source'] = 'live'): PricingTable | null {
  const root = json as Record<string, unknown> | undefined;
  if (!root || typeof root !== 'object') return null;
  const j = (root.pricing && typeof root.pricing === 'object' ? root.pricing : root) as Record<string, unknown>;
  if (!j.tlds || !j.tiers) return null;

  const tiers: PricingTable['tiers'] = {};
  for (const [k, v] of Object.entries(j.tiers as Record<string, Record<string, unknown>>)) {
    tiers[k] = {
      minLength: Number(v.min_length),
      maxLength: v.max_length == null ? null : Number(v.max_length),
    };
  }

  const tlds: PricingTable['tlds'] = {};
  for (const [k, v] of Object.entries(j.tlds as Record<string, Record<string, unknown>>)) {
    const prices: Record<string, number> = {};
    for (const [tier, p] of Object.entries((v.prices_xrp ?? {}) as Record<string, unknown>)) {
      prices[tier] = Number(p);
    }
    const key = k.startsWith('.') ? k.toLowerCase() : `.${k.toLowerCase()}`;
    tlds[key] = {
      active: v.active !== false,
      pricesXrp: prices,
      discountPct: Number(v.discount_pct ?? 0),
    };
  }

  const gd = j.global_discount as Record<string, unknown> | undefined;
  const rs = Array.isArray(j.rate_sources) ? (j.rate_sources as Record<string, unknown>[]) : [];
  const cur = (j.currencies ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const rlusd = cur.RLUSD;

  return {
    tiers,
    tlds,
    subnameXrp: Number(j.subname_xrp ?? 1),
    globalDiscount: gd
      ? {
          active: gd.active !== false,
          pct: Number(gd.pct ?? 0),
          code: typeof gd.code === 'string' && gd.code ? gd.code : null,
          validUntil: typeof gd.valid_until === 'string' && gd.valid_until ? gd.valid_until : null,
        }
      : null,
    // Legacy pricing.json had no currencies block: keep RLUSD on, as before.
    rlusdActive: rlusd ? rlusd.active !== false : true,
    rateSources: rs.map((r) => ({
      name: String(r.name ?? ''),
      endpoint: String(r.endpoint ?? ''),
      jsonPath: String(r.json_path ?? ''),
      timeoutMs: Number(r.timeout_ms ?? 2000),
    })),
    rateCacheTtlSec: Number(j.rate_cache_ttl_sec ?? 60),
    source,
  };
}

/** The bundled snapshot as a table (always valid). */
export function snapshotPricing(): PricingTable {
  const t = parsePricing(PRICING_SNAPSHOT, 'snapshot');
  if (!t) throw new Error('pricing-snapshot.ts is not a valid pricing block');
  return t;
}

/** Active TLDs (with leading dot) in a table. */
export function activeTlds(table: PricingTable): string[] {
  return Object.entries(table.tlds)
    .filter(([, t]) => t.active)
    .map(([k]) => k);
}

/** Which tier a domain length falls into. */
function tierKey(table: PricingTable, length: number): string | null {
  for (const [key, t] of Object.entries(table.tiers)) {
    if (length >= t.minLength && (t.maxLength == null || length <= t.maxLength)) return key;
  }
  return null;
}

/** The global promotion if active and not expired at `now`. */
export function activePromo(table: PricingTable, now: Date = new Date()): GlobalDiscount | null {
  const g = table.globalDiscount;
  if (!g || !g.active || !(g.pct > 0)) return null;
  if (g.validUntil && new Date(g.validUntil) < now) return null;
  return g;
}

/**
 * Full price quote: tier price x (1 - per-TLD discount) x (1 - global discount,
 * when active and not expired). Subnames are a flat fee with no discount.
 * Returns null if the TLD/tier is unknown or inactive.
 */
export function quotePrice(
  table: PricingTable,
  tld: string,
  length: number,
  isSubname: boolean,
  now: Date = new Date(),
): PriceQuote | null {
  if (isSubname) return { gross: table.subnameXrp, net: table.subnameXrp, discountPct: 0, promo: null };
  const t = table.tlds[tld];
  if (!t || !t.active) return null;
  const key = tierKey(table, length);
  if (!key) return null;
  const gross = t.pricesXrp[key];
  if (gross == null || !Number.isFinite(gross)) return null;

  let net = gross * (1 - (t.discountPct || 0) / 100);
  const promo = activePromo(table, now);
  if (promo) net = net * (1 - promo.pct / 100);
  const discountPct = gross > 0 ? round6((1 - net / gross) * 100) : 0;
  return {
    gross: round6(gross),
    net: round6(net),
    discountPct,
    promo: promo ? { pct: promo.pct, code: promo.code, validUntil: promo.validUntil } : null,
  };
}

/** Final XRP price, or null if unknown. */
export function priceXrpFromTable(
  table: PricingTable,
  tld: string,
  length: number,
  isSubname: boolean,
  now: Date = new Date(),
): number | null {
  return quotePrice(table, tld, length, isSubname, now)?.net ?? null;
}

/**
 * Both the pre-discount tier price (`gross` -> createOrder `price`) and the final
 * amount to pay (`net` -> createOrder `amount`). Returns nulls if unknown.
 */
export function priceBreakdownXrp(
  table: PricingTable,
  tld: string,
  length: number,
  isSubname: boolean,
  now: Date = new Date(),
): { gross: number | null; net: number | null } {
  const q = quotePrice(table, tld, length, isSubname, now);
  return { gross: q?.gross ?? null, net: q?.net ?? null };
}

/** RLUSD price ~= XRP price x XRP/USD rate (RLUSD is USD-pegged). 2 decimals. */
export function priceRlusd(priceXrpValue: number, xrpUsdRate: number): number {
  return Math.round(priceXrpValue * xrpUsdRate * 100) / 100;
}

/** Read a value out of a rate-source response by its json_path (e.g. "ripple.usd", "6"). */
export function readByPath(obj: unknown, path: string): number | null {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur == null) return null;
    if (Array.isArray(cur)) cur = cur[Number(part)];
    else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)[part];
    else return null;
  }
  const n = Number(cur);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
