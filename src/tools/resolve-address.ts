/**
 * resolve_address — READ. Reverse resolution: XRPL address → primary XRPName +
 * all owned names. Mirrors the web `/lookup` page. Public data, no auth.
 *
 * One backend call: `getPortfolioEntries` already returns the enriched entries
 * plus the root `primary_domain` (v2), so no separate name lookup is needed.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isXrplAddress } from '../lib/domain-validator.js';
import { profileUrl } from '../lib/web-fallback-url.js';
import { McpToolError, toErrorResult } from '../lib/errors.js';
import type { PortfolioEntry } from '../lib/portfolio.js';
import type { Deps } from '../types/deps.js';
import type { ChainId } from '../providers/types.js';
import { chainFilterSchema, chainReport } from './_shared.js';
import { readOnly } from '../lib/tool-meta.js';

/** Trailing `.tld` of a domain (lowercased), or '' if none. */
function tldOf(domain: string): string {
  const m = domain.match(/\.[a-z0-9]+$/i);
  return m ? m[0].toLowerCase() : '';
}

/** Build one output row for a portfolio entry. */
export function toResolvedDomain(
  entry: PortfolioEntry,
  primary: string | null,
  webBase: string,
  includeHistory: boolean,
  opts: { chain?: string; profileUrl?: string | null } = {},
): Record<string, unknown> {
  const tld = tldOf(entry.domain);
  const row: Record<string, unknown> = {
    domain: entry.domain,
    ...(opts.chain ? { chain: opts.chain } : {}),
    tld,
    length: entry.domain.slice(0, entry.domain.length - tld.length).length,
    is_primary: entry.isPrimary || entry.domain === primary,
    profile_url: opts.profileUrl !== undefined ? opts.profileUrl : profileUrl(entry.domain, { webBase }),
  };
  if (includeHistory) {
    row.nftoken_id = entry.nftokenId ?? null;
    row.mint_date = entry.mintedAt ? new Date(entry.mintedAt * 1000).toISOString() : null;
  }
  return row;
}

export function registerResolveAddress(server: McpServer, deps: Deps): void {
  server.registerTool(
    'resolve_address',
    {
      description:
        'Reverse resolution: given an r... address, return its primary name on each chain (if set) ' +
        `and the full list of names owned by the wallet (${deps.providers.describeTlds()}). ` +
        'Use when the user says "who owns [address]?", "look up this wallet", or ' +
        '"what names does [address] have?", or chain with get_domain_profile to explore a wallet. ' +
        'Returns found:false if the address owns no names.',
      inputSchema: {
        address: z
          .string()
          .describe('Classic r... address (same format on XRPL and Xahau), e.g. "rLhi87eXFZNueP4Kg1jUuHmm7pWZBoT3Yn".'),
        include_history: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, include per-domain token id and mint date.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .default(100)
          .describe('Maximum number of domains to return (cap 200).'),
        chain: chainFilterSchema(deps),
      },
      annotations: readOnly('Resolve address'),
    },
    async ({ address, include_history, limit, chain }) => {
      try {
        if (!isXrplAddress(address)) {
          throw new McpToolError(
            'INVALID_INPUT',
            `"${address}" is not a valid classic address (must start with "r", 25-35 base58 chars).`,
          );
        }

        const fan = await deps.providers.fanOut(chain as ChainId | 'all', (p) => p.getOwnedNames(address));
        if (fan.results.length === 0 && fan.errors.length > 0) {
          throw new McpToolError('BACKEND_UNAVAILABLE', fan.errors.map((e) => `${e.brand}: ${e.error}`).join(' | '));
        }

        const primaries: Record<string, string | null> = {};
        const lookupUrls: Record<string, string | null> = {};
        const all: Record<string, unknown>[] = [];
        let total = 0;
        let truncated = false;
        for (const { provider, value } of fan.results) {
          primaries[provider.chain] = value.primaryDomain;
          lookupUrls[provider.chain] = provider.links.lookup(address);
          total += value.reportedTotal ?? value.entries.length;
          truncated ||= value.truncated;
          for (const e of value.entries) {
            all.push(
              toResolvedDomain(e, value.primaryDomain, deps.config.webBase, include_history, {
                chain: provider.chain,
                profileUrl: provider.links.profile(e.domain),
              }),
            );
          }
        }
        const domains = all.slice(0, limit);
        const xrplPrimary = primaries.xrpl ?? null;
        const anyPrimary = Object.values(primaries).find((p) => !!p) ?? null;
        const xrpl = deps.providers.byChain('xrpl');
        const chains = chainReport(fan, (v) => v.entries.length);

        if (domains.length === 0) {
          return json({
            address,
            found: false,
            primary: null,
            primary_url: null,
            primaries,
            total_owned: 0,
            returned_count: 0,
            domains: [],
            message: "No names found for this address on the queried chains. The wallet doesn't own any names yet.",
            register_url: xrpl ? xrpl.links.register('') : null,
            web_url: lookupUrls.xrpl ?? null,
            lookup_urls: lookupUrls,
            bithomp_url: xrpl ? xrpl.links.explorerAccount(address) : null,
            chains,
          });
        }

        // `primary` stays the XRPL primary for existing clients; `primaries` has every chain.
        const primary = xrplPrimary ?? anyPrimary;
        const primaryProvider = primary ? deps.providers.forTld(tldOf(primary)) : undefined;
        return json({
          address,
          found: true,
          primary,
          primary_url: primary && primaryProvider ? primaryProvider.links.profile(primary) : null,
          primaries,
          total_owned: total,
          returned_count: domains.length,
          ...(truncated || all.length > domains.length ? { truncated: true } : {}),
          domains,
          ...(anyPrimary
            ? {}
            : {
                note:
                  "This wallet owns names but hasn't designated a primary. Any name resolves " +
                  'the address, but there is no canonical reverse-lookup name.',
              }),
          web_url: lookupUrls.xrpl ?? null,
          lookup_urls: lookupUrls,
          bithomp_url: xrpl ? xrpl.links.explorerAccount(address) : null,
          chains,
        });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}

function json(payload: Record<string, unknown>): {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
} {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
}
