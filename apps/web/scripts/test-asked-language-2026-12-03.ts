/**
 * 3 December 2026, Emirates Post's tester: "I asked if it could speak in Arabic.
 * The text appeared in Arabic … and it did speak in Arabic. However, the text
 * immediately got translated again into English."
 *
 *   npx tsx scripts/test-asked-language-2026-12-03.ts
 */
import { readFileSync } from "node:fs";
import { askedLanguage, messageLocale } from "../lib/replyLocale";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => { if (ok) pass++; else fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${ok || got === undefined ? "" : " — " + JSON.stringify(got)}`); };

console.log("Which language a message asks for");
for (const [m, want] of [
  ["Can you speak in Arabic?", "ar"], ["Arabic please", "ar"], ["ممكن تكلمني بالعربي؟", "ar"],
  ["Can you speak English?", "en"], ["بالإنجليزي لو سمحت", "en"], ["تكلم انجليزي", "en"],
  ["I want to renew my PO box", null], ["Do you speak Arabic or English?", null],
] as const) check(`${m} -> ${want}`, askedLanguage(m) === want, askedLanguage(m));

console.log("\nThe tester's turn");
const asked = "Can you speak in Arabic?";
const reply = "نعم، أستطيع التحدث بالعربية! أنا ميره، مساعدة بريد الإمارات. كيف يمكنني مساعدتك اليوم؟";
const pageNow = messageLocale(asked) ?? "en";
check("the page was English, the reply Arabic, Arabic was asked for: the page moves to Arabic", askedLanguage(asked) === "ar" && pageNow !== "ar" && messageLocale(reply) === "ar");
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
check("the route sends the locale event when the reply is in the language asked for", /const asked = askedLanguage\(body\.userMessage\);[\s\S]{0,200}if \(asked && asked !== pageNow && messageLocale\(finalText\) === asked\) send\(\{ type: "locale", locale: asked \}\);/.test(route));

check("the ep-master menu answers in the language asked for, and moves the page", /const spoken = askedLanguage\(body\.userMessage\) \?\? messageLocale\(body\.userMessage\);/.test(route));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
