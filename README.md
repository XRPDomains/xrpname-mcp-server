# XRPName MCP Server

[![npm](https://img.shields.io/npm/v/@xrpname/xrpname-mcp?logo=npm&label=npm&color=cb3837)](https://www.npmjs.com/package/@xrpname/xrpname-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-listed-6E56CF)](https://registry.modelcontextprotocol.io/v0/servers?search=xrpname)
[![MCP Sentinel](https://img.shields.io/badge/MCP%20Sentinel-100%2F100%20SAFE-2ea043)](https://mcpsentinel.dev/servers/xrpname)
[![M8ven Score](https://m8ven.ai/badge/mcp/xrpdomains-xrpname-mcp-server-1wexja)](https://m8ven.ai/mcp/xrpdomains-xrpname-mcp-server-1wexja)
[![PulseMCP](https://img.shields.io/badge/PulseMCP-Official-1f6feb)](https://www.pulsemcp.com/servers/xrpname)
[![GitHub stars](https://img.shields.io/github/stars/XRPDomains/xrpname-mcp-server?style=social)](https://github.com/XRPDomains/xrpname-mcp-server)
[![license](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

XRPL and Xahau domains for AI agents. The server exposes the
[XRPDomains](https://xrpdomains.xyz) naming system - `.xrp`, `.xrpl`, `.xrpfi`,
`.rlusd` on XRPL - and [XahauName](https://github.com/XRPDomains/XahauName)
`.xah` names on Xahau over the [Model Context Protocol](https://modelcontextprotocol.io),
so assistants like Claude, Cursor, and Codex can check availability, look up
pricing and profiles, read a wallet's portfolio on both chains, and hand the
user a registration link.

**Read-only + web-link by design.** The server only reads public ledger and
registry data; write actions (register, set primary) return a link the user
opens and signs in their own wallet. No API key, no private key, no
transaction is ever built or held by this server.

## Supported TLDs

| TLDs | Naming system | Chain | Currency | Source |
|------|---------------|-------|----------|--------|
| `.xrp` `.xrpl` `.xrpfi` `.rlusd` (+ any TLD activated in the site config) | XRPName | XRPL | XRP | xrpdomains.xyz API; prices from `/config/app.config.json` |
| `.xah` (+ `XAHAUNAME_TLDS`) | XahauName | Xahau | XAH | Xahau ledger via [`@xahauname/sdk`](https://www.npmjs.com/package/@xahauname/sdk) |

Names are routed by TLD; address tools (`get_portfolio`, `resolve_address`,
`get_pending_offers`) query every chain and accept `chain: "xrpl" | "xahau" | "all"`.
Adding TLDs or chains: see [ADR 0001](./docs/adr/0001-tld-providers.md).

## Tools

| Tool | Kind | What it does |
|------|------|--------------|
| `check_domains` | read | Availability, price, and owner for up to 25 domains at once |
| `recommend_domain` | read | AI name suggestions for a keyword, with availability + price |
| `get_domain_profile` | read | Full profile for a registered domain (owner, records, history) |
| `get_portfolio` | read | All domains held by an XRPL address |
| `resolve_address` | read | Reverse lookup: address → primary XRPName + all owned names |
| `get_pending_offers` | read | Pending buy/sell offers and mints for an address |
| `check_tx_status` | read | Status of an XRPL transaction by hash |
| `check_order_status` | read | Status of a registration order by domain |
| `register_domain` | link | Returns an `xrpdomains.xyz` link to register an available domain |
| `set_primary_domain` | link | Returns a link to set a domain as the address's primary |

## Install

### Hosted (recommended — zero install)

The server runs remotely at `https://xrpdomains.xyz/mcp` (Streamable HTTP, no auth).

```bash
# Claude Code
claude mcp add xrpname-mcp --transport http https://xrpdomains.xyz/mcp
```

Claude Desktop / Cursor — add to the MCP config:

```json
{
  "mcpServers": {
    "xrpname-mcp": { "url": "https://xrpdomains.xyz/mcp", "transport": "http" }
  }
}
```

### Local (this npm package — stdio)

Runs the same tools locally, talking to the public XRPDomains API. No credentials needed.

```bash
npx -y @xrpname/xrpname-mcp
```

Wire it into any MCP client's stdio config:

```json
{
  "mcpServers": {
    "xrpname-mcp": { "command": "npx", "args": ["-y", "@xrpname/xrpname-mcp"] }
  }
}
```

A one-click Claude Desktop extension (`.mcpb`) is attached to each
[GitHub Release](https://github.com/XRPDomains/xrpname-mcp-server/releases).

## Configuration

All settings are optional — defaults point at the public mainnet API.

| Variable | Default | Purpose |
|----------|---------|---------|
| `XRPDOMAINS_API_BASE` | `https://xrpdomains.xyz` | Backend REST API base |
| `XRPL_WSS_URL` | `wss://xrplcluster.com` | XRPL node for tx status |
| `XAHAUNAME_NETWORK` | `mainnet` | `mainnet` or `testnet` for `.xah` |
| `XAHAUNAME_DEPLOYMENT_URL` | `https://xrpdomains.xyz/xah/mainnet-client.json` | Where the mainnet `clientDeployment` is fetched from at startup |
| `XAHAUNAME_DEPLOYMENT_FILE` | _(none)_ | Pin a local `clientDeployment` JSON instead of the URL |
| `XAHAUNAME_REGISTER_URL` etc. | _(none)_ | XahauName web-app link templates (`{domain}`, `{address}`) |
| `REDIS_URL` | _(in-memory)_ | Optional cache/rate-limit backend |
| `PORT` | `3000` | HTTP port (remote transport only) |
| `LOG_LEVEL` | `info` | Pino log level |

See [`.env.example`](./.env.example) for the full list (rate limiting, analytics, XahauName).
XRPL prices need no configuration: they are read live from the site config, with a bundled
snapshot fallback (`npm run sync:pricing` refreshes it).

## Links

- **Setup & all tools:** https://xrpdomains.xyz/agent
- **MCP Registry:** `io.github.XRPDomains/xrpname-mcp-server`
- **Repository:** https://github.com/XRPDomains/xrpname-mcp-server
- **Issues:** https://github.com/XRPDomains/xrpname-mcp-server/issues

## Development

```bash
npm ci
npm run build        # tsc → dist/
npm test             # vitest
npm run typecheck    # tsc --noEmit
npm run dev          # remote HTTP server (watch)
npm run dev:stdio    # local stdio server (watch)
```

## License

MIT © XRPDomains. See [LICENSE](./LICENSE).
