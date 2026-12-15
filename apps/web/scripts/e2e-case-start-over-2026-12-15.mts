/**
 * A new journey after a finished order starts from a clean case — against the
 * deployed STAGING site (never production).
 *
 * Each conversation signs in as the staging test persona, then the case is
 * seeded (staging DB) with a finished 1-year Dubai Central personal rental:
 * an old representative and their ID, a AED 2,565 hold and payment. That is
 * the shape prod conversation 91ea8352 had on 15 Dec. Then:
 *   A  a corporate rental is started  -> set_journey starts the case over
 *   B  a friend's renewal is started  -> the server's renewal switch starts it
 *      over, and nothing on the renewal says 2,565
 *
 *   DATABASE_URL=<staging> npx tsx scripts/e2e-case-start-over-2026-12-15.mts --host https://7xagents.7x-lab.com [--only A|B] [--verbose]
 */
import pg from "pg";
export {};
const arg = (n: string) => { const i = process.argv.indexOf(n); return i !== -1 ? process.argv[i + 1] : undefined; };
const HOST = (arg("--host") ?? "").replace(/\/$/, "");
const ONLY = arg("--only");
const VERBOSE = process.argv.includes("--verbose");
if (!HOST || /agent\.7x\.ae|emiratespost/.test(HOST)) throw new Error("--host <staging url> is required (never production)");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL (staging) is required");
const AGENT = "nxn-dialog";
const FRIEND_BOX = arg("--friend-box") ?? "2294";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
let pass = 0, fail = 0;
const check = (l: string, ok: boolean, got?: unknown) => {
  console.log(ok ? `    ok   ${l}` : `    FAIL ${l}${got === undefined ? "" : `\n         ${String(got).slice(0, 600)}`}`);
  ok ? pass++ : fail++;
};

function convo(start: string) {
  const cid = start;
  const say = async (userMessage: string, attempt = 0): Promise<string> => {
    try {
      const res = await fetch(`${HOST}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentSlug: AGENT, userMessage, conversationId: cid, locale: "en" }) });
      if (!res.ok || !res.body) throw new Error(`chat ${res.status}`);
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "", text = "";
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true }); let i: number;
        while ((i = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try { const ev = JSON.parse(line.slice(5).trim()); if (ev.type === "text" && typeof ev.delta === "string") text += ev.delta; } catch { /* keepalive */ }
          }
        }
      }
      if (VERBOSE) console.log(`\n> ${userMessage}\n${text}\n`);
      return text;
    } catch (e) {
      if (attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 10_000));
      return say(userMessage, attempt + 1);
    }
  };
  return { say, id: cid };
}

async function signInMock(): Promise<string | null> {
  const login = await fetch(`${HOST}/api/uaepass/login?agent=${AGENT}&mock=1`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(/,(?=[^ ]+=)/).map((c) => c.split(";")[0]!).filter((c) => /^uaepass_flow=/.test(c)).join("; ");
  const target = login.headers.get("location");
  if (!cookie || !target) return null;
  // The callback is addressed to the site's custom domain; keep to --host.
  const u = new URL(target, HOST);
  if (/7x-lab\.com$/.test(u.hostname)) { const h = new URL(HOST); u.protocol = h.protocol; u.host = h.host; }
  const cb = await fetch(u.toString(), { redirect: "manual", headers: { cookie } });
  return new URL(cb.headers.get("location") ?? "", HOST).searchParams.get("cid");
}

const caseOf = async (cid: string) =>
  (await pool.query(`select c.state from cases c join agents a on a.id=c.agent_id where c.conversation_id=$1 and a.slug=$2 order by c.updated_at desc limit 1`, [cid, AGENT])).rows[0]?.state as Record<string, any> | undefined;

/** The old, finished order — what 91ea8352 carried into 15 Dec. */
async function seedFinishedRental(cid: string) {
  const st = await caseOf(cid);
  if (!st) throw new Error("no case to seed");
  const next = {
    ...st,
    journeyKey: "personal_po_box_rental",
    status: "submitted",
    reference: "E2E-OLD-ORDER",
    currentStep: "payment",
    data: {
      ...(st.data ?? {}),
      branch: "NXN - Dubai Central Branch",
      emirate: "DXB",
      package: "IN",
      duration: "1_YEAR",
      add_agent: "yes",
      agent_full_name: "Old Representative E2E",
      agent_email: "old.rep.e2e@example.com",
      agent_emirates_id: "784-0000-0000000-0",
    },
    documents: [{ key: "agent_eid_front", status: "accepted", fileName: "Old Emirates Id.pdf" }],
    hold: { reference: "E2E-OLD-HOLD", amount: 2565, expiresAt: null, uniqueBoxId: "12315", bundleId: "IN", expiryDate: "2027-12-14T00:00:00+00:00", services: ["AGENT", "RENT"], paidAt: null, orderNo: "E2E-OLD", paymentUrl: "https://example.com/old" },
    gatewayPayment: { url: "https://example.com/old", reference: "e2e-old-ref", orderNo: "E2E-OLD", amount: 2565, paidAt: null },
  };
  await pool.query(`update cases set state=$2, updated_at=now() where conversation_id=$1 and agent_id=(select id from agents where slug=$3)`, [cid, next, AGENT]);
}

const staleGone = (st: Record<string, any> | undefined, label: string) => {
  const d = st?.data ?? {};
  check(`${label}: old branch and 1-year term gone`, d.branch !== "NXN - Dubai Central Branch" && d.duration !== "1_YEAR", JSON.stringify({ branch: d.branch, duration: d.duration }));
  check(`${label}: old representative gone`, d.agent_full_name !== "Old Representative E2E" && d.agent_email !== "old.rep.e2e@example.com", JSON.stringify({ n: d.agent_full_name, e: d.agent_email }));
  check(`${label}: old representative's ID gone`, !(st?.documents ?? []).some((x: any) => x.fileName === "Old Emirates Id.pdf"), JSON.stringify(st?.documents));
  check(`${label}: old hold and payment gone`, st?.hold?.reference !== "E2E-OLD-HOLD" && st?.gatewayPayment?.reference !== "e2e-old-ref", JSON.stringify({ h: st?.hold, g: st?.gatewayPayment }));
  check(`${label}: old reference gone`, st?.reference !== "E2E-OLD-ORDER", st?.reference);
  check(`${label}: still signed in`, Boolean(d.__authenticated_at), Object.keys(d).join(","));
  check(`${label}: start-over marker set`, typeof d.__case_started_at === "string", d.__case_started_at);
};

// ---- A ---------------------------------------------------------------------
if (!ONLY || ONLY === "A") {
  console.log(`\nA  Corporate rental after a finished personal rental (${HOST})`);
  const cid = await signInMock();
  check("signed in as the staging test persona", Boolean(cid));
  if (cid) {
    const c = convo(cid);
    await c.say("Hi");
    await seedFinishedRental(cid);
    let t = await c.say("I'd like to rent a new corporate PO Box for my company.");
    let st = await caseOf(cid);
    // The goal gate may ask once before set_journey proceeds.
    if (st?.journeyKey !== "corporate_po_box_rental") { t = await c.say("Yes, a new corporate PO Box."); st = await caseOf(cid); }
    check("journey is now the corporate rental", st?.journeyKey === "corporate_po_box_rental", st?.journeyKey);
    staleGone(st, "A");
    check("A: reply does not mention Dubai Central or the old representative", !/Dubai Central|Old Representative/i.test(t), t.slice(0, 400));
    console.log(`    (conversation ${cid})`);
  }
}

// ---- B ---------------------------------------------------------------------
if (!ONLY || ONLY === "B") {
  console.log(`\nB  A friend's renewal after a finished rental (${HOST})`);
  const cid = await signInMock();
  check("signed in as the staging test persona", Boolean(cid));
  if (cid) {
    const c = convo(cid);
    await c.say("Hi");
    await seedFinishedRental(cid);
    const all: string[] = [];
    let t = await c.say(`I want to renew my friend's PO Box ${FRIEND_BOX} in Dubai for 1 year.`);
    all.push(t);
    let switched = false;
    for (let i = 0; i < 6 && !switched; i++) {
      const btn = [...(/```buttons\n([\s\S]*?)```/.exec(t)?.[1] ?? "").matchAll(/^- (.+)$/gm)].map((m) => m[1]!.trim());
      const next = btn.find((b) => /family member/i.test(b)) ?? btn.find((b) => /yes|correct|continue|1 year/i.test(b)) ?? "A family member";
      t = await c.say(next);
      all.push(t);
      const st = await caseOf(cid);
      switched = /renewal/.test(st?.journeyKey ?? "");
    }
    const st = await caseOf(cid);
    check("journey is now a renewal", /renewal/.test(st?.journeyKey ?? ""), st?.journeyKey);
    staleGone(st, "B");
    const joined = all.join("\n");
    check("B: no 2,565 anywhere in the renewal", !/2,?565/.test(joined), (/.{0,200}2,?565.{0,100}/s.exec(joined) ?? [""])[0]);
    console.log(`    (conversation ${cid})`);
  }
}

await pool.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
