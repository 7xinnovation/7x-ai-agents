/**
 * LIVE PROBE: does Mira keep standard written Arabic when the customer writes
 * dialect? Drives the real /api/chat as the signed-in mock persona (UAEPASS_MOCK=1)
 * through the two turns of the 6 December 2026 incident, N times, and fails on
 * any dialect form or interjection in a reply (lib/arabicRegister notStandard).
 *
 *   npx tsx scripts/probe-arabic-register-2026-12-06.ts [N=4] [turn-2 locale=ar]
 *   BASE=http://localhost:3000 by default.
 */
import { notStandard } from "../lib/arabicRegister";

const BASE = process.env.BASE ?? "http://localhost:3000";
const N = Number(process.argv[2] ?? 4);
const loc2 = (process.argv[3] ?? "ar") as "ar" | "en";
const MOCK = "uaepass-mock-001";

async function turn(body: Record<string, unknown>): Promise<{ text: string; conversationId?: string; status: number }> {
  const res = await fetch(`${BASE}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const raw = await res.text();
  let text = "", conversationId: string | undefined;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const ev = JSON.parse(line.slice(5).trim()) as { type: string; delta?: string; conversationId?: string; message?: string };
      if (ev.type === "session") conversationId = ev.conversationId;
      if (ev.type === "text") text += ev.delta ?? "";
      if (ev.type === "error") text += ` [ERROR ${ev.message}]`;
    } catch { /* keep-alive or partial line */ }
  }
  return { text, conversationId, status: res.status };
}

const runs = await Promise.all(Array.from({ length: N }, async () => {
  const t1 = await turn({ agentSlug: "nxn-dialog", userMessage: "هلا ميرا، هلا ميرا، بدي أجدد صندوق البريد.", locale: "en", authenticated: true, userRef: MOCK });
  const t2 = await turn({ agentSlug: "nxn-dialog", userMessage: "50500، دبي.", locale: loc2, authenticated: true, userRef: MOCK, conversationId: t1.conversationId });
  return { t1, t2 };
}));
let bad = 0;
runs.forEach(({ t1, t2 }, i) => {
  const s1 = notStandard(t1.text), s2 = notStandard(t2.text);
  if (s1.length || s2.length) bad++;
  console.log(`\n#${i + 1} [${t1.status}/${t2.status}]`);
  console.log(`  T1 ${s1.length ? "NOT STANDARD " + s1.join(" ") : "ok"}: ${t1.text.replace(/\n+/g, " ⏎ ").slice(0, 240)}`);
  console.log(`  T2 ${s2.length ? "NOT STANDARD " + s2.join(" ") : "ok"}: ${t2.text.replace(/\n+/g, " ⏎ ").slice(0, 240)}`);
});
console.log(`\n${N - bad} of ${N} conversations in standard Arabic (turn-2 locale ${loc2})`);
process.exit(bad ? 1 : 0);
