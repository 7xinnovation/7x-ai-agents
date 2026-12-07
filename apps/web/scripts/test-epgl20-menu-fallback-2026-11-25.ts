/**
 * EPGL 2.0 (25 Nov, Haiku 5.5 on staging): the licence menu reached the customer
 * as buttons, and then not at all. The guard now puts the catalogue's cards in
 * whatever the model wrote, or under the bare service question.
 *
 * Run from apps/web:  npx tsx scripts/test-epgl20-menu-fallback-2026-11-25.ts
 */
import { noUploadBeforeProductGuard, type ProductOption } from "../lib/productCards";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`  FAIL ${n} — got ${JSON.stringify(got)}`); }
};
const opts: ProductOption[] = [
  { code: "CEP30-UAE-SME-DOM", label: "CEP Licence (≤30 kg) — UAE-national-owned SME — Domestic" },
  { code: "INTERMEDIATION", label: "Intermediation and Electronic Platform Services" },
  { code: "LOCKERS", label: "Electronic Lockers Service and PUDO" },
];
const run = (text: string, active = true) => {
  const g = noUploadBeforeProductGuard(() => active, () => opts, () => "en");
  let out = "";
  for (let i = 0; i < text.length; i += 7) out += g.push(text.slice(i, i + 7)); // streamed in small pieces
  return out + g.flush();
};
const count = (s: string) => (s.match(/```cards/g) ?? []).length;

const bare = run("I could not find a trade licence linked to your account.\n\nWhich service are you applying for?");
check("a bare service question gets the menu under it", count(bare) >= 1 && bare.indexOf("```cards") > bare.indexOf("Which service"), bare);
const groups = run("Which service are you applying for?\n\n```buttons\n- Licences\n- Permits\n```");
check("a 'Licences | Permits' buttons pair becomes the menu", count(groups) >= 1 && !/```buttons/.test(groups), groups);
const prods = run("Which licence?\n\n```buttons\n- CEP Licence (≤30 kg) — UAE-national-owned SME — Domestic\n- Intermediation and Electronic Platform Services\n```");
check("the products as buttons become the menu", count(prods) >= 1 && !/```buttons/.test(prods), prods);
const cards = run("Which service are you applying for?\n\n```cards\n- title: Intermediation and Electronic Platform Services\n- title: Electronic Lockers Service and PUDO\n```");
const once = cards.split("Intermediation and Electronic Platform Services").length - 1;
check("a menu the model wrote is not added a second time", once === 1, cards);
check("other buttons are left alone", run("Ready?\n\n```buttons\n- Yes\n- No\n```").includes("```buttons"));
check("nothing is added once a product is chosen", count(run("Which service are you applying for?", false)) === 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
