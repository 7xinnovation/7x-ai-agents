/**
 * Emirates Post retest, 28 Dec 2026 — after a map pin, Key Delivery asks nothing more.
 *
 * The 23 Dec rule (6) told the agent to confirm a pinned address and ask "only
 * for what the pin cannot know (the villa or apartment number)". The tester
 * pinned, confirmed the area, and was asked for the villa number — a follow-up
 * they read as the pin not working. Key Delivery is arranged by a phone call
 * from customer service, who take the number then; only a MyHome box (post
 * delivered to that door) still asks for it. The server's pin result says the
 * same (app/api/chat/route.ts, PIN tool).
 *
 * Rewrites rule (6) in place. Idempotent. Run from apps/web:
 *   npx tsx scripts/nxn-pin-no-villa-2026-12-28.ts --env <file> [--dry-run]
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

const FIND =
  "show it and ask the customer to confirm, asking only for what the pin cannot know (the villa or apartment number). Do not ask again for the area, street or building.";
const REPLACE =
  "show it and ask the customer to confirm. Do not ask again for the area, street or building. For Key Delivery that is ALL: do not ask for a villa, apartment or flat number — customer service calls to arrange the delivery and takes it then. Only a MyHome box (post delivered to that address) also asks for the villa or apartment number, in the same confirmation question.";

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
      const g = String(j.guidance ?? "");
      if (g.includes(REPLACE)) { console.log(`  (already) ${j.key}`); continue; }
      if (!g.includes(FIND)) { console.log(`  ! ${j.key}: rule (6) not found — run nxn-tester-round-2026-12-23 first`); continue; }
      j.guidance = g.split(FIND).join(REPLACE);
      console.log(`  ~ ${j.key}: rule (6) — Key Delivery asks no villa/apartment number`);
      changes++;
    }
    if (!changes) { console.log("\nNothing to change."); return; }
    if (DRY) { console.log(`\n--dry-run: ${changes} journey(ies) NOT written.`); return; }
    await db.update(agents).set({ definition: def as any }).where(eq(agents.id, row.id));
    console.log(`\n${changes} journey(ies) written.`);
  } finally {
    await pool.end();
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
