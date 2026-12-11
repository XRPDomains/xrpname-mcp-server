#!/usr/bin/env node
/**
 * Refresh src/lib/pricing-snapshot.ts from app.config.json (file path or URL).
 *
 *   npm run sync:pricing                                   # https://xrpdomains.xyz/config/app.config.json
 *   npm run sync:pricing -- ../XRPName/web/config/app.config.json
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = process.argv[2] ?? 'https://xrpdomains.xyz/config/app.config.json';

const raw = /^https?:\/\//.test(src)
  ? await (await fetch(src)).text()
  : readFileSync(path.resolve(src), 'utf8');
const cfg = JSON.parse(raw.replace(/^﻿/, ''));
const p = cfg.pricing;
if (!p || !p.tlds || !p.tiers) throw new Error(`${src} has no usable "pricing" block`);

const keys = ['version', 'currencies', 'rate_sources', 'rate_cache_ttl_sec', 'rate_max_age_sec',
  'rate_max_deviation_pct', 'tiers', 'tlds', 'subname_xrp', 'global_discount'];
const snap = Object.fromEntries(keys.filter((k) => k in p).map((k) => [k, p[k]]));
const updated = cfg.updated_at ?? new Date().toISOString();

const out = `/**
 * pricing-snapshot.ts - offline copy of the \`pricing\` block of
 * https://xrpdomains.xyz/config/app.config.json (updated_at ${updated}).
 *
 * Used ONLY when the live config cannot be fetched, so quotes never fall back
 * to stale hardcoded multipliers. Refresh it whenever app.config.json changes:
 *   node scripts/sync-pricing-snapshot.mjs <path-or-url to app.config.json>
 */
export const PRICING_SNAPSHOT_UPDATED_AT = '${updated}';

export const PRICING_SNAPSHOT = ${JSON.stringify(snap, null, 2)} as const;
`;
writeFileSync(path.join(root, 'src/lib/pricing-snapshot.ts'), out);
console.log(`✓ src/lib/pricing-snapshot.ts updated from ${src} (updated_at ${updated})`);
