/**
 * check_order_status - READ. Registration state of a name the user tried to
 * register: XRPName backend order (payment -> offer -> mint) or XahauName
 * on-chain lifecycle (pending -> awaitingClaim -> claimed, refunds).
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toErrorResult } from '../lib/errors.js';
import type { Deps } from '../types/deps.js';
import { readOnly } from '../lib/tool-meta.js';
import { jsonResult } from './_shared.js';

export function registerCheckOrderStatus(server: McpServer, deps: Deps): void {
  server.registerTool(
    'check_order_status',
    {
      description:
        'Check the registration/order status of a domain you tried to register. ' +
        'XRPL names: whether payment landed, the offer was created, the mint completed, or it failed at a step. ' +
        'Xahau (.xah) names: the on-chain lifecycle stage (pending, awaitingClaim, claimed, refundPending, ' +
        'recoveryRequired). Use when a user asks "did my X.xrp registration go through?" or ' +
        '"what\'s the status of my order?". Deeper than check_domains (which only shows availability).',
      inputSchema: {
        domain: z.string().describe('The domain whose order to check, e.g. "alice.xrp" or "alice.xah".'),
      },
      annotations: readOnly('Check order status'),
    },
    async ({ domain }) => {
      try {
        await deps.providers.refresh();
        const name = deps.providers.require(domain);
        const p = name.provider;
        const order = await p.getOrderStatus(name);
        if (!order) {
          return jsonResult({
            domain: name.domain,
            chain: p.chain,
            order: null,
            message:
              'No registration in progress for this name - it may not have been registered through the order ' +
              'flow, or it already completed. Use check_domains to see current ownership.',
          });
        }
        return jsonResult({
          domain: name.domain,
          chain: p.chain,
          order: {
            status: order.status,
            payment_tx: order.payment_tx,
            offer_id: order.offer_id,
            mint_tx: order.mint_tx,
            created_at: order.created_at,
          },
          profile_url: p.links.profile(name.domain),
          raw: order.raw,
        });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
