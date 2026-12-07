/**
 * EPGL 1.0 new licence, signed in as the staging test persona, with the 7X
 * test pack (one owner on the licence), driven to submission — staging only.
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
const PACK = "/Users/emrekarayalcin/Documents/7x-proj-tech/agents/EPGL-2.0-test-pack-2026-10-22/documents";
const FILES: Record<string, string> = {
  trade_license: "01-trade-licence.pdf",
  moa: "02-memorandum-of-association.pdf",
  partner_1_passport: "03-partner1-passport.pdf",
  partner_1_emirates_id: "04-partner1-emirates-id.pdf",
  emirates_id: "04-partner1-emirates-id.pdf",
  owner_emirates_id: "04-partner1-emirates-id.pdf",
};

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
  fd.append("file", new Blob([new Uint8Array(readFileSync(`${PACK}/${name}`))], { type: "application/pdf" }), name);
  const json = (await (await fetch(`${HOST}/api/upload`, { method: "POST", body: fd })).json().catch(() => ({}))) as { rejected?: boolean; reason?: string; batch?: { placed?: string | null; why?: string | null } };
  if (json.batch && !json.batch.placed) return `NOT PLACED (${json.batch.why ?? "?"})`;
  return json.rejected ? `REJECTED: ${json.reason}` : "uploaded";
}

console.log(`\n${HOST} · epgl-dialog · new licence, one owner, to submission\n`);
let t = await say("New Postal Activity License");
let activitiesSeen = "";
let moaAsked = false;
let docsBeforeSubmit = true;
const uploaded = new Set<string>();
const BATCH = process.argv.includes("--batch");
let modeOffered = false;
let batchDone = false;
for (let turn = 0; turn < 30 && !paymentOpened; turn++) {
  const ups = [...t.matchAll(/```upload\n([\s\S]*?)```/g)].map((m) => /key:\s*(\S+)/.exec(m[1] ?? "")?.[1] ?? "").filter(Boolean);
  if (ups.includes("moa") || /memorandum of association/i.test(t)) moaAsked = true;
  if (BATCH && /Upload all at once/.test(t) && /One at a time/.test(t) && !batchDone) {
    modeOffered = true;
    t = await say("Upload all at once");
    continue;
  }
  if (BATCH && ups.includes("batch") && !batchDone) {
    batchDone = true;
    // One owner: the MOA is not part of this application, so it is not sent.
    const files = [...new Set(Object.entries(FILES).filter(([k]) => k !== "moa").map(([, f]) => f))];
    const results = await Promise.all(files.map(async (f) => [f, await upload("batch", f)] as const));
    for (const [f, r] of results) {
      console.log(`    · batch ${f}: ${r}`);
      // Only what the batch actually placed counts as in; the rest is sent again if Mira asks for it.
      if (r === "uploaded") for (const [k, v] of Object.entries(FILES)) if (v === f) uploaded.add(k);
    }
    t = await say("document_uploaded");
    continue;
  }
  const want = ups.find((k) => FILES[k] && !uploaded.has(k) && k !== "moa");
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
    docsBeforeSubmit = ["partner_1_passport", "partner_1_emirates_id"].every((k) => uploaded.has(k));
  }
  const pick =
    buttons.find((b) => /confirm & submit|submit as new|submit/i.test(b)) ??
    buttons.find((b) => /yes|correct|continue|card/i.test(b)) ??
    buttons.find((b) => !/callback|change|different/i.test(b));
  if (pick) { t = await say(pick); continue; }
  if (/phone|mobile|contact number/i.test(t)) { t = await say("0501234567"); continue; }
  if (/email/i.test(t) && /\?/.test(t)) { t = await say("Yes, that email is right."); continue; }
  t = await say(/\?/.test(t) ? "Yes, that's correct. Please continue." : "Please continue.");
}

console.log("\nresults");
if (BATCH) {
  check("'Upload all at once' was offered", modeOffered);
  check("the batch control was shown and used", batchDone);
}
check("FB-2509  the MOA was never asked of a one-owner company", !moaAsked);
check("FB-2507  activities as the checkbox list of three", /style:\s*checkbox/.test(activitiesSeen) && (activitiesSeen.match(/^- /gm) ?? []).length === 3, activitiesSeen || "(never asked as toggles)");
check("FB-2499  both partner documents in before submission", docsBeforeSubmit, [...uploaded].join(", "));
check("FB-2506  submitted (region accepted)", submissions >= 1);
check("exactly one submission", submissions === 1, submissions);
check("reached the payment card", paymentOpened);
check("no 'refused' in any reply", !all.some((x) => /refused|rolled back|could not be submitted/i.test(x)), all.find((x) => /refused|rolled back|could not be submitted/i.test(x)));
console.log(`\nconversation ${cid}\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
