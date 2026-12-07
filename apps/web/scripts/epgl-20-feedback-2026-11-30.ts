/**
 * EPGL 2.0 testing round of 24 November (feedback export 30 November): the
 * journey config half. The code half is in lib/epglRegister, lib/epgl20Journey,
 * lib/productCards, lib/batchUpload and the chat route.
 *
 *   FB-2380  General licence: Beneficial Ownership Declaration, Lease Contract
 *            and Operational Standards Self-declaration are no longer
 *            mandatory → optionalWhen on a non-SME CEP30 product.
 *   FB-2382  No manual data entry → documentDatesFromFileOnly.
 *   FB-2383  Tracking / consignment notes are not application questions → not
 *            required; recorded from the Declaration & Undertaking instead.
 *   FB-2388  A verified CEP licence holder's company documents and the company
 *            facts the register does not carry are not waited on.
 *
 * STAGING ONLY (epgl-dialog-2 on its staging environment), and it refuses
 * anything else. Idempotent. `--revert` puts every touched value back.
 *
 * Run from apps/web:
 *   npx tsx scripts/epgl-20-feedback-2026-11-30.ts --env <stg env file> [--dry] [--revert]
 */
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { eq } from "drizzle-orm";
import { agents } from "@dialog/db";
import { databaseUrlFrom } from "./lib/envFile";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i !== -1 ? process.argv[i + 1] : undefined; };
const SLUG = "epgl-dialog-2";

export const GENERAL = "product_family == 'CEP30' && product_is_sme == 'false'";
export const VERIFIED = "cep_holder_verified == 'true'";
export const NOT_VERIFIED = "!cep_holder_verified";

/** Document key → optionalWhen. */
export const OPTIONAL_WHEN: Record<string, string | string[]> = {
  beneficial_ownership_declaration: [GENERAL, VERIFIED],
  lease_contract: GENERAL,
  operational_standards_self_declaration: GENERAL,
  trade_license: VERIFIED,
  trade_licence: VERIFIED,
  moa: VERIFIED,
  ...Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => i + 1).flatMap((n) => [[`partner_${n}_passport`, VERIFIED], [`partner_${n}_emirates_id`, VERIFIED]])
  ),
};

/** Fields the register does not supply, not waited on for a verified holder. */
export const HOLDER_SKIPS = ["license_expiry_date", "address_street", "activity_codes", "owner_emirates_id"];

const TRACKING_HELP =
  "NOT A QUESTION FOR THE APPLICANT (FB-2383): recorded as affirmed when they accept the Declaration & Undertaking. Never ask it.";

type Change = string;

export function apply(def: any, revert: boolean): Change[] {
  const changes: Change[] = [];
  const undo = (def.__fb30_undo ??= {}) as Record<string, unknown>;
  const remember = (k: string, v: unknown) => { if (!(k in undo)) undo[k] = v === undefined ? null : v; };
  const restore = (k: string) => (k in undo ? (undo[k] === null ? undefined : undo[k]) : undefined);

  if (revert) {
    if ("documentDatesFromFileOnly" in undo) { const v = restore("documentDatesFromFileOnly"); if (v === undefined) delete def.documentDatesFromFileOnly; else def.documentDatesFromFileOnly = v; changes.push("documentDatesFromFileOnly restored"); }
  } else if (def.documentDatesFromFileOnly !== true) {
    remember("documentDatesFromFileOnly", def.documentDatesFromFileOnly);
    def.documentDatesFromFileOnly = true;
    changes.push("documentDatesFromFileOnly → true");
  }

  for (const j of def.journeys ?? []) {
    if (j.key !== "new_license") continue;
    for (const st of j.steps ?? []) {
      for (const doc of st.documents ?? []) {
        const want = OPTIONAL_WHEN[doc.key];
        if (!want) continue;
        const k = `doc:${doc.key}:optionalWhen`;
        if (revert) {
          if (!(k in undo)) continue;
          const v = restore(k);
          if (v === undefined) delete doc.optionalWhen; else doc.optionalWhen = v;
          changes.push(`${doc.key}: optionalWhen restored`);
        } else if (JSON.stringify(doc.optionalWhen) !== JSON.stringify(want)) {
          remember(k, doc.optionalWhen);
          doc.optionalWhen = want;
          changes.push(`${doc.key}: optionalWhen ${JSON.stringify(want)}`);
        }
      }
      for (const f of st.fields ?? []) {
        if (f.key === "affirms_shipment_tracking" || f.key === "affirms_consignment_notes") {
          const k = `field:${f.key}`;
          if (revert) {
            if (!(k in undo)) continue;
            const v = restore(k) as { required: boolean; help: unknown };
            f.validation = { ...(f.validation ?? {}), required: v.required };
            f.help = v.help;
            changes.push(`${f.key}: restored`);
          } else if (f.validation?.required !== false) {
            remember(k, { required: f.validation?.required ?? false, help: f.help ?? null });
            f.validation = { ...(f.validation ?? {}), required: false };
            f.help = { ...(f.help ?? {}), en: `${TRACKING_HELP} ${(f.help?.en ?? "").replace(TRACKING_HELP, "").trim()}`.trim() };
            changes.push(`${f.key}: not required, not asked`);
          }
        }
        if (HOLDER_SKIPS.includes(f.key)) {
          const k = `field:${f.key}:condition`;
          if (revert) {
            if (!(k in undo)) continue;
            const v = restore(k);
            if (v === undefined) delete f.condition; else f.condition = v;
            changes.push(`${f.key}: condition restored`);
          } else if (!String(f.condition ?? "").includes(NOT_VERIFIED)) {
            remember(k, f.condition);
            f.condition = f.condition ? `${f.condition} && ${NOT_VERIFIED}` : NOT_VERIFIED;
            changes.push(`${f.key}: condition ${JSON.stringify(f.condition)}`);
          }
        }
      }
    }
  }
  if (revert) delete def.__fb30_undo;
  return changes;
}

async function main() {
  const ENV = arg("--env");
  if (!ENV) throw new Error("--env <envfile> is required");
  const REVERT = process.argv.includes("--revert");
  const DRY = process.argv.includes("--dry");
  const pool = new pg.Pool({ connectionString: databaseUrlFrom(ENV) });
  const db = drizzle(pool, { schema: { agents } });
  try {
    const [row] = await db.select().from(agents).where(eq(agents.slug, SLUG));
    if (!row) throw new Error(`${SLUG} not found`);
    const def = JSON.parse(JSON.stringify(row.definition)) as any;
    if ((def.activeEnvironment ?? "staging") !== "staging") throw new Error(`refusing: ${SLUG} is on "${def.activeEnvironment}"`);
    const changes = apply(def, REVERT);
    for (const c of changes) console.log(`  ${c}`);
    if (!changes.length) { console.log("nothing to change — already in the state you asked for"); return; }
    if (DRY) { console.log(`\n(dry run) ${changes.length} change(s) NOT written.`); return; }
    await db.update(agents).set({ definition: def }).where(eq(agents.id, row.id));
    console.log(`\n${changes.length} change(s) written to ${SLUG} (staging).`);
  } finally {
    await pool.end();
  }
}
if (process.argv[1]?.endsWith("epgl-20-feedback-2026-11-30.ts")) {
  main().then(() => process.exit(0)).catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
}
