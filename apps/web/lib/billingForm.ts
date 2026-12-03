/**
 * The PO Box renewal's billing details, in one form (3 December 2026).
 *
 * Emirates Post asked for two things:
 *  1. A GUEST who switches auto-renewal on is offered to sign in to save their
 *     card, or to continue without auto-renewal — not told "you are not signed
 *     in, I will continue without it".
 *  2. Billing details: a signed-in customer's saved details are used, confirmed
 *     with ONE switch on the Before payment card; if they turn it off, or for a
 *     guest, ONE form with four fields — full name, email, phone number and
 *     address — instead of six questions one at a time (first name, family
 *     name, mobile, email, area, street).
 *
 * The form is a ```form block (Markdown.tsx ChatForm). Its submission is sent as
 * "<Label>: <value>" lines, read here and recorded on the case by the chat route
 * — the model does not have to copy four values correctly.
 */

export type BillingLocale = "en" | "ar";

export const BILLING_FIELDS = ["full_name", "email", "phone", "address"] as const;
export type BillingField = (typeof BILLING_FIELDS)[number];

export const BILLING_LABELS: Record<BillingLocale, { title: string; confirm: string } & Record<BillingField, string>> = {
  en: { title: "Billing details", full_name: "Full name", email: "Email", phone: "Phone number", address: "Address", confirm: "Continue" },
  ar: { title: "تفاصيل الفوترة", full_name: "الاسم الكامل", email: "البريد الإلكتروني", phone: "رقم الهاتف", address: "العنوان", confirm: "متابعة" },
};

const TYPES: Record<BillingField, string> = { full_name: "text", email: "email", phone: "tel", address: "text" };

/**
 * The block, exactly. `prefill` puts the saved values in the fields (a signed-in
 * customer who turned "Use my saved details" off corrects them, not retypes them).
 */
export function billingFormBlock(locale: BillingLocale, prefill: Partial<Record<BillingField, string>> = {}): string {
  const L = BILLING_LABELS[locale];
  const line = (f: BillingField) => {
    const v = (prefill[f] ?? "").replace(/[|\n]/g, " ").trim();
    return `- ${f}: ${L[f]} | ${TYPES[f]}${v ? ` | ${v}` : ""}`;
  };
  return ["```form", `title: ${L.title}`, ...BILLING_FIELDS.map(line), `confirm: ${L.confirm}`, "```"].join("\n");
}

/** The block with placeholders for the model to fill from the details and profile. */
export function billingFormTemplate(locale: BillingLocale, withSaved: boolean): string {
  if (!withSaved) return billingFormBlock(locale);
  const L = BILLING_LABELS[locale];
  return ["```form", `title: ${L.title}`,
    `- full_name: ${L.full_name} | text | <their saved full name>`,
    `- email: ${L.email} | email | <their saved email>`,
    `- phone: ${L.phone} | tel | <their saved mobile, unmasked digits only — leave the value out if it is masked>`,
    `- address: ${L.address} | text | <their saved address>`,
    `confirm: ${L.confirm}`, "```"].join("\n");
}

export interface BillingDetails {
  fullName: string;
  email: string;
  phone: string;
  address: string;
}

const LABEL_TO_FIELD: [RegExp, BillingField][] = [
  [/^(full name|name|الاسم الكامل|الاسم)$/i, "full_name"],
  [/^(email|email address|e-mail|البريد الإلكتروني|البريد الالكتروني)$/i, "email"],
  [/^(phone number|phone|mobile|mobile number|رقم الهاتف|رقم الجوال|الجوال|الهاتف)$/i, "phone"],
  [/^(address|billing address|العنوان|عنوان الفوترة)$/i, "address"],
];

/**
 * The form's submission, or null. All four must be there and look right: a
 * customer who typed "Name: Ali" in passing is not a submitted form.
 */
export function parseBillingForm(message: string | undefined | null): BillingDetails | null {
  const got: Partial<Record<BillingField, string>> = {};
  for (const raw of String(message ?? "").split(/\n/)) {
    const m = raw.match(/^\s*([^:：]{2,40})\s*[:：]\s*(.+?)\s*$/);
    if (!m) continue;
    const hit = LABEL_TO_FIELD.find(([re]) => re.test(m[1]!.trim()));
    if (hit && !got[hit[1]]) got[hit[1]] = m[2]!.trim();
  }
  if (!got.full_name || !got.email || !got.phone || !got.address) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(got.email)) return null;
  if ((got.phone.match(/\d/g) ?? []).length < 7) return null;
  return { fullName: got.full_name, email: got.email, phone: got.phone, address: got.address };
}

/** First name(s) and family name. One word is both: Emirates Post requires a last name. */
export function splitFullName(full: string): { first: string; last: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first: parts[0] ?? "", last: parts[0] ?? "" };
  return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1]! };
}

/** The case fields the renewal save reads (customerKYC and the billing address). */
export function billingCaseValues(d: BillingDetails): Record<string, string> {
  const { first, last } = splitFullName(d.fullName);
  return {
    subscriber_first_name: first,
    subscriber_last_name: last,
    subscriber_email: d.email,
    subscriber_mobile: d.phone,
    billing_street: d.address,
    billing_area: d.address,
  };
}

/** Whether the case already holds every billing detail the save needs. */
export function hasBillingDetails(data: Record<string, unknown>): boolean {
  const s = (k: string) => typeof data[k] === "string" && (data[k] as string).trim().length > 0;
  return s("subscriber_first_name") && s("subscriber_last_name") && s("subscriber_email") && s("subscriber_mobile") && (s("billing_street") || s("billing_area"));
}

/** The switch on a signed-in Before payment card. Its label holds no colon: the confirm reads "<label>: Yes". */
export const USE_SAVED_KEY = "use_saved_details";
export const USE_SAVED_LABEL: Record<BillingLocale, string> = {
  en: "Use my saved details",
  ar: "استخدم بياناتي المحفوظة",
};

/** Their answer to that switch in the confirm, or undefined if the card had none. */
export function useSavedAnswer(message: string): boolean | undefined {
  const m = message.match(/(?:use my saved details|استخدم بياناتي المحفوظة)[^\n]*?:\s*(Yes|No)\b/i);
  return m ? /yes/i.test(m[1]!) : undefined;
}

/** The guest's two ways on after choosing auto-renewal. "Sign in" opens UAE PASS in the page itself. */
export const GUEST_AUTO_RENEW_CHOICES: Record<BillingLocale, { signIn: string; without: string }> = {
  en: { signIn: "Sign in", without: "Continue without auto-renewal" },
  ar: { signIn: "تسجيل الدخول", without: "المتابعة بدون التجديد التلقائي" },
};

export function continuesWithoutAutoRenew(message: string | undefined | null): boolean {
  return /^\s*(continue without auto-?renewal|المتابعة بدون التجديد التلقائي)\.?\s*$/i.test(String(message ?? ""));
}
