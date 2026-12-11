# ADR 0001 - Name providers: one MCP, many TLDs and chains

- Status: accepted
- Date: 2026-12-11
- Applies to: v0.4.0+

## Context

The MCP started as XRPName-only: every tool called the xrpdomains.xyz REST API
and the TLD list (`.xrp .xrpl .xrpfi .rlusd`) was hardcoded in the validator,
tool descriptions and pricing. Adding `.xah` (XahauName on Xahau) brings a
second naming system with a different data source (on-chain reads through
`@xahauname/sdk`), a different currency (XAH), a different token type
(URIToken) and a different registration lifecycle. More TLDs and chains will
follow, so the tools must stop knowing which backend serves a name.

## Decision

Introduce a **name-provider layer** between tools and backends.

```
tool ──► ProviderRegistry ──► NameProvider (XRPName / XRPL)     ──► xrpdomains.xyz API + XRPL node
            │  route by TLD   └► NameProvider (XahauName / Xahau) ──► @xahauname/sdk ──► Xahau ledger
            └─ fan out by address (portfolio, resolve, pending)
```

- `src/providers/types.ts` - the `NameProvider` contract: chain metadata
  (`chain`, `currency`, `supportsSubnames`, `supportsHistory`), `tlds()`,
  `status()`, links, and the operations tools need (`checkDomains`,
  `getProfile`, `getOwnedNames`, `getPendingOps`, `getOrderStatus`,
  `getTxStatus`). Results are chain-neutral; chain-specific legacy fields go in
  `extra` (e.g. `price_xrp`, `nftoken_id` for XRPL; `price_xah`, `uritoken_id`
  for Xahau).
- `src/providers/registry.ts` - `ProviderRegistry`:
  - `route(name)` parses with the union of all providers' TLDs (longest suffix
    first) and attaches the provider; enforces per-provider subname support.
  - `require(name)` also throws `TLD_NOT_CONFIGURED` when the provider exists
    but is not ready (e.g. Xahau mainnet deployment missing).
  - `fanOut(chain|'all', fn)` runs address-based queries on every ready
    provider; a failing chain is reported in `chains[]`, never hides the others.
  - `describeTlds()` feeds tool descriptions, so agents always see the live list.
- `src/providers/xrpl-provider.ts`, `src/providers/xahau-provider.ts` - the two
  implementations. `src/providers/index.ts` is the single wiring point.

Name-based tools route one name (or a batch grouped by provider).
Address-based tools take an optional `chain` filter (`all` by default) and
return a per-chain status block. `check_tx_status` takes `chain`.

Every provider reports `status()`; providers are registered even when not
configured, so their TLDs still parse correctly (no `alice.xah` silently
becoming the subname `alice.xah.xrp`) and users get a clear error.

## How to add a TLD

| Case | Work |
|------|------|
| New TLD on XRPName (XRPL) | None in code. Activate it in `app.config.json` (`pricing.tlds`). The XRPL provider refreshes its TLD list and prices from the site config (10 min cache); update `src/lib/pricing-snapshot.ts` with `npm run sync:pricing`. |
| New TLD on XahauName (Xahau) | None in code. Add it to `XAHAUNAME_TLDS` (e.g. `.xah,.hooks`) once the TLD is enabled on-chain; the SDK quote reports `tldEnabled`. |
| New naming system or chain (e.g. an EVM name service) | Implement `NameProvider` in `src/providers/<name>-provider.ts`, add its settings to `config.ts`, register it in `src/providers/index.ts`, extend `ChainId`. Add unit tests with a fake client like `test/unit/providers.test.ts`. No tool changes. |

Checklist for a new provider:

1. `tlds()` returns lowercase TLDs with a leading dot; `status()` explains any
   missing configuration instead of throwing.
2. Map backend/SDK errors to `McpToolError` codes (`INVALID_INPUT`,
   `*_NETWORK_ERROR`, `BACKEND_UNAVAILABLE`); never leak secrets in messages.
3. Prices in the chain's native currency (`currency`), numbers not bigint.
4. Write actions stay links (`links.register`, `links.manage`): the MCP never
   builds or signs payments (see ADR in `docs/ARCHITECTURE.md`, read-only +
   web-link).
5. Keep reads that belong together on one ledger snapshot where the backend
   supports it.

## Consequences

- Tools are chain-agnostic; the XRPL behaviour and response fields are
  unchanged (new fields: `chain`, `currency`, `price`, `list_price`,
  `discount`, `stage`, `token_id`, `chains`, `primaries`).
- Pricing for XRPL now has one source: the live `pricing` block of
  `/config/app.config.json`, with a bundled snapshot fallback; the old
  multiplier mirror and the `PRICING_*` env vars are gone.
- The x402 registration adapter still only accepts XRPL TLDs (it calls the
  parser without the registry list).
- XahauName needs its public mainnet `clientDeployment`; without it `.xah`
  returns `TLD_NOT_CONFIGURED` and everything else keeps working.
