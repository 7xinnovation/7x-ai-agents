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
import { EPGL_REGIONS_SNAPSHOT } from "../lib/epglRegionsSnapshot";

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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
