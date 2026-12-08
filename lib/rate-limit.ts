/**
 * Small in-memory fixed-window rate limiter (per server process).
 * Used to cap OTP sends (each SMS costs money) and wrong-code guesses.
 * With several server instances each keeps its own counts — limits are then
 * per instance, which is still a hard ceiling against abuse.
 */

type Bucket = { n: number; reset: number };

const g = globalThis as typeof globalThis & { __rateLimit?: Map<string, Bucket> };
const store: Map<string, Bucket> = (g.__rateLimit ??= new Map());

const MAX_KEYS = 50_000;

function prune(now: number) {
    for (const [k, b] of store) if (b.reset <= now) store.delete(k);
    // Still too big (flood of unique keys): drop the oldest entries
    if (store.size > MAX_KEYS) {
        let extra = store.size - MAX_KEYS;
        for (const k of store.keys()) { if (extra-- <= 0) break; store.delete(k); }
    }
}

function bucket(key: string, windowMs: number, now: number): Bucket {
    let b = store.get(key);
    if (!b || b.reset <= now) {
        b = { n: 0, reset: now + windowMs };
        store.set(key, b);
        if (store.size > MAX_KEYS) prune(now);
    }
    return b;
}

/** Seconds until `key` may be used again, or 0 if it is under `limit`. Does not count. */
export function blockedFor(key: string, limit: number): number {
    const now = Date.now();
    const b = store.get(key);
    if (!b || b.reset <= now || b.n < limit) return 0;
    return Math.ceil((b.reset - now) / 1000);
}

/** Counts one use of `key` in a `windowMs` window. */
export function hit(key: string, windowMs: number): number {
    const b = bucket(key, windowMs, Date.now());
    return ++b.n;
}

/** Current count for `key` (0 if expired / unseen). */
export function count(key: string): number {
    const b = store.get(key);
    return b && b.reset > Date.now() ? b.n : 0;
}
