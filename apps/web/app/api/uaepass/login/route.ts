import { NextRequest, NextResponse } from "next/server";
import { uaePassConfigured, uaePassMock, uaePassMockAllowed, buildAuthorizeUrl, resolveRedirectUri, requestOrigin, safeReturnTo } from "@/lib/uaepass";
import { getAgentBySlug } from "@/lib/agents";
import { mayUseConversation } from "@/lib/conversationAccess";
import { mintConversationToken } from "@/lib/conversationToken";

export const runtime = "nodejs";

/**
 * Customer UAE PASS sign-in — step 1. Redirects to the UAE PASS authorize page.
 * Carries the conversation id + return URL in a short-lived signed-ish cookie so
 * the callback can attach the obtained session to the right conversation.
 * Query: cid (conversationId), agent (slug), returnTo (embed URL to come back to).
 */
export async function GET(req: NextRequest) {
  const origin = requestOrigin(req);
  // The conversation the sign-in will be attached to, only if it is the
  // caller's (pentest 2026-12, 7X-F27's root cause): this is a navigation, so
  // the widget passes the conversation's token as ?ct=. An id offered without
  // it is forgotten here and the callback opens a new conversation instead of
  // signing this visitor in to somebody else's. The token rides in the flow
  // cookie so the callback can check it again: the cookie is client-side
  // storage and is not taken on trust there.
  const askedCid = req.nextUrl.searchParams.get("cid") ?? "";
  const cid = askedCid && (await mayUseConversation(req, askedCid, req.nextUrl.searchParams.get("ct"))) ? askedCid : "";
  const ct = cid ? mintConversationToken(cid) : "";
  const agent = req.nextUrl.searchParams.get("agent") ?? "";
  // Each tenant registers its own UAE PASS client, so which credentials apply
  // depends on which agent is signing in — see cfg() in lib/uaepass.
  const known = agent ? await getAgentBySlug(agent) : undefined;
  const tenant = known?.definition.tenantSlug;
  if (!uaePassConfigured(tenant)) {
    return NextResponse.json(
      { error: "uaepass_not_configured", hint: `Set UAEPASS_CLIENT_ID/SECRET/BASE${tenant ? ` or the ${tenant.toUpperCase()}-scoped variants` : ""}.` },
      { status: 501 }
    );
  }
  // Checked HERE rather than at the callback, so a return address we would not
  // honour is refused before the customer is sent to UAE PASS at all — and so
  // the address that travels in the flow cookie is already one we trust.
  const returnTo =
    safeReturnTo(req.nextUrl.searchParams.get("returnTo"), origin, known?.definition.allowedOrigins ?? []) ||
    `${origin}/embed/${agent}`;
  // Popup mode: the embed opened this flow in a popup window (it can't redirect
  // its own iframe to UAE PASS — frame-ancestors forbids it). The callback then
  // notifies the opener via postMessage and closes instead of redirecting.
  const popup = req.nextUrl.searchParams.get("popup") === "1";
  /**
   * They have just signed out and want to come back as somebody else.
   *
   * UAE PASS is single sign-on: our sign-out ends our session and leaves
   * theirs, so without this the next tap walks straight back in as the same
   * person. Set by the widget only on the sign-in that FOLLOWS a sign-out —
   * a first sign-in still gets the benefit of an existing session.
   */
  const forceLogin = req.nextUrl.searchParams.get("switch") === "1" || req.cookies.get("uaepass_relogin")?.value === "1";
  const state = crypto.randomUUID();
  // Mock this request when the whole deployment is mocked (dev), OR when the caller
  // opted in with ?mock=1 and the deployment permits it (UAEPASS_MOCK_ALLOWED) — so
  // testers can simulate a login on a live URL while real customers still get UAE
  // PASS. The decision rides in the flow cookie so the callback stays consistent.
  const wantMock = uaePassMock() || (uaePassMockAllowed() && req.nextUrl.searchParams.get("mock") === "1");
  // Mock mode: skip UAE PASS, go straight to our callback with a fake code so the
  // full flow can be tested without a real UAE PASS session.
  const target = wantMock
    ? `${origin}/api/uaepass/callback?code=MOCK_CODE&state=${state}`
    : buildAuthorizeUrl(resolveRedirectUri(origin), state, tenant, { forceLogin });

  const res = NextResponse.redirect(target);
  res.cookies.set("uaepass_flow", JSON.stringify({ state, cid, ct, agent, returnTo, popup, mock: wantMock }), {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 600,
  });
  return res;
}
