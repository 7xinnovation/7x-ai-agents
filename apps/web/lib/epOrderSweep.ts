import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { getDb, apiCalls, auditLog, conversations } from "@dialog/db";
import { getAgentById } from "./agents";
import { listIntegrations, executeOperation, type EnvKey, type EnvSpec } from "./integrations";
import { decryptSecret, isEncrypted } from "./crypto";
import { gatewayOrderState } from "./gatewayOrder";
import { audit, appendMessage } from "./conversation";
import { emitEvent } from "./analytics";

/**
 * Emirates Post orders that were paid and never confirmed.
 *
 * A renewal is created by Guest/Renewal/Save (or Renewal/Save for a signed-in
 * UAE PAY payer), which opens a payment on Emirates Post's own gateway. The
 * renewal is only COMPLETED when someone calls ConfirmPayment afterwards, and
 * until now that someone was the chat: the customer comes back, says they have
 * paid, the agent confirms. Emirates Post does not complete it on its own.
 *
 * PO Box 43567 (18 Dec 2026): the customer paid AED 4,200 on the payment page
 * and closed the window. Nothing ever called ConfirmPayment, the order sat
 * paid and incomplete for eleven days, and it was renewed by hand.
 *
 * So this sweep asks for them, and then checks the box: ConfirmPayment can say
 * success while the expiry stays where it was (three of five on 29 Dec), so a
 * renewal is only reported to the customer once Guest/Renewal/Details shows
 * the new date. Otherwise the order is flagged for a person. Per order:
 *  - a card payment carries its N-Genius order id; the gateway is READ first
 *    (one GET, Emirates Post's own outlet) and ConfirmPayment is only called
 *    once it says the money was taken, so an abandoned order costs nothing;
 *  - a UAE PAY order has no id we can read, so it is confirmed directly, at
 *    most once an hour — ConfirmPayment on an unpaid order just says so;
 *  - Rental/UpdatePayment is NOT swept: it is authorised by the customer's own
 *    sign-in, and the sweep holds no customer credential and must not.
 *
 * Security: runs only from the reconcile route, which is behind CRON_SECRET.
 * Nothing it returns names an order, a person or a payment — counts only. The
 * confirm body carries the two references Emirates Post issued and nothing else.
 */

const CONFIRM_FOR: Record<string, string> = {
  "/api/Guest/Renewal/Save": "/api/Guest/Renewal/ConfirmPayment",
  "/api/Renewal/Save": "/api/Renewal/ConfirmPayment",
};
const SAVE_PATHS = Object.keys(CONFIRM_FOR);
/** Leave the customer time to finish on the page before anyone else asks. */
const SETTLE_MIN = Number(process.env.RECONCILE_EP_ORDER_SETTLE_MIN ?? 20);
/** An unpaid order is asked about at most this often. */
const RECHECK_MIN = 60;
const MAX_PER_RUN = 40;
/**
 * How long a confirmed order may wait for its new expiry before a person is
 * asked to look. 13715 moved within six minutes on 29 Dec; Emirates Post
 * gives no promise, so a slow update is waited out rather than flagged.
 */
const RENEWAL_WAIT_MIN = Number(process.env.RECONCILE_EP_RENEWAL_WAIT_MIN ?? 120);

export interface EpOrderSweepResult {
  ordersFound: number;
  gatewayChecked: number;
  confirmed: number;
  /** Confirmed AND the box's expiry has moved to the order's new date. */
  renewalVerified: number;
  /** Confirmed, expiry not moved yet: looked at again on later runs. */
  renewalPending: number;
  paidButNotConfirmed: number;
  stillUnpaid: number;
  errors: number;
}

interface Candidate {
  agentId: string;
  conversationId: string;
  savePath: string;
  environment: string | null;
  savedAt: Date;
  orderNumber: string;
  paymentReference: string;
  gatewayOrderId: string | null;
  /** From the save request: which box, and the expiry the order buys. */
  boxNumber: string | null;
  emirateCode: string | null;
  newExpiry: string | null;
}

function parseSaveRequest(body: string | null): { boxNumber: string | null; emirateCode: string | null; newExpiry: string | null } {
  try {
    const b = JSON.parse(body ?? "");
    const box = b?.boxNumber ?? b?.body?.boxNumber;
    const em = b?.emirateCode ?? b?.body?.emirateCode;
    const exp = String(b?.expiryDate ?? b?.body?.expiryDate ?? "").slice(0, 10);
    return {
      boxNumber: box != null && /^\d{1,9}$/.test(String(box)) ? String(box) : null,
      emirateCode: typeof em === "string" && /^[A-Z]{2,4}$/.test(em) ? em : null,
      newExpiry: /^\d{4}-\d{2}-\d{2}$/.test(exp) ? exp : null,
    };
  } catch {
    return { boxNumber: null, emirateCode: null, newExpiry: null };
  }
}

const DETAILS_PATH = "/api/Guest/Renewal/Details";

/**
 * The box's expiry as Emirates Post holds it now, or null when it could not be
 * read. 29 Dec: ConfirmPayment answered success, with an invoice, for five
 * orders, and three of the boxes kept their old expiry. A "success" is not a
 * renewal; the expiry is.
 */
async function currentExpiry(
  spec: EnvSpec,
  ops: EnvSpec["operations"],
  box: string,
  emirate: string,
  log: { agentId: string; conversationId: string; integration: string; environment: string }
): Promise<string | null> {
  const op = ops.find((o) => o.path === DETAILS_PATH);
  if (!op) return null;
  const input: Record<string, unknown> = {};
  for (const prm of op.params) {
    if (/box/i.test(prm.name)) input[prm.name] = box;
    else if (/emirate/i.test(prm.name)) input[prm.name] = emirate;
  }
  if (op.hasBody) input.body = { boxNumber: Number(box), emirateCode: emirate };
  const res = await executeOperation(spec, op, input, undefined, { redactPII: true, callLog: { ...log, tool: "reconcile_ep_verify_expiry" } }).catch(() => null);
  if (!res || res.isError) return null;
  return (res.raw ?? res.result).match(/"currentExpiryDate"\s*:\s*"(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;
}

function parseOrder(body: string | null): { orderNumber: string; paymentReference: string; gatewayOrderId: string | null } | null {
  if (!body) return null;
  try {
    const b = JSON.parse(body);
    const p = b?.payload ?? b;
    const g = p?.paymentGateWayResponse ?? {};
    const orderNumber = p?.orderNumber ?? p?.orderNo;
    if (!orderNumber || !g?.referenceNumber) return null;
    const ni = String(g?.niOrderResult?._id ?? "").replace(/^urn:order:/, "");
    return { orderNumber: String(orderNumber), paymentReference: String(g.referenceNumber), gatewayOrderId: ni || null };
  } catch {
    return null;
  }
}

const isSuccess = (body: string | null | undefined) => /"isPaymentSuccess"\s*:\s*true/.test(body ?? "");

type SpecHit = { spec: EnvSpec; live: EnvSpec; name: string } | null;
const specCache = new Map<string, SpecHit>();
/** The integration (this agent, this environment) that carries `path`, with its secrets opened. */
async function specFor(agentId: string, env: EnvKey, path: string): Promise<SpecHit> {
  const key = `${agentId}:${env}:${path}`;
  if (specCache.has(key)) return specCache.get(key)!;
  let hit: SpecHit = null;
  for (const r of await listIntegrations(agentId)) {
    const s = r.environments[env];
    if (r.enabled && s?.operations?.some((op) => op.path === path)) {
      hit = {
        spec: s,
        name: r.name,
        live: {
          ...s,
          authValue: isEncrypted(s.authValue) ? decryptSecret(s.authValue) : s.authValue,
          apiKey: isEncrypted(s.apiKey) ? decryptSecret(s.apiKey) : s.apiKey,
        },
      };
      break;
    }
  }
  specCache.set(key, hit);
  return hit;
}

interface Renewal {
  agentId: string;
  conversationId: string;
  environment: EnvKey;
  orderNumber: string;
  paymentReference: string;
  box: string | null;
  emirate: string | null;
  wanted: string | null;
}

/** The box shows its new expiry: tell the customer, in their chat. */
async function markRenewed(r: Renewal, expiry: string) {
  await audit({ agentId: r.agentId, conversationId: r.conversationId, actor: "system", action: "ep_order_sweep_renewal_verified", payload: { orderNumber: r.orderNumber, paymentReference: r.paymentReference, expiry } });
  const [conv] = await getDb().select({ locale: conversations.locale }).from(conversations).where(eq(conversations.id, r.conversationId)).limit(1);
  await appendMessage(
    r.conversationId,
    "assistant",
    conv?.locale === "ar"
      ? `تم استلام دفعتك وتجديد صندوق البريد. الطلب رقم **${r.orderNumber}**. ستصلك الفاتورة من بريد الإمارات.`
      : `Your payment was received and your PO Box has been renewed. Order **${r.orderNumber}**. Emirates Post will send the invoice.`,
    { source: "ep_order_sweep" }
  );
}

/** Paid, confirmed, and the box never moved: a person has to finish it. Once. */
async function flagNotApplied(r: Renewal, expiry: string | null) {
  await audit({
    agentId: r.agentId,
    conversationId: r.conversationId,
    actor: "system",
    action: "ep_order_sweep_paid_unconfirmed",
    payload: { orderNumber: r.orderNumber, paymentReference: r.paymentReference, reason: expiry ? "expiry_not_moved" : "expiry_unreadable", expiry, wanted: r.wanted, box: r.box, emirate: r.emirate },
  });
  await emitEvent({ type: "sla_breach_detected", agentId: r.agentId, conversationId: r.conversationId, referenceId: r.orderNumber, outcome: "renewal_not_applied", attributes: { kind: "ep_order", reconciled: false } });
}

async function expiryFor(r: Renewal): Promise<string | null> {
  if (!r.box || !r.emirate) return null;
  const hit = await specFor(r.agentId, r.environment, DETAILS_PATH);
  if (!hit) return null;
  return currentExpiry(hit.live, hit.spec.operations, r.box, r.emirate, { agentId: r.agentId, conversationId: r.conversationId, integration: hit.name, environment: r.environment });
}

/**
 * Orders confirmed on an earlier run whose box had not moved yet. Read-only:
 * ConfirmPayment is never sent twice. Renewed → the customer is told; still
 * not moved after RENEWAL_WAIT_MIN → flagged for a person.
 */
async function recheckPending(out: EpOrderSweepResult, now: number) {
  const db = getDb();
  const since = new Date(now - 24 * 60 * 60_000);
  const rows = await db
    .select({ action: auditLog.action, payload: auditLog.payload, createdAt: auditLog.createdAt, agentId: auditLog.agentId, conversationId: auditLog.conversationId })
    .from(auditLog)
    .where(and(gt(auditLog.createdAt, since), inArray(auditLog.action, ["ep_order_sweep_renewal_pending", "ep_order_sweep_renewal_verified", "ep_order_sweep_paid_unconfirmed"])));
  const settled = new Set(rows.filter((r) => r.action !== "ep_order_sweep_renewal_pending").map((r) => String((r.payload as Record<string, unknown>)?.orderNumber)));
  const firstPending = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (r.action !== "ep_order_sweep_renewal_pending") continue;
    const o = String((r.payload as Record<string, unknown>)?.orderNumber);
    if (settled.has(o)) continue;
    const prev = firstPending.get(o);
    if (!prev || r.createdAt < prev.createdAt) firstPending.set(o, r);
  }
  for (const [orderNumber, row] of firstPending) {
    const p = (row.payload ?? {}) as Record<string, unknown>;
    if (!row.agentId || !row.conversationId) continue;
    const r: Renewal = {
      agentId: row.agentId,
      conversationId: row.conversationId,
      environment: (p.environment as EnvKey) || "production",
      orderNumber,
      paymentReference: String(p.paymentReference ?? ""),
      box: (p.box as string) ?? null,
      emirate: (p.emirate as string) ?? null,
      wanted: (p.wanted as string) ?? null,
    };
    const expiry = await expiryFor(r);
    if (expiry && r.wanted && expiry >= r.wanted) {
      out.renewalVerified++;
      await markRenewed(r, expiry);
    } else if (now - row.createdAt.getTime() >= RENEWAL_WAIT_MIN * 60_000) {
      out.paidButNotConfirmed++;
      await flagNotApplied(r, expiry);
    } else {
      out.renewalPending++;
    }
  }
}

export async function sweepEpOrders(opts: { lookbackDays?: number; dryRun?: boolean; orderNumbers?: string[] } = {}): Promise<EpOrderSweepResult & { paidOrders?: number }> {
  const days = Math.min(Math.max(Number(opts.lookbackDays ?? 3), 1), 30);
  const now = Date.now();
  const out: EpOrderSweepResult = { ordersFound: 0, gatewayChecked: 0, confirmed: 0, renewalVerified: 0, renewalPending: 0, paidButNotConfirmed: 0, stillUnpaid: 0, errors: 0 };

  // Per run: the cache holds opened credentials and must not outlive it.
  specCache.clear();
  try {
    return await runSweep(opts, out, now, days);
  } finally {
    specCache.clear();
  }
}

async function runSweep(
  opts: { lookbackDays?: number; dryRun?: boolean; orderNumbers?: string[] },
  out: EpOrderSweepResult,
  now: number,
  days: number
): Promise<EpOrderSweepResult & { paidOrders?: number }> {
  const db = getDb();
  if (!opts.dryRun) await recheckPending(out, now).catch(() => { out.errors++; });

  const saves = await db
    .select()
    .from(apiCalls)
    .where(
      and(
        eq(apiCalls.ok, true),
        inArray(apiCalls.path, SAVE_PATHS),
        gt(apiCalls.createdAt, new Date(now - days * 24 * 60 * 60_000)),
        sql`${apiCalls.createdAt} < ${new Date(now - SETTLE_MIN * 60_000)}`,
        sql`${apiCalls.conversationId} is not null`,
        sql`${apiCalls.responseBody} like '%paymentGateWayResponse%'`
      )
    );

  // The latest order per conversation is the one that matters.
  const latest = new Map<string, Candidate>();
  for (const s of saves) {
    const o = parseOrder(s.responseBody);
    if (!o || !s.agentId || !s.conversationId) continue;
    const prev = latest.get(s.conversationId);
    if (prev && prev.savedAt >= s.createdAt) continue;
    latest.set(s.conversationId, {
      agentId: s.agentId,
      conversationId: s.conversationId,
      savePath: s.path,
      environment: s.environment,
      savedAt: s.createdAt,
      ...o,
      ...parseSaveRequest(s.requestBody),
    });
  }
  if (!latest.size) return out;

  // Already confirmed: a confirm call that came back paid, after the save.
  const convIds = [...latest.keys()];
  const confirms = await db
    .select({ conversationId: apiCalls.conversationId, createdAt: apiCalls.createdAt, responseBody: apiCalls.responseBody })
    .from(apiCalls)
    .where(and(inArray(apiCalls.conversationId, convIds), sql`(${apiCalls.path} ilike '%ConfirmPayment%' or ${apiCalls.path} ilike '%UpdatePayment%')`));
  // And what this sweep has already done.
  const sweptRows = await db
    .select({ conversationId: auditLog.conversationId, action: auditLog.action, payload: auditLog.payload, createdAt: auditLog.createdAt })
    .from(auditLog)
    .where(and(inArray(auditLog.conversationId, convIds), sql`${auditLog.action} like 'ep_order_sweep_%'`));

  // A one-off run can be held to named orders, so one already handled by hand
  // is never sent again.
  const only = new Set((opts.orderNumbers ?? []).filter((o) => /^\d{6,12}$/.test(o)));
  // Asked for named orders and none was valid: do nothing rather than everything.
  if ((opts.orderNumbers?.length ?? 0) > 0 && !only.size) return out;
  const todo: Candidate[] = [];
  for (const c of latest.values()) {
    if (only.size && !only.has(c.orderNumber)) continue;
    if (confirms.some((r) => r.conversationId === c.conversationId && r.createdAt > c.savedAt && isSuccess(r.responseBody))) continue;
    const mine = sweptRows.filter((r) => r.conversationId === c.conversationId && (r.payload as Record<string, unknown>)?.orderNumber === c.orderNumber);
    // Flagged for a person already: asking again changes nothing.
    if (mine.some((r) => r.action === "ep_order_sweep_paid_unconfirmed")) continue;
    // Asked within the hour and it was unpaid: wait. Keeps every order in the
    // rotation without asking about any of them every fifteen minutes.
    if (mine.some((r) => r.action === "ep_order_sweep_unpaid" && now - r.createdAt.getTime() < RECHECK_MIN * 60_000)) continue;
    todo.push(c);
  }
  out.ordersFound = todo.length;
  // Newest first: an order still inside its two-day life can still be completed.
  todo.sort((a, b) => b.savedAt.getTime() - a.savedAt.getTime());

  let paidOrders = 0;
  for (const c of todo.slice(0, MAX_PER_RUN)) {
    const agent = await getAgentById(c.agentId);
    if (!agent) continue;
    const env = (c.environment as EnvKey) || agent.definition.activeEnvironment || "production";

    let gatewayPaid: boolean | null = null;
    if (c.gatewayOrderId) {
      const st = (agent.definition.integrations?.payment?.settings ?? {}) as Record<string, unknown>;
      const apiKey = process.env.NGENIUS_API_KEY ?? "";
      const outletRef = typeof st.outletRef === "string" ? st.outletRef : "";
      const baseUrl = typeof st.baseUrl === "string" ? st.baseUrl : "";
      if (!apiKey || !outletRef || !baseUrl) continue;
      const gw = await gatewayOrderState({ apiKey, outletRef, baseUrl, orderId: c.gatewayOrderId, agentId: c.agentId, conversationId: c.conversationId, environment: env });
      out.gatewayChecked++;
      if (!gw) { out.errors++; continue; }
      if (!gw.paid) {
        out.stillUnpaid++;
        if (!opts.dryRun) {
          await audit({ agentId: c.agentId, conversationId: c.conversationId, actor: "system", action: "ep_order_sweep_unpaid", payload: { orderNumber: c.orderNumber, paymentReference: c.paymentReference, gatewayState: gw.untouched ? "no attempt" : gw.state } });
        }
        continue;
      }
      gatewayPaid = true;
      paidOrders++;
    }
    if (opts.dryRun) continue;

    // The confirm operation, from the same integration that made the save.
    const confirmPath = CONFIRM_FOR[c.savePath]!;
    const hit = await specFor(c.agentId, env, confirmPath);
    const op = hit?.spec.operations.find((o) => o.path === confirmPath && o.method.toUpperCase() === "POST");
    if (!hit || !op) { out.errors++; continue; }
    const live = hit.live;
    const res = await executeOperation(
      live,
      op,
      { body: { referenceNumber: c.orderNumber, paymentReferenceNumber: c.paymentReference, requestSource: "PoBoxAIBot" } },
      undefined,
      { callLog: { agentId: c.agentId, conversationId: c.conversationId, integration: hit.name, environment: env, tool: "reconcile_ep_confirm_payment" } }
    ).catch(() => ({ result: "", isError: true, raw: undefined as string | undefined }));
    const body = res.raw ?? res.result;
    const ref = { orderNumber: c.orderNumber, paymentReference: c.paymentReference };

    if (!res.isError && isSuccess(body)) {
      out.confirmed++;
      await audit({ agentId: c.agentId, conversationId: c.conversationId, actor: "system", action: "ep_order_sweep_confirmed", payload: ref });
      await emitEvent({ type: "payment.completed", agentId: c.agentId, conversationId: c.conversationId, referenceId: c.orderNumber, outcome: "reconciled_paid", attributes: { reconciled: true, source: "ep_order_sweep" } });
      // Then look at the box. Only a moved expiry is a renewal; one that has
      // not moved YET is looked at again on the next runs.
      const r: Renewal = { agentId: c.agentId, conversationId: c.conversationId, environment: env, orderNumber: c.orderNumber, paymentReference: c.paymentReference, box: c.boxNumber, emirate: c.emirateCode, wanted: c.newExpiry };
      const expiry = await expiryFor(r);
      if (expiry && c.newExpiry && expiry >= c.newExpiry) {
        out.renewalVerified++;
        await markRenewed(r, expiry);
      } else {
        out.renewalPending++;
        await audit({ agentId: c.agentId, conversationId: c.conversationId, actor: "system", action: "ep_order_sweep_renewal_pending", payload: { ...ref, box: c.boxNumber, emirate: c.emirateCode, wanted: c.newExpiry, expiry, environment: env } });
      }
    } else if (gatewayPaid) {
      // The money was taken and Emirates Post would not complete it: a person
      // has to. Flagged once; the admin and the SLA dashboard both show it.
      out.paidButNotConfirmed++;
      await audit({ agentId: c.agentId, conversationId: c.conversationId, actor: "system", action: "ep_order_sweep_paid_unconfirmed", payload: { ...ref, response: String(body ?? "").slice(0, 300) } });
      await emitEvent({ type: "sla_breach_detected", agentId: c.agentId, conversationId: c.conversationId, referenceId: c.orderNumber, outcome: "payment_unconfirmed", attributes: { kind: "ep_order", reconciled: false } });
    } else {
      out.stillUnpaid++;
      await audit({ agentId: c.agentId, conversationId: c.conversationId, actor: "system", action: "ep_order_sweep_unpaid", payload: { ...ref, error: res.isError ? String(body ?? "").slice(0, 200) : undefined } });
    }
  }
  return opts.dryRun ? { ...out, paidOrders } : out;
}
