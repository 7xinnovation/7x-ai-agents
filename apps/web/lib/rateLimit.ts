import { isInternalRequest } from "./internalRequest";

/**
 * Rate limits for the public surface (pentest 2026-12: admin sign-in and the
 * chat endpoint answered every request, however many came).
 *
 * WHAT A LIMIT IS KEYED ON decides whether it is one. A key the caller picks is
 * a limit the caller resets. So:
 *
 *  - the CLIENT ADDRESS is the one the platform wrote, never one the caller
 *    sent. On Azure App Service the front end APPENDS the address it accepted
 *    the connection from to X-Forwarded-For, so the trustworthy value is the
 *    LAST entry; everything before it arrived with the request and says
 *    whatever the sender liked. X-Client-IP, X-Real-IP and the first entry of
 *    X-Forwarded-For are all caller-controlled and are not read here;
 *  - the TARGET (the account being signed in to, the conversation being
 *    written) is keyed as well, because an attacker with many addresses is
 *    still aiming at one of those.
 *
 * In memory, per process: there is no shared store in this deployment. With
 * several instances behind the load balancer the effective limit is the
 * configured one times the instance count, which still bounds what was
 * unbounded. A shared store is the upgrade if that ever matters.
 */
type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 50_000;

function sweep(now: number) {
  if (buckets.size < MAX_BUCKETS) return;
  for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
  // Still full of live windows: drop the oldest insertions rather than grow.
  if (buckets.size >= MAX_BUCKETS) {
    let n = buckets.size - MAX_BUCKETS + 1000;
    for (const k of buckets.keys()) {
      if (n-- <= 0) break;
      buckets.delete(k);
    }
  }
}

export interface Verdict {
  ok: boolean;
  /** Seconds until the window that refused this resets. 0 when allowed. */
  retryAfter: number;
}

/** Count one hit against `key`; refuse once more than `limit` land in `windowMs`. */
export function hit(key: string, limit: number, windowMs: number, now = Date.now()): Verdict {
  const cur = buckets.get(key);
  if (!cur || cur.resetAt <= now) {
    sweep(now);
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: limit >= 1, retryAfter: limit >= 1 ? 0 : Math.ceil(windowMs / 1000) };
  }
  cur.count += 1;
  if (cur.count > limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((cur.resetAt - now) / 1000)) };
  return { ok: true, retryAfter: 0 };
}

/** Is `key` already over `limit`, without counting this look? */
export function over(key: string, limit: number, now = Date.now()): Verdict {
  const cur = buckets.get(key);
  if (!cur || cur.resetAt <= now || cur.count < limit) return { ok: true, retryAfter: 0 };
  return { ok: false, retryAfter: Math.max(1, Math.ceil((cur.resetAt - now) / 1000)) };
}

export function clear(key: string) {
  buckets.delete(key);
}

/** Tests only. */
export function resetRateLimits() {
  buckets.clear();
}

/** "203.0.113.7:51234" and "[2001:db8::1]:443" are an address and a port; keep the address. */
function stripPort(v: string): string {
  const s = v.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (bracketed) return bracketed[1]!.toLowerCase();
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s)) return s.slice(0, s.lastIndexOf(":"));
  return s.toLowerCase();
}

/**
 * The address of whoever connected to the platform's front end.
 *
 * TRUSTED_PROXY_HOPS is how many proxies of OURS sit in front of App Service's
 * own front end (0 today). Each one appends an entry, so with a CDN or WAF in
 * front the client is one further from the end. Getting this wrong in the
 * other direction is safe: everyone shares the proxy's bucket, which is noisy
 * but cannot be chosen by a caller.
 */
export function clientAddress(req: Request): string {
  const entries = (req.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return "unknown";
  const hops = Math.max(0, Math.floor(Number(process.env.TRUSTED_PROXY_HOPS) || 0));
  const at = Math.max(0, entries.length - 1 - hops);
  return stripPort(entries[at]!) || "unknown";
}

const num = (name: string, fallback: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * ADMIN SIGN-IN. Two counters, because they stop different things:
 *  - per address: one machine trying many accounts or many passwords;
 *  - per account: many machines trying one account. Only FAILURES count here
 *    and a success clears it, so the owner of the account is slowed down only
 *    by somebody actually guessing at it.
 */
export const ADMIN_LOGIN = {
  windowMs: 15 * MINUTE,
  perAddress: () => num("ADMIN_LOGIN_MAX_PER_ADDRESS", 20),
  failuresPerAccount: () => num("ADMIN_LOGIN_MAX_FAILURES_PER_ACCOUNT", 8),
};

/**
 * CHAT. Every turn is a paid model call, so it is metered three ways:
 *  - per address per minute: a burst from one place;
 *  - per address per hour: the same thing done slowly;
 *  - per conversation per minute: one conversation driven from many addresses.
 *
 * The address figures are deliberately generous. Customers reach this from
 * mobile networks and offices where hundreds of people share an address, and a
 * person typing sends a handful of turns a minute; the widget adds a few of
 * its own (the account pulse, a turn after each upload, one after payment).
 * These numbers are far above a busy shared address and far below a script.
 */
export const CHAT = {
  perAddressPerMinute: () => num("CHAT_MAX_PER_ADDRESS_PER_MINUTE", 30),
  perAddressPerHour: () => num("CHAT_MAX_PER_ADDRESS_PER_HOUR", 600),
  perConversationPerMinute: () => num("CHAT_MAX_PER_CONVERSATION_PER_MINUTE", 20),
};

/** One chat turn from `address`, optionally continuing `conversationId`. */
export function chatTurnAllowed(address: string, conversationId?: string | null, now = Date.now()): Verdict {
  const checks: Verdict[] = [
    hit(`chat:addr:m:${address}`, CHAT.perAddressPerMinute(), MINUTE, now),
    hit(`chat:addr:h:${address}`, CHAT.perAddressPerHour(), HOUR, now),
  ];
  if (conversationId) checks.push(hit(`chat:conv:m:${conversationId.toLowerCase()}`, CHAT.perConversationPerMinute(), MINUTE, now));
  const refused = checks.filter((c) => !c.ok);
  if (refused.length === 0) return { ok: true, retryAfter: 0 };
  return { ok: false, retryAfter: Math.max(...refused.map((c) => c.retryAfter)) };
}

/**
 * THE OTHER ANONYMOUS ENDPOINTS THAT SPEND MONEY PER CALL: the intent
 * classifier, the transcript translator and the two voice routes. Same defect
 * as the chat endpoint (7X-F50) one door along, so the same meter, per client
 * address. Voice is the generous one: a spoken reply is fetched a sentence at
 * a time, so one answer is a dozen calls.
 */
const MODEL_CALLS: Record<string, { env: string; perMinute: number; perHour: number }> = {
  classify: { env: "CLASSIFY", perMinute: 30, perHour: 300 },
  translate: { env: "TRANSLATE", perMinute: 30, perHour: 300 },
  "voice-speak": { env: "VOICE_SPEAK", perMinute: 120, perHour: 1500 },
  "voice-transcribe": { env: "VOICE_TRANSCRIBE", perMinute: 40, perHour: 600 },
};

export function modelCallAllowed(req: Request, kind: keyof typeof MODEL_CALLS, now = Date.now()): Verdict {
  if (isInternalRequest(req)) return { ok: true, retryAfter: 0 };
  const cfg = MODEL_CALLS[kind]!;
  const address = clientAddress(req);
  const checks = [
    hit(`${kind}:addr:m:${address}`, num(`${cfg.env}_MAX_PER_ADDRESS_PER_MINUTE`, cfg.perMinute), MINUTE, now),
    hit(`${kind}:addr:h:${address}`, num(`${cfg.env}_MAX_PER_ADDRESS_PER_HOUR`, cfg.perHour), HOUR, now),
  ];
  const refused = checks.filter((c) => !c.ok);
  if (refused.length === 0) return { ok: true, retryAfter: 0 };
  return { ok: false, retryAfter: Math.max(...refused.map((c) => c.retryAfter)) };
}

/** The 429 those routes answer with. */
export function tooManyRequests(v: Verdict): Response {
  return new Response(JSON.stringify({ error: "rate_limited" }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(v.retryAfter), "Cache-Control": "no-store" },
  });
}
