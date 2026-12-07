/** No dashes in prose (7 December 2026): lib/dashGuard, whole and streamed. */
import { readFileSync } from "node:fs";
import { fixDashes, dashGuard } from "../lib/dashGuard";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => { if (ok) pass++; else fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${ok || got === undefined ? "" : " — " + JSON.stringify(got)}`); };
check("a clause dash becomes a comma", fixDashes("Payment received — thank you, Ahmed.") === "Payment received, thank you, Ahmed.", fixDashes("Payment received — thank you, Ahmed."));
check("an en-dash too", fixDashes("the box number and emirate – one more year is the default") === "the box number and emirate, one more year is the default");
check("a range keeps a hyphen", fixDashes("for 1–2 years") === "for 1-2 years");
check("Arabic gets the Arabic comma", fixDashes("تم استلام الدفعة — شكراً لك") === "تم استلام الدفعة، شكراً لك", fixDashes("تم استلام الدفعة — شكراً لك"));
check("a dash opening a line is a bullet", fixDashes("Options:\n— renew now\n— later") === "Options:\n- renew now\n- later", fixDashes("Options:\n— renew now\n— later"));
const fence = "Before you pay:\n\n```toggles\ntitle: Before payment\n- use_saved_details: Use my saved details — Ahmed, a@b.ae\nconfirm: Pay AED 695 with Card\n```\n\nA longer term — two years — is available.";
const fixedFence = fixDashes(fence);
check("inside a fence nothing changes", fixedFence.includes("Use my saved details — Ahmed"), fixedFence);
check("…and the prose after it does", fixedFence.endsWith("A longer term, two years, is available."), fixedFence);
check("an emoji goes, with the space before it", fixDashes("تم تسجيل تجديدك بنجاح. 🎉\n\nNext") === "تم تسجيل تجديدك بنجاح.\n\nNext", fixDashes("تم تسجيل تجديدك بنجاح. 🎉\n\nNext"));
check("no dash: identity", fixDashes("Plain text, with a hyphen-word and 2-3 days.") === "Plain text, with a hyphen-word and 2-3 days.");
let rng = 11; const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
let ok = true;
for (let t = 0; t < 80 && ok; t++) { const g = dashGuard(); let out = ""; for (let i = 0; i < fence.length;) { const n = 1 + Math.floor(rand() * 7); out += g.push(fence.slice(i, i + n)); i += n; } out += g.flush(); if (out !== fixedFence) { ok = false; console.log("    streamed:", JSON.stringify(out)); } }
check("any chunking gives the whole-text result, fences included", ok);
const route = readFileSync(new URL("../app/api/chat/route.ts", import.meta.url), "utf8");
check("the route runs it on every reply, all three places, and flushes it", (route.match(/register\.push\(dashes\.push\((?:addrs\.push\()?(?:claims\.push\()?bareAck\.push\(/g) ?? []).length === 3 && /\+ dashes\.flush\(\)\) \+ register\.flush\(\)/.test(route));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
