/**
 * EP master, reported 14 Dec: a question at the root (before PO Box or
 * licensing is picked) got "Which service do you need?". The root now answers
 * from BOTH delegates' knowledge bases, then offers the services.
 *
 * Unit checks always run. With --live it searches the real KBs of the
 * database in DATABASE_URL and asks the model (read-only).
 */
import { config } from "dotenv";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env"), override: false });

const { worthSearching, rootClosing, answerAtRoot, rootAnswerSystem } = await import("../lib/masterAgent");

let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "\n      " + extra : ""}`); };

const master = {
  name: "Emirates Post", slug: "ep-master",
  delegates: [
    { slug: "nxn-dialog", label: { en: "PO Boxes", ar: "صناديق البريد" } },
    { slug: "epgl-dialog", label: { en: "Postal licences", ar: "التراخيص البريدية" } },
  ],
} as never;

ok("greeting is not searched", !worthSearching("Hello"));
ok("'how are you' is not searched", !worthSearching("hi how are you"));
ok("a real question is searched", worthSearching("How much does a PO Box cost?"));
ok("an Arabic question is searched", worthSearching("كم سعر صندوق البريد؟"));
ok("a two-word question with ? is searched", worthSearching("Licence fees?"));
const close = rootClosing(master, "en");
ok("closing offers both services as buttons", /```buttons\n- PO Boxes\n- Postal licences\n```/.test(close));
ok("Arabic closing in Arabic", rootClosing(master, "ar").includes("صناديق البريد"));
ok("system forbids mentioning sources", /never mention passages, a knowledge base/.test(rootAnswerSystem(master, "en", { a: "b" })));
ok("no passages → no answer (falls back to which-service)", (await answerAtRoot(master, "q?", "en", [], {}, "x")) === null);

if (process.argv.includes("--live")) {
  const { ensureAdapters } = await import("../lib/registry");
  const { resolveAdapters, adapterContext, resolveModel } = await import("@dialog/core");
  const { getAgentBySlug } = await import("../lib/agents");
  ensureAdapters();
  const loaded = { "nxn-dialog": await getAgentBySlug("nxn-dialog"), "epgl-dialog": await getAgentBySlug("epgl-dialog") };
  const labels = { "nxn-dialog": "PO Boxes", "epgl-dialog": "Postal licences" };
  const ask = async (q: string, locale: "en" | "ar" = "en") => {
    const passages: { delegate: string; content: string }[] = [];
    for (const [slug, a] of Object.entries(loaded)) {
      if (!a) continue;
      const kb = resolveAdapters(a.definition).knowledge;
      const hits = kb ? await kb.search(adapterContext(a.definition, a.definition.integrations.knowledge), { agentId: a.id, query: q, locale, limit: 4 }) : [];
      for (const h of hits) passages.push({ delegate: slug, content: h.content });
    }
    const ans = await answerAtRoot(master, q, locale, passages, labels, resolveModel());
    return { from: [...new Set(passages.map((p) => p.delegate))], ans };
  };
  for (const [q, loc, expectFrom] of [
    ["What documents do I need to rent a PO Box?", "en", "nxn-dialog"],
    ["Do I need a licence to run a courier company?", "en", "epgl-dialog"],
    ["كم رسوم ترخيص البريد السريع؟", "ar", "epgl-dialog"],
    ["What are the working hours?", "en", null],
  ] as const) {
    const r = await ask(q, loc);
    console.log(`\nQ: ${q}\n   KB hits from: ${r.from.join(", ") || "none"}\n   A: ${(r.ans ?? "(no answer → which-service reply)").replace(/\n/g, "\n      ")}`);
    if (expectFrom) ok(`  answered with ${expectFrom} passages`, Boolean(r.ans) && r.from.includes(expectFrom));
    if (r.ans) ok("  no sources / KB mentioned", !/source|knowledge base|passage|§/i.test(r.ans));
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
