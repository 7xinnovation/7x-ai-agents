/**
 * EPGL 2.0 testing round of 24 November (feedback export 30 November).
 * FB-1999, FB-2380..2388. See scripts/epgl-20-feedback-2026-11-30.ts.
 *
 * Run from apps/web:  npx tsx scripts/test-epgl20-feedback-2026-11-30.ts
 */
import { readFileSync } from "node:fs";
import { emptyCase, type CaseState } from "@dialog/config";
import { recomputeReadiness, optionalNow, requirementText } from "@dialog/core";
import { matchRegion, matchEmirate, licenceNumberOf, holderCaseValues, withEpglRegion, type LicenceHolder } from "../lib/epglRegister";
import { EPGL_REGIONS_SNAPSHOT as T } from "../lib/epglRegionsSnapshot";
import {
  ownerFromPartner, asksForFreshApplication, permitOfferAnswer, startsPermit, permitCarryOver, permitOfferDirective,
  permitAfterPaymentDirective, cepHolderStep, PERMIT_OFFER_KEY, CEP_APPLIED_WITH_KEY, HOLDS_CEP_KEY,
} from "../lib/epgl20Journey";
import { partnerIndexByName } from "../lib/docIdentity";
import { productDefaults } from "../lib/productCards";
import { epgl20ConductDirective, optionalDocuments, batchStartDirective } from "../lib/batchUpload";
import { apply, OPTIONAL_WHEN, GENERAL, VERIFIED } from "./epgl-20-feedback-2026-11-30";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; console.log(`  ok   ${n}`); }
  else { fail++; console.log(`  FAIL ${n}${got === undefined ? "" : ` — got ${JSON.stringify(got)}`}`); }
};
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

// ── FB-2386: the region is EPGL's to name ──────────────────────────────────
console.log("FB-2386 region");
check("Dubai's list does not hold Deira", !T.Dubai!.includes("Deira"));
check("'Al Muteena' is their 'Muteena'", matchRegion("Dubai", "Al Muteena", [], T).value === "Muteena");
check("'business bay' is 'Business Bay'", matchRegion("Dubai", "business bay", [], T).value === "Business Bay");
const deira = matchRegion("Dubai", "Deira", ["Office No. 214 - Owned by Saif Mohammed Ahmed Atiq Al Muhairi - Deira - Al Khabaisi"], T);
check("Deira with the licence's address → Al Khabaisi (read, not asked)", deira.value === "Al Khabaisi" && deira.from === "address", deira);
const none = matchRegion("Dubai", "Deira", ["Building 7"], T);
check("nothing fits → no value and the full list to ask from", !none.value && none.options.length === T.Dubai!.length);
check("emirates in their spelling", matchEmirate("Abu Dhabi", T) === "Abudhabi" && matchEmirate("Ras Al Khaimah", T) === "Ras Al-Khaimah" && matchEmirate("Fujairah", T) === "Al Fujairah" && matchEmirate("dubai", T) === "Dubai");
check("longest name wins ('Industrial Area 18' over 'Industrial Area')", matchRegion("Sharjah", "", ["Plot 4, Industrial Area 18, Sharjah"], T).value === "Industrial Area 18");
{
  const body = { allOrNone: true, compositeRequest: [
    { method: "POST", url: "/services/data/v60.0/sobjects/Account", referenceId: "NewAccount", body: { Name: "X", EPG_Emirates__c: "Dubai", EPG_Region__c: "Deira", BillingStreet: "Deira - Al Khabaisi" } },
    { method: "POST", url: "/services/data/v60.0/sobjects/EPG_License_Request__c", referenceId: "NewLicenseRequest", body: { Product_Code: "CEP30-GEN-DOM" } },
  ] };
  const out = await withEpglRegion({ body }, "no-agent", "staging", {});
  const acct = ((out.input?.body as any).compositeRequest[0].body) as Record<string, unknown>;
  check("the create's Account goes out with a region from their list", acct.EPG_Region__c === "Al Khabaisi" && !out.refusal, out);
  const bad = await withEpglRegion({ body: { compositeRequest: [{ url: "/services/data/v60.0/sobjects/Account", body: { EPG_Emirates__c: "Dubai", EPG_Region__c: "Deira" } }] } }, "no-agent", "staging", { address_street: "Building 7" });
  check("...and an unmatched one is not sent: the model gets the list, asks once", !!bad.refusal && /NOTHING WAS SENT/.test(bad.refusal!) && /Muteena/.test(bad.refusal!) && /do NOT ask again/i.test(bad.refusal!));
}
const integ = src("../lib/integrations.ts");
check("the composite path matches the region before sending", /if \(createsApplication\(input\)\) \{[\s\S]{0,400}withEpglRegion\(input, agentId, activeEnv, opts\.epglCaseData\?\.\(\) \?\? \{\}\)/.test(integ));
check("...with the case's values handed to it", /epglCaseData: agent\.definition\.tenantSlug === "epgl" \? \(\) => liveState\.data/.test(src("../app/api/chat/route.ts")));

// ── FB-2384 / FB-2385: the owner's Emirates ID is the partner's ─────────────
console.log("FB-2384/2385 owner from partner");
const sole = {
  legal_form: "Sole Establishment", owner_name: "OBAID SAEED OBAID KHALFAN BIN JARSH",
  partner_1_emirates_id: "784-1975-0694943-3", partner_1_passport_no: "AA0710100",
};
const filled = ownerFromPartner(sole, partnerIndexByName);
check("18 Nov case: sole establishment, owner = partner 1 → owner's EID and passport filled", filled.owner_emirates_id === "784-1975-0694943-3" && filled.owner_passport_no === "AA0710100", filled);
check("an owner EID already recorded is not overwritten", !("owner_emirates_id" in ownerFromPartner({ ...sole, owner_emirates_id: "784-1-1-1" }, partnerIndexByName)));
const two = { partner_count: 2, owner_name: "FAISAL EISSA LUTFI", partner_1_name: "Valentina Mintah", partner_2_name: "Faisal Eissa Lutfi Ali Hussain", partner_2_emirates_id: "784-2-2-2", partner_1_emirates_id: "784-1-1-1" };
check("two partners: the owner is matched by name, partner 2", ownerFromPartner(two, partnerIndexByName).owner_emirates_id === "784-2-2-2", ownerFromPartner(two, partnerIndexByName));
const amb = { partner_count: 2, owner_name: "ISAM ELDIEN GARIEBALLA", partner_1_name: "Zain Elabdeen Isam Garieballa Elshareef", partner_2_name: "Isam Eldien Garieballa", partner_2_emirates_id: "784-2-2-2", partner_1_emirates_id: "784-1-1-1" };
check("...but when two partners could be the owner, nothing is copied", !("owner_emirates_id" in ownerFromPartner(amb, partnerIndexByName)));
check("a named partner 1 who is not the owner gives nothing", Object.keys(ownerFromPartner({ legal_form: "Sole Establishment", owner_name: "A B", partner_1_name: "C D", partner_1_emirates_id: "784" }, partnerIndexByName)).length === 0);
const route = src("../app/api/chat/route.ts");
check("the route fills it every turn, before the model", /ownerFromPartner\(data, partnerIndexByName\)/.test(route));
check("a swallowed upload ask with nothing left to press gets a Continue button", /Continue with my application/.test(route) && /stalled_reply_continued/.test(route));

// ── FB-2382: no manual data entry ───────────────────────────────────────────
console.log("FB-2382 dates from the file only");
const prompt = src("../../../packages/core/src/ai/prompt.ts");
const tools = src("../../../packages/core/src/ai/tools.ts");
check("the prompt asks for a readable copy, never a typed date", /agent\.documentDatesFromFileOnly[\s\S]{0,800}Do NOT ask the customer to type, tell or confirm a date/.test(prompt));
check("record_document_expiry refuses on such an agent", /if \(agent\.documentDatesFromFileOnly\) \{[\s\S]{0,300}never entered by hand/.test(tools));
check("the slot's upload control renders (with Replace) while its date is unread", /documentDatesFromFileOnly && awaitingExpiryKeys\.has\(key\)\) return null/.test(route));

// ── FB-2383: tracking / consignment notes ───────────────────────────────────
console.log("FB-2383 tracking and consignment notes");
check("not recorded before the declaration", !("affirms_shipment_tracking" in productDefaults("CEP30-GEN-DOM", {})));
const acc = productDefaults("CEP30-GEN-DOM", { declared_max_shipment_weight_kg: 30 }, "I have read and agree to the Declaration and Undertaking: Yes. Accept and continue.");
check("recorded as affirmed on the declaration's own message", acc.affirms_shipment_tracking === true && acc.affirms_consignment_notes === true, acc);
check("...or once it is recorded", productDefaults("CEP30-UAE-SME-DOM", { declaration_accepted: true }).affirms_consignment_notes === true);
check("an answer already recorded stands", !("affirms_shipment_tracking" in productDefaults("CEP30-GEN-DOM", { declaration_accepted: true, affirms_shipment_tracking: false })));
check("not for a non-CEP product", !("affirms_shipment_tracking" in productDefaults("FOODMED", { declaration_accepted: true })));
const conduct = epgl20ConductDirective("CEP30-GEN-DOM", "en");
check("the model is told never to ask them, nor food/medicine on a CEP licence", /NEVER ASK about shipment tracking/.test(conduct) && /NEVER ASK whether they will deliver food or medicine/.test(conduct));
check("...but food/medicine is still asked on FOODMED", !/deliver food or medicine/.test(epgl20ConductDirective("FOODMED", "en")));

// ── FB-2380: General licence documents optional ─────────────────────────────
console.log("FB-2380 optional on a General licence");
const gen = { product_family: "CEP30", product_is_sme: false };
const sme = { product_family: "CEP30", product_is_sme: true };
check("BOD optional on General", optionalNow(OPTIONAL_WHEN.beneficial_ownership_declaration, gen));
check("...still required on SME", !optionalNow(OPTIONAL_WHEN.beneficial_ownership_declaration, sme));
check("...and on a permit", !optionalNow(OPTIONAL_WHEN.beneficial_ownership_declaration, { product_family: "LOCKERS", product_is_sme: false }));
check("...unknown product: not optional (undecided is required)", !optionalNow(GENERAL, {}));
check("the prompt marks it optional for this application", /OPTIONAL for this application/.test(requirementText({ requirement: "mandatory", optionalWhen: GENERAL }, gen)) && requirementText({ requirement: "mandatory", optionalWhen: GENERAL }, sme) === "mandatory");

// A readiness run on a minimal journey.
const def: any = {
  slug: "t", name: "t", tenantSlug: "epgl", locales: ["en"], journeys: [{
    key: "new_license", label: { en: "x" }, guidance: "", steps: [{
      key: "s", label: { en: "s" }, fields: [
        { key: "owner_emirates_id", label: { en: "EID" }, type: "text", validation: { required: true } },
      ], documents: [
        { key: "beneficial_ownership_declaration", label: { en: "Beneficial Ownership Declaration" }, requirement: "mandatory", acceptedFormats: ["pdf"], maxSizeMb: 10 },
        { key: "lease_contract", label: { en: "Lease Contract" }, requirement: "conditional", condition: "product_family == 'CEP30'", acceptedFormats: ["pdf"], maxSizeMb: 10 },
        { key: "operational_standards_self_declaration", label: { en: "Operational Standards Self-declaration" }, requirement: "conditional", condition: "product_family == 'CEP30'", acceptedFormats: ["pdf"], maxSizeMb: 10 },
        { key: "trade_license", label: { en: "Trade licence" }, requirement: "mandatory", acceptedFormats: ["pdf"], maxSizeMb: 10 },
      ],
    }],
  }],
};
const patched = JSON.parse(JSON.stringify(def));
apply(patched, false);
const st = (data: Record<string, unknown>): CaseState => ({ ...emptyCase(), journeyKey: "new_license", data: data as any });
const missingDocs = (d: any, data: Record<string, unknown>) => recomputeReadiness(d, st(data)).readiness.missing.filter((m) => m.kind === "document").map((m) => m.key);
check("before: General waits on BOD, lease and standards", ["beneficial_ownership_declaration", "lease_contract", "operational_standards_self_declaration"].every((k) => missingDocs(def, { product_code: "CEP30-GEN-DOM", ...gen }).includes(k)));
const genMissing = missingDocs(patched, { product_code: "CEP30-GEN-DOM", ...gen });
check("after: General waits on none of the three", !genMissing.some((k) => /beneficial|lease|operational/.test(k)) && genMissing.includes("trade_license"), genMissing);
check("...SME still waits on all three", ["beneficial_ownership_declaration", "lease_contract", "operational_standards_self_declaration"].every((k) => missingDocs(patched, { product_code: "CEP30-UAE-SME-DOM", ...sme }).includes(k)));
const opt = optionalDocuments(patched, st({ product_code: "CEP30-GEN-DOM", ...gen }), "en").map((d) => d.label);
check("they are still offered, marked optional, in the upload list", opt.length === 3 && /\(optional\)/.test(batchStartDirective([{ label: "Trade licence" }], "en", opt.map((label) => ({ label })))), opt);

// ── FB-2388: the CEP licence holder ─────────────────────────────────────────
console.log("FB-2388 existing CEP licence holder");
check("licence numbers as their register stores them", licenceNumberOf("CEP-0015") === "15" && licenceNumberOf("15") === "15" && licenceNumberOf("abc") === null);
const holder: LicenceHolder = {
  accountId: "001FW00HdHpH5BUYU0", licenceNumber: "15", status: "Active", active: true, expiry: "2027-11-03", product: "CEP Licence (≤30 kg) — General — Domestic",
  companyName: "Demo Courier Video LLC", companyNameAr: "شركة", tradeLicenceNumber: "TL-DEMO-0031", tradeLicenceExpiry: null, emirate: "Dubai", region: "Al Quoz",
  regulator: "Dubai - Department of Economy and Tourism", owners: [{ name: "Ali Owner", idType: "Passport", id: "A12345678", nationality: "Egyptian" }],
};
const hv = holderCaseValues(holder, { company_name: "Typed Name" });
check("the company's facts come from the register", hv.trade_license_number === "TL-DEMO-0031" && hv.emirate === "Dubai" && hv.region === "Al Quoz" && hv.owner_name === "Ali Owner" && hv.owner_passport_no === "A12345678" && hv.cep_holder_verified === true);
check("...never over a value already on the case", !("company_name" in hv));
const verifiedMissing = missingDocs(patched, { product_code: "LOCKERS", product_family: "LOCKERS", product_is_sme: false, cep_holder_verified: true });
check("a verified holder is not asked for the trade licence or the BOD", !verifiedMissing.includes("trade_license") && !verifiedMissing.includes("beneficial_ownership_declaration"), verifiedMissing);
const vfields = recomputeReadiness(patched, st({ cep_holder_verified: true })).readiness.missing.filter((m) => m.kind === "field").map((m) => m.key);
check("...nor for the owner's Emirates ID the register does not carry", !vfields.includes("owner_emirates_id"), vfields);
check("...while an unverified applicant still is", recomputeReadiness(patched, st({})).readiness.missing.some((m) => m.key === "owner_emirates_id"));
check("the route looks the number up and asks again when it is not an active licence", /licenceHolder\(agent\.id, env, num\)/.test(route) && /set\[CEP_REFUSED_KEY\] = true/.test(route));

// ── FB-2385 (24 Nov run): "restart" and "Different company" start afresh ────
console.log("Fresh start");
for (const m of ["restart as a new application", "new application for a permit", "new permit application", "Different company", "Yes, start a new application for the same company"])
  check(`"${m}" starts a fresh application`, asksForFreshApplication(m));
for (const m of ["Apply for Postal Activity License", "Apply for a new licence", "what is a new application?", "Same company (862401)"])
  check(`"${m}" does not`, !asksForFreshApplication(m));

// ── FB-2387: permits offered at payment ─────────────────────────────────────
console.log("FB-2387 permit at payment");
const atPay = { product_code: "CEP30-GEN-DOM", declaration_accepted: true };
check("offered on a CEP licence once the declaration is accepted", /BEFORE PAYMENT, ONE QUESTION/.test(permitOfferDirective(atPay, false, "en")) && /Yes, add a permit after payment/.test(permitOfferDirective(atPay, false, "en")));
check("not before the declaration, not once paid, not once answered, not on a permit", !permitOfferDirective({ product_code: "CEP30-GEN-DOM" }, false, "en") && !permitOfferDirective(atPay, true, "en") && !permitOfferDirective({ ...atPay, [PERMIT_OFFER_KEY]: "no" }, false, "en") && !permitOfferDirective({ product_code: "LOCKERS", declaration_accepted: true }, false, "en"));
check("answers read off the buttons", permitOfferAnswer("Yes, add a permit after payment") === "yes" && permitOfferAnswer("No, continue to payment") === "no" && permitOfferAnswer("yes") === null);
check("after payment, one button to start it", /Start my permit application/.test(permitAfterPaymentDirective({ [PERMIT_OFFER_KEY]: "yes" }, "en")) && startsPermit("Start my permit application"));
const paidCase: CaseState = {
  ...emptyCase(), journeyKey: "new_license",
  data: { product_code: "CEP30-GEN-DOM", company_name: "ECONOMIC ADVANTAGE", partner_1_emirates_id: "784-1", owner_name: "OBAID", contact_email: "a@b.c", application_id: "LR-54528", __sf_documents_sent: ["x"], declaration_accepted: true, affirms_shipment_tracking: true } as any,
  documents: [
    { key: "trade_license", status: "uploaded", fileName: "tl.pdf" }, { key: "partner_1_emirates_id", status: "uploaded", fileName: "eid.pdf" },
    { key: "lease_contract", status: "uploaded", fileName: "lease.pdf" }, { key: "beneficial_ownership_declaration", status: "uploaded", fileName: "bod.pdf" },
  ] as any,
  payment: { ...emptyCase().payment, status: "paid" as any },
};
const carried = permitCarryOver(paidCase);
const cd = carried.data as Record<string, unknown>;
check("the permit keeps the company, people, contacts and their documents", cd.company_name === "ECONOMIC ADVANTAGE" && cd.partner_1_emirates_id === "784-1" && cd.contact_email === "a@b.c" && carried.documents.map((d) => d.key).sort().join() === "beneficial_ownership_declaration,partner_1_emirates_id,trade_license");
check("...and drops the licence's product, answers, id, payment and what was sent", !cd.product_code && !cd.application_id && !cd.__sf_documents_sent && !cd.declaration_accepted && !cd.affirms_shipment_tracking && carried.payment.status !== "paid" && !carried.documents.some((d) => d.key === "lease_contract"));
check("...and knows which licence application it follows", cd[CEP_APPLIED_WITH_KEY] === "LR-54528" && cd[HOLDS_CEP_KEY] === false);
const lockers = cepHolderStep("LOCKERS", cd, undefined, "en");
check("a Lockers permit then goes ahead without the CEP question", lockers !== null && !lockers.blocking && !/ask ONE question/.test(lockers.directive));
check("an Outsourcing permit says it waits for the licence to be issued", /only just been paid/.test(cepHolderStep("OUTSOURCE", cd, undefined, "en")!.directive));
check("status pushes still find the licence application", /'__cep_applied_with' = \$\{applicationId\}/.test(src("../app/api/epgl/status/route.ts")));

// ── FB-2381: MOA / licence partner mismatch ─────────────────────────────────
console.log("FB-2381 MOA and licence disagree");
check("the note: have the document updated by the issuing authority (e.g. DET), then upload it", /MEMORANDUM OF ASSOCIATION AND THE TRADE LICENCE DISAGREE[\s\S]{0,400}updated by the authority that issued it[\s\S]{0,120}Department of Economy and Tourism/.test(prompt));

// ── The config script ───────────────────────────────────────────────────────
console.log("Config script");
const again = JSON.parse(JSON.stringify(patched));
check("a second run changes nothing", apply(again, false).length === 0);
const back = JSON.parse(JSON.stringify(patched));
apply(back, true);
check("--revert restores the original", JSON.stringify(back) === JSON.stringify(def), back);
check("VERIFIED / GENERAL used as intended", OPTIONAL_WHEN.trade_license === VERIFIED && OPTIONAL_WHEN.lease_contract === GENERAL);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
