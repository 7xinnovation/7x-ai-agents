/**
 * Emirates Post, 3 December 2026 — two renewal enhancements:
 *  1. a GUEST who switches auto-renewal on is offered to sign in or to carry
 *     on without it;
 *  2. billing details: signed in, the saved ones are confirmed with ONE switch;
 *     a guest (or a signed-in customer who turns it off) fills ONE form with
 *     four fields — full name, email, phone number, address.
 *
 *   npx tsx scripts/test-billing-form-2026-12-03.ts
 */
import { readFileSync } from "node:fs";
import {
  billingFormBlock, billingFormTemplate, parseBillingForm, splitFullName, billingCaseValues, hasBillingDetails,
  useSavedAnswer, continuesWithoutAutoRenew, GUEST_AUTO_RENEW_CHOICES, BILLING_LABELS, renewalFixedStep, savedBillingPrefill,
} from "../lib/billingForm";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => { if (ok) pass++; else fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${ok || got === undefined ? "" : " — " + JSON.stringify(got)}`); };
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const route = src("../app/api/chat/route.ts");
const md = src("../app/embed/[agent]/Markdown.tsx");

console.log("The form block");
const en = billingFormBlock("en");
check("four fields, in order, with their input types", en === "```form\ntitle: Billing details\n- full_name: Full name | text\n- email: Email | email\n- phone: Phone number | tel\n- address: Address | text\nconfirm: Continue\n```", en);
check("Arabic labels, the same keys", /- full_name: الاسم الكامل \| text/.test(billingFormBlock("ar")) && /confirm: متابعة/.test(billingFormBlock("ar")));
check("prefilled values go after the type", /- email: Email \| email \| a@b\.ae/.test(billingFormBlock("en", { email: "a@b.ae" })));
check("the signed-in template asks for the saved values, masked mobile left out", /<their saved full name>/.test(billingFormTemplate("en", true)) && /masked/.test(billingFormTemplate("en", true)));

console.log("\nReading what the form sends");
const sent = "Full name: Mohammed Ali\nEmail: mohammed.ali@7x.ae\nPhone number: 0505445260\nAddress: Villa 12, Al Barsha 2, Dubai";
const p = parseBillingForm(sent);
check("all four read", p?.fullName === "Mohammed Ali" && p.email === "mohammed.ali@7x.ae" && p.phone === "0505445260" && p.address === "Villa 12, Al Barsha 2, Dubai", p);
check("the Arabic form too", parseBillingForm("الاسم الكامل: محمد علي\nالبريد الإلكتروني: m@x.ae\nرقم الهاتف: 0505445260\nالعنوان: البرشاء")?.fullName === "محمد علي");
check("three of four is not a form", parseBillingForm("Full name: A B\nEmail: a@b.ae\nPhone number: 0505445260") === null);
check("a bad email or a short phone is not a form", parseBillingForm(sent.replace("mohammed.ali@7x.ae", "nope")) === null && parseBillingForm(sent.replace("0505445260", "123")) === null);
check("an ordinary message is not a form", parseBillingForm("My name: Ali, can you renew my box?") === null);
check("the full name splits into first names and family name", JSON.stringify(splitFullName("Mohammed Ali Al Hashemi")) === JSON.stringify({ first: "Mohammed Ali Al", last: "Hashemi" }) && splitFullName("Mohammed").last === "Mohammed");
const v = billingCaseValues(p!);
check("recorded as the subscriber fields and the billing address the save reads", v.subscriber_first_name === "Mohammed" && v.subscriber_last_name === "Ali" && v.subscriber_email === "mohammed.ali@7x.ae" && v.subscriber_mobile === "0505445260" && v.billing_street === p!.address && v.billing_area === p!.address);
check("hasBillingDetails: all of them, or not", hasBillingDetails(v) && !hasBillingDetails({ ...v, subscriber_email: "" }));

console.log("\nThe Before payment answers");
check("'Use my saved details' read from the confirm", useSavedAnswer("Renew this box automatically every year: No. Use my saved details — Mohammed Ali, m@x.ae, 0505445260, Al Barsha: No. I accept the Terms and Conditions: Yes. Pay AED 695 with Card.") === false);
check("…and Yes, and absent", useSavedAnswer("Use my saved details — A, a@b.ae: Yes. Continue to payment.") === true && useSavedAnswer("I accept: Yes. Pay AED 695 with Card.") === undefined);
check("Arabic", useSavedAnswer("استخدم بياناتي المحفوظة — محمد: No. ادفع AED 695 بالبطاقة.") === false);
check("the guest's carry-on button, both languages", continuesWithoutAutoRenew(GUEST_AUTO_RENEW_CHOICES.en.without) && continuesWithoutAutoRenew(GUEST_AUTO_RENEW_CHOICES.ar.without) && !continuesWithoutAutoRenew("continue"));
check("the guest's sign-in button opens UAE PASS in the page (Experience handles exactly 'Sign in')", GUEST_AUTO_RENEW_CHOICES.en.signIn === "Sign in" && GUEST_AUTO_RENEW_CHOICES.ar.signIn === "تسجيل الدخول");
check("no form label ends like a Before-payment confirm", !/(continue to payment|with card|بالبطاقة)$/i.test(BILLING_LABELS.en.confirm) && !/(المتابعة إلى الدفع)$/.test(BILLING_LABELS.ar.confirm));

console.log("\nThe fixed steps, answered without the model");
{
  const confirmOn = "Renew this box automatically every year: Yes. I accept the Terms and Conditions: Yes. Pay AED 695.00 with Card.";
  const confirmOff = confirmOn.replace(": Yes. I accept", ": No. I accept");
  const step = (message: string, authenticated: boolean, data: Record<string, unknown> = {}, autoRenew = ((m) => (m ? /yes/i.test(m[1]!) : undefined))(message.match(/(?:auto-?renew|automatically|تلقائي)[^:.]*:\s*(Yes|No)\b/i))) =>
    renewalFixedStep({ message, authenticated, data, locale: /[\u0600-\u06FF]/.test(message) ? "ar" : "en", confirmed: /with card\.?$|بالبطاقة\.?$/i.test(message), autoRenew, method: null, now: new Date("2026-12-03T10:00:00Z") });
  const g1 = step(confirmOn, false);
  check("guest, auto-renewal ON: sign in or carry on, Terms tick kept, nothing else", g1?.step === "guest_auto_renew_offer" && /```buttons\n- Sign in\n- Continue without auto-renewal\n```/.test(g1.reply) && JSON.stringify(Object.keys(g1.record)) === JSON.stringify(["terms_accepted", "terms_accepted_at", "__signin_for_auto_renew"]) && !("payment_method" in g1.record), g1);
  const g2 = step("Continue without auto-renewal", false, { terms_accepted: true, terms_accepted_at: "x" });
  check("guest taps 'Continue without auto-renewal': the form, auto-renewal recorded OFF", g2?.step === "guest_billing_form" && /```form\n/.test(g2.reply) && g2.record.auto_renew_consent === false, g2);
  const g3 = step(confirmOff, false);
  check("guest confirms with it OFF and no details: the form", g3?.step === "guest_billing_form");
  const full = { subscriber_first_name: "A", subscriber_last_name: "B", subscriber_email: "a@b.ae", subscriber_mobile: "0501234567", billing_street: "X" };
  check("guest confirms with details already recorded: the model's turn (the save)", step(confirmOff, false, full) === null);
  const ar = step("جدّد هذا الصندوق تلقائياً كل عام: Yes. أوافق على الشروط والأحكام: Yes. ادفع AED 695.00 بالبطاقة.", false);
  check("Arabic: the offer in Arabic, the Arabic buttons", ar?.step === "guest_auto_renew_offer" && /UAE PASS/.test(ar.reply) && /- تسجيل الدخول\n- المتابعة بدون التجديد التلقائي/.test(ar.reply), ar);
  const s1 = step("Renew this box automatically every year: Yes. Use my saved details — Mohammed Ali, m@x.ae, 0505445260, Al Barsha: No. I accept the Terms and Conditions: Yes. Pay AED 695.00 with Card.", true, { ...full, subscriber_first_name: "Mohammed", subscriber_last_name: "Ali", subscriber_mobile: "*******260", billing_street: "Al Barsha", billing_area: "Al Barsha" });
  check("signed in, saved details OFF: the form prefilled (masked mobile left out), choices recorded, no save", s1?.step === "saved_details_form" && /- full_name: Full name \| text \| Mohammed Ali/.test(s1.reply) && /- phone: Phone number \| tel\n/.test(s1.reply) && /- address: Address \| text \| Al Barsha\n/.test(s1.reply) && s1.record.auto_renew_consent === true && s1.record.terms_accepted === true, s1);
  check("signed in, saved details ON: the model's turn (the save)", step("Use my saved details — A: Yes. I accept the Terms and Conditions: Yes. Pay AED 695.00 with Card.", true, full) === null);
  check("an ordinary message is never a fixed step", step("what is MyHome?", false) === null && step("what is MyHome?", true) === null);
  check("prefill joins street and area when they differ", savedBillingPrefill({ billing_street: "Street 5", billing_area: "Al Barsha" }).address === "Street 5, Al Barsha");
}

console.log("\nMasked details are no details (staging, 3 Dec)");
{
  const masked = { subscriber_first_name: "M*******", subscriber_last_name: "**i", subscriber_email: "m***@g***", subscriber_mobile: "*********260", billing_street: "Street 1" };
  check("the box holder's masked details do not count as billing details", !hasBillingDetails(masked));
  const g = renewalFixedStep({ message: "Continue without auto-renewal", authenticated: false, data: masked, locale: "en", confirmed: false, autoRenew: undefined, method: null });
  check("…so a guest with them still gets the form, and pays by card", g?.step === "guest_billing_form" && g.record.payment_method === "gateway", g);
  check("a masked value is never prefilled", savedBillingPrefill(masked).full_name === "" && savedBillingPrefill(masked).email === "" && savedBillingPrefill(masked).phone === "");
  const integ = src("../lib/integrations.ts");
  check("the save treats masked KYC as missing and replaces it", /const unmasked = \(v: unknown\) =>/.test(integ) && /blankOrMasked\(kyc\[k\]\) && v && v\.trim\(\) && !v\.includes\("\*"\)/.test(integ));
  check("renewalSubscriber skips a masked value for the next source", /!\(d\[k\] as string\)\.includes\("\*"\)/.test(route));
  check("a guest's card is the card alone, and the box details are not copied for a guest", /its confirm line is the card ALONE/.test(route) && /Never record the subscriber fields from the box details for a guest/.test(route));
}

console.log("\nGuest to signed in (staging, 3 Dec)");
{
  check("signed in after the offer: the SAME renewal, the signed-in card again, no save", /state\.data\[SIGNIN_FOR_AUTO_RENEW\] === true && !BEFORE_PAYMENT_CONFIRMED\.test\(message\) && !\/\^\\s\*\\\(System:\/\.test\(message\)/.test(route) && /Do NOT call the save tool in this reply/.test(route));
  check("…with Card | UAE PAY, auto-renewal on, and the saved details", /"confirm: Pay AED <total> with Card \| Pay AED <total> with UAE PAY\\n```\\n\(the real total in both buttons\) "/.test(route) && /title: Before payment\\ndefault: on\\ncheckboxes: terms_accepted\\n- auto_renew_consent/.test(route));
  check("…and auto-renewal left out for a box that is not theirs", /If this box is NOT on their Emirates Post account, auto-renewal can only be switched on by its holder/.test(route));
  check("the marker is cleared when the signed-in card is confirmed", /if \(authenticated && confirmed && \(session\.state\.data as Record<string, unknown>\)\[SIGNIN_FOR_AUTO_RENEW\]\)[\s\S]{0,200}delete data\[SIGNIN_FOR_AUTO_RENEW\]/.test(route));
  check("the holder question comes with buttons, and a guest is never asked for details", /`- Yes, that's me` and `- No, I'm renewing for someone else`/.test(route) && /NEVER ask a guest for their name, family name, mobile, email, area, street or address/.test(route));
}

console.log("\nThe chat route");
check("a submitted form is recorded on the case before the turn", /const form = parseBillingForm\(effectiveMessage\);[\s\S]{0,200}billingCaseValues\(form\)[\s\S]{0,300}action: "billing_form_recorded"/.test(route));
check("…and the turn saves the renewal, asking who is renewing first only if it is not known", /if \(inRenewal && unpaid && parseBillingForm\(message\)\)[\s\S]{0,700}saveNow\(/.test(route) && /if who is renewing the box — renewed_by — is not recorded yet, ask that ONE question first/.test(route));
check("the fixed steps are answered by the route without the model, stored, and audited", /const fixed = renewalFixedStep\(\{[\s\S]{0,900}appendMessage\(session\.conversationId, "assistant", fixed\.reply\)[\s\S]{0,200}action: `renewal_\$\{fixed\.step\}`/.test(route));
check("a guest with details recorded is saved by the model", /hasBillingDetails\(state\.data\) && \(continuesWithoutAutoRenew\(message\)[\s\S]{0,600}saveNow\(\{ guest: true/.test(route));
check("the signed-in card carries the saved-details switch, on by default", /on: use_saved_details\\n- auto_renew_consent: Renew this box automatically every year\\n- use_saved_details: Use my saved details — <full name>, <email>, <mobile>, <address>/.test(route));
check("the guest one-tap card now carries the auto-renewal switch", /`checkboxes: terms_accepted`, the switch `- auto_renew_consent: Renew this box automatically every year`/.test(route));
check("standing rules on every renewal turn before payment, never one-at-a-time questions for a guest", /function withBillingRules/.test(route) && /NEVER ask a guest for their name, family name, mobile, email, area, street or address/.test(route) && /withOneTapOpener\(withBillingRules\(/.test(route));
check("the billing address reaches the save's billingDetail", /asStr\(opts\.renewalSubscriber\?\.\(\)\.address\)/.test(src("../lib/integrations.ts")) && /address: s\("billing_street"\) === s\("billing_area"\)/.test(route));

console.log("\nThe page");
check("a ```form block is rendered by ChatForm", /const isForm = fence\[1\] === "form";/.test(md) && /<ChatForm fields=\{fFields\}/.test(md) && /\(cards\|upload\|buttons\|toggles\|summary\|map\|locate\|pay\|select\|form\)\?/.test(md));
check("every field required; email and phone checked; sends Label: value lines", /if \(!v\) return true;/.test(md) && /f\.type === "email"/.test(md) && /join\("\\n"\)\);/.test(md));
check("toggles take per-switch defaults (`on:`), never a pre-ticked checkbox", /else if \(\/\^on\$\/i\.test\(meta\[1\]!\)\) tOnKeys/.test(md) && /!isCheck\(it\) && \(onKeys \?\? \[\]\)\.includes\(it\.key\)/.test(md));
check("form blocks are stripped from emails and request logs like the others", /\|form\)/.test(src("../lib/completionEmail.ts")) && /\|form\)/.test(src("../lib/completedRequests.ts")));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
