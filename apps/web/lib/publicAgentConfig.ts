import type { AgentDefinition } from "@dialog/config";

/**
 * What GET /api/agents/<slug> gives to whom (pentest 2026-12, 7X-F42). The
 * route explains the three callers; these are the projections and the origin
 * rules, kept here so they can be tested without a database.
 */

/** Anyone: enough to place the launcher and name the assistant. Nothing else. */
export function minimalAgentConfig(d: AgentDefinition) {
  return {
    slug: d.slug,
    name: d.name,
    locales: d.locales,
    theme: { brandName: d.theme?.brandName, launcher: d.theme?.launcher },
  };
}

/**
 * The holder of a conversation on this agent, on the phone upload page: the
 * look of the page and the document slots. No fields, no option codes, no
 * intents, no greeting, no origin allow-list.
 */
export function uploadAgentConfig(d: AgentDefinition) {
  return {
    ...minimalAgentConfig(d),
    theme: d.theme,
    documentsDisclaimer: d.documentsDisclaimer,
    journeys: d.journeys.map((j) => ({
      key: j.key,
      title: j.title,
      steps: j.steps.map((s) => ({
        key: s.key,
        documents: s.documents.map((doc) => ({
          key: doc.key,
          label: doc.label,
          requirement: doc.requirement,
          condition: doc.condition,
          acceptedFormats: doc.acceptedFormats,
          maxSizeMb: doc.maxSizeMb,
        })),
      })),
    })),
  };
}

type Req = { headers: { get(name: string): string | null } };

function sameOrigin(req: Req, origin: string): boolean {
  try {
    const o = new URL(origin);
    // `Host` only: X-Forwarded-Host is whatever the caller sends (App Service does
    // not set it), so trusting it let a caller name any origin as "ours".
    const host = (req.headers.get("host") ?? "").trim().toLowerCase();
    if (host && o.host.toLowerCase() === host) return true;
    const pinned = process.env.PUBLIC_APP_URL || process.env.NEXT_PUBLIC_DIALOG_HOST;
    return Boolean(pinned && new URL(pinned).origin === o.origin);
  } catch {
    return false;
  }
}

export function originAllowed(origin: string, allowedOrigins: string[]): boolean {
  return allowedOrigins.some((o) => {
    try {
      return new URL(o).origin === origin;
    } catch {
      return false;
    }
  });
}

/**
 * The embed loader calls this from the HOST page, not from our own origin, so the
 * response needs CORS or the browser drops it -- and it did: the launcher lost its
 * brand colour and every host console showed a blocked-by-CORS error that reads like
 * the widget is broken when it is only the theme lookup that failed.
 *
 * Echoed per request rather than "*", and only for an origin the agent already names
 * in allowedOrigins, so this exposes nothing the agent has not already agreed to be
 * embedded by. An agent with no allowedOrigins gets no CORS at all.
 */
export function corsHeaders(req: Req, allowedOrigins: string[]): Record<string, string> {
  const origin = req.headers.get("origin");
  // Vary matters: without it a cache could serve one host's allow-header to another.
  if (!origin || !originAllowed(origin, allowedOrigins)) return { vary: "Origin" };
  return { "access-control-allow-origin": origin, vary: "Origin" };
}

/**
 * A cross-site browser request from a site this agent has not approved.
 * No Origin header (curl, our own server, a same-origin fetch) is not a
 * browser on another site; an agent with no list has not restricted anything.
 */
export function foreignOrigin(req: Req, allowedOrigins: string[]): boolean {
  const origin = req.headers.get("origin");
  if (!origin || allowedOrigins.length === 0) return false;
  return !originAllowed(origin, allowedOrigins) && !sameOrigin(req, origin);
}

