/** XRP-06 - label sets and caches stay bounded under attacker-chosen keys. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Metrics } from '../../src/lib/metrics.js';
import { MemoryCache } from '../../src/clients/cache.js';
import { Analytics } from '../../src/lib/analytics.js';

afterEach(() => vi.useRealTimers());

describe('metrics labels', () => {
  it('folds unknown methods/tools into "unknown"', () => {
    const m = new Metrics();
    for (let i = 0; i < 500; i++) m.recordRequest(`evil_${i}`, 'ok', 0.01);
    m.recordRequest('check_domains', 'ok', 0.01);
    m.recordRequest('tools/list', 'ok', 0.01);
    const series = m.render().split('\n').filter((l) => l.startsWith('mcp_requests_total{'));
    expect(series).toHaveLength(3);
    expect(series.join('\n')).toContain('tool="unknown"');
  });
});

describe('analytics keys', () => {
  it('bounds methods, tools and agents', () => {
    const a = new Analytics({ file: join(mkdtempSync(join(tmpdir(), 'an-')), 'a.json') });
    for (let i = 0; i < 2000; i++) {
      a.record({ method: `m${i}`, tool: null, outcome: 'ok' });
      a.record({ method: 'tools/call', tool: `t${i}`, outcome: 'ok' });
      a.record({ method: 'initialize', tool: null, outcome: 'ok', agentName: `agent${i}`, agentVersion: String(i) });
    }
    const d = a.snapshot(true) as { methods: Record<string, number>; agentVersions: Record<string, number>; agents: unknown[] };
    expect(Object.keys(d.methods).length).toBeLessThanOrEqual(12);
    expect(d.agents.length).toBeLessThanOrEqual(201);
    expect(Object.keys(d.agentVersions).length).toBeLessThanOrEqual(201);
  });
});

describe('MemoryCache', () => {
  it('reclaims expired incr-only keys across many windows and keeps live counters exact', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
    const c = new MemoryCache();
    for (let w = 0; w < 50; w++) {
      for (let k = 0; k < 200; k++) await c.incr(`rl:ip-${w}-${k}:${w}`, 60);
      vi.setSystemTime(new Date(Date.now() + 61_000)); // next window
    }
    expect(c.size()).toBeLessThan(2000); // 10,000 keys were created
    // live counter is exact
    for (let i = 0; i < 5; i++) await c.incr('rl:live', 60);
    expect(await c.incr('rl:live', 60)).toBe(6);
    await c.set('x402q:live', { ok: true }, 600);
    for (let k = 0; k < 3000; k++) await c.incr(`burst-${k}`, 1);
    expect(await c.get('x402q:live')).toEqual({ ok: true }); // unexpired entries are never evicted
  });
});
