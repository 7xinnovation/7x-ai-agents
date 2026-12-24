import { clientAddress } from "@/lib/rateLimit";

/** A small fixed-window limiter for the portal's sign-in, per process. */
const hits = new Map<string, { count: number; resetAt: number }>();

export function tooManyAttempts(key: string, limit = 10, windowMs = 15 * 60 * 1000): boolean {
  const now = Date.now();
  const cur = hits.get(key);
  if (!cur || cur.resetAt < now) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    if (hits.size > 5000) for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
    return false;
  }
  cur.count += 1;
  return cur.count > limit;
}

/**
 * The key a limit is counted against.
 *
 * This read the FIRST entry of X-Forwarded-For (then X-Real-IP), both of which
 * arrive with the request: a caller who sent a different value each time was
 * never limited at all. The address now comes from lib/rateLimit, which reads
 * the entry the platform appended.
 */
export function clientKey(req: Request, extra = ""): string {
  return `${clientAddress(req)}|${extra.toLowerCase()}`;
}
