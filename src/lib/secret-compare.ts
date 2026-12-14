/**
 * Constant-time secret comparison. Both sides are hashed first so the
 * comparison never leaks the expected length or a matching prefix.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export function secretEquals(given: unknown, expected: string | null): boolean {
  if (!expected || typeof given !== 'string' || given.length === 0) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Token from `Authorization: Bearer <t>` (preferred) or a `?token=` query value. */
export function requestToken(headers: Record<string, unknown>, query: unknown): string | null {
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m && m[1]) return m[1].trim();
  }
  const q = (query as { token?: unknown } | undefined)?.token;
  return typeof q === 'string' && q ? q : null;
}
