/**
 * Transaction status mapping shared by XRPL and Xahau (both rippled-family
 * ledgers answer the `tx` command with the same shape).
 */
export type TxStatus = 'validated' | 'failed' | 'pending' | 'not_found';

export interface TxStatusResult {
  tx_hash: string;
  status: TxStatus;
  engine_result: string | null;
  validated: boolean;
  ledger_index: number | null;
}

/** Map a `tx` command result to the tool shape. */
export function txStatusFromResult(txHash: string, result: Record<string, unknown>): TxStatusResult {
  const validated = result.validated === true;
  const meta = result.meta as { TransactionResult?: string } | undefined;
  const engine = meta?.TransactionResult ?? null;
  const status: TxStatus = !validated ? 'pending' : engine === 'tesSUCCESS' ? 'validated' : 'failed';
  return {
    tx_hash: txHash,
    status,
    engine_result: engine,
    validated,
    ledger_index: typeof result.ledger_index === 'number' ? result.ledger_index : null,
  };
}

export function txNotFound(txHash: string): TxStatusResult {
  return { tx_hash: txHash, status: 'not_found', engine_result: null, validated: false, ledger_index: null };
}

export function isTxNotFoundError(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err);
  return msg.includes('txnNotFound') || msg.includes('Transaction not found');
}
