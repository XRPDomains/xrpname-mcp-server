/**
 * check_domains - READ. Batch 1-25 names: availability + price + owner.
 * Names are routed by TLD to their provider (XRPName on XRPL, XahauName on
 * Xahau, ...); each provider answers its own batch.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toErrorResult } from '../lib/errors.js';
import { ensureReady, type RoutedDomain } from '../providers/registry.js';
import type { NameCheck, NameProvider } from '../providers/types.js';
import type { Deps } from '../types/deps.js';
import { readOnly } from '../lib/tool-meta.js';
import { jsonResult } from './_shared.js';

/** Flatten one provider row into the tool's result row. Exported for tests. */
export function toCheckRow(d: RoutedDomain, c: NameCheck): Record<string, unknown> {
  const p = d.provider;
  return {
    domain: c.domain,
    chain: p.chain,
    available: c.available,
    stage: c.stage,
    price: c.price,
    currency: p.currency,
    list_price: c.list_price,
    discount: c.discount,
    ...(c.extra ?? {}),
    owner: c.owner,
    token_id: c.token_id,
    profile: c.profile,
    web_url: c.web_url,
    length: d.length,
    tld: d.tld,
    is_subname: d.isSubname,
  };
}

export function registerCheckDomains(server: McpServer, deps: Deps): void {
  server.registerTool(
    'check_domains',
    {
      description:
        'Check 1 to 25 domain names for registration status and cost. ' +
        'Use for questions like "is <name>.xrp taken?", "how much does <name>.xah cost?", ' +
        '"who owns <name>.xrp?", or to verify availability before registering. ' +
        `Supported TLDs: ${deps.providers.describeTlds()}. A name without a TLD defaults to .xrp. ` +
        'Each result states its chain and the price in that chain\'s currency (XRP on XRPL with the ' +
        'current promotion applied and an RLUSD equivalent when enabled; XAH on Xahau), the owner if ' +
        'registered, and a web URL to continue. Also returns invalid_domains for inputs that fail validation.',
      inputSchema: {
        domains: z
          .array(z.string())
          .min(1)
          .max(25)
          .describe('List of names to check. Each may include or omit the TLD; defaults to .xrp.'),
      },
      annotations: readOnly('Check domains'),
    },
    async ({ domains }) => {
      try {
        await deps.providers.refresh();
        const invalid: Array<{ input: string; reason: string }> = [];
        const routed: RoutedDomain[] = [];
        for (const raw of domains) {
          const r = deps.providers.route(raw);
          if (r.ok) routed.push(r);
          else invalid.push({ input: r.input, reason: r.reason });
        }

        const rows = new Map<string, Record<string, unknown>>();
        const errors: Array<{ chain: string; domains: string[]; error: string }> = [];
        let firstError: unknown = null;
        await Promise.all(
          [...deps.providers.group(routed)].map(async ([provider, names]: [NameProvider, RoutedDomain[]]) => {
            try {
              ensureReady(provider, names[0]?.tld ?? '');
              const checks = await provider.checkDomains(names);
              const byDomain = new Map(checks.map((c) => [c.domain, c]));
              for (const d of names) {
                const c = byDomain.get(d.domain);
                if (c) rows.set(d.domain, toCheckRow(d, c));
              }
            } catch (err) {
              firstError ??= err;
              const e = toErrorResult(err).content[0].text;
              errors.push({ chain: provider.chain, domains: names.map((n) => n.domain), error: e });
            }
          }),
        );

        // Keep input order; de-duplicate repeated names.
        const seen = new Set<string>();
        const results = routed
          .filter((d) => !seen.has(d.domain) && seen.add(d.domain))
          .map((d) => rows.get(d.domain))
          .filter((r): r is Record<string, unknown> => !!r);

        if (results.length === 0 && errors.length > 0 && invalid.length === 0) {
          return toErrorResult(firstError);
        }
        return jsonResult({
          results,
          invalid_domains: invalid,
          ...(errors.length ? { errors } : {}),
        });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
