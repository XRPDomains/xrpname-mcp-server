/**
 * Builds the shared dependency container.
 */
import { loadConfig, type Config } from './config.js';
import { createCache } from './clients/cache.js';
import { XrpDomainsApi } from './clients/xrpdomains-api.js';
import { XrplClient } from './clients/xrpl-client.js';
import { createProviders } from './providers/index.js';
import type { Deps } from './types/deps.js';

export function buildDeps(config: Config = loadConfig()): Deps {
  const cache = createCache(config.redisUrl);
  const api = new XrpDomainsApi(config.apiBase, cache);
  const xrpl = new XrplClient(config.xrplWssUrl);
  const providers = createProviders(config, api, xrpl);
  return {
    config,
    cache,
    api,
    xrpl,
    providers,
    // Buoc 0-2: DEV_ADDRESS stands in for the OAuth-authenticated address.
    authAddress: config.devAddress,
  };
}

export async function closeDeps(deps: Deps): Promise<void> {
  // Providers own their chain connections (XRPL client included).
  await Promise.allSettled([deps.cache.close(), deps.providers.close()]);
}
