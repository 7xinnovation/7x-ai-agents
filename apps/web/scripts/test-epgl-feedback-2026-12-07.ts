/**
 * EPGL 1.0, the testing round of 7 December 2026 — the pure parts.
 *
 *  - the company read survives a column production does not have (withoutColumn)
 *  - 1.0's create is told from an update (epglLicenceItemCreates)
 *  - "Deira" / "Port Saeed" are matched to EPGL's Dubai list (FB-2506)
 *  - the licence request's region follows the Account's
 *  - an English name in an Arabic field is not sent (FB-2500)
 *
 * Run from apps/web:  npx tsx scripts/test-epgl-feedback-2026-12-07.ts
 */
import { withoutColumn } from "../lib/epglRead";
import { epglLicenceItemCreates, withLicenceRegion, withoutLatinArabicNames } from "../lib/epglFields";
import { matchRegion } from "../lib/epglRegister";
import { withEpglRequestFields } from "../lib/integrations";
import { EPGL_REGIONS_SNAPSHOT } from "../lib/epglRegionsSnapshot";
import { batchCandidates, slotByFormat, offersBatch, offersBatch1x, journeyFromMessage1x, modeChoiceDirective, batchStartDirective, PARTNER_DOCS_HINT, MODE_LABELS } from "../lib/batchUpload";
import type { AgentDefinition } from "@dialog/config";

let pass = 0, fail = 0;
const check = (l: string, ok: boolean, extra?: unknown) => { console.log(ok ? `PASS ${l}` : `FAIL ${l}`, ok ? "" : extra ?? ""); ok ? pass++ : fail++; };

// ---- 1. a missing column is dropped, and only that column -------------------
const soql =
  "SELECT Id, Name, EPG_License__r.Total_Penalty_Amount__c, EPG_License__r.EPG_Form_9_penalty_charges__c, " +
  "EPG_License__r.Total_License_Renewal_Penalty__c, (SELECT FirstName FROM Contacts) FROM Account WHERE Id = 'x'";
const out = withoutColumn(soql, "EPG_Form_9_penalty_charges__c");
check("the Form 9 penalty column is gone", !out.includes("EPG_Form_9_penalty_charges__c"), out);
check("its neighbours stay", out.includes("Total_Penalty_Amount__c") && out.includes("Total_License_Renewal_Penalty__c"), out);
check("no doubled comma", !/,\s*,/.test(out), out);
check("first column dropped cleanly", withoutColumn("SELECT Foo__c, Id FROM Account", "Foo__c") === "SELECT Id FROM Account");
check("last column before FROM dropped cleanly", withoutColumn("SELECT Id, Foo__c FROM Account", "Foo__c") === "SELECT Id FROM Account");
check("an unrelated query is untouched", withoutColumn("SELECT Id FROM Account", "Foo__c") === "SELECT Id FROM Account");

// ---- 2. create or update ---------------------------------------------------------
const create = {
  body: {
    compositeRequest: [
      { method: "POST", url: "/services/data/v66.0/sobjects/Account", referenceId: "NewAccount", body: { Name: "X", EPG_Emirates__c: "Dubai", EPG_Region__c: "Deira", EPG_Company_Name_Arabic__c: "ECONOMIC ADVANTAGE" } },
      { method: "POST", url: "/services/data/v66.0/sobjects/EPG_License_Request__c", referenceId: "NewLicenseRequest", body: { Name: "New", EPG_Current_Region__c: "Deira" } },
    ],
  },
};
check("a POST without an Id creates", epglLicenceItemCreates(create));
const update = { body: { compositeRequest: [{ method: "PATCH", url: "/services/data/v66.0/sobjects/EPG_License_Request__c", body: { Id: "a11x" } }] } };
check("a PATCH does not", !epglLicenceItemCreates(update));
check("no licence item, no create", !epglLicenceItemCreates({ body: { compositeRequest: [] } }));

// ---- 3. the region, matched to their list (FB-2506) -------------------------------
const deira = matchRegion("Dubai", "Deira", ["ملك محمد سعيد حارب-بور سعيد -ديرة"], EPGL_REGIONS_SNAPSHOT);
check("\"Deira\" alone is not on Dubai's list", !deira.value, deira.value);
check("…so the applicant is asked from the list", deira.options.length > 10 && deira.options.includes("Corniche Deira"));
const portSaid = matchRegion("Dubai", "Port Said", [], EPGL_REGIONS_SNAPSHOT);
check("their own spelling is accepted", portSaid.value === "Port Said", portSaid);
const fromAddress = matchRegion("Dubai", "Deira", ["Deira - Al Khabaisi"], EPGL_REGIONS_SNAPSHOT);
check("a listed region named in the address is used", fromAddress.value === "Al Khabaisi", fromAddress);

// ---- 4. the licence request follows the Account ----------------------------------
const matched = JSON.parse(JSON.stringify(create));
matched.body.compositeRequest[0].body.EPG_Region__c = "Al Khabaisi";
const followed = withLicenceRegion(matched) as typeof create;
check("EPG_Current_Region__c follows", followed.body.compositeRequest[1]!.body.EPG_Current_Region__c === "Al Khabaisi");

// ---- 5. an English "Arabic" name is not sent (FB-2500) ------------------------
const latin = withoutLatinArabicNames(create);
check("the Latin-only Arabic name is dropped", latin.dropped.includes("EPG_Company_Name_Arabic__c"));
const kept = withoutLatinArabicNames({ body: { compositeRequest: [{ url: "/services/data/v66.0/sobjects/Account", body: { EPG_Company_Name_Arabic__c: "ايكونوميك ادفانتيج" } }] } });
check("a real Arabic name stays", kept.dropped.length === 0);

// ---- 6. "Upload all at once" on 1.0 -------------------------------------------
const oneX = { tenantSlug: "epgl", journeys: [{ key: "new_license", steps: [{ fields: [{ key: "partner_count" }], documents: [] }] }, { key: "renewal", steps: [] }] } as unknown as AgentDefinition;
const twoX = { tenantSlug: "epgl", journeys: [{ key: "new_license", steps: [{ fields: [{ key: "product_code" }], documents: [] }] }] } as unknown as AgentDefinition;
check("1.0 new licence offers it", offersBatch1x(oneX, "new_license"));
check("1.0 renewal offers it", offersBatch1x(oneX, "renewal"));
check("not before a journey", !offersBatch1x(oneX, null));
check("2.0 keeps its own path", !offersBatch1x(twoX, "new_license") && offersBatch(twoX, "new_license"));
check("1.0 is not taken by the 2.0 path", !offersBatch(oneX, "new_license"));
check("NXN never", !offersBatch1x({ ...oneX, tenantSlug: "nxn" } as AgentDefinition, "renewal"));
check("'Renew Postal Activity License' → renewal", journeyFromMessage1x("Renew Postal Activity License") === "renewal");
check("'New Postal Activity License' → new licence", journeyFromMessage1x("New Postal Activity License") === "new_license");
check("'hello' → nothing", journeyFromMessage1x("hello") === null);
const choice = modeChoiceDirective("en", "the application has started.");
check("the choice ends with the two buttons", choice.includes(`- ${MODE_LABELS.batch.en}\n- ${MODE_LABELS.manual.en}`) && choice.includes("the application has started."));
const start = batchStartDirective([{ label: "Trade licence" }], "en", [], [PARTNER_DOCS_HINT.en]);
check("the list names the partners' documents before they are known", start.includes(PARTNER_DOCS_HINT.en) && start.includes("key: batch"));

// ---- 7. a renewal batch: the CSV trial balance and the MOA ---------------------
const renewalDef = {
  tenantSlug: "epgl",
  journeys: [{ key: "renewal", steps: [{ fields: [], documents: [
    { key: "updated_trade_license", label: { en: "Trade licence" }, acceptedFormats: ["pdf", "png", "jpg"] },
    { key: "trial_balance", label: { en: "Trial balance" }, acceptedFormats: ["pdf", "png", "jpg", "csv", "xlsx"] },
    { key: "moa", label: { en: "MOA" }, requirement: "optional", condition: "partner_count >= 2", acceptedFormats: ["pdf"] },
  ] }] }],
} as unknown as AgentDefinition;
const fresh = { journeyKey: "renewal", data: {}, documents: [] } as never;
const cands = batchCandidates(renewalDef, fresh, "en");
check("the MOA is a candidate before the partners are counted", cands.some((c) => c.key === "moa"), cands.map((c) => c.key));
const counted = batchCandidates(renewalDef, { journeyKey: "renewal", data: { partner_count: 1 }, documents: [] } as never, "en");
check("…and not once one owner is counted", !counted.some((c) => c.key === "moa"));
check("a .csv goes to the one slot that takes it", slotByFormat(renewalDef, fresh, "Trial Balance 2025-2026.csv", cands) === "trial_balance");
check("a PDF is left to the classifier", slotByFormat(renewalDef, fresh, "x.pdf", cands) === null);
check("a format no slot takes is not placed", slotByFormat(renewalDef, fresh, "notes.docx", cands) === null);

// ---- 8. a submission to an existing record does not rename it ------------------
const renamed = withEpglRequestFields(
  { body: { compositeRequest: [{ method: "POST", url: "/services/data/v66.0/sobjects/Account", referenceId: "NewAccount", body: { Id: "0015f00000ic9okAAA", Name: "7X TEST - DO NOT PROCESS - 20261022A", EPG_Company_Name_Arabic__c: "اختبار X7" } }] } },
  { accountId: "0015f00000ic9okAAA", accountName: "TRAHEEL DELIVERY SERVICES L.L.C", accountNameAr: "تراحيل لخدمات التوصيل ش.ذ.م.م" } as never
) as { body: { compositeRequest: { body: Record<string, unknown> }[] } };
const acc = renamed.body.compositeRequest[0]!.body;
check("the record's own Name is sent", acc.Name === "TRAHEEL DELIVERY SERVICES L.L.C", acc.Name);
check("…and its own Arabic name", acc.EPG_Company_Name_Arabic__c === "تراحيل لخدمات التوصيل ش.ذ.م.م", acc.EPG_Company_Name_Arabic__c);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
