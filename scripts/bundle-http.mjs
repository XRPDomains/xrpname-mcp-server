#!/usr/bin/env node
/**
 * Builds a self-contained HTTP deploy folder for PM2 — no node_modules needed:
 *
 *   release/xrpname-mcp/
 *     server.mjs                    single-file ESM bundle of src/index.ts
 *     ecosystem.config.cjs          PM2 process file (runs server.mjs)
 *     .env.production.example       production env template (copy to .env)
 *     DEPLOY-PM2.md                 deploy guide
 *   release/xrpname-mcp-http-<version>.zip
 *
 * Usage: npm run bundle:http   (needs devDependencies installed: esbuild)
 */
import { build } from 'esbuild';
import { mkdirSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pkg = require(path.join(root, 'package.json'));
const releaseDir = path.join(root, 'release');
const outDir = path.join(releaseDir, 'xrpname-mcp');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// Bundled CommonJS deps (ws, ioredis, ...) call require() / __dirname, which do
// not exist in ESM — provide them via a banner.
const banner = [
  "import { createRequire as __cr } from 'node:module';",
  "import { fileURLToPath as __fup } from 'node:url';",
  "import { dirname as __dn } from 'node:path';",
  'const require = __cr(import.meta.url);',
  'const __filename = __fup(import.meta.url);',
  'const __dirname = __dn(__filename);',
].join('\n');

await build({
  entryPoints: [path.join(root, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: path.join(outDir, 'server.mjs'),
  banner: { js: `#!/usr/bin/env node\n${banner}` },
  legalComments: 'none',
  logLevel: 'warning',
});

const ecosystem = `/**
 * PM2 process file for the bundled XRPName MCP HTTP server (v${pkg.version}).
 * Public URL: https://xrpdomains.xyz/mcp via the IIS rule MCP-ReverseProxy.
 *
 *   pm2 start ecosystem.config.cjs && pm2 save
 *   pm2 restart xrpname-mcp          # after replacing server.mjs
 *
 * Settings come from .env in this folder; \`env\` below takes precedence.
 */
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'xrpname-mcp',
      script: 'server.mjs',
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
      env: { NODE_ENV: 'production', HOST: '127.0.0.1' },
      out_file: path.join(__dirname, 'logs', 'out.log'),
      error_file: path.join(__dirname, 'logs', 'error.log'),
      merge_logs: true,
      time: true,
    },
  ],
};
`;
writeFileSync(path.join(outDir, 'ecosystem.config.cjs'), ecosystem);
copyFileSync(path.join(root, 'deploy/.env.production.example'), path.join(outDir, '.env.production.example'));
copyFileSync(path.join(root, 'docs/DEPLOY-PM2.md'), path.join(outDir, 'DEPLOY-PM2.md'));
mkdirSync(path.join(outDir, 'logs'), { recursive: true });
mkdirSync(path.join(outDir, 'data'), { recursive: true });
writeFileSync(path.join(outDir, 'logs', '.keep'), '');
writeFileSync(path.join(outDir, 'data', '.keep'), '');

// Zip (tar.exe ships with Windows 10+; zip/python on Linux/macOS).
const zipName = `xrpname-mcp-http-${pkg.version}.zip`;
const zipPath = path.join(releaseDir, zipName);
rmSync(zipPath, { force: true });
try {
  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['-a', '-c', '-f', zipPath, 'xrpname-mcp'], { cwd: releaseDir, stdio: 'inherit' });
  } else {
    execFileSync('zip', ['-qr', zipPath, 'xrpname-mcp'], { cwd: releaseDir, stdio: 'inherit' });
  }
  console.log(`✓ release/${zipName}`);
} catch {
  console.warn('! could not create zip — ship the release/xrpname-mcp folder instead');
}
console.log('✓ release/xrpname-mcp/server.mjs (single-file HTTP server)');
