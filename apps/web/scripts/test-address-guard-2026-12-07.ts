/** No web address from memory (7 December 2026): lib/addressGuard, whole and streamed. */
import { readFileSync } from "node:fs";
import { fixAddresses, addressGuard, addressAllowed } from "../lib/addressGuard";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => { if (ok) pass++; else fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${ok || got === undefined ? "" : " — " + JSON.stringify(got)}`); };
const staging = "Shipment tracking isn't available in this channel right now. To get the latest status on **EE123456789AE**, please use one of these:\n\n- **Emirates Post tracking page:** emiratespost.ae/all-services/track-a-package\n- **Phone:** 600 599 999\n\nIs there anything else I can help you with?";
const f = fixAddresses(staging);
check("the staging reply: the tracking-page bullet goes, the phone line stays", !/track-a-package/.test(f.text) && /600 599 999/.test(f.text) && /Is there anything else/.test(f.text), f.text);
check("…and it is reported", f.removed.length === 1 && /track-a-package/.test(f.removed[0]!), f.removed);
check("a URL in a sentence: the address goes, the sentence stays", fixAddresses("You can also check https://www.emiratespost.ae/en/track for updates.").text === "You can also check for updates.", fixAddresses("You can also check https://www.emiratespost.ae/en/track for updates.").text);
check("a markdown link to an unknown page keeps its words", fixAddresses("See [our tracking page](https://www.emiratespost.ae/track) or call us.").text === "See our tracking page or call us.", fixAddresses("See [our tracking page](https://www.emiratespost.ae/track) or call us.").text);
for (const ok of ["https://www.emiratespost.ae/terms-individual", "https://www.emiratespost.ae/ar/faq", "https://www.emiratespost.ae/faq", "https://paypage-uat.ngenius-payments.com/?code=x", "https://stg-id.uaepass.ae/x", "https://agent.7x.ae/api/receipt/abc", "https://box.emiratespost.ae/uaepass"]) check(`allowed: ${ok}`, addressAllowed(ok));
for (const bad of ["https://www.emiratespost.ae/all-services/track-a-package", "https://example.com", "https://www.dubaipost.ae", "emiratespost.ae/contact-us"]) check(`not allowed: ${bad}`, !addressAllowed(bad));
const fenced = "```toggles\n- terms_accepted: I accept the [Terms](https://www.emiratespost.ae/terms-individual)\n```\n```pay\nurl: https://paypage-uat.ngenius-payments.com/?code=sim-1\n```\nDone.";
check("fences untouched", fixAddresses(fenced).text === fenced);
check("plain text: identity", fixAddresses("Renewing PO Box 50500 for one more year.").text === "Renewing PO Box 50500 for one more year.");
let rng = 5; const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
const whole = staging + "\n\n" + fenced;
const want = fixAddresses(whole).text;
let same = true;
for (let t = 0; t < 60 && same; t++) { const g = addressGuard(); let out = ""; for (let i = 0; i < whole.length;) { const n = 1 + Math.floor(rand() * 9); out += g.push(whole.slice(i, i + n)); i += n; } out += g.flush(); if (out !== want) { same = false; console.log("   streamed:", JSON.stringify(out)); console.log("   whole:   ", JSON.stringify(want)); } }
check("any chunking gives the whole-text result", same);
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
check("wired into all three places of the reply pipeline, flushed, and logged", (route.match(/dashes\.push\(addrs\.push\((?:claims\.push\()?bareAck\.push\(/g) ?? []).length === 3 && /\+ addrs\.flush\(\)\) \+ dashes\.flush\(\)/.test(route) && /reply_address_removed/.test(route));
check("tool results are traced back only for test sessions, and only where mock is allowed", /traceToolResults: uaePassMockAllowed\(\) && \(session\.userRef === MOCK_PERSONA_SUB \|\| body\.mock === true \|\| body\.sandbox === true\)/.test(route));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
