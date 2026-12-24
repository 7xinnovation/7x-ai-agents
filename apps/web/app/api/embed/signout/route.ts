import { NextRequest, NextResponse } from "next/server";
import { z } from "zod/v3";
import { getDb, conversations } from "@dialog/db";
import { eq } from "drizzle-orm";
import { signOutConversation, closeConversation, audit, conversationSessionToken } from "@/lib/conversation";
import { endEmiratesPostSession } from "@/lib/epLogout";
import { getAgentBySlug } from "@/lib/agents";
import { RELOGIN_COOKIE } from "@/lib/uaepass";
import { mayUseConversation } from "@/lib/conversationAccess";

export const runtime = "nodejs";

/**
 * Sign the customer out of this conversation.
 *
 * Signing in with no way out is a gap on a shared or public screen more than
 * anywhere else — a PO Box account, its addresses and its agents stay one tap
 * away for whoever sits down next.
 *
 * Only the conversation's holder can sign it out: the caller presents the
 * conversation's token (lib/conversationToken; pentest 2026-12, same root cause
 * as 7X-F27). A stranger quoting an id could previously sign that customer out
 * and close their conversation. Without the token the answer is the one the
 * customer wants to hear anyway (signed out) and nothing is touched. It is
 * scoped to the agent it belongs to so an id cannot be redirected at another
 * tenant's conversation.
 */
const Body = z.object({
  conversationId: z.string().uuid(),
  agentSlug: z.string().min(1).max(64),
});

export async function POST(req: NextRequest) {
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  const { conversationId, agentSlug } = parsed.data;
  if (!(await mayUseConversation(req, conversationId))) return NextResponse.json({ ok: true, authenticated: false });

  const agent = await getAgentBySlug(agentSlug);
  if (!agent) return NextResponse.json({ error: "unknown_agent" }, { status: 404 });

  const conv = await getDb().query.conversations.findFirst({ where: eq(conversations.id, conversationId) });
  // Already gone, or never ours: either way the answer is the same, and it is
  // the answer the customer wants — they are signed out.
  if (!conv || conv.agentId !== agent.id) return NextResponse.json({ ok: true, authenticated: false });

  // Emirates Post's own session ends too, at Emirates Post (see lib/epLogout).
  const epSession = agent.definition.tenantSlug === "nxn"
    ? await endEmiratesPostSession(agent.id, agent.definition.activeEnvironment ?? "production", (await conversationSessionToken(conversationId)).token)
    : "skipped";
  await signOutConversation(conversationId);
  await closeConversation(conversationId);
  await audit({
    agentId: agent.id,
    conversationId,
    actor: "user",
    action: "signed_out",
    payload: { response: "The customer signed out; the session token, the authenticated flag and the verified Emirates ID were cleared.", emiratesPostSession: epSession },
  }).catch(() => undefined);

  const res = NextResponse.json({ ok: true, authenticated: false });
  // Whoever signs in next from this browser is asked by UAE PASS again.
  res.cookies.set("uaepass_relogin", "1", RELOGIN_COOKIE);
  return res;
}
