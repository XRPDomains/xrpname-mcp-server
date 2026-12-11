/** Helpers shared by the tool handlers. */
import { z } from 'zod';
import type { FanOutResult } from '../providers/registry.js';
import type { Deps } from '../types/deps.js';

export function jsonResult(payload: Record<string, unknown>): {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
} {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
}

/** `chain` input for address-based tools: one chain or all of them. */
export function chainFilterSchema(deps: Deps) {
  const chains = deps.providers.chains();
  return z
    .enum(['all', ...chains] as [string, ...string[]])
    .default('all')
    .describe(`Which chain to query: ${chains.map((c) => `"${c}"`).join(', ')} or "all" (default).`);
}

/** Per-chain outcome block for fan-out tools. */
export function chainReport<T>(
  fan: FanOutResult<T>,
  count: (value: T) => number,
): Array<Record<string, unknown>> {
  return [
    ...fan.results.map((r) => ({ chain: r.provider.chain, brand: r.provider.brand, status: 'ok', count: count(r.value) })),
    ...fan.errors.map((e) => ({ chain: e.chain, brand: e.brand, status: 'error', error: e.error })),
    ...fan.skipped.map((s) => ({ chain: s.chain, brand: s.brand, status: 'not_configured', reason: s.reason })),
  ];
}
