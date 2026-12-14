/**
 * Shared MCP tool annotations (spec 2025-06-18+). Every XRPName tool is
 * read-only on the server — it never signs or writes on-chain; write actions
 * (register, set primary) return a link the wallet signs on xrpdomains.xyz —
 * and every tool reaches external XRPL / registry data (openWorld). Clients use
 * these hints to decide safe auto-execution and display.
 */
export function readOnly(title: string, idempotent = true) {
  // All four hints set explicitly (directories such as OpenAI's reject tools
  // with missing hints). destructiveHint is false: nothing is ever written.
  return { title, readOnlyHint: true, destructiveHint: false, idempotentHint: idempotent, openWorldHint: true };
}
