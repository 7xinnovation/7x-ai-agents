/**
 * EPGL 1.0, the post-live testing round of 7 December 2026 (FB-2498..2509).
 *
 * The configuration half; the code half is in the same commit (company lookup,
 * region matching, the documents gate, the Arabic-name check, the rail dots).
 *
 *  FB-2509 THE MOA. The journey marked it MANDATORY for everyone while the
 *    guidance called it optional, so the assistant asked, retracted and asked
 *    again — including of a sole establishment. Emre, 7 December: not asked at
 *    all with one owner; optional with two or more. So: requirement optional,
 *    condition partner_count >= 2.
 *
 *  FB-2499 THE PARTNERS. partner_count was optional, and every partner
 *    document is conditioned on it — so a case that never recorded it owed no
 *    passport and no Emirates ID, and went to Salesforce with the trade licence
 *    alone. It is required now; the documents gate (lib/integrations) does the
 *    rest.
 *
 *  FB-2507 THE ACTIVITIES. Seven buttons of the model's own combinations
 *    against the usual three-or-four. One checkbox list of the three, always.
 *
 *  FB-2500 THE ARABIC NAME. Never the English name in an Arabic field.
 *
 *  FB-2501/2502 DRAFTS. 1.0 cannot update an existing application — it was
 *    offered "Update LR-39345 (Draft)", sent a new one, and Salesforce refused
 *    it. Existing applications are told, not offered for updating; a refusal is
 *    explained in the customer's terms.
 *
 * Idempotent. Run from apps/web:
 *   npx tsx scripts/epgl-feedback-2026-12-07.ts --env <file> [--apply]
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
const APPLY = process.argv.includes("--apply");
if (!ENV) throw new Error("--env <envfile> is required");

const MOA_CONDITION = "partner_count >= 2";

const MARK = "EPGL TESTING ROUND, 7 DECEMBER 2026";

const RULES: Record<string, string> = {
  new_license:
    `${MARK} — THESE OVERRIDE ANYTHING ABOVE THAT SAYS OTHERWISE.\n` +
    "- THE MEMORANDUM OF ASSOCIATION: with ONE owner (a sole establishment, or one partner on the licence) do NOT ask for it, offer it, list it or mention it at all. " +
    "With TWO OR MORE partners it is optional: offer it ONCE, in its own message, and if they do not upload it, never raise it again. It is never required to submit.\n" +
    "- THE NUMBER OF PARTNERS (partner_count) must be recorded before the partners' documents: read it off the trade licence (or the MOA) and record it with collect_field; ask only if neither shows it. " +
    "Every partner who is a person then needs a passport copy AND an Emirates ID uploaded IN THIS APPLICATION. The signed-in person's Emirates ID is NEVER a partner's document unless they are that partner and upload it here — never say a partner's document is \"on file from your sign-in\".\n" +
    "- POSTAL ACTIVITIES: ask with EXACTLY this block, nothing added and nothing combined, and record what they tick by name:\n" +
    "```toggles\nstyle: checkbox\ntitle: Postal services\n- letters: Letters & Post Items Delivery\n- documents: Documents Delivery\n- parcels: Parcels Delivery\nconfirm: Continue\n```\n" +
    "In Arabic use the same block with the Arabic names (توصيل الرسائل والمواد البريدية / توصيل المستندات / توصيل الطرود) and confirm: متابعة. Never offer combinations as separate options and never \"All three\".\n" +
    "- THE ARABIC NAME: company_name_ar and trade_name_ar are the Arabic text printed on the licence. If the licence gives no Arabic name, leave them out and say so — NEVER put the English name in an Arabic field or the Arabic row of the summary.\n" +
    "- EXISTING APPLICATIONS: when the duplicate check finds applications already on file for this trade licence, tell the customer their references and statuses in one short list. " +
    "This assistant CANNOT update or continue an existing application or draft — never offer to (no \"Update LR-…\" button). If one is Draft or in progress, the choices are: submit a new application here, or continue that one with EPGL directly.\n" +
    "- WHEN A SUBMISSION IS REFUSED: tell the customer in one plain sentence what it means for THEM if the refusal says something about their application (for example that the area is not on EPGL's list, or that an application is already open for this licence). Never just \"refused\" with no reason when a reason was given.",
  renewal:
    `${MARK} — THESE OVERRIDE ANYTHING ABOVE THAT SAYS OTHERWISE.\n` +
    "- THE MEMORANDUM OF ASSOCIATION: with ONE owner (a sole establishment, or one partner on the licence) do NOT ask for it, offer it, list it or mention it at all. " +
    "With TWO OR MORE partners it is optional: offer it ONCE, in its own message, and if they do not upload it, never raise it again. It is never required to submit.\n" +
    "- THE NUMBER OF PARTNERS (partner_count) must be recorded before the partners' documents: read it off the trade licence (or the MOA) and record it with collect_field; ask only if neither shows it. " +
    "The signed-in person's Emirates ID is NEVER a partner's document unless they are that partner and upload it here.\n" +
    "- THE ARABIC NAME: never put the English name in an Arabic field or the Arabic row of the summary; if no Arabic name is known, leave it out.\n" +
    "- EXISTING APPLICATIONS: this assistant cannot update or continue an existing application or draft — never offer to. Tell the customer the reference and that EPGL continue it with them directly.",
};

async function main() {
  const pool = new pg.Pool({ connectionString: databaseUrlFrom(ENV!) });
  const db = drizzle(pool, { schema: { agents } });
  const changes: string[] = [];
  try {
    const [row] = await db.select().from(agents).where(eq(agents.slug, "epgl-dialog"));
    if (!row) throw new Error("epgl-dialog not found in this database");
    const def = JSON.parse(JSON.stringify(row.definition)) as Record<string, any>;
    for (const key of Object.keys(RULES)) {
      const j = (def.journeys ?? []).find((x: any) => x.key === key);
      if (!j) throw new Error(`journey ${key} is gone`);
      for (const step of j.steps ?? []) {
        for (const d of step.documents ?? []) {
          if (d.key !== "moa") continue;
          if (d.requirement !== "optional") { changes.push(`${key}/${step.key}: moa ${d.requirement} → optional`); d.requirement = "optional"; }
          if (d.condition !== MOA_CONDITION) { changes.push(`${key}/${step.key}: moa only when ${MOA_CONDITION}`); d.condition = MOA_CONDITION; }
        }
        for (const f of step.fields ?? []) {
          if (f.key !== "partner_count") continue;
          f.validation = f.validation ?? {};
          if (f.validation.required !== true) { changes.push(`${key}/${step.key}: partner_count required`); f.validation.required = true; }
        }
      }
      const g = String(j.guidance ?? "");
      const at = g.indexOf(MARK);
      const want = RULES[key]!;
      const current = at === -1 ? null : g.slice(at);
      if (current !== want) {
        j.guidance = `${(at === -1 ? g : g.slice(0, at)).trimEnd()}\n\n${want}`;
        changes.push(`${key}: guidance — ${MARK}`);
      }
    }
    if (!changes.length) { console.log("nothing to do — already applied."); return; }
    console.log(`${changes.length} change(s):`);
    for (const c of changes) console.log(`   ~ ${c}`);
    if (APPLY) {
      await db.update(agents).set({ definition: def as never }).where(eq(agents.id, row.id));
      console.log("\nwritten.");
    } else console.log("\nDry run — nothing written. Add --apply to write.");
  } finally {
    await pool.end();
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
