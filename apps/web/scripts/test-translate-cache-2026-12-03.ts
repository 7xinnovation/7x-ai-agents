/**
 * 3 December 2026, Emirates Post (Mohammed): "Mira says something and displays
 * something else." After switching language, Mira's reply showed in the
 * customer's bubble (raw ```buttons included) and the customer's "السلام عليكم"
 * in Mira's, while the voice read the real reply. The display-only translation
 * cache was keyed by message POSITION; when the list shifted, every bubble got
 * its neighbour's translation. It is keyed by the message's text now.
 *
 *   npx tsx scripts/test-translate-cache-2026-12-03.ts
 */
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { if (ok) pass++; else fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}`); };
const src = readFileSync(new URL("../app/embed/[agent]/Experience.tsx", import.meta.url), "utf8");
const fn = src.slice(src.indexOf("export function xlateKey"), src.indexOf("const ISO_DATE_RE"));
const xlateKey = new Function(fn.replace("export ", "").replace(/: string/g, "") + "; return xlateKey;")() as (l: string, c: string) => string;

console.log("The translation cache follows the message, not its place in the list");
check("no translation is keyed by position any more", !/`\$\{i\}:\$\{locale\}`/.test(src));
check("the effect and the display both use xlateKey", /const key = xlateKey\(locale, m\.content\);/.test(src) && /xlate\[xlateKey\(locale, m\.content\)\] \?\? m\.content/.test(src));
check("the key is the language and the text", xlateKey("en", "السلام عليكم") !== xlateKey("ar", "السلام عليكم") && xlateKey("en", "a") !== xlateKey("en", "b"));

// The scenario: translations made for a list, then the list shifts by one.
const before = ["Hello", "السلام عليكم", "وعليكم السلام! ```buttons\n- تسجيل الدخول\n```"];
const translated: Record<string, string> = { "السلام عليكم": "Peace be upon you", ["وعليكم السلام! ```buttons\n- تسجيل الدخول\n```"]: "And peace be upon you! ```buttons\n- Log in\n```" };
const cache: Record<string, string> = {};
before.forEach((t) => { cache[xlateKey("en", t)] = translated[t] ?? t; });
const after = ["(restored)", ...before]; // one message more at the top
const shown = after.map((t) => cache[xlateKey("en", t)] ?? t);
check("after the list shifts, each message still shows its OWN translation", shown[1] === "Hello" && shown[2] === "Peace be upon you" && shown[3]!.startsWith("And peace be upon you") && shown[0] === "(restored)");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
