/**
 * Written Arabic is standard Arabic (6 December 2026).
 *
 * On emiratespost.ae, Mira answered "هلا ميرا، بدي أجدد صندوق البريد" with
 * "بالله عليك!" — the model mirrored the customer's dialect. Three things keep
 * it from happening again, and each is checked here: the prompt rule, the
 * streaming guard on the reply, and the guard's wiring in the chat route.
 * `probe-arabic-register-2026-12-06.ts` drives the real route for the live check.
 */
import { readFileSync } from "node:fs";
import { AgentDefinition, emptyCase } from "@dialog/config";
import { buildSystemPrompt } from "@dialog/core";
import seed from "../../../packages/db/src/seed-agents.json" with { type: "json" };
import { fixArabicRegister, notStandard, arabicRegisterGuard } from "../lib/arabicRegister";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => { if (ok) pass++; else fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${ok || got === undefined ? "" : " — " + JSON.stringify(got)}`); };
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

console.log("The reply that was shown on 6 December");
const prod = "بالله عليك!\n\nتأكيد سريع: تريد تجديد صندوق البريد **450070** في دبي، صح؟\n\n```buttons\n- نعم، جدّد\n- لا، شيء آخر\n```";
const fixed = fixArabicRegister(prod);
check("the opener goes, the question tag is standard, nothing else moves", fixed.text === "تأكيد سريع: تريد تجديد صندوق البريد **450070** في دبي، أليس كذلك؟\n\n```buttons\n- نعم، جدّد\n- لا، شيء آخر\n```".replace(/^/, "\n\n") || fixed.text === "تأكيد سريع: تريد تجديد صندوق البريد **450070** في دبي، أليس كذلك؟\n\n```buttons\n- نعم، جدّد\n- لا، شيء آخر\n```", fixed.text);
check("...and says what it corrected", fixed.changes.includes("بالله عليك") && fixed.changes.includes("صح؟"), fixed.changes);

console.log("\nThe local reproductions");
check("أيهما تبي تجدد؟ → تريد", fixArabicRegister("عندك صندوقان، أيهما تبي تجدد؟").text === "عندك صندوقان، أيهما تريد تجدد؟");
check("أي صندوق تبغى تجدد؟ → تريد", fixArabicRegister("أي صندوق تبغى تجدد؟").text === "أي صندوق تريد تجدد؟");
check("the clitic stays in front: وتبي → وتريد", fixArabicRegister("وتبي الدفع الآن؟").text === "وتريد الدفع الآن؟");
check("بدي / بدك / شو / وين / ليش / الحين / أوكي / أكيد", fixArabicRegister("بدي أعرف شو بدك، وين الفرع، ليش الحين؟ أوكي أكيد.").text === "أريد أعرف ماذا تريد، أين الفرع، لماذا الآن؟ حسناً بالتأكيد.");
check("an interjection as its own sentence, mid-reply", fixArabicRegister("تم التجديد. أبشر! سأرسل الإيصال.").text === "تم التجديد. سأرسل الإيصال.");
check("an opener with a comma, then the sentence", fixArabicRegister("حياك الله، كيف أقدر أساعدك؟").text === "كيف أقدر أساعدك؟");

console.log("\nWhat it must never touch");
for (const [name, text] of [
  ["standard Arabic with a number, a name and a Latin word", "سأعرض لك صندوق البريد 450070 في دبي، باقة MyHome بـ AED 695."],
  ["a word that merely contains a dialect form: اسم، تسليم، تبين as a verb is left to the map", "اسم المستلم وتسليم المفتاح."],
  ["a button block", "```buttons\n- نعم، جدّد\n- لا، شيء آخر\n```"],
  ["a toggles block with keys", "```toggles\ntitle: قبل الدفع\n- auto_renew_consent: جدّد هذا الصندوق تلقائياً كل عام\nconfirm: ادفع AED 695 بالبطاقة\n```"],
  ["English", "Got it! Quick confirmation: you want to renew PO Box 450070 in Dubai, right?"],
  ["صح as a word, not a tag", "صح، هذا رقم الصندوق."],
  ["a masked holder name", "هذا الصندوق مسجّل باسم M******* A** ******b، هل هذا أنت؟"],
] as const) {
  const r = fixArabicRegister(text);
  check(name, r.text === text && r.changes.length === 0, r);
}
check("notStandard lists the forms, for the probe", JSON.stringify(notStandard("هلا والله! تبي تجدد؟ صح؟")) === JSON.stringify(["هلا والله", "تبي", "صح؟"]), notStandard("هلا والله! تبي تجدد؟ صح؟"));

console.log("\nStreaming");
const whole = "بالله عليك!\n\nعندك صندوقان مسجلان على حسابك، أيهما تبي تجدد؟ تبغى تدفع الحين، صح؟\n\n```buttons\n- 450070 · دبي\n- 2734 · دبي\n```\n\nحياك الله.";
const expected = fixArabicRegister(whole).text.replace(/^\s+/, "");
let rng = 7;
const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
let streamedOk = true;
for (let trial = 0; trial < 60 && streamedOk; trial++) {
  const g = arabicRegisterGuard();
  let out = "";
  for (let i = 0; i < whole.length;) { const n = 1 + Math.floor(rand() * 9); out += g.push(whole.slice(i, i + n)); i += n; }
  out += g.flush();
  if (out !== expected) { streamedOk = false; console.log("    chunked output differs:", JSON.stringify(out)); }
}
check("any chunking gives the whole-text result, with the opener's blank lines gone", streamedOk && expected.startsWith("عندك"));
{
  const g = arabicRegisterGuard();
  const out = g.push("بالله عليك!\n\nتأكيد سريع: تريد تجديد صندوق البريد **450070** في دبي، صح؟\n\n```buttons\n- نعم، جدّد\n```") + g.flush();
  check("the 6 December reply, streamed", out === "تأكيد سريع: تريد تجديد صندوق البريد **450070** في دبي، أليس كذلك؟\n\n```buttons\n- نعم، جدّد\n```", out);
  check("...and the guard reports what it changed", g.changed().includes("بالله عليك") && g.changed().includes("صح؟"), g.changed());
}
{
  const g = arabicRegisterGuard();
  const en = "Got it! Quick confirmation: you want to renew PO Box 450070 in Dubai, right?\n\n```buttons\n- Yes, renew\n- No, something else\n```";
  check("English passes through untouched", g.push(en) + g.flush() === en && g.changed().length === 0);
}

console.log("\nThe prompt");
const raw = (seed as unknown as { agents: { definition: unknown }[] }).agents[0]!.definition;
const agent = AgentDefinition.parse(raw);
for (const locale of ["ar", "en"] as const) {
  const p = buildSystemPrompt(agent, emptyCase(), locale, true);
  check(`${locale}: the stable rule names the register and the banned openers`, p.stable.includes("WRITTEN ARABIC IS MODERN STANDARD ARABIC") && p.stable.includes("بالله عليك") && p.stable.includes("NEVER mirror their dialect"));
  check(`${locale}: the per-turn reminder is there only in Arabic`, p.volatile.includes("Standard written Arabic only") === (locale === "ar"));
}

console.log("\nThe route");
const route = src("../app/api/chat/route.ts");
check("the guard is built for every turn", /const register = arabicRegisterGuard\(\)/.test(route));
check("…and sits in the reply pipeline, all three places, outside every other guard but the internals", (route.match(/internals\.push\(register\.push\((?:dashes\.push\()?(?:addrs\.push\()?(?:claims\.push\()?bareAck\.push\(/g) ?? []).length === 3);
check("…and is flushed at the end of the turn", /\+ register\.flush\(\)\) \+ internals\.flush\(\)/.test(route));
check("…and a correction is logged", /arabic_register_corrected/.test(route));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
