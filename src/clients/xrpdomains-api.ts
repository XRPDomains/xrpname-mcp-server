/**
 * Wrapper around the public xrpdomains.xyz REST API — pure consumer (§10).
 * Endpoints consumed: getAddress, checkDomains, getAllNames, getPendingDomains,
 * getOrderbyDomain, and AIRecommend (paths in src/lib/api-endpoints.ts).
 */
import { McpToolError } from '../lib/errors.js';
import { ApiEndpoints, type EndpointSet } from '../lib/api-endpoints.js';
import { normalizePortfolioPage, type PortfolioEntry } from '../lib/portfolio.js';
import { parsePricing, readByPath, snapshotPricing, type PricingTable } from '../lib/pricing-source.js';
import { parseCreateOrderResponse, type CreateOrderResult } from '../lib/create-order.js';
import { fetchWithTimeout } from '../lib/http.js';
import type { Cache } from './cache.js';

const TIMEOUT_MS = 15_000;
/** createOrder mints on-chain (mint + offer + validation) — needs a longer window. */
const CREATE_ORDER_TIMEOUT_MS = 90_000;
const PORTFOLIO_PAGE_SIZE = 50;
/** Safety cap on portfolio pagination (50/page × 20 = 1000 domains). */
const MAX_PORTFOLIO_PAGES = 20;

export interface DomainRecord {
  owner: string | null;
  nftokenId: string | null;
  profile: Record<string, unknown> | null;
  addresses: unknown[] | null;
  /** On-chain ownership timeline — present only when requested via include=history. */
  history: unknown[] | null;
  raw: Record<string, unknown>;
}

/** Availability of one name. `unknown` = the backend gave no valid answer for it. */
export type Availability = 'registered' | 'available' | 'unknown';

export interface DomainCheck {
  domain: string;
  status: Availability;
  owner: string | null;
  nftokenId: string | null;
}

/**
 * Validate a checkDomains response against the names that were asked for
 * (XRP-03). Only a well-formed row for the exact requested (normalised) domain
 * with status "registered" or "available" counts. Rows for other domains are
 * ignored; missing names, malformed rows, unrecognised statuses and duplicate
 * rows that disagree all yield `unknown`. Order follows `requested` (deduped).
 */
export function parseCheckDomains(
  json: unknown,
  requested: string[],
): { checks: DomainCheck[]; complete: boolean } {
  const want = [...new Set(requested.map((d) => d.trim().toLowerCase()))];
  const wanted = new Set(want);
  const data = json && typeof json === 'object' ? (json as { data?: unknown }).data : undefined;
  const rows = Array.isArray(data) ? data : [];
  const seen = new Map<string, DomainCheck | 'conflict'>();
  for (const r of rows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const o = r as Record<string, unknown>;
    const domain = typeof o.domain === 'string' ? o.domain.trim().toLowerCase() : '';
    if (!wanted.has(domain)) continue;
    const status = o.status === 'registered' || o.status === 'available' ? o.status : null;
    if (!status) {
      seen.set(domain, 'conflict');
      continue;
    }
    const row: DomainCheck = {
      domain,
      status,
      owner: typeof o.owner === 'string' && o.owner ? o.owner : null,
      nftokenId: typeof o.nftoken_id === 'string' && o.nftoken_id ? o.nftoken_id : null,
    };
    const prev = seen.get(domain);
    if (prev === undefined) seen.set(domain, row);
    else if (prev === 'conflict' || prev.status !== row.status) seen.set(domain, 'conflict');
  }
  const checks = want.map((domain): DomainCheck => {
    const v = seen.get(domain);
    return v && v !== 'conflict' ? v : { domain, status: 'unknown', owner: null, nftokenId: null };
  });
  return { checks, complete: checks.every((c) => c.status !== 'unknown') };
}

export class XrpDomainsApi {
  constructor(
    private readonly base: string,
    private readonly cache: Cache,
    /** Path registry — defaults to the active version (src/lib/api-endpoints.ts).
     *  Injectable so v2 / tests can supply a different scheme without code edits. */
    private readonly endpoints: EndpointSet = ApiEndpoints,
  ) {}

  private async fetchJson(path: string): Promise<unknown> {
    try {
      const res = await fetchWithTimeout(this.base + path, {}, TIMEOUT_MS);
      if (res.status >= 500) {
        throw new McpToolError(
          'BACKEND_UNAVAILABLE',
          'XRPName is temporarily unavailable. Please try again in a minute.',
        );
      }
      if (!res.ok) {
        throw new McpToolError('BACKEND_UNAVAILABLE', `Backend returned HTTP ${res.status}`);
      }
      return await res.json();
    } catch (err) {
      if (err instanceof McpToolError) throw err;
      throw new McpToolError(
        'BACKEND_UNAVAILABLE',
        'Could not reach xrpdomains.xyz backend (network error or timeout).',
      );
    }
  }

  private async postJson(path: string, body: unknown, timeoutMs = TIMEOUT_MS): Promise<unknown> {
    try {
      const res = await fetchWithTimeout(
        this.base + path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        timeoutMs,
      );
      if (res.status >= 500) {
        throw new McpToolError('BACKEND_UNAVAILABLE', 'XRPName is temporarily unavailable.');
      }
      if (!res.ok) throw new McpToolError('BACKEND_UNAVAILABLE', `Backend returned HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (err instanceof McpToolError) throw err;
      throw new McpToolError('BACKEND_UNAVAILABLE', 'Could not reach xrpdomains.xyz backend.');
    }
  }

  /** AI-recommended domain names for a keyword/theme. Returns raw suggestion rows. */
  async recommendDomains(
    query: string,
    limit: number,
    tlds: string[],
  ): Promise<Array<{ name: string; tld: string; category: string | null }>> {
    const json = (await this.postJson(this.endpoints.aiRecommend(), { query, limit, tlds })) as {
      data?: unknown;
    };
    const rows = Array.isArray(json?.data) ? json.data : [];
    const out: Array<{ name: string; tld: string; category: string | null }> = [];
    for (const r of rows) {
      const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
      const name = pickString(o, ['Domain', 'domain', 'name']);
      const tldRaw = pickString(o, ['Tld', 'tld', 'TLD']);
      if (!name || !tldRaw) continue;
      out.push({
        name,
        tld: tldRaw.startsWith('.') ? tldRaw : `.${tldRaw}`,
        category: pickString(o, ['Category', 'category']),
      });
    }
    return out;
  }

  /** Backend order state for a domain (null when no order on file). Cached 10s. */
  async getOrderByDomain(domain: string): Promise<Record<string, unknown> | null> {
    const key = `mcp:getOrderByDomain:${domain}`;
    const cached = await this.cache.get<Record<string, unknown> | null>(key);
    if (cached !== null) return cached;

    const json = (await this.fetchJson(this.endpoints.getOrderByDomain(domain))) as { data?: unknown };
    const data = json?.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : null;
    await this.cache.set(key, data, 10);
    return data;
  }

  /** Resolve domain → owner + nftoken_id + profile (+ history). Cached 60s (§12.2). */
  async getAddress(domain: string, includeHistory = false): Promise<DomainRecord> {
    const key = includeHistory ? `mcp:getAddress:${domain}:history` : `mcp:getAddress:${domain}`;
    const cached = await this.cache.get<DomainRecord>(key);
    if (cached) return cached;

    const json = (await this.fetchJson(this.endpoints.getAddress(domain, includeHistory))) as {
      data?: Record<string, unknown>;
    };

    const d = json?.data ?? {};
    const record: DomainRecord = {
      owner: pickString(d, ['owner', 'Owner', 'address']),
      nftokenId: pickString(d, ['nftoken_id', 'nftokenId', 'NFTokenID', 'nftid']),
      profile:
        (d.profile as Record<string, unknown> | undefined) ??
        (d.profile_info as Record<string, unknown> | undefined) ??
        extractProfile(d),
      addresses: (d.addresses as unknown[] | undefined) ?? null,
      history: Array.isArray(d.history) ? d.history : null,
      raw: d,
    };

    await this.cache.set(key, record, 60);
    return record;
  }

  /**
   * v2 (E26): batch availability check. One call returns status per domain.
   * Validated by parseCheckDomains (XRP-03): one row per requested name, in
   * request order, `unknown` when the backend gave no valid answer. Complete
   * answers are cached 60s keyed by the sorted domain set; incomplete ones never.
   * `fresh: true` skips the cache read (XRP-02: payment-path re-checks).
   */
  async checkDomains(domains: string[], opts: { fresh?: boolean } = {}): Promise<DomainCheck[]> {
    const want = [...new Set(domains.map((d) => d.trim().toLowerCase()))];
    if (want.length === 0) return [];
    const key = checkDomainsKey(want);
    if (!opts.fresh) {
      const cached = await this.cache.get<DomainCheck[]>(key);
      if (cached) return cached;
    }

    const json = await this.fetchJson(this.endpoints.checkDomains(want));
    const { checks, complete } = parseCheckDomains(json, want);
    if (complete) await this.cache.set(key, checks, 60);
    else await this.cache.del(key);
    return checks;
  }

  /** Drop cached availability/profile data for a name (e.g. after a mint). */
  async invalidateDomain(domain: string): Promise<void> {
    const d = domain.trim().toLowerCase();
    await this.cache.del(checkDomainsKey([d]), `mcp:getAddress:${d}`, `mcp:getAddress:${d}:history`);
  }

  /**
   * Domains owned by an address (portfolio). Normalises both backend response
   * shapes (flat strings | rich paginated objects) and follows pagination up to
   * a safety cap. Cached 30s (§12.2).
   */
  async getPortfolioEntries(address: string): Promise<{
    entries: PortfolioEntry[];
    reportedTotal: number | null;
    primaryDomain: string | null;
    truncated: boolean;
  }> {
    const key = `mcp:getAllNames:${address}:all`;
    type Result = { entries: PortfolioEntry[]; reportedTotal: number | null; primaryDomain: string | null; truncated: boolean };
    const cached = await this.cache.get<Result>(key);
    if (cached) return cached;

    const first = normalizePortfolioPage(
      await this.fetchJson(this.endpoints.getAllNames(address, 1, PORTFOLIO_PAGE_SIZE)),
    );
    let entries = first.entries;
    let truncated = false;

    // Paginate robustly: continue while the backend says there's more (has_next)
    // OR the page came back full (so there may be more). Stop on a short/empty
    // page. The `total` field is unreliable across backend variants, so we don't
    // trust it for page math.
    let page = 1;
    let more = first.hasNext || first.entries.length >= PORTFOLIO_PAGE_SIZE;
    while (more) {
      if (page >= MAX_PORTFOLIO_PAGES) {
        truncated = true;
        break;
      }
      page += 1;
      const next = normalizePortfolioPage(
        await this.fetchJson(this.endpoints.getAllNames(address, page, PORTFOLIO_PAGE_SIZE)),
      );
      if (next.entries.length === 0) break;
      entries = entries.concat(next.entries);
      more = next.hasNext || next.entries.length >= PORTFOLIO_PAGE_SIZE;
    }

    const result: Result = {
      entries,
      reportedTotal: first.total,
      primaryDomain: first.primaryDomain,
      truncated,
    };
    await this.cache.set(key, result, 30);
    return result;
  }

  /**
   * v2 (E25): pending domain operations for a wallet in one atomic snapshot —
   * paid-but-unminted, incoming offers, outgoing offers. Cached 10s (§12.2).
   * Replaces the legacy getOfferByDestination + getOfferByOwner pair.
   */
  async getPendingDomains(owner: string): Promise<{
    mint: unknown[];
    incoming: unknown[];
    outgoing: unknown[];
  }> {
    const key = `mcp:getPendingDomains:${owner}`;
    const cached = await this.cache.get<{ mint: unknown[]; incoming: unknown[]; outgoing: unknown[] }>(key);
    if (cached) return cached;

    const json = (await this.fetchJson(this.endpoints.getPendingDomains(owner))) as {
      data?: { mint?: unknown; incoming?: unknown; outgoing?: unknown };
    };
    const d = json?.data ?? {};
    const result = {
      mint: Array.isArray(d.mint) ? d.mint : [],
      incoming: Array.isArray(d.incoming) ? d.incoming : [],
      outgoing: Array.isArray(d.outgoing) ? d.outgoing : [],
    };
    await this.cache.set(key, result, 10);
    return result;
  }

  /**
   * Canonical pricing from the site config (`/config/app.config.json`, `pricing`
   * block). Cached 10 min. Never fails: on any fetch/parse error it returns the
   * bundled snapshot (`source: 'snapshot'`, cached 60s so the live table is
   * retried soon).
   */
  async getPricing(): Promise<PricingTable> {
    const key = 'mcp:pricing';
    const cached = await this.cache.get<PricingTable>(key);
    if (cached) return cached;
    let table: PricingTable | null = null;
    try {
      table = parsePricing(await this.fetchJson(this.endpoints.pricingJson()), 'live');
    } catch {
      table = null;
    }
    if (table) {
      await this.cache.set(key, table, 600);
      return table;
    }
    const snap = snapshotPricing();
    await this.cache.set(key, snap, 60);
    return snap;
  }

  /**
   * Live XRP/USD rate from the pricing table's `rate_sources` (tried in order),
   * for RLUSD-denominated pricing. Cached per `rate_cache_ttl_sec`. Null if no
   * source responds.
   */
  async getXrpUsdRate(table: PricingTable): Promise<number | null> {
    const key = 'mcp:xrpusd';
    const cached = await this.cache.get<number>(key);
    if (cached) return cached;
    for (const src of table.rateSources) {
      try {
        const res = await fetchWithTimeout(src.endpoint, {}, src.timeoutMs);
        if (!res.ok) continue;
        const rate = readByPath(await res.json(), src.jsonPath);
        if (rate) {
          await this.cache.set(key, rate, table.rateCacheTtlSec);
          return rate;
        }
      } catch {
        /* try next source */
      }
    }
    return null;
  }

  /**
   * Register a domain after an on-chain Payment (x402 flow) — same backend call
   * the v3 web app uses. `body` is built by buildCreateOrderPayload(). Not
   * cached (write path). Backend re-verifies the Payment on XRPL.
   */
  async createOrder(body: Record<string, unknown>): Promise<CreateOrderResult> {
    // Minting on the backend (NFTokenMint + NFTokenCreateOffer + validation) can
    // take well over the default 15s. Use a longer timeout so the offer_id +
    // accept template make it back to the agent (else it can't sign AcceptOffer).
    const json = await this.postJson(this.endpoints.createOrder(), body, CREATE_ORDER_TIMEOUT_MS);
    return parseCreateOrderResponse(json);
  }

  /**
   * Post-mint admin notification (Telegram) — same GET the v3 web fires after a
   * mint. Fire-and-forget: never awaited on the hot path, errors swallowed.
   * `priceLabel` is e.g. "60 $XRP".
   */
  notifyRegistration(domain: string, priceLabel: string, adapter = 'x402'): void {
    const path = this.endpoints.add2Queue(domain, priceLabel, adapter);
    void fetchWithTimeout(this.base + path, {}, 5_000).catch(() => {});
  }
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v) return v;
  }
  return null;
}

/** Backend may inline profile fields on data — collect known ones. */
const PROFILE_KEYS = [
  'fullname',
  'description',
  'avatar',
  'cover',
  'twitter',
  'facebook',
  'telegram',
  'discord',
  'github',
  'website',
  'email',
  'location',
];

function extractProfile(d: Record<string, unknown>): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const k of PROFILE_KEYS) {
    if (typeof d[k] === 'string' && d[k]) out[k] = d[k];
  }
  return Object.keys(out).length ? out : null;
}

/** Cache key for a batch availability check (sorted, so order does not matter). */
function checkDomainsKey(domains: string[]): string {
  return `mcp:checkDomains:${[...domains].sort().join(',')}`;
}
