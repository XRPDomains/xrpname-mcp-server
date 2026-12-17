/**
 * Bounded label sets (XRP-06). Method and tool names arrive from clients, so they
 * must never become unbounded metric/analytics keys.
 */
// The real XRPName tools (mirrors src/tools/index.ts).
export const KNOWN_TOOLS: ReadonlySet<string> = new Set([
  'check_domains',
  'recommend_domain',
  'get_domain_profile',
  'check_tx_status',
  'check_order_status',
  'get_pending_offers',
  'get_portfolio',
  'resolve_address',
  'register_domain',
  'set_primary_domain',
]);

// JSON-RPC methods an MCP client can legitimately send.
export const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
  'completion/complete',
  'logging/setLevel',
]);

/** A known tool or method name, else "unknown". */
export function boundLabel(name: string | null | undefined): string {
  const n = String(name ?? '');
  return KNOWN_TOOLS.has(n) || KNOWN_METHODS.has(n) ? n : 'unknown';
}
