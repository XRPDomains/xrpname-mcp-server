/**
 * Analytics — persistent, zero-dependency usage stats for the MCP server.
 *
 * Answers: how many connections (installs), from which agents, and how many
 * times each tool was called — bucketed by day so the dashboard can roll up to
 * daily / weekly / monthly. Persists to a JSON file so numbers survive restarts
 * and PM2 redeploys.
 *
 * Privacy: the aggregate counters store no raw IPs — a "client" is identified
 * only by a salted SHA-256 hash of (ip + agent) for unique-visitor counts. The
 * recent-calls log keeps tool arguments (public read-only queries) with XRPL
 * addresses shortened to `rXXXX…XXXX` and each entry truncated.
 *
 * Audit trail: each row carries a coarse country code (from Cloudflare's
 * `cf-ipcountry`, no geoIP lookup) that IS public — it shows traffic is real
 * humans across real geographies, without leaking PII. The raw IP is stored only
 * on the bounded audit ring (≤ AUDIT_MAX rows) and is emitted ONLY in the
 * token-gated detail snapshot — never on the public page.
 *
 * NOT using a DB on purpose: the volume is small, and a self-contained JSON
 * store keeps the dependency/audit surface tiny (same rationale as metrics.ts).
 */
import { KNOWN_TOOLS, KNOWN_METHODS } from './labels.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { XRPL_ADDRESS_BODY } from './domain-validator.js';

/** Global matcher for XRPL addresses embedded in a string (for shortening). */
const XRPL_ADDRESS_G = new RegExp(XRPL_ADDRESS_BODY, 'g');

const RETENTION_DAYS = 400; // prune day buckets older than this
const MAX_DAY_UNIQUES = 50_000; // cap per-day unique-hash set (file-size guard)
const SAVE_DEBOUNCE_MS = 3_000;
const AGENT_TTL_MS = 6 * 60 * 60 * 1000; // link a tools/call to an initialize from the same IP within 6h
const MAX_IP_MAP = 20_000; // bound the in-memory ip→agent map
const RECENT_MAX = 50; // ring buffer size for the recent-calls log
const ARGS_MAX_CHARS = 300; // truncate stored tool arguments
const X402_RECENT_MAX = 25; // ring buffer size for the x402 activity log
const AUDIT_MAX = 200; // ring buffer size for the unified activity/audit trail (paginated)

// The real XRPName tools live in ./labels.ts (KNOWN_TOOLS). The public dashboard
// only shows those; other names are folded into one bucket (XRP-06).
const MAX_AGENT_KEYS = 200; // distinct client names kept before folding into "other"

// Directory crawlers / health probes that only `initialize` + `tools/list` to
// index or monitor the server — NOT real end-user clients. Kept out of the
// "real usage" numbers so Codex/Claude/Antigravity traffic is legible.
const PROBE_NAMES = new Set([
  'glama',
  'glimind-probe',
  'mcplookup.com-probe',
  'agentage-mcp-catalog-health',
  'agent-tools.cloud',
  'sasame-audit',
]);
const PROBE_PATTERNS = [
  /probe/i,
  /crawler?/i,
  /scanner?/i,
  /audit/i,
  /health/i,
  /catalog/i,
  /uptime/i,
  /monitor/i,
  /lookup/i,
  /-bot\b/i,
  /inspector/i,
];

// Friendly display names for known clientInfo.name values (self-reported by the
// MCP client on `initialize`). Keeps the raw name as the store key; only the
// label shown on the dashboard is prettified.
const CLIENT_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  'claude-ai': 'Claude',
  claude: 'Claude',
  'cursor-vscode': 'Cursor',
  cursor: 'Cursor',
  'codex-mcp-client': 'Codex',
  codex: 'Codex',
  cline: 'Cline',
  continue: 'Continue',
  windsurf: 'Windsurf',
  'mcp-inspector': 'MCP Inspector',
};

// Generic clientInfo.name values that carry no real product identity — for these
// we fall back to the User-Agent to guess the actual client.
const GENERIC_NAMES = new Set(['', 'mcp', 'mcp-client', 'client', 'unknown', 'test', 'server', 'node']);

// Map a User-Agent to a client label when clientInfo.name is generic. Ordered:
// most specific first. Returns null when the UA is too generic (node/undici/etc.)
// to identify a product.
const UA_PATTERNS: Array<[RegExp, string]> = [
  [/claude-code|claudecode/i, 'Claude Code'],
  [/cursor/i, 'Cursor'],
  [/codex/i, 'Codex'],
  [/cline/i, 'Cline'],
  [/continue/i, 'Continue'],
  [/windsurf/i, 'Windsurf'],
  [/claude|anthropic/i, 'Claude'],
  [/chatgpt|openai/i, 'OpenAI'],
  [/langchain/i, 'LangChain'],
  [/vscode|visual-studio-code/i, 'VS Code'],
  [/python-httpx|httpx/i, 'httpx'],
  [/python-requests/i, 'python-requests'],
  [/postman/i, 'Postman'],
  [/insomnia/i, 'Insomnia'],
  [/curl/i, 'curl'],
];

/** Best-effort friendly client label. Prefers a known clientInfo.name; for a
 *  generic name, derives from the User-Agent; else keeps the raw name. */
export function resolveClientLabel(name?: string | null, ua?: string | null): string {
  const raw = (name || '').trim();
  const key = raw.toLowerCase();
  if (raw && !GENERIC_NAMES.has(key)) return CLIENT_LABELS[key] ?? raw;
  if (ua) {
    for (const [re, label] of UA_PATTERNS) if (re.test(ua)) return label;
  }
  return raw || 'unknown';
}

/** 'client' = real end-user MCP app; 'probe' = directory crawler / health check. */
export function classifyAgent(name: string): 'client' | 'probe' {
  const n = (name || '').toLowerCase();
  if (n === 'unknown') return 'probe';
  if (PROBE_NAMES.has(n)) return 'probe';
  return PROBE_PATTERNS.some((p) => p.test(n)) ? 'probe' : 'client';
}

/** One UTC day bucket. Sets are serialized as arrays. */
interface DayBucket {
  connections: number; // initialize calls
  toolCalls: number;
  errors: number;
  tools: Record<string, number>; // tool -> count
  agents: Record<string, number>; // agent name -> count (connections)
  uniques: string[]; // hashed client ids seen this day
}

interface Store {
  version: 1;
  salt: string;
  since: string; // first day (YYYY-MM-DD)
  allTime: { connections: number; toolCalls: number; errors: number };
  agents: Record<string, { connections: number; toolCalls: number }>; // by name
  agentVersions: Record<string, number>; // "name@version" -> connections (detail)
  tools: Record<string, { ok: number; error: number }>;
  methods: Record<string, number>; // jsonrpc method -> count
  days: Record<string, DayBucket>;
  // client-identity links (ip / "ua:<hash>") → agent, persisted so tools/call can
  // be attributed to the initialize's client even across server restarts.
  links: Record<string, { name: string; ts: number }>;
  // ring buffer of the most recent tool calls (newest last). Includes the
  // arguments sent in, so it's only exposed in the token-gated detail view.
  recent: RecentCall[];
  // x402 on-chain activity (settled payments). Public-safe: tx hashes are
  // on-ledger, payer is shortened. Optional for back-compat with older files.
  x402?: X402Stats;
  // per-request audit trail (one row per request): opaque client id, action,
  // x402 terms, state (tx / refusal / ok), token estimate, tamper-evident hash.
  audit?: AuditEntry[];
}

export interface AuditEntry {
  ts: number;
  cid: string; // opaque, salted client id (no PII)
  action: string; // tool name, or "x402 register" / "x402 pay"
  terms: string | null; // x402: "<amount> XRP → <payToShort>"; else null
  state: string; // 'ok' | 'error' | 'tx:<hash>' | 'refused:<reason>'
  tokens: number | null; // rough token estimate for the call (null for x402)
  hash: string; // short sha256 digest over the recorded fields (tamper-evident)
  geo?: string | null; // ISO country code (Cloudflare cf-ipcountry) — PUBLIC-safe
  ip?: string | null; // raw client IP — emitted ONLY in the token-gated detail view
  client?: string | null; // friendly client label (tool calls) — from name/UA
  args?: string | null; // compact tool arguments (tool calls only), addresses shortened
  kind?: 'tool' | 'x402'; // row type, for the dashboard filter chips
}

interface X402Stats {
  payments: number; // settled x402 payments (register mints + gateway pays)
  xrpDrops: number; // cumulative XRP-settled volume in drops (XRP payments only)
  minted: number; // successful domain mints via x402
  recent: X402Event[];
  regs?: number; // register payments
  pays?: number; // gateway pay payments
  payers?: string[]; // distinct payer short-addresses (bounded)
  days?: Record<string, number>; // YYYY-MM-DD -> XRP drops settled that day
  rlusdCents?: number; // cumulative RLUSD-settled volume in cents (RLUSD payments only)
  rlusdPayments?: number; // count of RLUSD-settled payments
}

export interface X402Event {
  ts: number;
  kind: 'register' | 'pay';
  item: string; // domain (register) or projectId (pay)
  amountXrp: number; // XRP-equivalent of the payment (for XRP-equiv aggregates)
  currency?: 'XRP' | 'RLUSD' | 'USDC'; // asset actually settled (defaults to XRP)
  amount?: number; // amount paid in `currency` (e.g. RLUSD value, or XRP value)
  payer: string; // shortened rXXXX…XXXX
  tx: string; // settled payment tx hash (public on-ledger)
  mintTx: string | null;
}

export interface RecentCall {
  ts: number; // epoch ms
  tool: string;
  agent: string | null; // attributed client, if known
  outcome: 'ok' | 'error';
  args: string; // compact JSON of the tool arguments (truncated)
}

export interface RecordInput {
  method: string; // jsonrpc method (initialize, tools/list, tools/call, ...)
  tool: string | null; // tool name when method === tools/call
  outcome: 'ok' | 'error';
  agentName?: string | null; // from clientInfo.name (initialize only)
  agentVersion?: string | null; // from clientInfo.version
  ip?: string | null; // real client ip (already extracted from CF/XFF)
  ua?: string | null; // User-Agent header (secondary attribution key)
  country?: string | null; // ISO country code from Cloudflare cf-ipcountry (coarse geo)
  args?: unknown; // tool arguments (tools/call only) — for the recent-calls log
}

/** Normalise a Cloudflare country code. Returns null for missing / non-geo
 *  placeholders (XX unknown, T1 Tor, empty). Uppercase 2-letter otherwise. */
function normCountry(c?: string | null): string | null {
  if (!c) return null;
  const v = c.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(v) || v === 'XX' || v === 'T1') return null;
  return v;
}

function today(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

function emptyDay(): DayBucket {
  return { connections: 0, toolCalls: 0, errors: 0, tools: {}, agents: {}, uniques: [] };
}

/** Keep label values compact + safe. */
function clean(v: string): string {
  return v.replace(/[\n\r"\\]/g, '_').slice(0, 60);
}

/** Shorten XRPL classic addresses (r...) to `rXXXX…XXXX` for display. */
function shortenAddresses(s: string): string {
  return s.replace(XRPL_ADDRESS_G, (m) => `${m.slice(0, 6)}…${m.slice(-4)}`);
}

/** Compact + length-limited JSON of tool arguments for the recent-calls log. */
function compactArgs(args: unknown): string {
  if (args === undefined || args === null) return '';
  let s: string;
  try {
    s = typeof args === 'string' ? args : JSON.stringify(args);
  } catch {
    s = String(args);
  }
  s = shortenAddresses(s.replace(/\s+/g, ' ').trim());
  return s.length > ARGS_MAX_CHARS ? s.slice(0, ARGS_MAX_CHARS) + '…' : s;
}

export class Analytics {
  private store: Store;
  private readonly file: string;
  private readonly enabled: boolean;
  private dirty = false;
  private saveTimer: NodeJS.Timeout | null = null;
  // in-memory Set mirror of each day's uniques for O(1) membership
  private uniqueSets = new Map<string, Set<string>>();

  constructor(opts: { file: string; enabled?: boolean } = { file: './data/analytics.json' }) {
    this.file = opts.file;
    this.enabled = opts.enabled ?? true;
    this.store = this.load();
  }

  private load(): Store {
    if (this.enabled && existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Store;
        if (parsed && parsed.version === 1) {
          for (const [day, b] of Object.entries(parsed.days ?? {})) {
            this.uniqueSets.set(day, new Set(b.uniques ?? []));
          }
          parsed.links = parsed.links ?? {}; // back-compat with pre-links files
          parsed.recent = parsed.recent ?? [];
          parsed.x402 = parsed.x402 ?? { payments: 0, xrpDrops: 0, minted: 0, recent: [] };
          parsed.audit = parsed.audit ?? [];
          return parsed;
        }
      } catch {
        /* corrupt file — start fresh, don't crash the server */
      }
    }
    return {
      version: 1,
      salt: randomBytes(16).toString('hex'),
      since: today(),
      allTime: { connections: 0, toolCalls: 0, errors: 0 },
      agents: {},
      agentVersions: {},
      tools: {},
      methods: {},
      days: {},
      links: {},
      recent: [],
      x402: { payments: 0, xrpDrops: 0, minted: 0, recent: [] },
      audit: [],
    };
  }

  /** Short, salt-prefixed sha256 hex digest of `input`, truncated to `len`. */
  private salted(input: string, len: number): string {
    return createHash('sha256').update(this.store.salt + '|' + input).digest('hex').slice(0, len);
  }

  /** Opaque client id derived from a payer address (x402 audit rows). */
  private payerCid(payer?: string | null): string {
    return 'c_' + this.salted(payer || '', 8);
  }

  /** Opaque, salted client id (no PII) from ip+ua. */
  private cidFor(ip?: string | null, ua?: string | null): string {
    const basis = (ip || '') + '|' + (ua || '');
    if (!ip && !ua) return 'c_anon';
    return 'c_' + this.salted(basis, 8);
  }

  /** Short, salted digest over the recorded audit fields (tamper-evident). */
  private auditHash(parts: string): string {
    return this.salted(parts, 12);
  }

  private pushAudit(e: AuditEntry): void {
    const arr = (this.store.audit = this.store.audit ?? []);
    arr.push(e);
    if (arr.length > AUDIT_MAX) arr.splice(0, arr.length - AUDIT_MAX);
  }

  /** Stable short key for a User-Agent (avoids storing raw UA strings). */
  private uaKey(ua: string): string {
    return 'ua:' + createHash('sha256').update(ua).digest('hex').slice(0, 16);
  }

  private day(date: string): DayBucket {
    let b = this.store.days[date];
    if (!b) {
      b = emptyDay();
      this.store.days[date] = b;
      this.uniqueSets.set(date, new Set());
    }
    return b;
  }

  private clientHash(ip: string, agent: string): string {
    return this.salted(`${ip}|${agent}`, 16);
  }

  /** Record a completed request. Safe to call on every /mcp request. */
  record(input: RecordInput): void {
    if (!this.enabled) return;
    const date = today();
    const b = this.day(date);
    const s = this.store;

    // method breakdown (all-time)
    // Bounded keys (XRP-06): unknown methods/tools/agents fold into one bucket.
    const method = KNOWN_METHODS.has(input.method) ? input.method : 'other';
    s.methods[method] = (s.methods[method] ?? 0) + 1;

    if (input.outcome === 'error') {
      s.allTime.errors += 1;
      b.errors += 1;
    }

    if (input.method === 'initialize') {
      s.allTime.connections += 1;
      b.connections += 1;

      const rawName = clean(input.agentName || 'unknown');
      const name = s.agents[rawName] || Object.keys(s.agents).length < MAX_AGENT_KEYS ? rawName : 'other';
      s.agents[name] = s.agents[name] ?? { connections: 0, toolCalls: 0 };
      s.agents[name].connections += 1;
      b.agents[name] = (b.agents[name] ?? 0) + 1;

      const rawVer = clean(`${name}@${input.agentVersion || '?'}`);
      const ver =
        s.agentVersions[rawVer] || Object.keys(s.agentVersions).length < MAX_AGENT_KEYS ? rawVer : 'other';
      s.agentVersions[ver] = (s.agentVersions[ver] ?? 0) + 1;

      // unique client (hashed) — for unique-visitor counts
      if (input.ip) {
        const h = this.clientHash(input.ip, name);
        const set = this.uniqueSets.get(date) as Set<string>;
        if (!set.has(h) && set.size < MAX_DAY_UNIQUES) {
          set.add(h);
          b.uniques.push(h);
        }
      }
      // remember which agent this client (ip + UA) is, to attribute later tool
      // calls. Persisted in the store so it survives restarts.
      const now = Date.now();
      if (Object.keys(s.links).length >= MAX_IP_MAP) s.links = {};
      if (input.ip) s.links[input.ip] = { name, ts: now };
      if (input.ua) s.links[this.uaKey(input.ua)] = { name, ts: now };
    }

    if (input.tool) {
      const tool = KNOWN_TOOLS.has(input.tool) ? input.tool : 'unknown';
      s.allTime.toolCalls += 1;
      b.toolCalls += 1;
      b.tools[tool] = (b.tools[tool] ?? 0) + 1;
      s.tools[tool] = s.tools[tool] ?? { ok: 0, error: 0 };
      s.tools[tool][input.outcome] += 1;
      // attribute the call to the client's most recent initialize — match by IP
      // first (most specific), then by User-Agent (survives IP changes).
      const now = Date.now();
      const byIp = input.ip ? s.links[input.ip] : undefined;
      const byUa = input.ua ? s.links[this.uaKey(input.ua)] : undefined;
      const linked = byIp && now - byIp.ts < AGENT_TTL_MS ? byIp : byUa && now - byUa.ts < AGENT_TTL_MS ? byUa : undefined;
      if (linked) {
        const a = (s.agents[linked.name] = s.agents[linked.name] ?? { connections: 0, toolCalls: 0 });
        a.toolCalls += 1;
      }
      // recent-calls log (newest last) — args are compacted + addresses shortened.
      // Client label prefers the linked clientInfo.name, but a generic name like
      // "mcp" is refined from this request's User-Agent (e.g. Cursor, Codex).
      s.recent.push({
        ts: now,
        tool,
        agent: resolveClientLabel(linked ? linked.name : null, input.ua),
        outcome: input.outcome,
        args: compactArgs(input.args),
      });
      if (s.recent.length > RECENT_MAX) s.recent.splice(0, s.recent.length - RECENT_MAX);

      // audit trail — one unified row per tool call (carries args + client so a
      // single dashboard table replaces the old separate "recent" feed).
      const argStr = compactArgs(input.args);
      const geo = normCountry(input.country);
      this.pushAudit({
        ts: now,
        cid: this.cidFor(input.ip, input.ua),
        action: tool,
        terms: null,
        state: input.outcome === 'error' ? 'error' : 'ok',
        tokens: Math.max(1, Math.ceil(argStr.length / 4)),
        hash: this.auditHash(tool + '|' + argStr + '|' + input.outcome + '|' + (geo ?? '')),
        geo,
        ip: input.ip ?? null,
        client: resolveClientLabel(linked ? linked.name : null, input.ua),
        args: argStr,
        kind: 'tool',
      });
    }

    this.prune();
    this.scheduleSave();
  }

  /**
   * Record a settled x402 payment (a domain-registration mint, or a gateway
   * pay). Public-safe: tx hashes are on-ledger and the payer is shortened.
   */
  recordX402(evt: {
    kind: 'register' | 'pay';
    item: string;
    amountXrp: number;
    payer: string;
    tx: string;
    mintTx?: string | null;
    payTo?: string | null;
    country?: string | null;
    ip?: string | null;
    currency?: 'XRP' | 'RLUSD' | 'USDC';
    amountPaid?: number | null; // amount in `currency`; defaults to amountXrp
  }): void {
    if (!this.enabled) return;
    const x = (this.store.x402 = this.store.x402 ?? { payments: 0, xrpDrops: 0, minted: 0, recent: [] });
    const cur: 'XRP' | 'RLUSD' | 'USDC' = evt.currency && evt.currency !== 'XRP' ? evt.currency : 'XRP';
    const paid = evt.amountPaid != null ? evt.amountPaid : evt.amountXrp || 0;
    const dropsAdd = Math.max(0, Math.round((evt.amountXrp || 0) * 1_000_000));
    x.payments += 1;
    if (evt.kind === 'register' && evt.mintTx) x.minted += 1;
    if (evt.kind === 'register') x.regs = (x.regs ?? 0) + 1;
    else x.pays = (x.pays ?? 0) + 1;
    const ps = (x.payers = x.payers ?? []);
    const pshort = shortenAddresses(evt.payer || '');
    if (pshort && ps.indexOf(pshort) === -1) {
      ps.push(pshort);
      if (ps.length > 2000) ps.splice(0, ps.length - 2000);
    }
    const dayK = new Date().toISOString().slice(0, 10);
    // Volume is tracked per-asset so "XRP settled" stays pure XRP; USD-pegged
    // stables (RLUSD/USDC) share one USD-cents total — the XRP-equiv (amountXrp)
    // is kept on the event for context, and the event's `currency` keeps the
    // exact asset for the per-row badge.
    if (cur !== 'XRP') {
      x.rlusdCents = (x.rlusdCents ?? 0) + Math.max(0, Math.round(paid * 100));
      x.rlusdPayments = (x.rlusdPayments ?? 0) + 1;
    } else {
      x.xrpDrops += dropsAdd;
      x.days = x.days ?? {};
      x.days[dayK] = (x.days[dayK] ?? 0) + dropsAdd;
    }
    x.recent.push({
      ts: Date.now(),
      kind: evt.kind,
      item: clean(evt.item || ''),
      amountXrp: evt.amountXrp || 0,
      currency: cur,
      amount: paid,
      payer: shortenAddresses(evt.payer || ''),
      tx: evt.tx || '',
      mintTx: evt.mintTx ?? null,
    });
    if (x.recent.length > X402_RECENT_MAX) x.recent.splice(0, x.recent.length - X402_RECENT_MAX);

    const payToShort = evt.payTo ? shortenAddresses(evt.payTo) : '';
    const geo = normCountry(evt.country);
    this.pushAudit({
      ts: Date.now(),
      cid: this.payerCid(evt.payer),
      action: 'x402 ' + evt.kind,
      terms: paid + ' ' + cur + (payToShort ? ' → ' + payToShort : ''),
      state: evt.tx ? 'tx:' + evt.tx : 'ok',
      tokens: null,
      hash: this.auditHash('x402|' + evt.kind + '|' + clean(evt.item || '') + '|' + (evt.tx || '')),
      geo,
      ip: evt.ip ?? null,
      client: evt.payer ? shortenAddresses(evt.payer) : null, // payer is the meaningful identity for x402
      args: clean(evt.item || ''),
      kind: 'x402',
    });
    this.scheduleSave();
  }

  /** Record a refused/failed x402 request (payment failed, taken, mint failed). */
  recordX402Refusal(evt: {
    kind: 'register' | 'pay';
    item: string;
    reason: string;
    payer?: string | null;
    amountXrp?: number | null;
    country?: string | null;
    ip?: string | null;
  }): void {
    if (!this.enabled) return;
    this.pushAudit({
      ts: Date.now(),
      cid: this.payerCid(evt.payer),
      action: 'x402 ' + evt.kind,
      terms: evt.amountXrp ? evt.amountXrp + ' XRP' : clean(evt.item || ''),
      state: 'refused:' + clean(evt.reason || 'error'),
      tokens: null,
      hash: this.auditHash('x402refuse|' + evt.kind + '|' + clean(evt.item || '') + '|' + clean(evt.reason || '')),
      geo: normCountry(evt.country),
      ip: evt.ip ?? null,
      client: evt.payer ? shortenAddresses(evt.payer) : null,
      args: clean(evt.item || ''),
      kind: 'x402',
    });
    this.scheduleSave();
  }

  private prune(): void {
    const days = Object.keys(this.store.days);
    if (days.length > RETENTION_DAYS) {
      days.sort(); // ascending YYYY-MM-DD
      for (const d of days.slice(0, days.length - RETENTION_DAYS)) {
        delete this.store.days[d];
        this.uniqueSets.delete(d);
      }
    }
    // drop expired client-identity links (keep the map small + fresh)
    const cutoff = Date.now() - AGENT_TTL_MS;
    for (const k in this.store.links) {
      if ((this.store.links[k] as { ts: number }).ts < cutoff) delete this.store.links[k];
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  /** Persist immediately (atomic write). Call on shutdown. */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.enabled || !this.dirty) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.store));
      renameSync(tmp, this.file);
      this.dirty = false;
    } catch {
      /* disk error — keep serving; retry on next record */
    }
  }

  /**
   * JSON snapshot for the dashboard.
   * `detail=false` (public): safe aggregates only.
   * `detail=true` (token): adds per-day tool/agent splits + agent versions.
   */
  snapshot(detail = false): unknown {
    const s = this.store;
    const dayKeys = Object.keys(s.days).sort();
    const series = dayKeys.map((d) => {
      const b = s.days[d] as DayBucket;
      const base: Record<string, unknown> = {
        date: d,
        connections: b.connections,
        toolCalls: b.toolCalls,
        errors: b.errors,
        uniques: b.uniques.length,
      };
      if (detail) {
        base.tools = b.tools;
        base.agents = b.agents;
      }
      return base;
    });

    const toolTotals = Object.entries(s.tools)
      .filter(([name]) => KNOWN_TOOLS.has(name)) // hide scanner-injected tool names
      .map(([name, v]) => ({ name, ok: v.ok, error: v.error, total: v.ok + v.error }))
      .sort((a, b) => b.total - a.total);

    const agentTotals = Object.entries(s.agents)
      .map(([name, v]) => ({
        name,
        label: resolveClientLabel(name), // friendly display (name-only; no UA here)
        connections: v.connections,
        toolCalls: v.toolCalls ?? 0,
        kind: classifyAgent(name),
      }))
      .sort((a, b) => b.toolCalls - a.toolCalls || b.connections - a.connections);

    const clients = agentTotals.filter((a) => a.kind === 'client');
    const probes = agentTotals.filter((a) => a.kind === 'probe');
    const sum = (arr: typeof agentTotals, k: 'connections' | 'toolCalls') =>
      arr.reduce((n, a) => n + a[k], 0);

    const uniqueLast30 = uniqueOverWindow(this.uniqueSets, 30);

    const out: Record<string, unknown> = {
      generatedAt: new Date().toISOString(),
      since: s.since,
      totals: {
        connections: s.allTime.connections, // all, incl. probes
        realConnections: sum(clients, 'connections'), // real clients only
        probeConnections: sum(probes, 'connections'),
        toolCalls: s.allTime.toolCalls,
        clientToolCalls: sum(clients, 'toolCalls'),
        errors: s.allTime.errors,
        uniqueClientsLast30d: uniqueLast30,
        tools: toolTotals.length,
      },
      tools: toolTotals,
      agents: agentTotals, // each carries { kind, toolCalls }
      clients,
      probes,
      series, // daily; dashboard rolls up to weekly/monthly
      // Known tools only, newest first. Public rows are allow-listed (XRP-04): what
      // was called and how it went, never the arguments (domains, refcodes...).
      recent: s.recent
        .filter((r) => KNOWN_TOOLS.has(r.tool))
        .slice(-25)
        .reverse()
        .map((r) => (detail ? r : { ts: r.ts, tool: r.tool, agent: r.agent, outcome: r.outcome })),
    };

    // x402 on-chain activity — public-safe (tx hashes on-ledger, payer shortened).
    const x = s.x402 ?? { payments: 0, xrpDrops: 0, minted: 0, recent: [] };
    out.x402 = {
      payments: x.payments,
      xrpVolume: x.xrpDrops / 1_000_000,
      rlusdVolume: (x.rlusdCents ?? 0) / 100,
      rlusdPayments: x.rlusdPayments ?? 0,
      minted: x.minted,
      regs: x.regs ?? 0,
      pays: x.pays ?? 0,
      uniquePayers: (x.payers ?? []).length,
      series: Object.keys(x.days ?? {})
        .sort()
        .map((d) => ({ date: d, xrp: ((x.days as Record<string, number>)[d] ?? 0) / 1_000_000 })),
      recent: x.recent.slice(-15).reverse(),
    };

    // per-request audit trail. Public rows are built from an allow-list (XRP-04):
    // opaque client id, action, outcome, coarse country, salted digest. Tool
    // arguments, refused x402 targets and raw IPs appear ONLY in the token-gated
    // detail view. `terms` is public only for settled x402 payments, where it is
    // "<amount> <asset> -> <payTo>" (on-ledger data), never a looked-up name.
    out.audit = (s.audit ?? [])
      .filter((a) => a.action && (a.action.indexOf('x402 ') === 0 || KNOWN_TOOLS.has(a.action)))
      .slice(-AUDIT_MAX)
      .reverse()
      .map((a) => (detail ? { ...a, ip: a.ip ?? null } : publicAudit(a)));

    if (detail) {
      out.methods = s.methods;
      out.agentVersions = s.agentVersions;
    }
    return out;
  }
}

/** Allow-listed public view of one audit row (XRP-04). */
function publicAudit(a: AuditEntry): Record<string, unknown> {
  const settledX402 = a.kind === 'x402' && typeof a.state === 'string' && a.state.indexOf('tx:') === 0;
  return {
    ts: a.ts,
    cid: a.cid,
    action: a.action,
    terms: settledX402 ? a.terms : null,
    state: a.state,
    tokens: a.tokens,
    hash: a.hash,
    geo: a.geo ?? null,
    client: a.client ?? null,
    kind: a.kind,
  };
}

/** Distinct hashed clients seen across the last `windowDays` day buckets. */
function uniqueOverWindow(sets: Map<string, Set<string>>, windowDays: number): number {
  const cutoff = new Date(Date.now() - windowDays * 86_400_000).toISOString().slice(0, 10);
  const seen = new Set<string>();
  for (const [day, set] of sets) {
    if (day >= cutoff) for (const h of set) seen.add(h);
  }
  return seen.size;
}
