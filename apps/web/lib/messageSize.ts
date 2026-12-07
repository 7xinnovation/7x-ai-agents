/**
 * A CUSTOMER MESSAGE HAS A SIZE.
 *
 * 7 December 2026, prod: two signed-in NXN conversations failed on their first
 * turn with the provider's "prompt is too long: 2099214 tokens > 1000000
 * maximum". The request schema took `userMessage` of any length, so a message
 * of several megabytes went straight into the model call, the call was
 * refused, and the customer got the generic error.
 *
 * Nobody renews a PO Box in eight thousand characters. A message over the cap
 * is answered at once with one plain line in the customer's language, asking
 * for the part that matters, and nothing reaches the model, the case or the
 * transcript.
 */
import { messageLocale } from "@/lib/replyLocale";

export const MAX_USER_MESSAGE_CHARS = 8000;

export function messageTooLong(text: string): boolean {
  return text.length > MAX_USER_MESSAGE_CHARS;
}

export function tooLongReply(text: string, pageLocale: string): { locale: "en" | "ar"; reply: string } {
  const spoken = messageLocale(text.slice(0, 2000));
  const locale: "en" | "ar" = (spoken ?? (pageLocale === "ar" ? "ar" : "en"));
  const reply =
    locale === "ar"
      ? "رسالتك أطول مما أستطيع قراءته دفعة واحدة. أرسل لي الجزء المهم في بضعة أسطر، وسأتابع معك من هناك."
      : "That message is longer than I can read in one go. Send me the part that matters in a few lines and I'll take it from there.";
  return { locale, reply };
}
