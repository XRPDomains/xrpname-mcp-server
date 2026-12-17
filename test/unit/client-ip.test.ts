/** XRP-05 - client IP only from forwarding headers sent by a trusted proxy. */
import { describe, it, expect } from 'vitest';
import { clientIp, parseTrustedProxy } from '../../src/lib/client-ip.js';
import { resolveLimit } from '../../src/lib/rate-limit.js';

const none = parseTrustedProxy({});
const iis = parseTrustedProxy({ TRUSTED_PROXIES: 'loopback' });
const iisCf = parseTrustedProxy({ TRUSTED_PROXIES: 'loopback', TRUST_CF_CONNECTING_IP: 'true' });
const req = (ip: string, headers: Record<string, string> = {}) => ({ ip, headers });

describe('clientIp', () => {
  it('direct connections use the socket address and ignore headers', () => {
    const r = req('198.51.100.7', { 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '2.2.2.2' });
    expect(clientIp(r, none)).toBe('198.51.100.7');
    expect(clientIp(r, iisCf)).toBe('198.51.100.7'); // peer is not a trusted proxy
  });

  it('behind a trusted proxy uses the right-most untrusted X-Forwarded-For hop', () => {
    expect(clientIp(req('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 203.0.113.5' }), iis)).toBe('203.0.113.5');
    const chain = parseTrustedProxy({ TRUSTED_PROXIES: 'loopback,10.0.0.0/8' });
    expect(clientIp(req('::ffff:127.0.0.1', { 'x-forwarded-for': '203.0.113.5, 10.1.2.3' }), chain)).toBe('203.0.113.5');
  });

  it('honours CF-Connecting-IP only when enabled and sent by a trusted proxy', () => {
    const r = req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.8', 'x-forwarded-for': '203.0.113.8, 172.68.1.1' });
    expect(clientIp(r, iisCf)).toBe('203.0.113.8');
    expect(clientIp(r, iis)).toBe('172.68.1.1');
  });

  it('falls back to the socket address on malformed headers', () => {
    expect(clientIp(req('127.0.0.1', { 'x-forwarded-for': 'not-an-ip' }), iis)).toBe('127.0.0.1');
    expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '999.1.1.1' }), iisCf)).toBe('127.0.0.1');
  });

  it('gives each client behind the proxy its own rate-limit bucket', () => {
    const cfg = { enabled: true, readPerWindow: 60, unauthPerWindow: 30, windowSec: 60 };
    const a = resolveLimit(cfg, null, clientIp(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.1' }), iis));
    const b = resolveLimit(cfg, null, clientIp(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.2' }), iis));
    expect(a.key).not.toBe(b.key);
  });
});
