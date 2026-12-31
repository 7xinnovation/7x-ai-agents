/**
 * UAE PAY ALONE on the Mira-facing sandbox (31 December 2026).
 *
 * The Mira programme asked, ahead of certification, to "remove card payment
 * option and make the default payment selection UAEPay so we can achieve an
 * agentic experience". The configuration is the card switched off on the
 * agent's paymentMethods; this checks that every place that used to render or
 * fall back to the card honours it. Pure: no server, no database, no model.
 *
 * From apps/web:  npx tsx scripts/test-uaepay-only-2026-12-31.ts
 */
import { readFileSync } from "node:fs";
import { AgentDefinition } from "@dialog/config";
import { sandboxDefinition, uaePayOnlyText, LEAD_BLOCK, LEAD_MARK } from "./create-sandbox-agent-2026-10-14";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, detail?: unknown) => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${n}`);
  if (!ok && detail !== undefined) console.log("       ", typeof detail === "string" ? detail.slice(0, 400) : JSON.stringify(detail).slice(0, 400));
};
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
const integrations = readFileSync(new URL("../lib/integrations.ts", import.meta.url), "utf8");
const persona = readFileSync(new URL("../lib/mockPersona.ts", import.meta.url), "utf8");

console.log("The configuration: the card switched off, UAE PAY via the backend");
const shape = (AgentDefinition as any).shape?.paymentMethods;
const parsed = shape?.parse?.([
  { key: "uaepay", label: { en: "Pay with UAE PAY" }, via: "backend", default: true, renewals: true },
  { key: "gateway", label: { en: "Pay with Card" }, enabled: false },
]);
check("the schema keeps the card in the list, switched off", Array.isArray(parsed) && parsed[1]?.enabled === false && parsed[0]?.via === "backend");

console.log("\nThe chat route");
check("uaePayOnly is derived from the methods: UAE PAY on via the backend, everything else off", /function uaePayOnly\(def: AgentDefinition\): boolean \{\s*return noqodiViaBackend\(def\) && def\.paymentMethods\.every\(\(m\) => m\.key === "uaepay" \|\| m\.enabled === false\);/.test(route));
check("UAE PAY leads wherever it is the only way to pay", /return noqodiViaBackend\(def\) && \(uaePayOnly\(def\) \|\| def\.paymentMethods\.some/.test(route));
check("the confirm line is UAE PAY alone, never two buttons", /if \(uaePayOnly\(def\)\) return uae;/.test(route));
check("the directives never say 'both buttons' on a one-button card", /function payChoiceNote\(def: AgentDefinition, oneTap: boolean\)/.test(route) && !/\(the real total in both buttons\) ` :/.test(route) && !/\(with the real total in both buttons — the tap IS their choice of how to pay, so never ask it as a question\) ` :/.test(route));
check("a signed-in renewal confirm is UAE PAY whatever words the client sent", /const withNoqodi = viaBackend && \(uaePayOnly\(def\) \|\| CONFIRMED_WITH_NOQODI/.test(route));
check("a signed-in rental confirm is UAE PAY whatever words the client sent", /const uae = uaePayOnly\(def\) \|\| \/\(\?:with uae pay/.test(route));
check("the renewal's fixed steps record uaepay", /method: viaBackendPay && confirmed \? \(uaePayOnly\(agent\.definition\) \|\| CONFIRMED_WITH_NOQODI/.test(route));
check("every save opens UAE PAY, recorded or not", /\(uaePayOnly\(agent\.definition\) \|\| String\(liveState\.data\.payment_method \?\? ""\)\.trim\(\)\.toLowerCase\(\) === "uaepay"\)/.test(route));
check("no 'choose first' refusal where there is nothing to choose", /session\.authenticated && noqodiViaBackend\(agent\.definition\) && !uaePayOnly\(agent\.definition\)\s*\? \(\) => noqodiDefault/.test(route));
check("the tool runner is told", /uaePayOnly: uaePayOnly\(agent\.definition\),/.test(route));
check("a confirm that still names the card is rewritten to the UAE PAY button before the turn runs", /if \(uaePayOnly\(agent\.definition\) && CONFIRMED_WITH_CARD\.test\(body\.userMessage\)\) \{\s*body\.userMessage = body\.userMessage\.replace\(\/with card/.test(route));
check("a customer who asks for the card is answered and carried on with UAE PAY in the same reply", /carry on with UAE PAY in the SAME reply/.test(route));
check("every renewal turn is told UAE PAY alone and that a guest must sign in", /UAE PAY IS THE ONLY WAY TO PAY ON THIS AGENT \(the card is switched off\)/.test(route) && /A GUEST cannot pay here, because UAE PAY needs a sign-in/.test(route));
check("the guest one-tap and 'yes that's me' paths send a guest to sign in instead of a card button", (route.match(/needs them to sign in with UAE PASS first, after which the renewal continues from this point/g) ?? []).length >= 2);

console.log("\nThe tool runner and the sandbox simulation");
check("a guest's UAE PAY save is refused without offering the card", /opts\.uaePayOnly\s*\? "UAE PAY NEEDS A SIGN-IN[^"]*Do NOT offer the card/.test(integrations));
check("the simulation is told", /uaePayOnly: Boolean\(opts\.uaePayOnly\),/.test(integrations));
check("a UAE Pay page that cannot be opened is reported without offering the card", /ctx\.uaePayOnly\s*\? `UAE PAY COULD NOT BE STARTED[^`]*do NOT offer the card\.`/.test(persona));

console.log("\nThe sandbox agent's definition");
const uat = { provider: "uaepay", settings: { baseUrl: "https://uat-api.uaepay.ae", merchantCode: "MR123093", returnUrl: "https://7xagents.7x-lab.com/api/payments/return" }, secretRefs: ["UAEPAY_CLIENT_ID", "UAEPAY_CLIENT_SECRET"] };
const source = {
  slug: "nxn-dialog",
  tenantSlug: "nxn",
  activeEnvironment: "production",
  integrations: { payment: { provider: "ngenius", settings: { x: 1 }, secretRefs: ["A"] }, paymentGateways: { uaepay: uat } },
  paymentMethods: [
    { key: "gateway", label: { en: "Pay with Card", ar: "x" }, enabled: true },
    { key: "uaepay", label: { en: "Pay with UAE PAY", ar: "y" }, enabled: true, via: "backend", renewals: false },
  ],
  journeys: [
    {
      key: "personal_po_box_renewal",
      fields: [{ key: "payment_method", type: "enum", options: [{ value: "gateway", label: { en: "Card" } }, { value: "uaepay", label: { en: "UAE PAY" } }] }],
      guidance: "Signed in: `confirm: Pay AED <total> with Card | Pay AED <total> with UAE PAY` (Arabic `confirm: ادفع AED <total> بالبطاقة | ادفع AED <total> عبر UAE PAY`). Guest: `confirm: Pay AED <total> with Card` alone (Arabic `confirm: ادفع AED <total> بالبطاقة`).",
      submission: { apiFlow: { system: "Emirates Post", detailsTool: "d", pricingTool: "p", saveTool: "s", confirmTool: "c" } },
    },
  ],
};
const sbx = sandboxDefinition(source, "po-box-sandbox");
check("UAE PAY is the only method switched on; the card is listed and off", sbx.paymentMethods.filter((m: any) => m.enabled !== false).map((m: any) => m.key).join() === "uaepay" && sbx.paymentMethods.some((m: any) => m.key === "gateway" && m.enabled === false));
check("UAE PAY is on for renewals in the sandbox even where the source keeps it off", sbx.paymentMethods[0].renewals === true && sbx.paymentMethods[0].default === true);
check("the payment_method field offers UAE PAY alone", sbx.journeys[0].fields[0].options.length === 1 && sbx.journeys[0].fields[0].options[0].value === "uaepay");
const body = sbx.journeys[0].guidance.replace(LEAD_BLOCK, "");
check("no card button survives in the guidance, in either language", !/with Card|بالبطاقة/.test(body), body);
check("the two-button lines became one button, the guest's card button became UAE PAY", (body.match(/confirm: Pay AED <total> with UAE PAY`/g) ?? []).length === 2 && (body.match(/confirm: ادفع AED <total> عبر UAE PAY`/g) ?? []).length === 2, body);
check("the lead block says UAE PAY alone, once, at the top", sbx.journeys[0].guidance.startsWith(LEAD_MARK) && /ONLY WAY TO PAY ON THIS AGENT; the card is switched off/.test(sbx.journeys[0].guidance) && sbx.journeys[0].guidance.split(LEAD_MARK).length === 2);
const twice = sandboxDefinition(sbx, "po-box-sandbox");
check("re-syncing an already-synced definition is a fixed point", JSON.stringify(twice.journeys) === JSON.stringify(sbx.journeys) && JSON.stringify(twice.paymentMethods) === JSON.stringify(sbx.paymentMethods));
check("uaePayOnlyText leaves text without buttons alone", uaePayOnlyText("no buttons here") === "no buttons here");

console.log("\nThe system prompt builder (packages/core)");
const prompt = readFileSync(new URL("../../../packages/core/src/ai/prompt.ts", import.meta.url), "utf8");
check("renderApiFlow takes the UAE PAY-alone flag", /function renderApiFlow\([\s\S]*?noqodiViaBackend = false, uaePayOnly = false\): string/.test(prompt));
check("the flow says UAE PAY is the only way to pay, one confirm button, no card, before the two-button text", /if \(f\.confirmTool && noqodiViaBackend && uaePayOnly\)[\s\S]*?UAE PAY IS THE ONLY WAY TO PAY on this agent[\s\S]*?ONE confirm button[\s\S]*?else if \(f\.confirmTool && noqodiViaBackend\)/.test(prompt));
check("the flow sends a guest to sign in", /so a guest cannot pay here: a guest gets the summary and one sentence that they need to sign in with UAE PASS to pay/.test(prompt));
check("the flag is derived at the call site from the methods: UAE PAY on via the backend, everything else off", /\(agent\.paymentMethods \?\? \[\]\)\.some\(\(m\) => m\.key === "uaepay" && m\.enabled !== false && m\.via === "backend"\) && \(agent\.paymentMethods \?\? \[\]\)\.every\(\(m\) => m\.key === "uaepay" \|\| m\.enabled === false\)/.test(prompt));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
