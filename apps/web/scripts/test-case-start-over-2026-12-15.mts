/**
 * A new journey after a finished one starts from a clean case (prod 15 Dec 2026).
 *
 * Conversation 91ea8352: a personal rental ordered on 8 Dec left Dubai Central,
 * 1 year and a representative on the case; today's corporate rental in Abu Dhabi
 * for 2 years was reserved for 1 year off that, and the renewal after it priced
 * its pay button off the rental's hold. Run: npx tsx scripts/test-case-start-over-2026-12-15.mts
 */
import { previousJourneyFinished, startOver, CASE_STARTED_KEY } from "@dialog/core";
import { emptyCase, type CaseState } from "@dialog/config";
import { replaceCollected } from "../lib/uploadGuard";
import { asksHowToUpload } from "../lib/uploadGuard";

let pass = 0, fail = 0;
const ok = (name: string, cond: boolean) => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); };

const old: CaseState = {
  ...emptyCase(),
  journeyKey: "personal_po_box_rental",
  status: "submitted",
  reference: "261238057",
  pulsedAt: "2026-12-07T11:42:51.390Z",
  data: {
    branch: "NXN - Dubai Central Branch",
    duration: "1_YEAR",
    emirate: "DXB",
    package: "IN",
    add_agent: "yes",
    agent_full_name: "Old Representative",
    agent_email: "old@example.com",
    contact_name: "CUSTOMER",
    contact_email: "c@example.com",
    contact_phone: "0500000000",
    __authenticated_at: "2026-12-15T09:10:18.091Z",
    __verified_emirates_id: "784000000000000",
  } as CaseState["data"],
  documents: [{ key: "agent_eid_front", status: "accepted", fileName: "Emirates Id.pdf" } as CaseState["documents"][number]],
  hold: { reference: "262537018", amount: 2565, expiresAt: null, paidAt: null } as CaseState["hold"],
  gatewayPayment: { url: "https://pay/x", reference: "r1", orderNo: "261252228", amount: 2565, paidAt: null } as CaseState["gatewayPayment"],
};

// When it fires
ok("different journey after a submitted one → start over", previousJourneyFinished(old, "corporate_po_box_rental"));
ok("rental → renewal after the rental was ordered → start over", previousJourneyFinished(old, "personal_po_box_renewal"));
ok("same journey, unpaid (new payment link) → keep", !previousJourneyFinished(old, "personal_po_box_rental"));
const paid = { ...old, gatewayPayment: { ...old.gatewayPayment!, paidAt: "2026-12-15T10:00:00Z" } } as CaseState;
ok("same journey, paid an hour ago → start over", previousJourneyFinished(paid, "personal_po_box_rental", new Date("2026-12-15T11:00:00Z")));
ok("same journey, paid 5 minutes ago → keep (receipt still being written)", !previousJourneyFinished(paid, "personal_po_box_rental", new Date("2026-12-15T10:05:00Z")));
ok("same journey, EPGL payment.status paid → keep (documents follow payment)", !previousJourneyFinished({ ...old, journeyKey: "new_license", gatewayPayment: null, payment: { ...old.payment, status: "paid" } }, "new_license"));
ok("draft case switching journey → keep (mid-journey switch)", !previousJourneyFinished({ ...old, status: "draft", reference: null }, "corporate_po_box_rental"));
ok("no journey yet → keep", !previousJourneyFinished({ ...old, journeyKey: null }, "corporate_po_box_rental"));

// What the new case holds
const fresh = startOver(old);
const d = fresh.data as Record<string, unknown>;
ok("old branch gone", d.branch === undefined);
ok("old duration gone", d.duration === undefined);
ok("old representative gone", d.agent_full_name === undefined && d.agent_email === undefined);
ok("old documents gone", fresh.documents.length === 0);
ok("old hold gone", fresh.hold === null);
ok("old gateway payment gone", fresh.gatewayPayment === null);
ok("status back to draft, no reference", fresh.status === "draft" && fresh.reference === null);
ok("journey cleared (setJourney sets the new one)", fresh.journeyKey === null);
ok("sign-in kept", d.__authenticated_at === old.data.__authenticated_at && d.__verified_emirates_id === old.data.__verified_emirates_id);
ok("contact details kept", d.contact_email === "c@example.com" && d.contact_phone === "0500000000" && d.contact_name === "CUSTOMER");
ok("pulse not re-run", fresh.pulsedAt === old.pulsedAt);
ok("start marker set", typeof d[CASE_STARTED_KEY] === "string");
const carried = startOver({ ...old, data: { ...old.data, po_box_number: "72002", renewal_period: "1" } as CaseState["data"] }, ["po_box_number", "renewal_period"]);
ok("renewal switch keeps the box and period it was told", (carried.data as Record<string, unknown>).po_box_number === "72002" && (carried.data as Record<string, unknown>).renewal_period === "1");

// withMidTurnWrites must not bring the old order's facts back
const { withMidTurnWrites } = await import("../lib/conversation");
const row = { ...old, data: { ...old.data, application_id: "OLD-APP" } as CaseState["data"] };
ok("mid-turn restore skipped for a started-over case", (withMidTurnWrites(row, fresh).data as Record<string, unknown>).application_id === undefined);
ok("mid-turn restore still works otherwise", (withMidTurnWrites(row, { ...old, data: { ...old.data } }).data as Record<string, unknown>).application_id === "OLD-APP");

// Upload line renders (no bold nested in italics) and help messages reopen the card
const line = replaceCollected("```upload\nkey: agent_eid_front\n```", () => ({ label: "Representative Emirates ID (front)", fileName: "Emirates Id.pdf" }));
ok("already-uploaded line is not wrapped in italics", !line.startsWith("_") && line.includes("**Representative Emirates ID (front)**"));
ok("\"Can't find the attachment button or box\" counts as asking to upload", asksHowToUpload("Can't find the attachment button or box"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
