/**
 * Client IP resolution (XRP-05). One function for rate limiting, analytics and
 * the x402 audit trail.
 *
 * Default: the socket address. Forwarding headers are read only when the TCP
 * peer is a trusted proxy (TRUSTED_PROXIES), because anyone else can send them:
 *  - CF-Connecting-IP, if TRUST_CF_CONNECTING_IP=true (requires the origin to be
 *    reachable only through Cloudflare - e.g. firewall 443 to Cloudflare ranges);
 *  - otherwise X-Forwarded-For, walked right-to-left skipping trusted hops; the
 *    first untrusted, well-formed address is the client.
 * Malformed values fall back to the socket address.
 */
import { BlockList, isIP } from 'node:net';

export interface TrustedProxyConfig {
  /** Raw entries, for display: IPs, CIDRs or "loopback". */
  entries: string[];
  list: BlockList;
  /** Honour CF-Connecting-IP from a trusted proxy. */
  cfHeader: boolean;
}

/** Parse TRUSTED_PROXIES ("loopback,10.0.0.0/8,192.0.2.4") and TRUST_CF_CONNECTING_IP. */
export function parseTrustedProxy(env: NodeJS.ProcessEnv): TrustedProxyConfig {
  const entries = (env.TRUSTED_PROXIES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const list = new BlockList();
  for (const e of entries) {
    if (e.toLowerCase() === 'loopback') {
      list.addSubnet('127.0.0.0', 8, 'ipv4');
      list.addAddress('::1', 'ipv6');
      continue;
    }
    const [addr, prefix] = e.split('/');
    const fam = isIP(addr ?? '');
    if (!fam) continue; // ignore invalid entries
    const type = fam === 6 ? 'ipv6' : 'ipv4';
    if (prefix !== undefined) list.addSubnet(addr as string, Number(prefix), type);
    else list.addAddress(addr as string, type);
  }
  return { entries, list, cfHeader: /^(1|true|yes|on)$/i.test(env.TRUST_CF_CONNECTING_IP ?? '') };
}

/** Strip IPv4-mapped IPv6 and surrounding whitespace; null if not an IP. */
function normalize(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  if (s.toLowerCase().startsWith('::ffff:') && isIP(s.slice(7)) === 4) s = s.slice(7);
  return isIP(s) ? s : null;
}

function trusted(cfg: TrustedProxyConfig, ip: string): boolean {
  return cfg.list.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

export function clientIp(
  req: { ip?: string; headers: Record<string, unknown> },
  cfg: TrustedProxyConfig,
): string {
  const peer = normalize(req.ip) ?? String(req.ip ?? '');
  if (!peer || !normalize(peer) || !trusted(cfg, peer)) return peer;

  if (cfg.cfHeader) {
    const cf = normalize(req.headers['cf-connecting-ip']);
    if (cf) return cf;
    if (req.headers['cf-connecting-ip'] !== undefined) return peer; // present but malformed
  }

  const xff = req.headers['x-forwarded-for'];
  if (typeof xff !== 'string' || !xff) return peer;
  const hops = xff.split(',');
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = normalize(hops[i]);
    if (!ip) return peer; // malformed chain: do not guess
    if (!trusted(cfg, ip)) return ip;
  }
  return peer;
}
