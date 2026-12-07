/**
 * 7 Dec 2026 audit, S5.2: the MyBox box 33417 was priced at MyHome's AED 695.
 * The model priced before reading the details; the integration then reads the
 * details itself and corrects the bundle from poBoxSubscriptionDetails.bundle,
 * which Emirates Post's response has and the test persona's did not.
 *   npx tsx scripts/test-mock-renewal-bundle-2026-12-07.ts
 */
import { simulateNxnMockOp } from "../lib/mockPersona";
import { correctPricingInputs } from "../lib/integrations";
let ok = 0, bad = 0;
const check = (n: string, c: boolean, got?: unknown) => { if (c) ok++; else bad++; console.log(`  ${c ? "ok  " : "FAIL"} ${n}${c || got === undefined ? "" : " — " + JSON.stringify(got)}`); };

console.log("The persona's renewal details, shaped as Emirates Post's");
const d = await simulateNxnMockOp("nxnstaging__get_api_Guest_Renewal_Details", { BoxNumber: "33417", EmirateCode: "AUH" });
const r = d!.result;
// The same reads the integration's rememberExpiry makes.
const iso = r.match(/"currentExpiryDate"\s*:\s*"(\d{4}-\d{2}-\d{2})/)?.[1];
const bundle = r.match(/"bundle"\s*:\s*"([^"]+)"/)?.[1];
check("carries poBoxSubscriptionDetails.bundle", /"poBoxSubscriptionDetails"/.test(r) && !!bundle, bundle);
check("33417 reads as MyBox", /mybox/i.test(bundle ?? ""), bundle);
check("33417 keeps its real expiry (03-02-2026)", iso === "2026-02-03", iso);

console.log("\nPricing asked with the wrong bundle, as in S5.2");
const asked = { body: { boxNumber: "33417", emirateCode: "AUH", newBundleId: "MYHOME3", isBundleChanged: false, expiryDate: "2027-02-03T00:00:00" } };
const fixed = correctPricingInputs(asked, { box: "33417", iso: iso!, bundle }, new Date("2026-12-07T00:00:00Z"));
check("the bundle is corrected to the box's own", (fixed as any)?.body?.newBundleId === bundle, (fixed as any)?.body);
const p = await simulateNxnMockOp("nxnstaging__post_api_Guest_Renewal_Pricing", fixed ?? asked);
const price = JSON.parse(p!.raw!).annualPrice;
check("priced at MyBox's AED 300, not MyHome's 695", price === 300, price);

console.log("\nEmirates Post's own bundle ids");
for (const [id, want] of [["IN", 300], ["MYHOME3", 695], ["MYHOMEF", 995], ["MYBOX1", 300]] as const) {
  const q = await simulateNxnMockOp("nxnstaging__post_api_Guest_Renewal_Pricing", { body: { newBundleId: id, expiryDate: "2027-02-03T00:00:00" } });
  check(`${id} → AED ${want}`, JSON.parse(q!.raw!).annualPrice === want, JSON.parse(q!.raw!).annualPrice);
}
console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
