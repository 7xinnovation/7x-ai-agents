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

export interface EpOrderSweepResult {
  ordersFound: number;
  gatewayChecked: number;
  confirmed: number;
  /** Confirmed AND the box's expiry has moved to the order's new date. */
  renewalVerified: number;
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

export async function sweepEpOrders(opts: { lookbackDays?: number; dryRun?: boolean; orderNumbers?: string[] } = {}): Promise<EpOrderSweepResult & { paidOrders?: number }> {
  const db = getDb();
  const days = Math.min(Math.max(Number(opts.lookbackDays ?? 3), 1), 30);
  const now = Date.now();
  const out: EpOrderSweepResult = { ordersFound: 0, gatewayChecked: 0, confirmed: 0, renewalVerified: 0, paidButNotConfirmed: 0, stillUnpaid: 0, errors: 0 };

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
  const specCache = new Map<string, { spec: EnvSpec; name: string } | null>();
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
    const key = `${c.agentId}:${env}`;
    if (!specCache.has(key)) {
      const rows = await listIntegrations(c.agentId);
      let found: { spec: EnvSpec; name: string } | null = null;
      for (const r of rows) {
        const s = r.environments[env];
        if (r.enabled && s?.operations?.some((op) => op.path === confirmPath)) { found = { spec: s, name: r.name }; break; }
      }
      specCache.set(key, found);
    }
    const hit = specCache.get(key);
    const op = hit?.spec.operations.find((o) => o.path === confirmPath && o.method.toUpperCase() === "POST");
    if (!hit || !op) { out.errors++; continue; }
    const live: EnvSpec = {
      ...hit.spec,
      authValue: isEncrypted(hit.spec.authValue) ? decryptSecret(hit.spec.authValue) : hit.spec.authValue,
      apiKey: isEncrypted(hit.spec.apiKey) ? decryptSecret(hit.spec.apiKey) : hit.spec.apiKey,
    };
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
      // Then look at the box. Only a moved expiry is a renewal.
      const expiry =
        c.boxNumber && c.emirateCode
          ? await currentExpiry(live, hit.spec.operations, c.boxNumber, c.emirateCode, { agentId: c.agentId, conversationId: c.conversationId, integration: hit.name, environment: env })
          : null;
      const renewed = Boolean(expiry && c.newExpiry && expiry >= c.newExpiry);
      if (renewed) {
        out.renewalVerified++;
        await audit({ agentId: c.agentId, conversationId: c.conversationId, actor: "system", action: "ep_order_sweep_renewal_verified", payload: { ...ref, expiry } });
        // So a customer who comes back reads what happened, not the pay button.
        const [conv] = await db.select({ locale: conversations.locale }).from(conversations).where(eq(conversations.id, c.conversationId)).limit(1);
        await appendMessage(
          c.conversationId,
          "assistant",
          conv?.locale === "ar"
            ? `تم استلام دفعتك وتجديد صندوق البريد. الطلب رقم **${c.orderNumber}**. ستصلك الفاتورة من بريد الإمارات.`
            : `Your payment was received and your PO Box has been renewed. Order **${c.orderNumber}**. Emirates Post will send the invoice.`,
          { source: "ep_order_sweep" }
        );
      } else {
        // Paid, "confirmed", and the box did not move: a person has to finish
        // it. Nothing is said to the customer that we cannot stand behind.
        out.paidButNotConfirmed++;
        await audit({
          agentId: c.agentId,
          conversationId: c.conversationId,
          actor: "system",
          action: "ep_order_sweep_paid_unconfirmed",
          payload: { ...ref, reason: expiry ? "expiry_not_moved" : "expiry_unreadable", expiry, wanted: c.newExpiry, box: c.boxNumber, emirate: c.emirateCode },
        });
        await emitEvent({ type: "sla_breach_detected", agentId: c.agentId, conversationId: c.conversationId, referenceId: c.orderNumber, outcome: "renewal_not_applied", attributes: { kind: "ep_order", reconciled: false } });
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
