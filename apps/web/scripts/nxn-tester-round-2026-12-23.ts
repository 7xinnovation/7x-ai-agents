/**
 * Emirates Post tester round, 23 Dec 2026 — the config half.
 *
 * The code half (upload gate, representative email after payment, one menu per
 * reply, "Key Delivery" rewrite, map search, pin confirmation) ships with the
 * app. This writes the matching journey guidance and option labels, so the
 * model is not told one thing by the config and corrected by the server:
 *
 *  - the representative's Emirates ID is asked for one side at a time (front,
 *    then back), never two upload blocks in one reply;
 *  - a details card never carries blank or placeholder values;
 *  - the representative offer says the first is included and each additional
 *    one is charged for the term (the figure comes from the reservation);
 *  - it is "Key Delivery", never "courier fee" (labels too, both languages);
 *  - one question / one menu per reply: never the box number and the term together;
 *  - a pinned address is confirmed, not asked for again.
 *
 * Idempotent. Run from apps/web:
 *   npx tsx scripts/nxn-tester-round-2026-12-23.ts --env <file> [--dry-run]
 */
import { databaseUrlFrom } from "./lib/envFile";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { agents } from "@dialog/db";
import { eq } from "drizzle-orm";

const arg = (n: string) => {
  const i = process.argv.indexOf(n);
  return i !== -1 ? process.argv[i + 1] : undefined;
};
const ENV = arg("--env");
if (!ENV) throw new Error("--env <envfile> is required");
const DRY = process.argv.includes("--dry-run");
const SLUG = "nxn-dialog";
const JOURNEYS = ["personal_po_box_rental", "corporate_po_box_rental"];
const MARKER = "TESTER ROUND (2026-12-23)";

const RULE =
  ` ${MARKER}:` +
  ` (1) REPRESENTATIVE EMIRATES ID, ONE SIDE AT A TIME: when the customer adds a representative, emit ONE upload block, \`key: agent_eid_front\`, and nothing else to upload. Ask for the back (\`key: agent_eid_back\`) only after the front is in. Never two upload blocks in one reply, and never a second card for a side whose card is already on screen.` +
  ` (2) NO PLACEHOLDER DETAILS: never show a details card with blank or placeholder values ("please confirm", "type below"). If the name, ID number or expiry could not be read from the card, say so and ask for a clearer photo or scan of that side.` +
  ` (3) REPRESENTATIVE PRICING, UP FRONT: the representative offer says plainly that the FIRST representative is included at no extra charge and that each ADDITIONAL representative is charged for the rental term, with the exact fee confirmed before payment. Once the box is reserved and the fee is known, state the figure.` +
  ` (4) IT IS "KEY DELIVERY": the AED 30 key service is called Key Delivery, as on the Emirates Post portal and website. Never "courier", "courier fee" or "courier delivery".` +
  ` (5) ONE MENU PER REPLY: never put two choices in one message. The box number is chosen first; the rental term is asked in the NEXT reply.` +
  ` (6) A PINNED ADDRESS IS CONFIRMED, NOT RE-ASKED: when the map pin resolved an area, street or building, show it and ask the customer to confirm, asking only for what the pin cannot know (the villa or apartment number). Do not ask again for the area, street or building.`;

/** Known earlier instructions that this round contradicts, replaced in place. */
const REPLACE: { find: string; replace: string }[] = [
  {
    find:
      "If yes, emit TWO upload blocks in that same reply — the upload fields appear ONLY when you emit them: a fenced block of three backticks + `upload`, a line `key: agent_eid_front`, closing backticks; then the same with `key: agent_eid_back` (both sides required).",
    replace:
      "If yes, emit ONE upload block — the upload fields appear ONLY when you emit them: a fenced block of three backticks + `upload`, a line `key: agent_eid_front`, closing backticks. Once the front is in, ask for the back the same way with `key: agent_eid_back` (both sides required, one at a time).",
  },
  {
    find:
      "if yes, emit TWO upload blocks in that same reply (three backticks + `upload` with `key: agent_eid_front`, then another with `key: agent_eid_back`)",
    replace:
      "if yes, emit ONE upload block (three backticks + `upload` with `key: agent_eid_front`); once the front is in, ask for the back with `key: agent_eid_back`",
  },
  {
    // The live wording since the 28 Oct agent → representative rename.
    find: "Representatives BEYOND the first are charged: give that price only when the customer asks for a second, and take it from the reservation rather than from memory.",
    replace:
      "Representatives BEYOND the first are charged: say so on the offer (the first is included, each additional one is charged for the term), and give the figure from the reservation rather than from memory once it is known.",
  },
  {
    find: "Agents BEYOND the first are charged: give that price only when the customer asks for a second, and take it from the reservation rather than from memory.",
    replace:
      "Agents BEYOND the first are charged: say so on the offer (the first is included, each additional one is charged for the term), and give the figure from the reservation rather than from memory once it is known.",
  },
];

/** Customer-facing label text: courier → Key Delivery. */
const relabel = (s: string) =>
  s
    .replace(/\(AED 30 courier fee\)/g, "(Key Delivery, AED 30)")
    .replace(/\bkey courier delivery\b/gi, "Key Delivery")
    .replace(/\bcourier delivery\b/gi, "Key Delivery")
    .replace(/\bcourier fee\b/gi, "Key Delivery fee")
    .replace(/\(رسوم بريد سريع 30 درهم\)/g, "(توصيل المفتاح، 30 درهم)")
    .replace(/رسوم بريد سريع/g, "رسوم توصيل المفتاح");

function relabelOptions(field: Record<string, any>): number {
  let n = 0;
  for (const o of field.options ?? []) {
    const lab = o?.label;
    if (typeof lab === "string") {
      const next = relabel(lab);
      if (next !== lab) { o.label = next; n++; }
    } else if (lab && typeof lab === "object") {
      for (const k of Object.keys(lab)) {
        if (typeof lab[k] !== "string") continue;
        const next = relabel(lab[k]);
        if (next !== lab[k]) { lab[k] = next; n++; }
      }
    }
  }
  return n;
}

async function main() {
  const pool = new pg.Pool({ connectionString: databaseUrlFrom(ENV!) });
  const db = drizzle(pool, { schema: { agents } });
  try {
    const [row] = await db.select().from(agents).where(eq(agents.slug, SLUG));
    if (!row) throw new Error(`No agent ${SLUG} in this database`);
    const def = JSON.parse(JSON.stringify(row.definition)) as Record<string, any>;
    let changes = 0;

    for (const j of def.journeys ?? []) {
      if (!JOURNEYS.includes(j.key)) continue;
      const before = JSON.stringify(j);

      let g = String(j.guidance ?? "");
      for (const r of REPLACE) {
        if (!g.includes(r.find)) continue;
        g = g.split(r.find).join(r.replace);
        console.log(`  ~ ${j.key}: replaced "${r.find.slice(0, 60)}…"`);
      }
      // Our own rule names the words it forbids; it is left out of the rewrite.
      const at = g.indexOf(` ${MARKER}:`);
      const g2 = at === -1 ? relabel(g) : relabel(g.slice(0, at)) + g.slice(at);
      if (g2 !== g) console.log(`  ~ ${j.key}: guidance courier wording → Key Delivery`);
      g = g2;
      if (!g.includes(MARKER)) {
        g += RULE;
        console.log(`  + ${j.key}: ${MARKER}`);
      }
      j.guidance = g;

      for (const st of j.steps ?? []) {
        for (const f of st.fields ?? []) {
          const n = relabelOptions(f);
          if (n) console.log(`  ~ ${j.key}.${f.key}: ${n} option label(s) → Key Delivery`);
        }
      }
      for (const f of j.fields ?? []) {
        const n = relabelOptions(f);
        if (n) console.log(`  ~ ${j.key}.${f.key}: ${n} option label(s) → Key Delivery`);
      }

      if (JSON.stringify(j) !== before) changes++;
      else console.log(`  (already) ${j.key}`);
    }

    if (!changes) { console.log("\nAlready applied — nothing to change."); return; }
    if (DRY) { console.log(`\n--dry-run: ${changes} journey(ies) NOT written.`); return; }
    await db.update(agents).set({ definition: def as any }).where(eq(agents.id, row.id));
    console.log(`\n${changes} journey(ies) written.`);
  } finally {
    await pool.end();
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
