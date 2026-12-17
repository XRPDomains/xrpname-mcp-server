/**
 * Cache layer — §12.2. Redis when REDIS_URL is set, in-memory fallback
 * otherwise (Buoc 0 local dev needs zero infra).
 */
import { Redis } from 'ioredis';
import { metrics } from '../lib/metrics.js';

export interface Cache {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
  /**
   * Atomically increment a counter and return the new value. Sets the TTL on
   * the first increment of a fresh key (fixed-window semantics). Backs the
   * rate limiter (src/lib/rate-limit.ts).
   */
  incr(key: string, ttlSeconds: number): Promise<number>;
  close(): Promise<void>;
}

/** Entries above which every write also sweeps a bounded slice of the map (XRP-06). */
const SWEEP_THRESHOLD = 1024;
/** Max entries examined per sweep step - keeps each write O(1) amortised. */
const SWEEP_BUDGET = 64;

export class MemoryCache implements Cache {
  private store = new Map<string, { value: unknown; expiresAt: number }>();
  private sweeper: Iterator<[string, { value: unknown; expiresAt: number }]> | null = null;

  /** Number of stored entries (expired ones included until swept). */
  size(): number {
    return this.store.size;
  }

  /**
   * Remove expired entries, examining at most `budget` of them, resuming where
   * the previous step stopped. Never removes an unexpired entry.
   */
  private sweep(budget = SWEEP_BUDGET): void {
    if (this.store.size <= SWEEP_THRESHOLD) return;
    const now = Date.now();
    for (let i = 0; i < budget; i++) {
      if (!this.sweeper) this.sweeper = this.store.entries();
      const n = this.sweeper.next();
      if (n.done) {
        this.sweeper = null;
        break;
      }
      const [k, v] = n.value;
      if (now > v.expiresAt) this.store.delete(k);
    }
  }

  async get<T>(key: string): Promise<T | null> {
    const hit = this.store.get(key);
    if (!hit) {
      metrics.recordCache('miss');
      return null;
    }
    if (Date.now() > hit.expiresAt) {
      this.store.delete(key);
      metrics.recordCache('miss');
      return null;
    }
    metrics.recordCache('hit');
    return hit.value as T;
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    this.store.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    this.sweep();
  }

  async del(...keys: string[]): Promise<void> {
    for (const k of keys) this.store.delete(k);
  }

  async incr(key: string, ttlSeconds: number): Promise<number> {
    const now = Date.now();
    const hit = this.store.get(key);
    if (!hit || now > hit.expiresAt) {
      this.store.set(key, { value: 1, expiresAt: now + ttlSeconds * 1000 });
      this.sweep(); // incr-only keys (rate-limit windows) are reclaimed too
      return 1;
    }
    const next = (typeof hit.value === 'number' ? hit.value : 0) + 1;
    hit.value = next; // keep original expiresAt → fixed window
    return next;
  }

  async close(): Promise<void> {
    this.store.clear();
  }
}

class RedisCache implements Cache {
  constructor(private redis: Redis) {}

  async get<T>(key: string): Promise<T | null> {
    const raw = await this.redis.get(key);
    metrics.recordCache(raw === null ? 'miss' : 'hit');
    return raw === null ? null : (JSON.parse(raw) as T);
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length) await this.redis.del(...keys);
  }

  async incr(key: string, ttlSeconds: number): Promise<number> {
    const next = await this.redis.incr(key);
    // Set TTL only when the key was just created, so the window doesn't slide.
    if (next === 1) await this.redis.expire(key, ttlSeconds);
    return next;
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

export function createCache(redisUrl: string | null): Cache {
  if (redisUrl) return new RedisCache(new Redis(redisUrl, { lazyConnect: false }));
  return new MemoryCache();
}
