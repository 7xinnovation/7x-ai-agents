import { NextRequest, NextResponse } from "next/server";
import { getAgentBySlug } from "@/lib/agents";
import { getOrCreateSession, markAuthenticated, rememberVerifiedEmiratesId, saveSessionToken } from "@/lib/conversation";
import { epUsersBaseUrl, hostTokenConfigured, introspectEmiratesPostToken, verifyHostToken } from "@/lib/hostToken";
import { mintHandoff, readHandoff, HANDOFF_TTL_MS } from "@/lib/handoff";
import { log } from "@/lib/logger";
import { isMaster, delegateSlugs, defaultDelegate } from "@/lib/masterAgent";
import { mayUseConversation } from "@/lib/conversationAccess";
import { issueConversationToken, withConversationCookie } from "@/lib/conversationToken";

export const runtime = "nodejs";

/**
 * Exchange a native app's session token for a short-lived handoff code.
 *
 * POST { agent, token }            <- from NATIVE code, never from the WebView
 *   -> { handoff, conversationId, expiresIn }
 *
 * POST { agent, handoff }          <- from the widget, once it has loaded
 *   -> { ok, conversationId }
 *
 * The point of the pair is that the customer's Emirates Post token goes app ->
 * us and stops there. We verify it, attach it to a conversation encrypted at
 * rest, and the widget is given a code that names that conversation and nothing
 * else. The chat route reads the real token off the conversation, as it already
 * does for a customer who signed in through a hosting page.
 *
 * Verification is the same two shapes as /api/uaepass/host, decided by what the
 * token IS: a signed JWS against our key, or an opaque Emirates Post token
 * validated by using it. We never take the caller's word for who they are.
 */
export async function POST(req: NextRequest) {
  let body: { agent?: string; token?: string; handoff?: string; locale?: string; cid?: string } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
  }
  const slug = body.agent;
  if (!slug) return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
  const agent = await getAgentBySlug(slug);
  if (!agent) return NextResponse.json({ ok: false, error: "unknown_agent" }, { status: 404 });

  // --- Redeem -------------------------------------------------------------
  if (body.handoff) {
    /**
     * A MASTER AGENT (ep-master) redeems for itself or any of its delegates.
     *
     * 11 November: the app was switched from nxn-dialog to ep-master and "click
     * login, nothing happens". The code is minted for the delegate that holds
     * the customer's Emirates Post account (below), and the widget asks as
     * whichever delegate is active — two slugs, one sign-in, refused as
     * wrong_agent every time.
     */
    const allowed = isMaster(agent.definition) ? [slug, ...delegateSlugs(agent.definition)] : [slug];
    const r = readHandoff(body.handoff, allowed);
    if (!r.ok) {
      log.warn("handoff_refused", { agentId: agent.id, reason: r.reason });
      // One answer for every failure. Which of them it was is ours to know, not
      // something to tell whoever is holding the code.
      return NextResponse.json({ ok: false, error: "invalid_handoff" }, { status: 401 });
    }
    // A code only this server can mint, naming this conversation, redeemed in
    // time: that is proof enough that the conversation is the caller's, so the
    // conversation's token goes back with its id (lib/conversationToken).
    return withConversationCookie(
      req,
      NextResponse.json({ ok: true, conversationId: r.claims.cid, conversationToken: issueConversationToken(req, r.claims.cid), agent: r.claims.agent })
    );
  }

  // --- Mint ---------------------------------------------------------------
  const token = body.token;
  if (!token) return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });

  const looksSigned = token.split(".").length === 3;
  /**
   * WHO CHECKS THE TOKEN. For an ordinary agent, itself. For a MASTER, the
   * delegate that can: ep-master has no Emirates Post users service of its own
   * (that is NXN's integration), so checking the app's token against the
   * master found nothing to check it with and refused every sign-in — the
   * other half of "click login, nothing happens" (11 November). The
   * conversation is then that delegate's, which is what the master's chat
   * route expects a conversation id to be.
   */
  type Loaded = NonNullable<Awaited<ReturnType<typeof getAgentBySlug>>>;
  const candidates: { slug: string; a: Loaded }[] = [];
  if (isMaster(agent.definition)) {
    const first = defaultDelegate(agent.definition);
    const order = [first, ...delegateSlugs(agent.definition).filter((s) => s !== first)].filter(Boolean) as string[];
    for (const s of order) {
      const d = await getAgentBySlug(s);
      if (d) candidates.push({ slug: s, a: d });
    }
  } else candidates.push({ slug, a: agent });

  let sub: string | undefined;
  let emiratesId: string | undefined;
  let reason = "";
  let owner: Loaded = agent;
  let ownerSlug = slug;
  for (const { slug: candSlug, a: cand } of candidates) {
    // Scoped to the tenant: see the note in lib/hostToken. A key installed for one
    // host must never be used to check another's token.
    const tenant = cand.definition.tenantSlug;
    if (looksSigned && hostTokenConfigured(tenant)) {
      const v = verifyHostToken(token, { tenant });
      if (v.ok) sub = v.claims.sub;
      else reason = v.reason;
    } else {
      const usersBase = await epUsersBaseUrl(cand.id, cand.definition.activeEnvironment ?? "production");
      if (!usersBase) {
        reason ||= "no host users service configured for this environment";
        continue;
      }
      const v = await introspectEmiratesPostToken(token, usersBase);
      if (v.ok) {
        sub = v.identity.sub;
        emiratesId = v.identity.emiratesId;
      } else reason = v.reason;
    }
    if (sub) {
      owner = cand;
      ownerSlug = candSlug;
      break;
    }
  }
  if (!sub) {
    log.warn("handoff_token_rejected", { agentId: agent.id, reason, signed: looksSigned });
    return NextResponse.json({ ok: false, error: "invalid_token" }, { status: 401 });
  }

  const locale = body.locale === "ar" ? "ar" : "en";
  // An existing conversation is signed in only if it is the caller's (they hold
  // its token). A valid sign-in of one's own must not be attachable to somebody
  // else's conversation by quoting its id (pentest 2026-12, 7X-F27's root cause).
  const ownCid = body.cid && (await mayUseConversation(req, body.cid)) ? body.cid : undefined;
  const session = await getOrCreateSession({
    agentId: owner.id,
    conversationId: ownCid,
    locale,
    authenticated: false,
  });
  // Stored encrypted against the conversation, which is where the chat route
  // reads it from. This is the whole trick: the token lives here, not in the app's
  // WebView, and the code handed back cannot be replayed against Emirates Post.
  await saveSessionToken(session.conversationId, token, "backend");
  await markAuthenticated(session.conversationId, sub);
  if (emiratesId && session.caseId) await rememberVerifiedEmiratesId(session.caseId, emiratesId);

  const handoff = mintHandoff(session.conversationId, ownerSlug);
  if (!handoff) {
    // encryptSecret returns null with no SECRETS_KEY. Failing here is right:
    // falling back to handing the raw token to the WebView is the thing this
    // endpoint exists to stop.
    log.error("handoff_mint_failed", new Error("SECRETS_KEY missing"), { agentId: agent.id });
    return NextResponse.json({ ok: false, error: "not_configured" }, { status: 501 });
  }
  return NextResponse.json({
    ok: true,
    handoff,
    conversationId: session.conversationId,
    // For an app that keeps the id to resume later: the id alone no longer
    // opens the conversation (lib/conversationToken). The caller has just
    // proved who the customer is and the conversation is theirs.
    conversationToken: issueConversationToken(req, session.conversationId),
    expiresIn: Math.floor(HANDOFF_TTL_MS / 1000),
    agent: ownerSlug,
  });
}
