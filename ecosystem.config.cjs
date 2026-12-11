/**
 * PM2 process file for the XRPName MCP HTTP server.
 *
 * Served publicly at https://xrpdomains.xyz/mcp through the existing IIS rule
 * `MCP-ReverseProxy` (^mcp(/.*)?$ -> http://localhost:3000/mcp{R:1}).
 *
 *   pm2 start ecosystem.config.cjs     # first start
 *   pm2 save                           # persist across reboots
 *   pm2 restart xrpname-mcp            # after a new build
 *   pm2 logs xrpname-mcp
 *
 * .cjs because package.json is "type": "module" and PM2 loads this with require().
 * Runtime settings come from .env in this folder (loaded by dotenv in the app);
 * values set in `env` below take precedence over .env.
 */
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'xrpname-mcp',
      script: 'dist/index.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      restart_delay: 2000,
      max_restarts: 10,
      min_uptime: 10000,
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production',
        // Loopback only: IIS is the sole public entry point.
        HOST: '127.0.0.1',
      },
      out_file: path.join(__dirname, 'logs', 'out.log'),
      error_file: path.join(__dirname, 'logs', 'error.log'),
      merge_logs: true,
      time: true,
    },
  ],
};
