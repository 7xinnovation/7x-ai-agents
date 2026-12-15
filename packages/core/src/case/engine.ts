import type {
  AgentDefinition,
  Journey,
  FieldDef,
  CaseState,
  CaseDocument,
} from "@dialog/config";

/**
 * Pure case engine. The conversation's tools call these functions to mutate the
 * case; the UI renders the result. No LLM, no I/O — fully testable.
 */

export function findJourney(agent: AgentDefinition, key: string | null): Journey | undefined {
  if (!key) return undefined;
  return agent.journeys.find((j) => j.key === key);
}

/** Flatten all field defs across a journey's steps (groups kept intact). */
function journeyFields(journey: Journey): FieldDef[] {
  return journey.steps.flatMap((s) => s.fields);
}

/**
 * The condition evaluator now lives in @dialog/config, so the engine, the embed
 * widget and the mobile upload page all read one implementation. Re-exported
 * here because that is where everything already imports it from.
 */
export { evalCondition } from "@dialog/config";
import { evalCondition, withPartnerTypes, emptyCase } from "@dialog/config";

export interface FieldValidationError {
  key: string;
  message: string;
}

/** Validate a single field value against its rules. Returns null if valid. */
export function validateField(field: FieldDef, value: unknown): FieldValidationError | null {
  const v = field.validation;
  const fail = (def: string): FieldValidationError => ({
    key: field.key,
    message: field.validation.message?.en ?? def,
  });
  if (value === undefined || value === null || value === "") {
    return v.required ? fail(`${field.key} is required`) : null;
  }
  if (field.type === "percentage" || field.type === "number") {
    const n = Number(value);
    if (Number.isNaN(n)) return fail(`${field.key} must be a number`);
    if (v.min !== undefined && n < v.min) return fail(`${field.key} must be ≥ ${v.min}`);
    if (v.max !== undefined && n > v.max) return fail(`${field.key} must be ≤ ${v.max}`);
  }
  if (typeof value === "string") {
    if (v.minLength && value.length < v.minLength) return fail(`${field.key} is too short`);
    if (v.maxLength && value.length > v.maxLength) return fail(`${field.key} is too long`);
    if (v.pattern && !new RegExp(v.pattern).test(value)) return fail(`${field.key} has an invalid format`);
  }
  if (field.type === "group" && v.sumChildrenEquals !== undefined && Array.isArray(value)) {
    // Sum the first numeric child across rows (e.g. shareholder percentages).
    const numericChild = field.children?.find((c) => c.type === "percentage" || c.type === "number");
    if (numericChild) {
      const total = (value as Record<string, unknown>[]).reduce(
        (s, row) => s + Number(row[numericChild.key] ?? 0),
        0
      );
      if (total !== v.sumChildrenEquals) {
        return fail(`${field.key} must sum to ${v.sumChildrenEquals} (currently ${total})`);
      }
    }
  }
  return null;
}

/** Apply a collected field value, validating first. Returns updated state or error. */
export function setField(
  agent: AgentDefinition,
  state: CaseState,
  key: string,
  value: unknown
): { state: CaseState; error?: FieldValidationError } {
  const journey = findJourney(agent, state.journeyKey);
  const field = journey ? journeyFields(journey).find((f) => f.key === key) : undefined;
  if (field) {
    const error = validateField(field, value);
    if (error) return { state, error };
  }
  const next: CaseState = { ...state, data: { ...state.data, [key]: value } };
  return { state: recomputeReadiness(agent, next) };
}

/** Record/replace a document's status. */
export function setDocument(
  agent: AgentDefinition,
  state: CaseState,
  doc: CaseDocument
): CaseState {
  const documents = [...state.documents.filter((d) => d.key !== doc.key), doc];
  return recomputeReadiness(agent, { ...state, documents });
}

/**
 * Can this condition be answered yet — does every field it names have a value?
 *
 * Shared by readiness and by the catalogue twin (apps/web/lib/documentTwins),
 * which must agree on it: a slot readiness does not yet require is a slot no
 * twin should fill. Quoted literals are not field names.
 */
const CONDITION_WORDS = new Set(["and", "or", "not", "true", "false", "null", "undefined"]);
/**
 * Is a document optional for THIS application? `optionalWhen` holds — any one
 * of them, for a list — once every field it names is known.
 */
export function optionalNow(optionalWhen: string | string[] | undefined, data: Record<string, unknown>): boolean {
  const list = Array.isArray(optionalWhen) ? optionalWhen : optionalWhen ? [optionalWhen] : [];
  return list.some((c) => !!c.trim() && conditionDecidable(c, data) && evalCondition(c, data));
}

export function conditionDecidable(condition: string | undefined, data: Record<string, unknown>): boolean {
  const c = condition?.trim();
  if (!c) return true;
  const names = c.replace(/'[^']*'|"[^"]*"/g, " ").match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  return names
    .filter((n) => !CONDITION_WORDS.has(n.toLowerCase()))
    .every((n) => data[n] !== undefined && data[n] !== null && data[n] !== "");
}

/**
 * The file that answers a document slot: its own, or one from a slot it is
 * `satisfiedBy` — the same document collected under another name. Its own file
 * wins. Readiness and the expiry check must use the same answer, or a slot
 * could be "in" for one and "waiting on a date" for the other.
 */
function heldFor(
  state: CaseState,
  reqDoc: { key: string; satisfiedBy?: string[] }
): CaseState["documents"][number] | undefined {
  const held = (key: string) =>
    state.documents.find((d) => d.key === key && (d.status === "uploaded" || d.status === "accepted"));
  return held(reqDoc.key) ?? (reqDoc.satisfiedBy ?? []).map(held).find(Boolean);
}

/** Recompute submission readiness against the active journey (PRD readiness check). */
export function recomputeReadiness(agent: AgentDefinition, stateIn: CaseState): CaseState {
  /**
   * WHO IS A COMPANY IS SETTLED BEFORE ANYTHING IS ASKED FOR.
   *
   * The per-partner identity documents are conditioned on partner_N_type, and
   * the type is derived from the name on the licence. Derived in the route, as
   * it first was, it landed AFTER this ran: the readiness list was computed
   * without it, and a corporate partner went on being asked for a passport for
   * the rest of the application. JNT's renewal, 16 September — "the system still
   * flags partner_1_passport as missing" — with GLOBAL JET EXPRESS AE FZCO in
   * the field it was asking about.
   */
  const state = withPartnerTypes(stateIn);
  const journey = findJourney(agent, state.journeyKey);
  if (!journey) {
    return { ...state, readiness: { complete: false, missing: [] } };
  }
  const missing: CaseState["readiness"]["missing"] = [];

  for (const field of journeyFields(journey)) {
    if (!field.validation.required) continue;
    // A field can be required only in some applications -- the trade licence
    // number, for a company that has one.
    if (!evalCondition(field.condition, state.data)) continue;
    const present = state.data[field.key] !== undefined && state.data[field.key] !== "";
    const valid = present && !validateField(field, state.data[field.key]);
    if (!valid) missing.push({ key: field.key, kind: "field" });
  }

  for (const step of journey.steps) {
    for (const reqDoc of step.documents) {
      /**
       * A CONDITIONAL DOCUMENT IS REQUIRED WHEN ITS CONDITION HOLDS.
       *
       * This counted `mandatory` alone, and every document EPGL's catalogue
       * contributes is `conditional` — the lease, the SME licence, the initial
       * name approval, the operational standards declaration, each with a
       * condition naming the product it belongs to. All of them were skipped
       * here, so readiness never knew they existed.
       *
       * LR-54115, 3 November: the panel read 26/26 ready and the application
       * was submitted and paid with SIX documents uploaded out of thirteen.
       * EPGL hold one. Their reviewer sees an empty checklist on an
       * application that told the applicant it was complete. The model asks
       * for what `readiness.missing` names, so a slot absent from this list is
       * a slot nobody is ever asked for.
       *
       * `optional` still never blocks. A `conditional` slot with no condition
       * says nothing about when it applies, so it stays non-blocking too —
       * which keeps this change inert for any journey whose conditions were
       * never written, rather than demanding a document out of nowhere.
       */
      if (reqDoc.requirement === "optional") continue;
      if (reqDoc.requirement === "conditional" && !reqDoc.condition?.trim()) continue;
      // Optional for this application (see DocumentRequirement.optionalWhen):
      // only once every field it names is known, like a condition.
      if (optionalNow(reqDoc.optionalWhen, state.data)) continue;
      /**
       * NOT BEFORE THE CONDITION CAN BE ANSWERED.
       *
       * `product_family != 'CEP30'` is TRUE of an empty product, so before the
       * product was chosen readiness asked for the plain "Trade Licence" slot —
       * the one for the four products that are NOT CEP30 — and on 4 November a
       * CEP30 applicant's licence was filed into it. A conditional document is
       * required only once every field its condition names has a value.
       * Mandatory documents are untouched: this rule is as narrow as the one
       * above it.
       */
      if (reqDoc.requirement === "conditional" && !conditionDecidable(reqDoc.condition, state.data)) continue;
      if (!evalCondition(reqDoc.condition, state.data)) continue;
      const uploaded = heldFor(state, reqDoc);
      if (!uploaded) missing.push({ key: reqDoc.key, kind: "document" });
      /**
       * A FILE EPGL WILL REFUSE IS NOT A DOCUMENT THAT IS IN.
       *
       * Their catalogue marks some slots validityRequired, and they reject
       * those outright without a Valid_To__c. The date is read off the file,
       * and for two of them — a lease contract and a goods-in-transit
       * insurance certificate — it never is: both state a PERIOD rather than
       * an expiry and the extractor returns nothing at all for them.
       *
       * Until this, that was invisible. The slot counted as satisfied, the
       * panel ticked it, readiness read complete, and the composite's own
       * guard quietly dropped the item on the way out. On LR-54086 the
       * assistant said "All documents are uploaded" with two of them being
       * withheld from Emirates Post in the same turn, and the applicant was
       * never told and never asked.
       *
       * So the slot is outstanding until the date is there. It is reported as
       * a document — the panel and the prompt both key on that — and the
       * prompt says separately which of them are waiting on a date rather
       * than a file, so nobody is asked to upload something twice.
       */
      else if (reqDoc.validityRequired && !uploaded.validTo) {
        missing.push({ key: reqDoc.key, kind: "document" });
      }
    }
  }

  const complete = missing.length > 0 ? false : Boolean(journey.steps.length);
  const status: CaseState["status"] =
    state.status === "submitted" || state.status === "escalated"
      ? state.status
      : complete
        ? "ready"
        : "draft";
  return { ...state, readiness: { complete, missing }, status };
}

/**
 * Slots whose file is in but whose expiry date is not — the ones EPGL will
 * refuse. Exported because three places need the same answer and must not each
 * work it out: readiness above, the prompt that asks the customer for the
 * date, and the tool that records what they say.
 *
 * It reads the date off the document and nowhere else. The chat route keeps a
 * narrower fallback of its own for the trade licence — `epglValidTo` reads
 * `license_expiry_date` when the slot has none — which exists for files
 * uploaded before the date was being kept at all. A case old enough to need it
 * will be asked here for a date the route would have substituted. That is the
 * safe direction and the population is vanishing, but if the fallback ever
 * widens, it belongs on the slot (as a field name to read) rather than in two
 * places that can disagree.
 */
export function documentsAwaitingExpiry(agent: AgentDefinition, state: CaseState): string[] {
  const journey = findJourney(agent, state.journeyKey);
  if (!journey) return [];
  const out: string[] = [];
  for (const step of journey.steps) {
    for (const reqDoc of step.documents) {
      if (!reqDoc.validityRequired) continue;
      if (!evalCondition(reqDoc.condition, state.data)) continue;
      const uploaded = heldFor(state, reqDoc);
      if (uploaded && !uploaded.validTo && !out.includes(reqDoc.key)) out.push(reqDoc.key);
    }
  }
  return out;
}

/** Update payment state on the case. */
export function setPayment(state: CaseState, payment: Partial<CaseState["payment"]>): CaseState {
  return { ...state, payment: { ...state.payment, ...payment } };
}

/**
 * A NEW JOURNEY AFTER A FINISHED ONE STARTS FROM A CLEAN CASE (15 Dec 2026).
 *
 * A conversation has one case, and a customer can come back to the same chat
 * for days. Production 15 Dec: a chat begun on 7 Dec for a personal rental at
 * Dubai Central, one year, with a representative, was reused for a corporate
 * rental in Abu Dhabi, two years, a different representative. The case still
 * held the first rental's answers, so:
 *   - the reservation was "corrected" back to the old one-year term
 *     (AED 2,565 charged for a 4,095 order),
 *   - the breakdown said Dubai Central for an Abu Dhabi box,
 *   - the old representative's Emirates ID showed as "already uploaded" with no
 *     way to upload the new one, and the old representative was notified,
 *   - a renewal started next in the same chat priced its pay button off the
 *     rental's hold (AED 2,565 for a 300 renewal).
 *
 * So once a case has been submitted, starting a DIFFERENT journey, or the same
 * one again after it was paid, begins a new case. Unpaid and the same journey is
 * a retry of that order ("give me a new payment link") and keeps everything.
 */
export const CASE_STARTED_KEY = "__case_started_at";

/** What a returning customer keeps: who they are, not what they ordered. */
const CARRIED_ACROSS_CASES = ["__authenticated_at", "__verified_emirates_id", "contact_name", "contact_email", "contact_phone"];

export function previousJourneyFinished(state: CaseState, nextJourneyKey: string, now: Date = new Date()): boolean {
  if (state.status !== "submitted" && !state.reference) return false;
  if (!state.journeyKey) return false;
  if (state.journeyKey !== nextJourneyKey) return true;
  // The same journey again is a new order only once the last one is paid on
  // Emirates Post's gateway, and not in the minutes after: the receipt and the
  // confirmation are still being written then. EPGL's own `payment` is left out
  // on purpose: its documents can follow the payment under the same journey.
  const st = state as CaseState & { hold?: { paidAt?: string | null } | null; gatewayPayment?: { paidAt?: string | null } | null };
  const paidAt = st.gatewayPayment?.paidAt ?? st.hold?.paidAt ?? null;
  const t = paidAt ? Date.parse(paidAt) : NaN;
  return Number.isFinite(t) && now.getTime() - t > 15 * 60_000;
}

/**
 * A fresh case for the next journey. `carry` names extra data keys to keep —
 * the server's renewal switch keeps the box and period the customer just chose.
 */
export function startOver(state: CaseState, carry: string[] = [], now: Date = new Date()): CaseState {
  const keep = new Set([...CARRIED_ACROSS_CASES, ...carry]);
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state.data ?? {})) if (keep.has(k) && v !== undefined) data[k] = v;
  data[CASE_STARTED_KEY] = now.toISOString();
  return {
    ...emptyCase(),
    // Once per customer, not once per order.
    pulsedAt: state.pulsedAt ?? null,
    data: data as CaseState["data"],
  };
}

/** Set the active journey and reset step to the first. */
export function setJourney(agent: AgentDefinition, state: CaseState, journeyKey: string): CaseState {
  const journey = findJourney(agent, journeyKey);
  const next: CaseState = {
    ...state,
    journeyKey,
    currentStep: journey?.steps[0]?.key ?? null,
  };
  return recomputeReadiness(agent, next);
}
