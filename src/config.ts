/**
 * Env loader + validation. All runtime config flows through here.
 * Spec ref: §13.2
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { parseTrustedProxy, type TrustedProxyConfig } from './lib/client-ip.js';

export interface RateLimitConfig {
  enabled: boolean;
  readPerWindow: number;
  unauthPerWindow: number;
  windowSec: number;
}

export interface AnalyticsConfig {
  enabled: boolean;
  file: string;
  /** When set, `/mcp/stats.json?token=…` returns the detailed snapshot. */
  token: string | null;
}

export interface RegistrationConfig {
  /** Platform contract wallet — mints from here AND is the Payment destination.
   *  Defaults to the treasury address; override if networks-mainnet.js differs. */
  contractAddress: string;
  /** NFT metadata endpoint prefix used to build the NFT URI. */
  nftBaseUri: string;
  network: 'MAINNET' | 'TESTNET';
}

export interface X402Config {
  /** Money path — OFF by default until a testnet dry-run validates the flow. */
  enabled: boolean;
  /** T54 facilitator base URL (verify + settle). */
  facilitatorUrl: string;
  /** SourceTag stamped on the x402 Payment (attribution). */
  sourceTag: number;
  /** TEST ONLY — force a fixed XRP price (e.g. 0.1) for a cheap live run.
   *  0/unset = use real pricing. NOTE: backend re-verifies the paid amount
   *  against pricing.json, so this only works if the backend agrees too. */
  testPriceXrp: number;
  /** JSON-lines journal of payment intents from settlement on (XRP-07). */
  intentsFile: string;
}

/** A USD-pegged IOU offered as an x402 payment asset alongside XRP (RLUSD, USDC…).
 *  Each needs the merchant payTo wallet to hold a trustline to the issuer to
 *  RECEIVE, and the backend createOrder to accept that payment_currency. */
export interface StableAssetConfig {
  enabled: boolean;
  issuer: string; // IOU issuer (mainnet)
  currencyCode: string; // 40-hex currency code
}

export interface GatewayConfig {
  /** x402 Gateway (Phase 1, pay-only, multi-tenant). */
  enabled: boolean;
  /** JSON file of project configs (payTo + price). A dashboard writes it later. */
  projectsFile: string;
}

/** XahauName (.xah on Xahau) - served through @xahauname/sdk. */
export interface XahauSettings {
  enabled: boolean;
  network: 'mainnet' | 'testnet';
  /** Optional WebSocket override (defaults to the SDK network preset). */
  wss: string | null;
  /** Public clientDeployment {treasury, namespaceId, hookHashes, expectedNetworkId}.
   *  Required on mainnet (the SDK bundles only the testnet deployment). */
  deployment: Record<string, unknown> | null;
  /** Why `deployment` could not be loaded, if it was configured but invalid. */
  deploymentError: string | null;
  /** Where to fetch the clientDeployment JSON when none is given inline / by file
   *  (mainnet default: the copy published on xrpdomains.xyz). */
  deploymentUrl: string | null;
  /** TLDs served by XahauName, with leading dot. */
  tlds: string[];
  /** Link templates for the XahauName web app; `{domain}` / `{address}` are substituted.
   *  Null = no link (tools then explain how to finish in a XahauName-compatible wallet). */
  registerUrl: string | null;
  profileUrl: string | null;
  manageUrl: string | null;
  lookupUrl: string | null;
}

export interface Config {
  apiBase: string;
  xrplWssUrl: string;
  treasuryAddress: string;
  redisUrl: string | null;
  devAddress: string | null;
  logLevel: string;
  port: number;
  /** Bind address. Use 127.0.0.1 behind a reverse proxy (IIS/nginx) so the
   *  Node port is never reachable from the public interface. */
  host: string;
  /** Proxies whose forwarding headers are trusted for the client IP (XRP-05). */
  trustedProxy: TrustedProxyConfig;
  webBase: string;
  rateLimit: RateLimitConfig;
  analytics: AnalyticsConfig;
  registration: RegistrationConfig;
  x402: X402Config;
  rlusd: StableAssetConfig;
  usdc: StableAssetConfig;
  gateway: GatewayConfig;
  xahau: XahauSettings;
}

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && value !== undefined && value !== '' ? n : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(value);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const treasury = env.XRPDOMAINS_TREASURY_ADDRESS ?? 'raAyazbgEkwzLByXipQuPLWFfnsPS1v1q9';
  return {
    apiBase: env.XRPDOMAINS_API_BASE ?? 'https://xrpdomains.xyz',
    xrplWssUrl: env.XRPL_WSS_URL ?? 'wss://xrplcluster.com',
    treasuryAddress: treasury,
    redisUrl: env.REDIS_URL ?? null,
    devAddress: env.DEV_ADDRESS ?? null,
    logLevel: env.LOG_LEVEL ?? 'info',
    port: num(env.PORT, 3000),
    host: env.HOST ?? '0.0.0.0',
    trustedProxy: parseTrustedProxy(env),
    webBase: env.XRPDOMAINS_WEB_BASE ?? 'https://xrpdomains.xyz',
    rateLimit: {
      enabled: bool(env.RATE_LIMIT_ENABLED, true),
      readPerWindow: num(env.RATE_LIMIT_READ_PER_MIN, 60),
      unauthPerWindow: num(env.RATE_LIMIT_UNAUTH_PER_MIN, 30),
      windowSec: num(env.RATE_LIMIT_WINDOW_SEC, 60),
    },
    analytics: {
      enabled: bool(env.MCP_ANALYTICS_ENABLED, true),
      file: env.MCP_ANALYTICS_FILE ?? './data/analytics.json',
      token: env.MCP_STATS_TOKEN ?? null,
    },
    registration: {
      contractAddress: env.XRPDOMAINS_CONTRACT_ADDRESS ?? treasury,
      nftBaseUri:
        env.XRPDOMAINS_NFT_BASE_URI ?? 'https://mainnet.xrpdomains.xyz/api/nftdomains/metadata/',
      network: env.XRPDOMAINS_NETWORK === 'TESTNET' ? 'TESTNET' : 'MAINNET',
    },
    x402: {
      // REAL pricing (site config). testPriceXrp=0 means "use real price"; set
      // X402_TEST_PRICE_XRP>0 only for a cheap throwaway test run.
      // OFF by default (money path); enable explicitly after the review v0.4.1
      // operator checks (docs/reviews/v0.4.1-fixes.md).
      enabled: bool(env.X402_ENABLED, false),
      facilitatorUrl: env.X402_FACILITATOR_URL ?? 'https://xrpl-facilitator-mainnet.t54.ai',
      sourceTag: num(env.X402_SOURCE_TAG, 804681468),
      testPriceXrp: num(env.X402_TEST_PRICE_XRP, 0),
      intentsFile: env.X402_INTENTS_FILE ?? './data/x402-intents.jsonl',
    },
    rlusd: {
      enabled: bool(env.X402_RLUSD_ENABLED, true),
      issuer: env.RLUSD_ISSUER ?? 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De',
      currencyCode: env.RLUSD_CURRENCY_CODE ?? '524C555344000000000000000000000000000000',
    },
    // USDC (Circle, mainnet). OFF until (1) the merchant payTo wallet opens a
    // USDC trustline and (2) the backend createOrder accepts payment_currency=USDC.
    usdc: {
      enabled: bool(env.X402_USDC_ENABLED, false),
      issuer: env.USDC_ISSUER ?? 'rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE',
      currencyCode: env.USDC_CURRENCY_CODE ?? '5553444300000000000000000000000000000000',
    },
    gateway: {
      // OFF by default: still takes invoiceId from the client (see review hand-off).
      enabled: bool(env.GATEWAY_ENABLED, false),
      projectsFile: env.GATEWAY_PROJECTS_FILE ?? './data/gateway-projects.json',
    },
    xahau: loadXahauSettings(env),
  };
}

function str(value: string | undefined): string | null {
  return value !== undefined && value.trim() !== '' ? value.trim() : null;
}

/** Deployment JSON from XAHAUNAME_DEPLOYMENT (inline) or XAHAUNAME_DEPLOYMENT_FILE (path). */
function loadDeployment(env: NodeJS.ProcessEnv): { deployment: Record<string, unknown> | null; error: string | null } {
  const inline = str(env.XAHAUNAME_DEPLOYMENT);
  const file = str(env.XAHAUNAME_DEPLOYMENT_FILE);
  if (!inline && !file) return { deployment: null, error: null };
  try {
    const raw = inline ?? readFileSync(file as string, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { deployment: null, error: 'XahauName deployment must be a JSON object' };
    }
    return { deployment: unwrapDeployment(parsed as Record<string, unknown>), error: null };
  } catch (err) {
    const where = inline ? 'XAHAUNAME_DEPLOYMENT' : `XAHAUNAME_DEPLOYMENT_FILE (${file})`;
    return { deployment: null, error: `Could not read ${where}: ${(err as Error).message}` };
  }
}

/** Accept either the bare clientDeployment or a full report that wraps it. */
export function unwrapDeployment(obj: Record<string, unknown>): Record<string, unknown> {
  return (obj.clientDeployment && typeof obj.clientDeployment === 'object'
    ? obj.clientDeployment
    : obj) as Record<string, unknown>;
}

/** Published mainnet clientDeployment (fetched at startup when nothing else is configured). */
export const DEFAULT_XAHAUNAME_MAINNET_DEPLOYMENT_URL = 'https://xrpdomains.xyz/xah/mainnet-client.json';

export function loadXahauSettings(env: NodeJS.ProcessEnv = process.env): XahauSettings {
  const { deployment, error } = loadDeployment(env);
  const network = env.XAHAUNAME_NETWORK === 'testnet' ? 'testnet' : 'mainnet';
  // XAHAUNAME_DEPLOYMENT_URL=none disables fetching; unset -> mainnet default.
  const urlEnv = str(env.XAHAUNAME_DEPLOYMENT_URL);
  const deploymentUrl =
    deployment || error || urlEnv?.toLowerCase() === 'none'
      ? null
      : (urlEnv ?? (network === 'mainnet' ? DEFAULT_XAHAUNAME_MAINNET_DEPLOYMENT_URL : null));
  const tlds = (str(env.XAHAUNAME_TLDS) ?? '.xah')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .map((t) => (t.startsWith('.') ? t : `.${t}`));
  return {
    enabled: bool(env.XAHAUNAME_ENABLED, true),
    network,
    wss: str(env.XAHAUNAME_WSS),
    deployment,
    deploymentError: error,
    deploymentUrl,
    tlds,
    registerUrl: str(env.XAHAUNAME_REGISTER_URL),
    profileUrl: str(env.XAHAUNAME_PROFILE_URL),
    manageUrl: str(env.XAHAUNAME_MANAGE_URL),
    lookupUrl: str(env.XAHAUNAME_LOOKUP_URL),
  };
}
