import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getDb, conversations } from "@dialog/db";
import { getAgentBySlug } from "@/lib/agents";
import { isInternalCall } from "@/lib/internalCall";
import { mayUseConversation } from "@/lib/conversationAccess";
import { isConversationId } from "@/lib/conversationToken";
import { corsHeaders, foreignOrigin, minimalAgentConfig, uploadAgentConfig } from "@/lib/publicAgentConfig";

export const runtime = "nodejs";

/**
 * Public agent config, cut down to what each caller needs (pentest 2026-12,
 * 7X-F42).
 *
 * This answered anyone with most of the stored agent document: the greeting,
 * the origin allow-list, every intent, and every journey with its fields and
 * option codes. It has three callers and none of them needs that:
 *
 *  1. THE LOADER on a host page (dialog.js), anonymous and cross-origin. It
 *     reads where to put the launcher and nothing else. It gets the launcher
 *     placement, the agent's name and its languages.
 *  2. THE PHONE UPLOAD PAGE (/m/<agent>/<conversation>), which lists the
 *     document slots of ONE conversation. It asks with ?view=upload and that
 *     conversation's id and token, and gets the document slots and the look of
 *     the page: no fields, no option codes, no intents.
 *  3. OUR OWN MIDDLEWARE, which needs the origin allow-list to write
 *     frame-ancestors. It proves it is us (lib/internalCall) and is the only
 *     caller that is ever given the list.
 *
 * The chat page itself never called this: it is rendered on the server with the
 * projection it needs.
 *
 * THE ALLOW-LIST IS ENFORCED HERE TOO. A browser on a site the agent has not
 * approved is refused outright rather than answered without a CORS header:
 * the response was unreadable to that page either way, but it was still sent.
 */
/** Preflight. A plain GET does not trigger one, but a caller adding a header would. */
export async function OPTIONS(req: NextRequest, { params }: { params: Promise<{ agent: string }> }) {
  const { agent: slug } = await params;
  const agent = await getAgentBySlug(slug);
  const headers = agent ? corsHeaders(req, agent.definition.allowedOrigins ?? []) : {};
  return new NextResponse(null, {
    status: 204,
    headers: { ...headers, "access-control-allow-methods": "GET, OPTIONS", "access-control-max-age": "86400" },
  });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ agent: string }> }) {
  const { agent: slug } = await params;
  const agent = await getAgentBySlug(slug);
  if (!agent) return NextResponse.json({ error: "agent_not_found" }, { status: 404 });

  const d = agent.definition;
  const allowedOrigins = d.allowedOrigins ?? [];
  if (foreignOrigin(req, allowedOrigins)) {
    return NextResponse.json({ error: "origin_not_allowed" }, { status: 403, headers: { vary: "Origin" } });
  }
  const headers = { ...corsHeaders(req, allowedOrigins), "Cache-Control": "no-store" };

  // What anyone may have: enough to place the launcher and name the assistant.
  const minimal = minimalAgentConfig(d);

  // 3. Our own middleware.
  if (await isInternalCall(req, "agent-frame-policy", slug)) {
    return NextResponse.json({ ...minimal, allowedOrigins }, { headers });
  }

  // 2. The phone upload page, for a conversation the caller holds on this agent.
  if (req.nextUrl.searchParams.get("view") === "upload") {
    const cid = req.nextUrl.searchParams.get("conversation");
    if (!isConversationId(cid) || !(await mayUseConversation(req, cid))) {
      return NextResponse.json({ error: "conversation_not_found" }, { status: 404, headers });
    }
    const conv = await getDb().query.conversations.findFirst({
      columns: { id: true },
      where: and(eq(conversations.id, cid), eq(conversations.agentId, agent.id)),
    });
    if (!conv) return NextResponse.json({ error: "conversation_not_found" }, { status: 404, headers });
    return NextResponse.json(uploadAgentConfig(d), { headers });
  }

  // 1. Everyone else, the loader included.
  return NextResponse.json(minimal, { headers });
}
