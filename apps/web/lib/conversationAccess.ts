import { eq } from "drizzle-orm";
import { getDb, conversations } from "@dialog/db";
import { holdsConversation, isConversationId, legacyAllowance, legacyAccepted } from "./conversationToken";

/**
 * The one question every public route that takes a conversation id asks before
 * it reads or writes anything: is this caller the conversation's holder?
 *
 * A valid token answers it with no database read. Without one the answer is no,
 * unless the deployment has switched on the short allowance for conversations
 * that predate tokens (see lib/conversationToken), which is the only case that
 * needs the row.
 */
export async function mayUseConversation(req: Request, conversationId: unknown, ...explicit: unknown[]): Promise<boolean> {
  if (!isConversationId(conversationId)) return false;
  if (holdsConversation(req, conversationId, ...explicit)) return true;
  if (!legacyAllowance()) return false;
  try {
    const conv = await getDb().query.conversations.findFirst({
      columns: { createdAt: true },
      where: eq(conversations.id, conversationId),
    });
    return legacyAccepted(conv?.createdAt);
  } catch {
    return false;
  }
}

/**
 * The conversation ids a chat turn may continue.
 *
 * POST /api/chat took `conversationId` (and, for a master agent, one id per
 * service in `delegateConversations`) and appended to whatever they named. An
 * id the caller cannot prove is theirs is now treated exactly as an id that
 * does not exist was already treated: it is dropped, and the turn starts a new
 * conversation of the caller's own. Nothing is written to the one they named,
 * and the reply does not say whether it exists.
 */
export async function provenChatConversations<
  T extends { conversationId?: string; delegateConversations?: Record<string, string> },
>(req: Request, body: T): Promise<{ body: T; dropped: number }> {
  let dropped = 0;
  let conversationId = body.conversationId;
  if (conversationId && !(await mayUseConversation(req, conversationId))) {
    conversationId = undefined;
    dropped++;
  }
  let delegateConversations = body.delegateConversations;
  if (delegateConversations) {
    const kept: Record<string, string> = {};
    for (const [slug, id] of Object.entries(delegateConversations)) {
      if (await mayUseConversation(req, id)) kept[slug] = id;
      else dropped++;
    }
    delegateConversations = kept;
  }
  return { body: { ...body, conversationId, delegateConversations }, dropped };
}
