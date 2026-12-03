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

/**
 * A value we may use: present and not masked. 3 Dec 2026, staging: on a guest
 * renewal the model copied the box's MASKED holder details ("M*******", "**i",
 * "m***@g***", "*********260") into the subscriber fields, so the form was
 * skipped as if the details were known — and a save would have sent the stars.
 */
export const realValue = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && !v.includes("*");

/** Whether the case already holds every billing detail the save needs. */
export function hasBillingDetails(data: Record<string, unknown>): boolean {
  const s = (k: string) => realValue(data[k]);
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

/** Set when a guest is offered the sign-in for auto-renewal; cleared when they confirm the signed-in card. */
export const SIGNIN_FOR_AUTO_RENEW = "__signin_for_auto_renew";

export function continuesWithoutAutoRenew(message: string | undefined | null): boolean {
  return /^\s*(continue without auto-?renewal|المتابعة بدون التجديد التلقائي)\.?\s*$/i.test(String(message ?? ""));
}

/** The sentence before each fixed step's block. */
export const FIXED_LINES: Record<BillingLocale, { autoRenew: string; fill: string; check: string }> = {
  en: {
    autoRenew: "Auto-renewal charges your box every year to a card saved on your Emirates Post account, so it needs you to sign in with UAE PASS. You can sign in now, or carry on and renew this year without it.",
    fill: "Please fill in your billing details below.",
    check: "Please check and correct your billing details below.",
  },
  ar: {
    autoRenew: "التجديد التلقائي يخصم رسوم صندوقك كل سنة من بطاقة محفوظة في حسابك لدى بريد الإمارات، لذلك يحتاج إلى تسجيل الدخول عبر UAE PASS. يمكنك تسجيل الدخول الآن، أو المتابعة وتجديد هذا العام بدونه.",
    fill: "يرجى تعبئة بيانات الفوترة أدناه.",
    check: "يرجى مراجعة بيانات الفوترة وتعديلها أدناه.",
  },
};

/** What the case already holds, for a signed-in customer's form. A masked mobile is left out. */
export function savedBillingPrefill(data: Record<string, unknown>): Partial<Record<BillingField, string>> {
  const s = (k: string) => (realValue(data[k]) ? (data[k] as string).trim() : "");
  const name = [s("subscriber_first_name"), s("subscriber_last_name")].filter(Boolean).join(" ") || s("contact_name");
  const phone = s("subscriber_mobile") || s("contact_phone");
  const street = s("billing_street"), area = s("billing_area");
  return {
    full_name: name,
    email: s("subscriber_email") || s("contact_email"),
    phone: phone.includes("*") ? "" : phone,
    address: street && area && street !== area ? `${street}, ${area}` : street || area,
  };
}

export interface FixedStep {
  reply: string;
  record: Record<string, unknown>;
  step: "guest_auto_renew_offer" | "guest_billing_form" | "saved_details_form";
}

/**
 * The renewal's fixed steps, answered by the chat route without the model
 * (3 December 2026: told to, the model asked "who is renewing" instead and
 * tried to save). Null when this turn is the model's.
 *
 *  - a GUEST confirms the Before payment card with auto-renewal ON: sign in, or
 *    carry on without it (nothing saved; the Terms tick is kept);
 *  - a GUEST without billing details confirms without auto-renewal, or taps
 *    "Continue without auto-renewal": the form;
 *  - SIGNED IN with "Use my saved details" turned OFF: the form, prefilled.
 */
export function renewalFixedStep(opts: {
  message: string;
  authenticated: boolean;
  data: Record<string, unknown>;
  locale: BillingLocale;
  confirmed: boolean;
  autoRenew: boolean | undefined;
  method: "gateway" | "uaepay" | null;
  now?: Date;
}): FixedStep | null {
  const { message, authenticated, data, locale } = opts;
  const L = FIXED_LINES[locale];
  const at = (opts.now ?? new Date()).toISOString();
  if (!authenticated && opts.confirmed && opts.autoRenew === true) {
    const c = GUEST_AUTO_RENEW_CHOICES[locale];
    return {
      step: "guest_auto_renew_offer",
      // No payment_method here (3 Dec 2026): a guest who then signs in chooses
      // Card or UAE PAY on the signed-in card. Recording "gateway" sent them
      // straight to a card payment with no choice and no auto-renewal.
      record: { terms_accepted: true, terms_accepted_at: at, [SIGNIN_FOR_AUTO_RENEW]: true },
      reply: `${L.autoRenew}\n\n\`\`\`buttons\n- ${c.signIn}\n- ${c.without}\n\`\`\``,
    };
  }
  if (!authenticated && (continuesWithoutAutoRenew(message) || (opts.confirmed && opts.autoRenew !== true)) && !hasBillingDetails(data)) {
    return {
      step: "guest_billing_form",
      record: { terms_accepted: true, ...(data["terms_accepted_at"] ? {} : { terms_accepted_at: at }), auto_renew_consent: false, payment_method: "gateway" },
      reply: `${L.fill}\n\n${billingFormBlock(locale)}`,
    };
  }
  if (authenticated && opts.confirmed && useSavedAnswer(message) === false) {
    return {
      step: "saved_details_form",
      record: {
        terms_accepted: true, terms_accepted_at: at,
        ...(opts.autoRenew === undefined ? {} : { auto_renew_consent: opts.autoRenew }),
        ...(opts.method ? { payment_method: opts.method } : {}),
      },
      reply: `${L.check}\n\n${billingFormBlock(locale, savedBillingPrefill(data))}`,
    };
  }
  return null;
}
