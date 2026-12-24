import { createHmac, timingSafeEqual } from "node:crypto";
import { serverSecretMaterial } from "./serverSecret";

/**
 * WHO MAY READ OR WRITE A CONVERSATION (pentest 2026-12, 7X-F27 / 7X-F28).
 *
 * A conversation id was the whole credential: GET /api/conversations/<id>
 * returned the transcript to anyone quoting it, and POST /api/chat appended to
 * it. The id is a UUID and cannot be guessed, but it is not a secret either. It
 * is in URLs (?cid=, the receipt link, the QR hand-off), in logs, in the admin
 * console and in support tickets, and none of those places treat it as one.
 *
 * So the id stays a NAME and this is the KEY: a token the server issues when it
 * creates a conversation (or when the caller has otherwise proved it is theirs:
 * a redeemed handoff code, a verified sign-in the server itself started) and
 * requires on every later read or write.
 *
 *   token = "ct1_" + base64url(HMAC-SHA256(server key, conversation id))
 *
 * Stateless on purpose: no column, no migration on two live databases, and any
 * server path that legitimately hands a conversation id to a browser can hand
 * the token with it. It cannot be computed without the server key, so knowing
 * an id is no longer enough to do anything with it.
 *
 * HOW THE BROWSER PRESENTS IT. The widget runs inside an iframe on somebody
 * else's site, where a cookie of ours is a third-party cookie and is often not
 * sent at all. So the token travels in a header the widget adds itself:
 *
 *   X-Conversation-Token: <token>[, <token> …]
 *
 * (several, because a master agent holds one conversation per service). The
 * same token is ALSO set as a cookie (Partitioned, so it works inside the
 * iframe wherever the browser supports that) purely as a fallback for a page
 * that was already open when this shipped and is still running the old script,
 * which knows nothing about the header.
 */
const PREFIX = "ct1_";
const HEADER = "x-conversation-token";
const COOKIE = "dlg_ct";
/** How many conversations one browser's cookie vouches for; the newest win. */
const COOKIE_MAX_TOKENS = 8;
const COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^ct1_[A-Za-z0-9_-]{43}$/;

export const isConversationId = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

function key(): Buffer {
  // Domain-separated, so a value signed here can never pass for anything else
  // signed with the same deployment secret.
  return createHmac("sha256", "dialog:conversation-token:v1").update(serverSecretMaterial()).digest();
}

/** The token for a conversation. Call only for a conversation the caller has a right to. */
export function mintConversationToken(conversationId: string): string {
  return PREFIX + createHmac("sha256", key()).update(conversationId.toLowerCase()).digest("base64url");
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Is this token the one for this conversation? */
export function verifyConversationToken(conversationId: unknown, token: unknown): boolean {
  if (!isConversationId(conversationId) || typeof token !== "string" || !TOKEN_RE.test(token)) return false;
  return same(mintConversationToken(conversationId), token);
}

const split = (v: string | null | undefined): string[] =>
  (v ?? "")
    .split(/[\s,.]+/)
    .map((s) => s.trim())
    .filter((s) => TOKEN_RE.test(s));

function cookieTokens(req: Request): string[] {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return split(decodeURIComponent(part.slice(i + 1).trim()));
  }
  return [];
}

/** Every token the request carries: the header, the cookie, and any the route read from its own body or URL. */
export function presentedTokens(req: Request, ...explicit: unknown[]): string[] {
  const out = new Set<string>();
  for (const e of explicit) if (typeof e === "string") for (const t of split(e)) out.add(t);
  for (const t of split(req.headers.get(HEADER))) out.add(t);
  for (const t of cookieTokens(req)) out.add(t);
  // Bounded: a request that offers a thousand tokens costs a thousand HMACs.
  return [...out].slice(0, 32);
}

/**
 * Did the caller prove this conversation is theirs?
 *
 * `explicit` is for the two places a header cannot go: a link the browser
 * navigates to (?ct=) and a value the route already parsed out of its body.
 */
export function holdsConversation(req: Request, conversationId: unknown, ...explicit: unknown[]): boolean {
  if (!isConversationId(conversationId)) return false;
  const expected = mintConversationToken(conversationId);
  let ok = false;
  // No early exit: every presented token is compared, so timing says nothing
  // about which one matched.
  for (const t of presentedTokens(req, ...explicit)) if (same(expected, t)) ok = true;
  return ok;
}

/**
 * The conversations a request was just given tokens for, so the response can
 * carry the cookie too. Keyed on the request object: nothing is shared between
 * requests and nothing outlives one.
 */
const issued = new WeakMap<Request, Set<string>>();

/**
 * Issue the token for a conversation to the caller of `req`.
 *
 * Only ever called where the server created the conversation in this request,
 * or the caller has just proved it is theirs. Returns the token for the
 * response body; `withConversationCookie` adds the cookie.
 */
export function issueConversationToken(req: Request, conversationId: string): string {
  const set = issued.get(req) ?? new Set<string>();
  set.add(conversationId);
  issued.set(req, set);
  return mintConversationToken(conversationId);
}

/**
 * Add the fallback cookie for whatever was issued during this request.
 *
 * SameSite=None; Secure; Partitioned in production, because the widget is a
 * third-party frame: a Lax cookie would never be sent from inside it, and an
 * unpartitioned None cookie is exactly what browsers are removing. Partitioned
 * also means the cookie is only ever sent under the top-level site it was set
 * under, so another site framing or calling us does not carry it.
 */
export function withConversationCookie<T extends Response>(req: Request, res: T): T {
  const ids = issued.get(req);
  if (!ids || ids.size === 0) return res;
  const fresh = [...ids].map(mintConversationToken);
  const kept = cookieTokens(req).filter((t) => !fresh.includes(t));
  const value = [...fresh, ...kept].slice(0, COOKIE_MAX_TOKENS).join(".");
  const secure = process.env.NODE_ENV === "production";
  const attrs = [
    `${COOKIE}=${value}`,
    "Path=/api",
    `Max-Age=${COOKIE_MAX_AGE_S}`,
    "HttpOnly",
    ...(secure ? ["Secure", "SameSite=None", "Partitioned"] : ["SameSite=Lax"]),
  ];
  try {
    res.headers.append("set-cookie", attrs.join("; "));
  } catch {
    /* an immutable response: the header token still works without the cookie */
  }
  return res;
}

/**
 * CONVERSATIONS THAT WERE ALREADY OPEN WHEN THIS SHIPPED.
 *
 * Their browsers were never given a token and there is no way to tell the
 * browser that started one from anyone else quoting its id, which is the defect
 * itself. So by default they are simply not resumable from the browser: the
 * widget finds its saved id refused, forgets it, and starts a new conversation.
 * Nothing is deleted; the transcript and case stay in the console.
 *
 * A deployment that would rather not cut off the customers who are mid-way at
 * the moment of the deploy can set BOTH of these, and for that window only a
 * conversation created before the cutoff is accepted without a token (and is
 * handed one, so the same browser carries on with it afterwards):
 *
 *   CONVERSATION_TOKEN_LEGACY_CREATED_BEFORE   the deploy time, ISO-8601
 *   CONVERSATION_TOKEN_LEGACY_ACCEPT_UNTIL     when the allowance ends, ISO-8601
 *
 * The window is capped at 72 hours after the cutoff whatever is configured, so
 * a forgotten setting cannot leave the old behaviour on for good. Unset, there
 * is no allowance at all.
 */
const LEGACY_MAX_WINDOW_MS = 72 * 60 * 60 * 1000;

export function legacyAllowance(now = Date.now()): { createdBefore: number } | null {
  const before = Date.parse(process.env.CONVERSATION_TOKEN_LEGACY_CREATED_BEFORE ?? "");
  const until = Date.parse(process.env.CONVERSATION_TOKEN_LEGACY_ACCEPT_UNTIL ?? "");
  if (!Number.isFinite(before) || !Number.isFinite(until)) return null;
  if (now >= Math.min(until, before + LEGACY_MAX_WINDOW_MS)) return null;
  return { createdBefore: before };
}

/** Is a conversation created at `createdAt` inside the allowance right now? */
export function legacyAccepted(createdAt: Date | null | undefined, now = Date.now()): boolean {
  const a = legacyAllowance(now);
  return Boolean(a && createdAt && createdAt.getTime() < a.createdBefore);
}

export const CONVERSATION_TOKEN_HEADER = HEADER;
