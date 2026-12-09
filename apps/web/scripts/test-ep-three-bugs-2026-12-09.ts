/**
 * Emirates Post, three bugs reported from production on 7 December 2026.
 *
 *  1  English voice session read aloud in Arabic: the turn now runs in the
 *     language the customer just wrote in, not the one the page was in.
 *  2  A friend's renewal inside a rental: the rental's box (2862) and total
 *     (AED 370) were stamped onto the renewal card; anyone may renew a box;
 *     the held box beats the one the case remembers; Rental/Save's language.
 *  3  Voice picked up the room after a request: one request per tap, and a
 *     transcript stuck on one word is asked again, never sent.
 *
 * Run from apps/web:  npx tsx scripts/test-ep-three-bugs-2026-12-09.ts
 */
import { readFileSync } from "node:fs";
import { summaryFeeGuard, isRentalCard } from "../lib/summaryFee";
import { looping } from "../lib/transcribeGate";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; console.log(`  ok   ${n}`); }
  else { fail++; console.log(`  FAIL ${n}${got === undefined ? "" : ` — ${JSON.stringify(got).slice(0, 400)}`}`); }
};
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

console.log("\n1  The reply language");
const route = src("../app/api/chat/route.ts");
check("the turn takes the language the message is written in", /const wrote = messageLocale\(body\.userMessage\);\s*if \(wrote && wrote !== body\.locale\) body\.locale = wrote;/.test(route));
check("the page is still told when the customer switched", /if \(spoken && spoken !== pageLocale\) send\(\{ type: "locale"/.test(route));
check("a single other-language reply above is called out", /historyLocale\(session\.history\) \?\? historyLocale\(session\.history, 1\)/.test(route));

console.log("\n2  A friend's renewal inside a rental");
const run = (text: string) => {
  const g = summaryFeeGuard(() => 70, () => 370, () => true, () => ({ boxNumber: "2862", branch: "NXN - Dubai Central Branch" }), "en");
  return g.push(text) + g.flush();
};
const renewal = "```summary\ntitle: Renewal summary — PO Box 72002, Dubai\n- Box holder: S****\n- Bundle: MyBox\n- Current expiry: 29-06-2026\n- New expiry: 29-06-2027\n- Branch: NXN - Al Jumeirah Branch\n- Renewal (1 year): AED 300.00\ntotal: AED 300.00\n```";
const out = run(renewal);
check("the renewal card is left as written", out === renewal, out);
check("…no rental box on it", !/2862/.test(out));
check("…and its total stays AED 300", /total: AED 300\.00/.test(out));
const contact = "```summary\ntitle: Your contact details\n- Mobile: 0529498309\n- Email: m@example.com\n```";
check("the contact card gets no box, branch or fee", run(contact) === contact, run(contact));
const rep = "```summary\ntitle: Representative details\n- Full name: M K\n- ID expiry: 08-04-2028\n```";
check("the representative card gets no box", run(rep) === rep, run(rep));
const rental = "```summary\ntitle: What you will pay\n- Box rental (1 year): AED 300.00\ntotal: AED 300.00\n```";
const r = run(rental);
check("the rental card still gets its box, branch, fee and real total", /PO Box: 2862/.test(r) && /Branch: NXN - Dubai Central/.test(r) && /registration fee: AED 70\.00/.test(r) && /total: AED 370\.00/.test(r), r);
check("an Arabic renewal card is recognised", !isRentalCard("```summary\ntitle: ملخص التجديد\n- الرسوم: 300\n```"));
check("cards use the held box before the remembered one", /boxNumber: heldBoxNumber\(\) \?\? str\(liveState\.data\.box_number\) \?\? null/.test(route) && !/getLastHold\(\)\?\.uniqueBoxId \?\?\s*null,/.test(route));
check("a new hold becomes the case's box number", /const heldNum = heldNow && heldNow\.reference !== finalState\.hold\?\.reference \? heldBoxNumber\(\) : null;/.test(route));
const integ = src("../lib/integrations.ts");
check("anyone may renew a box, friend included", /ANYONE MAY RENEW THIS BOX/.test(integ) && /NEVER tell the customer the holder must do it themselves/.test(integ));
check("a renewal asked for mid-rental is its own request, and anyone may make it", /A RENEWAL ASKED FOR IN THE MIDDLE OF SOMETHING ELSE/.test(route) && /NEVER say only the holder can renew or that you can only renew their own boxes/.test(route));
check("a renewal summary shown during a rental moves the case to the renewal journey", /const fromRental = \/rental\/i\.test\(session\.state\.journeyKey \?\? ""\) && renewalJustShown;/.test(route));
check("Rental/Save's language is always English or Arabic", /\.toLowerCase\(\)\.startsWith\("ar"\) \? "Arabic" : "English";\s*if \(was !== lang\)/.test(integ));

console.log("\n3  Voice");
const loop = "البتعة، البتعة. أي ميرا؟ أنا بحاجة إلى مكتب PO صندوق، صندوق صندوق دبي، أختار لي أول صندوق، صندوق صندوق، صندوق صندوق، صندوق صندوق، صندوق صندوق، صندوق صندوق صندوق، صندوق صندوق، صندوق صندوق صندوق، ومك، وسرعة";
check("the 7 December transcript is caught", looping(loop));
check("five of one word in a row is caught", looping("I need the the the the the box please"));
for (const ok of ["I need to renew my PO Box in Dubai please", "أريد تجديد صندوق البريد رقم 450070 في دبي", "Yes, use those details", "صندوق بريد شخصي في دبي لمدة سنة", "1 year", "no no no"]) {
  check(`ordinary speech passes: "${ok}"`, !looping(ok));
}
const tr = src("../app/api/nxn/voice/transcribe/route.ts");
check("both engines refuse a looping transcript", (tr.match(/if \(looping\(/g) ?? []).length === 2);
const hook = src("../app/embed/[agent]/useVoiceChat.ts");
check("nothing is recorded while parked", /if \(!activeRef\.current \|\| parkedRef\.current \|\|/.test(hook));
check("a sent request parks the mic", /if \(text\) \{ setHint\(""\); park\(true\); sendRef\.current\(text\); \}/.test(hook));
check("a reply starting parks the mic (typed requests too)", /flushedRef\.current = false;\s*\/\/[^\n]*\n[^\n]*\n\s*park\(true\);/.test(hook));
check("nothing listens over Mira while parked", /if \(bargeRecRef\.current \|\| parkedRef\.current \|\|/.test(hook));
check("an unclear transcript is asked again, not sent", /if \(rejected === "repetition"\) \{[\s\S]{0,400}sayRef\.current\(again\);/.test(hook));
const exp = src("../app/embed/[agent]/Experience.tsx");
check("the mic button records one request", /onClick=\{voice\.talk\}\s*aria-label/.test(exp));
check("the bar says to tap", /voice\.parked \? t\.voiceTapToTalk/.test(exp));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
