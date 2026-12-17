/**
 * recommend_domain - READ. AI-recommended names for a keyword/theme, backed by
 * the XRPName backend recommender (POST /api/domains/AIRecommend). Suggestions
 * are cross-checked for availability and priced by the provider of each TLD.
 * For TLDs outside XRPName (e.g. .xah) the recommender's name ideas are reused
 * on that TLD and checked with its own provider.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { parseDomain } from '../lib/domain-validator.js';
import { loadPricer, type Pricer } from '../lib/pricing.js';
import { searchUrl } from '../lib/web-fallback-url.js';
import { toErrorResult } from '../lib/errors.js';
import type { RoutedDomain } from '../providers/registry.js';
import type { Deps } from '../types/deps.js';
import { readOnly } from '../lib/tool-meta.js';
import { jsonResult } from './_shared.js';

export interface RecommendationRaw {
  name: string;
  tld: string; // with leading dot
  category: string | null;
}

export interface Suggestion {
  domain: string;
  chain: string;
  tld: string;
  category: string | null;
  available: boolean;
  price: number | null;
  currency: string;
  price_xrp: number | null;
  register_url: string | null;
}

/** Merge XRPName AI suggestions with availability checks + pricing. Exported for tests. */
export function buildRecommendations(
  raws: RecommendationRaw[],
  checks: Array<{ domain: string; status: 'registered' | 'available' | 'unknown' }>,
  opts: { price: Pricer; webBase: string },
): Suggestion[] {
  const status = new Map(checks.map((c) => [c.domain, c.status]));
  return raws.map((r) => {
    const domain = `${r.name}${r.tld}`.toLowerCase();
    // Only a confirmed "available" counts (XRP-03): missing or unknown is not available.
    const available = status.get(domain) === 'available';
    const parsed = parseDomain(domain);
    const price = available && parsed.ok ? (opts.price(parsed.tld, parsed.length, parsed.isSubname)?.net ?? null) : null;
    return {
      domain,
      chain: 'xrpl',
      tld: r.tld,
      category: r.category,
      available,
      price,
      currency: 'XRP',
      price_xrp: price,
      register_url: searchUrl(domain, { webBase: opts.webBase }),
    };
  });
}

export function registerRecommendDomain(server: McpServer, deps: Deps): void {
  server.registerTool(
    'recommend_domain',
    {
      description:
        'Get AI-recommended domain suggestions for a keyword or theme (e.g. "tom", "crypto", "defi"). ' +
        'Returns creative name + TLD combos with a category, each cross-checked for availability, priced in ' +
        "the TLD's chain currency, and given a register link. Defaults to the XRPName TLDs; include other TLDs " +
        `explicitly, e.g. tlds=["xah"] for XahauName. Supported: ${deps.providers.describeTlds()}. ` +
        'Use when a user asks "suggest names", "find me a domain about X", or "give me some .xrp ideas".',
      inputSchema: {
        query: z.string().describe('Keyword or theme to base suggestions on, e.g. "tom" or "crypto".'),
        limit: z.number().int().min(1).max(25).default(8).describe('How many suggestions to return.'),
        tlds: z
          .array(z.string())
          .optional()
          .describe('TLDs to include (without dots), e.g. ["xrp","xrpfi","xah"]. Omit for the XRPName TLDs.'),
      },
      annotations: readOnly('Recommend domains', false),
    },
    async ({ query, limit, tlds }) => {
      try {
        await deps.providers.refresh();
        const xrpl = deps.providers.byChain('xrpl');
        const xrplTlds = xrpl ? xrpl.tlds() : [];
        const wanted = tlds && tlds.length ? tlds.map((t) => `.${t.replace(/^\./, '').toLowerCase()}`) : [...xrplTlds];
        const wantXrpl = wanted.filter((t) => xrplTlds.includes(t));
        const wantOther = wanted.filter((t) => !xrplTlds.includes(t));

        // Name ideas always come from the XRPName recommender (fall back to .xrp to get ideas).
        const aiTlds = (wantXrpl.length ? wantXrpl : ['.xrp']).map((t) => t.slice(1));
        const raws = await deps.api.recommendDomains(query, limit, aiTlds);

        const suggestions: Suggestion[] = [];
        const notes: string[] = [];
        if (wantXrpl.length) {
          const xr = raws.filter((r) => wantXrpl.includes(r.tld.toLowerCase()));
          const domains = xr.map((r) => `${r.name}${r.tld}`.toLowerCase());
          const checks = domains.length ? await deps.api.checkDomains(domains) : [];
          const { price } = await loadPricer(deps.api);
          suggestions.push(...buildRecommendations(xr, checks, { price, webBase: deps.config.webBase }));
        }

        if (wantOther.length) {
          const labels = [...new Set(raws.map((r) => r.name.toLowerCase()))].slice(0, limit);
          for (const tld of wantOther) {
            const routed = labels
              .map((l) => deps.providers.route(`${l}${tld}`))
              .filter((r): r is { ok: true } & RoutedDomain => r.ok);
            const provider = routed[0]?.provider ?? deps.providers.forTld(tld);
            if (!provider) {
              notes.push(`Unsupported TLD ${tld}.`);
              continue;
            }
            const st = provider.status();
            if (!st.ready) {
              notes.push(`${tld} (${provider.brand}) is not available on this server: ${st.reason}`);
              continue;
            }
            try {
              const checks = await provider.checkDomains(routed);
              const cat = new Map(raws.map((r) => [r.name.toLowerCase(), r.category]));
              for (const c of checks) {
                suggestions.push({
                  domain: c.domain,
                  chain: provider.chain,
                  tld,
                  category: cat.get(c.domain.slice(0, -tld.length)) ?? null,
                  available: c.available,
                  price: c.price,
                  currency: provider.currency,
                  price_xrp: null,
                  register_url: c.available ? provider.links.register(c.domain) : null,
                });
              }
            } catch (err) {
              notes.push(`${provider.brand}: ${toErrorResult(err).content[0].text}`);
            }
          }
        }

        // Each part is already bounded by `limit` (per TLD family).
        return jsonResult({ query, count: suggestions.length, suggestions, ...(notes.length ? { notes } : {}) });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
