/**
 * The PO Box sandbox agent: a copy of the live NXN agent for the A2A doorway.
 *
 * Why a copy and not the agent itself: the sandbox runs with a simulated
 * Emirates Post session and a payable mock checkout, and its conversations are
 * an integrator's tests, not customers. Keeping them on their own agent keeps
 * them out of Emirates Post's transcripts and analytics.
 *
 * What is copied: the whole definition (journeys, guidance, tools, theme) and
 * every integration row (Emirates Post staging, EMX tracking), secrets included
 * as stored — the same SECRETS_KEY decrypts them. What changes: the slug and
 * name, the active environment (staging), and the payment bindings.
 * `tenantSlug` stays "nxn": a dozen NXN behaviours key on it.
 *
 * PAYMENTS (2026-12-15). Two ways to pay, as PMO's team asked:
 *   - UAE PAY, the DEFAULT. The source's own uaepay binding is kept — UAE Pay's
 *     UAT merchant, the same credentials the staging agents use — so a UAE PAY
 *     payment in the sandbox is a real UAE Pay (UAT) payment, opened by the
 *     simulated save (lib/mockPersona.ts) and settled by UAE Pay's redirect.
 *     The method is marked `default`, so the chat names it first and records it
 *     when the customer has not said otherwise (chat/route.ts noqodiDefault).
 *   - The card, on the mock checkout as before: Emirates Post's N-Genius
 *     outlet cannot be reached without their session.
 *   A source without a real uaepay binding gets the mock one for UAE PAY too,
 *   as it did before, and the script says so. A uaepay binding pointing at a
 *   host that is not UAE Pay's UAT is refused: the sandbox must never take
 *   real money.
 *
 * Idempotent and re-runnable: a second run re-syncs the copy from the source.
 *
 * From apps/web:
 *   npx tsx scripts/create-sandbox-agent-2026-10-14.ts --env <file>            (dry run)
 *   npx tsx scripts/create-sandbox-agent-2026-10-14.ts --env <file> --apply
 * Options: --source nxn-dialog  --slug po-box-sandbox
 */
import { pathToFileURL } from "node:url";
import { databaseUrlFromArgs } from "./lib/envFile";
import { poolFor } from "./lib/pgPool";

const arg = (n: string, d: string) => {
  const i = process.argv.indexOf(n);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1]! : d;
};
const APPLY = process.argv.includes("--apply");
const SOURCE = arg("--source", "nxn-dialog");
const SLUG = arg("--slug", "po-box-sandbox");
const NAME = "Emirates Post PO Box (Sandbox)";

type Def = Record<string, any>;

const MOCK_BINDING = { provider: "mock", settings: {}, secretRefs: [] };
/** UAE Pay's test hosts; anything else is live money and is refused for the sandbox. */
const UAEPAY_UAT_HOSTS = /^(?:uat-api\.uaepay\.ae|api-stg\d*\.noqodi\.com)$/i;

/** The guidance the sandbox adds on top of the source's, marked so a re-sync replaces it. */
export const LEAD_MARK = "<!--sandbox:UAE PAY LEADS (2026-12-15)-->";
const LEAD_END = "<!--/sandbox:UAE PAY LEADS (2026-12-15)-->";
/**
 * UAE PAY ALONE (31 December 2026). The Mira programme asked for the card to
 * go: "remove card payment option and make the default payment selection
 * UAEPay so we can achieve an agentic experience". The lead block now says so;
 * the marks are kept so a re-sync still replaces the 15 December block.
 */
export const LEAD_BLOCK = [
  LEAD_MARK,
  "UAE PAY IS THE ONLY WAY TO PAY ON THIS AGENT; the card is switched off. The customer is never asked how they want to pay: every Before payment card ends with ONE confirm button — `confirm: Pay AED <total> with UAE PAY` (Arabic: `confirm: ادفع AED <total> عبر UAE PAY`) — and its tap confirms and pays. Record collect_field(payment_method, uaepay) before the save; the save opens the payment on UAE PAY. Never offer, name or mention the card, never show a \"Pay with Card\" or an \"instead\" button, and if they ask for the card say it is not available here. Emirates Post takes UAE PAY for signed-in customers only, so a guest cannot pay here: a guest gets the summary and one sentence that they need to sign in with UAE PASS to pay, with no Before payment card and no pay button.",
  LEAD_END,
].join("\n");

/** What the sandbox says about a source's uaepay binding: kept (real UAT) or mocked, and why. */
export function uaePayBindingFor(source: Def): { binding: Record<string, unknown>; real: boolean; why: string } {
  const b = source?.integrations?.paymentGateways?.uaepay;
  if (!b || String(b.provider ?? "").toLowerCase() !== "uaepay") {
    return { binding: MOCK_BINDING, real: false, why: "the source has no uaepay binding; UAE PAY pays on the mock checkout" };
  }
  let host = "";
  try {
    host = new URL(String(b.settings?.baseUrl ?? "https://uat-api.uaepay.ae")).hostname;
  } catch {
    host = String(b.settings?.baseUrl ?? "");
  }
  if (!UAEPAY_UAT_HOSTS.test(host)) {
    throw new Error(`the source's uaepay binding points at ${host || "an unreadable host"}, which is not UAE Pay's UAT; the sandbox must not take real money`);
  }
  return { binding: JSON.parse(JSON.stringify(b)), real: true, why: `UAE Pay UAT at ${host}, merchant ${b.settings?.merchantCode ?? "?"}` };
}

/** Swap the two pay buttons wherever the guidance names them card-first. */
export function uaePayFirst(text: string): string {
  return text
    .replace(/Pay AED <total> with Card \| Pay AED <total> with UAE PAY/g, "Pay AED <total> with UAE PAY | Pay AED <total> with Card")
    .replace(/Pay with Card \| Pay with UAE PAY/g, "Pay with UAE PAY | Pay with Card")
    .replace(/ادفع AED <total> بالبطاقة \| ادفع AED <total> عبر UAE PAY/g, "ادفع AED <total> عبر UAE PAY | ادفع AED <total> بالبطاقة")
    .replace(/الدفع بالبطاقة \| الدفع عبر UAE PAY/g, "الدفع عبر UAE PAY | الدفع بالبطاقة");
}

/**
 * UAE PAY alone (31 December 2026): the two-button confirm lines become one
 * button, and a button that named the card alone (the guest's card, the
 * one-tap's) becomes the UAE PAY button. Prose that mentions the card is left
 * as it is; the lead block and the chat route's own directive override it.
 */
export function uaePayOnlyText(text: string): string {
  return uaePayFirst(text)
    .replace(/Pay AED <total> with UAE PAY \| Pay AED <total> with Card/g, "Pay AED <total> with UAE PAY")
    .replace(/Pay with UAE PAY \| Pay with Card/g, "Pay with UAE PAY")
    .replace(/ادفع AED <total> عبر UAE PAY \| ادفع AED <total> بالبطاقة/g, "ادفع AED <total> عبر UAE PAY")
    .replace(/الدفع عبر UAE PAY \| الدفع بالبطاقة/g, "الدفع عبر UAE PAY")
    .replace(/Pay AED <total> with Card/g, "Pay AED <total> with UAE PAY")
    .replace(/Pay with Card/g, "Pay with UAE PAY")
    .replace(/ادفع AED <total> بالبطاقة/g, "ادفع AED <total> عبر UAE PAY")
    .replace(/الدفع بالبطاقة/g, "الدفع عبر UAE PAY");
}

/** The definition of the copy, from the definition of the source. Pure, for tests. */
export function sandboxDefinition(source: Def, slug: string): Def {
  const def: Def = JSON.parse(JSON.stringify(source));
  def.slug = slug;
  def.name = NAME;
  def.activeEnvironment = "staging";
  const uaePay = uaePayBindingFor(source);
  def.integrations = {
    ...(def.integrations ?? {}),
    payment: MOCK_BINDING,
    paymentGateways: { uaepay: uaePay.binding },
  };
  if (def.theme && typeof def.theme === "object") {
    def.theme = { ...def.theme, brandName: `${def.theme.brandName ?? "Emirates Post"} · Sandbox` };
  }

  // UAE PAY alone (31 December): switched on, via Emirates Post's save, marked
  // default, first; every other method is kept in the list but SWITCHED OFF, so
  // the chat's "ways to pay" line says the card is off rather than unknown.
  const methods: Def[] = Array.isArray(def.paymentMethods) ? def.paymentMethods : [];
  const rest = methods.filter((m) => m.key !== "uaepay");
  const existing = methods.find((m) => m.key === "uaepay") ?? { key: "uaepay", label: { en: "Pay with UAE PAY", ar: "الدفع عبر UAE PAY" } };
  // `renewals: true` on purpose: the live agent may keep UAE PAY off renewals
  // (13 December — Emirates Post's production Renewal/Save refused it), but the
  // sandbox's saves are simulated and UAE Pay's UAT takes the payment.
  def.paymentMethods = [{ ...existing, enabled: true, via: "backend", default: true, renewals: true }, ...rest.map((m) => ({ ...m, enabled: false, default: undefined })).map(stripUndefined)];

  // The payment_method field offers UAE PAY alone; the guidance names one
  // button and carries the lead block once, at the top, in every journey that pays.
  for (const j of def.journeys ?? []) {
    for (const f of j.fields ?? []) {
      if (f?.key === "payment_method" && Array.isArray(f.options)) {
        const uae = f.options.filter((o: Def) => o.value === "uaepay");
        if (uae.length) f.options = uae;
      }
    }
    if (typeof j.guidance === "string") {
      let g = uaePayOnlyText(stripLeadBlock(j.guidance));
      if (/uaepay|UAE PAY/i.test(g)) g = `${LEAD_BLOCK}\n${g}`;
      j.guidance = g;
    }
  }
  return def;
}

function stripLeadBlock(text: string): string {
  const i = text.indexOf(LEAD_MARK);
  const e = text.indexOf(LEAD_END);
  if (i === -1 || e === -1) return text;
  return (text.slice(0, i) + text.slice(e + LEAD_END.length)).replace(/^\n+/, "");
}
function stripUndefined<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

async function main() {
  const pool = await poolFor(databaseUrlFromArgs());
  try {
    const { rows: src } = await pool.query(`select id, tenant_id, name, status, definition from agents where slug = $1`, [SOURCE]);
    const source = src[0];
    if (!source) throw new Error(`source agent "${SOURCE}" not found`);
    const def = sandboxDefinition(source.definition, SLUG);
    const uaePay = uaePayBindingFor(source.definition);
    const { rows: ints } = await pool.query(`select name, environments, enabled from agent_integrations where agent_id = $1`, [source.id]);
    const { rows: tgt } = await pool.query(`select id from agents where slug = $1`, [SLUG]);
    const leading = (def.journeys ?? []).filter((j: Def) => typeof j.guidance === "string" && j.guidance.includes(LEAD_MARK)).map((j: Def) => j.key);
    console.log(`source ${SOURCE} (${source.id}) · ${ints.length} integration row(s): ${ints.map((r) => `"${r.name}"`).join(", ")}`);
    console.log(`target ${SLUG}: ${tgt[0] ? `exists (${tgt[0].id}), will re-sync` : "will be created"}`);
    console.log(`definition: ${def.journeys?.length ?? 0} journeys, activeEnvironment staging`);
    console.log(`  card   → SWITCHED OFF (UAE PAY alone since 31 December 2026)`);
    console.log(`  UAE PAY → ${uaePay.real ? "REAL " : ""}${uaePay.why}; the ONLY way to pay, via Emirates Post's save`);
    console.log(`  UAE PAY leads block in: ${leading.join(", ") || "(no journey mentions UAE PAY)"}`);
    if (!APPLY) {
      console.log("\nDry run. Add --apply to write.");
      return;
    }
    await pool.query("begin");
    let targetId: string;
    if (tgt[0]) {
      targetId = tgt[0].id;
      await pool.query(`update agents set definition = $1::jsonb, name = $2, status = 'live', tenant_id = $3, updated_at = now() where id = $4`, [
        JSON.stringify(def),
        NAME,
        source.tenant_id,
        targetId,
      ]);
    } else {
      const { rows } = await pool.query(
        `insert into agents (tenant_id, slug, name, status, definition) values ($1, $2, $3, 'live', $4::jsonb) returning id`,
        [source.tenant_id, SLUG, NAME, JSON.stringify(def)]
      );
      targetId = rows[0].id;
    }
    await pool.query(`delete from agent_integrations where agent_id = $1`, [targetId]);
    for (const r of ints) {
      await pool.query(`insert into agent_integrations (agent_id, name, environments, enabled) values ($1, $2, $3::jsonb, $4)`, [
        targetId,
        r.name,
        JSON.stringify(r.environments ?? {}),
        r.enabled,
      ]);
    }
    await pool.query(
      `insert into audit_log (agent_id, actor, action, payload) values ($1, 'system', 'sandbox_agent_synced', $2::jsonb)`,
      [targetId, JSON.stringify({ by: "script:create-sandbox-agent-2026-10-14", source: SOURCE, integrations: ints.map((r) => r.name), uaePay: uaePay.why, uaePayDefault: true, uaePayOnly: true })]
    );
    await pool.query("commit");
    console.log(`\nApplied. ${SLUG} = ${targetId}`);
  } catch (e) {
    await pool.query("rollback").catch(() => {});
    throw e;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
