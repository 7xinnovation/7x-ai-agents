/**
 * A BARE BOX TAP IS THE RENEW PILL (7 December 2026).
 *
 * "Renew my box", signed in, lists the boxes as buttons; the tap sends the
 * label ("50500 · دبي · MyHome · ينتهي 19-08-2026") or, by voice, "450070، دبي".
 * That message carries nothing the model recognises as the one-tap opener, so
 * it fetched the details and then asked "تأكيد سريع: … صح؟" — the confirmation
 * step the pill never has, and the turn the 6 December reply came from. A
 * guest who answers "5200, Dubai" to "which box and emirate?" is the same case.
 *
 * So when the customer's whole message is a box number (with, at most, the
 * emirate, the bundle and the expiry the button carried) and the assistant
 * has just been talking about renewing, the model is handed the pill the
 * Renew button would have sent, and the one-tap rules take it from there:
 * details, pricing, summary and the Before payment card in one reply. What the
 * customer typed is what the transcript keeps.
 */
import type { AgentDefinition } from "@dialog/config";

const EMIRATES: Array<[RegExp, string, string]> = [
  [/abu\s*dhabi|أبو\s*ظبي|أبوظبي/i, "Abu Dhabi", "أبوظبي"],
  [/dubai|دبي/i, "Dubai", "دبي"],
  [/sharjah|الشارقة/i, "Sharjah", "الشارقة"],
  [/ajman|عجمان/i, "Ajman", "عجمان"],
  [/umm\s*al\s*quwain|أم\s*القيوين/i, "Umm Al Quwain", "أم القيوين"],
  [/ras\s*al\s*khaimah|رأس\s*الخيمة/i, "Ras Al Khaimah", "رأس الخيمة"],
  [/fujairah|الفجيرة/i, "Fujairah", "الفجيرة"],
];
/** What a box button's label carries besides the number and the emirate. */
const BUTTON_NOISE = /mybox|myhome(?:\s*instant)?|basic|premium(?:\s*plus)?|expires?|expiring|expired|ينتهي|تنتهي|انتهى|منتهي|\d\d-\d\d-\d{4}|\d{4}-\d\d-\d\d|po\s*box|box|صندوق(?:\s*البريد)?|رقم|in\b|في|[·•،,.()（）\s-]/gi;
const BOX = /^\s*(?:po\s*box|box|صندوق(?:\s*البريد)?|رقم|#)?\s*#?(\d{3,8})\b/i;
const ABOUT_RENEWAL = /renew|تجديد|تجدد|يجدد|جدّد|جدد/i;
/**
 * AUTO-RENEWAL IS NOT A RENEWAL (31 December 2026, staging). "Switch on
 * auto-renewal for my Dubai PO Box" was answered with "which one?", and the
 * answer, "PO Box 50500 in Dubai", became the Renew pill: the word that made
 * the question "about renewing" was the one inside "auto-renewal". The
 * auto-renewal phrases are taken out before the question is read.
 */
const AUTO_RENEWAL = /auto-?\s?renew(?:al|ed|ing|s)?|automatic(?:ally)?\s+renew(?:al|ed|ing|s)?|التجديد\s+التلقائي|تجديد\s+تلقائي|تجدد\s+تلقائياً?|يجدد\s+تلقائياً?/gi;
const aboutRenewal = (text: string) => ABOUT_RENEWAL.test(text.replace(AUTO_RENEWAL, " "));

/** The customer's message, or the renew pill it stands for. */
export function boxTapAsRenewPill(message: string, history: { role: string; content: string }[], def: Pick<AgentDefinition, "tenantSlug">): string {
  if (def.tenantSlug !== "nxn") return message;
  const m = message.match(BOX);
  if (!m) return message;
  const box = m[1]!;
  let rest = message.slice(m[0].length);
  let emirate: [string, string] | undefined;
  for (const [re, en, ar] of EMIRATES) { if (re.test(rest)) { emirate = [en, ar]; rest = rest.replace(re, " "); break; } }
  if (/\p{L}/u.test(rest.replace(BUTTON_NOISE, " "))) return message; // they said something more: not a tap
  const last = [...history].reverse().find((h) => h.role === "assistant")?.content ?? "";
  // The renewal may be in the customer's own words rather than the question: "Renew my PO Box"
  // → "What's your PO Box number and which emirate?" → "5200, Dubai" (7 Dec 2026, S3.2). The
  // question must still be asking for a box, so a number given for anything else stays as typed.
  const lastIdx = history.map((h) => h.role).lastIndexOf("assistant");
  const userBefore = lastIdx > 0 ? [...history.slice(0, lastIdx)].reverse().find((h) => h.role === "user")?.content ?? "" : "";
  const asksForBox = /(po\s*box|box)\s*(number|no\.?)|which\s+(po\s*)?box|رقم\s*(صندوق|الصندوق)|أي\s*صندوق/i.test(last);
  if (!aboutRenewal(last) && !(asksForBox && aboutRenewal(userBefore))) return message;
  const arabic = /[؀-ۿ]/.test(message) || (!/[A-Za-z]/.test(message) && /[؀-ۿ]/.test(last));
  // The full opener sentence (the persona names it for guests too), not the short pill: the
  // one-tap rules key on it, and "for one more year, same bundle and options" leaves the model
  // nothing to confirm.
  return arabic
    ? `جدّد صندوق البريد ${box}${emirate ? ` في ${emirate[1]}` : ""} لسنة إضافية بنفس الباقة والخيارات.`
    : `Renew my PO Box ${box}${emirate ? ` in ${emirate[0]}` : ""} for one more year, same bundle and options.`;
}
