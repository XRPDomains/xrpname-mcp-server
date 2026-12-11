/**
 * API endpoint registry — SINGLE SOURCE OF TRUTH for every xrpdomains.xyz
 * REST path the server consumes (§10, pure consumer).
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The backend path scheme will change in v2 (different prefix and/or different
 * route names / query params). When that happens, edit ONLY this file. The API
 * client, caching, tools and tests call these builders by name, so swapping the
 * underlying paths here never touches running logic.
 *
 * HOW TO MIGRATE TO v2 (later)
 * ----------------------------
 *  1. Add a `v2` entry to ENDPOINT_SETS below with the new prefix / builders.
 *  2. Flip ACTIVE_API_VERSION (or wire it to an env var if you want per-deploy
 *     control) — nothing else changes.
 *  3. Keep `v1` around until every client is migrated, then delete it.
 *
 * Each builder returns the path + querystring RELATIVE to config.apiBase.
 * URL-encoding lives here so it is done in exactly one place.
 */

export type ApiVersion = 'v1' | 'v2';

/** Logical operations the client needs — stable names, version-independent. */
export interface EndpointSet {
  /** Prefix shared by all routes in this version (kept separate so a v2 prefix
   *  change is a one-line edit). */
  readonly prefix: string;
  /** domain → owner + nftoken_id + profile. `includeHistory` adds on-chain ownership timeline. */
  getAddress(domain: string, includeHistory?: boolean): string;
  /** v2 (E26): batch availability check — `domain=A,B,C` → status per domain. */
  checkDomains(domains: string[]): string;
  /** address → domains owned by the wallet (portfolio). `page`/`limit` → enriched paginated shape. */
  getAllNames(address: string, page?: number, limit?: number): string;
  /** v2 (E25): owner → mint + incoming + outgoing pending in one atomic snapshot. */
  getPendingDomains(owner: string): string;
  /** Backend order state for a domain (register-flow follow-up). */
  getOrderByDomain(domain: string): string;
  /** AI name recommendations (POST). Path only — body carries query/limit/tlds. */
  aiRecommend(): string;
  /** Site config whose `pricing` block is the canonical price table (per-TLD tiers + discounts). */
  pricingJson(): string;
  /** Register a domain after an on-chain Payment (x402 flow). POST — body in create-order.ts. */
  createOrder(): string;
  /** Post-mint admin notification (Telegram). Fire-and-forget GET. */
  add2Queue(domain: string, priceLabel: string, adapter: string): string;
}

const enc = encodeURIComponent;

/**
 * v1 — current production scheme on xrpdomains.xyz.
 * Verified against v3/js/v3-nft-tx.js + specs/XRPDomains-API-Audit.md.
 */
const v1Prefix = '/api/xrplnft';
const v1: EndpointSet = {
  prefix: v1Prefix,
  getAddress: (domain, includeHistory) =>
    `${v1Prefix}/getAddress?domain=${enc(domain)}${includeHistory ? '&include=history' : ''}`,
  checkDomains: (domains) => `${v1Prefix}/checkDomains?domain=${enc(domains.join(','))}`,
  getAllNames: (address, page, limit) =>
    `${v1Prefix}/getAllNames?address=${enc(address)}` +
    `${limit ? `&limit=${limit}` : ''}${page ? `&page=${page}` : ''}`,
  getPendingDomains: (owner) => `${v1Prefix}/getPendingDomains?owner=${enc(owner)}`,
  getOrderByDomain: (domain) => `${v1Prefix}/getOrderbyDomain?domain=${enc(domain)}`,
  aiRecommend: () => `/api/domains/AIRecommend`,
  pricingJson: () => `/config/app.config.json`,
  createOrder: () => `${v1Prefix}/createOrder`,
  add2Queue: (domain, priceLabel, adapter) =>
    `/api/domains/add2Queue?domain=${enc(domain)}&price=${enc(priceLabel)}&chain=XRPL&adapter=${enc(adapter)}`,
};

/**
 * Registry of every known scheme. Add `v2` here when the backend changes.
 * Example skeleton (uncomment + adjust when v2 lands):
 *
 *   const v2Prefix = '/api/v2/names';
 *   const v2: EndpointSet = {
 *     prefix: v2Prefix,
 *     getAddress: (domain) => `${v2Prefix}/resolve?name=${enc(domain)}`,
 *     ...
 *   };
 */
const ENDPOINT_SETS: Partial<Record<ApiVersion, EndpointSet>> = {
  v1,
  // v2,
};

/** Which scheme the server uses right now. Bump this to switch versions. */
export const ACTIVE_API_VERSION: ApiVersion = 'v1';

/**
 * Resolve the endpoint set for a version (defaults to the active one).
 * Throws if a requested version isn't registered, so a bad switch fails loudly
 * at startup rather than silently hitting wrong paths.
 */
export function getEndpoints(version: ApiVersion = ACTIVE_API_VERSION): EndpointSet {
  const set = ENDPOINT_SETS[version];
  if (!set) {
    throw new Error(`No API endpoint set registered for version "${version}"`);
  }
  return set;
}

/** The active endpoint set, ready to use directly. */
export const ApiEndpoints: EndpointSet = getEndpoints();
