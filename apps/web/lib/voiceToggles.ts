/**
 * What a spoken sentence does to the "Before payment" card (tester report, 23 Dec 2026).
 *
 * In voice mode a customer who SAYS "I accept the terms and conditions", "save
 * my card" or "renew automatically" expects the card to change — they are
 * talking to the assistant precisely so they do not have to tap. The card's
 * switches live only in the page, so the page reads the sentence: each clause
 * that names one of the three controls sets it (on, or off when the clause is
 * negated), and "proceed to payment" presses the button once the terms are
 * accepted. Pure, so it can be tested without a browser.
 */
export type ToggleKind = "terms" | "save_card" | "auto_renew";
export type ToggleHit = { kind: ToggleKind; on: boolean };

const RULES: { kind: ToggleKind; en: RegExp; ar: RegExp; key: RegExp; label: RegExp }[] = [
  {
    kind: "terms",
    en: /\b(accept|agree|consent)\w*\b.{0,30}\b(terms|conditions|t\s*&\s*c|t\s*and\s*c)\b|\b(terms|conditions)\b.{0,20}\b(accept|agree)\w*/i,
    ar: /(أوافق|موافق|أقبل|اقبل|قبلت|وافقت).{0,25}(الشروط|الأحكام|الاحكام)/,
    key: /terms|accept/i,
    label: /terms|conditions|الشروط|الأحكام/i,
  },
  {
    kind: "save_card",
    en: /\b(save|remember|keep|store)\w*\b.{0,20}\bcards?\b|\bcards?\b.{0,15}\b(saved|remembered|stored)\b/i,
    ar: /(احفظ|حفظ|احتفظ).{0,20}(بطاق|البطاق)/,
    key: /save_?card|card/i,
    label: /card|بطاق/i,
  },
  {
    kind: "auto_renew",
    en: /\bauto[\s-]?renew\w*|\brenew\w*\b.{0,30}\bautomatic\w*|\bautomatic\w*\b.{0,30}\brenew\w*/i,
    ar: /(جدد|جدّد|تجديد).{0,25}(تلقائي|آلي|اوتوماتيك)/,
    key: /auto_?renew|renew/i,
    label: /renew|تجديد|جدّد|جدد/i,
  },
];

const NEG_EN = /\b(don'?t|do not|doesn'?t|no|not|never|without|turn off|switch off|disable|uncheck|untick|stop|cancel)\b/i;
const NEG_AR = /(^|\s)(لا|لاا|بدون|أوقف|اوقف|ألغ|الغ|لا تحفظ|لا تجدد)(\s|$)/;

/**
 * UAE PAY as speech-to-text writes it (28 Dec 2026: "I would like to pay with
 * UE pay." was sent to the chat as a message instead of pressing the button).
 */
const UAE_PAY = /\b(?:u\.?\s*a\.?\s*e\.?|u\.?\s*e\.?|you\s*a\s*e|ua|uae|you\s*ae|y\s*a\s*e)\s*-?\s*pay\b|\buaepay\b|noqodi|يو\s*اي\s*اي\s*باي|يو\s*إي\s*إي\s*باي/i;

export const PROCEED =
  /\b(proceed|continue|go ahead|pay now|let'?s pay|checkout|check out)\b|^\s*pay\b|\b(?:like|want|wanna|ready|go|going)\s+to\s+pay\b|\bpay\s+(?:with|by|using|via|through)\b|ادفع|الدفع\s+(?:عبر|ب)|المتابعة إلى الدفع|تابع|أكمل|اكمل/i;

/** The controls a sentence sets, clause by clause. */
export function toggleHits(text: string): ToggleHit[] {
  const out: ToggleHit[] = [];
  for (const clause of text.split(/[,.;!?،]|\band\b|\bbut\b|\balso\b|\sو(?=\S)/i)) {
    for (const r of RULES) {
      if (r.en.test(clause) || r.ar.test(clause)) {
        const on = !(NEG_EN.test(clause) || NEG_AR.test(clause));
        const at = out.findIndex((h) => h.kind === r.kind);
        if (at === -1) out.push({ kind: r.kind, on });
        else out[at] = { kind: r.kind, on };
      }
    }
  }
  return out;
}

/** Which item on the card a hit refers to: by key first, then by label. */
export function itemFor<T extends { key: string; label: string }>(kind: ToggleKind, items: T[]): T | undefined {
  const r = RULES.find((x) => x.kind === kind)!;
  const byKey =
    kind === "terms"
      ? items.find((i) => /terms/i.test(i.key))
      : kind === "save_card"
        ? items.find((i) => /save_?card/i.test(i.key))
        : items.find((i) => /auto_?renew/i.test(i.key));
  return byKey ?? items.find((i) => r.label.test(i.label));
}

/**
 * Which confirm button a spoken "proceed" means. One button: that one. Several
 * ("Pay with UAE PAY | Pay with Card"): only the one the customer named.
 */
export function pickConfirm(labels: string[], text: string): string | null {
  if (labels.length === 1) return labels[0]!;
  const uae = UAE_PAY.test(text);
  const card = /\bcard\b|بطاقة/i.test(text) && !uae;
  return (
    labels.find((l) => uae && /uae\s*pay|noqodi/i.test(l)) ??
    labels.find((l) => card && /card|بطاقة/i.test(l) && !/uae\s*pay|noqodi/i.test(l)) ??
    null
  );
}

/** Does this sentence concern the card at all? */
export function concernsToggles(text: string): boolean {
  return toggleHits(text).length > 0 || PROCEED.test(text);
}
