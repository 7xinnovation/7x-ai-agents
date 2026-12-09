/**
 * The three bugs Emirates Post reported on 7 December, driven against a
 * deployed STAGING site (never production).
 *
 *  1  English after Arabic: the reply is English and the page is told so.
 *  2  A friend's renewal inside a signed-in rental: the renewal card carries
 *     neither the rental's box nor its total, and Mira does not send the
 *     friend away to sign in.
 *  3  The transcribe route rejects a transcript stuck on one word, and passes
 *     an ordinary sentence. Audio is made by the site's own speak route.
 *
 *   npx tsx scripts/e2e-ep-three-bugs-2026-12-09.ts --host https://7xagents.7x-lab.com [--only 1|2|3] [--verbose]
 */
import { messageLocale } from "../lib/replyLocale";
export {};
const arg = (n: string) => { const i = process.argv.indexOf(n); return i !== -1 ? process.argv[i + 1] : undefined; };
const HOST = (arg("--host") ?? "").replace(/\/$/, "");
const ONLY = arg("--only");
const VERBOSE = process.argv.includes("--verbose");
if (!HOST || /agent\.7x\.ae|emiratespost/.test(HOST)) throw new Error("--host <staging url> is required (never production)");
const AGENT = "nxn-dialog";
const FRIEND_BOX = arg("--friend-box") ?? "2294"; // a rented box on Emirates Post's staging system
const FRIEND_EMIRATE = arg("--friend-emirate") ?? "DXB";

let pass = 0, fail = 0;
const check = (l: string, ok: boolean, got?: unknown) => {
  console.log(ok ? `    ok   ${l}` : `    FAIL ${l}${got === undefined ? "" : `\n         ${String(got).slice(0, 500)}`}`);
  ok ? pass++ : fail++;
};

interface Turn { text: string; events: Record<string, unknown>[] }
function convo(start?: string) {
  let cid = start;
  let locale: "en" | "ar" = "en";
  const say = async (userMessage: string, attempt = 0): Promise<Turn> => {
    try {
      const res = await fetch(`${HOST}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentSlug: AGENT, userMessage, conversationId: cid, locale }) });
      if (!res.ok || !res.body) throw new Error(`chat ${res.status}`);
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "", text = "";
      const events: Record<string, unknown>[] = [];
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true }); let i: number;
        while ((i = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try {
              const ev = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
              events.push(ev);
              if (ev.type === "text" && typeof ev.delta === "string") text += ev.delta;
              // The page follows the locale event, as the widget does.
              if (ev.type === "locale" && (ev.locale === "en" || ev.locale === "ar")) locale = ev.locale;
              if (typeof ev.conversationId === "string") cid = ev.conversationId;
            } catch { /* keepalive */ }
          }
        }
      }
      if (VERBOSE) console.log(`\n> [${locale}] ${userMessage}\n${text}\n`);
      return { text, events };
    } catch (e) {
      if (attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 10_000));
      return say(userMessage, attempt + 1);
    }
  };
  return { say, id: () => cid, locale: () => locale };
}

async function signInMock(): Promise<string | null> {
  const login = await fetch(`${HOST}/api/uaepass/login?agent=${AGENT}&mock=1`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(/,(?=[^ ]+=)/).map((c) => c.split(";")[0]!).filter((c) => /^uaepass_flow=/.test(c)).join("; ");
  const target = login.headers.get("location");
  if (!cookie || !target) return null;
  const cb = await fetch(new URL(target, HOST).toString(), { redirect: "manual", headers: { cookie } });
  return new URL(cb.headers.get("location") ?? "", HOST).searchParams.get("cid");
}

const prose = (t: string) => t.replace(/```[\s\S]*?```/g, " ");
const buttons = (t: string) => [...(/```buttons\n([\s\S]*?)```/.exec(t)?.[1] ?? "").matchAll(/^- (.+)$/gm)].map((m) => m[1]!.trim());
const cardTitles = (t: string) => [...(/```cards\n([\s\S]*?)```/.exec(t)?.[1] ?? "").matchAll(/title:\s*(.+)$/gm)].map((m) => m[1]!.trim());

// ---- 1 ---------------------------------------------------------------------
if (!ONLY || ONLY === "1") {
  console.log(`\n1  English after Arabic (${HOST})`);
  const c = convo();
  await c.say("I would like to rent a PO Box in Dubai.");
  const ar = await c.say("هل أريد صندوق بريد شخصي في فرع لمدة سنة واحدة؟ لا أريد إضافة مندوب.");
  check("the Arabic message moves the page to Arabic", c.locale() === "ar", c.locale());
  check("…and is answered in Arabic", messageLocale(prose(ar.text)) === "ar", prose(ar.text).slice(0, 200));
  const en = await c.say("I would like to rent a MyBox at a branch in Dubai for one year. I don't want to add an agent and you can choose the box number for me.");
  check("the English message moves the page back to English", en.events.some((e) => e.type === "locale" && e.locale === "en"), JSON.stringify(en.events.filter((e) => e.type === "locale")));
  check("the reply is in English (what the page shows is what the voice reads)", messageLocale(prose(en.text)) === "en" && !/[؀-ۿ]{3,}/.test(prose(en.text)), prose(en.text).slice(0, 300));
  const titles = cardTitles(en.text);
  check("…cards included", titles.every((t) => !/[؀-ۿ]/.test(t)), titles.join(" | "));
  console.log(`    conversation ${c.id()}`);
}

// ---- 2 ---------------------------------------------------------------------
if (!ONLY || ONLY === "2") {
  console.log("\n2  A friend's renewal inside a signed-in rental");
  const cid = await signInMock();
  check("signed in as the staging test persona", Boolean(cid));
  const c = convo(cid ?? undefined);
  const sayT = async (m: string) => (await c.say(m)).text;
  let t = await sayT("I want to rent a new personal PO Box in Abu Dhabi, MyBox, for one year. No representative, I'll collect the key from the branch.");
  let rentalBox = "";
  let held = false;
  for (let i = 0; i < 12 && !held; i++) {
    const titles = cardTitles(t);
    const btn = buttons(t);
    if (/```pay|```toggles/.test(t) && /PO Box[^\n]*?(\d{3,6})/.test(t)) {
      rentalBox = rentalBox || (/PO Box:\s*(\d{3,6})/.exec(t)?.[1] ?? "");
      if (/```pay/.test(t)) { held = true; break; }
    }
    // The rental's summary is the state the 7 December leak came from. The
    // hold itself cannot be made on staging with the mock sign-in (Emirates
    // Post answers Rental/Select 401 without a real session), so stop here.
    if (/```toggles/.test(t)) { rentalBox = rentalBox || (/PO Box:\s*(\d{3,6})/.exec(t)?.[1] ?? ""); held = true; break; }
    if (titles.length && titles.every((x) => /^\d{3,6}$/.test(x))) { rentalBox = titles[0]!; t = await sayT(titles[0]!); continue; }
    // Emirates Post's staging lists no MyBox branch in Dubai (9 Dec), so the rental is in Abu Dhabi.
    if (titles.length && titles.some((x) => /office|branch|complex|centre|center/i.test(x))) { t = await sayT(titles.find((x) => /office|branch|complex|centre|center/i.test(x))!); continue; }
    if (titles.some((x) => /^MyBox$/i.test(x))) { t = await sayT("MyBox"); continue; }
    if (titles.some((x) => /^1 year$/i.test(x))) { t = await sayT(titles.find((x) => /^1 year$/i.test(x))!); continue; }
    if (titles.some((x) => /no representative/i.test(x))) { t = await sayT(titles.find((x) => /no representative/i.test(x))!); continue; }
    if (titles.some((x) => /collect/i.test(x))) { t = await sayT(titles.find((x) => /collect/i.test(x))!); continue; }
    const pick = btn.find((b) => /correct|yes|continue|personal|abu dhabi|accept/i.test(b));
    t = await sayT(pick ?? "Yes, continue.");
  }
  check("the rental reached its summary with a box chosen", held && Boolean(rentalBox), t.slice(0, 300));
  console.log(`    rental box ${rentalBox || "(unknown)"}`);
  const r = await c.say(`I want to renew for 1 year my friend's PO Box ${FRIEND_EMIRATE} ${FRIEND_BOX}`);
  let rt = r.text;
  // Walk the renewal a step or two if Mira asks something first (duration, upgrade).
  for (let i = 0; i < 5 && !/```summary/.test(rt); i++) {
    const titles = cardTitles(rt);
    const pick = buttons(rt).find((b) => /^someone else$/i.test(b)) ?? titles.find((x) => /^1 year$/i.test(x)) ?? titles.find((x) => /stay/i.test(x)) ?? buttons(rt).find((b) => /continue|yes|renew/i.test(b));
    rt = (await c.say(pick ?? "1 year, please continue.")).text;
  }
  const summary = /```summary[\s\S]*?```/.exec(rt)?.[0] ?? "";
  check("a renewal summary for the friend's box is shown", new RegExp(FRIEND_BOX).test(summary), rt.slice(0, 400));
  check("…without the rental's box number", !rentalBox || !new RegExp(`\\b${rentalBox}\\b`).test(summary), summary);
  check("…without the registration fee", !/registration/i.test(summary), summary);
  const total = /total:\s*AED\s*([\d,.]+)/i.exec(summary)?.[1];
  check("…and its total is a renewal price, not the rental's", !total || !/^370/.test(total), summary);
  check("Mira does not send the friend away to sign in", !/(friend|holder|they) (would|will) (normally )?need to sign in|must sign in|linked to the box holder's identity|only (process|renew)[^.]*(belong to you|your own)|not able to renew a box registered to someone else/i.test(prose(rt)), prose(rt).slice(0, 300));
  check("the renewal goes on (not only a callback)", /```toggles|```cards|```buttons|```pay|```form/.test(rt) && !(buttons(rt).length && buttons(rt).every((b) => /callback|cancel/i.test(b))), rt.slice(-400));
  // One more turn: the case should now be on the renewal journey.
  const who = buttons(rt).find((b) => /^someone else|friend/i.test(b));
  if (who) {
    const next = await c.say(who);
    check("answering 'Someone else' keeps the renewal going", !/must sign in|belong to you/i.test(prose(next.text)) && /```|\?/.test(next.text), next.text.slice(0, 300));
    const st = next.events.find((e) => e.type === "done")?.state as { journeyKey?: string } | undefined;
    check("the case is now on the renewal journey", /renewal/.test(st?.journeyKey ?? ""), st?.journeyKey);
  }
  console.log(`    conversation ${c.id()}`);
}

// ---- 3 ---------------------------------------------------------------------
if (!ONLY || ONLY === "3") {
  console.log("\n3  The transcriber");
  const wav = (pcm: Uint8Array, rate = 24000) => {
    const h = Buffer.alloc(44);
    h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
    h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, Buffer.from(pcm)]);
  };
  const speak = async (text: string, locale: "en" | "ar") => {
    const r = await fetch(`${HOST}/api/nxn/voice/speak`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, locale }) });
    return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
  };
  const hear = async (audio: Buffer, lang: "en" | "ar") => {
    const r = await fetch(`${HOST}/api/nxn/voice/transcribe?lang=${lang}`, { method: "POST", headers: { "Content-Type": "audio/wav" }, body: new Uint8Array(audio) });
    return { status: r.status, engine: r.headers.get("X-Transcribe-Engine"), json: (await r.json().catch(() => ({}))) as { text?: string; rejected?: string } };
  };
  const loopText = `أنا بحاجة إلى صندوق ${"صندوق ".repeat(14)}في دبي`;
  const loopPcm = await speak(loopText, "ar");
  check("the speak route made the looping audio", Boolean(loopPcm?.length), loopPcm?.length);
  if (loopPcm) {
    const h = await hear(wav(loopPcm), "ar");
    console.log(`         heard (${h.engine}): ${JSON.stringify(h.json).slice(0, 200)}`);
    check("a transcript stuck on one word is rejected as repetition", h.json.rejected === "repetition" && !h.json.text, JSON.stringify(h.json));
  }
  const okPcm = await speak("I need to renew my PO Box in Dubai please.", "en");
  if (okPcm) {
    const h = await hear(wav(okPcm), "en");
    console.log(`         heard (${h.engine}): ${JSON.stringify(h.json).slice(0, 200)}`);
    check("an ordinary sentence still comes through", /renew/i.test(h.json.text ?? "") && !h.json.rejected, JSON.stringify(h.json));
  }
  const page = await (await fetch(`${HOST}/embed/${AGENT}`)).text();
  const chunks = [...page.matchAll(/src="(\/_next\/static\/chunks\/[^"]+\.js)"/g)].map((m) => m[1]!);
  let found = false;
  for (const ch of chunks) { const js = await (await fetch(`${HOST}${ch}`)).text(); if (/Tap the mic to speak/.test(js)) { found = true; break; } }
  check("the deployed page carries the one-request-per-tap voice", found, `${chunks.length} chunks searched`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
