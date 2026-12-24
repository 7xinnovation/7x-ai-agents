/**
 * The widget's side of conversation tokens (see lib/conversationToken).
 *
 * The server issues a token with every conversation it creates and requires it
 * on every later read or write. This keeps them, and adds them to each request
 * the widget makes to our own API (relative /api/ paths only):
 *
 *   X-Conversation-Token: <token>[, <token> …]
 *
 * A header, not a cookie, because the widget runs inside an iframe on somebody
 * else's site, where our cookies are third-party and frequently not sent.
 *
 * Kept in localStorage beside the conversation ids they belong to (the same
 * place, and the same partition, as `dlg-conv-<agent>`), with a copy in memory
 * for the privacy modes where storage throws. A master agent holds one
 * conversation per service, so there can be several; the server matches each
 * id against whichever token fits, so sending all of them is correct and there
 * is nothing to choose.
 */
const KEY = "dlg-conv-tokens";
/** Newest last. More than a browser plausibly has live conversations for. */
const MAX = 12;
const TOKEN_RE = /^ct1_[A-Za-z0-9_-]{43}$/;

let memory: [string, string][] = [];

function read(): [string, string][] {
  try {
    const v = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(v)) {
      const stored = v.filter((p): p is [string, string] => Array.isArray(p) && typeof p[0] === "string" && typeof p[1] === "string" && TOKEN_RE.test(p[1]));
      // Memory wins for anything storage does not have (it may have refused the write).
      const ids = new Set(stored.map((p) => p[0]));
      return [...stored, ...memory.filter((p) => !ids.has(p[0]))].slice(-MAX);
    }
  } catch {
    /* private mode, or not in a browser */
  }
  return memory;
}

/** Keep the token the server just issued for a conversation. */
export function rememberConversationToken(conversationId: unknown, token: unknown): void {
  if (typeof conversationId !== "string" || typeof token !== "string" || !TOKEN_RE.test(token)) return;
  const next = [...read().filter((p) => p[0] !== conversationId), [conversationId, token] as [string, string]].slice(-MAX);
  memory = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* private mode: the in-memory copy carries this page load */
  }
}

export function conversationTokenFor(conversationId: string | null | undefined): string | undefined {
  if (!conversationId) return undefined;
  return read().find((p) => p[0] === conversationId)?.[1];
}

/**
 * `fetch` for the widget: the same call, with the tokens this browser holds
 * added when the request is to our own API. Anything else (another origin, a
 * Request object, a page asset) goes through untouched, so no third party is
 * ever sent a token.
 */
const nativeFetch: typeof globalThis.fetch = (...args) => globalThis.fetch(...args);

export function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const ours = typeof input === "string" && input.startsWith("/api/");
  const tokens = !ours || typeof window === "undefined" ? [] : read().map((p) => p[1]);
  if (tokens.length === 0) return nativeFetch(input, init);
  const headers = new Headers(init.headers);
  headers.set("X-Conversation-Token", tokens.join(", "));
  return nativeFetch(input, { ...init, headers });
}
