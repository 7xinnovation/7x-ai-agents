/**
 * TEST-ONLY simulated UAE PASS persona for the NXN agent.
 *
 * Active only when UAE PASS mock mode is on (UAEPASS_MOCK=1): the mock callback
 * signs everyone in as "uaepass-mock-001", and this gives that persona a couple
 * of existing PO Boxes so the signed-in flows (Account Pulse, renewal, manage,
 * status) have real account data to work with instead of asking for a box
 * number. It is keyed to the mock sub, so a real signed-in customer (whose
 * userRef is their own UAE PASS sub) never sees this canned data.
 */
export const MOCK_PERSONA_SUB = "uaepass-mock-001";
export const MOCK_PERSONA_NAME = "Ahmed Al Mansoori";
/** The Emirates ID UAE Pay's UAT accepts in its own examples — a test number, never a person's. */
export const MOCK_PERSONA_EID = "784199983926421";
// Contact details on the customer profile (Round-2 feedback FB-1374/FB-1395:
// with UAE PASS sign-in, mobile + email come from the profile — never re-asked).
export const MOCK_PERSONA_CONTACT = { mobile: "+971 50 555 0142", email: "ahmed.almansoori@example.ae" };

export interface MockBox {
  box: string;
  emirate: string;
  branch: string;
  bundle: string;
  rate: string; // standard published annual rate
  /** Days from today (Dubai) to the box's expiry; negative = already expired. */
  expiryOffsetDays: number;
  /** "09 Jan 2027", worked out from expiryOffsetDays on every read. */
  readonly expiry: string;
  /** Same date, ISO — drives the simulated renewal details. */
  readonly expiryIso: string;
  autoRenew: boolean;
  savedCard?: string;
}

/**
 * The boxes' expiries are RELATIVE TO TODAY (10 Dec 2026). They used to be fixed
 * dates (19 Aug 2026 and 03 Feb 2026), and by December both boxes had expired:
 * the "active box, renewal due" case PMO's team tests through the A2A sandbox
 * was gone, and the "expired" box sat ten months past its expiry. Offsets keep
 * the two cases what they were written to be, whatever the date.
 */
function dubaiToday(): Date {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return new Date(`${ymd}T00:00:00Z`);
}
export function mockExpiryIso(offsetDays: number): string {
  const d = dubaiToday();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}
function mockExpiryLabel(offsetDays: number): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric" }).format(new Date(`${mockExpiryIso(offsetDays)}T00:00:00Z`));
}
function mockBox(b: Omit<MockBox, "expiry" | "expiryIso">): MockBox {
  return {
    ...b,
    get expiry() { return mockExpiryLabel(b.expiryOffsetDays); },
    get expiryIso() { return mockExpiryIso(b.expiryOffsetDays); },
  };
}

// The first two boxes are the original pair, and the tests index them: one
// ACTIVE, due for renewal in about a month, with auto-renewal OFF + no saved
// card (exercises the full renewal + save-card/auto-renew consent path), and one
// recently EXPIRED (within the grace period) with auto-renewal ON + a saved card
// (exercises the "already set to auto-renew" shortcut FB-1168 AND the
// grace-period expiry calculation FB-1427 — an expired box must still get a
// full year of renewal).
//
// Three more since 15 December 2026, asked for by PMO's team testing through
// the A2A sandbox ("more PO Boxes for further testing"): a box due THIS WEEK
// with a card on file, a box renewed EARLY on the dearest bundle with
// auto-renewal already on, and a box that expired DAYS ago on the cheapest
// bundle. Five boxes, four emirates, three bundles. Appended, never reordered.
export const MOCK_PERSONA_BOXES: MockBox[] = [
  mockBox({ box: "50500", emirate: "Dubai", branch: "Al Barsha Post Office", bundle: "MyHome", rate: "AED 695 / year", expiryOffsetDays: 30, autoRenew: false }),
  mockBox({ box: "33417", emirate: "Abu Dhabi", branch: "Khalidiya Post Office", bundle: "MyBox", rate: "AED 300 / year", expiryOffsetDays: -20, autoRenew: true, savedCard: "Visa ending 4242" }),
  mockBox({ box: "61208", emirate: "Sharjah", branch: "Sharjah Central Post Office", bundle: "MyHome", rate: "AED 695 / year", expiryOffsetDays: 7, autoRenew: false, savedCard: "Mastercard ending 1881" }),
  mockBox({ box: "27845", emirate: "Dubai", branch: "Deira Post Office", bundle: "MyHome Intensive", rate: "AED 995 / year", expiryOffsetDays: 120, autoRenew: true }),
  mockBox({ box: "48190", emirate: "Ajman", branch: "Ajman Post Office", bundle: "MyBox", rate: "AED 300 / year", expiryOffsetDays: -5, autoRenew: false }),
];

/**
 * System-prompt context describing the signed-in persona + its PO Boxes, so the
 * model uses the boxes on file across every authenticated flow without asking.
 */
/**
 * `autoRenew` overrides the boxes' auto-renewal with what this conversation has
 * switched (2026-10-15). Without it the persona read "auto-renewal OFF" on every
 * turn after the customer had switched it on, and the agent switched it on
 * again on each "thanks" and "goodbye", restating the confirmation each time.
 */
export function mockPersonaContext(autoRenew?: Record<string, boolean>): string {
  const lines = MOCK_PERSONA_BOXES.map((b, i) => {
    const on = autoRenew && b.box in autoRenew ? autoRenew[b.box]! : b.autoRenew;
    return (
      `${i + 1}) PO Box ${b.box}, ${b.emirate} — ${b.branch}, ${b.bundle} bundle (${b.rate}), expires ${b.expiry}, ` +
      `auto-renewal ${on ? "ON" : "OFF"}, ${b.savedCard ? `card on file (${b.savedCard})` : "no saved card"}.`
    );
  }).join(" ");
  return (
    `The signed-in customer is ${MOCK_PERSONA_NAME}. Contact on the customer profile: mobile ${MOCK_PERSONA_CONTACT.mobile}, email ${MOCK_PERSONA_CONTACT.email} — when a journey needs a contact phone or email, record THESE with collect_field and ask the customer only to confirm them; NEVER ask them to type their mobile number or email. ` +
    `Usual branch: ${MOCK_PERSONA_BOXES[0]!.branch} — when presenting branches you may highlight it with a badge (e.g. "Your usual branch"), but never pre-select it. ` +
    `PO Boxes on file: ${lines} ` +
    "This is a TEST account. For questions about THESE existing boxes — account questions, status checks, renewals of a box on file, the Account Pulse, or managing a box — treat the details above as authoritative account data (no external lookup needed) and use each box's standard annual rate as its renewal price; use these boxes immediately without asking for the box number or emirate, and when more than one applies let the customer pick. " +
    "This does NOT apply to renting a NEW box: for a new PO Box rental you MUST use the live Emirates Post tools (Rental/Bundle, Rental/BoxLocations, Rental/FreeBoxes, Rental/ExpiryDates) to fetch the real bundles, branches, available box numbers and dates — never invent them."
  );
}

/**
 * TEST-ONLY response simulation for the mock persona.
 *
 * Some real Emirates Post operations can't work for the mock persona because it
 * has no live EP backend session and its boxes aren't real staging records:
 *  - Rental/FreeBoxes needs an authenticated EP session → 401 (the agent then
 *    dead-ends asking for a one-time passcode).
 *  - Guest/Renewal/Details + Guest/Renewal/Pricing error on the fake box number,
 *    so renewal can't show a price.
 * When the mock persona is signed in we substitute realistic, self-consistent
 * responses for exactly these ops so the whole demo (new box + renewal) flows.
 * Everything else still hits the real API. Keyed to the mock persona only — a
 * real customer never gets simulated data.
 */
/** The current expiry year of the persona box on this bundle (box 50500's when none matches). */
function mockBaseYear(bundleId = ""): number {
  const b = (bundleId && MOCK_PERSONA_BOXES.find((x) => bundleIdFor(x) === bundleId || rateForBundleId(bundleId) === annualRateFor(x))) || MOCK_PERSONA_BOXES[0]!;
  return parseInt(b.expiryIso.slice(0, 4), 10);
}

function mockBoxByNumber(box: string): MockBox | undefined {
  return MOCK_PERSONA_BOXES.find((b) => b.box === String(box ?? "").trim());
}
function bundleIdFor(b: MockBox): string {
  return /intensive/i.test(b.bundle) ? "MYHOMEINT" : /mybox/i.test(b.bundle) ? "MYBOX1" : "MYHOME3";
}
function annualRateFor(b: MockBox): number {
  const m = b.rate.match(/(\d[\d,]*)/);
  return m ? parseInt(m[1]!.replace(/,/g, ""), 10) : 695;
}
function rateForBundleId(bundleId: string): number {
  // Emirates Post's own ids too: MyBox is "IN", MyHome Instant "MYHOMEF".
  return /intensive|^MYHOMEF$/i.test(bundleId) ? 995 : /mybox|^IN$/i.test(bundleId) ? 300 : 695;
}
// Deterministic 5-digit box numbers (stable across refreshes; no Math.random).
function seededBoxNumbers(seed: string, n: number): string[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
  const base = 10000 + (Math.abs(h) % 89000);
  return Array.from({ length: n }, (_, i) => String(base + i * 13 + (i % 5)));
}

/**
 * Reserved PO Box numbers for STAGING testing.
 *
 * Emirates Post staging has no real box availability to offer: Rental/FreeBoxes
 * needs a live EP session we do not hold, and there is no inventory behind it
 * anyway. Without something to select, every rental journey stops at the box-number
 * step and cannot be tested end to end.
 *
 * These numbers are deterministic per branch + bundle, so the same branch always
 * offers the same boxes (a tester can re-run a scenario and get the same result),
 * and `page` walks further into the list so "Refresh" shows a different set.
 *
 * Staging only — the caller gates this on the agent's activeEnvironment, so it
 * disappears by itself when an agent is switched to production.
 */
export function stagingTestBoxNumbers(
  bundleId: string,
  locationId: string,
  page = 0,
  count = 10
): string[] {
  const all = seededBoxNumbers(`staging|${bundleId}|${locationId}`, count * 6);
  const start = (page * count) % Math.max(all.length - count, 1);
  return all.slice(start, start + count);
}

/** Simulate a mock EP response for the ops that can't hit the real API; null = not simulated. */
/** The last simulated renewal order, so the simulated confirm can answer for it. */
let lastSimulatedOrder: { ref: string; amount: number } | null = null;
/**
 * Every simulated guest order by its reference (7 Dec 2026). The confirm read
 * only the LAST order, so two test conversations renewing at the same time had
 * the second's confirm answer with the first's amount and reference; the route
 * rightly refused it and the renewal looked unrecorded.
 */
const simulatedOrders = new Map<string, { ref: string; amount: number }>();
function referenceIn(inp: Record<string, unknown>): string {
  const flat = JSON.stringify(inp ?? {});
  return flat.match(/sim-[a-z0-9]+|SIM\d{8}/i)?.[0] ?? "";
}

/**
 * THE PAYABLE SANDBOX (2026-10-14).
 *
 * The simulation above was written for a laptop demo: the save points at an
 * N-Genius page nobody can pay on, and the confirm answers "paid" regardless.
 * An integrator testing the PO Box journeys over the A2A doorway needs the
 * opposite — an order whose payment can actually be made, and a confirm that
 * tells the truth about it — and needs the two Emirates Post calls that were
 * never simulated at all (Rental/Select, which reserves the box, and
 * Rental/Save, which creates the order) because a new rental stops dead
 * without them.
 *
 * So with a context the simulation becomes payable: Select returns a hold with
 * a price breakdown in Emirates Post's own shape; Save creates a `payments` row
 * and points the pay button at OUR mock checkout, which settles that row
 * through the signed webhook like a real gateway would; and the confirm reads
 * the row and answers paid only when it is. Without a context everything
 * behaves exactly as before — the demo persona keeps its demo.
 */
export interface SimulationContext {
  payable: true;
  conversationId?: string;
  agentId?: string;
  locale?: string;
  /** What this bundle rents for over `years`, from the live price book when it is known. */
  rentFor?: (bundleId: string, years: number) => number | null;
  /**
   * The signed-in customer chose UAE PAY (2026-12-15). The simulated save then
   * opens a REAL UAE Pay payment on the agent's uaepay binding — UAE Pay's UAT,
   * for the sandbox — instead of the mock checkout, so an integrator can test
   * the federal payment end to end. The card stays on the mock checkout:
   * Emirates Post's N-Genius outlet cannot be reached without their session.
   */
  uaePay?: () => boolean;
  /**
   * UAE PAY is the only way to pay on this agent (31 December 2026): a UAE Pay
   * payment that cannot be opened is reported without offering the card.
   */
  uaePayOnly?: boolean;
}

/** Fixed sandbox fees, stated as such in the response. */
const SANDBOX_REGISTRATION_FEE = 70;
const SANDBOX_AGENT_FEE = 50;
const SANDBOX_KEY_DELIVERY_FEE = 30;

/** The public origin, so a payment link in a tool result is complete wherever it is read. */
function publicOrigin(): string {
  const pin = process.env.PUBLIC_APP_URL || process.env.NEXT_PUBLIC_DIALOG_HOST || "";
  if (/^https?:\/\//i.test(pin)) {
    try {
      return new URL(pin).origin;
    } catch {
      /* fall through */
    }
  }
  return "";
}

function yearsUntil(iso: string | undefined): number {
  const t = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(t)) return 1;
  const years = Math.round((t - Date.now()) / (365.2425 * 24 * 60 * 60 * 1000));
  return Math.min(Math.max(years, 1), 20);
}

/** A reference nobody will mistake for Emirates Post's: SBX, the time, four random characters. */
function sandboxReference(prefix: string): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

/**
 * Open a payment on OUR books for a simulated order, and hand back the link the
 * pay button should carry. The row is what the mock checkout settles and what
 * the confirm reads; it is also what the receipt and the audit trail are built
 * from, so a sandbox purchase leaves the same records a real one does.
 */
type OpenedPayment = { reference: string; url: string; provider: "sandbox" | "uaepay" };

async function openSandboxPayment(ctx: SimulationContext, amount: number, opts: { uaePay: boolean; orderNo: string }): Promise<OpenedPayment | { error: string } | null> {
  if (!ctx.conversationId) return null;
  try {
    const { getCase } = await import("./conversation");
    const { getDb, payments } = await import("@dialog/db");
    const c = await getCase(ctx.conversationId);
    if (!c) return null;
    if (opts.uaePay) {
      const real = await openUaePaySandboxPayment(ctx, amount, c, opts.orderNo);
      // A sandbox agent whose uaepay binding is the mock gateway (no real
      // binding to copy) pays UAE PAY on the mock checkout, as before.
      if (real) return real;
    }
    const reference = sandboxReference("SBX");
    await getDb()
      .insert(payments)
      .values({
        caseId: c.caseId,
        conversationId: ctx.conversationId,
        agentId: ctx.agentId ?? c.agentId,
        reference,
        amount,
        currency: "AED",
        status: "initiated",
        provider: "sandbox",
      });
    const lang = ctx.locale === "ar" ? "ar" : "en";
    const url = `${publicOrigin()}/api/payments/mock-checkout?ref=${encodeURIComponent(reference)}&caseId=${encodeURIComponent(c.caseId)}&lang=${lang}`;
    return { reference, url, provider: "sandbox" };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * A REAL UAE Pay payment for a simulated order (2026-12-15).
 *
 * The sandbox agent carries NXN's own uaepay binding — UAE Pay's UAT merchant —
 * so the payment is opened through the same adapter the live agents use: a row
 * on our books with provider "uaepay", keyed by the merchantRequestId, and UAE
 * Pay's hosted page as the link. UAE Pay's redirect lands on /api/payments/
 * return, which asks their inquiry API and marks the row paid; the simulated
 * confirm then reads that row, and an A2A task waiting on it continues by
 * itself. Nothing about the payment is simulated except the order behind it.
 *
 * Returns null when the agent has no real uaepay binding (the caller falls
 * back to the mock checkout) and throws when UAE Pay refuses the payment, so
 * the save reports the refusal instead of handing out a dead link.
 */
async function openUaePaySandboxPayment(
  ctx: SimulationContext,
  amount: number,
  c: { caseId: string; agentId: string; state: { data: Record<string, unknown> } },
  orderNo: string
): Promise<OpenedPayment | null> {
  const { getAgentById } = await import("./agents");
  const { ensureAdapters } = await import("./registry");
  const { resolveAdapters, adapterContext } = await import("@dialog/core");
  const { VERIFIED_EID_KEY } = await import("./conversation");
  const { getDb, payments } = await import("@dialog/db");
  const agent = await getAgentById(ctx.agentId ?? c.agentId);
  if (!agent) return null;
  const def = agent.definition;
  const binding = def.integrations.paymentGateways?.uaepay;
  if (!binding || String(binding.provider).toLowerCase() !== "uaepay") return null;
  ensureAdapters();
  const choice = resolveAdapters(def).paymentFor?.("uaepay");
  if (!choice) return null;
  const s = (k: string) => {
    const v = c.state.data[k];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  // The persona's identity, as the mock UAE PASS callback wrote it on the case;
  // the test Emirates ID UAE Pay's own examples use when nothing is on file.
  const emiratesId = s(VERIFIED_EID_KEY) ?? MOCK_PERSONA_EID;
  const name = [s("subscriber_first_name"), s("subscriber_last_name")].filter(Boolean).join(" ") || s("contact_name") || MOCK_PERSONA_NAME;
  const opened = await choice.adapter.initiate(adapterContext(def, choice.binding), {
    caseId: c.caseId,
    amount,
    currency: "AED",
    description: `Emirates Post PO Box sandbox order ${orderNo}`,
    email: s("subscriber_email") ?? s("contact_email") ?? MOCK_PERSONA_CONTACT.email,
    locale: ctx.locale === "ar" ? "ar" : "en",
    customer: { name, emiratesId, mobile: s("subscriber_mobile") ?? s("contact_phone") ?? MOCK_PERSONA_CONTACT.mobile },
  });
  if (!opened.link) throw new Error("UAE Pay returned no payment link");
  await getDb()
    .insert(payments)
    .values({
      caseId: c.caseId,
      conversationId: ctx.conversationId,
      agentId: agent.id,
      reference: opened.reference,
      amount,
      currency: "AED",
      status: opened.status,
      provider: String(choice.binding?.provider ?? "uaepay"),
    })
    .onConflictDoNothing();
  return { reference: opened.reference, url: opened.link, provider: "uaepay" };
}

/** Has the sandbox payment behind this order been made? Reads the row the checkout settles. */
async function sandboxPaymentState(
  ctx: SimulationContext,
  reference: string | null
): Promise<{ reference: string; amount: number; paid: boolean } | null> {
  if (!ctx.conversationId) return null;
  try {
    const { getDb, payments } = await import("@dialog/db");
    const { and, eq, desc, inArray } = await import("drizzle-orm");
    const db = getDb();
    const rows = reference
      ? await db.select().from(payments).where(eq(payments.reference, reference)).limit(1)
      : await db
          .select()
          .from(payments)
          // The mock checkout's row, or UAE Pay's (2026-12-15): both settle to this table.
          .where(and(eq(payments.conversationId, ctx.conversationId), inArray(payments.provider, ["sandbox", "uaepay"])))
          .orderBy(desc(payments.createdAt))
          .limit(1);
    const row = rows[0];
    if (!row) return null;
    return { reference: row.reference, amount: Number(row.amount), paid: row.status === "paid" };
  } catch {
    return null;
  }
}

export async function simulateNxnMockOp(
  toolName: string,
  input: Record<string, unknown>,
  ctx?: SimulationContext
): Promise<{ result: string; isError?: boolean; raw?: string } | null> {
  const t = toolName.toLowerCase();
  const inp = (input ?? {}) as Record<string, any>;
  const ok = (body: unknown) => ({ result: `HTTP 200 OK\n${JSON.stringify(body)}`, isError: false, raw: JSON.stringify(body) });
  const bodyOf = (): Record<string, any> => {
    let body: any = inp.body ?? inp;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        body = {};
      }
    }
    return body || {};
  };

  if (ctx?.payable) {
    // Reserve the box. Emirates Post's own field names, including their typo in
    // the expiry key, because the hold parser downstream reads exactly those.
    if (/rental_select$/i.test(t)) {
      const body = bodyOf();
      const bundleId = String(body.bundleId ?? body.BundleId ?? "").trim() || "IN";
      const expiry = String(body.poBoxExpiryDate ?? body.PoBoxExpiryDate ?? "");
      const years = yearsUntil(expiry);
      const rent = ctx.rentFor?.(bundleId, years) ?? rateForBundleId(bundleId) * years;
      const minimumAmount = rent + SANDBOX_REGISTRATION_FEE;
      const holdExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      const line = (serviceType: string, totalAmount: number, serviceCriteria: string) => ({
        bundleID: bundleId,
        serviceType,
        totalAmount,
        serviceCriteria,
      });
      return ok({
        isSuccess: true,
        simulated: true,
        payload: {
          subscriptionReferenceNumber: sandboxReference("SBXHOLD"),
          subcsriptionReferenceNumberExpiryDate: holdExpiry,
          minimumAmount,
          poBoxExpiryDate: expiry || new Date(Date.now() + years * 365.2425 * 24 * 60 * 60 * 1000).toISOString(),
          uniqueBoxID: String(body.uniqueBoxID ?? body.uniqueBoxId ?? body.boxNumber ?? ""),
          priceDetails: [
            line("RENT", rent, "M"),
            line("NEW-REG", SANDBOX_REGISTRATION_FEE, "M"),
            line("AGENT", SANDBOX_AGENT_FEE, "I"),
            line("AGENT", SANDBOX_AGENT_FEE, "A"),
            line("KEY-DELIVERY", SANDBOX_KEY_DELIVERY_FEE, "A"),
          ],
        },
      });
    }
    // Create the order and open its payment — on our checkout, where it can be made.
    if (/(rental_save|guest_renewal_save)$/i.test(t)) {
      const body = bodyOf();
      const total =
        Number(body.totalAmount ?? body.amount ?? 0) ||
        rateForBundleId(String(body.newBundleId ?? body.NewBundleId ?? body.bundleId ?? ""));
      // UAE PAY, from the customer's recorded choice or the flag the save
      // patch stamped (Emirates Post's paymentProvider: 0 N-Genius, 1 UAE Pay).
      const wantUaePay = Boolean(ctx.uaePay?.()) || Number((body.paymentProperties as Record<string, unknown> | undefined)?.paymentProvider) === 1;
      const orderNo = `SBX${Date.now().toString().slice(-8)}`;
      const opened = await openSandboxPayment(ctx, total, { uaePay: wantUaePay, orderNo });
      if (opened && "error" in opened) {
        // UAE Pay refused or could not be reached: the model is told, so the
        // customer hears what happened and is offered the card — never a link
        // that will not open. The order was not created.
        return {
          result:
            ctx.uaePayOnly
              ? `UAE PAY COULD NOT BE STARTED (sandbox): ${opened.error}. NOTHING has been saved or charged. Tell the customer in one or two short sentences that the UAE PAY payment could not be opened just now and that nothing has been charged, and offer to try again in a moment. UAE PAY is the only way to pay on this agent: do NOT offer the card.`
              : `UAE PAY COULD NOT BE STARTED (sandbox): ${opened.error}. NOTHING has been saved or charged. Tell the customer in one or two short sentences that the UAE PAY payment could not be opened just now, and offer to pay with the card instead — if they agree, record collect_field(payment_method, gateway) and send the save again.`,
          isError: true,
        };
      }
      const ref = opened?.reference ?? sandboxReference("SBX");
      const url = opened?.url ?? `${publicOrigin()}/api/payments/mock-checkout?ref=${encodeURIComponent(ref)}`;
      const onUaePay = opened?.provider === "uaepay";
      lastSimulatedOrder = { ref, amount: total };
      return ok({
        isSuccess: true,
        simulated: true,
        payload: {
          orderNo,
          totalAmount: total,
          // Which gateway the payment is open on, in Emirates Post's own terms.
          paymentProvider: onUaePay ? 1 : 0,
          paymentGateWayResponse: {
            referenceNumber: ref,
            paymentUrl: url,
            amount: { value: Math.round(total * 100), currencyCode: "AED" },
            ...(onUaePay
              ? { gateway: "UAEPAY", note: "A real UAE Pay (UAT) payment: complete it on the payment page; the confirm reads its outcome." }
              : { niOrderResult: { _id: `urn:order:${ref}`, reference: ref, amount: { value: Math.round(total * 100), currencyCode: "AED" } } }),
          },
        },
      });
    }
    // Has it been paid? The truth, from the row the checkout settles.
    if (/(updatepayment|confirmpayment)/i.test(t)) {
      const body = bodyOf();
      const named =
        String(inp.paymentReferenceNo ?? inp.PaymentReferenceNo ?? body.referenceNumber ?? body.paymentReferenceNo ?? body.paymentRefNo ?? "").trim() || null;
      const state = (await sandboxPaymentState(ctx, named)) ?? (lastSimulatedOrder ? { reference: lastSimulatedOrder.ref, amount: lastSimulatedOrder.amount, paid: false } : null);
      return ok({
        isSuccess: true,
        simulated: true,
        payload: {
          isPaymentSuccess: Boolean(state?.paid),
          amountPaid: state?.paid ? state.amount : 0,
          referenceNumber: state?.reference ?? named ?? "",
          paymentDetails: state?.paid
            ? { amountPaid: state.amount, paymentRefNo: state.reference, simulated: true }
            : { simulated: true, paymentStatus: 2, note: "No payment has been made for this order yet. The customer pays on the payment page the save returned." },
        },
      });
    }
  }

  if (t.includes("rental_freeboxes")) {
    const bundleId = String(inp.BundleId ?? inp.bundleId ?? "");
    const locationId = String(inp.LocationId ?? inp.locationId ?? "");
    const boxes = seededBoxNumbers(`${bundleId}|${locationId}`, 12);
    return ok({
      success: true, simulated: true, count: boxes.length,
      availableBoxNumbers: boxes,
      freeBoxes: boxes.map((b) => ({ boxNumber: b, available: true })),
    });
  }

  if (t.includes("guest_renewal_details")) {
    // Echo the box number the customer actually entered (guests type an arbitrary
    // box, e.g. 5200); fall back to a known mock box for the bundle/rate. A box
    // on file returns its REAL expiry (box 33417 is expired — FB-1427: the
    // grace-period rule must produce a correct, at-least-one-year new expiry).
    const reqBox = String(inp.BoxNumber ?? inp.boxNumber ?? "").trim();
    const matched = mockBoxByNumber(reqBox);
    const b = matched ?? MOCK_PERSONA_BOXES[0]!;
    const currentExpiry = b.expiryIso;
    return ok({
      success: true, simulated: true,
      payload: {
        poBoxRenewalDetails: {
          boxNumber: reqBox || b.box,
          emirateCode: String(inp.EmirateCode ?? inp.emirateCode ?? ""),
          bundleId: bundleIdFor(b),
          bundleName: b.bundle,
          currentExpiryDate: `${currentExpiry}T00:00:00`,
          isRenewable: true,
          autoRenew: b.autoRenew,
          annualPrice: annualRateFor(b),
          // Shaped as Emirates Post's is (7 Dec 2026): the integration reads the
          // box's bundle from poBoxSubscriptionDetails.bundle to correct a pricing
          // call, and without it a renewal priced before its details were read
          // quoted MyHome's AED 695 for the MyBox box in the suite's S5.
          poBoxSubscriptionDetails: { bundle: bundleIdFor(b), bundleDesc: b.bundle, currentExpiryDate: `${currentExpiry}T00:00:00`, rentType: "Personal" },
          // The holder, masked the way Emirates Post masks it for a guest (7 Dec
          // 2026): without this the identity line read "registered to , is that
          // you?" in the end-to-end suite. A masked value is never a subscriber.
          customerKYC: { firstName: "A****", lastName: "A* M*******", email: "a****@e******.ae", mobileNumber: "+971 5* *** *142" },
        },
      },
    });
  }

  if (t.includes("guest_renewal_pricing")) {
    let body: any = inp.body ?? inp;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
    body = body || {};
    const bundleId = String(body.newBundleId ?? body.NewBundleId ?? body.bundleId ?? "");
    const expiryDate = String(body.expiryDate ?? body.ExpiryDate ?? "");
    const yr = parseInt((expiryDate.match(/(\d{4})/) ?? [])[1] ?? "0", 10);
    const baseYear = mockBaseYear(bundleId);
    const years = Math.min(Math.max(yr > baseYear ? yr - baseYear : 1, 1), 10);
    const rate = rateForBundleId(bundleId);
    const total = rate * years;
    return ok({
      success: true, simulated: true, currency: "AED",
      numberOfYears: years, annualPrice: rate,
      totalPrice: total, price: total, amount: total, expiryDate,
    });
  }

  /**
   * THE SAVE AND THE CONFIRM, SIMULATED (2026-10-11), so the one-tap renewal can
   * be seen end to end on a laptop. Emirates Post's staging refuses
   * Guest/Renewal/Save for the mock boxes, and without a save there is no
   * payment page to put behind the pay button. The simulated order points at
   * N-Genius's UAT page with a code that page will not know: the card renders
   * and opens, the payment itself cannot be made here. The confirm then answers
   * paid, as a demo needs. Both are marked simulated and reach the mock persona
   * only, like everything else in this function.
   */
  if (t.includes("guest_renewal_save")) {
    let body: any = inp.body ?? inp;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
    body = body || {};
    const total = Number(body.totalAmount ?? body.amount ?? 0) || rateForBundleId(String(body.newBundleId ?? body.NewBundleId ?? ""));
    const ref = `sim-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const orderNo = `SIM${(Date.now() + Math.floor(Math.random() * 1000)).toString().slice(-8)}`;
    lastSimulatedOrder = { ref, amount: total };
    simulatedOrders.set(ref, lastSimulatedOrder);
    simulatedOrders.set(orderNo, lastSimulatedOrder); // the confirm is often called with the order number
    if (simulatedOrders.size > 500) simulatedOrders.delete(simulatedOrders.keys().next().value!);
    return ok({
      isSuccess: true, simulated: true,
      payload: {
        orderNo,
        totalAmount: total,
        paymentGateWayResponse: {
          referenceNumber: ref,
          paymentUrl: `https://paypage-uat.ngenius-payments.com/?code=${ref}`,
          niOrderResult: { _id: `urn:order:${ref}`, reference: ref, amount: { value: Math.round(total * 100), currencyCode: "AED" } },
        },
      },
    });
  }
  if (t.includes("guest_renewal_confirmpayment")) {
    const asked = referenceIn(inp);
    const order = (asked && simulatedOrders.get(asked)) || lastSimulatedOrder;
    return ok({
      isSuccess: true, simulated: true,
      payload: { isPaymentSuccess: true, amountPaid: order?.amount ?? 0, referenceNumber: order?.ref ?? "", paymentDetails: { simulated: true } },
    });
  }

  return null;
}
