/**
 * register_domain - READ/LINK. Returns how to register a name rather than
 * building a payment in the MCP: the registry's own app creates the order and
 * the user's wallet signs there (XRPName: xrpdomains.xyz; XahauName: the
 * configured XahauName app / a compatible wallet).
 *
 * WHY A LINK, NOT A *_tx: registration needs a backend order (XRPL) or a
 * URIToken buy + claim bound to an exact quoted price (Xahau). Getting that
 * wrong on mainnet means real funds spent with no name. The apps already own
 * those flows, so we delegate to them.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toErrorResult } from '../lib/errors.js';
import type { Deps } from '../types/deps.js';
import { readOnly } from '../lib/tool-meta.js';
import { jsonResult } from './_shared.js';

export function registerRegisterDomain(server: McpServer, deps: Deps): void {
  server.registerTool(
    'register_domain',
    {
      description:
        'Get the link and current price to register a domain. ' +
        `Supported TLDs: ${deps.providers.describeTlds()}. ` +
        'Registration is completed in the browser/wallet - the app handles the order and the user signs ' +
        'there (the MCP does NOT build or broadcast the payment). ' +
        'Use when the user says "register X.xrpfi" or "buy X.xah". Pass refcode if a referral applies (XRPL).',
      inputSchema: {
        domain: z.string().describe('The domain to register, e.g. "coolname.xrpfi" or "coolname.xah".'),
        refcode: z.string().optional().describe('Optional referral code to embed in the registration link (XRPL).'),
      },
      annotations: readOnly('Register domain (returns a signing link)'),
    },
    async ({ domain, refcode }) => {
      try {
        await deps.providers.refresh();
        const name = deps.providers.require(domain);
        const p = name.provider;
        const [check] = await p.checkDomains([name]);

        if (!check || !check.available) {
          return jsonResult({
            domain: name.domain,
            chain: p.chain,
            available: false,
            stage: check?.stage ?? null,
            owner: check?.owner ?? null,
            message:
              check?.stage === 'registered' || check?.owner
                ? `"${name.domain}" is already registered - it can't be registered again.`
                : !check || check.stage === 'unknown'
                  ? `Availability of "${name.domain}" could not be verified right now - please try again shortly.`
                  : `"${name.domain}" can't be registered right now (stage: ${check.stage}).`,
            ...(check?.extra?.note ? { note: check.extra.note } : {}),
            profile_url: p.links.profile(name.domain),
          });
        }

        const registerUrl = p.links.register(name.domain, refcode);
        const priceText = check.price != null ? `~${check.price} ${p.currency}` : 'the price shown in the app';
        const instructions = registerUrl
          ? `Open register_url to complete registration with ${p.brand}. The app creates the order and your ` +
            `connected wallet signs the payment there - no key or payment passes through this server. ` +
            `Price: ${priceText} (final amount is confirmed in the app).`
          : `Register "${name.domain}" in a ${p.brand}-compatible wallet or app on ${p.chainLabel}: it is an ` +
            `on-chain purchase signed by your wallet (buy, then claim). Price: ${priceText} plus network fees. ` +
            'No key or payment passes through this server.';

        return jsonResult({
          domain: name.domain,
          chain: p.chain,
          available: true,
          price: check.price,
          currency: p.currency,
          list_price: check.list_price,
          discount: check.discount,
          ...(check.extra ?? {}),
          tld: name.tld,
          length: name.length,
          register_url: registerUrl,
          instructions,
        });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
