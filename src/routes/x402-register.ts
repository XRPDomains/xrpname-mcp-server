/**
 * POST /mcp/x402/register — x402 mint gateway (XRP + USD stables, mainnet).
 *
 * Issuer-agnostic core: 402 quote → facilitator verify+settle → mint →
 * AcceptOffer template. Item-specific logic (validation, pricing, mint call,
 * admin ping, accept template) lives behind a MintAdapter
 * (src/adapters/xrpdomains-adapter.ts).
 *
 * MONEY PATH, gated by config.x402.enabled. No keys are held here: the agent
 * signs the Payment and the AcceptOffer.
 *
 * Safety model (review v0.4.1):
 *  - XRP-01  Every POST quote is stored server-side (IntentStore) with the item,
 *            network, payTo and each payable option (asset, issuer, amount),
 *            price, rate lock and expiry. A payment must present a live quote for
 *            the SAME item and match one of its options exactly; the facilitator
 *            only sees requirements rebuilt from the quote. GET returns a sample
 *            quote that is never stored, so it can never be paid.
 *  - XRP-02  With a signature, availability is read from the source before and
 *            after settlement; the cache is invalidated after a mint.
 *  - XRP-03  Unverifiable availability → 503, nothing quoted or charged.
 *  - XRP-07  One request claims an invoice (compare-and-set). Transitions from
 *            `settling` on are journalled before the side effect. An unknown
 *            settlement, a taken-after-payment name or a failed mint ends in a
 *            reconciliation state with a reference; nothing is retried blindly.
 *            Retries of a minted invoice replay the result; a `paid` invoice
 *            resumes at the mint; an interrupted mint is recovered or parked.
 *            Single-process store: run x402 on ONE instance.
 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { priceXrpFromTable, priceRlusd } from '../lib/pricing-source.js';
import { createXrpDomainsAdapter } from '../adapters/xrpdomains-adapter.js';
import type { MintAdapter, MintResult } from '../lib/mint-adapter.js';
import type { StablePaymentInfo } from '../lib/create-order.js';
import { IntentStore, type PayOption, type PaymentIntent } from '../lib/x402-intents.js';
import { requestToken, secretEquals } from '../lib/secret-compare.js';
import { clientIp } from '../lib/client-ip.js';
import {
  buildChallenge,
  buildRequirement,
  caip2,
  decodeHeader,
  encodeHeader,
  makeInvoiceId,
  settleWithFacilitator,
  type PaymentRequirement,
  type PaymentSignature,
} from '../lib/x402.js';
import type { Deps } from '../types/deps.js';
import type { Analytics } from '../lib/analytics.js';

/** x402 max-timeout for a register quote (seconds) — also the quote TTL. */
const X402_MAX_TIMEOUT = 600;

export function registerX402Route(app: FastifyInstance, deps: Deps, analytics?: Analytics): void {
  const { x402, rlusd, usdc, registration, webBase } = deps.config;
  const resourceUrl = webBase + '/mcp/x402/register';

  // The intent journal is single-process: refuse to run the money path on a
  // secondary PM2 instance rather than risk two processes claiming one invoice.
  const instance = process.env.NODE_APP_INSTANCE;
  const enabled = x402.enabled && (!instance || instance === '0');
  if (x402.enabled && !enabled) {
    console.error(`[xrpname-mcp] x402 register disabled on instance ${instance}: run it on a single instance.`);
  }

  const store = enabled ? new IntentStore({ file: x402.intentsFile }) : null;

  // Enabled USD-pegged IOU assets offered alongside XRP (payer picks in accepts[]).
  const stableAssets = [
    { currency: 'RLUSD' as const, ...rlusd },
    { currency: 'USDC' as const, ...usdc },
  ].filter((s) => s.enabled);

  /** Payable options for a net XRP price: XRP plus each enabled stable at the live rate. */
  async function buildOptions(
    netXrp: number,
  ): Promise<{ options: PayOption[]; stableLock: PaymentIntent['stableLock'] }> {
    const options: PayOption[] = [
      { currency: 'XRP', asset: 'XRP', issuer: null, amount: String(Math.round(netXrp * 1_000_000)) },
    ];
    if (!stableAssets.length) return { options, stableLock: null };
    const table = await deps.api.getPricing().catch(() => null);
    const rate = table ? await deps.api.getXrpUsdRate(table).catch(() => null) : null;
    if (!rate) return { options, stableLock: null };
    const usd = priceRlusd(netXrp, rate).toFixed(2); // same USD amount for every stable
    for (const s of stableAssets) {
      options.push({ currency: s.currency, asset: s.currencyCode, issuer: s.issuer, amount: usd });
    }
    return { options, stableLock: { lockedRate: rate, lockedAt: Math.floor(Date.now() / 1000), lockedSource: 'mcp' } };
  }

  function requirementFor(intent: PaymentIntent, o: PayOption): PaymentRequirement {
    return buildRequirement(
      intent.network,
      intent.payTo,
      { asset: o.asset, amount: o.amount, ...(o.issuer ? { issuer: o.issuer } : {}) },
      intent.invoiceId,
      intent.sourceTag,
      intent.maxTimeoutSeconds,
    );
  }

  // GET → a representative 402 quote so directory crawlers (xrpl-ai.org) can
  // discover + verify this resource. It is NOT stored, so it can never be paid:
  // real registration is POST { domain } (per-domain price, stored quote).
  app.get('/mcp/x402/register', async (_req, reply) => {
    if (!enabled) return reply.code(404).send({ error: 'NOT_ENABLED' });
    const sampleXrp =
      x402.testPriceXrp > 0
        ? x402.testPriceXrp
        : (priceXrpFromTable(await deps.api.getPricing(), '.xrp', 5, false) ?? 0);
    const { options } = await buildOptions(sampleXrp);
    const invoiceId = makeInvoiceId('sample', randomUUID());
    const [xrp, ...stables] = options;
    const challenge = buildChallenge({
      network: registration.network,
      payTo: registration.contractAddress,
      amountDrops: (xrp as PayOption).amount,
      invoiceId,
      sourceTag: x402.sourceTag,
      resourceUrl,
      description:
        'Register an XRPName domain (.xrp/.xrpl/.xrpfi/.rlusd) via x402. Pay in XRP or a USD stablecoin. ' +
        'This is a representative sample quote and cannot be paid: POST { domain } for a payable per-domain quote.',
      extraAccepts: stables.length
        ? stables.map((o) => buildRequirement(registration.network, registration.contractAddress, { asset: o.asset, amount: o.amount, issuer: o.issuer ?? undefined }, invoiceId, x402.sourceTag, X402_MAX_TIMEOUT))
        : undefined,
    });
    reply.header('PAYMENT-REQUIRED', encodeHeader(challenge));
    return reply.code(402).send({ ...challenge, sample: true, note: 'POST { domain } to get a payable quote for a specific domain.' });
  });

  // Operator view of intents that need attention (token-gated: MCP_STATS_TOKEN).
  app.get('/mcp/x402/intents', async (req, reply) => {
    if (!store) return reply.code(404).send({ error: 'NOT_ENABLED' });
    if (!secretEquals(requestToken(req.headers, req.query), deps.config.analytics.token)) {
      return reply.code(401).send({ error: 'UNAUTHORIZED' });
    }
    return reply.header('Cache-Control', 'no-store').send({ open: store.open() });
  });

  const adapter: MintAdapter = createXrpDomainsAdapter(deps);

  app.post('/mcp/x402/register', async (req, reply) => {
    if (!enabled || !store) return reply.code(404).send({ error: 'NOT_ENABLED' });

    const country = typeof req.headers['cf-ipcountry'] === 'string' ? (req.headers['cf-ipcountry'] as string) : null;
    const ip = clientIp(req, deps.config.trustedProxy); // XRP-05: shared, proxy-aware
    const refuse = (item: string, reason: string, extra: { payer?: string | null; amountXrp?: number } = {}) =>
      analytics?.recordX402Refusal({ kind: 'register', item, reason, country, ip, ...extra });

    const raw = (req.body as { domain?: unknown } | undefined)?.domain;
    const norm = adapter.normalizeItem(typeof raw === 'string' ? raw : '');
    if (!norm.ok) return reply.code(400).send({ error: 'INVALID_INPUT', message: norm.reason });
    const item = norm.item;

    const sigHeader = req.headers['payment-signature'];

    // ── Step 1: no signature → availability (cache ok) + stored 402 quote ──────
    if (!sigHeader) {
      const q = await safeQuote(item, false);
      if (q.state === 'unknown') return unavailableUnknown(reply, item);
      if (q.state === 'not_for_sale') return reply.code(400).send({ error: 'NOT_FOR_SALE', domain: item });
      if (!q.available) return reply.code(409).send({ error: 'DOMAIN_TAKEN', domain: item });

      const net = x402.testPriceXrp > 0 ? x402.testPriceXrp : q.priceXrp;
      const gross = x402.testPriceXrp > 0 ? x402.testPriceXrp : q.grossXrp;
      const { options, stableLock } = await buildOptions(net);
      const now = Date.now();
      const intent = store.addQuote({
        invoiceId: makeInvoiceId(item, randomUUID()),
        purpose: 'register',
        item,
        network: registration.network,
        payTo: registration.contractAddress,
        sourceTag: x402.sourceTag,
        maxTimeoutSeconds: X402_MAX_TIMEOUT,
        options,
        priceXrp: net,
        grossXrp: gross,
        stableLock,
        createdAt: now,
        expiresAt: now + X402_MAX_TIMEOUT * 1000,
      });
      const [xrp, ...stables] = options.map((o) => requirementFor(intent, o));
      const challenge = {
        ...buildChallenge({
          network: intent.network,
          payTo: intent.payTo,
          amountDrops: (options[0] as PayOption).amount,
          invoiceId: intent.invoiceId,
          sourceTag: intent.sourceTag,
          resourceUrl,
          description: `${adapter.label} ${item} (${net} XRP)`,
        }),
        accepts: [xrp as PaymentRequirement, ...stables],
      };
      reply.header('PAYMENT-REQUIRED', encodeHeader(challenge));
      return reply.code(402).send({
        ...challenge,
        domain: item,
        price_xrp: net,
        ...(stables[0] ? { price_usd: Number(stables[0].amount) } : {}),
        reference: intent.invoiceId,
        expires_at: new Date(intent.expiresAt).toISOString(),
      });
    }

    // ── Step 2: signature → match it to OUR stored quote (XRP-01) ─────────────
    const sig = decodeHeader<PaymentSignature>(Array.isArray(sigHeader) ? sigHeader[0] : sigHeader);
    if (!sig?.payload?.signedTxBlob || !sig.accepted) return reply.code(400).send({ error: 'BAD_SIGNATURE' });
    const invoiceId = String((sig.accepted.extra as { invoiceId?: unknown } | undefined)?.invoiceId ?? '');
    const intent = invoiceId ? store.get(invoiceId) : null;
    if (!intent) {
      refuse(item, 'QUOTE_UNKNOWN');
      return reply.code(402).send({ error: 'QUOTE_UNKNOWN', detail: 'No payable quote with this invoice — POST { domain } for a fresh 402.' });
    }
    if (intent.purpose !== 'register' || intent.item !== item) {
      refuse(item, 'QUOTE_MISMATCH');
      return reply.code(400).send({ error: 'QUOTE_MISMATCH', detail: 'This invoice was issued for a different domain.' });
    }

    // Idempotency / recovery by state (XRP-07).
    switch (intent.state) {
      case 'minted':
        return sendMinted(reply, intent);
      case 'settling':
      case 'minting':
        if (intent.updatedAt > Date.now() - 120_000) {
          return reply.code(409).send({ error: 'IN_PROGRESS', reference: intent.invoiceId });
        }
        if (intent.state === 'minting') return resumeMint(reply, intent);
        // A settle older than 2 min with no outcome (crash/restart): unknown.
        store.transition(intent.invoiceId, ['settling'], 'settle_unknown', { reason: 'SETTLE_INTERRUPTED' }, 'interrupted');
        return reconciliation(reply, store.get(intent.invoiceId) as PaymentIntent);
      case 'settle_unknown':
      case 'needs_reconciliation':
        return reconciliation(reply, intent);
      case 'paid':
        return afterPayment(reply, intent);
      case 'quoted':
      case 'declined':
      case 'cancelled':
        break;
    }

    if (Date.now() > intent.expiresAt) {
      refuse(item, 'QUOTE_EXPIRED');
      return reply.code(402).send({ error: 'QUOTE_EXPIRED', detail: 'Quote expired — POST { domain } for a fresh 402.' });
    }

    const accepted = sig.accepted;
    const acceptedIssuer = (accepted.extra as { issuer?: unknown } | undefined)?.issuer ?? null;
    const chosen = intent.options.find(
      (o) => o.asset === String(accepted.asset ?? '') && (o.issuer ?? null) === (acceptedIssuer ?? null),
    );
    const termsMatch =
      chosen &&
      (accepted.amount === undefined || String(accepted.amount) === chosen.amount) &&
      (accepted.payTo === undefined || accepted.payTo === intent.payTo) &&
      (accepted.network === undefined || accepted.network === caip2(intent.network));
    if (!chosen || !termsMatch) {
      refuse(item, 'TERMS_MISMATCH');
      return reply.code(400).send({ error: 'QUOTE_MISMATCH', detail: 'Payment terms do not match the quote (asset, issuer, amount, payTo or network).' });
    }

    // Fresh availability before charging (XRP-02 / XRP-03).
    const pre = await safeQuote(item, true);
    if (pre.state === 'unknown') return unavailableUnknown(reply, item);
    if (!pre.available) {
      refuse(item, 'DOMAIN_TAKEN');
      return reply.code(409).send({ error: 'DOMAIN_TAKEN', domain: item });
    }

    // Claim the invoice (journalled before the facilitator is called).
    const claimed = store.transition(intent.invoiceId, ['quoted', 'declined', 'cancelled'], 'settling', { chosen }, chosen.currency);
    if (!claimed) return reply.code(409).send({ error: 'IN_PROGRESS', reference: intent.invoiceId });

    const settle = await settleWithFacilitator(x402.facilitatorUrl, sig, requirementFor(intent, chosen));
    if (settle.outcome === 'declined') {
      store.transition(intent.invoiceId, ['settling'], 'declined', { reason: settle.error ?? 'PAYMENT_FAILED' });
      refuse(item, settle.error || 'PAYMENT_FAILED', { amountXrp: intent.priceXrp });
      return reply.code(402).send({ error: 'PAYMENT_FAILED', detail: settle.error, reference: intent.invoiceId });
    }
    if (settle.outcome === 'unknown' || !settle.transaction || !settle.payer) {
      const u = store.transition(intent.invoiceId, ['settling'], 'settle_unknown', {
        reason: settle.error ?? 'SETTLEMENT_UNKNOWN',
        ...(settle.transaction ? { paymentTx: settle.transaction } : {}),
        ...(settle.payer ? { payer: settle.payer } : {}),
      });
      refuse(item, 'SETTLEMENT_UNKNOWN', { payer: settle.payer, amountXrp: intent.priceXrp });
      return reconciliation(reply, u as PaymentIntent, 502);
    }
    const paid = store.transition(intent.invoiceId, ['settling'], 'paid', { payer: settle.payer, paymentTx: settle.transaction });
    return afterPayment(reply, paid as PaymentIntent);
  });

  /** Funds are on ledger: re-check availability, then mint exactly once. */
  async function afterPayment(reply: FastifyReply, intent: PaymentIntent) {
    const s = store as IntentStore;
    let post: Awaited<ReturnType<typeof adapter.quote>> | null = null;
    try {
      post = await adapter.quote(intent.item, { fresh: true });
    } catch {
      post = null;
    }
    if (!post || !post.available) {
      const reason = !post || post.state === 'unknown' ? 'AVAILABILITY_UNKNOWN_AFTER_PAYMENT' : 'DOMAIN_TAKEN_AFTER_PAYMENT';
      const r = s.transition(intent.invoiceId, ['paid'], 'needs_reconciliation', { reason });
      analytics?.recordX402Refusal({ kind: 'register', item: intent.item, reason, payer: intent.payer, amountXrp: intent.priceXrp });
      return reconciliation(reply, r ?? intent, 409, reason);
    }

    const minting = s.transition(intent.invoiceId, ['paid'], 'minting');
    if (!minting) return reply.code(409).send({ error: 'IN_PROGRESS', reference: intent.invoiceId });

    let mint: MintResult;
    try {
      mint = await adapter.fulfil({
        item: intent.item,
        payer: intent.payer as string,
        paymentTx: intent.paymentTx as string,
        priceXrp: intent.priceXrp,
        grossXrp: intent.grossXrp,
        currency: intent.chosen?.currency ?? 'XRP',
        stable: stableInfo(intent),
      });
    } catch (err) {
      mint = { ok: false, nftokenId: null, offerId: null, mintTx: null, raw: String((err as Error).message) };
    }
    if (!mint.ok || !mint.offerId) {
      // The mint may have completed backend-side: look for the offer first.
      const recovered = adapter.recover ? await adapter.recover({ item: intent.item, payer: intent.payer as string }).catch(() => null) : null;
      if (recovered?.ok && recovered.offerId) mint = recovered;
    }
    return finishMint(reply, minting, mint);
  }

  /** A mint was in flight when the process stopped: recover it, never mint again blindly. */
  async function resumeMint(reply: FastifyReply, intent: PaymentIntent) {
    const recovered = adapter.recover ? await adapter.recover({ item: intent.item, payer: intent.payer as string }).catch(() => null) : null;
    return finishMint(reply, intent, recovered ?? { ok: false, nftokenId: null, offerId: null, mintTx: null, raw: 'MINT_INTERRUPTED' });
  }

  async function finishMint(reply: FastifyReply, intent: PaymentIntent, mint: MintResult) {
    const s = store as IntentStore;
    if (!mint.ok || !mint.offerId) {
      const r = s.transition(intent.invoiceId, ['minting'], 'needs_reconciliation', { reason: 'MINT_FAILED' });
      analytics?.recordX402Refusal({ kind: 'register', item: intent.item, reason: 'MINT_FAILED', payer: intent.payer, amountXrp: intent.priceXrp });
      return reconciliation(reply, r ?? intent, 502, 'MINT_FAILED');
    }
    const done = s.transition(intent.invoiceId, ['minting'], 'minted', {
      offerId: mint.offerId,
      nftokenId: mint.nftokenId,
      mintTx: mint.mintTx,
    }) as PaymentIntent;

    await adapter.invalidate?.(intent.item).catch(() => undefined); // XRP-02
    adapter.onMinted?.({ item: intent.item, payer: intent.payer as string, priceXrp: intent.priceXrp, mintTx: mint.mintTx });
    const stable = stableInfo(intent);
    analytics?.recordX402({
      kind: 'register',
      item: intent.item,
      amountXrp: intent.priceXrp,
      payer: intent.payer as string,
      tx: intent.paymentTx as string,
      mintTx: mint.mintTx,
      payTo: intent.payTo,
      currency: intent.chosen?.currency ?? 'XRP',
      amountPaid: stable ? Number(stable.amount) : intent.priceXrp,
    });
    return sendMinted(reply, done);
  }

  function sendMinted(reply: FastifyReply, intent: PaymentIntent) {
    const stable = stableInfo(intent);
    reply.header(
      'PAYMENT-RESPONSE',
      encodeHeader({ success: true, transaction: intent.paymentTx, network: caip2(intent.network), payer: intent.payer }),
    );
    return reply.code(200).send({
      minted: true,
      domain: intent.item,
      owner: intent.payer,
      paid_currency: intent.chosen?.currency ?? 'XRP',
      ...(stable ? { paid_amount: stable.amount, locked_rate: stable.lockedRate } : {}),
      nftoken_id: intent.nftokenId ?? null,
      offer_id: intent.offerId,
      mint_tx: intent.mintTx ?? null,
      payment_tx: intent.paymentTx,
      reference: intent.invoiceId,
      // Agent signs this to take custody.
      accept_offer_template: adapter.acceptTemplate(intent.payer as string, intent.offerId as string, intent.item),
    });
  }

  function reconciliation(reply: FastifyReply, intent: PaymentIntent, code = 409, error = 'RECONCILIATION_REQUIRED') {
    return reply.code(code).send({
      error,
      domain: intent.item,
      state: intent.state,
      reason: intent.reason ?? null,
      payment_tx: intent.paymentTx ?? null,
      reference: intent.invoiceId,
      detail:
        'The payment may have been received but the registration did not complete. Keep this reference; ' +
        'it will be reconciled (completed or refunded). Do not pay again for this domain.',
    });
  }

  /** adapter.quote that maps backend failures to `unknown` (XRP-03: 503, never a quote or charge). */
  async function safeQuote(item: string, fresh: boolean): Promise<Awaited<ReturnType<typeof adapter.quote>>> {
    try {
      return await adapter.quote(item, { fresh });
    } catch {
      return { available: false, state: 'unknown', priceXrp: 0, grossXrp: 0 };
    }
  }

  function unavailableUnknown(reply: FastifyReply, item: string) {
    return reply.code(503).send({
      error: 'AVAILABILITY_UNKNOWN',
      domain: item,
      detail: 'Availability could not be verified; nothing was quoted or charged. Retry shortly.',
    });
  }

  /** createOrder stable fields from the quote's rate lock + the chosen stable option. */
  function stableInfo(intent: PaymentIntent): StablePaymentInfo | undefined {
    const o = intent.chosen;
    if (!o || o.currency === 'XRP' || !intent.stableLock || !o.issuer) return undefined;
    return { ...intent.stableLock, amount: o.amount, issuer: o.issuer, currencyCode: o.asset };
  }
}
