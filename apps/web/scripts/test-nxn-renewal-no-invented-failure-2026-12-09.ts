/**
 * Production, 9 December 2026, PO Box 533: the guest renewal was never saved,
 * Mira said "unable to submit due to a system issue" and raised INQ-01315463.
 * Nothing had been sent to Emirates Post.
 *
 *  - an escalation blaming a system failure is refused while no order was tried
 *  - …and goes through once a save was actually sent (any outcome)
 *  - …and when the customer asked for a person themselves
 *  - the route sets the renewal journey, stamps PoBoxAIBot over the model's "Web",
 *    and refuses a second unpaid save for the same amount (source checks)
 *
 * Run from apps/web:  npx tsx scripts/test-nxn-renewal-no-invented-failure-2026-12-09.ts
 */
import { readFileSync } from "node:fs";
import { emptyCase } from "@dialog/config";
import { dispatchTool } from "../../../packages/core/src/ai/tools";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; console.log(`  ok   ${n}`); }
  else { fail++; console.log(`  FAIL ${n}${got === undefined ? "" : ` — ${JSON.stringify(got).slice(0, 300)}`}`); }
};

const created: string[] = [];
const crm = { createCallback: async (_c: unknown, req: { reason: string }) => { created.push(req.reason); return { reference: `INQ-0131546${created.length}` }; } };
const agent = { name: "Mira", integrations: { crm: { adapter: "mock" } }, journeys: [], fields: [] } as never;
const base = { ...emptyCase(), journeyKey: "personal_po_box_renewal" } as Parameters<typeof dispatchTool>[2]["state"];
const call = (reason: string, userMessage: string, orderAttempted: boolean) =>
  dispatchTool("request_escalation", { name: "shemeer", phone: "0567067392", email: "s@example.com", reason }, {
    agent, state: base, adapters: { crm } as never, authenticated: false, locale: "en", agentId: "a", caseId: "c", userMessage,
    orderAttempted: () => orderAttempted,
  } as never);

const REASON = "Customer unable to submit the PO Box renewal due to a system issue.";

console.log("\nThe 9 December conversation");
const r1 = await call(REASON, "Yes, use those details", false);
check("no case is raised for a failure that never happened", created.length === 0 && r1.isError === true, r1.result);
check("...and Mira is told to send the save instead", /call its save tool now/.test(r1.result), r1.result);

const r2 = await call(REASON, "Yes, use those details", true);
check("after a save was really sent, the escalation goes through", created.length === 1 && !r2.isError, r2.result);

const r3 = await call("Customer wants a callback about the renewal", "I want to speak to someone", false);
check("a customer asking for a person is never blocked", created.length === 2 && !r3.isError, r3.result);

const r4 = await dispatchTool("request_escalation", { name: "x", phone: "0500000000", email: "x@example.com", reason: REASON }, {
  agent, state: { ...base, journeyKey: "manage_po_box" }, adapters: { crm } as never, authenticated: false, locale: "en", agentId: "a", caseId: "c", userMessage: "ok", orderAttempted: () => false,
} as never);
check("other journeys are untouched", created.length === 3 && !r4.isError, r4.result);

console.log("\nThe route and the integration layer");
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
const integ = readFileSync(new URL("../lib/integrations.ts", import.meta.url), "utf8");
check("the server sets the renewal journey once the renewal has begun", /renewal_journey_set_by_server/.test(route) && /corporate_po_box_renewal" : "personal_po_box_renewal"/.test(route));
check("the escalation guard is given the save evidence", /orderAttempted: \(\) => orderSavedBefore \|\| apiTools\.saveAttempted\(\)/.test(route));
check("a source the model wrote is replaced with PoBoxAIBot", /if \(body\[field\] !== REQUEST_SOURCE\)/.test(integ));
check("Rental/Save is stamped although our stored schema omits the field", /SAVES\.test\(toolName\) \? "requestSource" : null/.test(integ));
check("a second unpaid save for the same amount is not sent", /ALREADY SAVED — NOTHING WAS SENT/.test(integ));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
