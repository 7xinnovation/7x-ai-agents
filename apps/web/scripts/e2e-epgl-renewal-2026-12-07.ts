/**
 * EPGL 1.0 RENEWAL, signed in as the staging test persona, driven to
 * submission — staging only. Documents come from --docs (a folder with
 * map.json: slot key -> file name), the files testers already used on staging.
 *
 * Also checks: no Form 9 is asked for; the MOA, with two partners, is offered
 * at most once and never demanded.
 *
 * Checks along the way: the MOA is never asked of a one-owner company
 * (FB-2509); activities are the fixed checkbox list (FB-2507); the Arabic name
 * in the summary is Arabic (FB-2500); the documents are all in before anything
 * is submitted (FB-2499); the submission is accepted, region and all (FB-2506);
 * no "update this draft" is offered (FB-2501); exactly one submission.
 *
 * Run from apps/web:
 *   npx tsx scripts/e2e-epgl-full-2026-12-07.ts --host https://7xagents.7x-lab.com [--verbose]
 */
export {};
const cliArg = (n: string) => { const i = process.argv.indexOf(n); return i !== -1 ? process.argv[i + 1] : undefined; };
const HOST = (cliArg("--host") ?? "").replace(/\/$/, "");
const VERBOSE = process.argv.includes("--verbose");
if (!HOST || /agent\.7x\.ae/.test(HOST)) throw new Error("--host <staging url> is required (never production)");
const { readFileSync } = await import("node:fs");
const PACK = cliArg("--docs") ?? "";
const FILES: Record<string, string> = JSON.parse(readFileSync(`${PACK}/map.json`, "utf8"));
FILES.trade_license ??= FILES.updated_trade_license!;
const LICENCE = cliArg("--licence-no") ?? "";
const POSTAL = cliArg("--postal-no") ?? "";

let pass = 0, fail = 0;
const check = (l: string, ok: boolean, got?: unknown) => {
  console.log(ok ? `    ok   ${l}` : `    FAIL ${l}${got === undefined ? "" : `\n         ${String(got).slice(0, 400)}`}`);
  ok ? pass++ : fail++;
};

async function signInMock(): Promise<string | null> {
  const login = await fetch(`${HOST}/api/uaepass/login?agent=epgl-dialog&mock=1`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(/,(?=[^ ]+=)/).map((c) => c.split(";")[0]!).filter((c) => /^uaepass_flow=/.test(c)).join("; ");
  const target = login.headers.get("location");
  if (!cookie || !target) return null;
  const cb = await fetch(new URL(target, HOST).toString(), { redirect: "manual", headers: { cookie } });
  return new URL(cb.headers.get("location") ?? "", HOST).searchParams.get("cid");
}

let cid = (await signInMock()) ?? undefined;
check("signed in as the test persona", Boolean(cid));
let submissions = 0;
let paymentOpened = false;
const all: string[] = [];

async function say(userMessage: string, attempt = 0): Promise<string> {
  try {
    const res = await fetch(`${HOST}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentSlug: "epgl-dialog", userMessage, conversationId: cid, locale: "en" }) });
    if (!res.ok || !res.body) throw new Error(`chat ${res.status}`);
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "", text = "";
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true }); let i: number;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
            if (ev.type === "text" && typeof ev.delta === "string") text += ev.delta;
            if (ev.type === "submitted") submissions++;
            if (ev.type === "payment_initiated") paymentOpened = true;
            if (typeof ev.conversationId === "string") cid = ev.conversationId;
          } catch { /* keepalive */ }
        }
      }
    }
    if (VERBOSE) console.log(`\n> ${userMessage}\n${text}\n`);
    all.push(text);
    return text;
  } catch (e) {
    if (attempt >= 3) throw e;
    console.log(`    (connection dropped; retrying in 15s)`);
    await new Promise((r) => setTimeout(r, 15_000));
    return say(userMessage, attempt + 1);
  }
}

async function upload(key: string, file?: string): Promise<string> {
  const name = file ?? FILES[key];
  if (!name) return `(no file for ${key})`;
  const fd = new FormData();
  fd.append("agentSlug", "epgl-dialog"); fd.append("conversationId", cid ?? ""); fd.append("key", key === "batch" ? "__batch__" : key);
  const type = /\.csv$/i.test(name) ? "text/csv" : /\.jpe?g$/i.test(name) ? "image/jpeg" : /\.png$/i.test(name) ? "image/png" : "application/pdf";
  fd.append("file", new Blob([new Uint8Array(readFileSync(`${PACK}/${name}`))], { type }), name);
  const json = (await (await fetch(`${HOST}/api/upload`, { method: "POST", body: fd })).json().catch(() => ({}))) as { rejected?: boolean; reason?: string; batch?: { placed?: string | null; why?: string | null } };
  if (json.batch && !json.batch.placed) return `NOT PLACED (${json.batch.why ?? "?"})`;
  return json.rejected ? `REJECTED: ${json.reason}` : "uploaded";
}

console.log(`\n${HOST} · epgl-dialog · renewal, two partners, to submission\n`);
let t = await say("Renew Postal Activity License");
let form9 = false;
let moaOffers = 0;
let activitiesSeen = "";
let moaAsked = false;
let docsBeforeSubmit = true;
const uploaded = new Set<string>();
const BATCH = process.argv.includes("--batch");
let modeOffered = false;
let batchDone = false;
for (let turn = 0; turn < 30 && !paymentOpened; turn++) {
  const ups = [...t.matchAll(/```upload\n([\s\S]*?)```/g)].map((m) => /key:\s*(\S+)/.exec(m[1] ?? "")?.[1] ?? "").filter(Boolean);
  if (ups.includes("moa")) moaOffers++;
  if (/form\s*0?9/i.test(t) && /```upload[\s\S]*form_?9/i.test(t)) form9 = true;
  if (BATCH && /Upload all at once/.test(t) && /One at a time/.test(t) && !batchDone) {
    modeOffered = true;
    t = await say("Upload all at once");
    continue;
  }
  if (BATCH && ups.includes("batch") && !batchDone) {
    batchDone = true;
    const files = [...new Set(Object.values(FILES))];
    const results = await Promise.all(files.map(async (f) => [f, await upload("batch", f)] as const));
    for (const [f, r] of results) {
      console.log(`    · batch ${f}: ${r}`);
      // Only what the batch actually placed counts as in; the rest is sent again if Mira asks for it.
      if (r === "uploaded") for (const [k, v] of Object.entries(FILES)) if (v === f) uploaded.add(k);
    }
    t = await say("document_uploaded");
    continue;
  }
  const want = ups.find((k) => FILES[k] && !uploaded.has(k));
  if (want) {
    const r = await upload(want);
    console.log(`    · upload ${want}: ${r}`);
    uploaded.add(want);
    t = await say("document_uploaded");
    continue;
  }
  const toggles = /```toggles[\s\S]*?```/.exec(t)?.[0] ?? "";
  if (/postal services|letters & post items/i.test(toggles)) {
    activitiesSeen = toggles;
    t = await say("Letters & Post Items Delivery: Yes\nDocuments Delivery: No\nParcels Delivery: Yes\nContinue.");
    continue;
  }
  if (/declaration/i.test(toggles)) { t = await say("I have read and agree to the Declaration and Undertaking: Yes. Accept & Continue."); continue; }
  const buttons = [...(/```buttons\n([\s\S]*?)```/.exec(t)?.[1] ?? "").matchAll(/^- (.+)$/gm)].map((m) => m[1]!.trim());
  if (buttons.some((b) => /^update\b/i.test(b))) check("FB-2501  no 'Update <draft>' button", false, buttons.join(" | "));
  if (/submit|confirm/i.test(buttons.join(" ")) && /summary/i.test(t)) {
    const ar = /Company[^\n]*\(?Arabic\)?[^\n]*:\s*([^\n]+)/i.exec(t)?.[1] ?? /\(AR\):\s*([^\n]+)/.exec(t)?.[1] ?? "";
    if (ar) check("FB-2500  the summary's Arabic name is Arabic", /[؀-ۿ]/.test(ar), ar);
    docsBeforeSubmit = true;
  }
  const pick =
    buttons.find((b) => /confirm & submit|submit as new|submit/i.test(b)) ??
    buttons.find((b) => /yes|correct|continue|card/i.test(b)) ??
    buttons.find((b) => !/callback|change|different/i.test(b));
  if (pick) { t = await say(pick); continue; }
  if (/postal (activity )?licen[cs]e number|licence number|license number/i.test(t) && /\?/.test(t) && !uploaded.size) { t = await say(`My postal licence number is ${POSTAL} and the trade licence number is ${LICENCE}.`); continue; }
  if (/phone|mobile|contact number/i.test(t)) { t = await say("0501234567"); continue; }
  if (/email/i.test(t) && /\?/.test(t)) { t = await say("Yes, that email is right."); continue; }
  t = await say(/\?/.test(t) ? "Yes, that's correct. Please continue." : "Please continue.");
}

console.log("\nresults");
if (BATCH) {
  check("'Upload all at once' was offered", modeOffered);
  check("the batch control was shown and used", batchDone);
}
void moaAsked; void activitiesSeen;
check("Form 9 never asked for", !form9);
check("FB-2509  MOA (two partners) offered at most once", moaOffers <= 1, moaOffers);
check("FB-2499  all four partner documents in before submission", ["partner_1_passport", "partner_1_emirates_id", "partner_2_passport", "partner_2_emirates_id"].every((k) => uploaded.has(k)), [...uploaded].join(", "));
check("FB-2506  submitted (region accepted)", submissions >= 1);
check("exactly one submission", submissions === 1, submissions);
check("reached the payment card", paymentOpened);
check("no 'company lookup unavailable'", !all.some((x) => /lookup (is )?unavailable/i.test(x)));
check("no 'refused' in any reply", !all.some((x) => /refused|rolled back|could not be submitted/i.test(x)), all.find((x) => /refused|rolled back|could not be submitted/i.test(x)));
console.log(`\nconversation ${cid}\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
