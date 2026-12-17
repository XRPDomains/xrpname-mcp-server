/**
 * XRP-04 - the public stats snapshot must not expose what users looked up:
 * tool arguments (domains, refcodes), refused x402 targets or raw IPs. The
 * token-gated detail view keeps them. Holds for records reloaded from disk.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Analytics } from '../../src/lib/analytics.js';

const SECRETS = ['example.xrp', 'DEMO', 'secretname.xrp', '203.0.113.9'];

function seeded(file: string): Analytics {
  const a = new Analytics({ file });
  a.record({ method: 'initialize', tool: null, outcome: 'ok', agentName: 'claude-code', ip: '203.0.113.9' });
  a.record({
    method: 'tools/call',
    tool: 'register_domain',
    outcome: 'ok',
    ip: '203.0.113.9',
    args: { domain: 'example.xrp', refcode: 'DEMO' },
  });
  a.recordX402Refusal({ kind: 'register', item: 'secretname.xrp', reason: 'QUOTE_MISMATCH', ip: '203.0.113.9' });
  return a;
}

describe('public analytics snapshot', () => {
  it('hides tool arguments, refused targets and IPs but keeps the statistics', () => {
    const a = seeded(join(mkdtempSync(join(tmpdir(), 'an-')), 'a.json'));
    const pub = a.snapshot(false) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const text = JSON.stringify(pub);
    for (const s of SECRETS) expect(text, s).not.toContain(s);
    expect(pub.totals.toolCalls).toBe(1);
    expect(pub.tools).toEqual([expect.objectContaining({ name: 'register_domain', ok: 1 })]);
    expect(pub.recent[0]).toMatchObject({ tool: 'register_domain', outcome: 'ok' });
    expect(pub.audit.length).toBe(2);
  });

  it('keeps the detail view for the token holder', () => {
    const a = seeded(join(mkdtempSync(join(tmpdir(), 'an-')), 'a.json'));
    const text = JSON.stringify(a.snapshot(true));
    for (const s of SECRETS) expect(text, s).toContain(s);
  });

  it('applies to records reloaded from disk', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'an-')), 'a.json');
    seeded(file).flush();
    const text = JSON.stringify(new Analytics({ file }).snapshot(false));
    for (const s of SECRETS) expect(text, s).not.toContain(s);
  });
});
