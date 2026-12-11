/**
 * get_domain_profile — READ. §8.2 (v2). Full public profile of one domain,
 * optionally with the on-chain ownership history (include_history=true), served
 * by a single getAddress?include=history call.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toErrorResult } from '../lib/errors.js';
import { jsonResult } from './_shared.js';
import type { Deps } from '../types/deps.js';
import { readOnly } from '../lib/tool-meta.js';

export interface HistoryEvent {
  owner: string | null;
  changed_at: number | null;
  ledger_index: number | null;
  tx_hash: string | null;
  marketplace: string | null;
  owner_username: string | null;
}

/** Map the raw history array (from getAddress?include=history). Exported for tests. */
export function mapHistory(raw: unknown[]): HistoryEvent[] {
  return raw.map((item) => {
    const o = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const details = (o.ownerDetails && typeof o.ownerDetails === 'object' ? o.ownerDetails : {}) as Record<
      string,
      unknown
    >;
    return {
      owner: typeof o.owner === 'string' ? o.owner : null,
      changed_at: typeof o.changedAt === 'number' ? o.changedAt : null,
      ledger_index: typeof o.ledgerIndex === 'number' ? o.ledgerIndex : null,
      tx_hash: typeof o.txHash === 'string' ? o.txHash : null,
      marketplace: typeof o.marketplace === 'string' ? o.marketplace : null,
      owner_username: typeof details.username === 'string' ? details.username : null,
    };
  });
}

export function registerGetDomainProfile(server: McpServer, deps: Deps): void {
  server.registerTool(
    'get_domain_profile',
    {
      description:
        'Get the full public profile of a single domain - owner, token ID, profile records ' +
        '(avatar, description, social handles...), linked chain addresses, and for XRPL names optionally ' +
        'the on-chain ownership history (pass include_history=true). ' +
        `Supported TLDs: ${deps.providers.describeTlds()}. ` +
        'Use when the user asks "show me X.xrp", "what does X.xah link to?", "who owns X.xrp?", ' +
        'or "show me the history of X.xrp". Returns null fields gracefully if no profile is set.',
      inputSchema: {
        domain: z.string().describe('Domain to look up, e.g. "alice.xrp" or "alice.xah"'),
        include_history: z
          .boolean()
          .default(false)
          .describe('Include the on-chain ownership timeline (transfers, marketplace sales). XRPL names only.'),
      },
      annotations: readOnly('Get domain profile'),
    },
    async ({ domain, include_history }) => {
      try {
        await deps.providers.refresh();
        const name = deps.providers.require(domain);
        const p = name.provider;
        const wantHistory = include_history && p.supportsHistory;
        const record = await p.getProfile(name, { includeHistory: wantHistory });
        const payload: Record<string, unknown> = {
          domain: name.domain,
          chain: p.chain,
          exists: record.exists,
          owner: record.owner,
          token_id: record.token_id,
          ...(record.extra ?? {}),
          profile: record.profile,
          addresses: record.addresses,
          // History rows are in the XRPName backend format (only provider with history today).
          history: wantHistory ? mapHistory(record.history ?? []) : null,
          profile_url: p.links.profile(name.domain),
        };
        if (include_history && !p.supportsHistory) {
          payload.note = `Ownership history is not available for ${p.brand} names.`;
        }
        return jsonResult(payload);
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
