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
  useSavedAnswer, continuesWithoutAutoRenew, GUEST_AUTO_RENEW_CHOICES, BILLING_LABELS,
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

console.log("\nThe chat route");
check("a submitted form is recorded on the case before the turn", /const form = parseBillingForm\(effectiveMessage\);[\s\S]{0,200}billingCaseValues\(form\)[\s\S]{0,300}action: "billing_form_recorded"/.test(route));
check("…and the turn saves the renewal, not asks again", /if \(inRenewal && unpaid && parseBillingForm\(message\)\)[\s\S]{0,700}saveNow\(/.test(route));
check("a guest with auto-renewal ON is offered sign-in or to carry on, and nothing is saved", /if \(!authenticated && inRenewal && unpaid && BEFORE_PAYMENT_CONFIRMED\.test\(message\) && autoRenewAnswer\(message\) === true\)[\s\S]{0,900}do NOT call the save tool[\s\S]{0,600}c\.signIn[\s\S]{0,40}c\.without/.test(route));
check("a guest without auto-renewal gets the form when details are missing, else the save", /continuesWithoutAutoRenew\(message\) \|\| BEFORE_PAYMENT_CONFIRMED\.test\(message\)[\s\S]{0,500}hasBillingDetails\(state\.data\)[\s\S]{0,200}saveNow\(\{ guest: true[\s\S]{0,120}formLine\(false\)/.test(route));
check("signed in with 'Use my saved details' OFF: the form, prefilled, before the save", /useSavedAnswer\(message\) === false\)[\s\S]{0,900}do NOT call the save tool yet\. " \+ formLine\(true\)/.test(route));
check("the signed-in card carries the saved-details switch, on by default", /on: use_saved_details\\n- auto_renew_consent: Renew this box automatically every year\\n- use_saved_details: Use my saved details — <full name>, <email>, <mobile>, <address>/.test(route));
check("the guest one-tap card now carries the auto-renewal switch", /`checkboxes: terms_accepted`, the switch `- auto_renew_consent: Renew this box automatically every year`/.test(route));
check("standing rules on every renewal turn before payment, never one-at-a-time questions for a guest", /function withBillingRules/.test(route) && /never ask for the name, family name, mobile, email, area or street one at a time/.test(route) && /withOneTapOpener\(withBillingRules\(/.test(route));
check("the billing address reaches the save's billingDetail", /asStr\(opts\.renewalSubscriber\?\.\(\)\.address\)/.test(src("../lib/integrations.ts")) && /address: s\("billing_street"\) === s\("billing_area"\)/.test(route));

console.log("\nThe page");
check("a ```form block is rendered by ChatForm", /const isForm = fence\[1\] === "form";/.test(md) && /<ChatForm fields=\{fFields\}/.test(md) && /\(cards\|upload\|buttons\|toggles\|summary\|map\|locate\|pay\|select\|form\)\?/.test(md));
check("every field required; email and phone checked; sends Label: value lines", /if \(!v\) return true;/.test(md) && /f\.type === "email"/.test(md) && /join\("\\n"\)\);/.test(md));
check("toggles take per-switch defaults (`on:`), never a pre-ticked checkbox", /else if \(\/\^on\$\/i\.test\(meta\[1\]!\)\) tOnKeys/.test(md) && /!isCheck\(it\) && \(onKeys \?\? \[\]\)\.includes\(it\.key\)/.test(md));
check("form blocks are stripped from emails and request logs like the others", /\|form\)/.test(src("../lib/completionEmail.ts")) && /\|form\)/.test(src("../lib/completedRequests.ts")));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
