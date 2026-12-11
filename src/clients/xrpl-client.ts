/**
 * Lazy XRPL client wrapper. Connects on first use, reconnects if dropped.
 * Used by check_tx_status (Phase 1) and send_signed_tx (Buoc 4).
 */
import { Client } from 'xrpl';
import { McpToolError } from '../lib/errors.js';

import { txStatusFromResult, txNotFound, isTxNotFoundError, type TxStatusResult } from '../lib/tx-status.js';

export type { TxStatus, TxStatusResult } from '../lib/tx-status.js';

export class XrplClient {
  private client: Client;

  constructor(wssUrl: string) {
    this.client = new Client(wssUrl);
  }

  private async ensureConnected(): Promise<Client> {
    if (!this.client.isConnected()) {
      try {
        await this.client.connect();
      } catch {
        throw new McpToolError('XRPL_NETWORK_ERROR', 'Could not connect to the XRPL network.');
      }
    }
    return this.client;
  }

  async getTxStatus(txHash: string): Promise<TxStatusResult> {
    const client = await this.ensureConnected();
    try {
      const r = await client.request({ command: 'tx', transaction: txHash });
      return txStatusFromResult(txHash, r.result as unknown as Record<string, unknown>);
    } catch (err) {
      if (isTxNotFoundError(err)) return txNotFound(txHash);
      if (err instanceof McpToolError) throw err;
      const msg = String((err as Error)?.message ?? err);
      throw new McpToolError('XRPL_NETWORK_ERROR', `XRPL lookup failed: ${msg}`);
    }
  }

  async isReachable(): Promise<boolean> {
    try {
      await this.ensureConnected();
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.client.isConnected()) await this.client.disconnect();
  }
}
