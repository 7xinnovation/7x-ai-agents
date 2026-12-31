/**
 * Noqodi (UAE Pay) on Emirates Post's own gateway (2026-11-23): the save carries
 * paymentProvider 1 when the customer chose Noqodi, and the card's path does
 * the rest. See scripts/nxn-noqodi-via-backend-2026-11-23.ts.
 *
 * Run from apps/web:  npx tsx scripts/test-nxn-noqodi-via-backend-2026-11-23.ts
 */
import { readFileSync } from "node:fs";
import { apply, guidanceBlock, MARK, JOURNEYS } from "./nxn-noqodi-via-backend-2026-11-23";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; console.log(`  ok   ${n}`); }
  else { fail++; console.log(`  FAIL ${n}${got === undefined ? "" : ` — got ${JSON.stringify(got)}`}`); }
};
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

const integ = src("../lib/integrations.ts");
check("the save is told which provider, from the recorded choice", /if \(\/\(rental_save\|renewal_save\)\$\/i\.test\(toolName\) && opts\.backendUaePay\) \{/.test(integ) && /pay\.paymentProvider = wantUaePay \? 1 : 0;/.test(integ));
// Since 31 December the refusal has two wordings: one that offers the card, one (UAE PAY alone) that does not.
check("...a guest choosing Noqodi is refused before anything is saved", /if \(wantUaePay && !opts\.authenticated\) \{\s*return \{\s*result:\s*(?:opts\.uaePayOnly\s*\?\s*)?"UAE PAY NEEDS A SIGN-IN/.test(integ));
check("...and the card on file is not sent with a Noqodi payment", /if \(wantUaePay\) \{\s*delete pay\.savedCard;/.test(integ));
check("...nor is 'save my card' (25 Nov: the toggle's default reached a UAE PAY order)", /delete pay\.savedCard;\s*pay\.saveCreditCard = false;/.test(integ));
check("a rental save with a payment link on Emirates Post's gateway is the normal path, not an escalation", /THE ORDER EXISTS AND IS NOT PAID YET — this is the expected result/.test(integ) && !/escalate — this needs a decision from 7X about which gateway/.test(integ));

const route = src("../app/api/chat/route.ts");
check("the route passes the choice as it stands when the save runs", /backendUaePay: noqodiViaBackend\(agent\.definition\)\s*\? \(\) => String\(liveState\.data\.payment_method \?\? ""\)\.trim\(\)\.toLowerCase\(\) === "uaepay"/.test(route));
check("...and a Noqodi order stays a backend-gateway order", /!== "uaepay" \|\| noqodiViaBackend\(agent\.definition\)\),/.test(route));

const tools = src("../../../packages/core/src/ai/tools.ts");
check("request_payment never takes a Noqodi payment the backend takes", /if \(chosenMethod === "uaepay" && offered\.some\(\(m\) => m\.key === "uaepay" && \(m as \{ via\?: string \}\)\.via === "backend"\)\)/.test(tools));
const prompt = src("../../../packages/core/src/ai/prompt.ts");
check("the journey prompt describes the backend path when the method is via the backend", /if \(f\.confirmTool && noqodiViaBackend\)/.test(prompt) && /NEVER call request_payment for this journey/.test(prompt));

// The config script.
const base = {
  tenantSlug: "nxn",
  paymentMethods: [{ key: "gateway", enabled: true }, { key: "uaepay", enabled: false }],
  journeys: JOURNEYS.map((key) => ({ key, guidance: "OLD GUIDANCE", steps: [{ key: "s", fields: [{ key: "terms_accepted" }] }] })),
};
const one = apply(base, { enable: false });
check("via backend is set, the switch left where it was", one.def.paymentMethods[1].via === "backend" && one.def.paymentMethods[1].enabled === false);
check("every rental and renewal gets the field and the block at the top", one.def.journeys.every((j: any) => j.steps[0].fields.some((f: any) => f.key === "payment_method") && j.guidance.startsWith(MARK) && j.guidance.endsWith("OLD GUIDANCE")));
const two = apply(one.def, { enable: false });
check("a second run changes nothing", two.changes.every((c) => c.startsWith("(")), two.changes);
check("--enable switches it on", apply(base, { enable: true }).def.paymentMethods[1].enabled === true);
let refused = false;
try { apply({ ...base, tenantSlug: "epgl" }, { enable: false }); } catch { refused = true; }
check("refuses an agent that is not NXN", refused);
check("the renewal's block names the totals on both buttons", /Pay AED <total> with Card \| Pay AED <total> with UAE PAY/.test(guidanceBlock(true)) && !/Pay AED <total> with Card \|/.test(guidanceBlock(false)));

// A signed-in UAE Pay renewal goes to the signed-in endpoints (Guest/Renewal/Save ignores paymentProvider).
check("a signed-in UAE Pay renewal save goes to Renewal/Save", /\(\/guest_renewal_save\$\/i\.test\(toolName\) && Boolean\(opts\.backendUaePay\?\.\(\)\)\)/.test(integ) && /Boolean\(opts\.authenticated\) &&/.test(integ));
check("...its confirm follows when the order's payment page is UAE Pay's", /\(\/guest_renewal_confirmpayment\$\/i\.test\(toolName\) && onUaePayPage\)/.test(integ));
check("...only the path changes, for the call and its saved-card retry", /path: entry\.op\.path\.replace\(\/\\\/Guest\\\/Renewal\\\/\/i, "\/Renewal\/"\)/.test(integ) && /executeOperation\(liveSpec, runOp, input \?\? \{\}, runtimeToken\(\)/.test(integ) && /executeOperation\(liveSpec, runOp, retryInput, runtimeToken\(\)/.test(integ));
check("...and every guest and card renewal keeps the guest endpoints", !/executeOperation\(liveSpec, entry\.op,/.test(integ) && /const runOp = signedInRenewal \? /.test(integ));
const pathFor = (p: string) => p.replace(/\/Guest\/Renewal\//i, "/Renewal/");
check("the rewrite maps both real paths", pathFor("/api/v1/Guest/Renewal/Save") === "/api/v1/Renewal/Save" && pathFor("/api/v1/Guest/Renewal/ConfirmPayment") === "/api/v1/Renewal/ConfirmPayment");

// Rentals: the Before payment card offers both ways (staging showed "Proceed to payment" alone).
const { RENTAL_REWRITES, rewritePassages } = await import("./nxn-noqodi-via-backend-2026-11-23");
const oldRental = "x then `confirm: Proceed to payment`, then a closing line of three backticks. y\nconfirm: Proceed to payment\n```\nORDER OF THE PAYMENT STEP, z";
const newRental = rewritePassages(oldRental, RENTAL_REWRITES);
check("both rental mentions offer card and UAE PAY to a signed-in customer", newRental.done.length === 2 && (newRental.text.match(/confirm: Pay with Card \| Pay with UAE PAY/g) ?? []).length >= 2 && /A GUEST's confirm line is `confirm: Proceed to payment`/.test(newRental.text), newRental.done);
check("...and a second run changes nothing", rewritePassages(newRental.text, RENTAL_REWRITES).done.length === 0);
check("...the route records the rental's choice before the hold and the save", /viaBackend && authenticated && !inRenewal && RENTAL_WAY\.test\(message\)/.test(route) && /FIRST record collect_field\(payment_method, \$\{uae \? "uaepay" : "gateway"\}\)/.test(route));

// The other three of Emre's 23 Nov testing round.
const { redactGuestPII } = await import("../lib/pii");
const guest = JSON.parse(redactGuestPII(JSON.stringify({ poBoxCustomerDetails: { tradeLicenseNo: "300143", tradeLicenseExpiryDate: "01/01/2013 00:00:00" }, poBoxSubscriptionDetails: { currentExpiryDate: "2038-12-20T00:00:00" } })));
check("a guest never sees a corporate box's trade licence or its expiry", guest.poBoxCustomerDetails.tradeLicenseNo === "***" && guest.poBoxCustomerDetails.tradeLicenseExpiryDate === "***", guest);
check("...while the box's own expiry stays readable", guest.poBoxSubscriptionDetails.currentExpiryDate === "2038-12-20T00:00:00");

const { renewalBreakdown } = await import("../lib/integrations");
// Box 1234 (corporate Premium Box), Emirates Post's lines as they came back.
const lines = [
  { service: "AGENT", amount: 3.25, serviceCriteriaDesc: "M" }, { service: "AGENT", amount: 96.75, serviceCriteriaDesc: "M" },
  { service: "TIJARI", amount: 30, serviceCriteriaDesc: "M" }, { service: "TIJARI", amount: 965, serviceCriteriaDesc: "M" },
  { service: "RENT", amount: 75.5, serviceCriteriaDesc: "M" }, { service: "RENT", amount: 2419.5, serviceCriteriaDesc: "M" },
  { service: "AGENT", amount: 3.25, serviceCriteriaDesc: "I" }, { service: "AGENT", amount: 96.75, serviceCriteriaDesc: "I" },
];
const bd = renewalBreakdown(lines);
const get = (l: string) => bd.find((x) => x.label === l)?.amount;
check("3,590 is rental 2,495 + Tijari licence 995 + representative 100", get("Box rental") === 2495 && get("Tijari licence") === 995 && get("Representative") === 100 && bd.reduce((t, l) => t + l.amount, 0) === 3590, bd);
check("...the bundle's included representative is not counted", bd.length === 3);
check("...and the breakdown is added only when its parts make the total", /const adds = amount !== null && Math\.abs\(breakdown\.reduce/.test(integ));

const { gatewayName } = await import("../lib/paymentDetail");
check("the admin names a UAE Pay payment Emirates Post took", gatewayName("ep-uaepay") === "UAE Pay (via Emirates Post)" && gatewayName(null) === "default");
check("...recorded from the payment page they opened", /const backendProvider = settled\?\.url && \/uaepay\/i\.test/.test(route) && /provider: backendProvider,/.test(route));

// 25 Nov, on Haiku 5.5: a UAE PAY rental told the customer a saved card had been attached.
check("the hold's note about a saved card is left out when the customer pays with UAE PAY", /\(opts\.savedCard && !opts\.backendUaePay\?\.\(\) \? " If Emirates Post already holds a card/.test(integ));
check("options shown as cards are not repeated as buttons underneath", /the cards ARE the choice — keep using cards wherever the journey shows them, and do NOT add a \\`\\`\\`buttons block repeating the same options underneath/.test(prompt));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
