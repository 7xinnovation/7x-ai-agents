/** FB-2500 (13 Dec 2026): Arabic card values survive the transcript translator. */
import { protectArabicValues, restoreArabicValues } from "../app/embed/[agent]/Experience";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => { ok ? pass++ : fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${ok || got === undefined ? "" : " — " + JSON.stringify(got)}`); };
const AR = "ايكونوميك ادفانتيج لاستشارات تقنية المعلومات";
const msg = "Here's everything we're submitting.\n\n```summary\ntitle: New Postal Activity License — Application Summary\n- Company (English): ECONOMIC ADVANTAGE\n- Company (Arabic): " + AR + "\n- Address: مكتب رقم SM1-125 ديرة\n```\n\nConfirm?";
const h = protectArabicValues(msg);
check("the card's Arabic values are held back", h.values.length === 2 && !/[؀-ۿ]/.test(h.masked), h);
check("…and nothing is left to send to English", !/[؀-ۿ]/.test(h.masked));
const fake = h.masked.replace("Confirm?", "Confirm please?");
check("a translation gets them back verbatim", restoreArabicValues(fake, h.values, msg).includes("- Company (Arabic): " + AR));
check("a translation that lost a placeholder falls back to the original", restoreArabicValues("Company (Arabic): ECONOMIC ADVANTAGE", h.values, msg) === msg);
const prose = "You're right. The Arabic names on file are correct:\n\n- **Company name (Arabic):** " + AR + "\n\nAnything else?";
const p = protectArabicValues(prose);
check("a prose line labelled Arabic is held back too", p.values.length === 1 && p.values[0] === AR, p);
const plain = protectArabicValues("مرحبا، كيف أساعدك؟");
check("Arabic prose is still translated", plain.values.length === 0 && /[؀-ۿ]/.test(plain.masked));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
