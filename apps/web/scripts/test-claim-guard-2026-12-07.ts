/** Unsourced guesses and promised times taken out of the reply (7 December 2026): lib/claimGuard. */
import { readFileSync } from "node:fs";
import { fixClaims, claimGuard } from "../lib/claimGuard";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => { if (ok) pass++; else fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${ok || got === undefined ? "" : " — " + JSON.stringify(got)}`); };
const f = (t: string) => fixClaims(t).text;
check("the audit's price guess goes, the rest stays", f("The exact price comes from the live system. Pricing can depend on the emirate chosen. Would you like to start?") === "The exact price comes from the live system. Would you like to start?", f("The exact price comes from the live system. Pricing can depend on the emirate chosen. Would you like to start?"));
check("'fees may vary' too", f("Fees may vary by term. I can show you the options.") === "I can show you the options.", f("Fees may vary by term. I can show you the options."));
check("'this may be a temporary issue' goes", f("The branch list is empty right now. This may be a temporary issue. Try MyHome instead?") === "The branch list is empty right now. Try MyHome instead?", f("The branch list is empty right now. This may be a temporary issue. Try MyHome instead?"));
check("the promised day goes, the call and the number stay", f("The team will call you on **+971 50 555 0142** today.") === "The team will call you on **+971 50 555 0142**.", f("The team will call you on **+971 50 555 0142** today."));
check("'will contact you shortly' → 'will contact you'", f("They will contact you shortly.") === "They will contact you.", f("They will contact you shortly."));
check("Arabic: the day goes", f("سيتواصل معك الفريق اليوم على الرقم المسجل.") === "سيتواصل معك الفريق على الرقم المسجل.", f("سيتواصل معك الفريق اليوم على الرقم المسجل."));
check("Arabic price guess goes", f("الأسعار تختلف حسب الإمارة. هل تريد البدء؟") === "هل تريد البدء؟", f("الأسعار تختلف حسب الإمارة. هل تريد البدء؟"));
for (const keep of ["The renewal fee is AED 695.00 for one year.", "Your PO Box 50500 is renewed until 19-08-2027.", "Prices come from Emirates Post's live system.", "A longer term or a different bundle is available on request.", "The team will call you on +971 50 555 0142."]) check(`untouched: ${keep}`, f(keep) === keep, f(keep));
// 7 Dec audit, S1.4 and S7.2: a cause nobody reported, a note nobody made.
const s14 = "أما الإيصال بالبريد الإلكتروني فلم يُرسَل بسبب عطل مؤقت في الإرسال. احتفظ برقم المرجع.";
check("Arabic: the invented cause goes, the fact stays", f(s14) === "أما الإيصال بالبريد الإلكتروني فلم يُرسَل. احتفظ برقم المرجع.", f(s14));
check("English: 'due to a temporary fault' goes", f("The receipt could not be emailed due to a temporary fault. Download it below.") === "The receipt could not be emailed. Download it below.", f("The receipt could not be emailed due to a temporary fault. Download it below."));
const s72 = "I've noted that you need a replacement key and are available any time today. Let me add this to your existing enquiry.\nYour enquiry **INQ-00000279** is on file.";
check("S7.2: the claimed note and the promised addition go, the case stays (a blank line left is invisible in markdown)", f(s72).trim() === "Your enquiry **INQ-00000279** is on file.", f(s72));
check("'Let me raise an updated enquiry' goes", f("The details are not on that record. Let me raise an updated enquiry with the full details. Anything else?") === "The details are not on that record. Anything else?", f("The details are not on that record. Let me raise an updated enquiry with the full details. Anything else?"));
check("Arabic: 'سأضيف ذلك إلى طلبك' goes", f("سأضيف ذلك إلى طلبك الحالي. هل من شيء آخر؟") === "هل من شيء آخر؟", f("سأضيف ذلك إلى طلبك الحالي. هل من شيء آخر؟"));
for (const keep2 of ["I've raised enquiry INQ-00000279 for you.", "Your enquiry has been logged under ENQ-1234.", "Let me check the renewal details for PO Box 50500.", "بسبب انتهاء صلاحية الصندوق، يمتد التجديد إلى الذكرى السنوية القادمة."]) check(`untouched: ${keep2}`, f(keep2) === keep2, f(keep2));
const fence = "```cards\n- title: MyBox\n  desc: Fees vary by branch\n```";
check("fences untouched", f(fence) === fence);
let rng = 3; const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
const whole = "Pricing can vary by emirate.\nThe team will call you today.\n" + fence + "\nDone.";
const want = f(whole); let same = true;
for (let t = 0; t < 40 && same; t++) { const g = claimGuard(); let out = ""; for (let i = 0; i < whole.length;) { const n = 1 + Math.floor(rand() * 7); out += g.push(whole.slice(i, i + n)); i += n; } out += g.flush(); if (out !== want) { same = false; console.log("   ", JSON.stringify(out), "vs", JSON.stringify(want)); } }
check("streamed equals whole", same);
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
check("wired into all three places, flushed and logged", (route.match(/addrs\.push\(claims\.push\(bareAck\.push\(/g) ?? []).length === 3 && /\+ claims\.flush\(\)\) \+ addrs\.flush\(\)/.test(route) && /reply_claim_removed/.test(route));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
