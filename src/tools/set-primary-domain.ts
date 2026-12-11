/**
 * set_primary_domain - LINK. Returns where to set a name as the wallet's
 * primary. The change is made in the registry's app and signed by the wallet
 * (XRPName: authenticated backend + wallet; XahauName: on-chain resolver call).
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toErrorResult } from '../lib/errors.js';
import type { Deps } from '../types/deps.js';
import { readOnly } from '../lib/tool-meta.js';
import { jsonResult } from './_shared.js';

export function registerSetPrimaryDomain(server: McpServer, deps: Deps): void {
  server.registerTool(
    'set_primary_domain',
    {
      description:
        "Get the link to set a domain as your wallet's primary (the name shown by default for your address). " +
        `Supported TLDs: ${deps.providers.describeTlds()}. ` +
        'Setting primary is completed in the app - your wallet signs there ' +
        '(the MCP does NOT build or broadcast the transaction). ' +
        'Use when the user says "make X.xrp my primary" or "set X.xah as my main name". ' +
        'The wallet must already own the domain.',
      inputSchema: {
        domain: z.string().describe('The domain to set as primary, e.g. "alice.xrp" or "alice.xah".'),
      },
      annotations: readOnly('Set primary domain (returns a signing link)'),
    },
    async ({ domain }) => {
      try {
        await deps.providers.refresh();
        const name = deps.providers.require(domain);
        const p = name.provider;
        const manageUrl = p.links.manage();
        return jsonResult({
          domain: name.domain,
          chain: p.chain,
          manage_url: manageUrl,
          instructions: manageUrl
            ? `Open manage_url and set "${name.domain}" as your primary name. The app submits the change and ` +
              'your connected wallet signs it there - no key or transaction passes through this server. ' +
              'You must already own the domain.'
            : `Set "${name.domain}" as primary in a ${p.brand}-compatible wallet or app on ${p.chainLabel} ` +
              '(an on-chain resolver update signed by the owner wallet). No key or transaction passes through ' +
              'this server. You must already own the domain.',
        });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
