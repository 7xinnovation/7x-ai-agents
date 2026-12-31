/** UAE PAY switched off for renewals alone (13 December 2026): route checks. */
import { readFileSync } from "node:fs";
import { AgentDefinition } from "@dialog/config";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}`); };
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
const prompt = readFileSync(new URL("../../../packages/core/src/ai/prompt.ts", import.meta.url), "utf8");
const shape = (AgentDefinition as any).shape?.paymentMethods;
check("the method takes renewals: false", JSON.stringify(shape?.parse?.([{ key: "uaepay", label: { en: "UAE PAY" }, via: "backend", renewals: false }]) ?? []).includes('"renewals":false'));
check("the renewal cards drop the UAE PAY button", /const viaBackend = !offOnThisRenewal && noqodiViaBackend\(def\)/.test(route) && /const noqodi = !offOnThisRenewal/.test(route));
// The off-renewals gate comes FIRST, ahead of the UAE PAY-alone short cut (31 December).
check("a renewal save goes out on the card gateway", /!\(uaePayOffRenewals\(agent\.definition\) && isRenewalJourney\(liveState\.journeyKey\)\) &&\s*(?:\/\/[^\n]*\n\s*)?\(uaePayOnly\(agent\.definition\) \|\| String\(liveState\.data\.payment_method/.test(route));
check("the renewal's fixed steps never record uaepay", /const viaBackendPay = noqodiViaBackend\(agent\.definition\) && !uaePayOffRenewals\(agent\.definition\)/.test(route));
check("every renewal turn is told card only", /UAE PAY IS NOT AVAILABLE FOR PO BOX RENEWALS AT THE MOMENT/.test(route) && /EXCEPT ON RENEWALS/.test(route));
check("the renewal journey's payment steps leave out the two buttons", /m\.renewals === false && \/renewal\/i\.test\(journey\.key\)/.test(prompt));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
