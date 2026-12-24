import { NextRequest, NextResponse } from "next/server";
import { loadConversation } from "@/lib/conversation";
import { mayUseConversation } from "@/lib/conversationAccess";
import { issueConversationToken, withConversationCookie } from "@/lib/conversationToken";

export const runtime = "nodejs";

/**
 * Resume / status: returns the persisted messages + current case for a session.
 *
 * ONLY TO ITS HOLDER (pentest 2026-12, 7X-F28). This looked the conversation up
 * by id and returned the whole transcript and case to anyone who quoted it. The
 * caller now proves the conversation is theirs with the token issued when it
 * was created (lib/conversationToken); without it the answer is the same 404 an
 * id that does not exist gets, so the reply does not confirm that one does. An
 * id that is not a UUID is that 404 as well, where it used to reach the
 * database and come back as a 500.
 */
const NOT_FOUND = () =>
  NextResponse.json({ error: "conversation_not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await mayUseConversation(req, id, req.nextUrl.searchParams.get("ct")))) return NOT_FOUND();
  const data = await loadConversation(id);
  if (!data) return NOT_FOUND();
  const res = NextResponse.json({
    conversationId: data.conversation.id,
    // Handed back so a browser admitted under the short allowance for
    // conversations that predate tokens holds one from here on.
    conversationToken: issueConversationToken(req, data.conversation.id),
    authenticated: data.conversation.authenticated,
    locale: data.conversation.locale,
    case: data.case,
    messages: data.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      // The time each message was persisted, so a resumed conversation reads the
      // same as the live one. Emirates Post asked for a timestamp on every part
      // of the conversation alongside the consent stamps — an audit trail with a
      // gap where the transcript was reloaded is not one.
      .map((m) => ({ role: m.role, content: m.content, at: m.createdAt?.toISOString?.() ?? null })),
  }, { headers: { "Cache-Control": "no-store" } });
  return withConversationCookie(req, res);
}
