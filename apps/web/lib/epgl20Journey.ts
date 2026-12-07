/**
 * EPGL 2.0 new licence: the per-product steps the catalogue requires and the
 * conversation kept missing (tester round of 10 November 2026, BUG-185..201).
 *
 * Each is decided here from the case, and stated to the model for the turn it
 * applies to — the 78,000-character guidance block had most of it and the
 * model did otherwise.
 */
import { emptyCase, type CaseState } from "@dialog/config";

// ---------------------------------------------------------------------------
// BUG-197 / BUG-200: "are you an existing CEP licence holder?", and the number.
// ---------------------------------------------------------------------------

/**
 * The catalogue's `requiresCepLicence`: LOCKERS and OUTSOURCE are for CEP
 * licence holders. LOCKERS may instead be applied for together with a new CEP
 * licence; OUTSOURCE may not (fixtures/epgl-catalogue-2026-10-22.json).
 */
const REQUIRES_CEP = new Set(["LOCKERS", "OUTSOURCE"]);
export const requiresCepLicence = (code: string | null | undefined) => !!code && REQUIRES_CEP.has(code.trim().toUpperCase());

export const HOLDS_CEP_KEY = "holds_cep_licence";
export const CEP_NUMBER_KEY = "cep_licence_number";

export const CEP_HOLDER_LABELS = {
  yes: { en: "Yes, I hold a CEP licence", ar: "نعم، لدي ترخيص بريد سريع" },
  no: { en: "No, not yet", ar: "لا، ليس بعد" },
} as const;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, " ").trim();

/** Their answer to the holder question, or null when this message is not one. */
export function cepHolderAnswer(message: string | undefined): boolean | null {
  const m = norm(message ?? "");
  if (!m) return null;
  for (const l of [CEP_HOLDER_LABELS.yes.en, CEP_HOLDER_LABELS.yes.ar]) if (m === norm(l)) return true;
  for (const l of [CEP_HOLDER_LABELS.no.en, CEP_HOLDER_LABELS.no.ar]) if (m === norm(l)) return false;
  if (/^(yes|yeah|yep|i do|we do)\b|\b(already|i|we) (hold|have) (a |an |our )?cep\b/.test(m)) return true;
  if (/^(no|nope|not yet)\b|\b(don t|do not|dont) (hold|have)\b/.test(m)) return false;
  if (/^نعم/.test(m)) return true;
  if (/^لا/.test(m)) return false;
  return null;
}

/** A licence number in what they typed: a token with at least four digits. */
export function cepNumberFrom(message: string | undefined): string | null {
  const m = /\b([A-Za-z]{0,6}[-/ ]?\d[\dA-Za-z\-/]{3,24})\b/.exec(message ?? "");
  if (!m) return null;
  const v = m[1]!.trim();
  return (v.match(/\d/g) ?? []).length >= 4 ? v : null;
}

export interface CepStep {
  /** Fields to record on the case before the reply. */
  set: Record<string, unknown>;
  /** What this turn must do, or "" when the step is complete. */
  directive: string;
  /** True while the step still holds the journey: no upload offer yet. */
  blocking: boolean;
}

/**
 * The step, from the case and this message. Runs before the upload choice is
 * offered, so it is the FIRST thing asked once the permit is chosen.
 */
export function cepHolderStep(code: string, data: Record<string, unknown>, message: string | undefined, locale: "en" | "ar"): CepStep | null {
  if (!requiresCepLicence(code)) return null;
  const c = code.trim().toUpperCase();
  const yes = CEP_HOLDER_LABELS.yes[locale];
  const no = CEP_HOLDER_LABELS.no[locale];
  const askHolder =
    "\nTHIS TURN: before anything else — before any document and before asking how they want to upload — ask ONE question: whether " +
    "they already hold a CEP (courier, express and parcels) licence. Say in one short sentence why: this permit is for CEP licence " +
    `holders. End with exactly these buttons:\n\`\`\`buttons\n- ${yes}\n- ${no}\n\`\`\`\nNothing else is asked in this reply.`;
  const askNumber =
    "\nTHIS TURN: ask ONE question — their CEP licence number, as printed on their CEP licence. EPGL check it is active. No buttons, no " +
    "other question, no document request in this reply.";

  let holds = data[HOLDS_CEP_KEY];
  const set: Record<string, unknown> = {};
  if (typeof holds !== "boolean") {
    const ans = cepHolderAnswer(message);
    if (ans === null) return { set, directive: askHolder, blocking: true };
    holds = ans;
    set[HOLDS_CEP_KEY] = ans;
    if (!ans) {
      return {
        set,
        blocking: c === "OUTSOURCE",
        directive:
          c === "OUTSOURCE"
            ? "\nTHIS TURN: they do not hold a CEP licence. An Outsourcing permit can only be issued to a company that already holds one, so " +
              "this application cannot go ahead yet. Say so plainly and kindly in two sentences, and offer to start a CEP licence application " +
              "instead (they can apply for the permit once it is issued). Do not ask for any document."
            : "\nTHIS TURN: they do not hold a CEP licence yet. A Lockers and PUDO permit can still be applied for, together with a new CEP " +
              "licence application — say so in one sentence (they will also need to apply for the CEP licence), then carry on with this permit. " +
              "Do not ask for a CEP licence number.",
      };
    }
    const n = cepNumberFrom(message);
    if (!n) return { set, directive: askNumber, blocking: true };
    set[CEP_NUMBER_KEY] = n;
    return { set, directive: "", blocking: false };
  }
  if (holds === true && !(typeof data[CEP_NUMBER_KEY] === "string" && String(data[CEP_NUMBER_KEY]).trim())) {
    const n = cepNumberFrom(message);
    if (!n) return { set, directive: askNumber, blocking: true };
    set[CEP_NUMBER_KEY] = n;
  }
  if (holds === false && c === "OUTSOURCE") {
    const after = data[CEP_APPLIED_WITH_KEY];
    return {
      set,
      directive: after
        ? `\nTHIS TURN: an Outsourcing permit can only be issued once their CEP licence is issued, and ${String(after)} has only just been ` +
          "paid. Say so plainly in two sentences: they can apply for it as soon as the licence is issued, and meanwhile they can choose " +
          "another permit. Do not ask for any document."
        : "",
      blocking: true,
    };
  }
  return { set, directive: "", blocking: false };
}

/** Set when EPGL refuse the CEP number at submission; cleared by a new number. */
export const CEP_REFUSED_KEY = "__cep_licence_refused";

const normLicence = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * A CEP NUMBER THAT CANNOT BE RIGHT GETS ASKED FOR AGAIN (10 Nov retest).
 *
 * The tester typed the trade licence number (CN-5234567) as the CEP licence
 * number; EPGL refused it at submission and the agent called it "theirs to
 * look into" and offered to raise it with the team. A number equal to the
 * trade licence number, or one EPGL have refused, is asked for again, and a
 * reply that is just a number replaces it.
 */
export function cepNumberRecheck(
  code: string, data: Record<string, unknown>, message: string | undefined, locale: "en" | "ar"
): { set: Record<string, unknown>; directive: string } | null {
  if (!requiresCepLicence(code) || data[HOLDS_CEP_KEY] !== true) return null;
  const current = data[CEP_NUMBER_KEY];
  if (typeof current !== "string" || !current.trim()) return null;
  const trade = normLicence(data.trade_license_number);
  const isTrade = !!trade && normLicence(current) === trade;
  const refused = data[CEP_REFUSED_KEY] === true;
  if (!isTrade && !refused) return null;
  const msg = (message ?? "").trim();
  const n = msg.length <= 40 ? cepNumberFrom(msg) : null;
  if (n && normLicence(n) !== normLicence(current) && normLicence(n) !== trade)
    return { set: { [CEP_NUMBER_KEY]: n, [CEP_REFUSED_KEY]: false }, directive: `\nTHIS TURN: their corrected CEP licence number is ${n}; it is recorded. Carry on.` };
  const why = isTrade
    ? `${current.trim()} is their TRADE licence number, not a CEP licence number`
    : `EPGL did not find ${current.trim()} as an active CEP licence in their register`;
  const noOption =
    code.trim().toUpperCase() === "LOCKERS"
      ? ` If they do not hold a CEP licence after all, they can say so: the permit then goes ahead with a new CEP licence application.`
      : "";
  return {
    set: {},
    directive:
      `\nTHIS TURN: ${why}. Say so in one plain sentence and ask ONE question: their CEP licence number, exactly as printed on the CEP ` +
      `licence Emirates Post Group Licensing issued them.${noOption} Do NOT show the summary or submit until a different number is ` +
      "given. Never offer to raise it with the team, never call it EPGL's problem or something they cannot fix: it is the number." +
      (locale === "ar" ? " Reply in Arabic." : ""),
  };
}

// ---------------------------------------------------------------------------
// BUG-191: "I want a new application" starts one.
// ---------------------------------------------------------------------------

/**
 * A request for a fresh application, as opposed to a question about one.
 * Deliberately narrow: "Apply for a new licence" (the opening button) is NOT
 * one — it names a licence, not another application.
 */
export function asksForFreshApplication(message: string | undefined): boolean {
  const m = (message ?? "").toLowerCase();
  if (!m.trim() || m.length > 160) return false;
  return (
    /\b(re-?start|start|begin|create|want|need|like|make|open|file|do)\b[^.?!]{0,25}\b(new|fresh|another|separate|second)\s+(?:\w+\s+){0,2}(application|one)\b/.test(m) ||
    /^\s*(a\s+)?(new|fresh|another)\s+(?:\w+\s+){0,2}application\b[^.?!]{0,40}[.!]?\s*$/.test(m) ||
    /\b(re-?start|start)\s+(over|again|afresh)\b|\bfrom scratch\b|^\s*re-?start\b/.test(m) ||
    // The buttons the agent itself offers when asked to start again (24 Nov):
    // "Yes, start a new application for the same company" / "Different company".
    /^\s*different\s+company\s*[.!]?\s*$/.test(m) ||
    /طلب\s+جديد|من\s+البداية|شركة\s+(أخرى|مختلفة)/.test(m)
  );
}

/** Kept across a fresh start: who is signed in and how to reach them. */
const KEEP = /^(contact_(name|email|phone)|__authenticated_at|__verified_emirates_id)$/;

/** Does the case hold anything a fresh start would clear? */
export function hasApplicationInProgress(st: CaseState): boolean {
  const d = st.data as Record<string, unknown>;
  return (
    st.documents.some((x) => x.status === "uploaded" || x.status === "accepted" || x.status === "rejected") ||
    Object.keys(d).some((k) => !KEEP.test(k) && d[k] !== undefined && d[k] !== null && d[k] !== "") ||
    !!st.reference
  );
}

/** The case, emptied for a new application — the signed-in person stays. */
export function freshApplication(st: CaseState): CaseState {
  const d = st.data as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const k of Object.keys(d)) if (KEEP.test(k)) kept[k] = d[k];
  return { ...emptyCase(), journeyKey: "new_license", data: kept as CaseState["data"] };
}

export function freshApplicationDirective(): string {
  return (
    "\nTHE APPLICANT ASKED FOR A NEW APPLICATION, AND IT HAS BEEN STARTED: every detail, document and answer from earlier in this " +
    "conversation has been cleared from the application. Do NOT reuse anything said, uploaded or looked up before this message — no " +
    "company, trade licence, partner, document or answer carries over, and do not mention them. Say in one line that you have started a " +
    "fresh application, then ask which service they are applying for."
  );
}

// ---------------------------------------------------------------------------
// BUG-185 / BUG-186 / BUG-190: the opening, said the same way every time.
// ---------------------------------------------------------------------------

export const SERVICE_QUESTION = { en: "Which service are you applying for?", ar: "ما الخدمة التي تتقدم بطلب للحصول عليها؟" } as const;

export function openingDirective(signedIn: boolean, locale: "en" | "ar"): string {
  const lines = [
    "\nTHE OPENING OF A NEW APPLICATION:",
    `- The service question is asked in exactly these words: "${SERVICE_QUESTION[locale]}" — not "which licence" or "which licence or ` +
      "permit\" — and the menu under it is the system's (Licences, then Permits).",
    "- If a lookup of their company or trade licence finds nothing, or does not answer, never say a registry, a system or a service is " +
      "unreachable, down or unavailable. Say only that you could not find a trade licence linked to their account, and that they will " +
      "upload it with their other documents once they have chosen the service. One sentence, no upload control now — then the service " +
      "question.",
  ];
  if (!signedIn)
    lines.push(
      "- THEY ARE NOT SIGNED IN. Applying needs sign-in. Whenever they ask to apply, decline, or ask why — 'no need for sign in', 'can I " +
        "skip it' — answer with exactly this, word for word, and nothing else — no buttons or cards (the sign-in bar below the chat carries the Sign in button):\n" +
        (locale === "ar"
          ? "يتطلب التقديم تسجيل الدخول، لربط الطلب بشركتك والتحقق من هويتك لدى مجموعة بريد الإمارات للتراخيص. يستغرق ذلك لحظات فقط."
          : "Applying needs you to be signed in: it links the application to your company and verifies your identity with Emirates Post Group Licensing. It only takes a moment.")
    );
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Per product, once chosen: BUG-192, 194, 195, 196, 199.
// ---------------------------------------------------------------------------

export const TEMPERATURE_CATEGORIES = ["Chilled", "Frozen", "Ambient controlled", "Vaccines", "Biologics", "Dairy", "Fresh produce", "Other"];

export function productRulesDirective(code: string, missingDocs: string[], data: Record<string, unknown>, optionalDocs: string[] = []): string {
  const c = code.trim().toUpperCase();
  const out: string[] = ["\nWHAT THIS PRODUCT NEEDS:"];
  if (!c.startsWith("CEP30"))
    out.push(
      `- ${c} has no domestic / international scope in EPGL's catalogue — only the CEP licences do. Never ask about scope or coverage ` +
        "for it and never mention it."
    );
  out.push(
    "- Never narrate what you are doing behind the scenes ('let me record that', 'fetching the catalogue', 'checking') and never ask a " +
      "question and then answer, correct or withdraw it in the same message. Each message says one thing once."
  );
  out.push(
    "- RECORD EVERY ANSWER THE MOMENT IT IS GIVEN with collect_field (a yes/no as true/false) — cold_chain_capability, " +
      "declares_food_delivery, declares_medicine_delivery, affirms_* and the rest. An answer only acknowledged in words is lost."
  );
  out.push(
    "- A question with several answers allowed ('select all that apply') is NEVER a ```buttons block — that is single-choice. Use one " +
      "```toggles block with `style: checkbox`, `select: any`, one `- key: Label` line per option, and a `confirm:` line."
  );
  if (c === "FOODMED") {
    out.push(
      `- Temperature-sensitive categories (only when they deliver medicine): offer exactly these, as checkboxes: ${TEMPERATURE_CATEGORIES.join(", ")}.`,
      "- STORAGE PREMISES are required (Application_Site__c with Site_Type__c exactly \"Storage premises\" — never Retail, Pharmacy or " +
        "anything else, whatever kind of business they are): ask, one question at a time, the premises address, its emirate, and whether " +
        "they have the owner's or landlord's permission to use it. Ask these before the summary."
    );
  }
  if (c === "LOCKERS") {
    out.push(
      "- THE LOCKER AND PUDO SITES are required (one Application_Site__c per site). For each site ask, one question at a time: whether " +
        "it is a locker site or a PUDO point (Site_Type__c is exactly \"Locker site\" or \"PUDO point\"), its address, its emirate, the " +
        "number of lockers, how customers authenticate to collect (for example a PIN or QR code), and whether they have the site " +
        "owner's permission. Then ask if there is another site. Ask these before the summary, and ask for the Locker / PUDO Site " +
        "Locations and Contracts document."
    );
    const n = data[CEP_NUMBER_KEY];
    if (typeof n === "string" && n.trim())
      out.push(`- Their CEP licence number is ${n.trim()}: send it as Principal_Licence_Number on the application. Do not ask for it again.`);
    out.push(
      "- IF SUBMISSION IS REFUSED BECAUSE THE CEP LICENCE NUMBER IS NOT RECOGNISED: that is the number they gave, not a fault to report. " +
        "Say the number was not found as an active CEP licence and ask them to check it and type it again. Never offer to raise it with " +
        "the team, a callback, or say it is EPGL's to look into."
    );
  }
  if (c === "OUTSOURCE") {
    const n = data[CEP_NUMBER_KEY];
    if (typeof n === "string" && n.trim())
      out.push(
        `- Their OWN CEP licence number is ${n.trim()} (put it in Form_Data as Own_CEP_Licence_Number). Principal_Licence_Number is ` +
          "different: the CEP licence of the operator who will hire them — ask for it separately."
      );
  }
  out.push(
    missingDocs.length
      ? `- DOCUMENTS STILL MISSING: ${missingDocs.join("; ")}. Do NOT show the summary, the declaration or submit while any of these is ` +
          "missing — ask for them first."
      : "- Every required document is in."
  );
  if (optionalDocs.length)
    out.push(
      `- OPTIONAL FOR THIS APPLICATION (not yet uploaded): ${optionalDocs.join("; ")}. When you list the documents, include these marked ` +
        "\"(optional)\" and accept them if uploaded — but never ask for one on its own, never hold the summary, the declaration or the " +
        "submission for them, and never call them required or mandatory."
    );
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// A checkbox answer is recorded by the server (staging, 10 November).
// ---------------------------------------------------------------------------

/**
 * "Chilled: Yes. Frozen: No. … Confirm categories." — what a ```toggles block
 * sends. The model acknowledged it ("Got it — Chilled and Vaccines") and
 * recorded nothing, so the categories would have reached Salesforce only if it
 * remembered them at submission. Read here instead.
 */
export function toggleAnswers(message: string | undefined): { label: string; on: boolean }[] | null {
  const m = (message ?? "").trim();
  const items = [...m.matchAll(/([^.:]+?):\s*(Yes|No|نعم|لا)\s*\./g)].map((x) => ({ label: x[1]!.trim(), on: /^(yes|نعم)$/i.test(x[2]!) }));
  return items.length >= 2 ? items : null;
}

type FieldLike = { key: string; type: string; options?: { value: string; label: Record<string, string> | string }[] };

/** The multi-choice field every toggled label belongs to, with the ticked values joined as Salesforce takes them. */
export function multiChoiceFromToggles(fields: FieldLike[], message: string | undefined): { key: string; value: string } | null {
  const items = toggleAnswers(message);
  if (!items) return null;
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, "");
  for (const f of fields) {
    if (f.type !== "multienum" || !f.options?.length) continue;
    const byLabel = new Map<string, string>();
    for (const o of f.options) {
      byLabel.set(n(o.value), o.value);
      const l = o.label;
      for (const t of typeof l === "string" ? [l] : Object.values(l ?? {})) if (t) byLabel.set(n(t), o.value);
    }
    if (!items.every((i) => byLabel.has(n(i.label)))) continue;
    const on = items.filter((i) => i.on).map((i) => byLabel.get(n(i.label))!);
    return { key: f.key, value: on.join(";") };
  }
  return null;
}

// ---------------------------------------------------------------------------
// FB-2384 / FB-2385: the owner's ID numbers are the partner's, when they are
// the same person.
// ---------------------------------------------------------------------------

const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";

/**
 * "Two things still needed: the owner's Emirates ID number — Upload Emirates ID
 * | Type the number" (staging, 18 November). The owner of that sole
 * establishment WAS partner 1, whose Emirates ID had been uploaded and read
 * four minutes earlier (784-…-3). Tapping Upload then showed "Already
 * uploaded … Nothing to do here" and the application stalled until the tester
 * typed "next".
 *
 * The owner fields are filled from the partner who is the owner: by name, or —
 * for a sole establishment, which prints its one person as the owner and no
 * partner name — partner 1. Only into empty fields; read off documents, never
 * from the conversation.
 */
export function ownerFromPartner(
  data: Record<string, unknown>,
  indexByName: (data: Record<string, unknown>, name: string) => number | null
): Record<string, unknown> {
  if (!blank(data.owner_emirates_id) && !blank(data.owner_passport_no) && !blank(data.owner_nationality)) return {};
  const ownerName = [data.owner_name, data.owner_name_ar].find((v): v is string => typeof v === "string" && v.trim().length > 1);
  let i: number | null = ownerName ? indexByName(data, ownerName) : null;
  if (i && ownerName) {
    // Only when exactly ONE partner is the owner: "Isam Eldien Garieballa" also
    // loosely matches "Zain Elabdeen Isam Garieballa Elshareef". Ambiguous → no copy.
    const without = { ...data, [`partner_${i}_name`]: "", [`partner_${i}_name_ar`]: "" };
    const other = indexByName(without, ownerName);
    if (other && other !== i) return {};
  }
  if (!i) {
    const count = Number(data.partner_count);
    const sole = /sole\s+establishment|مؤسسة\s+فردية/i.test(String(data.legal_form ?? "")) || count === 1;
    // A named partner 1 who did not match the owner is someone else: no copy.
    if (sole && blank(data.partner_1_name)) i = 1;
  }
  if (!i) return {};
  const out: Record<string, unknown> = {};
  const copy = (to: string, from: string) => {
    if (blank(data[to]) && !blank(data[from])) out[to] = data[from];
  };
  copy("owner_emirates_id", `partner_${i}_emirates_id`);
  copy("owner_passport_no", `partner_${i}_passport_no`);
  copy("owner_nationality", `partner_${i}_nationality`);
  if (blank(data.owner_name) && !blank(data[`partner_${i}_name`])) out.owner_name = data[`partner_${i}_name`];
  return out;
}

// ---------------------------------------------------------------------------
// FB-2387: "When asking for payment, Mira should prompt: does the client want
// to add any permits to the licence application?"
// ---------------------------------------------------------------------------

export const PERMIT_OFFER_KEY = "__permit_offer";
export const PERMIT_STARTED_KEY = "__permit_started";
/** The licence application the permit follows, for the permit's CEP question. */
export const CEP_APPLIED_WITH_KEY = "__cep_applied_with";

export const PERMIT_OFFER_LABELS = {
  yes: { en: "Yes, add a permit after payment", ar: "نعم، أضف تصريحاً بعد الدفع" },
  no: { en: "No, continue to payment", ar: "لا، تابع إلى الدفع" },
  start: { en: "Start my permit application", ar: "ابدأ طلب التصريح" },
} as const;

/** Their answer to the permit offer, or null when this message is not one. */
export function permitOfferAnswer(message: string | undefined): "yes" | "no" | null {
  const m = norm(message ?? "");
  if (!m) return null;
  for (const l of [PERMIT_OFFER_LABELS.yes.en, PERMIT_OFFER_LABELS.yes.ar]) if (m === norm(l)) return "yes";
  for (const l of [PERMIT_OFFER_LABELS.no.en, PERMIT_OFFER_LABELS.no.ar]) if (m === norm(l)) return "no";
  return null;
}

export function startsPermit(message: string | undefined): boolean {
  const m = norm(message ?? "");
  return !!m && (m === norm(PERMIT_OFFER_LABELS.start.en) || m === norm(PERMIT_OFFER_LABELS.start.ar));
}

const truthy = (v: unknown) => v === true || String(v ?? "").toLowerCase() === "true";

/**
 * The offer, once, on a CEP licence: after the declaration, before payment.
 * Empty when it does not apply or has been answered.
 */
export function permitOfferDirective(data: Record<string, unknown>, paid: boolean, locale: "en" | "ar"): string {
  const code = String(data.product_code ?? "").trim().toUpperCase();
  if (!code.startsWith("CEP30") || paid || data[PERMIT_OFFER_KEY] || data[CEP_APPLIED_WITH_KEY]) return "";
  if (!truthy(data.declaration_accepted)) return "";
  const yes = PERMIT_OFFER_LABELS.yes[locale];
  const no = PERMIT_OFFER_LABELS.no[locale];
  return (
    "\nBEFORE PAYMENT, ONE QUESTION (asked once): in the reply that would offer how to pay or show the payment, FIRST ask whether they " +
    "would also like to apply for a permit for this company (Food and Medicine Delivery, Intermediation and Electronic Platform Services, " +
    "Electronic Lockers Service and PUDO, Outsourcing Services). Say in one sentence that this licence is paid first and the permit " +
    `application starts straight after, with the company's details and documents carried over. End with exactly these buttons:\n\`\`\`buttons\n- ${yes}\n- ${no}\n\`\`\`\n` +
    "No payment buttons, payment card or pay question in that reply. Once they answer, carry on to payment exactly as before.\n"
  );
}

/** After the licence is paid, when they asked for a permit: one button to start it. */
export function permitAfterPaymentDirective(data: Record<string, unknown>, locale: "en" | "ar"): string {
  if (data[PERMIT_OFFER_KEY] !== "yes" || data[PERMIT_STARTED_KEY]) return "";
  return (
    "\nTHEY ASKED TO ADD A PERMIT. After confirming the licence payment, say in one sentence that you can start the permit application " +
    "now, with the company's details and documents carried over, and end with exactly this button:\n```buttons\n- " +
    PERMIT_OFFER_LABELS.start[locale] +
    "\n```\n"
  );
}

/** What a permit application keeps from the licence application it follows. */
const CARRY_DATA =
  /^(company_|trade_name_|legal_form$|trade_license_number$|initial_approval_number$|license_expiry_date$|regulator$|emirate$|region|address_|po_box$|activity_codes$|partner_|member_|owner_|contact_|__doc_fields$|__partner_names$|__verified_emirates_id$|__authenticated_at$)/;
/** The company's own documents; the licence's own (lease, standards, insurance, fleet, SME) stay behind. */
const CARRY_DOCS = /^(trade_license|moa|partner_\d+_(passport|emirates_id)|beneficial_ownership_declaration)$/;

/**
 * The case, turned into a new permit application after the licence was paid:
 * the company, its people, contacts and identity documents kept; the product,
 * answers, declaration, payment and every record of the licence application
 * (its id, what was sent to EPGL, its advice) cleared — so the permit is filed
 * as its own application, with these files sent again under it.
 */
export function permitCarryOver(st: CaseState): CaseState {
  const d = st.data as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const k of Object.keys(d)) if (CARRY_DATA.test(k)) kept[k] = d[k];
  kept[HOLDS_CEP_KEY] = false;
  kept[CEP_APPLIED_WITH_KEY] = String(d.application_id ?? "").trim() || "their CEP licence application";
  kept[PERMIT_STARTED_KEY] = true;
  return {
    ...emptyCase(),
    journeyKey: "new_license",
    data: kept as CaseState["data"],
    documents: st.documents.filter((x) => CARRY_DOCS.test(x.key) && (x.status === "uploaded" || x.status === "accepted")),
  };
}

export function permitStartDirective(appliedWith: string): string {
  return (
    `\nTHE PERMIT APPLICATION HAS BEEN STARTED, following CEP licence application ${appliedWith} (paid). The company, its partners, contacts ` +
    "and their identity documents are carried over — do NOT ask for any of them again. Say so in one line, then ask which permit they are " +
    "applying for and show the menu (they choose from the Permits). The licence's own answers are NOT carried over."
  );
}
