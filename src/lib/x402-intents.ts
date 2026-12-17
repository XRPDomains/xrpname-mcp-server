/**
 * x402 payment intents (XRP-01 / XRP-07).
 *
 * A quote is the server's record of exactly what it agreed to sell: the item,
 * network, payTo and every payable option (asset, issuer, amount), the price and
 * locked rate, and an expiry. A paying request must match one of those options
 * for the same item; the facilitator only ever sees requirements rebuilt from
 * the quote, never client-echoed terms.
 *
 * Lifecycle
 *   quoted ──claim──▶ settling ──▶ paid ──▶ minting ──▶ minted        (success)
 *                        │          │          └──────▶ needs_reconciliation
 *                        │          └─────────────────▶ needs_reconciliation
 *                        ├──▶ declined (nothing charged; retryable until expiry)
 *                        └──▶ settle_unknown (outcome unknown; never auto-retried)
 *
 * Quotes live in memory only (bounded, TTL): losing them on restart is safe - the
 * client asks for a new 402. From `settling` on, every transition is appended to
 * a JSON-lines journal BEFORE the side effect it guards, so a crash between
 * settlement and mint is visible after restart. Transitions are compare-and-set
 * and synchronous, so within one process exactly one request can claim an
 * invoice. The journal is a single-process store: run x402 on ONE instance.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type IntentState =
  | 'quoted'
  | 'settling'
  | 'settle_unknown'
  | 'declined'
  | 'cancelled'
  | 'paid'
  | 'minting'
  | 'minted'
  | 'needs_reconciliation';

/** States that are durable (journalled). `quoted` is memory-only. */
const DURABLE: ReadonlySet<IntentState> = new Set([
  'settling',
  'settle_unknown',
  'declined',
  'cancelled',
  'paid',
  'minting',
  'minted',
  'needs_reconciliation',
]);

/** States that need an operator or a ledger lookup before anything else happens. */
export const OPEN_STATES: ReadonlySet<IntentState> = new Set([
  'settling',
  'settle_unknown',
  'paid',
  'minting',
  'needs_reconciliation',
]);

export interface PayOption {
  currency: 'XRP' | 'RLUSD' | 'USDC';
  /** "XRP" or the 40-hex IOU currency code. */
  asset: string;
  issuer: string | null;
  /** Drops (XRP) or decimal string (IOU), exactly as put in the requirement. */
  amount: string;
}

export interface PaymentIntent {
  invoiceId: string;
  purpose: 'register';
  item: string;
  network: 'MAINNET' | 'TESTNET';
  payTo: string;
  sourceTag: number;
  maxTimeoutSeconds: number;
  options: PayOption[];
  /** Accepted price in XRP (net = amount to pay, gross = tier price before discount). */
  priceXrp: number;
  grossXrp: number;
  /** Rate lock for USD-stable options (null when none offered). */
  stableLock: { lockedRate: number; lockedAt: number; lockedSource: string } | null;
  createdAt: number;
  expiresAt: number;
  state: IntentState;
  updatedAt: number;
  chosen?: PayOption;
  payer?: string;
  paymentTx?: string;
  nftokenId?: string | null;
  offerId?: string | null;
  mintTx?: string | null;
  /** Why the intent is declined / unknown / needs reconciliation. */
  reason?: string;
  history: Array<{ ts: number; state: IntentState; note?: string }>;
}

export interface IntentStoreOptions {
  /** JSON-lines journal path (durable states). */
  file: string;
  /** Max quotes kept in memory (oldest dropped first). */
  maxQuotes?: number;
  /** Terminal intents older than this are dropped when the journal is compacted. */
  retentionMs?: number;
  now?: () => number;
}

const HISTORY_MAX = 20;

export class IntentStore {
  private readonly quotes = new Map<string, PaymentIntent>();
  private readonly durable = new Map<string, PaymentIntent>();
  private readonly file: string;
  private readonly maxQuotes: number;
  private readonly retentionMs: number;
  private readonly now: () => number;

  constructor(opts: IntentStoreOptions) {
    this.file = opts.file;
    this.maxQuotes = opts.maxQuotes ?? 10_000;
    this.retentionMs = opts.retentionMs ?? 90 * 86_400_000;
    this.now = opts.now ?? Date.now;
    this.load();
  }

  /** Record a new quote (memory only). */
  addQuote(intent: Omit<PaymentIntent, 'state' | 'updatedAt' | 'history'>): PaymentIntent {
    const full: PaymentIntent = { ...intent, state: 'quoted', updatedAt: this.now(), history: [] };
    this.quotes.set(full.invoiceId, full);
    this.sweepQuotes();
    return full;
  }

  get(invoiceId: string): PaymentIntent | null {
    return this.durable.get(invoiceId) ?? this.quotes.get(invoiceId) ?? null;
  }

  /**
   * Atomic compare-and-set: move `invoiceId` to `to` only if it is currently in
   * one of `from`. Returns the updated intent, or null when the state did not
   * match (another request owns it). Durable states are journalled before the
   * call returns, i.e. before the caller performs the guarded side effect.
   */
  transition(
    invoiceId: string,
    from: readonly IntentState[],
    to: IntentState,
    patch: Partial<PaymentIntent> = {},
    note?: string,
  ): PaymentIntent | null {
    const cur = this.get(invoiceId);
    if (!cur || !from.includes(cur.state)) return null;
    const ts = this.now();
    const next: PaymentIntent = {
      ...cur,
      ...patch,
      state: to,
      updatedAt: ts,
      history: [...cur.history, { ts, state: to, ...(note ? { note } : {}) }].slice(-HISTORY_MAX),
    };
    if (DURABLE.has(to)) {
      this.append(next); // throws on disk failure -> caller must not proceed
      this.durable.set(invoiceId, next);
      this.quotes.delete(invoiceId);
    } else {
      this.quotes.set(invoiceId, next);
    }
    return next;
  }

  /** Intents that need attention (for the operator endpoint). */
  open(): PaymentIntent[] {
    return [...this.durable.values()].filter((i) => OPEN_STATES.has(i.state));
  }

  private append(intent: PaymentIntent): void {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, JSON.stringify(intent) + '\n');
  }

  /** Replay the journal (last line per invoice wins), drop old terminal rows, compact. */
  private load(): void {
    if (!existsSync(this.file)) return;
    let lines = 0;
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      lines += 1;
      try {
        const it = JSON.parse(line) as PaymentIntent;
        if (it && typeof it.invoiceId === 'string' && DURABLE.has(it.state)) this.durable.set(it.invoiceId, it);
      } catch {
        /* torn last line after a crash: ignore */
      }
    }
    const cutoff = this.now() - this.retentionMs;
    for (const [id, it] of this.durable) {
      if (!OPEN_STATES.has(it.state) && it.updatedAt < cutoff) this.durable.delete(id);
    }
    if (lines > this.durable.size) this.compact();
  }

  private compact(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, [...this.durable.values()].map((i) => JSON.stringify(i) + '\n').join(''));
    renameSync(tmp, this.file);
  }

  private sweepQuotes(): void {
    const t = this.now();
    for (const [id, q] of this.quotes) {
      if (this.quotes.size <= this.maxQuotes && q.expiresAt >= t) break; // oldest first
      if (q.expiresAt < t || this.quotes.size > this.maxQuotes) this.quotes.delete(id);
    }
  }
}
