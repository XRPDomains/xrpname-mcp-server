/**
 * XahauName on Xahau (.xah, plus XAHAUNAME_TLDS) via @xahauname/sdk.
 *
 * All reads go straight to the Xahau ledger through the SDK's verified read
 * facade (`client.read.*`), pinned to one validated ledger where several reads
 * belong together. The MCP stays read-only: registration and primary changes
 * return links (when configured) - the user's wallet signs in the app.
 *
 * Mainnet needs the public clientDeployment; the SDK only bundles testnet.
 * Source, in order: XAHAUNAME_DEPLOYMENT (inline) > XAHAUNAME_DEPLOYMENT_FILE >
 * XAHAUNAME_DEPLOYMENT_URL (default https://xrpdomains.xyz/xah/mainnet-client.json,
 * fetched on refresh() and validated against the selected network). Until one
 * loads, the provider reports not-ready and .xah requests fail with
 * TLD_NOT_CONFIGURED, while XRPL keeps working.
 */
import { XahauNameClient, resolveNetworkConfig, XAHAU_NETWORKS } from '@xahauname/sdk';
import type { XahauNameConfig } from '@xahauname/sdk';
import { unwrapDeployment, type XahauSettings } from '../config.js';
import { fetchWithTimeout } from '../lib/http.js';
import type { ValidDomain } from '../lib/domain-validator.js';
import { McpToolError } from '../lib/errors.js';
import { mapLimit } from '../lib/async.js';
import { txStatusFromResult, txNotFound, isTxNotFoundError, type TxStatusResult } from '../lib/tx-status.js';
import type { PortfolioEntry } from '../lib/portfolio.js';
import type {
  DomainProfile,
  NameCheck,
  NameProvider,
  OrderStatus,
  OwnedNames,
  PendingOps,
  ProviderLinks,
  ProviderStatus,
} from './types.js';

/** The slice of XahauNameClient this provider uses (lets tests pass a fake). */
export type XahauReader = Pick<
  XahauNameClient,
  'connect' | 'disconnect' | 'isConnected' | 'read' | 'listIncomingDomains' | 'rawClient'
>;

export type XahauClientFactory = (cfg: XahauNameConfig) => XahauReader;
/** Loads JSON from a URL (injectable for tests). */
export type JsonLoader = (url: string) => Promise<unknown>;

const DEPLOYMENT_FETCH_TIMEOUT_MS = 10_000;
/** Minimum gap between deployment fetch retries after a failure. */
const DEPLOYMENT_RETRY_MS = 30_000;

const defaultLoader: JsonLoader = async (url) => {
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, DEPLOYMENT_FETCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

const QUOTE_CONCURRENCY = 5;
const NAMES_PAGE_SIZE = 100;
const MAX_NAME_PAGES = 20;
const DROPS_PER_XAH = 1_000_000;

export class XahauNameProvider implements NameProvider {
  readonly id = 'xahauname';
  readonly brand = 'XahauName';
  readonly chain = 'xahau' as const;
  readonly chainLabel = 'Xahau';
  readonly currency = 'XAH';
  readonly supportsSubnames = false;
  readonly supportsHistory = false;
  readonly links: ProviderLinks;

  private sdkConfig: XahauNameConfig | null;
  private state: ProviderStatus;
  private client: XahauReader | null = null;
  /** URL still to fetch the deployment from (null once loaded or not applicable). */
  private pendingUrl: string | null = null;
  private lastAttempt = 0;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly settings: XahauSettings,
    private readonly factory: XahauClientFactory = (cfg) => new XahauNameClient(cfg),
    private readonly loadJson: JsonLoader = defaultLoader,
  ) {
    const { cfg, state } = resolveSdkConfig(settings);
    this.sdkConfig = cfg;
    this.state = state;
    if (!cfg && settings.enabled && !settings.deployment && !settings.deploymentError && settings.deploymentUrl) {
      this.pendingUrl = settings.deploymentUrl;
      this.state = { ready: false, reason: `the XahauName deployment has not been loaded yet from ${settings.deploymentUrl}` };
    }
    const explorer = XAHAU_NETWORKS[settings.network].explorer;
    this.links = {
      register: (domain) => fill(settings.registerUrl, { domain }),
      profile: (domain) => fill(settings.profileUrl, { domain }),
      manage: () => settings.manageUrl,
      lookup: (address) => fill(settings.lookupUrl, { address }),
      explorerAccount: () => null,
      explorerTx: (hash) => (explorer ? `${explorer}${encodeURIComponent(hash)}` : null),
    };
  }

  tlds(): readonly string[] {
    return this.settings.tlds;
  }

  status(): ProviderStatus {
    return this.state;
  }

  /** Fetch the deployment from its URL if still pending (throttled after failures). */
  async refresh(): Promise<void> {
    if (!this.pendingUrl) return;
    if (this.loading) return this.loading;
    if (this.lastAttempt && Date.now() - this.lastAttempt < DEPLOYMENT_RETRY_MS) return;
    this.lastAttempt = Date.now();
    const url = this.pendingUrl;
    this.loading = (async () => {
      try {
        const raw = await this.loadJson(url);
        const deployment = validateDeployment(raw, this.settings.network);
        const { cfg, state } = resolveSdkConfig({ ...this.settings, deployment });
        this.sdkConfig = cfg;
        this.state = state;
        if (cfg) this.pendingUrl = null;
      } catch (err) {
        this.state = {
          ready: false,
          reason: `could not load the XahauName deployment from ${url}: ${(err as Error).message} (will retry)`,
        };
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  async checkDomains(names: ValidDomain[]): Promise<NameCheck[]> {
    return this.call(async (c) =>
      mapLimit(names, QUOTE_CONCURRENCY, async (d): Promise<NameCheck> => {
        const q = await c.read.getQuote({ name: d.domain });
        const stage = q.status.stage;
        const purchasable = stage === 'available' && q.tldEnabled && !q.issuancePaused;
        const priceXah = purchasable ? dropsToXah(q.priceDrops) : null;
        let owner = q.status.owner ?? q.status.tokenOwner ?? null;
        if (!owner && stage === 'claimed') owner = await c.read.getOwner({ name: d.domain });
        const tokenId = stage === 'available' ? null : q.status.uritokenId || null;
        const extra: Record<string, unknown> = {
          price_xah: priceXah,
          price_drops: purchasable ? q.priceDrops.toString() : null,
          uritoken_id: tokenId,
        };
        if (stage === 'available' && !purchasable) {
          extra.note = !q.tldEnabled
            ? `${d.tld} registrations are not enabled yet.`
            : 'Registrations are paused right now.';
        }
        return {
          domain: d.domain,
          available: purchasable,
          stage: stage === 'claimed' ? 'registered' : stage,
          price: priceXah,
          list_price: priceXah,
          discount: null,
          owner,
          token_id: tokenId,
          profile: null,
          web_url: purchasable ? this.links.register(d.domain) : this.links.profile(d.domain),
          extra,
        };
      }),
    );
  }

  async getProfile(name: ValidDomain): Promise<DomainProfile> {
    return this.call(async (c) => {
      const snap = await c.read.snapshot();
      const [p, rec] = await Promise.all([
        snap.getProfile({ name: name.domain }),
        snap.getRecords({ name: name.domain }),
      ]);
      if (!p && !rec) {
        return { exists: false, owner: null, token_id: null, profile: null, addresses: null, history: null };
      }
      const fp = p?.profile;
      return {
        exists: true,
        owner: fp?.owner ?? rec?.owner ?? null,
        token_id: p?.tokenId ?? null,
        profile: fp
          ? { ...fp.texts, is_primary: fp.primary, locked: fp.locked, minted_at: fp.mintedAt ?? null }
          : rec
            ? { ...rec.texts }
            : null,
        addresses: rec?.addresses ?? null,
        history: null,
        extra: {
          uritoken_id: p?.tokenId ?? null,
          token_uri: p?.uri ?? null,
          content_uri: rec?.contentURI ?? null,
          transfer_offer: p?.transferOffer ?? null,
          ledger_hash: p?.ledgerHash ?? rec?.ledgerHash ?? null,
        },
      };
    });
  }

  async getOwnedNames(address: string): Promise<OwnedNames> {
    return this.call(async (c) => {
      const snap = await c.read.snapshot();
      const entries: PortfolioEntry[] = [];
      let cursor: string | undefined;
      let truncated = false;
      for (let page = 0; ; page++) {
        if (page >= MAX_NAME_PAGES) {
          truncated = true;
          break;
        }
        const r = await snap.getNames({ address, cursor, limit: NAMES_PAGE_SIZE });
        for (const it of r.items) {
          entries.push({
            domain: it.domain,
            nftokenId: it.tokenId || null,
            isPrimary: it.primary === true,
            imageUrl: null,
            mintedAt: typeof it.mintedAt === 'number' ? it.mintedAt : null,
          });
        }
        if (!r.nextCursor) break;
        cursor = r.nextCursor;
      }
      const primary = entries.length ? await snap.getName({ address }) : null;
      return { entries, primaryDomain: primary, reportedTotal: null, truncated };
    });
  }

  async getPendingOps(address: string): Promise<PendingOps> {
    return this.call(async (c) => {
      await ensureConnected(c);
      const r = await c.listIncomingDomains(address);
      return {
        mint: [],
        incoming: r.offers.map((o) => ({
          domain: o.domain,
          uritoken_id: o.uritokenId,
          sender: o.sender,
          kind: o.kind,
          uri: o.uri ?? null,
        })),
        outgoing: [],
      };
    });
  }

  async getOrderStatus(name: ValidDomain): Promise<OrderStatus | null> {
    return this.call(async (c) => {
      const st = await c.read.getDomain({ name: name.domain });
      if (st.stage === 'available') return null;
      return {
        status: st.stage,
        payment_tx: null,
        offer_id: null,
        mint_tx: null,
        created_at: null,
        raw: {
          stage: st.stage,
          uritoken_id: st.uritokenId || null,
          owner: st.owner ?? null,
          token_owner: st.tokenOwner ?? null,
          recipient: st.recipient ?? null,
          amount_drops: st.amountDrops != null ? st.amountDrops.toString() : null,
          refund_tx: st.refundTxHash ?? null,
          ledger_hash: st.ledgerHash,
        },
      };
    });
  }

  async getTxStatus(hash: string): Promise<TxStatusResult> {
    return this.call(async (c) => {
      await ensureConnected(c);
      try {
        const r = (await c.rawClient.request({ command: 'tx', transaction: hash } as never)) as {
          result: Record<string, unknown>;
        };
        return txStatusFromResult(hash, r.result);
      } catch (err) {
        if (isTxNotFoundError(err)) return txNotFound(hash);
        throw err;
      }
    });
  }

  async isReachable(): Promise<boolean> {
    if (!this.state.ready) return false;
    try {
      await ensureConnected(this.reader());
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    if (c) await c.disconnect().catch(() => {});
  }

  /** Lazily create the shared SDK client. */
  private reader(): XahauReader {
    if (!this.state.ready || !this.sdkConfig) {
      throw new McpToolError(
        'TLD_NOT_CONFIGURED',
        `${this.settings.tlds.join(', ')} names (XahauName on Xahau) are not available on this server: ${this.state.reason}`,
      );
    }
    if (!this.client) this.client = this.factory(this.sdkConfig);
    return this.client;
  }

  /** Run an SDK operation, mapping SDK/RPC failures to tool errors. */
  private async call<T>(fn: (c: XahauReader) => Promise<T>): Promise<T> {
    const c = this.reader();
    try {
      return await fn(c);
    } catch (err) {
      if (err instanceof McpToolError) throw err;
      const msg = (err as Error)?.message ?? String(err);
      if (/invalid|not a valid|LABEL_INVALID|unsupported tld/i.test(msg)) {
        throw new McpToolError('INVALID_INPUT', msg);
      }
      throw new McpToolError('XAHAU_NETWORK_ERROR', `XahauName lookup failed: ${msg}`);
    }
  }
}

/** Resolve the SDK network config from settings, or explain why it can't be used. */
export function resolveSdkConfig(settings: XahauSettings): { cfg: XahauNameConfig | null; state: ProviderStatus } {
  if (!settings.enabled) {
    return { cfg: null, state: { ready: false, reason: 'XahauName is disabled (XAHAUNAME_ENABLED=false).' } };
  }
  if (settings.deploymentError) {
    return { cfg: null, state: { ready: false, reason: settings.deploymentError } };
  }
  if (settings.network === 'mainnet' && !settings.deployment) {
    return {
      cfg: null,
      state: {
        ready: false,
        reason:
          'the Xahau mainnet deployment is not configured (set XAHAUNAME_DEPLOYMENT_URL or ' +
          'XAHAUNAME_DEPLOYMENT_FILE to the clientDeployment JSON from the verified installation report).',
      },
    };
  }
  try {
    const cfg = resolveNetworkConfig({
      network: settings.network,
      ...(settings.deployment ? { deployment: settings.deployment as never } : {}),
      ...(settings.wss ? { wss: settings.wss } : {}),
    });
    return { cfg, state: { ready: true, reason: null } };
  } catch (err) {
    return { cfg: null, state: { ready: false, reason: `invalid XahauName configuration: ${(err as Error).message}` } };
  }
}

const HEX64 = /^[0-9A-Fa-f]{64}$/;
const R_ADDRESS = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

/**
 * Check a fetched clientDeployment before trusting it: right network, a classic
 * treasury address and 64-hex namespace / hook hashes. Throws with the reason.
 */
export function validateDeployment(raw: unknown, network: XahauSettings['network']): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a JSON object');
  const d = unwrapDeployment(raw as Record<string, unknown>);
  const expected = XAHAU_NETWORKS[network].networkId;
  if (d.expectedNetworkId !== undefined && Number(d.expectedNetworkId) !== expected) {
    throw new Error(`expectedNetworkId ${String(d.expectedNetworkId)} does not match ${network} (${expected})`);
  }
  if (typeof d.treasury !== 'string' || !R_ADDRESS.test(d.treasury)) throw new Error('invalid treasury address');
  if (d.namespaceId !== undefined && (typeof d.namespaceId !== 'string' || !HEX64.test(d.namespaceId))) {
    throw new Error('invalid namespaceId');
  }
  const hooks = d.hookHashes;
  if (hooks !== undefined) {
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error('invalid hookHashes');
    for (const [k, v] of Object.entries(hooks as Record<string, unknown>)) {
      if (typeof v !== 'string' || !HEX64.test(v)) throw new Error(`invalid hook hash for "${k}"`);
    }
  }
  return d;
}

async function ensureConnected(c: XahauReader): Promise<void> {
  if (!c.isConnected()) await c.connect();
}

/** Drops (bigint) -> XAH with 6 decimals. */
export function dropsToXah(drops: bigint): number {
  const whole = drops / BigInt(DROPS_PER_XAH);
  const frac = drops % BigInt(DROPS_PER_XAH);
  return Number(whole) + Number(frac) / DROPS_PER_XAH;
}

/** Substitute {domain}/{address} into a URL template; null template -> null. */
export function fill(template: string | null, vars: Record<string, string>): string | null {
  if (!template) return null;
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? encodeURIComponent(vars[k] as string) : m));
}
