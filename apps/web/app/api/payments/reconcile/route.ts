import { NextRequest, NextResponse } from "next/server";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { resolveAdapters, setPayment, adapterContext } from "@dialog/core";
import { getDb, payments, agents, conversations, cases, escalations, analyticsEvents, auditLog } from "@dialog/db";
import { getAgentById } from "@/lib/agents";
import { ensureAdapters } from "@/lib/registry";
import { pruneApiCalls } from "@/lib/apiCallLog";
import { getCase, saveCase, audit } from "@/lib/conversation";
import { notifyEpglIfLicenceFee } from "@/lib/epglPayment";
import { emitEvent } from "@/lib/analytics";
import { gatewayForPayment } from "@/lib/paymentGateway";
import { sweepEpOrders } from "@/lib/epOrderSweep";
import { timingSafeEqual } from "node:crypto";

export const runtime = "nodejs";

// Thresholds (minutes). Configurable via env for ops tuning.
const PAYMENT_STALE_MIN = Number(process.env.RECONCILE_PAYMENT_MIN ?? 15);
const ABANDON_MIN = Number(process.env.RECONCILE_ABANDON_MIN ?? 30);
const CALLBACK_SLA_MIN = Number(process.env.RECONCILE_CALLBACK_SLA_MIN ?? 240); // 4h
/** How far back to re-ask about a payment we called failed. See 1a. */
const FAILED_RECHECK_MIN = Number(process.env.RECONCILE_FAILED_RECHECK_MIN ?? 24 * 60);

/**
 * Reconciliation + SLA sweep (PRD: transaction recovery & reconciliation; SLA
 * monitoring; journey abandonment). Intended to run on a schedule (cron). Protected
 * by CRON_SECRET when set. Idempotent — re-emitting is guarded by existing events.
 */
export async function POST(req: NextRequest) {
  // Fails CLOSED. This route calls Emirates Post and the card gateway on the
  // platform's own credentials, so it must never run for an anonymous caller —
  // including on an environment where the secret was forgotten. Compared in
  // constant time, as the conversation token is.
  const secret = process.env.CRON_SECRET ?? "";
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 503 });
  const given = Buffer.from(req.headers.get("x-cron-secret") ?? "");
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  ensureAdapters();
  const q = req.nextUrl.searchParams;
  /**
   * ?only=epOrders runs the Emirates Post order sweep (4) and nothing else.
   * Production has never had this route called: a first full run there would
   * also prune a month of API logs and backfill abandonment and SLA events in
   * one go. Those are decisions of their own, not a side effect of finding
   * paid orders.
   */
  if (q.get("only") === "epOrders") {
    const epOrders = await sweepEpOrders({
      lookbackDays: Number(q.get("epOrderDays") ?? process.env.RECONCILE_EP_ORDER_DAYS ?? 3),
      dryRun: q.get("epOrderDryRun") === "1",
      orderNumbers: (q.get("orders") ?? "").split(",").map((o) => o.trim()).filter(Boolean).slice(0, 50),
    }).catch(() => null);
    return NextResponse.json({ ok: epOrders !== null, epOrders });
  }
  const db = getDb();
  const now = Date.now();
  const out = { paymentsChecked: 0, paymentsResolved: 0, paymentsBreached: 0, abandoned: 0, callbackBreaches: 0 };

  // 1) Orphaned payments: still "initiated" past the stale window → ask the
  // gateway for the authoritative status and reconcile; flag a breach if stuck.
  const staleCut = new Date(now - PAYMENT_STALE_MIN * 60_000);
  const stale = await db.select().from(payments).where(and(eq(payments.status, "initiated"), lt(payments.createdAt, staleCut)));
  for (const p of stale) {
    out.paymentsChecked++;
    if (!p.agentId) continue;
    const agent = await getAgentById(p.agentId);
    if (!agent) continue;
    // The gateway that TOOK it, not the agent's default one.
    const gw = gatewayForPayment(agent.definition, p.provider);
    if (!gw) continue;
    let status: "initiated" | "paid" | "failed" = "initiated";
    /** What the gateway said beyond its verdict. Logged, never shown. */
    let detail: string | undefined;
    try {
      // `final`: this sweep is the only place a payment may be written off.
      // A gateway that reports per attempt — UAEPay does — says "failed" of a
      // link the customer can still be standing in front of, and the live poll
      // must not end the payment on it. Fifteen minutes later, here, it can.
      ({ status, detail } = await gw.choice.adapter.getStatus(gw.ctx, { reference: p.reference, final: true }));
    } catch { /* leave as-is, will retry next sweep */ }
    if (status !== "initiated") {
      await db.update(payments).set({ status, updatedAt: new Date() }).where(eq(payments.id, p.id));
      if (p.conversationId) {
        const c = await getCase(p.conversationId);
        if (c) await saveCase(c.caseId, setPayment(c.state, { status }));
      }
      await audit({ agentId: p.agentId, conversationId: p.conversationId ?? undefined, actor: "system", action: `payment_reconciled_${status}`, payload: { reference: p.reference, ...(detail ? { gateway: detail } : {}) } });
      await emitEvent({ type: status === "paid" ? "payment.completed" : "payment.failed", agentId: p.agentId, conversationId: p.conversationId ?? undefined, referenceId: p.reference, outcome: `reconciled_${status}`, attributes: { reference: p.reference, reconciled: true } });
      // The backstop has to include telling Salesforce. This sweep exists for
      // the payments nothing else caught, and a licence fee we found here is
      // exactly one nobody has notified -- the notifier is idempotent, so a
      // webhook or probe that got there first costs nothing.
      if (status === "paid" && p.conversationId) {
        await notifyEpglIfLicenceFee(p.agentId, p.conversationId, p.reference, Number(p.amount ?? 0));
      }
      out.paymentsResolved++;
    } else {
      // Still unresolved past threshold → SLA breach (once per reference).
      const seen = await db.select({ id: analyticsEvents.id }).from(analyticsEvents).where(and(eq(analyticsEvents.type, "sla_breach_detected"), sql`${analyticsEvents.attributes} ->> 'reference' = ${p.reference}`)).limit(1);
      if (!seen.length) {
        await emitEvent({ type: "sla_breach_detected", agentId: p.agentId, conversationId: p.conversationId ?? undefined, referenceId: p.reference, outcome: "payment_stuck", attributes: { reference: p.reference, kind: "payment", ageMinutes: Math.round((now - new Date(p.createdAt).getTime()) / 60000) } });
        out.paymentsBreached++;
      }
    }
  }

  /**
   * 1a) A payment we wrote off, in case it went through afterwards.
   *
   * 3 November, LR-54112: the chat's 2.5-second poll read UAEPay's inquiry as
   * FAILURE seventy seconds in -- "Unable to find order ... for merchant
   * TEST200200014775", a lookup that found nothing rather than a refusal -- and
   * wrote `failed`. The customer then completed the payment on UAEPay's page.
   * Nothing ever asked again: the status route returns the stored verdict once
   * a row leaves `initiated`, the return route skips its probe for the same
   * reason, and the sweep above selects only `initiated`. The money was taken
   * and nobody on this side could find out.
   *
   * So a recent failure is asked once more, and this pass can only UPGRADE:
   * failed to paid, never the reverse. A gateway that says SUCCESS about a
   * payment we called failed is telling us something we got wrong; one that
   * repeats FAILURE changes nothing. Bounded to a day, because a payment is
   * settled or disputed long before that.
   */
  const writtenOffCut = new Date(now - FAILED_RECHECK_MIN * 60_000);
  const writtenOff = await db
    .select()
    .from(payments)
    .where(and(eq(payments.status, "failed"), gt(payments.createdAt, writtenOffCut)));
  for (const p of writtenOff) {
    if (!p.agentId) continue;
    const agent = await getAgentById(p.agentId);
    if (!agent) continue;
    const gw = gatewayForPayment(agent.definition, p.provider);
    if (!gw) continue;
    out.paymentsChecked++;
    let status: "initiated" | "paid" | "failed" = "failed";
    let detail: string | undefined;
    try {
      ({ status, detail } = await gw.choice.adapter.getStatus(gw.ctx, { reference: p.reference, final: true }));
    } catch { continue; }
    if (status !== "paid") continue; // only ever upgrades
    await db.update(payments).set({ status, updatedAt: new Date() }).where(eq(payments.id, p.id));
    if (p.conversationId) {
      const c = await getCase(p.conversationId);
      if (c) await saveCase(c.caseId, setPayment(c.state, { status }));
    }
    await audit({
      agentId: p.agentId,
      conversationId: p.conversationId ?? undefined,
      actor: "system",
      action: "payment_paid_after_being_written_off",
      payload: { reference: p.reference, ...(detail ? { gateway: detail } : {}) },
    });
    await emitEvent({
      type: "payment.completed",
      agentId: p.agentId,
      conversationId: p.conversationId ?? undefined,
      referenceId: p.reference,
      outcome: "reconciled_paid",
      attributes: { reference: p.reference, reconciled: true, wasFailed: true },
    });
    if (p.conversationId) {
      await notifyEpglIfLicenceFee(p.agentId, p.conversationId, p.reference, Number(p.amount ?? 0));
    }
    out.paymentsResolved++;
  }

  /**
   * 1b) EPGL licence fees that have been paid and still not reported.
   *
   * A new licence carries no payment advice when it is created, so the
   * notification is deferred rather than sent against nothing — see
   * paymentAdviceExists. Deferring is only safe if something asks again, and
   * the sweep above cannot: it looks at payments still "initiated", and these
   * are paid. So they are picked up here, by the absence of the audit row that
   * makes the notifier idempotent.
   *
   * Bounded to a week. A fee still unreported after that is not going to be
   * fixed by another attempt, and it should be found by someone reading the
   * deferral audits rather than retried forever.
   */
  const unreportedCut = new Date(now - 7 * 24 * 60 * 60_000);
  const paidUnreported = await db
    .select({ agentId: payments.agentId, conversationId: payments.conversationId, reference: payments.reference, amount: payments.amount })
    .from(payments)
    .where(
      and(
        eq(payments.status, "paid"),
        gt(payments.createdAt, unreportedCut),
        sql`not exists (select 1 from ${auditLog} a where a.conversation_id = ${payments.conversationId}
              and a.action = 'epgl_payment_notified' and a.payload ->> 'reference' = ${payments.reference})`
      )
    );
  for (const p of paidUnreported) {
    if (!p.agentId || !p.conversationId) continue;
    // Not EPGL, or no licence request yet: the notifier decides and returns.
    await notifyEpglIfLicenceFee(p.agentId, p.conversationId, p.reference, Number(p.amount ?? 0));
  }

  // 2) Abandoned journeys: a draft case with a journey set, idle past the window,
  // never completed → emit journey.abandoned once.
  const abandonCut = new Date(now - ABANDON_MIN * 60_000);
  const draftCases = await db
    .select({ conversationId: cases.conversationId, agentId: cases.agentId, state: cases.state, updatedAt: cases.updatedAt })
    .from(cases)
    .where(lt(cases.updatedAt, abandonCut));
  for (const c of draftCases) {
    const st = c.state as { journeyKey?: string | null; status?: string };
    if (!st?.journeyKey || st.status === "submitted" || st.status === "escalated") continue;
    const seen = await db.select({ id: analyticsEvents.id }).from(analyticsEvents).where(and(eq(analyticsEvents.conversationId, c.conversationId), sql`${analyticsEvents.type} in ('journey.abandoned','journey.completed')`)).limit(1);
    if (seen.length) continue;
    await emitEvent({ type: "journey.abandoned", agentId: c.agentId, conversationId: c.conversationId, journeyType: st.journeyKey, outcome: "abandoned", attributes: { journey: st.journeyKey } });
    out.abandoned++;
  }

  // 3) Callback SLA: escalations older than the SLA with no resolution → breach.
  const cbCut = new Date(now - CALLBACK_SLA_MIN * 60_000);
  const oldCallbacks = await db.select().from(escalations).where(lt(escalations.createdAt, cbCut));
  for (const e of oldCallbacks) {
    const seen = await db.select({ id: analyticsEvents.id }).from(analyticsEvents).where(and(eq(analyticsEvents.type, "sla_breach_detected"), sql`${analyticsEvents.attributes} ->> 'escalationId' = ${e.id}`)).limit(1);
    if (seen.length) continue;
    await emitEvent({ type: "sla_breach_detected", agentId: e.agentId, conversationId: e.conversationId, referenceId: e.externalRef ?? undefined, outcome: "callback_overdue", attributes: { escalationId: e.id, kind: "callback", ageMinutes: Math.round((now - new Date(e.createdAt).getTime()) / 60000) } });
    out.callbackBreaches++;
  }

  /**
   * And keep the endpoint log to a month.
   *
   * It is the one table that grows with traffic rather than with customers —
   * the portal screenshot that prompted it shows 83,000 calls — and left alone
   * it becomes the biggest thing in the database and the slowest page in the
   * admin. A month covers every bug list we have worked from. Last, and
   * swallowed: a failed prune must not cost the payment sweep above it.
   */
  /**
   * 4) Emirates Post orders the customer paid and nobody confirmed (PO Box
   * 43567, 18 Dec). Before the prune: it reads the save responses the prune
   * removes. A one-off catch-up may widen the window (?epOrderDays=, capped at
   * 30) or only count what is paid (?epOrderDryRun=1); both are behind the
   * secret above. Swallowed, like the prune: it must not cost the sweeps above.
   */
  const epOrders = await sweepEpOrders({
    lookbackDays: Number(q.get("epOrderDays") ?? process.env.RECONCILE_EP_ORDER_DAYS ?? 3),
    dryRun: q.get("epOrderDryRun") === "1",
  }).catch(() => null);

  const pruned = await pruneApiCalls(Number(process.env.API_LOG_RETENTION_DAYS ?? 30)).catch(() => 0);

  return NextResponse.json({ ok: true, ...out, epOrders, apiCallsPruned: pruned });
}

export async function GET() {
  return NextResponse.json({ info: "POST to run reconciliation (cron). Sweeps orphaned payments, SLA breaches, abandoned journeys." });
}
