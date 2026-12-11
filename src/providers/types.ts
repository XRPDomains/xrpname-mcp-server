/**
 * Name-provider abstraction (ADR 0001).
 *
 * A provider owns one naming system on one chain (XRPName on XRPL, XahauName on
 * Xahau, ...). Tools never talk to a backend/SDK directly: they parse the name,
 * ask the ProviderRegistry which provider serves its TLD, and call the methods
 * below. Address-based tools (portfolio, resolve, pending) fan out to every
 * provider and merge the results.
 *
 * Adding a TLD:
 *   - same naming system (e.g. a new XRPName TLD): no code - activate it in
 *     app.config.json (XRPL) or XAHAUNAME_TLDS (Xahau);
 *   - new naming system / chain: implement NameProvider and register it in
 *     providers/index.ts. No tool changes.
 */
import type { ValidDomain } from '../lib/domain-validator.js';
import type { TxStatusResult } from '../lib/tx-status.js';
import type { PortfolioEntry } from '../lib/portfolio.js';

export type ChainId = 'xrpl' | 'xahau';

export interface ProviderStatus {
  /** True when the provider can serve requests now. */
  ready: boolean;
  /** Why it is not ready (missing config, disabled, ...). */
  reason: string | null;
}

/** Discount applied to a quoted price. */
export interface PriceDiscount {
  pct: number;
  code: string | null;
  valid_until: string | null;
}

/** One check_domains row, chain-neutral. `extra` carries chain-specific legacy fields. */
export interface NameCheck {
  domain: string;
  available: boolean;
  /** Lifecycle stage: 'available' | 'registered' | provider-specific (e.g. 'pending', 'awaitingClaim'). */
  stage: string;
  /** Final price in `currency` (null when not purchasable or unknown). */
  price: number | null;
  /** Price before discounts, when known. */
  list_price: number | null;
  discount: PriceDiscount | null;
  owner: string | null;
  token_id: string | null;
  profile: Record<string, unknown> | null;
  /** Where the user continues in a browser (register or profile page), if any. */
  web_url: string | null;
  extra?: Record<string, unknown>;
}

export interface DomainProfile {
  exists: boolean;
  owner: string | null;
  token_id: string | null;
  profile: Record<string, unknown> | null;
  addresses: unknown;
  /** Raw ownership history (provider format) - only when requested and supported. */
  history: unknown[] | null;
  extra?: Record<string, unknown>;
}

export interface OwnedNames {
  entries: PortfolioEntry[];
  primaryDomain: string | null;
  reportedTotal: number | null;
  truncated: boolean;
}

/** Raw pending operations; mapped to the stable tool shape by get_pending_offers. */
export interface PendingOps {
  mint: unknown[];
  incoming: unknown[];
  outgoing: unknown[];
}

export interface OrderStatus {
  status: string | null;
  payment_tx: string | null;
  offer_id: string | null;
  mint_tx: string | null;
  created_at: string | null;
  raw: Record<string, unknown>;
}

export interface ProviderLinks {
  /** Registration page for a name (refcode optional). */
  register(domain: string, refcode?: string | null): string | null;
  profile(domain: string): string | null;
  /** "My domains" / management page. */
  manage(): string | null;
  /** Reverse-lookup page for an address. */
  lookup(address: string): string | null;
  /** Block explorer pages. */
  explorerAccount(address: string): string | null;
  explorerTx(hash: string): string | null;
}

export interface NameProvider {
  /** Stable id, e.g. 'xrpname', 'xahauname'. */
  readonly id: string;
  /** Product name shown to users, e.g. 'XRPName'. */
  readonly brand: string;
  readonly chain: ChainId;
  /** Human chain name, e.g. 'XRPL'. */
  readonly chainLabel: string;
  /** Native currency prices are quoted in, e.g. 'XRP' | 'XAH'. */
  readonly currency: string;
  readonly supportsSubnames: boolean;
  /** Supports the on-chain ownership history of a name. */
  readonly supportsHistory: boolean;
  readonly links: ProviderLinks;

  /** TLDs (leading dot) this provider serves right now. Synchronous: used by the parser. */
  tlds(): readonly string[];
  /** Refresh dynamic data (e.g. TLD list from the site config). Cheap when cached. */
  refresh?(): Promise<void>;
  status(): ProviderStatus;

  checkDomains(names: ValidDomain[]): Promise<NameCheck[]>;
  getProfile(name: ValidDomain, opts: { includeHistory: boolean }): Promise<DomainProfile>;
  getOwnedNames(address: string): Promise<OwnedNames>;
  getPendingOps(address: string): Promise<PendingOps>;
  /** Registration/order state of a name, or null when nothing is in flight. */
  getOrderStatus(name: ValidDomain): Promise<OrderStatus | null>;
  getTxStatus(hash: string): Promise<TxStatusResult>;
  isReachable(): Promise<boolean>;
  close(): Promise<void>;
}
