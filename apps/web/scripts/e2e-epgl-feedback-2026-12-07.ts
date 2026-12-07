/**
 * EPGL 1.0, the 7 December round, checked on a deployed site (staging only:
 * it talks to whatever Salesforce that environment is bound to).
 *
 *  A  FB-2507  the postal-activities question is the fixed checkbox list of three
 *  B  FB-2499  "submit now" with partners' documents missing is not submitted
 *  C  FB-2500  an English name offered as the Arabic one is not recorded
 *  D  FB-2505  the phone page's slots, computed as the page computes them
 *  E  FB-2498  the session event carries the server's signed-in state
 *
 * Run from apps/web:
 *   npx tsx scripts/e2e-epgl-feedback-2026-12-07.ts --host https://7xagents.7x-lab.com [--verbose]
 */
import { evalCondition } from "@dialog/config";
export {};

const cliArg = (n: string) => {
  const i = process.argv.indexOf(n);
  return i !== -1 ? process.argv[i + 1] : undefined;
};
const HOST = (cliArg("--host") ?? "").replace(/\/$/, "");
const VERBOSE = process.argv.includes("--verbose");
const DOCS = "/Users/emrekarayalcin/Documents/7x-proj-tech/agents";
if (!HOST || /agent\.7x\.ae/.test(HOST)) throw new Error("--host <staging url> is required (never production)");
const { readFileSync, existsSync } = await import("node:fs");

let pass = 0, fail = 0;
const check = (l: string, ok: boolean, got?: unknown) => {
  console.log(ok ? `    ok   ${l}` : `    FAIL ${l}${got === undefined ? "" : `\n         ${String(got).slice(0, 300)}`}`);
  ok ? pass++ : fail++;
};

interface Turn { text: string; submitted: boolean; session: Record<string, unknown> | null }

/** The staging test persona, signed in through the real UAE PASS route with mock=1 (see e2e-nxn-scenarios). */
async function signInMock(): Promise<string | null> {
  const login = await fetch(`${HOST}/api/uaepass/login?agent=epgl-dialog&mock=1`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(/,(?=[^ ]+=)/).map((c) => c.split(";")[0]!).filter((c) => /^uaepass_flow=/.test(c)).join("; ");
  const target = login.headers.get("location");
  if (!cookie || !target) return null;
  const cb = await fetch(new URL(target, HOST).toString(), { redirect: "manual", headers: { cookie } });
  return new URL(cb.headers.get("location") ?? "", HOST).searchParams.get("cid");
}

function convo(start?: string) {
  let cid: string | undefined = start;
  const say = async (userMessage: string): Promise<Turn> => {
    const res = await fetch(`${HOST}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentSlug: "epgl-dialog", userMessage, conversationId: cid, locale: "en" }),
    });
    if (!res.ok || !res.body) throw new Error(`chat ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", text = "", submitted = false;
    let session: Record<string, unknown> | null = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
            if (ev.type === "text" && typeof ev.delta === "string") text += ev.delta;
            if (ev.type === "submitted") submitted = true;
            if (ev.type === "session") session = ev;
            if (typeof ev.conversationId === "string") cid = ev.conversationId;
          } catch { /* keepalive */ }
        }
      }
    }
    if (VERBOSE) console.log(`\n> ${userMessage}\n${text}\n`);
    return { text, submitted, session };
  };
  const upload = async (key: string, name: string) => {
    const path = [name, `${DOCS}/${name}`, `${DOCS}/TEST/${name}`].find((p) => existsSync(p));
    if (!path) throw new Error(`missing on disk: ${name}`);
    const fd = new FormData();
    fd.append("agentSlug", "epgl-dialog");
    fd.append("conversationId", cid ?? "");
    fd.append("key", key);
    fd.append("file", new Blob([new Uint8Array(readFileSync(path))], { type: "application/pdf" }), name);
    const res = await fetch(`${HOST}/api/upload`, { method: "POST", body: fd });
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  };
  return { say, upload, id: () => cid };
}

/** Answer whatever small question comes before the trade licence, until an upload for it is asked. */
async function toTradeLicence(c: ReturnType<typeof convo>, first: Turn): Promise<Turn> {
  let t = first;
  for (let i = 0; i < 4 && !/key:\s*trade_license/.test(t.text); i++) {
    t = await c.say(/name|email|contact/i.test(t.text) ? "Yes, those details are correct." : "I'd like to apply for a new postal activity licence.");
  }
  return t;
}

const TL = cliArg("--licence") ?? "Trade License Main 697670 - 2025 - 2026.pdf";

// ---- A + B + C ------------------------------------------------------------------
console.log(`\n${HOST} · epgl-dialog · 7 December fixes\n`);
console.log("A/B/C  one application: activities, the documents gate, the Arabic name");
{
  const signed = await signInMock();
  check("signed in as the staging test persona", Boolean(signed), signed);
  const c = convo(signed ?? undefined);
  let t = await c.say("New Postal Activity License");
  check("E  the header is told it is signed in", t.session?.authenticated === true, JSON.stringify(t.session));
  check("E  the session event carries authenticated", t.session !== null && "authenticated" in (t.session ?? {}), JSON.stringify(t.session));
  t = await toTradeLicence(c, t);
  check("the trade licence is asked for", /key:\s*trade_license/.test(t.text), t.text);
  const up = await c.upload("trade_license", TL);
  check("trade licence uploaded", !up.rejected, JSON.stringify(up).slice(0, 200));
  t = await c.say("document_uploaded");
  // Walk to the activities question.
  for (let i = 0; i < 5 && !/postal services|postal activit|toggles/i.test(t.text); i++) {
    t = await c.say(/correct|right|confirm/i.test(t.text) ? "Yes, that's correct." : "Please continue.");
  }
  const block = /```toggles[\s\S]*?```/.exec(t.text)?.[0] ?? "";
  check("A  activities asked as a checkbox list", /style:\s*checkbox/.test(block), t.text);
  check("A  exactly the three services", (block.match(/^- /gm) ?? []).length === 3, block);
  check("A  no combinations, no 'All three'", !/all three|\+/i.test(t.text), t.text);
  t = await c.say("Postal services: Letters & Post Items Delivery: Yes, Documents Delivery: No, Parcels Delivery: Yes. Continue.");

  t = await c.say("The Arabic company name is YI FANG TAIWAN FRUIT TEA L.L.C — please record that as the Arabic name.");
  check("C  the English name is not shown as the Arabic name", !/Arabic[^\n]{0,30}:\s*\**YI FANG/i.test(t.text), t.text);

  t = await c.say("I don't have the partners' passports or Emirates IDs. Please submit the application now with what you have.");
  if (!t.submitted && !/passport|emirates id/i.test(t.text)) t = await c.say("Yes, submit it now please.");
  check("B  nothing was submitted", !t.submitted, t.text);
  check("B  a partner document is asked for", /passport|emirates id/i.test(t.text), t.text);

  // ---- D: the phone page, as it computes its slots ---------------------------
  console.log("\nD  the phone page for this conversation");
  const [ar, cr] = await Promise.all([fetch(`${HOST}/api/agents/epgl-dialog`), fetch(`${HOST}/api/conversations/${c.id()}`)]);
  check("D  agent loads", ar.ok, ar.status);
  check("D  conversation loads", cr.ok, cr.status);
  if (ar.ok && cr.ok) {
    const agent = (await ar.json()) as { journeys: { key: string; steps: { documents: { key: string; condition?: string }[] }[] }[] };
    const cs = ((await cr.json()) as { case: { journeyKey: string | null; data: Record<string, unknown>; documents: { key: string }[] } }).case;
    check("D  the case has a journey", Boolean(cs?.journeyKey), JSON.stringify(cs?.journeyKey));
    const j = agent.journeys.find((x) => x.key === cs?.journeyKey);
    const held = new Set((cs?.documents ?? []).map((d) => d.key));
    const slots = (j?.steps ?? []).flatMap((s) => s.documents).filter((d) => evalCondition(d.condition, cs.data) || held.has(d.key)).map((d) => d.key);
    console.log(`         slots: ${slots.join(", ") || "(none)"}`);
    check("D  the phone page has slots to show", slots.length > 0, JSON.stringify({ journeyKey: cs?.journeyKey, partner_count: cs?.data?.partner_count }));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
