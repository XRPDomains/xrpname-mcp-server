# Deploy: PM2 behind IIS at https://xrpdomains.xyz/mcp

The MCP server runs as a Node process under PM2 on `127.0.0.1:3000`. The
existing xrpdomains.xyz IIS site proxies `/mcp*` to it — no new site, DNS or
certificate is needed.

```
Client --HTTPS--> IIS (xrpdomains.xyz, TLS)
                   rule MCP-ReverseProxy: ^mcp(/.*)?$ -> http://localhost:3000/mcp{R:1}
                     --> PM2: node dist/index.js (127.0.0.1:3000)
```

Public endpoints (all under the `/mcp` rule):

| Path | Purpose |
|------|---------|
| `POST /mcp` | MCP Streamable HTTP (JSON-RPC, stateless) |
| `GET /mcp/health` | version, uptime, XRPL reachability |
| `GET /mcp/stats`, `/mcp/stats.json` | usage dashboard / feed |
| `GET /mcp/badge.svg` | x402 badge |
| `/mcp/x402/register` | x402 paid registration (disabled in production template) |
| `/mcp/x402/pay/:projectId` | x402 gateway |

`/health`, `/ready` and `/metrics` stay on loopback only (not under `/mcp`).

## Prerequisites on the server (one time)

- Node.js 20+ (`node -v`)
- IIS with URL Rewrite + ARR, **Server Proxy enabled** (already in place for the current rule)
- PM2 and boot persistence:
  ```powershell
  npm install -g pm2 pm2-windows-service
  pm2-service-install -n PM2      # elevated PowerShell; makes PM2 start on boot
  pm2 install pm2-logrotate
  ```

## Install / update (bundled release — recommended)

Build on a dev machine: `npm ci && npm run bundle:http`. This produces
`release/xrpname-mcp/` (and a zip) containing a single-file `server.mjs` — no
`node_modules` or `npm install` on the server.

1. Copy the `xrpname-mcp` folder to the server, e.g. `C:\server\xrpname-mcp`.
2. First install only — create `.env`:
   ```powershell
   cd C:\server\xrpname-mcp
   Copy-Item .env.production.example .env
   notepad .env
   ```
3. Start:
   ```powershell
   pm2 start ecosystem.config.cjs
   pm2 save
   ```
4. Update later: replace `server.mjs` only, then `pm2 restart xrpname-mcp`.
   Keep `.env`, `data\` and `logs\`.

### From source (alternative)

`npm ci`, `npm run build`, then `pm2 start ecosystem.config.cjs` from the repo
root (runs `dist/index.js`).

## XahauName (.xah)

`.xah` names are served through `@xahauname/sdk`, which reads the Xahau ledger
directly (outbound WebSocket to `wss://xahau.network`; allow it in the egress
firewall). Mainnet needs the public `clientDeployment`; by default the server
fetches it at startup from `https://xrpdomains.xyz/xah/mainnet-client.json`,
checks the network id (21337) and the address/hash formats, and retries every
30 s if the fetch fails. No configuration is needed.

- Check `/mcp/health` -> `providers[]`: `xahauname` must show `ready: true`.
- To pin a local copy instead (e.g. so a change to the website cannot change
  the trusted deployment), save the JSON as `data\xahauname-mainnet-client.json`
  and set `XAHAUNAME_DEPLOYMENT_FILE=./data/xahauname-mainnet-client.json`.
- Optional: `XAHAUNAME_*_URL` link templates for the XahauName web app.

Until a deployment is loaded `.xah` requests answer `TLD_NOT_CONFIGURED`; XRPL
TLDs are unaffected.

## Verify

```powershell
pm2 list
netstat -ano | findstr :3000                 # expect 127.0.0.1:3000 only
curl.exe http://127.0.0.1:3000/health
curl.exe https://xrpdomains.xyz/mcp/health
curl.exe -s -X POST https://xrpdomains.xyz/mcp `
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" `
  -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}'
```

Client side:

```bash
claude mcp add xrpname-mcp --transport http https://xrpdomains.xyz/mcp
```

## Notes

- **Loopback vs `localhost`.** The app binds `127.0.0.1`. The IIS rule targets
  `localhost`, which Windows may resolve to `::1` first. If you see intermittent
  502s, change the rule action to `http://127.0.0.1:3000/mcp{R:1}`.
- **Client IP for rate limiting.** The server keys limits on `CF-Connecting-IP`,
  then the first `X-Forwarded-For` entry. Keep ARR's "Preserve client IP in
  X-Forwarded-For" on. These headers are client-supplied unless the origin is
  reachable only via Cloudflare, so treat the limit as abuse damping, not a
  security boundary.
- **x402 registration is off** in `deploy/.env.production.example`: its payment
  destination falls back to the issuer wallet, whose keys are lost. Point
  `XRPDOMAINS_CONTRACT_ADDRESS` at the new payment-receiver wallet (and confirm
  the backend accepts it) before setting `X402_ENABLED=true`.
- Runtime data (`data/analytics.json`, `data/gateway-projects.json`) and
  `logs/` live in the app folder; keep them when updating.
