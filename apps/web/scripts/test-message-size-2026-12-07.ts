/**
 * 7 Dec 2026 prod: first turns refused at 2,099,214 tokens because userMessage
 * had no size. The cap answers over-size messages before the model runs.
 *   npx tsx scripts/test-message-size-2026-12-07.ts
 */
import { readFileSync } from "node:fs";
import { MAX_USER_MESSAGE_CHARS, messageTooLong, tooLongReply } from "../lib/messageSize";

let ok = 0, bad = 0;
const check = (name: string, cond: boolean) => { if (cond) { ok++; console.log("  ok  ", name); } else { bad++; console.log("  FAIL", name); } };

console.log("The cap");
check("8,000 characters is the cap", MAX_USER_MESSAGE_CHARS === 8000);
check("a normal message passes", !messageTooLong("Renew my PO Box 50500 in Dubai"));
check("exactly the cap passes", !messageTooLong("a".repeat(8000)));
check("one over the cap is held", messageTooLong("a".repeat(8001)));
check("the 7 Dec size (~8 MB) is held", messageTooLong("x".repeat(8_000_000)));

console.log("\nThe reply");
const en = tooLongReply("please renew ".repeat(1000), "en");
check("English text gets an English reply", en.locale === "en" && /longer than I can read/.test(en.reply));
const ar = tooLongReply("أريد تجديد صندوق البريد ".repeat(500), "en");
check("Arabic text on an English page gets an Arabic reply", ar.locale === "ar" && /أطول مما أستطيع/.test(ar.reply));
const digits = tooLongReply("1".repeat(9000), "ar");
check("no language in the text: the page's language", digits.locale === "ar");
check("no dashes or emoji in either reply", !/[–—]|\p{Extended_Pictographic}/u.test(en.reply + ar.reply));

console.log("\nThe route");
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
const post = route.slice(route.indexOf("export async function POST"), route.indexOf("export async function POST") + 1600);
check("checked in POST before the agent is loaded", post.indexOf("messageTooLong(body.userMessage)") > 0 && post.indexOf("messageTooLong(body.userMessage)") < post.indexOf("getAgentBySlug"));
check("answered as a stream (text then done), and logged", /user_message_too_long/.test(post) && /type: "text", delta: reply/.test(post) && /type: "done", message: reply/.test(post));

console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
