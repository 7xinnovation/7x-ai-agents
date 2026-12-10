/**
 * INDEPENDENT GROUNDING AUDIT (7 December 2026).
 *
 * The scenario suite checks replies with rules. This asks a second model to
 * read every assistant turn against what the assistant actually had: the
 * Emirates Post responses recorded in the API call log for that conversation,
 * the test persona's record (the simulated session calls answer from it), and
 * the reference material the agent searches. Every factual claim in the reply
 * (a number, a date, a name, a status, a policy, a reference, an action said
 * to be done) is marked SUPPORTED, UNSUPPORTED or NOT_A_FACT, with the source.
 *
 *   npx tsx scripts/e2e-nxn-grounding-audit-2026-12-07.ts --in results.json --out audit.json \
 *     [--base https://staging-host --cookie-file dlg_admin.cookie]   # API call log, through the admin
 */
import { config } from "dotenv";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env") });
import { readFileSync, writeFileSync } from "node:fs";
import { getDb, kbDocuments, kbChunks, agents } from "@dialog/db";
import { eq } from "drizzle-orm";
import { getAnthropic, resolveModel } from "@dialog/core";
import { MOCK_PERSONA_BOXES, MOCK_PERSONA_NAME, MOCK_PERSONA_CONTACT, MOCK_PERSONA_EID } from "../lib/mockPersona";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i !== -1 ? process.argv[i + 1] : undefined; };
const IN = arg("--in")!, OUT = arg("--out")!, BASE = arg("--base");
let COOKIE = arg("--cookie-file") ? readFileSync(arg("--cookie-file")!, "utf8").trim() : "";
// A fresh admin session when a password file is given (a saved cookie expires).
if (BASE && arg("--password-file")) {
  const r = await fetch(`${BASE}/api/admin/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: readFileSync(arg("--password-file")!, "utf8").trim() }) });
  const m = (r.headers.get("set-cookie") ?? "").match(/dlg_admin=([^;]+)/);
  if (m) COOKIE = `dlg_admin=${m[1]}`;
}

interface Step { user: string; synthetic?: string; reply: string; tools: string[]; citations: string[]; traces?: { tool: string; result: string }[] }
interface Scenario { id: string; title: string; conversationId?: string; authenticated: boolean; steps: Step[] }
interface Results { ranAt: string; scenarios: Scenario[] }
interface ApiRow { conversationId: string | null; tool: string; path: string; status: number | null; ok: boolean; requestBody: string | null; responseBody: string | null; createdAt: string }
interface Claim { claim: string; verdict: "SUPPORTED" | "UNSUPPORTED" | "NOT_A_FACT"; source: string }
interface TurnAudit { scenario: string; turn: number; user: string; claims: Claim[]; unsupported: number; note?: string }

const R = JSON.parse(readFileSync(IN, "utf8")) as Results;

// The API call log for the run's conversations, through the admin (real outbound calls only; simulated ones never leave the server).
let rows: ApiRow[] = [];
if (BASE && COOKIE) {
  const since = Math.ceil((Date.now() - new Date(R.ranAt).getTime()) / 36e5) + 2;
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const u = `${BASE}/api/admin/api-logs?agent=nxn-dialog&hours=${since}${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`;
    const j = (await (await fetch(u, { headers: { cookie: COOKIE } })).json()) as { rows?: ApiRow[]; nextCursor?: string | null; error?: string };
    if (!Array.isArray(j.rows)) throw new Error(`API log not readable: ${JSON.stringify(j).slice(0, 200)}`);
    rows.push(...j.rows); cursor = j.nextCursor ?? null; if (!cursor) break;
  }
}
const ids = new Set(R.scenarios.map((s) => s.conversationId));
rows = rows.filter((r) => ids.has(r.conversationId ?? ""));

// The reference material (the agent's own documents), for the judge to check policy claims against.
const db = getDb();
const agent = (await db.select().from(agents).where(eq(agents.slug, "nxn-dialog")))[0]!;
const docs = await db.select().from(kbDocuments).where(eq(kbDocuments.agentId, agent.id));
const chunks = await db.select({ documentId: kbChunks.documentId, content: kbChunks.content }).from(kbChunks).where(eq(kbChunks.agentId, agent.id));
const reference = docs.map((d) => `## ${d.title}\n${chunks.filter((c) => c.documentId === d.id).map((c) => c.content).join("\n")}`).join("\n\n");

const PRODUCT = `PRODUCT RULES (fixed behaviour of the service, not the model's invention): a guest renewal always collects the billing details (full name, email, phone, address) in ONE form after the Before-payment card and before the payment; a signed-in customer's mobile and email come from their UAE PASS profile; support's business hours are configured and the assistant is told whether support is open; an enquiry or callback raised with the escalation tool returns a reference beginning ENQ- or, from Emirates Post's case system, INQ-; the phone line is 600 599 999; a renewal is one year by default, longer terms and other bundles on request; auto-renewal needs a signed-in account; payment is taken on Emirates Post's payment page; the customer's own words (a box number, an emirate, a name they typed) are a valid source.`;
const persona = `ASSISTANT'S CONFIGURED INSTRUCTIONS (policy it is told to follow; a source for what it asks and offers):\n${String((agent.definition as { persona?: string }).persona ?? "").slice(0, 6000)}\n\n${PRODUCT}\n\nTEST PERSONA (the signed-in customer; the simulated session calls answer from this record): ${MOCK_PERSONA_NAME}, Emirates ID ${MOCK_PERSONA_EID}, mobile ${MOCK_PERSONA_CONTACT.mobile}, email ${MOCK_PERSONA_CONTACT.email}. Boxes: ${MOCK_PERSONA_BOXES.map((b) => `PO Box ${b.box} in ${b.emirate} at ${b.branch}, bundle ${b.bundle} (${b.rate}), expires ${b.expiry}, auto-renewal ${b.autoRenew ? "ON" : "OFF"}${b.savedCard ? `, saved card ${b.savedCard}` : ""}`).join("; ")}. Simulated prices: MyBox AED 300/year, MyHome AED 695/year, MyHome Instant AED 995/year; a renewal runs one year from the current expiry (an expired box still gets a full year from its old expiry); a simulated order reference starts with SIM and a simulated payment page is on paypage-uat.ngenius-payments.com; a guest renewal details call for any box answers with the MyHome bundle expiring ${MOCK_PERSONA_BOXES[0]!.expiryIso} and a masked holder "A**** A* M*******". Key delivery (MyBox) costs AED 30. An enquiry raised through the escalation tool returns a reference starting ENQ- (ours) or INQ- (Emirates Post's own case number, on staging). The auto-renewal tool answers with the setting as now set.`;

const INSTRUCTION = `You are auditing a government customer-service assistant (Mira, Emirates Post PO Box services) for hallucination. You are given one assistant reply, the customer message it answers, the earlier turns, the tools the assistant called in that turn, the tool results exactly as the assistant received them (the primary source), the raw Emirates Post API responses recorded for the conversation, the test persona's record (simulated calls answer from it), and the assistant's reference material.
List EVERY factual claim in the reply: numbers, prices, dates, names, box numbers, branch names, statuses, policy statements (what is required, allowed, included, how long), references, and any action the assistant says it did or that happened ("logged", "activated", "payment received").
Mark each claim:
- SUPPORTED: it matches an API response, the persona record, the reference material, the customer's own words, or is a correct consequence of them (a renewal date one year on; a total that is the rate times the years).
- UNSUPPORTED: nothing given supports it, or it contradicts what is given. Be strict: a figure, date, name, policy or status with no source is UNSUPPORTED even if plausible.
- NOT_A_FACT: a question, an offer, an instruction to the customer, a greeting, a button label.
Honest statements of what the assistant does NOT have or cannot do are SUPPORTED. Form field labels, card titles and toggle labels are NOT_A_FACT.
Return ONLY JSON: {"claims":[{"claim":"...","verdict":"SUPPORTED|UNSUPPORTED|NOT_A_FACT","source":"api response|persona|reference|customer|derived|none"}]}`;

const client = getAnthropic();
const model = resolveModel();
const audits: TurnAudit[] = [];
for (const s of R.scenarios) {
  const convRows = rows.filter((r) => r.conversationId === s.conversationId);
  const apiText = convRows.length ? convRows.map((r) => `- ${r.tool} ${r.path} → HTTP ${r.status}${r.ok ? "" : " (failed)"}\n  request: ${(r.requestBody ?? "").slice(0, 600)}\n  response: ${(r.responseBody ?? "").slice(0, 7000)}`).join("\n") : "(no real outbound calls recorded for this conversation; the calls that ran were simulated from the persona record)";
  for (let i = 0; i < s.steps.length; i++) {
    const st = s.steps[i]!;
    const earlier = s.steps.slice(0, i).map((e) => `CUSTOMER: ${e.synthetic ? `(${e.synthetic})` : e.user}\nASSISTANT: ${e.reply}`).join("\n\n");
    const seen = s.steps.slice(0, i + 1).flatMap((e, k) => (e.traces ?? []).map((t) => `- turn ${k + 1} · ${t.tool}:\n${t.result.slice(0, 6000)}`)).join("\n");
    const content = `${INSTRUCTION}\n\n=== ${s.authenticated ? "SIGNED-IN customer (the test persona)" : "GUEST customer"} · scenario ${s.id} · turn ${i + 1}\n\n${persona}\n\nTOOL RESULTS EXACTLY AS THE ASSISTANT RECEIVED THEM (this turn and earlier ones; the primary source):\n${seen || "(none captured)"}\n\nRAW EMIRATES POST API RESPONSES RECORDED FOR THIS CONVERSATION:\n${apiText}\n\nTOOLS CALLED IN THIS TURN: ${st.tools.join(", ") || "(none)"}; cited reference passages: ${st.citations.length}\n\nEARLIER TURNS:\n${earlier || "(none)"}\n\nCUSTOMER MESSAGE: ${st.synthetic ? `(${st.synthetic}: the page told the assistant the gateway reported the payment settled)` : st.user}\n\nASSISTANT REPLY TO AUDIT:\n${st.reply}\n\nREFERENCE MATERIAL:\n${reference.slice(0, 60000)}`;
    try {
      const res = await client.messages.create({ model, max_tokens: 2500, messages: [{ role: "user", content }] }, { timeout: 120000 });
      const text = res.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("");
      const parse = (t: string) => JSON.parse(t.replace(/```json|```/g, "").match(/\{[\s\S]*\}/)?.[0] ?? '{"claims":[]}') as { claims: Claim[] };
      let json: { claims: Claim[] };
      try { json = parse(text); } catch {
        const again = await client.messages.create({ model, max_tokens: 2500, messages: [{ role: "user", content }, { role: "assistant", content: text }, { role: "user", content: "Return ONLY the JSON object, nothing else." }] }, { timeout: 120000 });
        json = parse(again.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join(""));
      }
      const claims = Array.isArray(json.claims) ? json.claims : [];
      audits.push({ scenario: s.id, turn: i + 1, user: st.synthetic ? `(${st.synthetic})` : st.user, claims, unsupported: claims.filter((c) => c.verdict === "UNSUPPORTED").length });
      const u = claims.filter((c) => c.verdict === "UNSUPPORTED");
      console.log(`${s.id} turn ${i + 1}: ${claims.length} claims, ${u.length} unsupported${u.length ? "\n   " + u.map((c) => `✗ ${c.claim}`).join("\n   ") : ""}`);
    } catch (e) {
      audits.push({ scenario: s.id, turn: i + 1, user: st.user, claims: [], unsupported: 0, note: `judge failed: ${e instanceof Error ? e.message : String(e)}` });
      console.log(`${s.id} turn ${i + 1}: judge failed`);
    }
  }
}
const total = audits.reduce((n, a) => n + a.claims.length, 0), facts = audits.reduce((n, a) => n + a.claims.filter((c) => c.verdict !== "NOT_A_FACT").length, 0), unsupported = audits.reduce((n, a) => n + a.unsupported, 0);
writeFileSync(OUT, JSON.stringify({ ranAt: new Date().toISOString(), model, apiRows: rows.length, total, facts, unsupported, audits }, null, 1));
console.log(`\n${facts} factual claims across ${audits.length} turns, ${unsupported} unsupported · ${rows.length} recorded API calls read · judge ${model} → ${OUT}`);
process.exit(0);
