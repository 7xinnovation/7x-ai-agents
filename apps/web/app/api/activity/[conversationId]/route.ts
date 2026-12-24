import { NextRequest, NextResponse } from "next/server";
import { customerActionLog } from "@/lib/customerActionLog";
import { getAgentBySlug } from "@/lib/agents";
import { mayUseConversation } from "@/lib/conversationAccess";

export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The customer's own account of what was done for them.
 *
 * Scoped to one conversation and nothing else, and given only to its holder:
 * the caller presents the conversation's token (lib/conversationToken; pentest
 * 2026-12, same root cause as 7X-F28). The id used to be the whole credential.
 * No case data, no documents, no audit payloads — the rendered lines and
 * nothing more.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await params;
  if (!UUID_RE.test(conversationId)) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!(await mayUseConversation(req, conversationId))) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const slug = req.nextUrl.searchParams.get("agent") ?? "";
  const locale = req.nextUrl.searchParams.get("locale") === "ar" ? "ar" : "en";
  const agent = slug ? await getAgentBySlug(slug) : null;
  const entity = agent?.definition.theme?.brandName?.trim() || agent?.definition.name;

  const log = await customerActionLog(conversationId, { locale, entity });
  return NextResponse.json(log, { headers: { "Cache-Control": "no-store" } });
}
