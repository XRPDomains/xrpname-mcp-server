/**
 * xrpdomains-adapter.ts — the FIRST MintAdapter for the x402 mint gateway.
 *
 * Holds everything domain-specific: validating a root domain, pricing from
 * pricing.json (with local mirror fallback), the v3 `createOrder` call, the
 * Telegram admin ping, and the NFTokenAcceptOffer template. The gateway route
 * stays issuer-agnostic; a second issuer = a second adapter, no route changes.
 */
import { randomUUID } from 'node:crypto';
import { parseDomain } from '../lib/domain-validator.js';
import { priceBreakdownXrp } from '../lib/pricing-source.js';
import { buildCreateOrderPayload, buildAcceptOfferTemplate } from '../lib/create-order.js';
import type { MintAdapter, MintQuote, MintResult, FulfilInput, NormalizeResult } from '../lib/mint-adapter.js';
import type { Deps } from '../types/deps.js';

export function createXrpDomainsAdapter(deps: Deps): MintAdapter {
  const { registration } = deps.config;

  return {
    id: 'xrpdomains',
    label: 'XRPName domain',

    normalizeItem(input: string): NormalizeResult {
      const parsed = parseDomain(typeof input === 'string' ? input : '');
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      // x402 registration is ROOT domains only — subnames are minted by the
      // parent owner through a different path.
      if (parsed.isSubname) return { ok: false, reason: 'Only root domains can be registered via x402.' };
      return { ok: true, item: parsed.domain };
    },

    async quote(item: string, opts: { fresh?: boolean } = {}): Promise<MintQuote> {
      const parsed = parseDomain(item);
      if (!parsed.ok) return { available: false, state: 'not_for_sale', priceXrp: 0, grossXrp: 0 };
      // Only a validated "available" row counts (XRP-03); `fresh` skips the cache (XRP-02).
      const [chk] = await deps.api.checkDomains([parsed.domain], { fresh: opts.fresh });
      const status = chk && chk.domain === parsed.domain ? chk.status : 'unknown';
      if (status === 'unknown') return { available: false, state: 'unknown', priceXrp: 0, grossXrp: 0 };
      if (status === 'registered') return { available: false, state: 'taken', priceXrp: 0, grossXrp: 0 };

      // Live app.config.json pricing, or the bundled snapshot when the site is unreachable.
      const table = await deps.api.getPricing();
      const bd = priceBreakdownXrp(table, parsed.tld, parsed.length, parsed.isSubname);
      if (bd.net == null) return { available: false, state: 'not_for_sale', priceXrp: 0, grossXrp: 0 };
      const net = bd.net;
      return { available: true, state: 'available', priceXrp: net, grossXrp: bd.gross ?? net };
    },

    async fulfil({ item, payer, paymentTx, priceXrp: net, grossXrp, currency = 'XRP', stable }: FulfilInput): Promise<MintResult> {
      const isStable = currency !== 'XRP' && !!stable;
      // For a stable IOU, amount is the locked figure the payer sent on-chain and
      // price is the pre-discount tier converted at the same locked rate — both in
      // the IOU so the backend's amount/price checks line up with payment_currency.
      const amount = isStable ? Number(stable!.amount) : net;
      const price = isStable ? Math.round(grossXrp * stable!.lockedRate * 100) / 100 : grossXrp;
      const order = await deps.api.createOrder(
        buildCreateOrderPayload({
          domain: item,
          paymentTx,
          buyer: payer,
          contractAddress: registration.contractAddress,
          baseUri: registration.nftBaseUri,
          network: registration.network,
          amount,
          price,
          currency: isStable ? currency : 'XRP',
          uuid: randomUUID(),
          stable: isStable ? stable : undefined,
        }),
      );
      return {
        ok: order.ok,
        nftokenId: order.nftokenId,
        offerId: order.offerId,
        mintTx: order.mintTx,
        raw: order.raw,
      };
    },

    async recover({ item, payer }): Promise<MintResult | null> {
      // The mint may have finished on the backend even if createOrder timed out.
      // Find the pending sell offer created FOR the payer for this exact domain.
      const pending = await deps.api.getPendingDomains(payer).catch(() => null);
      if (!pending) return null;
      const match = pending.incoming.find((raw) => {
        const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
        return (
          String(e.domain ?? '').toLowerCase() === item.toLowerCase() &&
          String(e.destination ?? '') === payer &&
          Boolean(e.offer_id)
        );
      }) as Record<string, unknown> | undefined;
      if (!match) return null;
      return {
        ok: true,
        offerId: String(match.offer_id),
        nftokenId: match.nftoken_id ? String(match.nftoken_id) : null,
        mintTx: null,
        raw: match,
      };
    },

    onMinted({ item, priceXrp: net, mintTx }) {
      // §10 handoff — fire-and-forget Telegram admin ping. Only after a real mint.
      if (mintTx) deps.api.notifyRegistration(item, `${net} $XRP`, 'x402');
    },

    acceptTemplate(payer: string, offerId: string, item: string): Record<string, unknown> {
      return buildAcceptOfferTemplate(payer, offerId, item);
    },

    invalidate(item: string): Promise<void> {
      return deps.api.invalidateDomain(item);
    },
  };
}
