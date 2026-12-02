import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { getDb, payments } from "@dialog/db";
import { resolveAdapters, adapterContext, setPayment } from "@dialog/core";
import { getAgentById } from "@/lib/agents";
import { ensureAdapters } from "@/lib/registry";
import { getCase, saveCase, audit } from "@/lib/conversation";
import { gatewayForPayment } from "@/lib/paymentGateway";
import { log } from "@/lib/logger";
import { notifyEpglIfLicenceFee } from "@/lib/epglPayment";
import { onPaymentSettled } from "@/lib/a2a/tasks";

export const runtime = "nodejs";

/**
 * Where a REAL gateway sends the customer back after they pay.
 *
 * N-Genius takes this per order (merchantAttributes.redirectUrl) — nothing is
 * pre-registered with them, so the URL is ours to choose. Without this route the
 * customer would land on a 404 after paying, which reads as a failed payment
 * even though it succeeded.
 *
 * The gateway is asked for the authoritative outcome here rather than trusting
 * the query string: a redirect is customer-controlled and must never be what
 * marks money as received. The chat is already polling /api/payments/status, so
 * this page's only job is to confirm and hand control back.
 */
const RET_STR = {
  en: {
    paid: "Payment successful",
    pending: "Payment is still processing",
    failed: "Payment was not completed",
    backPaid: "Returning you to the chat…",
    backOther: "You can close this window and return to the chat.",
  },
  ar: {
    paid: "تم الدفع بنجاح",
    pending: "لا تزال عملية الدفع قيد المعالجة",
    failed: "لم تكتمل عملية الدفع",
    backPaid: "جارٍ إعادتك إلى المحادثة…",
    backOther: "يمكنك إغلاق هذه النافذة والعودة إلى المحادثة.",
  },
} as const;

/**
 * UAE Pay concatenates its result onto the landing URL, which we end in
 * `?response=` (see landingUrl in the adapter). What follows is theirs to
 * format, so the payment is found by the first UUID anywhere in the query —
 * our merchantRequestId is the only UUID they send back. Only a lookup key:
 * the outcome still comes from the inquiry API below.
 */
function uuidIn(search: string): string {
  let s = search;
  try { s = decodeURIComponent(search); } catch { /* use it raw */ }
  return s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0]?.toLowerCase() ?? "";
}

export async function GET(req: NextRequest) {
  // N-Genius appends its own order reference; accept the common spellings.
  const q = req.nextUrl.searchParams;
  /**
   * Every gateway names this differently, and the customer lands here either
   * way. UAEPay returns `merchantRequestId` — which is the reference we gave
   * it, and the one the payment row is keyed by.
   */
  const reference =
    q.get("ref") ?? q.get("reference") ?? q.get("orderReference") ?? q.get("merchantRequestId") ?? uuidIn(req.nextUrl.search);
  const locale: "en" | "ar" = q.get("lang") === "ar" ? "ar" : "en";
  const t = RET_STR[locale];

  let status: "initiated" | "paid" | "failed" = "initiated";
  /** What the gateway said beyond its verdict. Logged, never shown. */
  let detail: string | undefined;
  if (reference) {
    const db = getDb();
    const [pay] = await db
      .select({ status: payments.status, agentId: payments.agentId, conversationId: payments.conversationId, provider: payments.provider, amount: payments.amount })
      .from(payments)
      .where(eq(payments.reference, reference))
      .limit(1);
    if (pay) {
      status = pay.status;
      if (status === "initiated" && pay.agentId) {
        try {
          const agent = await getAgentById(pay.agentId);
          if (agent) {
            ensureAdapters();
            // The gateway that TOOK it, not the agent's default one.
            const gw = gatewayForPayment(agent.definition, pay.provider);
            if (gw) ({ status, detail } = await gw.choice.adapter.getStatus(gw.ctx, { reference }));
          }
        } catch (err) {
          log.error("payment_return_probe_failed", err, { reference });
        }
        if (status !== "initiated") {
          await db.update(payments).set({ status, updatedAt: new Date() }).where(eq(payments.reference, reference));
          if (pay.conversationId) {
            const c = await getCase(pay.conversationId);
            if (c) await saveCase(c.caseId, setPayment(c.state, { status }));
          }
          await audit({
            agentId: pay.agentId,
            conversationId: pay.conversationId ?? undefined,
            actor: "system",
            action: `payment_${status}_on_return`,
            payload: { reference, ...(detail ? { gateway: detail } : {}) },
          });
          /**
           * THE RETURN IS WHERE UAE PAY'S MONEY IS CONFIRMED, SO IT TELLS EPGL (2026-11-19).
           *
           * The notification used to hang off the status poll and the webhook.
           * Since UAE Pay is no longer polled (they asked us to wait for the
           * redirect), this route is the first to see it paid — and then the
           * poll finds the row already "paid" and returns early. LR-54539 was
           * paid, shown as paid in the chat, and left "Pending Payment" /
           * "Unpaid" in Salesforce until the sweep. Both calls are idempotent.
           */
          if (status === "paid" && pay.conversationId) {
            await notifyEpglIfLicenceFee(pay.agentId, pay.conversationId, reference, Number(pay.amount ?? 0));
            void onPaymentSettled(pay.conversationId).catch(() => {});
          }
        }
      }
    }
  }

  const headline = status === "paid" ? t.paid : status === "failed" ? t.failed : t.pending;
  const sub = status === "paid" ? t.backPaid : t.backOther;
  const colour = status === "paid" ? "#728a7b" : status === "failed" ? "#b4433a" : "#505b71";
  const dir = locale === "ar" ? "rtl" : "ltr";

  const html = `<!doctype html><html lang="${locale}" dir="${dir}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${headline}</title><style>
body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;
font-family:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif;background:#f9f8f5;color:#071e2c}
.card{background:#fff;border:0;border-radius:24px;padding:32px 36px;text-align:center;max-width:380px;box-shadow:0 2px 6px rgba(2,0,29,.06),0 14px 28px -10px rgba(20,40,60,.3)}
h1{font-size:18px;margin:0 0 8px;color:${colour}}p{margin:0;font-size:14px;color:#505b71;line-height:1.6}
</style></head><body><div class="card"><h1>${headline}</h1><p>${sub}</p></div>
${status === "paid" ? `<script>setTimeout(function(){window.close();},1600);</script>` : ""}
</body></html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * The same page when the gateway redirects with a POST.
 *
 * UAEPay's guide describes the redirect as "the result in the query string" and
 * leaves the method to the reader; a 307/308 keeps the method of the form that
 * triggered it. Whichever way the customer arrives, the query string names the
 * payment and the gateway is asked for the truth — so a POST is answered
 * exactly as a GET rather than with a 405 over a payment that succeeded.
 */
export async function POST(req: NextRequest) {
  return GET(req);
}
