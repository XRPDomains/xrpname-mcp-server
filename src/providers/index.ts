/**
 * Provider wiring. To support a new naming system / chain, implement
 * NameProvider (see ./types.ts) and add it to the list below - tools pick it up
 * automatically through the registry.
 */
import type { Config } from '../config.js';
import type { XrpDomainsApi } from '../clients/xrpdomains-api.js';
import type { XrplClient } from '../clients/xrpl-client.js';
import { ProviderRegistry } from './registry.js';
import { XrplNameProvider } from './xrpl-provider.js';
import { XahauNameProvider } from './xahau-provider.js';

export function createProviders(config: Config, api: XrpDomainsApi, xrpl: XrplClient): ProviderRegistry {
  return new ProviderRegistry([
    // First provider = default for names typed without a TLD (".xrp").
    new XrplNameProvider(api, xrpl, config.webBase),
    new XahauNameProvider(config.xahau),
  ]);
}

export { ProviderRegistry } from './registry.js';
export type { NameProvider, ChainId } from './types.js';
