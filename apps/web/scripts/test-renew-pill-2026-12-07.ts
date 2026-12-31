/** A bare box tap is the Renew pill (7 December 2026): lib/renewPill. */
import { readFileSync } from "node:fs";
import { boxTapAsRenewPill } from "../lib/renewPill";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => { if (ok) pass++; else fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${ok || got === undefined ? "" : " — " + JSON.stringify(got)}`); };
const nxn = { tenantSlug: "nxn" } as const;
const askedAr = [{ role: "user", content: "بدي أجدد" }, { role: "assistant", content: "لديك صندوقان على حسابك:\n```buttons\n- 50500 · دبي · MyHome · ينتهي 19-08-2026\n- 33417 · أبوظبي\n```\nأيهما تريد تجديده؟" }];
const askedEn = [{ role: "assistant", content: "I can help you renew your PO Box. Please share the box number and emirate." }];
check("the 6 December message", boxTapAsRenewPill("450070، دبي.", askedAr, nxn) === "جدّد صندوق البريد 450070 في دبي لسنة إضافية بنفس الباقة والخيارات.", boxTapAsRenewPill("450070، دبي.", askedAr, nxn));
check("the button label as tapped", boxTapAsRenewPill("50500 · دبي · MyHome · ينتهي 19-08-2026", askedAr, nxn) === "جدّد صندوق البريد 50500 في دبي لسنة إضافية بنفس الباقة والخيارات.");
check("a number alone, signed in, keeps the language of the conversation", boxTapAsRenewPill("33417", askedAr, nxn) === "جدّد صندوق البريد 33417 لسنة إضافية بنفس الباقة والخيارات.");
check("a guest's 'box, emirate' in English", boxTapAsRenewPill("5200, Dubai", askedEn, nxn) === "Renew my PO Box 5200 in Dubai for one more year, same bundle and options.");
const s3 = [{ role: "user", content: "Renew my PO Box" }, { role: "assistant", content: "What's your PO Box number and which emirate is it in?\n\n(One more year on the same bundle and options is the default, just let me know if you'd like something different.)" }];
check("7 Dec S3.2: the renewal in the customer's words, the question only asks for the box", boxTapAsRenewPill("5200, Dubai", s3, nxn) === "Renew my PO Box 5200 in Dubai for one more year, same bundle and options.", boxTapAsRenewPill("5200, Dubai", s3, nxn));
const track = [{ role: "user", content: "I want to renew later, first track a parcel" }, { role: "assistant", content: "Sure, what's the tracking number?" }];
check("…but a number given to a question that is not about a box stays as typed", boxTapAsRenewPill("12345678", track, nxn) === "12345678");
const s3ar = [{ role: "user", content: "أريد تجديد صندوقي" }, { role: "assistant", content: "ما رقم الصندوق وفي أي إمارة؟" }];
check("…and in Arabic", boxTapAsRenewPill("5200، دبي", s3ar, nxn) === "جدّد صندوق البريد 5200 في دبي لسنة إضافية بنفس الباقة والخيارات.", boxTapAsRenewPill("5200، دبي", s3ar, nxn));
{
  // 31 Dec 2026, staging: the question was about AUTO-renewal, so the box named is not the Renew pill.
  const auto = [{ role: "user", content: "Please switch on auto-renewal for my Dubai PO Box." }, { role: "assistant", content: "You have two PO Boxes in Dubai: 50500 · Al Barsha · MyHome · expires 30-01-2027, 27845 · Deira · MyHome Intensive · expires 30-04-2027. Which one would you like to enable auto-renewal for?" }];
  check("a box named in answer to 'which box?' for AUTO-renewal stays as typed", boxTapAsRenewPill("PO Box 50500 in Dubai", auto, nxn) === "PO Box 50500 in Dubai", boxTapAsRenewPill("PO Box 50500 in Dubai", auto, nxn));
  check("…the tapped button label too", boxTapAsRenewPill("50500 · Al Barsha · MyHome · expires 30-01-2027", auto, nxn) === "50500 · Al Barsha · MyHome · expires 30-01-2027");
  const autoAr = [{ role: "user", content: "فعّل التجديد التلقائي لصندوقي في دبي" }, { role: "assistant", content: "لديك صندوقان في دبي: 50500 و27845. أي صندوق تريد تفعيل التجديد التلقائي له؟" }];
  check("…and in Arabic", boxTapAsRenewPill("50500", autoAr, nxn) === "50500", boxTapAsRenewPill("50500", autoAr, nxn));
  const renewStill = [{ role: "user", content: "Renew my box" }, { role: "assistant", content: "Which box would you like to renew? Auto-renewal is off on both." }];
  check("…while a renewal question that merely mentions auto-renewal is still the pill", boxTapAsRenewPill("50500", renewStill, nxn) === "Renew my PO Box 50500 for one more year, same bundle and options.", boxTapAsRenewPill("50500", renewStill, nxn));
}
check("'Box 5200 in Abu Dhabi'", boxTapAsRenewPill("Box 5200 in Abu Dhabi", askedEn, nxn) === "Renew my PO Box 5200 in Abu Dhabi for one more year, same bundle and options.");
check("a three-word emirate", boxTapAsRenewPill("5200 Umm Al Quwain", askedEn, nxn) === "Renew my PO Box 5200 in Umm Al Quwain for one more year, same bundle and options.");
check("anything more said is not a tap", boxTapAsRenewPill("5200 Dubai but for two years please", askedEn, nxn) === "5200 Dubai but for two years please");
check("a number when nothing about renewal was asked is left alone (a tracking number, a licence)", boxTapAsRenewPill("5200, Dubai", [{ role: "assistant", content: "Which service do you need?" }], nxn) === "5200, Dubai");
check("not for another tenant", boxTapAsRenewPill("5200, Dubai", askedEn, { tenantSlug: "epgl" }) === "5200, Dubai");
check("a sentence is never a tap", boxTapAsRenewPill("هلا ميرا، بدي أجدد صندوق البريد.", askedAr, nxn) === "هلا ميرا، بدي أجدد صندوق البريد.");
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
import { readFileSync as rf } from "node:fs";
const routeSrc = rf(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
const ONE_TAP = new RegExp(routeSrc.match(/const ONE_TAP_OPENER = \/(.*)\/i;/)![1]!, "i");
check("the sentence is what the route recognises as the one-tap opener, in both languages", ONE_TAP.test(boxTapAsRenewPill("5200, Dubai", askedEn, nxn)) && ONE_TAP.test(boxTapAsRenewPill("33417", askedAr, nxn)));
check("the route hands the model the pill for the customer's message", /boxTapAsRenewPill\(body\.userMessage, session\.history, agent\.definition\)/.test(route));
check("a guest's \"Yes, that's me\" in a renewal continues the one-tap reply (no duration menu)", /IDENTITY_YES\.test\(message\) && \(\/renewal\/i\.test\(state\.journeyKey/.test(route) && /show no duration cards/.test(route));
const NEW_RENTAL = new RegExp(route.match(/const NEW_RENTAL = \/(.*)\/i;/)![1]!, "i");
check("a request for a new box is recognised in both languages", NEW_RENTAL.test("I want to rent a new PO Box in Dubai.") && NEW_RENTAL.test("Rent a new PO Box") && NEW_RENTAL.test("أريد استئجار صندوق بريد جديد في دبي") && !NEW_RENTAL.test("Renew my PO Box") && !NEW_RENTAL.test("what is MyHome?"));
check("…and the route starts the rental instead of confirming it", /NEW_RENTAL\.test\(message\)/.test(route) && /do not list the boxes they already hold/.test(route));
check("a settled payment on an order already saved confirms that order, never saves again", /if \(recorded && flow\?\.confirmTool\)/.test(route) && /Do NOT call \$\{saveTool\} again: a second save opens a second, unpaid order/.test(route) && /never say it was received/.test(route));
check("a settled payment with no journey on the case but an order on file still gets the renewal's confirm, never submit_case", /orderOnFile \? \(agent\.journeys/.test(route));
check("a guest's \"Yes, that's me\" records one year before the model runs, so no duration menu is asked for", /IDENTITY_YES\.test\(body\.userMessage\)/.test(route) && /renewal_period: "1_YEAR"/.test(route));
check("…and still stores what the customer typed", /appendMessage\(session\.conversationId, "user", body\.userMessage\)/.test(route));
check("the intent gate scores the message the model acts on", /classifyIntent\(agent\.definition, effectiveMessage \?\? body\.userMessage/.test(route));
{
  const g = route.indexOf("if (!authenticated && def.tenantSlug === \"nxn\" && NEW_RENTAL.test(message)");
  const s = route.indexOf("if (def.tenantSlug === \"nxn\" && NEW_RENTAL.test(message)");
  check("a guest asking for a new box is asked to sign in first, before any emirate (prod 10 Dec)", g !== -1 && g < s && /NOT SIGNED IN[\s\S]{0,500}do NOT ask for the emirate/.test(route.slice(g, s)));
  check("…and the route shows that guest the sign-in itself (the confidence gate would ask \"just to confirm\" first)", /if \(!authenticated && agent\.definition\.tenantSlug === "nxn" && NEW_RENTAL\.test\(effectiveMessage[\s\S]{0,400}type: "auth_required"/.test(route));
}
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
