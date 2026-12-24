import { NextRequest, NextResponse } from "next/server";
import { uaePassConfigured, uaePassMockAllowed, exchangeCode, resolveRedirectUri, requestOrigin, safeReturnTo } from "@/lib/uaepass";
import { saveSessionToken, markAuthenticated, getOrCreateSession, rememberVerifiedEmiratesId, mutateCase } from "@/lib/conversation";
import { contactSeed } from "@/lib/knownContact";
import { getAgentBySlug } from "@/lib/agents";
import { MOCK_PERSONA_SUB, MOCK_PERSONA_NAME, MOCK_PERSONA_EID } from "@/lib/mockPersona";
import { log } from "@/lib/logger";
import { mayUseConversation } from "@/lib/conversationAccess";
import { issueConversationToken, withConversationCookie } from "@/lib/conversationToken";

export const runtime = "nodejs";

/**
 * Customer UAE PASS sign-in — step 2. Exchanges the auth code for the user's
 * access token + identity, attaches it to the conversation (the token becomes the
 * session bearer reused for protected integration calls), then returns to the embed.
 */
export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state");
  const err = req.nextUrl.searchParams.get("error");
  let flow: { state?: string; cid?: string; ct?: string; agent?: string; returnTo?: string; popup?: boolean; mock?: boolean } = {};
  try { flow = JSON.parse(req.cookies.get("uaepass_flow")?.value ?? "{}"); } catch { /* ignore */ }
  // The flow cookie is client-side storage: whoever holds the browser can write
  // any conversation id into it. The id is honoured only with that
  // conversation's token beside it (the login route put it there after checking
  // it); otherwise it is dropped and the sign-in lands in a new conversation.
  // This route goes on to hand the conversation's token back, so taking the id
  // on trust would turn a sign-in of one's own into the key to anybody's
  // conversation (pentest 2026-12, 7X-F27 / 7X-F28's root cause).
  if (flow.cid && !(await mayUseConversation(req, flow.cid, flow.ct))) flow.cid = undefined;
  // Honour the mock decision made at login, but only if this deployment still
  // permits it (guards against a stale cookie after the flag is turned off).
  const isMock = uaePassMockAllowed() && Boolean(flow.mock);
  // The code was issued to the tenant's OWN UAE PASS client at login, so it can
  // only be redeemed with that tenant's credentials. Reading them from the flow
  // cookie's agent keeps both halves of the round trip on the same client.
  const flowAgent = flow.agent ? await getAgentBySlug(flow.agent) : undefined;
  const flowTenant = flowAgent?.definition.tenantSlug;
  // The cookie was written by our own login route, which already refused an
  // address we do not trust — but a cookie is client-side storage, so the
  // destination is checked again here rather than assumed. Anything that does
  // not pass is treated as absent, and the customer lands on the embed.
  const home = `${requestOrigin(req)}/embed/${flow.agent ?? ""}`;
  const returnTo =
    safeReturnTo(flow.returnTo, requestOrigin(req), flowAgent?.definition.allowedOrigins ?? []) ?? home;
  if (!uaePassConfigured(flowTenant)) return NextResponse.json({ error: "uaepass_not_configured" }, { status: 501 });

  const back = (params: Record<string, string>, cid: string | undefined = flow.cid) => {
    // The conversation's token travels back with its id: `cid` here is either
    // the one this browser proved above or one this request has just created.
    const ct = cid ? issueConversationToken(req, cid) : null;
    // Popup flow: hand the result back to the chat via postMessage and close —
    // the embed stays exactly where it was (no page navigation at all).
    if (flow.popup) {
      // postMessage must target the OPENER's origin (the embed), not this request's
      // internal origin (localhost behind the proxy) or the message is dropped.
      let targetOrigin = requestOrigin(req);
      try { targetOrigin = new URL(returnTo).origin; } catch { /* keep default */ }
      // The token is posted only to a window on OUR origin (the widget).
      const ours = targetOrigin === new URL(requestOrigin(req)).origin;
      const payload = JSON.stringify({ source: "dialog-uaepass", status: params.uaepass ?? "ok", cid: cid ?? null, ct: ours ? ct : null });
      const origin = JSON.stringify(targetOrigin);
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in complete</title></head>
<body style="font-family:-apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;color:#505b71;background:#f9f8f5">
<p>Returning you to the chat…</p>
<script>try{if(window.opener)window.opener.postMessage(${payload},${origin});}catch(e){}window.close();</script>
</body></html>`;
      const res = new NextResponse(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      res.cookies.delete("uaepass_flow");
      // Signed in for real: the sign-out's "ask again" is spent.
      if ((params.uaepass ?? "ok") === "ok") res.cookies.delete("uaepass_relogin");
      return withConversationCookie(req, res);
    }
    const url = new URL(returnTo);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (cid) url.searchParams.set("cid", cid);
    // The token goes in the address only when the address is OURS (the embed
    // page reads it). A host page gets the id as before and never the token.
    if (cid && ct && url.origin === new URL(requestOrigin(req)).origin) url.searchParams.set("ct", ct);
    const res = NextResponse.redirect(url.toString());
    res.cookies.delete("uaepass_flow");
    if ((params.uaepass ?? "ok") === "ok") res.cookies.delete("uaepass_relogin");
    return withConversationCookie(req, res);
  };

  if (err) return back({ uaepass: "cancelled" });
  if (!code || !state || state !== flow.state) return back({ uaepass: "invalid_state" });

  try {
    // Mock mode: synthesize a verified identity instead of calling UAE PASS, so the
    // sign-in → session → authenticated flow is testable without registration.
    const id = isMock
      ? { accessToken: `mock-uaepass-${crypto.randomUUID()}`, sub: MOCK_PERSONA_SUB, name: MOCK_PERSONA_NAME, emiratesId: MOCK_PERSONA_EID }
      : await exchangeCode(code, resolveRedirectUri(requestOrigin(req)), flowTenant);
    // Signed in before the first message → no conversation exists yet. Create it
    // here so the verified identity has somewhere to live; the redirect's ?cid=
    // pins it in the embed, and the post-sign-in pulse lands in it.
    let cid = flow.cid;
    let caseId: string | undefined;
    if (flow.agent) {
      const agent = await getAgentBySlug(flow.agent);
      if (agent) {
        // Resolved whether or not a conversation already exists: the Emirates ID
        // below belongs on the case, and before this the session was only looked
        // up when there was no conversation yet.
        const s = await getOrCreateSession({
          agentId: agent.id,
          conversationId: cid,
          locale: "en",
          authenticated: false,
        });
        cid = s.conversationId;
        caseId = s.caseId;
      }
    }
    if (cid) {
      // Stored as an IDENTITY token (kind "uaepass"), not a backend API session:
      // only integrations that declare authType "uaepass_live" may use it as their
      // bearer. Anything else keeps using its own stored service credentials —
      // FB-1485: a UAE PASS access token sent to Emirates Post 401s, and the agent
      // then told an already-signed-in customer to sign in again.
      // In mock mode the "token" is a synthetic placeholder no backend would
      // accept, so it is not stored at all; the mock persona stays authenticated
      // for journey gating.
      if (!isMock) await saveSessionToken(cid, id.accessToken, "uaepass");
      await markAuthenticated(cid, id.sub);
      // The Emirates ID UAE PASS just verified. EPGL's licence registry accepts
      // nothing else, so a sign-in that drops it leaves the lookup with no input.
      if (caseId && id.emiratesId) await rememberVerifiedEmiratesId(caseId, id.emiratesId);
      // The name, mobile and email on their profile, so the journey can show them for
      // confirmation instead of asking someone who has just signed in to type
      // out what we were handed. Never overwrites an answer already given.
      if (caseId && (id.mobile || id.email || id.name)) {
        try {
          await mutateCase(caseId, (st) => {
            const seed = contactSeed(st, { mobile: id.mobile, email: id.email, name: id.name });
            return Object.keys(seed).length ? { ...st, data: { ...st.data, ...seed } } : st;
          });
        } catch {
          /* the sign-in has already succeeded; never fail it for a convenience */
        }
      }
    }
    return back({ uaepass: "ok" }, cid);
  } catch (e) {
    log.error("uaepass_callback_failed", e, { cid: flow.cid });
    return back({ uaepass: "error" });
  }
}
