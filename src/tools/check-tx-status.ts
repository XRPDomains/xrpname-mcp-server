/**
 * check_tx_status - READ. Validation status of a transaction by hash, on XRPL
 * (default) or Xahau.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpToolError, toErrorResult } from '../lib/errors.js';
import { ensureReady } from '../providers/registry.js';
import type { ChainId } from '../providers/types.js';
import type { Deps } from '../types/deps.js';
import { readOnly } from '../lib/tool-meta.js';
import { jsonResult } from './_shared.js';

export function registerCheckTxStatus(server: McpServer, deps: Deps): void {
  const chains = deps.providers.chains();
  server.registerTool(
    'check_tx_status',
    {
      description:
        'Check the validation status of a transaction by hash on XRPL (default) or Xahau (chain="xahau", ' +
        'e.g. for .xah purchases). Returns status (pending, validated, failed, not_found) and engine result code.',
      inputSchema: {
        tx_hash: z
          .string()
          .regex(/^[A-Fa-f0-9]{64}$/, 'must be a 64-char hex transaction hash')
          .describe('64-character hex transaction hash'),
        chain: z
          .enum(chains as [string, ...string[]])
          .default(chains[0] as string)
          .describe(`Ledger to query: ${chains.map((c) => `"${c}"`).join(', ')}.`),
      },
      annotations: readOnly('Check transaction status'),
    },
    async ({ tx_hash, chain }) => {
      try {
        const p = deps.providers.byChain(chain as ChainId);
        if (!p) throw new McpToolError('INVALID_INPUT', `Unknown chain "${chain}".`);
        ensureReady(p, p.tlds().join('/'));
        const hash = tx_hash.toUpperCase();
        const result = await p.getTxStatus(hash);
        return jsonResult({ ...result, chain: p.chain, explorer_url: p.links.explorerTx(hash) });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
