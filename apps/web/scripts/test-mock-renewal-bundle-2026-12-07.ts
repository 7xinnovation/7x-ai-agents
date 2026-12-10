/**
 * 7 Dec 2026 audit, S5.2: the MyBox box 33417 was priced at MyHome's AED 695.
 * The model priced before reading the details; the integration then reads the
 * details itself and corrects the bundle from poBoxSubscriptionDetails.bundle,
 * which Emirates Post's response has and the test persona's did not.
 *   npx tsx scripts/test-mock-renewal-bundle-2026-12-07.ts
 */
import { simulateNxnMockOp, MOCK_PERSONA_BOXES } from "../lib/mockPersona";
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
check("33417 keeps its real expiry (relative to today since 10 Dec 2026)", iso === MOCK_PERSONA_BOXES[1]!.expiryIso, iso);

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

console.log("\nPricing asked with no expiry and no bundle, as in S2.1");
const bare = { body: { boxNumber: "33417", emirateCode: "AUH", expiryDate: "" } };
const today = new Date("2026-12-07T00:00:00Z");
const f2 = correctPricingInputs(bare, { box: "33417", iso: "2026-02-03", bundle: "MYBOX1" }, today) as any;
check("the expiry becomes the box's anniversary, one year on, in the future (03-02-2027)", f2?.body?.expiryDate === "2027-02-03T00:00:00", f2?.body);
check("the bundle becomes the box's own, as newBundleId", f2?.body?.newBundleId === "MYBOX1", f2?.body);
check("the caller's input is not changed in place", bare.body.expiryDate === "" && !("newBundleId" in bare.body));
const p2 = await simulateNxnMockOp("nxnstaging__post_api_Guest_Renewal_Pricing", f2);
check("priced at AED 300 on the first call", JSON.parse(p2!.raw!).annualPrice === 300, JSON.parse(p2!.raw!).annualPrice);
const noKey = correctPricingInputs({ body: { boxNumber: "50500" } }, { box: "50500", iso: "2026-08-19", bundle: "MYHOME3" }, today) as any;
check("no expiry key at all: added as expiryDate (19-08-2027)", noKey?.body?.expiryDate === "2027-08-19T00:00:00", noKey?.body);
const changing = correctPricingInputs({ body: { boxNumber: "50500", expiryDate: "2027-08-19T00:00:00", isBundleChanged: true } }, { box: "50500", iso: "2026-08-19", bundle: "MYHOME3" }, today) as any;
check("a bundle change with no bundle named is left for the model, never filled with the old one", !changing || !("newBundleId" in changing.body), changing?.body);

console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
