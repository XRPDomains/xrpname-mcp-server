/**
 * ProviderRegistry - routes names to the provider that serves their TLD and
 * fans address-based queries out to every chain.
 */
import { parseDomain, type ValidDomain } from '../lib/domain-validator.js';
import { McpToolError } from '../lib/errors.js';
import type { ChainId, NameProvider } from './types.js';

export interface RoutedDomain extends ValidDomain {
  provider: NameProvider;
}

export type RouteResult = ({ ok: true } & RoutedDomain) | { ok: false; input: string; reason: string };

export interface FanOutResult<T> {
  results: Array<{ provider: NameProvider; value: T }>;
  /** Providers that failed this call (other chains still answered). */
  errors: Array<{ chain: ChainId; brand: string; error: string }>;
  /** Providers not configured on this server. */
  skipped: Array<{ chain: ChainId; brand: string; reason: string }>;
}

export class ProviderRegistry {
  constructor(readonly providers: readonly NameProvider[]) {
    if (providers.length === 0) throw new Error('ProviderRegistry needs at least one provider');
  }

  /** Refresh dynamic provider data (e.g. XRPL TLDs from app.config.json). Never throws. */
  async refresh(): Promise<void> {
    await Promise.all(this.providers.map((p) => (p.refresh ? p.refresh().catch(() => undefined) : undefined)));
  }

  /** Every TLD any provider claims (ready or not), so names never mis-parse as subnames. */
  tlds(): string[] {
    return [...new Set(this.providers.flatMap((p) => [...p.tlds()]))];
  }

  forTld(tld: string): NameProvider | undefined {
    const t = tld.toLowerCase();
    return this.providers.find((p) => p.tlds().includes(t));
  }

  byChain(chain: ChainId): NameProvider | undefined {
    return this.providers.find((p) => p.chain === chain);
  }

  /** Parse + validate a name and attach its provider. */
  route(raw: string): RouteResult {
    const parsed = parseDomain(raw, this.tlds());
    if (!parsed.ok) return parsed;
    const provider = this.forTld(parsed.tld);
    if (!provider) return { ok: false, input: raw, reason: `Unsupported TLD ${parsed.tld}` };
    if (parsed.isSubname && !provider.supportsSubnames) {
      return { ok: false, input: raw, reason: `${provider.brand} (${parsed.tld}) does not support subnames` };
    }
    return { ...parsed, provider };
  }

  /** Route or throw INVALID_INPUT. */
  require(raw: string): RoutedDomain {
    const r = this.route(raw);
    if (!r.ok) {
      throw new McpToolError('INVALID_INPUT', `Domain "${raw}" is not valid - ${r.reason}. Supported: ${this.describeTlds()}.`);
    }
    ensureReady(r.provider, r.tld);
    return r;
  }

  /** Group routed names by provider, preserving input order inside each group. */
  group(names: RoutedDomain[]): Map<NameProvider, RoutedDomain[]> {
    const m = new Map<NameProvider, RoutedDomain[]>();
    for (const n of names) {
      const list = m.get(n.provider) ?? [];
      list.push(n);
      m.set(n.provider, list);
    }
    return m;
  }

  /**
   * Run `fn` on every ready provider (optionally one chain). One chain failing
   * never hides the others: failures are reported in `errors`.
   */
  async fanOut<T>(chain: ChainId | 'all', fn: (p: NameProvider) => Promise<T>): Promise<FanOutResult<T>> {
    await this.refresh();
    const out: FanOutResult<T> = { results: [], errors: [], skipped: [] };
    const targets = this.providers.filter((p) => chain === 'all' || p.chain === chain);
    await Promise.all(
      targets.map(async (p) => {
        const st = p.status();
        if (!st.ready) {
          out.skipped.push({ chain: p.chain, brand: p.brand, reason: st.reason ?? 'not configured' });
          return;
        }
        try {
          out.results.push({ provider: p, value: await fn(p) });
        } catch (err) {
          out.errors.push({ chain: p.chain, brand: p.brand, error: errorText(err) });
        }
      }),
    );
    // Stable order: registry order, not completion order.
    out.results.sort((a, b) => this.providers.indexOf(a.provider) - this.providers.indexOf(b.provider));
    return out;
  }

  /** Human list of TLDs per provider, e.g. ".xrp, .xrpl (XRPName on XRPL); .xah (XahauName on Xahau)". */
  describeTlds(): string {
    return this.providers.map((p) => `${p.tlds().join(', ')} (${p.brand} on ${p.chainLabel})`).join('; ');
  }

  /** Chain ids for tool input enums. */
  chains(): ChainId[] {
    return this.providers.map((p) => p.chain);
  }

  summary(): Array<{ id: string; brand: string; chain: ChainId; tlds: string[]; ready: boolean; reason: string | null }> {
    return this.providers.map((p) => {
      const st = p.status();
      return { id: p.id, brand: p.brand, chain: p.chain, tlds: [...p.tlds()], ready: st.ready, reason: st.reason };
    });
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.providers.map((p) => p.close()));
  }
}

/** Throw TLD_NOT_CONFIGURED when the provider can't serve requests on this server. */
export function ensureReady(p: NameProvider, tld: string): void {
  const st = p.status();
  if (!st.ready) {
    throw new McpToolError(
      'TLD_NOT_CONFIGURED',
      `${tld} names (${p.brand} on ${p.chainLabel}) are not available on this server: ${st.reason ?? 'not configured'}`,
    );
  }
}

function errorText(err: unknown): string {
  if (err instanceof McpToolError) return `[${err.code}] ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}
