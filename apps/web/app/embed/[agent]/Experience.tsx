"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PaperPlaneRight,
  Stop,
  ShieldSlash,
  GlobeSimple,
  SignIn,
  SignOut,
  UserCircleCheck,
  TextAlignLeft,
  FileText,
  ListChecks,
  CaretDown,
  ArrowCounterClockwise,
  CheckCircle,
  Circle,
  Warning,
  ArrowRight,
  List,
  Plus,
  Spinner,
  UploadSimple,
  ArrowClockwise,
  LockSimple,
  ArrowSquareOut,
  ArrowsOutSimple,
  ArrowsInSimple,
  Camera,
  DeviceMobile,
  Info,
  CaretLeft,
  PencilSimple,
  Check,
  X,
} from "@phosphor-icons/react";
import QRCode from "qrcode";
import { tr, evalCondition, type CaseState, type Locale } from "@dialog/config";
import { MIRA, miraRootVars, entityMark } from "@/lib/miraBrand";
import { docSignature } from "@/lib/caseDocs";
import { Markdown, TypewriterMarkdown, Rail, RailContext, SlideToPay, VoiceIntentContext, type UploadCtx, type BatchFile } from "./Markdown";
import { concernsToggles } from "@/lib/voiceToggles";
import { useVoiceChat } from "./useVoiceChat";
import { useTurnstile } from "./useTurnstile";
import type { PublicAgent } from "./types";
import { showSurvey } from "./customerPulse";
import { maskForDisplay } from "@/lib/maskIdentity";
import { openExternal, isNative, postNative, nativeToken, nativeHandoff, onNativeEvent, type ExternalWindow } from "./nativeBridge";
import { humanizeKey, humanizeValue } from "./humanize";
// `fetch` in this file is the widget's own: the same call, with the conversation
// tokens this browser holds added to requests to our API (see
// ./conversationTokens). Imported under the plain name on purpose, so a call
// added here later carries them without anyone having to remember to.
import { apiFetch as fetch, rememberConversationToken, conversationTokenFor } from "./conversationTokens";

/**
 * The Mira presence: the MIRA PEARL from the Mira Pearl Dev Kit (3 December
 * 2026) — the live WebGL pearl with the Mira bird printed into the silk,
 * `public/mira-pearl.js` copied unchanged from the kit's web/mira-pearl.js. It
 * replaces the CSS imitation (gradients with a flat bird stamped on top).
 *
 * As the kit's SPEC says: one calm loop in every state (the voice's listening
 * and speaking are shown by the bar, not by the pearl), the app's navy shadow,
 * a still frame under reduce-motion, paused off screen — all done by the
 * element itself. The kit's still (`mira-pearl-still.png`) sits behind it, so
 * a device without WebGL, or the moment before the script loads, shows the
 * pearl rather than nothing.
 */
let pearlScriptRequested = false;
function usePearlScript() {
  useEffect(() => {
    if (pearlScriptRequested || typeof window === "undefined") return;
    pearlScriptRequested = true;
    if (window.customElements?.get("mira-pearl")) return;
    const s = document.createElement("script");
    s.src = "/mira-pearl.js";
    s.async = true;
    document.head.appendChild(s);
  }, []);
}
function Orb({ size = 36 }: { size?: number }) {
  usePearlScript();
  return (
    <span className="dlg-pearl" style={{ width: size, height: size }} aria-hidden="true">
      <mira-pearl size={size} />
    </span>
  );
}

interface PaymentInfo {
  reference: string;
  link?: string;
  amount: number;
  currency: string;
}

/** Inlined at build time (next.config env); /api/version returns the server's. */
const BUILD_ID = process.env.DIALOG_BUILD ?? "";
/** A chat idle longer than this is offered a fresh start when the tab is next seen. */
const STALE_CHAT_MS = 12 * 60 * 60 * 1000;

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  citations?: string[];
  payment?: PaymentInfo;
  /** When this message was said, ISO. Absent on older persisted messages. */
  at?: string | null;
  /** The proactive account pulse — a long visual summary. Voice mode speaks only
   *  its intro line rather than reading the whole snapshot aloud. */
  pulse?: boolean;
  /** A master agent's first opening of a service — its ready prompts sit under it. */
  opening?: boolean;
}

/**
 * The clock beside a message.
 *
 * Emirates Post asked for a timestamp on each part of the conversation, in the
 * same breath as asking for the moment of consent to be auditable — so the
 * transcript reads as a record rather than a chat. Shown in the customer's own
 * locale and timezone, to the minute: the second belongs in the audit log, not
 * on screen beside "Which bundle suits you?".
 */
function messageTime(at: string | null | undefined, locale: string): string {
  if (!at) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return d.toLocaleTimeString(locale === "ar" ? "ar-AE" : "en-GB", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return d.toISOString().slice(11, 16);
  }
}

export const STR = {
  en: {
    placeholder: "Ask Mira",
    sources: "Sources",
    case: "Your application",
    caseSub: "Builds itself as you talk",
    emptyTitle: "Nothing to assemble yet",
    emptyBody: "As we talk, your application takes shape here: details, documents, and what's left.",
    missing: "Submission readiness",
    requirements: "Requirements",
    ready: "Ready to submit",
    readyShort: "ready",
    reference: "Reference",
    receipt: "Download receipt",
    signIn: "Sign in",
    close: "Close",
    signedIn: "Signed in",
    account: "Account",
    yourBoxes: "Your PO Boxes",
    renewBox: "Renew",
    signOut: "Sign out",
    signOutHint: "to use a different Emirates ID",
    signedOut: "You are signed out.",
    signOutConfirm: "Sign out?",
    expand: "Expand",
    collapse: "Collapse",
    reset: "New chat",
    /* Freshness (16 Dec): a tab left open for days. */
    staleChat: (when: string) => `This chat is from ${when}. Start a new one?`,
    staleContinue: "Continue",
    refresh: "Refresh",
    stop: "Stop",
    send: "Send",
    /* The voice bar and the mic button. English-only until now, in a widget
       whose whole point is that it follows the customer's language — reported
       on 11 September alongside "Looking up your box". */
    voiceStart: "Talk to the assistant",
    voiceOn: "Voice on",
    voiceStop: "Turn off",
    voiceConnecting: "Connecting…",
    voiceSpeaking: "Speaking…",
    voiceListening: "Listening…",
    voiceInterrupt: "Speak now",
    voiceTapToTalk: "Tap the mic to speak",
    withdraw: "Withdraw & erase",
    withdrawHint: "Withdraw my permission — stop everything and erase what was collected",
    withdrawing: "Withdrawing…",
    documents: "Documents",
    details: "Details",
    activity: "What has been done",
    activityEmpty: "Nothing has been done on your behalf yet.",
    activityConsent: "Your approval",
    activityLoad: "Show what has been done",
    online: "Online",
    upload: "Upload",
    uploading: "Uploading…",
    uploaded: "Uploaded",
    replace: "Replace",
    optional: "optional",
    upTo: "up to",
    suggestions: "Suggested",
    askAnything: "Ask anything, or start with",
    readyPrompt: "Ready to send — just fill in the blanks",
    enterToSend: "Enter to send",
    poweredBy: "AI assistant",
    securePayment: "Secure payment",
    payNow: "Pay now",
    payWaiting: "Complete the payment in the secure window…",
    payPaid: "Payment received",
    payFailed: "Payment unsuccessful",
    payRetry: "Try again",
    payNote: "Processed by the payment gateway. Card details never touch this chat.",
    payWindowClosed: "The payment window was closed.",
    takePhoto: "Take photo",
    fromPhone: "From phone",
    scanTitle: "Upload from your phone",
    scanHint: "Scan this code with your phone camera to open the upload page for this application. Files you add there appear here automatically.",
    done: "Done",
    caseTab: "Your application",
    menu: "Menu",
    today: "Today",
    thinking: "Thinking…",
    language: "العربية",
    openCase: "Open your application",
    backToChat: "Back to chat",
    caseStatus: { draft: "Draft", ready: "Ready", submitted: "Submitted", escalated: "Escalated" } as Record<string, string>,
    docStatus: { pending: "pending", uploaded: "uploaded", rejected: "rejected", accepted: "accepted" } as Record<string, string>,
    missingKind: { field: "field", document: "document" } as Record<string, string>,
  },
  ar: {
    placeholder: "اسأل ميره",
    sources: "المصادر",
    case: "طلبك",
    caseSub: "يُبنى أثناء حديثك",
    emptyTitle: "لا يوجد ما يُجمع بعد",
    emptyBody: "أثناء المحادثة، يتشكّل طلبك هنا: التفاصيل والمستندات وما تبقّى.",
    missing: "جاهزية الإرسال",
    requirements: "المتطلبات",
    ready: "جاهز للإرسال",
    readyShort: "جاهز",
    reference: "الرقم المرجعي",
    receipt: "تحميل الإيصال",
    signIn: "تسجيل الدخول",
    close: "إغلاق",
    signedIn: "تم الدخول",
    account: "الحساب",
    yourBoxes: "صناديق البريد الخاصة بك",
    renewBox: "تجديد",
    signOut: "تسجيل الخروج",
    signOutHint: "لاستخدام هوية إماراتية أخرى",
    signedOut: "تم تسجيل خروجك.",
    signOutConfirm: "تسجيل الخروج؟",
    expand: "توسيع",
    collapse: "تصغير",
    reset: "محادثة جديدة",
    staleChat: (when: string) => `هذه المحادثة من ${when}. هل تريد بدء محادثة جديدة؟`,
    staleContinue: "متابعة",
    refresh: "تحديث",
    stop: "إيقاف",
    send: "إرسال",
    voiceStart: "تحدّث إلى المساعد",
    voiceOn: "الصوت مفعّل",
    voiceStop: "إيقاف",
    voiceConnecting: "جارٍ الاتصال…",
    voiceSpeaking: "جارٍ التحدث…",
    voiceListening: "جارٍ الاستماع…",
    voiceInterrupt: "تحدّث الآن",
    voiceTapToTalk: "اضغط على الميكروفون للتحدث",
    withdraw: "سحب الإذن ومسح البيانات",
    withdrawHint: "اسحب إذني — أوقِف كل شيء وامسح ما تم جمعه",
    withdrawing: "جارٍ السحب…",
    documents: "المستندات",
    details: "التفاصيل",
    activity: "ما تم تنفيذه نيابةً عنك",
    activityEmpty: "لم يُنفَّذ أي إجراء نيابةً عنك بعد.",
    activityConsent: "موافقتك",
    activityLoad: "عرض ما تم تنفيذه",
    online: "متصل",
    upload: "رفع",
    uploading: "جارٍ الرفع…",
    uploaded: "تم الرفع",
    replace: "استبدال",
    optional: "اختياري",
    upTo: "حتى",
    suggestions: "مقترحات",
    askAnything: "اسأل أي شيء، أو ابدأ بـ",
    readyPrompt: "جاهزة للإرسال — أكمل الفراغات فقط",
    enterToSend: "اضغط Enter للإرسال",
    poweredBy: "مساعد ذكي",
    securePayment: "دفع آمن",
    payNow: "ادفع الآن",
    payWaiting: "أكمل الدفع في النافذة الآمنة…",
    payPaid: "تم استلام الدفعة",
    payFailed: "لم تكتمل عملية الدفع",
    payRetry: "حاول مرة أخرى",
    payNote: "تتم المعالجة عبر بوابة الدفع. بيانات البطاقة لا تمر عبر هذه المحادثة.",
    payWindowClosed: "تم إغلاق نافذة الدفع.",
    takePhoto: "التقاط صورة",
    fromPhone: "من الهاتف",
    scanTitle: "الرفع من هاتفك",
    scanHint: "امسح هذا الرمز بكاميرا هاتفك لفتح صفحة رفع المستندات لهذا الطلب. الملفات التي تضيفها هناك تظهر هنا تلقائياً.",
    done: "تم",
    caseTab: "طلبك",
    menu: "القائمة",
    today: "اليوم",
    thinking: "أفكّر…",
    language: "English",
    openCase: "افتح طلبك",
    backToChat: "العودة للمحادثة",
    caseStatus: { draft: "مسودة", ready: "جاهز", submitted: "تم الإرسال", escalated: "محوّل لموظف" } as Record<string, string>,
    docStatus: { pending: "قيد الانتظار", uploaded: "تم الرفع", rejected: "مرفوض", accepted: "مقبول" } as Record<string, string>,
    missingKind: { field: "حقل", document: "مستند" } as Record<string, string>,
  },
} as const;


/**
 * Render a captured value for the application panel. Dates are stored ISO
 * (YYYY-MM-DD) but must always be SHOWN as DD-MM-YYYY (FB-1439), including any
 * ISO timestamp the backend returned, so the panel never contradicts the chat.
 */
/**
 * The Latin text in a message that a translation into Arabic would actually
 * change. Fence lines, the card keys the app parses, links, emails, references
 * and the names kept in English (AED, UAE PASS, MyBox…) are left as they are by
 * /api/translate, so a reply whose only Latin is one of these is not sent.
 */
function latinToTranslate(text: string): string {
  return text
    .replace(/^```\w*\s*$/gm, "")
    .replace(/^\s*-?\s*(title|price|desc|badge|confirm|key|total)\s*:/gim, "")
    .replace(/https?:\/\/\S+|[\w.+-]+@[\w-]+\.[\w.]+/g, "")
    .replace(/\b(?=[A-Za-z]*\d)[A-Za-z0-9-]+\b/g, "")
    .replace(/\b(AED|UAE\s*PASS|UAE\s*PAY|MyBox|MyHome|Mira|Emirates Post|EPGL|SME|CEP|PO|P\.O\.|OK)\b/gi, "");
}

/**
 * ARABIC VALUES ARE DATA, NOT WORDS TO TRANSLATE (FB-2500, 13 December 2026).
 *
 * An English conversation's summary card carries the company's Arabic name
 * (a Salesforce field, read off the trade licence). The transcript translator
 * sends any message with Arabic in it "to English", and it came back with the
 * Arabic rows rewritten in English: "Company (Arabic): ECONOMIC ADVANTAGE …",
 * reported twice by EPGL. The stored message and the case were right all
 * along; only the screen was wrong. So the values of card rows, and of any line
 * labelled Arabic, are held back as placeholders and put back afterwards.
 */
const ARABIC = /[\u0600-\u06FF]/;
export function protectArabicValues(text: string): { masked: string; values: string[] } {
  const values: string[] = [];
  let inCard = false;
  const masked = text
    .split("\n")
    .map((line) => {
      const fence = line.match(/^\s*```\s*(\w*)\s*$/);
      if (fence) {
        inCard = Boolean(fence[1]) && /^(summary|cards)$/i.test(fence[1]!);
        if (!fence[1]) inCard = false;
        return line;
      }
      const row = line.match(/^(\s*(?:[-*]\s*)?(?:\*\*)?[^:\n]{1,60}?:(?:\*\*)?\s*)(.+)$/);
      if (!row || !ARABIC.test(row[2]!)) return line;
      if (!inCard && !/arabic|عربي/i.test(row[1]!)) return line;
      values.push(row[2]!);
      return `${row[1]}\u27E6A${values.length - 1}\u27E7`;
    })
    .join("\n");
  return { masked, values };
}
export function restoreArabicValues(translated: string, values: string[], original: string): string {
  let out = translated;
  for (let i = 0; i < values.length; i++) {
    const token = `\u27E6A${i}\u27E7`;
    if (!out.includes(token)) return original;
    out = out.replace(token, values[i]!);
  }
  return out;
}

/** The translation cache key: the target language and the message's own text — never its position. */
export function xlateKey(locale: string, content: string): string {
  return `${locale}\u0000${content}`;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2}))?/;
export function displayValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  const s = String(v);
  // A multi-choice answer is stored "Chilled;Frozen;…" (Salesforce's
  // multi-select format); shown with spaces so it wraps in the panel.
  if (/^[^;]+(;[^;]+)+$/.test(s)) return s.split(";").map((x) => x.trim()).join(", ");
  const m = s.match(ISO_DATE_RE);
  if (!m) return s;
  const date = `${m[3]}-${m[2]}-${m[1]}`;
  // A CONSENT TIMESTAMP IS NOT A DATE. Emirates Post asked for the moment of
  // acceptance to be auditable, and this function used to throw the time away —
  // "2026-09-15T08:41:03.000Z" rendered as "15-09-2026", which is the one part
  // of it nobody needed. An expiry date still renders as a date, because that is
  // all it is.
  return m[4] ? `${date} ${m[4]}:${m[5]} UTC` : date;
}

/**
 * QR hand-off (feedback FB-6, web): on a computer the customer scans this to open
 * the per-conversation mobile upload page on their phone; whatever they upload
 * there flows into the same case (the desktop polls the conversation and the
 * panel updates live). The QR is rendered locally (no external image service).
 */
function QrModal({
  url,
  strings,
  onClose,
}: {
  url: string;
  strings: { scanTitle: string; scanHint: string; done: string };
  onClose: () => void;
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    QRCode.toDataURL(url, { margin: 1, width: 360, errorCorrectionLevel: "M" })
      .then((d) => alive && setDataUrl(d))
      .catch(() => alive && setDataUrl(null));
    return () => {
      alive = false;
    };
  }, [url]);
  return (
    <div className="dlg-qr-overlay" onClick={onClose} role="dialog" aria-modal="true">
      <div className="dlg-qr-card" onClick={(e) => e.stopPropagation()}>
        <h4>{strings.scanTitle}</h4>
        <p>{strings.scanHint}</p>
        {dataUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="dlg-qr-img" src={dataUrl} alt="QR code" />
        ) : (
          <div className="dlg-qr-img" />
        )}
        <a className="dlg-qr-link" href={url} target="_blank" rel="noreferrer">
          {url}
        </a>
        <button className="dlg-qr-close" onClick={onClose}>
          {strings.done}
        </button>
      </div>
    </div>
  );
}

/**
 * Maps a streamed tool/lookup event to a short, human status line shown while the
 * assistant works through a (silent, multi-second) tool round. Matches on generic
 * keywords so it never leaks a raw internal tool name; falls back to a neutral line.
 */
/**
 * What to say while the turn is still running but nothing is arriving.
 *
 * Reported 16 September: "it took a while to load the buttons — after 10
 * seconds did the buttons load". The reply had already printed its prose and
 * the customer was looking at a finished-looking message with no sign that the
 * assistant was still working. It was: the model writes the prose, records what
 * the customer chose, and only then writes the buttons.
 *
 * The status line beside a tool round covered the INTEGRATION tools only —
 * anything that calls out to Emirates Post or EPGL — and recording a field is
 * not one of those, so the commonest silent stretch in any journey was the one
 * with nothing on screen.
 */
const WORKING = (ar: boolean) => (ar ? "جارٍ العمل على طلبك…" : "Working on it…");

/**
 * THE ARABIC VERB FOR WORK IN PROGRESS IS NOT THE ONE FOR SHOWING.
 *
 * Emirates Post's Arabic reviewer, 21 September, having read the live
 * transcripts: «سأجلب» is correct and reads as physically bringing something,
 * which is not what happens on a screen. «سأعرض» ("I will show you") is the
 * customer-facing verb, and «سأتحقق» ("I will check") is right when the thing
 * being described really is a check rather than a presentation.
 *
 * These lines are the second case. They appear WHILE the lookup runs, so
 * nothing is being shown yet — "checking" is what is happening. The other verb
 * belongs in the assistant's own sentence, which is a prompt rule; see
 * prompt.ts.
 */
function toolStatusLabel(ev: { type: string; tool?: string; kind?: string }, ar: boolean): string {
  const t = (ev.tool || "").toLowerCase();
  const L = (en: string, arb: string) => (ar ? arb : en);
  if (ev.type === "lookup") return L("Tracking your shipment…", "جارٍ تتبّع شحنتك…");
  /**
   * The account lookup had no label, and it is the longest wait in the product.
   *
   * Reported from the mobile app, 11 September: "the 'Working on it…' message
   * keeps loading for almost a minute". The account pulse walks every box on
   * the account and prices the ones that are due, and the tool that starts it —
   * nxn_boxes_for_customer — matched none of the patterns below, so the one
   * minute with the most going on behind it was the one with the vaguest thing
   * to say about it.
   */
  if (/boxes_for_customer|companies_for_customer|account/.test(t)) return L("Fetching your account…", "جارٍ التحقق من بيانات حسابك…");
  if (/saved_cards|cards/.test(t)) return L("Checking your saved cards…", "جارٍ التحقق من بطاقاتك المحفوظة…");
  if (/details/.test(t)) return L("Looking up your box…", "جارٍ التحقق من بيانات صندوقك…");
  if (/pricing|charges/.test(t)) return L("Checking pricing…", "جارٍ حساب السعر…");
  if (/boxlocations|branch/.test(t)) return L("Finding branches…", "جارٍ إيجاد الفروع…");
  if (/bundle/.test(t)) return L("Fetching packages…", "جارٍ التحقق من الباقات المتاحة…");
  if (/options|entities|expiry/.test(t)) return L("Getting the details…", "جارٍ التحقق من التفاصيل…");
  return L("Working on it…", "جارٍ العمل على طلبك…");
}

/**
 * In-chat secure payment card. The hosted gateway page opens in a centered
 * popup (card data never touches the chat — PCI stays with the gateway); while
 * it's open we poll the payment status, and the moment the webhook settles it
 * the card flips to paid/failed and `onPaid` lets the conversation continue.
 */
function PaymentCard({
  payment,
  conversationId,
  strings,
  locale,
  onPaid,
}: {
  payment: PaymentInfo;
  conversationId: string | null;
  strings: (typeof STR)[Locale];
  locale: Locale;
  onPaid: () => void;
}) {
  const [phase, setPhase] = useState<"ready" | "waiting" | "paid" | "failed">("ready");
  const [note, setNote] = useState<string | null>(null);
  const popupRef = useRef<ExternalWindow | null>(null);
  const paidRef = useRef(false);

  const amountFmt = useMemo(() => {
    try {
      return new Intl.NumberFormat(locale === "ar" ? "ar-AE" : "en-AE", {
        style: "currency",
        currency: payment.currency,
      }).format(payment.amount);
    } catch {
      return `${payment.amount} ${payment.currency}`;
    }
  }, [payment.amount, payment.currency, locale]);

  const openPopup = useCallback(() => {
    if (!payment.link) return;
    // In a WebView the native host opens it; polling picks the result up either
    // way, so nothing here waits on the window itself.
    popupRef.current = openExternal(payment.link, { name: "dlg-pay", kind: "payment" });
    setNote(null);
    setPhase("waiting");
  }, [payment.link]);

  useEffect(() => {
    if (phase !== "waiting" || !conversationId) return;
    let cancelled = false;
    let closedPolls = 0;
    const tick = async () => {
      try {
        const res = await fetch(
          `/api/payments/status?reference=${encodeURIComponent(payment.reference)}&conversationId=${encodeURIComponent(conversationId)}`
        );
        if (!res.ok || cancelled) return;
        const { status } = (await res.json()) as { status?: string };
        if (cancelled) return;
        if (status === "paid") {
          setPhase("paid");
          // Close the gateway window ourselves. It ends on "Thank you, your
          // payment has been received" with a Return to basket button that has no
          // basket to return to, so the customer is left looking at a finished
          // payment page while the conversation has already moved on behind it.
          try { popupRef.current?.close(); } catch { /* already gone, or blocked */ }
          if (!paidRef.current) {
            paidRef.current = true;
            onPaid();
          }
          return;
        }
        if (status === "failed") {
          setPhase("failed");
          return;
        }
      } catch {
        /* transient — keep polling */
      }
      // Customer dismissed the payment window without paying → offer the button again.
      if (popupRef.current?.closed) {
        closedPolls++;
        if (closedPolls >= 2) {
          setPhase("ready");
          setNote(strings.payWindowClosed);
        }
      }
      if (elapsed() > STOP_AFTER_MS) setPhase("ready"); // ~10 min safety stop
    };
    /**
     * QUICK AT FIRST, THEN CALM.
     *
     * 2.5 seconds for the first half-minute, because most payments settle in
     * that window and the customer is watching. After that the gateway is
     * asked every six seconds instead.
     *
     * It matters since 3 November: a failed attempt no longer ends a payment,
     * so this used to run flat out for ten minutes — about 240 polls, each one
     * minting its own OAuth token — against the same UAT the customer was
     * trying to pay through. Ten minutes now costs about 100 calls rather than
     * 240, and the adapter reuses a token across them.
     */
    const started = Date.now();
    const elapsed = () => Date.now() - started;
    const FAST_FOR_MS = 30_000;
    const STOP_AFTER_MS = 600_000;
    let id: ReturnType<typeof setTimeout>;
    const loop = () => {
      id = setTimeout(async () => {
        await tick();
        if (!cancelled) loop();
      }, elapsed() < FAST_FOR_MS ? 2500 : 6000);
    };
    void tick();
    loop();
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [phase, conversationId, payment.reference, onPaid, strings]);

  // MIRA 2.0: the reference's payment step — the amount large, a slide to pay.
  // The slide opens the gateway's page exactly as the button did.
  return (
    <Rail>
      <div className={`dlg-paycard ${phase}`}>
        <div className="dlg-paycard-head">
          <span className="dlg-paycard-icon">
            <LockSimple size={14} weight="fill" />
          </span>
          <span className="dlg-paycard-title">{strings.securePayment}</span>
          <span className="dlg-paycard-amount">{amountFmt}</span>
        </div>
        {phase === "ready" || phase === "waiting" || phase === "paid" ? (
          <SlideToPay
            method={strings.securePayment}
            onPay={openPopup}
            state={phase === "paid" ? "done" : phase === "waiting" ? "busy" : "ready"}
            disabled={!payment.link}
            locale={locale}
          />
        ) : null}
        {phase === "ready" ? (
          <>
            {note ? <div className="dlg-paycard-note warn">{note}</div> : null}
            <div className="dlg-paycard-note">{strings.payNote}</div>
          </>
        ) : null}
        {phase === "waiting" ? (
          <div className="dlg-paycard-status">
            {strings.payWaiting}
          </div>
        ) : null}
        {phase === "failed" ? (
          <>
            <div className="dlg-paycard-status failed">
              <Warning size={16} weight="fill" />
              {strings.payFailed}
            </div>
            <button className="dlg-paybtn ghost" onClick={openPopup} disabled={!payment.link}>
              {strings.payRetry}
            </button>
          </>
        ) : null}
      </div>
    </Rail>
  );
}

/**
 * A short, non-reversible mark for a token we already hold.
 *
 * Only ever compared against a token in memory, so it needs to distinguish and
 * nothing more — there is nothing to be gained from what is stored, which is
 * the point of not storing the token.
 */
function fingerprint(token: string): string {
  let h = 5381;
  for (let i = 0; i < token.length; i++) h = ((h << 5) + h + token.charCodeAt(i)) | 0;
  return `${token.length.toString(36)}.${(h >>> 0).toString(36)}`;
}

/**
 * Where a conversation should START, named from outside it (2026-10-08).
 *
 * "One tap to renew": the app's box list, the page's Renew link or the panel
 * beside the chat names the box, and the conversation opens on renewing it —
 * no greeting, no "which box?", no list. It arrives as query parameters on the
 * embed URL, as a `start` message from the host page, or from the Renew action
 * on a box in the panel. It becomes the customer's FIRST MESSAGE, in their
 * language, so everything downstream — the journey, the gates, the audit —
 * sees a request the customer made rather than a shortcut the widget took.
 */
export type StartIntent = { journey?: string; box?: string; emirate?: string; force?: boolean };

/** Emirates Post names emirates in full on the account list; their API wants the code. */
const EMIRATE_CODES: Record<string, string> = {
  "abu dhabi": "AUH", "أبوظبي": "AUH", "أبو ظبي": "AUH", auh: "AUH",
  dubai: "DXB", "دبي": "DXB", dxb: "DXB",
  sharjah: "SHJ", "الشارقة": "SHJ", shj: "SHJ",
  ajman: "AJM", "عجمان": "AJM", ajm: "AJM",
  "umm al quwain": "UAQ", "أم القيوين": "UAQ", uaq: "UAQ",
  "ras al khaimah": "RAK", "رأس الخيمة": "RAK", rak: "RAK",
  fujairah: "FUJ", "الفجيرة": "FUJ", fuj: "FUJ",
};

/**
 * The opening message a start intent becomes, in the conversation's language.
 *
 * It states the term and "same bundle and options" (2026-10-08, the team's
 * decision for One Tap): a customer who tapped Renew wants what they have for
 * another year, and a detail the customer STATED is collected, not a proposal
 * we pre-selected for them. Anyone who wants longer, or a different bundle,
 * says so in the next message and the ordinary flow takes over.
 */
export function renewalOpener(i: StartIntent, locale: Locale): string {
  const raw = (i.emirate ?? "").trim();
  const code = raw ? EMIRATE_CODES[raw.toLowerCase()] ?? (/^[A-Za-z]{3}$/.test(raw) ? raw.toUpperCase() : "") : "";
  const where = raw ? (code && code !== raw.toUpperCase() ? `${raw} (${code})` : code || raw) : "";
  const box = (i.box ?? "").trim();
  if (locale === "ar") return box ? `جدّد صندوق البريد ${box}${where ? ` في ${where}` : ""} لسنة إضافية، بنفس الباقة والخيارات.` : "أرغب في تجديد صندوق البريد الخاص بي لسنة إضافية، بنفس الباقة والخيارات.";
  return box ? `Renew my PO Box ${box}${where ? ` in ${where}` : ""} for one more year, same bundle and options.` : "Renew my PO Box for one more year, same bundle and options.";
}

export function Experience({
  agent: front,
  initialLocale,
  initialConversationId,
  initialConversationToken,
  uaePassToken,
  embedded,
  initialStart,
}: {
  agent: PublicAgent;
  initialLocale: Locale;
  initialConversationId?: string;
  /** The token for `initialConversationId` when the address carried one (?ct=). */
  initialConversationToken?: string;
  uaePassToken?: string;
  /** Rendered inside the launcher iframe, so the host can be asked to expand. */
  embedded?: boolean;
  /** Open straight into a journey — the renewal of a named box — see StartIntent. */
  initialStart?: StartIntent;
}) {
  /**
   * A MASTER AGENT (lib/masterAgent): the widget wears the master's name,
   * theme and greeting, and BEHAVES as whichever delegate holds the
   * conversation — its sign-in, uploads, progress and every API call go to
   * that delegate, exactly as on its own embed. The server says which one in
   * an `agent` event at the start of each routed turn. For an ordinary agent
   * `agent` is simply the prop.
   */
  const masterSlug = front.delegates?.length ? front.slug : null;
  const [activeSlug, setActiveSlug] = useState<string | null>(front.defaultDelegate ?? front.delegates?.[0]?.slug ?? null);
  const activeRef = useRef<string | null>(activeSlug);
  useEffect(() => {
    if (!masterSlug) return;
    try {
      const saved = window.localStorage.getItem(`dlg-active-${masterSlug}`);
      if (saved && front.delegates!.some((d) => d.slug === saved)) {
        activeRef.current = saved;
        setActiveSlug(saved);
      }
    } catch {
      /* private mode */
    }
  }, [masterSlug, front.delegates]);
  const agent: PublicAgent = useMemo(() => {
    if (!front.delegates?.length) return front;
    const d = front.delegates.find((x) => x.slug === activeSlug) ?? front.delegates[0]!;
    return {
      ...d,
      name: front.name,
      theme: front.theme,
      greeting: front.greeting,
      // The master's own, if it has any; otherwise the active service's (NXN's "Renew in two steps").
      readyPrompts: front.readyPrompts?.length ? front.readyPrompts : d.readyPrompts,
      locales: front.locales,
      allowedOrigins: front.allowedOrigins,
      journeys: front.journeys,
    };
  }, [front, activeSlug]);
  /** Which conversation belongs to which delegate, so returning to a service returns to its conversation. */
  const convMapKey = `dlg-convs-${front.slug}`;
  const readConvMap = useCallback((): Record<string, string> => {
    try {
      const v = JSON.parse(window.localStorage.getItem(convMapKey) ?? "{}");
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  }, [convMapKey]);

  const uaePass = useRef<string | undefined>(uaePassToken);
  const [locale, setLocale] = useState<Locale>(initialLocale);
  // On a language switch, the messages already on screen are translated into the
  // new language too (display-only, best-effort) so the whole conversation
  // follows — keyed by locale AND the message's own text (xlateKey), original
  // kept for switching back.
  //
  // NOT BY POSITION (3 Dec 2026). The key was `${index}:${locale}`; when the
  // list shifted (a re-login, a restored conversation), every bubble showed its
  // NEIGHBOUR's translation: Mira's reply, raw ```buttons and all, in the
  // customer's bubble, and the customer's "السلام عليكم" in Mira's, while the
  // voice read the real reply. Since 1 Dec every message sent is recorded, so
  // it showed on every shift. Keyed by text, a translation can only ever be
  // shown on the message it was made from.
  const [xlate, setXlate] = useState<Record<string, string>>({});
  const xlateInflight = useRef<Set<string>>(new Set());
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [caseState, setCaseState] = useState<CaseState | null>(null);

  /**
   * Tell a native host when the customer has actually finished.
   *
   * The wrapper exposes an onCompleted callback, and without this nothing ever
   * called it -- an app could not tell a completed rental from an abandoned one
   * except by watching the conversation. Fired once per reference: the case is
   * re-read on later turns and would otherwise repeat.
   */
  const announced = useRef<string | null>(null);
  useEffect(() => {
    const reference = caseState?.reference;
    if (!reference || caseState?.status !== "submitted") return;
    if (announced.current === reference) return;
    announced.current = reference;
    postNative({ action: "completed", reference, journey: caseState?.journeyKey ?? null });
  }, [caseState?.reference, caseState?.status, caseState?.journeyKey]);
  const [input, setInput] = useState("");
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  /**
   * A READY PROMPT IS FILLED IN, NOT SENT (FB-1831, 2026-10-12).
   *
   * NXN asked for a prompt that already carries every detail, so the customer
   * can submit and pay in two steps. Tapping one puts it in the composer with
   * the first blank selected — [number], then [emirate] — and the one message
   * they send is the renewal opener the server already recognises.
   */
  const prefillComposer = useCallback((text: string) => {
    setInput(text);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      const open = text.indexOf("[");
      const close = open === -1 ? -1 : text.indexOf("]", open + 1);
      if (open !== -1 && close !== -1) el.setSelectionRange(open, close + 1);
      else el.setSelectionRange(text.length, text.length);
    });
  }, []);
  const [streaming, setStreaming] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  /** Host sign-in popup, so a window closed without a token can be reported. */
  const hostLoginWin = useRef<ExternalWindow | null>(null);
  /**
   * The portal did not hand a sign-in back (2026-10-16). Reported: after a
   * sign-out, "Sign in" opened box.emiratespost.ae on its dashboard, still
   * signed in as the previous customer, and the window sat there. The portal
   * passes the session to the chat through our relay script, and that script
   * was found not to run on their pages; when nothing comes back, the window is
   * closed and the NEXT tap goes to UAE PASS directly instead.
   */
  const portalSignInFailed = useRef(false);
  const portalWatch = useRef<number | null>(null);
  /** The "the app never answered" timer, so a later answer can cancel it. */
  /** Watching a conversation signed in from the app's browser — see signIn. */
  const claimWatch = useRef<number | null>(null);
  const nativeAskTimer = useRef<number | null>(null);
  /** Auth as it stands NOW, for callbacks that outlive the render they were made in. */
  const authenticatedRef = useRef(false);
  useEffect(() => {
    authenticatedRef.current = authenticated;
    // An app that answered — however slowly — must not then be told it did not.
    // Signed in for real: whatever they were switching to, they have arrived.
    if (authenticated) {
      switchAccount.current = false;
      portalSignInFailed.current = false;
      try { window.localStorage.removeItem(`dlg-skip-portal-${agent.slug}`); } catch { /* private mode */ }
    }
    if (authenticated && nativeAskTimer.current) {
      window.clearTimeout(nativeAskTimer.current);
      nativeAskTimer.current = null;
      setAuthReason(null);
      setAuthInfo(null);
    }
  }, [authenticated, agent.slug]);
  const [authReason, setAuthReason] = useState<string | null>(null);
  /**
   * THE BUTTON SAYS SOMETHING THE MOMENT IT IS PRESSED.
   *
   * "When I click the sign in still nothing is happening", now for the fourth
   * time. Every round of this has had the same shape: the request goes out
   * correctly, the app does not act on it, and the customer is left looking at a
   * control that gave them nothing back. Whether the app answers is the app's
   * business; whether the button ACKNOWLEDGES is ours, and it should never have
   * depended on the far end.
   *
   * So a neutral line appears straight away, and the warning below replaces it
   * only once the wait is genuinely over. Not an error — it is not one yet.
   */
  const [authInfo, setAuthInfo] = useState<string | null>(null);
  // Friendly "what the assistant is doing" line shown during silent tool rounds.
  /**
   * WHAT the assistant is doing, not the SENTENCE that says so.
   *
   * Reported from the mobile app, 11 September: "after changing the language
   * mid-conversation, a few texts (e.g. 'Looking up your box') continue to
   * display in English instead of Arabic." They did. The label was rendered
   * once, at the moment the tool event arrived, and stored as a finished string
   * — so a language switch a second later repainted the composer, the readiness
   * bar and the pickers around a status line frozen in the language the
   * customer had just left.
   *
   * Keeping the event and translating at render time is the whole fix: the line
   * is now in whatever language the conversation is in when it is read.
   */
  const [toolEvent, setToolEvent] = useState<{ type: string; tool?: string; kind?: string } | null>(null);
  const toolStatus = toolEvent ? toolStatusLabel(toolEvent, locale === "ar") : null;
  /**
   * THE CUSTOMER'S OWN ACCOUNT OF WHAT WAS DONE FOR THEM.
   *
   * The audit trail has always been complete and always been ours. The checklist
   * asks for it the other way round — an understandable log of what the
   * assistant did in the customer's name — so the panel reads it back from the
   * actions already recorded, in their language, with the consent beside each
   * one. Loaded when they ask for it rather than on every turn: it is a thing
   * you go and look at, and the conversation above is the live version.
   */
  const [activity, setActivity] = useState<
    { at: string; requestedBy: string; executedBy: string; action: string; consent: string; result: string; reference?: string }[] | null
  >(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const [activityBusy, setActivityBusy] = useState(false);
  // One-tap permission withdrawal in flight (see withdrawPermission).
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  /** Nothing has arrived for a couple of seconds and the turn is still open. */
  const [quiet, setQuiet] = useState(false);
  const lastDelta = useRef(0);
  // Resume completion + a one-shot flag to fire the account pulse after sign-in.
  const [resumed, setResumed] = useState(false);
  const [signedInPulse, setSignedInPulse] = useState(false);
  /**
   * The customer signed out and has not asked to sign in again.
   *
   * The host page keeps its own copy of the token and re-offers it — the loader
   * re-posts it on a timer and on any storage change — so without this, signing
   * out would last until the next tick. It is lifted only by an explicit sign-in.
   */
  const signedOut = useRef(false);
  /** Where the dismissed token's fingerprint lives across a reload. */
  const dismissedKey = `dlg-signedout-${agent.slug}`;
  /**
   * THE HOST PAGE DOES NOT KNOW THEY SIGNED OUT, AND KEEPS OFFERING ITS TOKEN.
   *
   * On box-stg.emiratespost.ae our relay reads the portal's own token and posts
   * it into the widget, repeatedly, because that is how a customer who is
   * already signed in to Emirates Post arrives here signed in. Signing out of
   * the chat does not sign them out of the portal, so the token is still there
   * and still being offered.
   *
   * `signedOut` blocked it — until they pressed Sign in, which lifted the flag
   * ("asking to sign in is what lifts a sign-out"). True of UAE PASS, and
   * catastrophic here: the relay's next poll landed before UAE PASS was
   * anywhere near, and they were back in as the same person. Which is exactly
   * what was reported, three times, while I was fixing UAE PASS.
   *
   * So the TOKEN is what is refused, not the channel. The one they signed out
   * of is dead to this conversation; a DIFFERENT one — they went and signed in
   * to the portal as somebody else, which is the whole point of signing out —
   * is taken as it always was.
   */
  const dismissedHostToken = useRef<string | null>(null);
  /**
   * Is this the token they signed out of?
   *
   * In memory for this session, and by fingerprint for one that survived a
   * reload. Cleared the moment a DIFFERENT token arrives, because that is a
   * customer who has gone and signed in as somebody else — which is the whole
   * reason they signed out.
   */
  const isDismissed = useCallback(
    (token: string) => {
      if (dismissedHostToken.current === token) return true;
      let stored: string | null = null;
      try { stored = window.localStorage.getItem(dismissedKey); } catch { /* private mode */ }
      if (stored && stored === fingerprint(token)) {
        dismissedHostToken.current = token;
        return true;
      }
      // A different token: they have signed in somewhere as somebody, and the
      // old refusal has nothing left to refuse.
      if (stored) { try { window.localStorage.removeItem(dismissedKey); } catch { /* private mode */ } }
      return false;
    },
    [dismissedKey]
  );
  /**
   * The customer was signed in by the NATIVE app, not by a token we hold.
   *
   * The distinction only matters when the conversation ends. A host page hands
   * us its token and keeps re-offering it, so `uaePass.current` survives a new
   * chat and so does the sign-in. A native handoff is the opposite by design:
   * the code is single-use, worth two minutes, and the real credential never
   * comes near this page — the session lives against the CONVERSATION on the
   * server. Start a new conversation and the identity is simply not there any
   * more.
   *
   * Which is what was reported on 11 September: "refreshing the chat window
   * using the refresh button prompts the user to sign in again." It did, and no
   * token was missing — a new chat had left the only thing that knew who they
   * were behind. See resetChat, which now asks the app for another code instead
   * of quietly dropping them to guest.
   */
  const nativeIdentity = useRef(false);
  /** Latches the post-sign-in pulse to one per conversation. */
  const pulsed = useRef(false);
  // One-shot flag: the in-chat payment card saw the webhook settle → have the
  // assistant confirm + continue as soon as no turn is streaming.
  const [paymentPulse, setPaymentPulse] = useState(false);
  const [uploadingKeys, setUploadingKeys] = useState<Set<string>>(() => new Set());
  /** "Upload all at once": every file in the current batch and where it went. */
  const [batchFiles, setBatchFiles] = useState<BatchFile[]>([]);
  /** The document watcher's memory (see the in-chat documents flow below). */
  const uploadedBaseline = useRef<string | null>(null);
  const pendingDocNotify = useRef(false);
  const justUploaded = useRef(false);
  const [full] = useState(false);
  // Mobile (feedback FB-5): the case panel is a full-screen overlay toggled here.
  const [mobileCaseOpen, setMobileCaseOpen] = useState(false);
  // QR hand-off modal (feedback FB-6): the mobile upload URL currently shown.
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  /** When the phone upload page was last opened — keeps the live-sync poll running. */
  const [phoneHandoffAt, setPhoneHandoffAt] = useState<number | null>(null);
  // Voice mode is a client-only capability; gate the button after mount to avoid
  // an SSR/client hydration mismatch.
  const [voiceReady, setVoiceReady] = useState(false);
  useEffect(() => setVoiceReady(true), []);
  const scrollRef = useRef<HTMLDivElement>(null);
  const convId = useRef<string | null>(null);
  // Aborts the in-flight turn so the customer can stop the agent mid-reply.
  const abortRef = useRef<AbortController | null>(null);
  // The master's own key, so the conversation survives a switch of delegate.
  const storageKey = `dlg-conv-${front.slug}`;

  const t = STR[locale];
  const dir = locale === "ar" ? "rtl" : "ltr";

  // Field/document key -> localized label, across all journeys.
  const labelMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const j of agent.journeys)
      for (const s of j.steps) {
        for (const f of s.fields) m.set(f.key, tr(f.label, locale));
        for (const d of s.documents) m.set(d.key, tr(d.label, locale));
      }
    return m;
  }, [agent, locale]);
  // Field key -> (option value -> localized option label), so a recorded
  // "gateway" or "1_YEAR" reads as "Pay with Card" or "1 year" in the panel.
  const optionLabels = useMemo(() => {
    const m = new Map<string, Map<string, string>>();
    for (const j of agent.journeys)
      for (const s of j.steps)
        for (const f of s.fields)
          if (f.options?.length) m.set(f.key, new Map(f.options.map((o) => [o.value, tr(o.label, locale)])));
    return m;
  }, [agent, locale]);
  /** What a collected field is called and what its value reads as, for the panel. */
  const fieldLabel = useCallback((k: string) => labelMap.get(k) ?? humanizeKey(k), [labelMap]);
  const fieldValue = useCallback((k: string, v: unknown) => {
    const raw = displayValue(v);
    return optionLabels.get(k)?.get(raw) ?? humanizeValue(raw, locale);
  }, [optionLabels, locale]);

  // Conversation starters — surfaced from the agent's own journeys so the empty
  // state guides the user toward what this assistant can actually do.
  const starters = useMemo(
    () => agent.journeys.slice(0, 4).map((j) => ({ key: j.key, label: tr(j.title, locale) })),
    [agent, locale]
  );
  // A greeting that carries its own ```buttons service list (FB-1434) replaces
  // the starter grid — showing both would duplicate the same options.
  const greetingHasButtons = useMemo(() => /```\s*buttons/.test(tr(agent.greeting, locale)), [agent, locale]);

  // Inline correction of captured values (feedback FB-1325): text-like fields of
  // the ACTIVE journey get a pencil; consents/timestamps stay locked.
  // FB-1566: a journey may narrow this to the fields it marks `editable` — the
  // customer's own contact details — leaving document-sourced values read-only.
  // Journeys that mark nothing keep the original every-text-field behaviour.
  const editableKeys = useMemo(() => {
    const set = new Set<string>();
    /**
     * NOTHING IS EDITABLE ONCE IT HAS BEEN SUBMITTED OR PAID FOR.
     *
     * Every field carried a pencil, and it stayed there after the application
     * was confirmed and the terms accepted — so a customer could quietly change
     * a detail the order had already been placed on, with no re-confirmation and
     * no way for them to know whether it had changed the order or only the
     * panel. Reported 9 September as a data-integrity gap, and it is one: the
     * panel would no longer describe what was actually bought.
     *
     * A correction before submission is the point of the pencil and stays.
     */
    const settled =
      caseState?.status === "submitted" ||
      caseState?.status === "escalated" ||
      caseState?.payment?.status === "paid";
    if (settled) return set;

    const j = agent.journeys.find((x) => x.key === caseState?.journeyKey);
    const fields = (j?.steps ?? []).flatMap((s) => s.fields);
    const curated = fields.some((f) => f.editable !== undefined);
    for (const f of fields) {
      if (f.type === "boolean" || /(_consent|_accepted|_acknowledged)(_at)?$/.test(f.key)) continue;
      if (curated ? f.editable === true : true) set.add(f.key);
    }
    return set;
  }, [agent, caseState?.journeyKey, caseState?.status, caseState?.payment?.status]);
  const [editKey, setEditKey] = useState<string | null>(null);
  const [editVal, setEditVal] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const saveEdit = useCallback(async () => {
    if (!editKey || !convId.current || editBusy) return;
    setEditBusy(true);
    try {
      // Dates are shown and edited as DD-MM-YYYY (FB-1439) but stored ISO.
      const dmy = editVal.trim().match(/^(\d{2})-(\d{2})-(\d{4})$/);
      const value = dmy ? `${dmy[3]}-${dmy[2]}-${dmy[1]}` : editVal;
      const res = await fetch("/api/case/field", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentSlug: agent.slug, conversationId: convId.current, key: editKey, value }),
      });
      const json = await res.json();
      if (res.ok && json.case) {
        setCaseState(json.case);
        setEditKey(null);
      }
    } catch {
      /* keep the editor open so the user can retry */
    } finally {
      setEditBusy(false);
    }
  }, [editKey, editVal, editBusy, agent.slug]);

  // The engine's own evaluator, not a copy of it. The copy that used to live
  // here never handled `partner_count >= 2`, so every per-partner document was
  // invisible to this component's readiness count while the server counted them
  // all -- the bar the customer read and the bar the submission enforced were
  // different numbers.
  const docApplies = useCallback(
    (condition: string | undefined) => evalCondition(condition, (caseState?.data ?? {}) as Record<string, unknown>),
    [caseState]
  );

  // Submission progress for the active journey (legitimate form feedback).
  const progress = useMemo(() => {
    if (!caseState?.journeyKey) return null;
    const j = agent.journeys.find((x) => x.key === caseState.journeyKey);
    if (!j) return null;
    let total = 0;
    for (const s of j.steps) {
      total += s.fields.filter((f) => f.required && docApplies(f.condition)).length;
      total += s.documents.filter((d) => d.requirement === "mandatory" && docApplies(d.condition)).length;
    }
    if (total === 0) return null;
    const done = Math.max(0, total - caseState.readiness.missing.length);
    return { done, total, pct: Math.round((done / total) * 100) };
  }, [caseState, agent, docApplies]);

  /**
   * THE JOURNEY AS STEPS, NOT AS A PERCENTAGE (FB-1794).
   *
   * "The current status bar is not useful." It was one flat bar and a number:
   * 13% tells a customer how much is left but nothing about WHERE they are or
   * what comes next, and a percentage that moves in eighths moves rarely enough
   * to look stuck. Emirates Post asked for a stepper instead, and sent one.
   *
   * The journey already has steps with names in both languages, so there is
   * nothing to invent: a step is DONE when nothing required in it is still
   * missing, and the CURRENT step is the first that is not. Only the current
   * one is named — the others are numbers — which is how the example they sent
   * behaves and the only thing that fits "Identify & terms" into a phone width.
   *
   * Derived here beside the percentage rather than in the markup, so the bar
   * and the steps can never disagree about which step is live.
   */
  // The service the conversation is in, by name: the header's title and the
  // journey card's head (MIRA 2.0). Empty before a journey is chosen.
  const journeyTitle = useMemo(() => {
    if (!caseState?.journeyKey) return "";
    const j = agent.journeys.find((x) => x.key === caseState.journeyKey);
    return j ? tr(j.title, locale) : "";
  }, [caseState?.journeyKey, agent, locale]);
  const journeySteps = useMemo(() => {
    if (!caseState?.journeyKey) return null;
    const j = agent.journeys.find((x) => x.key === caseState.journeyKey);
    if (!j) return null;
    const missingSet = new Set(caseState.readiness.missing.map((m) => `${m.kind}:${m.key}`));
    const steps = j.steps
      .map((s) => {
        const required = [
          ...s.fields.filter((f) => f.required && docApplies(f.condition)).map((f) => `field:${f.key}`),
          ...s.documents.filter((d) => d.requirement === "mandatory" && docApplies(d.condition)).map((d) => `document:${d.key}`),
        ];
        return {
          key: s.key,
          // A step with nothing required in it has nothing to be waiting for.
          title: (locale === "ar" ? s.title?.ar : s.title?.en) || s.title?.en || s.key,
          required: required.length,
          done: required.length > 0 && required.every((k) => !missingSet.has(k)),
        };
      })
      .filter((s) => s.required > 0);
    if (steps.length < 2) return null;
    const currentIndex = steps.findIndex((s) => !s.done);
    return { steps, currentIndex: currentIndex === -1 ? steps.length - 1 : currentIndex, complete: currentIndex === -1 };
  }, [caseState, agent, docApplies, locale]);

  // Full requirements checklist (feedback FB-1437: completed items must STAY
  // visible, marked done — not vanish from the list once satisfied).
  const checklist = useMemo(() => {
    if (!caseState?.journeyKey) return [];
    const j = agent.journeys.find((x) => x.key === caseState.journeyKey);
    if (!j) return [];
    const missingSet = new Set(caseState.readiness.missing.map((m) => `${m.kind}:${m.key}`));
    const items: { kind: "field" | "document"; key: string; done: boolean }[] = [];
    for (const s of j.steps) {
      for (const f of s.fields) if (f.required && docApplies(f.condition)) items.push({ kind: "field", key: f.key, done: !missingSet.has(`field:${f.key}`) });
      for (const d of s.documents)
        if (d.requirement === "mandatory" && docApplies(d.condition))
          items.push({ kind: "document", key: d.key, done: !missingSet.has(`document:${d.key}`) });
    }
    return items;
  }, [caseState, agent, docApplies]);

  // Document slots for the active journey, merged with current upload status, so
  // the user can upload proactively (PRD: document collection step). Conditional
  // documents stay hidden until their condition holds (e.g. agent EID only after
  // the customer chooses to add an agent) — unless already uploaded.
  const docSlots = useMemo(() => {
    if (!caseState?.journeyKey) return [];
    const j = agent.journeys.find((x) => x.key === caseState.journeyKey);
    if (!j) return [];
    const byKey = new Map(caseState.documents.map((d) => [d.key, d]));
    return j.steps.flatMap((s) => s.documents).filter((d) => docApplies(d.condition) || byKey.has(d.key)).map((d) => ({
      ...d,
      status: byKey.get(d.key)?.status ?? "pending",
      fileName: byKey.get(d.key)?.fileName,
      rejectionReason: byKey.get(d.key)?.rejectionReason,
    }));
  }, [caseState, agent, docApplies]);

  // Documents still awaiting an upload — drives the mobile toggle badge and the
  // live-sync poll (so a phone/QR upload doesn't need to keep polling forever).
  const pendingDocKeys = useMemo(
    () => docSlots.filter((d) => d.status !== "uploaded" && d.status !== "accepted").map((d) => d.key),
    [docSlots]
  );
  const pendingDocCount = pendingDocKeys.length;

  // Uploads may overlap: the customer picks the trade licence and, while the
  // vision model is still reading it, picks the MOA. Both are legitimate, so
  // both are tracked, and the case is only applied by whichever finishes LAST —
  // an earlier response describes the case before the other document existed,
  // and applying it after would make that document vanish from the panel.
  const inflightUploads = useRef(0);
  const uploadDoc = useCallback(
    async (key: string, file: File) => {
      if (!convId.current) return;
      inflightUploads.current += 1;
      setUploadingKeys((prev) => new Set(prev).add(key));
      try {
        const fd = new FormData();
        fd.append("agentSlug", agent.slug);
        fd.append("conversationId", convId.current);
        fd.append("key", key);
        fd.append("file", file);
        const res = await fetch("/api/upload", { method: "POST", body: fd });
        const json = await res.json();
        inflightUploads.current -= 1;
        // Still uploading something else? That request commits after this one
        // and its response will carry both documents — let it do the update.
        /**
         * A REPLACEMENT IS AN UPLOAD, even when nothing about the case COUNTS
         * differently afterwards.
         *
         * The effect below noticed uploads by counting them, and a Replace does
         * not change any count: the slot was "uploaded" before and is "uploaded"
         * after. So on 15 September a customer was asked for the current MOA,
         * replaced the stale one, and the agent never spoke again — it was
         * never told.
         *
         * An upload we performed ourselves does not have to be deduced. Said
         * here, it also covers the one case a state comparison cannot see: the
         * same file name replacing itself.
         */
        justUploaded.current = true;
        if (json.case && inflightUploads.current === 0) setCaseState(json.case);
      } catch {
        inflightUploads.current = Math.max(0, inflightUploads.current - 1);
      } finally {
        setUploadingKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [agent.slug]
  );

  /**
   * "UPLOAD ALL AT ONCE" (lib/batchUpload).
   *
   * One request per file, two at a time — each is read by a vision model, and
   * a dozen at once would queue behind each other anyway. The case is applied
   * once, when the LAST file is in, so the turn that reports the batch fires
   * once and sees all of it; while it runs the batch counts as an upload in
   * flight, which keeps the live-sync poll from applying a half-finished case
   * and firing that turn early.
   */
  const uploadBatch = useCallback(
    async (files: File[]) => {
      if (!convId.current || !files.length) return;
      const start = batchFiles.length;
      setBatchFiles((prev) => [...prev, ...files.map((f) => ({ name: f.name, status: "uploading" as const }))]);
      setUploadingKeys((prev) => new Set(prev).add("__batch__"));
      inflightUploads.current += 1;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let lastCase: any = null;
      const queue = files.map((f, i) => ({ f, i: start + i }));
      /**
       * The documents that say who the partners ARE go first, alone, so a
       * passport read after them can be matched to its partner by name. Only a
       * hint from the file name — the server places nothing by it, and a batch
       * in any order still works (lib/batchUpload, assignPartnerSlot).
       */
      const COMPANY = /licen[cs]e|moa|memorandum|association|trade/i;
      const first = queue.filter((q) => COMPANY.test(q.f.name) && !/sme/i.test(q.f.name));
      const rest = queue.filter((q) => !first.includes(q));
      queue.splice(0, queue.length, ...rest);
      const worker = async (own?: typeof queue) => {
        const take = () => (own ? own.shift() : queue.shift());
        for (let item = take(); item; item = take()) {
          let next: BatchFile = { name: item.f.name, status: "unplaced" };
          try {
            const fd = new FormData();
            fd.append("agentSlug", agent.slug);
            fd.append("conversationId", convId.current!);
            fd.append("key", "__batch__");
            fd.append("file", item.f);
            const res = await fetch("/api/upload", { method: "POST", body: fd });
            const json = await res.json();
            if (json.case) lastCase = json.case;
            const slot: string | undefined = json.batch?.placed ?? json.slot ?? undefined;
            next = { name: item.f.name, key: slot, status: json.rejected ? "refused" : slot ? "placed" : "unplaced" };
          } catch {
            /* reported as not recognised; the file can be added again */
          }
          const at = item.i;
          setBatchFiles((prev) => prev.map((x, j) => (j === at ? next : x)));
        }
      };
      try {
        await worker(first);
        await Promise.all([worker(), worker()]);
      } finally {
        inflightUploads.current = Math.max(0, inflightUploads.current - 1);
        justUploaded.current = true;
        if (lastCase && inflightUploads.current === 0) setCaseState(lastCase);
        setUploadingKeys((prev) => {
          const next = new Set(prev);
          next.delete("__batch__");
          return next;
        });
      }
    },
    [agent.slug, batchFiles.length]
  );

  // Open the QR hand-off for the current conversation (feedback FB-6, web →
  // phone). The mobile page keys off agent slug + conversation id.
  const openQrHandoff = useCallback(() => {
    if (!convId.current || typeof window === "undefined") return;
    // The conversation's token rides in the FRAGMENT: the phone needs it to read
    // and upload to this conversation, and a fragment is never sent to a server
    // or written to its logs.
    const ct = conversationTokenFor(convId.current);
    setQrUrl(`${window.location.origin}/m/${agent.slug}/${convId.current}${ct ? `#t=${ct}` : ""}`);
    setPhoneHandoffAt(Date.now());
  }, [agent.slug, storageKey]);

  // Context for in-chat upload widgets (feedback: keep the upload in the chat).
  // A ```upload block in an assistant message renders a control for that doc key.
  /**
   * The LAST message that asked for each document.
   *
   * An upload block renders from one shared status map, so the rejection that
   * came back at 13:24 appeared on the card in the message written at 13:23 as
   * well as the one reporting it — "the same rejection error message displayed
   * twice in a row", 21 September. The verdict belongs to whichever card asked
   * most recently; the earlier ones keep the control and lose the banner.
   */
  const uploadOwner = useMemo<Record<string, number>>(() => {
    const at: Record<string, number> = {};
    messages.forEach((m, i) => {
      if (m.role !== "assistant") return;
      for (const block of m.content.match(/```[ \t]*upload[\s\S]*?```/gi) ?? []) {
        for (const line of block.split("\n")) {
          const k = /^\s*(?:-\s*)?key\s*:\s*([\w.-]+)\s*$/i.exec(line);
          if (k?.[1]) at[k[1]] = i;
        }
      }
    });
    return at;
  }, [messages]);

  const uploadCtx = useMemo<UploadCtx>(() => {
    const docs: UploadCtx["docs"] = {};
    for (const j of agent.journeys)
      for (const s of j.steps)
        for (const d of s.documents)
          docs[d.key] = { label: d.label, requirement: d.requirement, acceptedFormats: d.acceptedFormats, maxSizeMb: d.maxSizeMb };
    const statuses: UploadCtx["statuses"] = {};
    for (const d of caseState?.documents ?? [])
      statuses[d.key] = { status: d.status, fileName: d.fileName, rejectionReason: d.rejectionReason };
    return {
      locale,
      docs,
      statuses,
      uploadingKeys,
      pendingDocs: pendingDocKeys,
      maxUploads: agent.uploadsPerMessage,
      onUpload: uploadDoc,
      onBatch: uploadBatch,
      batch: batchFiles,
      onQr: openQrHandoff,
      strings: {
        upload: t.upload, uploading: t.uploading, replace: t.replace, optional: t.optional,
        upTo: t.upTo, takePhoto: t.takePhoto, fromPhone: t.fromPhone, uploaded: t.uploaded,
      },
    };
  }, [agent, caseState, locale, uploadingKeys, pendingDocKeys, uploadDoc, uploadBatch, batchFiles, openQrHandoff, t]);

  /**
   * NOT ONLY WHEN THE CASE SAYS A DOCUMENT IS DUE (28 Dec 2026).
   *
   * The representative's ID counts as pending only once `add_agent` is "yes",
   * and the model does not always record it before showing the upload card. The
   * tester tapped "From phone", uploaded the front, and this screen never heard
   * of it: nothing was pending, so nothing polled. An upload card on screen, or
   * a phone hand-off opened in the last quarter of an hour, is reason enough.
   */
  const lastAsksUpload = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === "assistant") return /```[ \t]*upload\b/.test(messages[i]!.content);
    }
    return false;
  }, [messages]);
  const phoneHandoffLive = phoneHandoffAt !== null && Date.now() - phoneHandoffAt < 15 * 60_000;
  const watchForUploads = pendingDocCount > 0 || lastAsksUpload || phoneHandoffLive;

  // Live-sync: while documents are still pending (and nothing local is in
  // flight), poll the conversation so uploads made on a phone via the QR
  // hand-off appear in this panel without a manual refresh.
  useEffect(() => {
    if (!convId.current || !watchForUploads || streaming || uploadingKeys.size) return;
    let alive = true;
    const id = window.setInterval(async () => {
      if (!convId.current) return;
      try {
        const res = await fetch(`/api/conversations/${convId.current}`);
        if (!res.ok) return;
        const data = await res.json();
        if (alive && data.case) setCaseState(data.case);
      } catch {
        /* transient */
      }
    }, 4000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [watchForUploads, streaming, uploadingKeys]);

  /**
   * Ask the host page to give the widget the full window, and back again.
   *
   * The loader has always handled these messages; nothing ever sent one, so the
   * split view with the application panel was unreachable from inside the
   * iframe. Targeted at the referrer's origin rather than "*" — the action is
   * not sensitive, but a message broadcast to every frame is a habit worth not
   * forming.
   */
  const [expanded, setExpanded] = useState(false);
  /**
   * IS THERE ANYTHING TO EXPAND INTO?
   *
   * Reported from the mobile app, 11 September: "the minimize/maximize icon in
   * the chat header is not functional — tapping it produces no visible effect".
   * It was not: the button posts `expand` to the page that framed us, and
   * inside a native WebView there is no such page. The message goes nowhere and
   * the customer taps a control that does nothing.
   *
   * The CSS has hidden it on a phone since FB-5 — `.dlg-chip.icon-only.expand-
   * toggle { display: none }` under the 599px breakpoint — but the button was
   * never given that class, so the rule matched nothing. It has it now; this
   * covers the other half, a WebView or a full-page load wide enough to miss
   * the breakpoint but with no host frame listening.
   */
  // Settled after mount, not during render: whether there is a parent frame is
  // a client-only fact, and deciding it while rendering on the server gives one
  // answer there and another here — a hydration mismatch. Same reason as
  // voiceReady above.
  const [canExpand, setCanExpand] = useState(false);
  useEffect(() => setCanExpand(!isNative() && window.parent !== window), []);
  /**
   * A native host may know the bottom inset when the WebView cannot report it
   * (older Android WebViews give env(safe-area-inset-bottom) as 0 even edge to
   * edge). `window.__dialogNativeBottomInset = <css px>` before load, if so.
   */
  useEffect(() => {
    const v = (window as unknown as { __dialogNativeBottomInset?: unknown }).__dialogNativeBottomInset;
    if (typeof v === "number" && v > 0 && v < 200) document.documentElement.style.setProperty("--dlg-native-inset-bottom", `${v}px`);
  }, []);
  // A phone has no tooltip, so a control whose meaning lives in one has to say
  // it another way. Settled after mount for the same hydration reason.
  const [coarsePointer, setCoarsePointer] = useState(false);
  useEffect(() => setCoarsePointer(window.matchMedia?.("(hover: none) and (pointer: coarse)").matches ?? false), []);
  /** The signed-in chip, tapped once on a phone: it asks before it acts. */
  /**
   * Whose session this is, if the case happens to know.
   *
   * Read from the case rather than fetched: the name is there when UAE PASS
   * handed one over or the customer gave it, and a menu that says "Signed in"
   * with nothing under it is still the answer to "who am I signed in as" — so
   * this is a nicety, never a condition for showing the way out.
   */
  /**
   * The boxes the server put on the case. Read, never fetched: the widget has
   * no credential of its own and this list is already on the state it is given.
   */
  const accountBoxes = useMemo(() => {
    const raw = (caseState?.data as Record<string, unknown> | undefined)?.__account_boxes;
    if (!Array.isArray(raw)) return [] as { box: string; emirate: string; bundle: string; expiry: string; status: string }[];
    return raw
      .filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === "object")
      .map((b) => ({
        box: String(b.box ?? ""),
        emirate: String(b.emirate ?? ""),
        bundle: String(b.bundle ?? ""),
        expiry: String(b.expiry ?? ""),
        status: String(b.status ?? ""),
      }))
      .filter((b) => b.box);
  }, [caseState]);

  const signedInName = useMemo(() => {
    const d = (caseState?.data ?? {}) as Record<string, unknown>;
    for (const k of ["contact_name", "full_name", "applicant_name", "customer_name"]) {
      const v = d[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return null;
  }, [caseState]);
  /** The profile menu, and the click-anywhere-else that closes it. */
  /** Set by a sign-out: the next sign-in must ask, not resume. See signOut. */
  const switchAccount = useRef(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const profileRef = useRef<HTMLDivElement | null>(null);
  // MIRA 2.0: the header's left disc opens a menu (the reference's drawer
  // control) holding what used to be a row of chips.
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const toggleExpanded = useCallback(() => {
    const next = !expanded;
    setExpanded(next);
    let target = "*";
    try {
      if (document.referrer) target = new URL(document.referrer).origin;
    } catch {
      /* keep "*" */
    }
    window.parent?.postMessage({ source: "dialog", action: next ? "expand" : "collapse" }, target);
  }, [expanded]);

  /**
   * CLOSE, FROM INSIDE THE CHAT (5 December 2026).
   *
   * On a phone the chat opens full-screen over the host page and covers the
   * launcher that toggles it — reported from emiratespost.ae: "there's no way
   * of closing the chatbot and seeing the page". The loader has always obeyed
   * {action: "close"}; nothing in the chat sent it.
   */
  const closeWidget = useCallback(() => {
    let target = "*";
    try {
      if (document.referrer) target = new URL(document.referrer).origin;
    } catch {
      /* keep "*" */
    }
    window.parent?.postMessage({ source: "dialog", action: "close" }, target);
  }, []);

  // Host site can push/refresh the UAE PASS session token at any time.
  //
  // `source: "dialog-host"` is a convention, not a credential — any frame can put
  // that string in a message. So the sender's ORIGIN is checked against the
  // agent's allowedOrigins before the token is taken. The token is still verified
  // server-side on every turn (lib/hostToken); this just stops an unrelated page
  // from feeding us one at all.
  //
  // With allowedOrigins unset the check cannot be made, so no token is accepted —
  // an agent that has not been told who may embed it has no way to know whose
  // message this is. Configure allowedOrigins for any agent using the handoff.
  const allowedOrigins = agent.allowedOrigins ?? [];
  useEffect(() => {
    const permitted = new Set(
      allowedOrigins
        .map((o: string) => {
          try {
            return new URL(o).origin;
          } catch {
            return "";
          }
        })
        .filter(Boolean)
    );
    const onMsg = (e: MessageEvent) => {
      const m = e.data as { source?: string; uaePassToken?: string; action?: string; locale?: string; journey?: string; box?: string; emirate?: string };
      if (m?.source !== "dialog-host") return;

      /**
       * The host page asks for a journey to start — "Renew" pressed beside a box
       * on Emirates Post's own page or in their app (2026-10-08). Gated like the
       * token when origins are configured: it makes the assistant act, so it is
       * not taken from any frame that cares to send it.
       */
      if (m.action === "start") {
        if (permitted.size && !permitted.has(e.origin)) return;
        setStartIntent({ journey: m.journey, box: m.box, emirate: m.emirate, force: true });
        return;
      }

      /**
       * The page changed language while we were open.
       *
       * Emirates Post's language toggle swaps <html lang> in place rather than
       * navigating, so the page turned Arabic and the assistant stayed English
       * until someone reloaded. The loader watches the attribute and tells us,
       * because the alternative -- reloading the panel with a new locale -- swaps
       * the language by discarding the conversation inside it.
       *
       * Deliberately NOT origin-gated. This carries no credential and grants
       * nothing: the worst a stray frame can do is show this reader their own
       * assistant in the other language, which they can change back with the
       * toggle in the header. allowedOrigins is often unset, and refusing to
       * follow the page's own language until someone configures it would fail
       * quietly on exactly the sites that need it.
       */
      if (m.action === "locale" && (m.locale === "en" || m.locale === "ar")) {
        setLocale(m.locale);
        return;
      }

      if (typeof m.uaePassToken !== "string") return;
      if (!permitted.has(e.origin)) return;
      // They signed out. The host page does not know that and will keep offering
      // its token; taking it would sign them back in without them asking.
      if (signedOut.current) return;
      const token = m.uaePassToken;
      // And the one they signed OUT of stays refused even once they have asked
      // to sign in again — see dismissedHostToken. Pressing Sign in is a request
      // to choose an identity, not consent to the previous one.
      if (isDismissed(token)) return;
      // Reflect the sign-in now rather than at the next message. The token is
      // verified SERVER-side before the UI changes -- a host that hands us junk
      // leaves the widget signed out, which is the honest outcome.
      //
      // AND IT IS ONLY KEPT ONCE IT IS VERIFIED (FB-2498, 7 December 2026). It
      // used to be stored before the check, so a token the check refused still
      // rode on every message: the chat signed the conversation in ("Hi
      // ADOLPHE, I have you logged in") while the header said "Sign in".
      void (async () => {
        try {
          const res = await fetch("/api/uaepass/host", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            /**
             * The service the customer is IN, read now — not the one this
             * listener was set up under. On ep-master (11 November) it was set
             * up as NXN, the first service, and never again: the customer
             * moved to EPGL, signed in on EPGL's portal, and the portal's token
             * was checked by Emirates Post ("rejected by Emirates Post",
             * signed: true), refused, and the popup left open.
             */
            body: JSON.stringify({ agent: activeRef.current ?? agent.slug, token, cid: convId.current ?? undefined }),
          });
          if (!res.ok) {
            if (uaePass.current === token) uaePass.current = undefined;
            return;
          }
          uaePass.current = token;
          setAuthenticated(true);
          setAuthReason(null);
          setSignedInPulse(true);
          // Close the sign-in popup ourselves. It is cross-origin, so we cannot
          // watch it for a "done" signal and the host has no reason to close a
          // window it did not open -- when already signed in their login URL just
          // lands in the portal and sits there. A window opened by script may be
          // closed by script, so the arriving token IS the completion signal.
          try {
            hostLoginWin.current?.close();
          } catch {
            /* already gone, or refused -- nothing useful to do either way */
          }
          hostLoginWin.current = null;
        } catch {
          /* leave signed out; the next chat turn re-verifies the same token */
        }
      })();
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [allowedOrigins, agent.slug]);

  /**
   * The same handover, from a native app instead of a hosting page.
   *
   * A WebView has no parent frame to postMessage from and no allowedOrigins to
   * check -- the app IS the trusted host, and it reaches the page by setting a
   * global before our scripts run. What does not change is that the token is
   * verified SERVER-side here before the customer is treated as signed in, so a
   * bad one leaves them a guest rather than half signed in.
   */
  /**
   * Redeem a native sign-in code for the conversation it names.
   *
   * Pulled out of the effect below because it is needed twice: once when the
   * app hands us one at load, and again when the customer starts a new chat and
   * the app sends a fresh one — see resetChat.
   */
  const redeemHandoff = useCallback(
    async (handoff: string): Promise<boolean> => {
      try {
        const res = await fetch("/api/embed/handoff", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // A master asks as itself, so a code minted for any of its delegates is taken.
          body: JSON.stringify({ agent: masterSlug ?? agent.slug, handoff }),
        });
        if (!res.ok) return false;
        const data = (await res.json()) as { conversationId?: string; conversationToken?: string; agent?: string };
        rememberConversationToken(data.conversationId, data.conversationToken);
        if (masterSlug && data.agent && front.delegates?.some((d) => d.slug === data.agent)) {
          /**
           * THE APP'S SIGN-IN IS NOT EVERY SERVICE'S (11 November).
           *
           * It is Emirates Post's, and signs in NXN only. The customer in
           * EPGL stays where they are, signed out of EPGL — its sign-in is its
           * own portal — and the NXN conversation is filed for when they go
           * back to PO Boxes. Following the code to NXN is what put PO boxes on
           * screen in the middle of a licence application.
           */
          const active = front.delegates.find((d) => d.slug === activeRef.current);
          if (active && active.slug !== data.agent && active.appSignIn === false) {
            if (data.conversationId) {
              try { window.localStorage.setItem(convMapKey, JSON.stringify({ ...readConvMap(), [data.agent]: data.conversationId })); } catch { /* private mode */ }
            }
            return true;
          }
          if (data.agent !== activeRef.current) setCaseState(null);
          activeRef.current = data.agent;
          setActiveSlug(data.agent);
          try { window.localStorage.setItem(`dlg-active-${masterSlug}`, data.agent); } catch { /* private mode */ }
        }
        if (data.conversationId) {
          convId.current = data.conversationId;
          try { window.localStorage.setItem(storageKey, data.conversationId); } catch { /* private mode */ }
        }
        nativeIdentity.current = true;
        signedOut.current = false;
        setAuthenticated(true);
        setAuthReason(null);
        setSignedInPulse(true);
        return true;
      } catch {
        /* leave signed out; the customer can still sign in from here */
        return false;
      }
    },
    [agent.slug, storageKey, masterSlug, front.delegates, convMapKey, readConvMap]
  );

  useEffect(() => {
    // Preferred: a handoff code. The app has already exchanged the real token
    // with us from native code, so there is nothing here worth stealing -- this
    // only says which conversation is already signed in.
    const handoff = nativeHandoff();
    if (handoff) {
      void redeemHandoff(handoff);
      return;
    }
    const token = nativeToken();
    if (!token || uaePass.current || signedOut.current) return;
    if (isDismissed(token)) return;
    uaePass.current = token;
    void (async () => {
      /**
       * A MASTER (ep-master) takes the app's token the way the handoff does:
       * the server checks it with whichever service can (NXN) and signs in the
       * one the customer is IN (EPGL as well). /api/uaepass/host would check an
       * Emirates Post token with EPGL, refuse it, and leave them signed out.
       */
      if (masterSlug) {
        try {
          const res = await fetch("/api/embed/handoff", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ agent: masterSlug, token, locale }),
          });
          const data = res.ok ? ((await res.json()) as { handoff?: string }) : {};
          if (data.handoff) await redeemHandoff(data.handoff);
        } catch {
          /* leave signed out; they can still sign in from here */
        }
        return;
      }
      try {
        const res = await fetch("/api/uaepass/host", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent: agent.slug, token, cid: convId.current ?? undefined }),
        });
        if (!res.ok) return;
        setAuthenticated(true);
        setAuthReason(null);
        setSignedInPulse(true);
      } catch {
        /* leave signed out; the next chat turn re-verifies the same token */
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per token; uaePass.current guards repeats
  }, [agent.slug, redeemHandoff, masterSlug]);

  // Resume a prior session for this agent (PRD: partial-application retention).
  useEffect(() => {
    const saved =
      initialConversationId ??
      (typeof window !== "undefined" ? window.localStorage.getItem(storageKey) : null);
    if (!saved) { setResumed(true); return; }
    // A conversation named in the address arrives with its token beside it.
    if (initialConversationId) rememberConversationToken(initialConversationId, initialConversationToken);
    (async () => {
      try {
        const res = await fetch(`/api/conversations/${saved}`);
        if (!res.ok) {
          // Not ours to resume (no token for it, closed, or gone): forget it and
          // the next message opens a new conversation.
          window.localStorage.removeItem(storageKey);
          return;
        }
        const data = await res.json();
        rememberConversationToken(data.conversationId, data.conversationToken);
        convId.current = data.conversationId;
        setAuthenticated(Boolean(data.authenticated));
        setCaseState(data.case);
        setMessages(data.messages ?? []);
      } catch {
        /* ignore */
      } finally {
        setResumed(true);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Handle the return from UAE PASS sign-in (we redirect back to the chat here).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const status = params.get("uaepass");
    if (!status) return;
    if (status === "ok") {
      // Signed in via UAE PASS — reflect it and pin the conversation the callback
      // attached the session to, so the next message continues authenticated.
      setAuthenticated(true);
      setAuthReason(null);
      const cid = params.get("cid");
      if (cid) {
        rememberConversationToken(cid, params.get("ct"));
        convId.current = cid;
        try { window.localStorage.setItem(storageKey, cid); } catch { /* ignore */ }
      }
      // Fire the proactive account pulse once resume has settled.
      setSignedInPulse(true);
    } else if (status === "cancelled") setAuthReason(locale === "ar" ? "تم إلغاء تسجيل الدخول." : "Sign-in was cancelled.");
    else if (status === "error" || status === "invalid_state")
      setAuthReason(locale === "ar" ? "تعذّر إكمال تسجيل الدخول. حاول مرة أخرى." : "Sign-in could not be completed. Please try again.");
    // Clean the status param from the URL (keep cid for resume).
    params.delete("uaepass");
    const qs = params.toString();
    window.history.replaceState({}, "", window.location.pathname + (qs ? `?${qs}` : ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, streaming]);

  // Reset: start a brand-new conversation (clears the view + the persisted session).
  const resetChat = useCallback(() => {
    if (streaming) return;
    const leaving = convId.current;
    const wasSignedIn = authenticated;
    try { window.localStorage.removeItem(storageKey); } catch { /* ignore */ }
    try { window.localStorage.removeItem(convMapKey); } catch { /* private mode */ }
    convId.current = null;
    pulsed.current = false;
    setMessages([]);
    setCaseState(null);
    // A new chat starts with no batch list and no document baseline. The list
    // showed the last application's files (10 Nov retest), and the emptied case
    // read as a document change, firing a "document uploaded" turn that left
    // the greeting's buttons dead.
    setBatchFiles([]);
    uploadedBaseline.current = null;
    pendingDocNotify.current = false;
    justUploaded.current = false;
    setInput("");
    setAuthReason(null);
    // The SIGN-IN SURVIVES A NEW CHAT. Clearing it here made the header say
    // signed-out while the identity token was still held and the very next turn
    // was still authenticated — so the customer could not tell whether they were
    // logged in, which is the one thing that header exists to answer. Starting a
    // fresh conversation is not signing out; the sign-out is the token going.
    //
    // A host page re-offers its token on a timer, so that case needs nothing.
    if (uaePass.current) return;
    if (!wasSignedIn || !leaving) { setAuthenticated(false); return; }
    /**
     * AND IT HAS TO SURVIVE ONE AFTER UAE PASS, WHICH IS THE CASE THAT WAS
     * ACTUALLY REPORTED.
     *
     * "Logged-in user — refreshing the chat window using the refresh button
     * prompts the user to sign in again." The first pass at this changed the
     * icon, which was right — the control starts a new chat and a circular
     * arrow said reload — and then handled the NATIVE HANDOFF, where the app
     * can mint another code. The app is not on that path. It signs in with UAE
     * PASS, and a UAE PASS session leaves nothing in the widget at all: the
     * token is stored server-side against the CONVERSATION, deliberately out of
     * this page's reach. So `uaePass.current` was empty, `nativeIdentity` was
     * false, and the customer was dropped to guest exactly as before.
     *
     * There is nothing here to re-present, so the SERVER moves the session into
     * the new conversation instead. The header holds "signed in" across the
     * round trip because that is what is true — they have not signed out of
     * anything — and follows the server if it cannot.
     */
    void (async () => {
      try {
        const res = await fetch("/api/embed/continue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent: agent.slug, from: leaving }),
        });
        if (res.ok) {
          const data = (await res.json()) as { conversationId?: string; conversationToken?: string };
          if (data.conversationId) {
            rememberConversationToken(data.conversationId, data.conversationToken);
            convId.current = data.conversationId;
            try { window.localStorage.setItem(storageKey, data.conversationId); } catch { /* private mode */ }
            return;
          }
        }
      } catch {
        /* fall through to the app, and then to the honest answer */
      }
      // The server could not carry it. An app that implements the handoff can
      // still mint a fresh code; one that does not leaves them signed out, which
      // is then the truth rather than a guess.
      if (nativeIdentity.current && isNative()) {
        postNative({ action: "signin-needed", reason: "new-chat" });
        window.setTimeout(() => {
          if (convId.current) return;
          nativeIdentity.current = false;
          setAuthenticated(false);
        }, 5000);
        return;
      }
      setAuthenticated(false);
    })();
  }, [streaming, storageKey, authenticated, agent.slug]);

  /**
   * FRESHNESS (16 Dec 2026).
   *
   * The EP tester kept one tab open from 7 to 15 Dec. The conversation id lives
   * in localStorage with no age limit, so every order landed in the same chat,
   * and the tab kept running 7 Dec's screen code through every deploy since.
   * Two checks, on load, when the tab comes back into view, and every 15 min:
   *  - the last message is over 12 h old → offer a new chat (or carry on);
   *  - a newer build is deployed → a single "Refresh" button.
   * Neither acts on its own; the customer taps.
   */
  const lastAt = useRef<number | null>(null);
  const staleAnswered = useRef<number | null>(null);
  const [staleSince, setStaleSince] = useState<number | null>(null);
  const [newBuild, setNewBuild] = useState(false);
  useEffect(() => {
    const last = messages[messages.length - 1];
    lastAt.current = !last ? null : last.at ? Date.parse(last.at) || Date.now() : Date.now();
  }, [messages]);
  const freshRef = useRef({ streaming, count: 0 });
  freshRef.current = { streaming, count: messages.length };
  useEffect(() => {
    if (!resumed) return;
    const check = () => {
      if (document.visibilityState !== "visible") return;
      const at = lastAt.current;
      if (at && freshRef.current.count > 0 && !freshRef.current.streaming && Date.now() - at > STALE_CHAT_MS && staleAnswered.current !== at) {
        setStaleSince(at);
      }
      if (!BUILD_ID) return;
      fetch("/api/version", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { build?: string } | null) => { if (d?.build && d.build !== BUILD_ID) setNewBuild(true); })
        .catch(() => undefined);
    };
    check();
    const timer = window.setInterval(check, 15 * 60_000);
    document.addEventListener("visibilitychange", check);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, [resumed]);

  /**
   * The app answering — with a sign-in code, or with the customer back from a
   * payment page. A browser never fires either; nothing here is web.
   */
  useEffect(
    () =>
      onNativeEvent((e) => {
        if (e.action === "handoff" && e.handoff) void redeemHandoff(e.handoff);
      }),
    [redeemHandoff]
  );

  // Sign-in: real UAE PASS OIDC when configured, else the dev mock toggle.
  // UAE PASS forbids being framed, so from the embedded widget it opens in a
  // centered popup; the callback posts the result back and the chat continues in
  // place. Falls back to a full redirect if the popup is blocked.
  /**
   * Sign out: the server's session, this widget's copy of the token, and the
   * header, in that order.
   *
   * The server first, because that is the one that decides whether the next turn
   * is authenticated. Clearing only the client's view of it was FB-1485 — the
   * header said signed out while the session was still live.
   */
  useEffect(() => {
    if (!profileOpen) return;
    const away = (e: MouseEvent | TouchEvent) => {
      if (!profileRef.current?.contains(e.target as Node)) setProfileOpen(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setProfileOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("touchstart", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("touchstart", away);
      document.removeEventListener("keydown", esc);
    };
  }, [profileOpen]);
  useEffect(() => {
    if (!menuOpen) return;
    const away = (e: MouseEvent | TouchEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("touchstart", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("touchstart", away);
      document.removeEventListener("keydown", esc);
    };
  }, [menuOpen]);
  // Signed out by any route — the menu must not outlive the session it describes.
  useEffect(() => { if (!authenticated) setProfileOpen(false); }, [authenticated]);

  const signOut = useCallback(async () => {
    signedOut.current = true;
    // The token the host is holding is the one they just signed out of. It will
    // keep being offered; it must stop being taken. See dismissedHostToken.
    if (uaePass.current) {
      dismissedHostToken.current = uaePass.current;
      // AND IT SURVIVES A REFRESH, because the host's token does. A sign-out
      // that a page reload undoes is not a sign-out — the relay would offer the
      // same token to the new page and sign them straight back in.
      //
      // A fingerprint, not the token: this is only ever compared against one we
      // already hold in memory, so there is nothing to be gained from what is
      // stored and nothing lost if it cannot be.
      try { window.localStorage.setItem(dismissedKey, fingerprint(uaePass.current)); } catch { /* private mode */ }
    }
    uaePass.current = undefined;
    setAuthenticated(false);
    setAuthReason(null);
    /**
     * AND THE NEXT SIGN-IN DOES NOT GO THROUGH THE PORTAL (2026-10-16).
     *
     * The Emirates Post portal keeps its session in its own storage, and we can
     * only clear that from a script on their pages — which was found not to
     * run there. Its token is ended at Emirates Post (lib/epLogout), but the
     * page still greets the previous customer from storage and hands nothing
     * back. So until somebody signs in again, "Sign in" goes to UAE PASS
     * itself, which asks who they are. Kept across a reload.
     */
    /**
     * Only where our own UAE PASS sign-in actually works. On production it does
     * not (Emirates Post's clients lack our callback: "callback.not.match"), so
     * skipping the portal there sent every returning customer to a UAE PASS
     * error page — 16 October 2026. There the portal stays the door.
     */
    if (agent.uaePassDirect) {
      portalSignInFailed.current = true;
      try { window.localStorage.setItem(`dlg-skip-portal-${agent.slug}`, "1"); } catch { /* private mode */ }
    } else {
      try { window.localStorage.removeItem(`dlg-skip-portal-${agent.slug}`); } catch { /* private mode */ }
    }
    /**
     * The next sign-in asks UAE PASS to authenticate again (`prompt=login`),
     * whatever happens below. The server keeps the same fact in a cookie — set
     * by both sign-out routes, cleared by a completed sign-in — so a reload or
     * a new tab cannot forget it. See the login route.
     */
    switchAccount.current = true;

    /**
     * THE UAE PASS SESSION IS ENDED FIRST, AND THE WINDOW OPENS NOW.
     *
     * 12 October 2026, raised as a security issue: "the UAE PASS session must
     * be killed at sign out." It was meant to be, and in Chrome on a desk it
     * usually was — but the window that carries the logout was opened only
     * after the request that ends our own session had been awaited, which is
     * past the user gesture as Safari and iOS count it, so there it never
     * opened at all; and UAE PASS was the LAST of three hops, up to ten
     * seconds after the tap, closed on a 3.5-second timer that could cut its
     * redirect chain short. A customer who closed the window, or the tab, kept
     * their single sign-on.
     *
     * So, in this order and for these reasons:
     *
     *   1. The window opens synchronously, in the click, before any await —
     *      the one moment every browser lets a page open one.
     *   2. It opens on UAE PASS's logout: the session that decides whether the
     *      next person is asked for their phone. Their chain ends on our
     *      /uaepass/done (checked on 12 October against both environments), and
     *      that page tells this one so — the first hop we can actually observe.
     *      Only if it has not spoken within eight seconds is the window moved
     *      on.
     *   3. Then the portal's own session (the relay, dlg-signout), then the
     *      portal's logout page where there is one, then the window closes.
     *      Whatever the UAE PASS bounce may have handed back meanwhile is a
     *      token this page has just dismissed (dismissedHostToken), so it is
     *      not taken.
     *   4. If the window cannot open — pop-ups blocked — and this page is a tab
     *      of its own rather than a frame, the tab itself goes to UAE PASS's
     *      logout and /uaepass/done brings it back, signed out. In a frame we
     *      can only say so, in the console, and leave the server's
     *      prompt=login to cover the next sign-in.
     */
    const SIGNOUT_WINDOW = { name: "dlg-signout", kind: "signout", width: 420, height: 320 };
    /**
     * WHERE ON THEIR SITE TO CARRY THE SIGN-OUT, which is not the root.
     *
     * The PARENT of the sign-in page. Not the sign-in page itself — asking one
     * of those to sign somebody out signs them back in — and not the bare root,
     * which was the first guess and is wrong for EPGL:
     *
     *   app.epgl.ae/?dlg-signout=1   -> 301 -> /s/            marker gone
     *   app.epgl.ae/s/?dlg-signout=1 -> 301 -> /s/?...&dlg-signout=1   kept
     *
     * Their community lives under /s/ and the root redirect drops the query, so
     * the relay would have been asked nothing at all. Dropping the last segment
     * of the sign-in path gives the right answer for both: /s/login/ -> /s/,
     * and Emirates Post's /uaepass -> /.
     */
    let hostOrigin = "";
    let hostSignoutUrl = "";
    if (agent.hostLoginUrl) {
      try {
        const u = new URL(agent.hostLoginUrl);
        hostOrigin = u.origin;
        const parts = u.pathname.split("/").filter(Boolean);
        parts.pop();
        hostSignoutUrl = `${u.origin}/${parts.length ? `${parts.join("/")}/` : ""}?dlg-signout=1`;
      } catch { /* not a URL; nothing to open */ }
    }
    const uaePassLogout = `/api/uaepass/logout?agent=${encodeURIComponent(agent.slug)}`;
    const uaePassLogoutUrl = new URL(uaePassLogout, window.location.href).toString();

    // 1 and 2: the window, now, on UAE PASS — or on the portal where there is
    // no UAE PASS to end. Nothing above this line has awaited anything.
    let opened: ExternalWindow | null = null;
    let onPortalAlready = false;
    if (agent.uaePassEnabled) {
      opened = openExternal(uaePassLogout, SIGNOUT_WINDOW);
    } else if (hostOrigin) {
      opened = openExternal(hostSignoutUrl, SIGNOUT_WINDOW);
      onPortalAlready = opened !== null;
    }
    // Armed before anything can answer: /uaepass/done reports the moment UAE
    // PASS has sent the window back to us.
    let uaePassDone = false;
    const heardDone = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const m = e.data as { source?: string; action?: string } | null;
      if (m && m.source === "dialog" && m.action === "uaepass-logged-out") uaePassDone = true;
    };
    if (agent.uaePassEnabled) window.addEventListener("message", heardDone);

    // Our own session — keepalive, so the request is delivered even when this
    // page navigates away a few lines down.
    const endOurs = convId.current
      ? fetch("/api/embed/signout", {
          method: "POST",
          keepalive: true,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: convId.current, agentSlug: agent.slug }),
        }).catch(() => undefined)
      : Promise.resolve(undefined);
    /**
     * AND THE CHAT STARTS CLEAN (2026-10-16).
     *
     * Reported: "on refresh it continues the session again". The conversation
     * id stayed in storage and in the address bar, so a refresh brought the
     * previous customer's transcript and panel back. The server now closes the
     * conversation on sign-out; here the page forgets it — storage, address bar,
     * transcript, panel — so the next person starts from a fresh chat.
     */
    try { window.localStorage.removeItem(storageKey); } catch { /* private mode */ }
    try { window.localStorage.removeItem(convMapKey); } catch { /* private mode */ }
    convId.current = null;
    pulsed.current = false;
    setSignedInPulse(false);
    setCaseState(null);
    setBatchFiles([]);
    uploadedBaseline.current = null;
    pendingDocNotify.current = false;
    setActivity(null);
    setActivityOpen(false);
    setInput("");
    setMessages([]);
    try {
      const u = new URL(window.location.href);
      for (const k of ["cid", "uaepass", "upt"]) u.searchParams.delete(k);
      u.searchParams.delete("ct");
      window.history.replaceState({}, "", u.pathname + (u.search ? u.search : ""));
    } catch { /* not a URL we can rewrite */ }
    try {
      // Tell the host page too, so its own header can follow and it can drop the
      // token it is holding. It may not be listening; that is its business.
      window.parent?.postMessage({ source: "dialog", action: "signed-out" }, "*");
      // The app is told where UAE PASS's logout is as well: it signed the
      // customer in with its own browser session, and nothing in here can open
      // a window there. Ending that session is the app's half of this.
      postNative({ source: "dialog-native", action: "signed-out", uaePassLogoutUrl: agent.uaePassEnabled ? uaePassLogoutUrl : null });
    } catch {
      /* the widget is signed out either way — never leave it saying otherwise */
    }

    // 4: no window, so the session has to be ended from here or not at all.
    if (agent.uaePassEnabled && !opened) {
      window.removeEventListener("message", heardDone);
      const standalone = !isNative() && window.top === window.self;
      if (standalone) {
        // Back to a FRESH chat: the conversation was closed by this sign-out.
        const back = `${window.location.pathname}?${new URLSearchParams({ locale }).toString()}`;
        try { window.sessionStorage.setItem("dlg-signout-return", back); } catch { /* the done page then simply says so */ }
        await endOurs;
        window.location.assign(uaePassLogout);
        return;
      }
      console.warn("[dialog] the sign-out window was blocked, so the UAE PASS session was NOT ended from here; the next sign-in asks UAE PASS to authenticate again (prompt=login).");
      await endOurs;
      return;
    }
    await endOurs;

    const closeWindow = (win: ExternalWindow | null) => { try { win?.close(); } catch { /* already gone */ } };
    /**
     * THE PORTAL'S OWN LOGOUT, WHERE THE SESSION IS NOT IN STORAGE.
     *
     * Emirates Post keep their session in `localStorage`, so clearing the keys
     * IS the sign-out. EPGL's portal is Salesforce Experience Cloud and keeps
     * it in an HttpOnly `sid` cookie — no script of ours touches that from any
     * origin, relay or not, so the attribute that fixed Emirates Post would
     * have left EPGL signed in and looked identical from the outside.
     *
     * Salesforce's own /secur/logout.jsp ends it. Navigated, not fetched: a
     * cookie on their origin only goes when the browser is sent there.
     */
    const toHostLogout = (win: ExternalWindow | null) => {
      if (!agent.hostLogoutUrl || !win) { closeWindow(win); return; }
      win.navigate(agent.hostLogoutUrl);
      // Nothing to wait for and nothing that can report back — a logout page
      // runs no script of ours. Long enough for the request to be made and the
      // cookie to be dropped, short enough that the window is not sitting there.
      window.setTimeout(() => closeWindow(win), 2000);
    };
    /**
     * Ask the portal's own page to end the portal's session.
     *
     * Only script on their origin can touch their storage, and the only
     * script we have there is the relay they already load on every page. It
     * hears a sign-out by `postMessage` when the chat is embedded IN their
     * site — but opened on its own at agent.7x.ae the parent is this page
     * itself and nothing is told, which is how production was tested. So the
     * sign-out travels as a page load instead.
     *
     * Still their decision: without data-signout-clears-host="1" the relay
     * clears our cookie, leaves their keys alone and says so. The reply is
     * how this side tells a sign-out that did nothing from one that worked —
     * including the third case, no reply at all. It gets as long as it needs
     * up to eight seconds — a cold application boot on a slow connection, not
     * a guess at one — and nobody waits it out: the reply ends it.
     */
    const toPortal = (win: ExternalWindow | null) => {
      if (!hostOrigin || !win) { toHostLogout(win); return; }
      const url = hostSignoutUrl;
      if (!onPortalAlready) win.navigate(url);
      let answered = false;
      const finish = () => {
        window.removeEventListener("message", done);
        window.clearTimeout(timer);
        toHostLogout(win);
      };
      const done = (e: MessageEvent) => {
        if (e.origin !== hostOrigin) return;
        const m = e.data as { source?: string; action?: string; cleared?: boolean } | null;
        if (!m || m.source !== "dialog-relay" || m.action !== "host-signed-out") return;
        answered = true;
        if (m.cleared) console.info(`[dialog] ${hostOrigin} signed out.`);
        else {
          console.warn(
            `[dialog] ${hostOrigin} was asked to sign out and declined: the relay tag there needs data-signout-clears-host="1".`
          );
        }
        finish();
      };
      window.addEventListener("message", done);
      const timer = window.setTimeout(() => {
        if (!answered) {
          console.warn(
            `[dialog] ${url} never answered in 8s. Either the relay is not on that page, or it had not loaded — the portal's session was NOT cleared.`
          );
        }
        finish();
      }, 8000);
    };

    if (!agent.uaePassEnabled) {
      if (!opened && hostOrigin) console.warn(`[dialog] could not open ${hostSignoutUrl} — pop-ups are blocked, so the portal's session was NOT cleared.`);
      toPortal(opened);
      return;
    }
    // 2: UAE PASS's redirect chain gets its time, and no more than it needs.
    // Its end is reported by /uaepass/done; a window the customer closed has
    // issued the logout already and is left alone.
    const started = Date.now();
    await new Promise<void>((resolve) => {
      const tick = () => {
        if (uaePassDone || opened!.closed || Date.now() - started > 8000) { resolve(); return; }
        window.setTimeout(tick, 150);
      };
      tick();
    });
    window.removeEventListener("message", heardDone);
    if (uaePassDone) console.info("[dialog] UAE PASS session ended (reported by /uaepass/done).");
    else console.warn("[dialog] UAE PASS did not report back within 8s: its logout was issued but not confirmed; the next sign-in asks UAE PASS to authenticate again (prompt=login).");
    if (opened!.closed) return;
    toPortal(opened);
  }, [agent.slug, agent.uaePassEnabled, agent.uaePassDirect, agent.hostLoginUrl, agent.hostLogoutUrl, locale, storageKey]);

  /**
   * AND IF NONE OF IT LANDS, SAY SO — whatever route was taken.
   *
   * A button that does nothing is the worst of the failures here: "when I click
   * the login button nothing happens on the mobile version", three rounds of it.
   * So if nobody has signed the customer in a while later, the widget says what
   * it tried, in plain language, and points at the app's own sign-in.
   *
   * THE WAIT IS NOT THE SAME IN BOTH PLACES. A pop-up either opens or it does
   * not, and six seconds is generous for finding that out. Signing in inside the
   * app is a journey — their screen, UAE PASS, an app switch, an OTP — and six
   * seconds through it put an amber "sign-in could not be started" over a
   * sign-in that was working perfectly well, which is exactly what their
   * developer photographed. It is a last resort, so it waits like one.
   *
   * Cleared the moment a handoff arrives, so an app that answers slowly never
   * shows it at all.
   */
  const armSignInFallback = useCallback(
    (tried: string[]) => {
      if (typeof window === "undefined") return;
      const inApp = isNative();
      if (nativeAskTimer.current) window.clearTimeout(nativeAskTimer.current);
      nativeAskTimer.current = window.setTimeout(
        () => {
          if (authenticatedRef.current) return;
          setAuthInfo(null);
          const advice = inApp
            ? locale === "ar"
              ? "تعذّر بدء تسجيل الدخول داخل التطبيق. يرجى تسجيل الدخول من التطبيق ثم العودة إلى المحادثة."
              : "Sign-in could not be started inside the app. Please sign in from the app, then come back to this chat."
            : locale === "ar"
              ? "لم تُفتح نافذة تسجيل الدخول. يرجى السماح بالنوافذ المنبثقة والمحاولة مرة أخرى."
              : "The sign-in window did not open. Please allow pop-ups and try again.";
          // The detail is for whoever is testing, and it is the difference
          // between "nothing happened" and a report somebody can act on.
          setAuthReason(`${advice} (${inApp ? "in-app" : "browser"}: ${tried.join(", ") || "nothing to try"})`);
        },
        inApp ? 45000 : 6000
      );
    },
    [locale]
  );

  const signIn = useCallback(() => {
    // Asking to sign in is what lifts a sign-out.
    signedOut.current = false;
    /**
     * Inside the app, ask the app first.
     *
     * Reported on 11 September (issues 3 and 10): signing in from the chat
     * takes the customer to the portal in an in-app browser, they sign in, and
     * the app lands them on the account home screen — the conversation they
     * were in the middle of is gone. It is the browser's own return that does
     * that, and no amount of care on this page can change where a separate
     * browser goes next.
     *
     * The app can: it already holds the customer's session, so it can mint a
     * handoff from native code and hand it straight to this page, and nobody
     * leaves the chat at all. So say what is wanted and let it answer. A host
     * that has not implemented this ignores the message, and the portal below
     * is still opened — nothing regresses for an app that is not listening.
     */
    /**
     * WHAT WE TRIED, SO THE NEXT REPORT IS AN ANSWER RATHER THAN A ROUND TRIP.
     *
     * "I'm still clicking the button but nothing is happening", three times
     * over, and each round has been a guess: is the app react-native-webview,
     * does the scheme arrive, is a pop-up blocked. None of that is visible from
     * here and all of it is visible from THERE — so the widget writes down what
     * it attempted and shows it on the banner when nothing comes of it.
     *
     * Plain language, because the person reading it is testing on a phone, and
     * the detail only appears once the attempt has already failed.
     */
    const tried: string[] = [];
    /**
     * IN THE APP, WE ASK THE APP. ONCE.
     *
     * Emirates Post's developer has the handler now — "onMessage works fine" —
     * so `signin-needed` reaches their own sign-in screen, which is what this
     * was always meant to do: the customer signs in where the app already knows
     * how, and the chat picks the identity up from the token the wrapper
     * injects when the WebView is reloaded.
     *
     * TWO THINGS THAT USED TO HAPPEN HERE NO LONGER DO.
     *
     * `app://login` is gone. It was for an app with a URL interceptor and no
     * message handler, and both attempts were sent deliberately while we did
     * not know which existed. Now we do, and the unhandled scheme is not
     * harmless — iOS answers it with "Unable to open URL: app://login" and the
     * customer gets a native error dialog over a sign-in that is working.
     *
     * And UAE PASS is not asked for either. Falling through to it posted
     * `open-url` as well, so an app that honours both would put its own
     * sign-in screen up AND open UAE PASS in a browser behind it, for one tap.
     * The host portal below is already skipped in the app for its own reasons;
     * this is the same argument one step further.
     */
    /**
     * IN THE APP, A SERVICE THE APP CANNOT SIGN IN (11 November).
     *
     * The app's sign-in is Emirates Post's; EPGL's is its own portal. So for
     * EPGL the app is asked to OPEN that portal — not to sign in — with a claim
     * code on the URL. Our relay script on the portal hands the token back to
     * our server with that code once they are signed in (it cannot post to us:
     * there is no opener in an in-app browser), and we watch this conversation
     * until it turns authenticated.
     */
    if (isNative() && agent.appSignIn === false && agent.hostLoginUrl) {
      setAuthReason(null);
      setAuthInfo(
        locale === "ar"
          ? "سجّل الدخول في الصفحة التي فُتحت، ثم أغلقها للعودة إلى هنا."
          : "Sign in on the page that opened, then close it to come back here."
      );
      void (async () => {
        try {
          const res = await fetch("/api/embed/claim", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ agent: agent.slug, cid: convId.current ?? undefined, locale }),
          });
          const data = res.ok ? ((await res.json()) as { claim?: string; conversationId?: string; conversationToken?: string }) : {};
          if (!data.claim || !data.conversationId) throw new Error("no claim");
          const cid = data.conversationId;
          rememberConversationToken(cid, data.conversationToken);
          convId.current = cid;
          if (masterSlug && activeRef.current) {
            try { window.localStorage.setItem(convMapKey, JSON.stringify({ ...readConvMap(), [activeRef.current]: cid })); } catch { /* private mode */ }
          }
          const url = agent.hostLoginUrl!;
          openExternal(`${url}${url.includes("?") ? "&" : "?"}dlg-claim=${encodeURIComponent(data.claim)}`, { name: "dlg-host-login", kind: "signin" });
          if (claimWatch.current) window.clearInterval(claimWatch.current);
          const until = Date.now() + 15 * 60_000;
          claimWatch.current = window.setInterval(async () => {
            if (Date.now() > until || convId.current !== cid) {
              if (claimWatch.current) window.clearInterval(claimWatch.current);
              claimWatch.current = null;
              return;
            }
            try {
              const r = await fetch(`/api/conversations/${cid}`);
              if (!r.ok) return;
              const c = (await r.json()) as { authenticated?: boolean; case?: CaseState };
              if (!c.authenticated) return;
              if (claimWatch.current) window.clearInterval(claimWatch.current);
              claimWatch.current = null;
              signedOut.current = false;
              setAuthenticated(true);
              setAuthInfo(null);
              setAuthReason(null);
              setSignedInPulse(true);
              if (c.case) setCaseState(c.case);
            } catch {
              /* try again on the next tick */
            }
          }, 3000);
        } catch {
          setAuthInfo(null);
          setAuthReason(
            locale === "ar"
              ? "تعذّر بدء تسجيل الدخول. يرجى المحاولة مرة أخرى."
              : "Sign-in could not be started. Please try again."
          );
        }
      })();
      return;
    }
    if (isNative()) {
      tried.push("asked the app");
      postNative({ action: "signin-needed", reason: "customer-asked" });
      // Said before we know whether the app is listening, deliberately: the tap
      // is acknowledged either way, and the warning takes over if nothing comes.
      setAuthReason(null);
      setAuthInfo(
        locale === "ar"
          ? "جارٍ فتح تسجيل الدخول في التطبيق…"
          : "Opening sign-in in the app…"
      );
      /**
       * AND, WHERE THE APP IS NOT LISTENING YET, THE ROUTE THAT ACTUALLY WORKS.
       *
       * `signin-needed` is the right way and the only way once their handler
       * ships. It is not in TestFlight yet, and on PRODUCTION what signs
       * customers in inside the app today is the older path: ask the app to
       * open UAE PASS, whose callback returns to this embed's own URL with
       * ?uaepass=ok, which this page reads itself.
       *
       * Removing that everywhere to tidy up a TestFlight build would have taken
       * sign-in away from live customers, so it is a per-environment setting
       * instead of a deploy — on where the handler does not exist yet, off
       * where it does, and one line to turn off when their build lands.
       *
       * app://login does NOT come back with it. That was the half their
       * developer objected to, and rightly: an unhandled scheme is a native
       * error dialog over a sign-in that is working.
       */
      if (!agent.nativeUaePassFallback) {
        armSignInFallback(tried);
        return;
      }
    }
    /**
     * THE HOST PORTAL ROUTE CANNOT WORK INSIDE THE APP.
     *
     * Reported 19 September: "this button for the sign in, if clicked on I think
     * it takes to web so you basically can't sign in through that button."
     * Exactly right, and it is not the browser being awkward — it is that this
     * route needs a hosting PAGE and the app has not got one.
     *
     * The portal owns its own UAE PASS client and its own registered callback,
     * so signing in there leaves the token in box.emiratespost.ae's
     * localStorage. It reaches the widget because the embed LOADER runs
     * first-party on that page, reads it, and posts it into the iframe. In the
     * app the widget is the whole window: no host page, no loader, nobody to
     * read that token or hand it over. The customer signs in perfectly well and
     * the chat never hears about it.
     *
     * UAE PASS, by contrast, works there today — its callback returns to this
     * embed's own URL with ?uaepass=ok, which this page reads itself, and the
     * screenshots of the app show customers signed in exactly that way. So
     * inside a native host the portal is skipped and UAE PASS is used. The
     * ordering stays as it was on the web, where the portal is the right door
     * and the loader is standing behind it.
     */
    /**
     * THE PORTAL IS THE THING HOLDING THE IDENTITY THEY JUST SIGNED OUT OF.
     *
     * This is why sign-out looked broken for two days, and it was ours the
     * whole time. Emirates Post's agent has a `hostLoginUrl`
     * (box.emiratespost.ae/uaepass), so in a browser this branch RETURNS and
     * the UAE PASS branch below is never reached — which means `prompt=login`
     * and `&switch=1`, written to make UAE PASS ask again, have been dead code
     * on this agent since the day they were added.
     *
     * Worse than dead: the portal is still signed in, so opening it hands the
     * customer's old identity straight back. Pressing "Sign in" after a
     * sign-out re-admitted the exact session they had just ended.
     *
     * So when they have asked to CHANGE identity — which is what a sign-out
     * followed by a sign-in means — the portal is the wrong door. Go to UAE
     * PASS directly, where we can say "ask them again". An ordinary first
     * sign-in still goes through the portal, which is the right door for
     * somebody who is already signed in to Emirates Post.
     */
    /**
     * AND AFTER A SIGN-OUT IT IS STILL THE PORTAL. THAT WAS THE MISTAKE.
     *
     * For two days this had a third clause: after a sign-out, go to UAE PASS
     * ourselves instead of through the portal, because the portal would not ask
     * the customer who they were. It worked, and it cost the account.
     *
     * "When I signed out a third time and signed back in, it shows no boxes
     * under my name. I had around 46. The second time it showed 5."
     *
     * Emirates Post's boxes come from Emirates Post's own endpoints, and those
     * take THEIR session token — the one the portal mints and the relay hands
     * over. Our UAE PASS flow proves who somebody is and mints nothing: there
     * is no exchange from a UAE PASS identity to an Emirates Post session
     * anywhere in this codebase. So every sign-in that went around the portal
     * produced a customer we could name and an account we could not read, and
     * 46 boxes became 5 became none.
     *
     * The detour existed because the portal would not re-ask. It does now:
     * data-signout-clears-host="1" is on the tag on box-stg and box, so the
     * sign-out ends the portal's session and the next visit goes to UAE PASS
     * properly. The reason is gone, so the clause is gone with it — the portal
     * is the only door that comes with an account attached.
     */
    /**
     * A TESTER ASKED FOR THE SIMULATED SIGN-IN, SO THE PORTAL IS NOT THE DOOR.
     *
     * `?mock=1` has been the tester opt-in since it was added, and on an agent
     * with a `hostLoginUrl` it was unreachable: the portal branch below returns
     * before the UAE PASS branch that reads the flag. EPGL's testers could not
     * use it at all — their only ways in were a console call to set the
     * localStorage flag below, or sitting through the 90-second portal timeout.
     *
     * Skipping the portal for a REAL sign-in is the mistake that cost an
     * account its boxes, which is what the long note above is about. It does
     * not apply here, because a mocked sign-in mints no Emirates Post session
     * either way: the callback stores no token for it (see the mock branch in
     * api/uaepass/callback), so there is no account to lose by not going
     * through the portal. The persona is the whole point.
     *
     * Still gated on `uaePassDirect`, like every other reason to skip: the
     * server refuses `mock=1` where it is not permitted, and on production
     * that flag is off, so this clause cannot route a real customer past the
     * portal into UAE PASS's error page.
     */
    let mockSignIn = false;
    try { mockSignIn = new URLSearchParams(window.location.search).get("mock") === "1"; } catch { /* no window */ }
    // Skipping the portal is only an option where our own UAE PASS door works
    // (agent.uaePassDirect); elsewhere it leads to UAE PASS's error page.
    let skipPortal = Boolean(agent.uaePassDirect) && (portalSignInFailed.current || mockSignIn);
    try { skipPortal = skipPortal || (Boolean(agent.uaePassDirect) && window.localStorage.getItem(`dlg-skip-portal-${agent.slug}`) === "1"); } catch { /* private mode */ }
    if (skipPortal) switchAccount.current = true;
    const hostLoginUsable = Boolean(agent.hostLoginUrl) && !isNative() && !skipPortal;
    if (hostLoginUsable && typeof window !== "undefined") {
      const win = openExternal(agent.hostLoginUrl!, { name: "dlg-host-login", kind: "signin" });
      if (!win) {
        setAuthReason(
          locale === "ar"
            ? "يرجى السماح بالنوافذ المنبثقة لتسجيل الدخول، ثم المحاولة مرة أخرى."
            : "Please allow pop-ups to sign in, then try again."
        );
        return;
      }
      hostLoginWin.current = win;
      setAuthReason(null);
      if (portalWatch.current) window.clearTimeout(portalWatch.current);
      /**
       * A portal that never hands a sign-in back (16 October 2026).
       *
       * Ninety seconds, not twenty: a real UAE PASS sign-in inside the portal
       * (app approval, OTP) routinely takes longer, and closing the window then
       * killed a login that was working. Only where our own UAE PASS door works
       * is the window closed and that door offered; elsewhere (production) the
       * window is left alone — it may be mid-login — and we only say so.
       */
      portalWatch.current = window.setTimeout(() => {
        portalWatch.current = null;
        if (authenticatedRef.current || uaePass.current) return;
        if (agent.uaePassDirect) {
          const open = hostLoginWin.current;
          hostLoginWin.current = null;
          try { open?.close(); } catch { /* already gone */ }
          portalSignInFailed.current = true;
          console.warn("[dialog] the Emirates Post portal did not hand a sign-in back within 90s; the next Sign in goes to UAE PASS directly.");
          setAuthReason(
            locale === "ar"
              ? "لم يكتمل تسجيل الدخول عبر بوابة بريد الإمارات. اضغط «تسجيل الدخول» مرة أخرى للمتابعة عبر الهوية الرقمية (UAE PASS)."
              : "Sign-in through the Emirates Post portal did not complete. Tap Sign in again to continue with UAE PASS."
          );
        } else {
          console.warn("[dialog] the Emirates Post portal has not handed a sign-in back after 90s.");
          setAuthReason(
            locale === "ar"
              ? "لم يكتمل تسجيل الدخول عبر بوابة بريد الإمارات بعد. أكمل تسجيل الدخول في النافذة المفتوحة، أو أغلقها وحاول مرة أخرى."
              : "Sign-in through the Emirates Post portal has not completed yet. Finish signing in in the open window, or close it and try again."
          );
        }
      }, 90000);
      return;
    }
    if (agent.uaePassEnabled && typeof window !== "undefined") {
      // Pass the embed's own URL so the server returns the user (and targets the
      // popup postMessage) at this exact origin — never the server's internal one.
      const returnTo = window.location.href.split("?")[0] ?? window.location.href;
      // Tester opt-in: opening the embed with ?mock=1 makes the UAE PASS button
      // simulate a login (only honoured where the server permits it). Real users on
      // the plain URL always get genuine UAE PASS.
      const mock = new URLSearchParams(window.location.search).get("mock") === "1" ? "&mock=1" : "";
      /**
       * Only after a sign-out — see signOut.
       *
       * NOT cleared here. It used to be, and that is the "second click" bug:
       * the first click opened UAE PASS correctly and spent the flag; if that
       * attempt was abandoned — the window closed, the login not finished — the
       * second click found the flag gone, went back through the portal, and the
       * portal signed them straight in as the person they had just signed out
       * of. Opening a door is not walking through it. The flag is cleared when
       * they are actually authenticated; see the effect on `authenticated`.
       */
      const swap = switchAccount.current ? "&switch=1" : "";
      const base =
        `/api/uaepass/login?agent=${encodeURIComponent(agent.slug)}` +
        `&cid=${encodeURIComponent(convId.current ?? "")}` +
        // A navigation cannot carry a header, so the token that proves the
        // conversation is ours goes beside its id.
        `&ct=${encodeURIComponent(conversationTokenFor(convId.current) ?? "")}` +
        `&returnTo=${encodeURIComponent(returnTo)}${mock}${swap}`;
      const win = openExternal(`${base}&popup=1`, { name: "dlg-uaepass", kind: "signin" });
      /**
       * "opened" was too strong inside the app. openExternal cannot open
       * anything there — it POSTS to the host and returns a handle if the
       * message went out. Saying it opened UAE PASS when the app did nothing
       * with the message reads as our failure and sent the last round of
       * diagnosis in the wrong direction.
       */
      tried.push(
        isNative()
          ? win
            ? "asked the app to open UAE PASS"
            : "could not reach the app"
          : win
            ? "opened UAE PASS"
            : "UAE PASS would not open"
      );
      // Nothing opened, and only a browser can fall back by navigating itself:
      // in a WebView that would replace the conversation with a login page.
      if (!win && !isNative()) window.location.href = base;
      // In a browser, a window that opened is its own feedback — the result
      // comes back by message. "Did not open" over an open window was wrong.
      if (win && !isNative()) return;
    } else {
      setAuthenticated(true);
      setAuthReason(null);
    }
    armSignInFallback(tried);
  }, [agent.uaePassEnabled, agent.uaePassDirect, agent.hostLoginUrl, agent.nativeUaePassFallback, agent.slug, agent.appSignIn, locale, armSignInFallback, masterSlug, convMapKey, readConvMap]);

  /**
   * The host sign-in popup closed. If no token reached us, say so instead of
   * leaving the customer looking at a button that appears to have done nothing.
   *
   * The token can land a moment after the window closes (the loader polls the
   * host's localStorage every 2s), so allow a grace period before reporting a
   * failure -- otherwise a successful sign-in is announced as a failed one.
   */
  useEffect(() => {
    if (authenticated) return;
    const id = setInterval(() => {
      const win = hostLoginWin.current;
      if (!win || !win.closed) return;
      hostLoginWin.current = null;
      setTimeout(() => {
        if (uaePass.current || portalSignInFailed.current) return;
        setAuthReason(
          locale === "ar"
            ? "لم يكتمل تسجيل الدخول. حاول مرة أخرى."
            : "Sign-in did not complete. Please try again."
        );
      }, 3000);
    }, 700);
    return () => clearInterval(id);
  }, [authenticated, locale]);

  // Result of the popup sign-in, posted by the callback page.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const m = e.data as { source?: string; status?: string; cid?: string | null; ct?: string | null };
      if (m?.source !== "dialog-uaepass") return;
      if (m.status === "ok") {
        setAuthenticated(true);
        setAuthReason(null);
        if (m.cid) {
          rememberConversationToken(m.cid, m.ct);
          convId.current = m.cid;
          try { window.localStorage.setItem(storageKey, m.cid); } catch { /* ignore */ }
        }
        setSignedInPulse(true);
      } else if (m.status === "cancelled") {
        setAuthReason(locale === "ar" ? "تم إلغاء تسجيل الدخول." : "Sign-in was cancelled.");
      } else {
        setAuthReason(locale === "ar" ? "تعذّر إكمال تسجيل الدخول. حاول مرة أخرى." : "Sign-in could not be completed. Please try again.");
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [storageKey, locale]);


  /**
   * The CAPTCHA token Emirates Post's case endpoint insists on.
   *
   * Only ever rendered when the server supplied a site key, which it does for
   * the postal agent alone. The token rides along with every message because
   * the turn that files a callback is not knowable in advance — it is the model
   * that decides, mid-turn, that a human should ring the customer back.
   */
  const turnstile = useTurnstile(agent.turnstileSiteKey);

  const send = useCallback(async (override?: string, opts?: { proactive?: boolean; paymentSettled?: boolean; documentUploaded?: boolean }) => {
    const proactive = opts?.proactive ?? false;
    const paymentSettled = opts?.paymentSettled ?? false;
    const documentUploaded = opts?.documentUploaded ?? false;
    const silent = proactive || paymentSettled || documentUploaded;
    const text = silent ? "" : (override ?? input).trim();
    if (streaming) return;
    if (!silent && !text) return;
    if (!silent) setInput("");
    setAuthReason(null);
    setAuthInfo(null);
    // Silent turns (post-sign-in account pulse, payment settled) add no user
    // bubble — only the assistant's response is shown.
    const said = new Date().toISOString();
    setMessages((prev) => [
      ...prev,
      ...(silent ? [] : [{ role: "user" as const, content: text, at: said }]),
      { role: "assistant" as const, content: "", citations: [], at: said, ...(proactive ? { pulse: true } : {}) },
    ]);
    setStreaming(true);
    setToolEvent(null);
    lastDelta.current = Date.now();
    setQuiet(false);

    /**
     * Go and read what actually happened.
     *
     * The turn runs to completion on the server whether or not this page is
     * still listening, so a connection that dies mid-reply is a reason to fetch
     * the result, not a reason to apologise. Returns false only when there is
     * genuinely nothing to show — no conversation yet, the read failed too, or
     * the server's last word is not a finished assistant reply — which is the
     * one case where the customer needs telling.
     */
    const recoverTurn = async (): Promise<boolean> => {
      const cid = convId.current;
      if (!cid) return false;
      try {
        const res = await fetch(`/api/conversations/${cid}`);
        if (!res.ok) return false;
        const data = await res.json();
        if (data.case) setCaseState(data.case);
        const stored = Array.isArray(data.messages) ? data.messages : [];
        const last = stored[stored.length - 1];
        if (!last || last.role !== "assistant" || !String(last.content ?? "").trim()) return false;
        setMessages(stored);
        return true;
      } catch {
        /* offline too — the caller says so in the customer's language */
        return false;
      }
    };

    /** The connection dropped and there was nothing on the server to show for it. */
    const noteDropped = () => {
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (!last) return prev;
        const next = prev.slice();
        const note =
          locale === "ar"
            ? "انقطع الاتصال قبل وصول الرد. تحقّق من اتصالك وأعد إرسال رسالتك."
            : "The connection dropped before the reply arrived. Check your connection and send that again.";
        next[next.length - 1] = { ...last, content: `${last.content}\n\n⚠ ${note}`.trim() };
        return next;
      });
    };

    // Costs nothing when no site key is configured, and nothing again while a
    // token is already in hand — only a first send, or one after the last token
    // was spent or went stale, waits on Cloudflare at all.
    const turnstileToken = await turnstile.get();

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentSlug: front.slug,
          delegateConversations: masterSlug ? readConvMap() : undefined,
          userMessage: proactive ? "account_pulse" : paymentSettled ? "payment_settled" : documentUploaded ? "document_uploaded" : text,
          pulse: proactive || undefined,
          paymentSettled: paymentSettled || undefined,
          documentUploaded: documentUploaded || undefined,
          conversationId: convId.current ?? undefined,
          locale,
          authenticated,
          uaePassToken: uaePass.current,
          // Tester opt-in (?mock=1): let the server simulate the EP ops that can't
          // run in the demo (honoured only when the server allows mock).
          mock: typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mock") === "1",
          turnstileToken,
        }),
      });
      if (!res.body) throw new Error("no stream");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const apply = (ev: any) => {
        if (ev.type === "turnstile_spent") {
          // Emirates Post verified it, so it is burnt. Start the next one now
          // rather than leaving the following message to wait for it.
          turnstile.spent();
          return;
        }
        if (ev.type === "agent") {
          // A master agent routed this turn. A different delegate means a
          // different conversation and case, so the old progress goes.
          if (masterSlug && typeof ev.agentSlug === "string") {
            if (ev.agentSlug !== activeRef.current) setCaseState(null);
            activeRef.current = ev.agentSlug;
            setActiveSlug(ev.agentSlug);
            try { window.localStorage.setItem(`dlg-active-${masterSlug}`, ev.agentSlug); } catch { /* private mode */ }
            if (ev.reason === "label-open") {
              setMessages((prev) => {
                const last = prev[prev.length - 1];
                if (!last || last.role !== "assistant") return prev;
                const next = prev.slice();
                next[next.length - 1] = { ...last, opening: true };
                return next;
              });
            }
          }
          return;
        }
        if (ev.type === "session") {
          // The key to the conversation, issued with it; every later request
          // presents it (see ./conversationTokens).
          rememberConversationToken(ev.conversationId, ev.conversationToken);
          convId.current = ev.conversationId;
          // The header follows the server (FB-2498): a conversation the server
          // signed in is shown signed in, with its profile menu to sign out.
          if (ev.authenticated === true && !ev.expired) setAuthenticated(true);
          if (masterSlug && activeRef.current) {
            try {
              window.localStorage.setItem(convMapKey, JSON.stringify({ ...readConvMap(), [activeRef.current]: ev.conversationId }));
            } catch {
              /* private mode */
            }
          }
          /**
           * The session ended while they were away, and the header says so.
           *
           * Left unhandled, the widget would go on showing them as signed in
           * while the server treated them as a stranger — the same "which am I?"
           * the sign-out fix was about, pointing the other way.
           */
          if (ev.expired) {
            uaePass.current = undefined;
            nativeIdentity.current = false;
            setAuthenticated(false);
            setAuthReason(
              locale === "ar"
                ? "انتهت جلستك لعدم النشاط. يرجى تسجيل الدخول مرة أخرى للمتابعة."
                : "Your session ended after a period of inactivity. Please sign in again to continue."
            );
          }
          try {
            window.localStorage.setItem(storageKey, ev.conversationId);
          } catch {
            /* ignore */
          }
        } else if (ev.type === "text") {
          if (ev.delta) {
            setToolEvent(null); // real text is arriving — drop the status
            lastDelta.current = Date.now();
            setQuiet(false);
          }
          // Pure updater: never mutate the previous message object — StrictMode
          // double-invokes updaters, and a mutation would append the delta twice.
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (!last) return prev;
            const next = prev.slice();
            next[next.length - 1] = { ...last, content: last.content + ev.delta };
            return next;
          });
        } else if (ev.type === "integration" || ev.type === "lookup") {
          setToolEvent({ type: ev.type, tool: ev.tool, kind: ev.kind });
        } else if (ev.type === "payment_initiated") {
          // Attach the secure payment card to the assistant message being streamed.
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (!last) return prev;
            const next = prev.slice();
            next[next.length - 1] = {
              ...last,
              payment: { reference: ev.reference, link: ev.link, amount: ev.amount, currency: ev.currency },
            };
            return next;
          });
        } else if (ev.type === "survey") {
          // Customer Pulse, after a completed purchase. Fire and forget: the
          // server decided the purchase is real, and nothing in the chat waits
          // on whether the survey opens.
          void showSurvey(ev.token, ev.locale ?? locale, Boolean(ev.sandbox));
        } else if (ev.type === "locale") {
          // The customer switched language by simply typing in it. Everything the
          // MODEL says follows them on its own; everything the WIDGET says —
          // the branch picker, the map button, the readiness bar, the composer —
          // was still reading off the host page's <html lang> and stayed English
          // through an entirely Arabic conversation.
          if (ev.locale === "ar" || ev.locale === "en") setLocale(ev.locale);
        } else if (ev.type === "case") {
          setCaseState(ev.state);
        } else if (ev.type === "citation") {
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (!last || last.citations?.includes(ev.source)) return prev;
            const next = prev.slice();
            next[next.length - 1] = { ...last, citations: [...(last.citations ?? []), ev.source] };
            return next;
          });
        } else if (ev.type === "auth_required") {
          setAuthReason(ev.reason);
        } else if (ev.type === "error") {
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (!last) return prev;
            const next = prev.slice();
            next[next.length - 1] = { ...last, content: `${last.content}\n\n⚠ ${ev.message}` };
            return next;
          });
        }
      };

      /**
       * A STALLED STREAM IS NOT A STREAM THAT IS STILL THINKING.
       *
       * reader.read() waits forever on a connection that was dropped without a
       * FIN -- a proxy or a phone changing network -- and nothing below ever
       * runs, so the spinner spins for as long as the customer is willing to
       * watch it. 8 September: a rental whose order had been created, with the
       * payment link already written and stored, sat on "Working on it…" while
       * the reply that carried it never arrived.
       *
       * The server sends a heartbeat, so silence this long means the connection
       * is gone rather than the model being slow. Give up and go and read what
       * actually happened -- the turn finishes server-side whether or not we are
       * listening, which is what makes recovery possible at all.
       */
      const STALL_MS = 45_000;
      let stalled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const armStall = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { stalled = true; void reader.cancel().catch(() => {}); }, STALL_MS);
      };
      armStall();

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armStall();
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          const line = part.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          try {
            apply(JSON.parse(line.slice(6)));
          } catch {
            /* ignore partial */
          }
        }
      }
      if (timer) clearTimeout(timer);

      // The connection died mid-turn. The reply is finished and stored on the
      // server, so fetch it rather than leaving the customer with half a
      // sentence and no payment link.
      if (stalled && !(await recoverTurn())) noteDropped();
    } catch (err) {
      // The customer stopped the turn: keep whatever was generated so far, and
      // drop a still-empty assistant bubble so nothing dangles. Not an error.
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "assistant" && !last.content.trim() && !last.payment) return prev.slice(0, -1);
          return prev;
        });
      } else {
        /**
         * "LOAD FAILED" IS NOT A SENTENCE WE WROTE.
         *
         * Reported from the mobile app, 11 September: "sometimes, after the
         * 'Working on it…' message keeps loading continuously, the response ends
         * in a 'Load failed' error instead of the expected reply." That string is
         * WebKit's — it is what `TypeError.message` says when a fetch on iOS dies
         * before it delivers anything — and it was being printed into the
         * conversation verbatim, in English, whatever language the customer was
         * reading.
         *
         * Two things were wrong with that and only one of them is the wording.
         * A dropped connection does NOT mean the turn failed: the server runs it
         * to completion whether or not anyone is listening, which is exactly why
         * the stall path above goes and reads the result instead of apologising.
         * A fetch that dies on a phone changing cell is the same event arriving
         * through a different door, so it takes the same door out — and in the
         * screenshot the reply that never arrived was a lookup that had already
         * run.
         *
         * Only when that comes back with nothing does the customer get told, in
         * their own language, that the connection dropped and the message is
         * worth sending again.
         */
        if (!(await recoverTurn())) noteDropped();
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setToolEvent(null);
      setQuiet(false);
    }
  }, [input, streaming, agent.slug, front.slug, masterSlug, readConvMap, convMapKey, locale, authenticated, storageKey, turnstile]);

  /** Stop the agent mid-reply — aborts the in-flight turn (see abortRef in send). */
  const stopStreaming = useCallback(() => {
    try { abortRef.current?.abort(); } catch { /* ignore */ }
  }, []);

  /**
   * Withdraw permission in one step (pre-launch gate; FB-1737).
   *
   * Stops anything in flight, asks the server to revoke the session and consents
   * and erase what was collected, then shows the customer a plain-language
   * receipt — what had been done in their name, and what was just erased — and
   * clears the panel back to a fresh start. Signing out follows the server: this
   * is a withdrawal of consent, so it ends the session too.
   */
  const withdrawPermission = useCallback(async () => {
    if (withdrawBusy) return;
    const cid = convId.current;
    try { abortRef.current?.abort(); } catch { /* ignore */ }
    /**
     * WITHDRAWING IS SIGNING OUT, ALL THE WAY (2026-10-16).
     *
     * Reported: "when I log out from the top menu it doesn't really log out of
     * UAE PASS". The top-bar button is this one, and it ended only OUR session:
     * no UAE PASS logout, no portal sign-out, nothing for the app, no
     * "ask again" on the next sign-in. So a signed-in customer now gets the
     * whole sign-out first, called here SYNCHRONOUSLY so its window opens in
     * this tap (see signOut), and the erasure follows.
     */
    if (authenticated || uaePass.current) void signOut();
    setWithdrawBusy(true);
    let receipt: string | null = null;
    try {
      if (cid) {
        const res = await fetch("/api/chat/withdraw", {
          method: "POST",
          // A sign-out may take this page to UAE PASS and back; the erasure must still arrive.
          keepalive: true,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agentSlug: agent.slug, conversationId: cid, locale }),
        });
        if (res.ok) {
          const data = (await res.json()) as { message?: string };
          receipt = data.message?.trim() || null;
        }
      }
    } catch { /* the withdrawal still clears the client below */ }
    finally {
      // Clear the client like a new chat, but keep the receipt on screen so the
      // customer can read what was erased. The withdrawn conversation is done;
      // the next message starts a fresh one.
      try { window.localStorage.removeItem(storageKey); } catch { /* private mode */ }
      try { window.localStorage.removeItem(convMapKey); } catch { /* private mode */ }
      convId.current = null;
      pulsed.current = false;
      signedOut.current = true;
      uaePass.current = undefined;
      setCaseState(null);
      setInput("");
      setAuthReason(null);
      setActivity(null);
      setActivityOpen(false);
      setAuthenticated(false);
      setMessages(receipt ? [{ role: "assistant", content: receipt }] : []);
      // Tell the host page too, so its header follows and it drops any token.
      try { window.parent?.postMessage({ source: "dialog", action: "signed-out" }, "*"); } catch { /* not embedded */ }
      postNative({ source: "dialog-native", action: "signed-out" });
      setWithdrawBusy(false);
    }
  }, [withdrawBusy, agent.slug, locale, storageKey, authenticated, signOut]);

  /**
   * Watch for a silent stretch inside a turn that has already said something.
   *
   * Polled rather than timed off each delta: a timer per token is a timer reset
   * a thousand times a reply, and this needs to be right to about a second.
   */
  /** Fetch the log when it is opened, and again once the turn that changed it ends. */
  useEffect(() => {
    if (!activityOpen || !convId.current || streaming) return;
    let live = true;
    setActivityBusy(true);
    void (async () => {
      try {
        const res = await fetch(`/api/activity/${convId.current}?agent=${encodeURIComponent(agent.slug)}&locale=${locale}`);
        if (live && res.ok) setActivity((await res.json()).entries ?? []);
      } catch {
        /* the panel shows what it has; a log is never worth an error in the chat */
      } finally {
        if (live) setActivityBusy(false);
      }
    })();
    return () => { live = false; };
  }, [activityOpen, streaming, agent.slug, locale, caseState]);

  useEffect(() => {
    if (!streaming) return;
    // 2.5s: long enough that the tail of a turn — saving the case, minting a
    // survey token — does not flash it after the last word, short enough that a
    // ten-second wait for a button is never silent.
    const id = setInterval(() => setQuiet(Date.now() - lastDelta.current > 2500), 500);
    return () => clearInterval(id);
  }, [streaming]);

  // Voice mode: speak the assistant's replies and turn the customer's speech into
  // chat messages (see useVoiceChat). Layered on the normal chat, not a separate
  // agent — voice input goes through the same send().
  // The tool status is what the page shows while the agent is away at Emirates
  // Post's systems; voice says it once, so the wait is acknowledged rather than
  // silent. See the acknowledgement in useVoiceChat.
  /**
   * A spoken "I accept the terms" / "save my card" / "renew automatically" /
   * "proceed to payment" while the "Before payment" card is the latest message
   * sets that card instead of going to the agent as a message (23 Dec 2026,
   * lib/voiceToggles). Anything else is sent as before.
   */
  const [voiceIntent, setVoiceIntent] = useState<{ seq: number; text: string } | null>(null);
  const voiceSend = (t: string) => {
    const last = messages[messages.length - 1];
    const cardLive = !streaming && last?.role === "assistant" && /```[ \t]*toggles/i.test(last.content ?? "");
    if (cardLive && concernsToggles(t)) {
      setVoiceIntent((v) => ({ seq: (v?.seq ?? 0) + 1, text: t }));
      return;
    }
    void send(t);
  };
  const voice = useVoiceChat({ agentSlug: agent.slug, locale, messages, streaming, send: voiceSend, serverStt: agent.voiceEnabled === true, toolStatus });
  const voiceSay = voice.say;
  const voiceCtx = useMemo(
    () => (voiceIntent ? { ...voiceIntent, reply: voiceSay, locale } : null),
    [voiceIntent, voiceSay, locale]
  );

  // Translate the on-screen transcript when the session language changes: any
  // message written in the other script is sent to /api/translate for the
  // current locale and shown translated. Best-effort — on failure the original
  // stays, so it can never blank a message or break the card/button flow.
  useEffect(() => {
    if (messages.length === 0) return;
    // Not while a reply streams: `messages` changes on every chunk, and each
    // change re-ran this effect (1 Dec 2026, see below).
    if (streaming) return;
    const wantArabic = locale === "ar";
    const batch: { key: string; text: string; values: string[] }[] = [];
    messages.forEach((m) => {
      const text = m.content?.trim();
      if (!text) return;
      const key = xlateKey(locale, m.content);
      if (key in xlate || xlateInflight.current.has(key)) return;
      // Translate anything carrying words in the OTHER language, so a mixed
      // message (Arabic prose with English card labels, or vice versa) is fully
      // converted, not just wholly-other-language ones. To Arabic: any English
      // word that is not one the endpoint keeps as it is anyway (card keys,
      // AED, UAE PASS, product names, links). To English: any Arabic.
      // Into English, Arabic card values and "(Arabic)" lines are held back (FB-2500).
      const held = wantArabic ? { masked: m.content, values: [] as string[] } : protectArabicValues(m.content);
      const mismatched = wantArabic ? /[A-Za-z]{2,}/.test(latinToTranslate(text)) : /[؀-ۿ]/.test(held.masked);
      if (mismatched) batch.push({ key, text: held.masked, values: held.values });
      else if (!wantArabic && held.values.length) setXlate((prev) => ({ ...prev, [key]: m.content }));
    });
    if (!batch.length) return;
    batch.forEach((b) => xlateInflight.current.add(b.key));
    void (async () => {
      try {
        const res = await fetch("/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ texts: batch.map((b) => b.text), to: locale }),
        });
        // EVERY message sent is recorded, translated or not (1 Dec 2026). Only
        // changed text used to be kept, so an Arabic reply that came back
        // unchanged (Arabic with card keys or "UAE PASS" in it) was never
        // marked done and was sent again on every later render: every new
        // message and every streamed chunk re-translated the transcript. The
        // original is stored as its own "translation"; a failure is too, so
        // nothing is retried in a loop.
        let texts: string[] | undefined;
        if (res.ok) ({ texts } = (await res.json()) as { texts?: string[] });
        setXlate((prev) => {
          const next = { ...prev };
          batch.forEach((b, k) => {
            const original = restoreArabicValues(b.text, b.values, b.text);
            const v = Array.isArray(texts) ? texts[k] : undefined;
            next[b.key] = v ? restoreArabicValues(v, b.values, original) : original;
          });
          return next;
        });
      } catch {
        setXlate((prev) => {
          const next = { ...prev };
          batch.forEach((b) => { next[b.key] = restoreArabicValues(b.text, b.values, b.text); });
          return next;
        });
      } finally {
        batch.forEach((b) => xlateInflight.current.delete(b.key));
      }
    })();
  }, [locale, messages, streaming, xlate]);

  /** The message text to show now: a translation for the current locale if one
   *  has been fetched, otherwise the original as sent. */
  const displayContent = useCallback((_i: number, m: ChatMessage) => xlate[xlateKey(locale, m.content)] ?? m.content, [xlate, locale]);

  // Tap-to-select: clicking an option card sends its title as the customer's
  // choice, so they can pick without typing. Ignored while a turn is streaming.
  const handleCardSelect = useCallback(
    (choice: string) => {
      if (streaming) return;
      // "Sign in" in the reply opens UAE PASS itself, as the bar does — not a
      // turn that then raises the bar (10 Nov retest: three taps to sign in).
      if (!authenticated && /^(sign in|تسجيل الدخول)$/i.test(choice.trim())) { signIn(); return; }
      void send(choice);
    },
    [streaming, send, authenticated, signIn]
  );

  // In-chat documents flow: when a new document lands (uploaded in the chat or via
  // the phone QR hand-off), fire one proactive turn so the agent confirms what was
  // captured and asks for the next document. Server-side rejections (bad format,
  // expired Emirates ID) fire it too, so the agent explains and asks for a valid
  // document instead of the rejection sitting silently in the widget. A baseline
  // is taken on first load so resuming a conversation with prior uploads never
  // triggers it.
  /**
   * WHAT THE DOCUMENTS ARE, not how many of them there are.
   *
   * This used to compare counts, which is blind to the one thing a Replace
   * does: the slot reads "uploaded" before and after, so the count is
   * unchanged and no turn fired. The customer replaced the stale MOA we had
   * just asked them to replace, and the conversation stopped dead.
   *
   * A signature of every document's key, status, file name and rejection
   * reason changes whenever any of them does — a new upload, a replacement, a
   * rejection, a rejection cleared by a better copy.
   */
  // uploadedBaseline / pendingDocNotify / justUploaded: declared with the batch state above.
  useEffect(() => {
    if (!resumed || !agent.documentsInChat) return;
    const docs = caseState?.documents ?? [];
    const sig = docSignature(docs);
    if (uploadedBaseline.current === null) {
      uploadedBaseline.current = sig; // establish baseline, do not fire
      return;
    }
    // An upload this widget performed is known, not deduced — it covers a file
    // replacing itself under the same name, which no comparison can see.
    const grew = sig !== uploadedBaseline.current || justUploaded.current;
    justUploaded.current = false;
    uploadedBaseline.current = sig;
    // A document that lands mid-turn must not be swallowed: dropping the
    // notification is why a second upload could complete and still be asked for
    // again. Remember it and fire once the current turn finishes.
    if (grew) pendingDocNotify.current = true;
    if (pendingDocNotify.current && !streaming) {
      pendingDocNotify.current = false;
      void send(undefined, { documentUploaded: true });
    }
  }, [caseState, resumed, agent.documentsInChat, streaming, send]);

  // After sign-in, once the session has resumed, proactively run the account
  // pulse exactly once (no user bubble — just the assistant's summary).
  //
  // "Once" needs a latch, not just the flag. Three different things signal a
  // completed sign-in — the popup's postMessage, the redirect return, and the
  // host handing us a token — and the Emirates Post flow fires two of them. Each
  // set the flag again after the previous pulse had finished streaming, so the
  // customer got their account read out to them twice, twenty seconds apart.
  useEffect(() => {
    if (signedInPulse && resumed && authenticated && !streaming) {
      setSignedInPulse(false);
      if (pulsed.current) return;
      pulsed.current = true;
      void send(undefined, { proactive: true });
    }
  }, [signedInPulse, resumed, authenticated, streaming, send]);

  /**
   * A conversation that was told where to start, starts there (2026-10-08).
   *
   * Once the session has resumed and nothing is streaming, the start intent
   * becomes the customer's message — on a fresh conversation their first, and
   * on a restored one the next, because "Renew" tapped in the app is a request
   * whether or not this browser remembers an earlier chat. The first version
   * dropped it on a restored conversation, which is the one every returning
   * customer has. For a customer who is ALREADY signed in it also replaces the
   * sign-in pulse: somebody who tapped "Renew PO Box 450293" does not need
   * their account read out first. One who signs in later still gets the pulse —
   * the first version suppressed it for the whole page, so a deep-linked guest
   * who then signed in never saw their boxes.
   *
   * A URL survives a reload, so an intent that arrived on the URL is sent once
   * per tab, latched in sessionStorage; a `start` message from the host is an
   * explicit press each time and is never latched.
   */
  const [startIntent, setStartIntent] = useState<StartIntent | undefined>(initialStart);
  useEffect(() => {
    if (!startIntent || !resumed || streaming) return;
    setStartIntent(undefined);
    if (!startIntent.force) {
      const key = `dlg-start:${agent.slug}:${startIntent.journey ?? ""}:${startIntent.box ?? ""}:${startIntent.emirate ?? ""}`;
      try {
        if (window.sessionStorage.getItem(key)) return;
        window.sessionStorage.setItem(key, new Date().toISOString());
      } catch {
        /* no storage: send once anyway rather than never */
      }
    }
    if (authenticated) pulsed.current = true;
    void send(renewalOpener(startIntent, locale));
  }, [startIntent, resumed, streaming, send, locale, agent.slug, authenticated]);

  // The payment card saw the gateway settle the payment → as soon as no turn is
  // streaming, have the assistant confirm and finish the journey (no user bubble).
  useEffect(() => {
    if (paymentPulse && !streaming) {
      setPaymentPulse(false);
      void send(undefined, { paymentSettled: true });
    }
  }, [paymentPulse, streaming, send]);

  // Stable callback for PaymentCard so its polling effect isn't reset each render.
  const onPaymentPaid = useCallback(() => setPaymentPulse(true), []);

  // MIRA 2.0 (PMO, 2 December 2026): one look for every service. The tenant's
  // colours and fonts no longer reach the chat; its logo does (under the Mira
  // lockup in the header). See lib/miraBrand.ts and app/mira.css.
  const rootStyle = miraRootVars() as React.CSSProperties;

  const missing = caseState?.readiness.missing ?? [];
  // Internal bookkeeping keys (extraction provenance etc.) never render.
  const dataEntries = Object.entries(caseState?.data ?? {}).filter(([k]) => !k.startsWith("__"));
  // Show the assembled panel as soon as a journey is active and has document
  // slots (so the upload buttons appear immediately when the agent asks for
  // documents), or once any data / document exists. Only a journey with no
  // documents and no data yet falls back to the empty state.
  const hasCase =
    caseState && (dataEntries.length > 0 || caseState.documents.length > 0 || docSlots.length > 0);
  const iconWeight = "regular" as const;
  // The entity's mark under the title, as the template lists it (7X for Emirates Post Group).
  const entity = entityMark(agent.tenantSlug, { logo: agent.theme.logoUrl, name: agent.theme.brandName || agent.name });

  const readyBlock = (
    <div className="dlg-starters dlg-ready">
      <span className="dlg-starters-label">{t.readyPrompt}</span>
      <div className="dlg-starters-grid">
        {(agent.readyPrompts ?? []).map((p, pi) => (
          <button
            key={pi}
            type="button"
            className="dlg-starter is-ready"
            style={{ ["--i" as string]: pi }}
            onClick={() => prefillComposer(tr(p.prompt, locale))}
            disabled={streaming}
          >
            <span>
              <strong>{tr(p.label, locale)}</strong>
              <em>{tr(p.prompt, locale)}</em>
            </span>
            <PencilSimple size={14} weight="bold" />
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div className={`dlg-root ${full ? "is-full" : ""} ${mobileCaseOpen ? "is-mobile-case" : ""}`} dir={dir} style={rootStyle}>
      <header className="dlg-header">
        {/* MIRA 2.0 (PMO, 2 December 2026). The reference's header: one disc on
            the left that opens a menu, the service's name in the middle with
            the entity's mark under it (the Mira lockup until a service is
            chosen), the person's control on the right. The row of chips that
            lived here is the menu now. */}
        <div className="dlg-menu" ref={menuRef}>
          <button
            className={`dlg-chip icon-only${menuOpen ? " is-open" : ""}`}
            onClick={() => setMenuOpen((v) => !v)}
            aria-label={t.menu}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            title={t.menu}
          >
            <List size={22} weight={iconWeight} />
          </button>
          {menuOpen ? (
            <div className="dlg-profile-menu dlg-menu-list" role="menu">
              {hasCase ? (
                <button className="dlg-profile-item" role="menuitem" onClick={() => { setMenuOpen(false); setMobileCaseOpen(true); }}>
                  <ListChecks size={18} weight={iconWeight} />
                  <span>{t.caseTab}{pendingDocCount > 0 ? <em>{pendingDocCount}</em> : null}</span>
                </button>
              ) : null}
              {agent.locales.length > 1 ? (
                <button className="dlg-profile-item" role="menuitem" onClick={() => { setMenuOpen(false); setLocale(locale === "ar" ? "en" : "ar"); }}>
                  <GlobeSimple size={18} weight={iconWeight} />
                  <span>{t.language}</span>
                </button>
              ) : null}
              <button
                className="dlg-profile-item"
                role="menuitem"
                onClick={() => { setMenuOpen(false); resetChat(); }}
                disabled={streaming || (messages.length === 0 && !caseState)}
              >
                <ArrowCounterClockwise size={18} weight={iconWeight} />
                <span>{t.reset}</span>
              </button>
              {embedded && canExpand ? (
                <button className="dlg-profile-item expand-toggle" role="menuitem" onClick={() => { setMenuOpen(false); toggleExpanded(); }}>
                  {expanded ? <ArrowsInSimple size={18} weight={iconWeight} /> : <ArrowsOutSimple size={18} weight={iconWeight} />}
                  <span>{expanded ? t.collapse : t.expand}</span>
                </button>
              ) : null}
              {authenticated || dataEntries.length > 0 || caseState?.documents?.some((d) => d.status === "uploaded" || d.status === "accepted") ? (
                <button className="dlg-profile-item is-withdraw" role="menuitem" onClick={() => { setMenuOpen(false); void withdrawPermission(); }} disabled={withdrawBusy}>
                  <ShieldSlash size={18} weight={withdrawBusy ? "fill" : iconWeight} />
                  <span>{t.withdraw}<em>{t.withdrawHint}</em></span>
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="dlg-brand">
          {journeyTitle ? (
            <h1 className="dlg-title">{journeyTitle}</h1>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="dlg-header-logo" src="/mira-lockup.svg" alt="Mira ميره" width={548} height={365} decoding="async" />
          )}
          {/* The entity's mark appears with the service's name; the lockup
              stands alone until then, as the reference app's home does. */}
          {journeyTitle && entity ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="dlg-header-entity" src={entity.src} alt={entity.alt} decoding="async" />
          ) : null}
        </div>
        <div className="dlg-actions">
          {/* Signed in, this signs them OUT — and it does so properly.
              It was a status indicator only, because a single tap used to flip
              the client back to guest while the server kept the verified session
              (FB-1485), leaving the customer told to sign in again mid-
              conversation. That was a reason to make sign-out real, not a reason
              to have none: on a shared or public screen, an account with its
              addresses and its agents stayed one tap away for whoever sat down
              next. The server session is cleared first; the header follows it. */}
          {/* ONE TAP AND THEIR SESSION IS GONE, WITH NOTHING SAYING SO.
              Reported 19 September, and the way it was reported is the evidence:
              the customer took this green chip for a SIGN-IN button. Signed in,
              it signs them out — and the only thing that ever said so was a
              `title`, which is a tooltip, which a phone does not have. A stray
              tap mid-application ended the session in silence.
              So on a touch device it asks first: the tap arms it and says "Sign
              out?" in words, and a second tap within four seconds does it. On a
              desktop the tooltip is there and it behaves as it always has. */}
          {/* THE PROFILE CONTROL, AND SIGNING OUT FROM INSIDE IT.
              "It should be something like where they click on the profile icon
              and sign out, in case they want to sign in with another Emirates
              ID on the same session."

              What was here before: one chip that signed you out on a tap, armed
              itself on a touch screen, and said what it did only in a tooltip —
              which a phone has not got. It was reported twice as a missing
              logout and once as a sign-IN button that ended somebody's session
              mid-application. Three people, one control.

              A menu answers all of it. The icon is a profile again rather than
              a verb, tapping it shows who is signed in and offers the way out
              in words, and "sign in with another Emirates ID" is one action
              instead of a guess. Signed out, it is simply the sign-in button
              and opens nothing. */}
          {authenticated ? (
            <div className="dlg-profile" ref={profileRef}>
              <button
                className={`dlg-chip is-auth is-on${profileOpen ? " is-open" : ""}`}
                onClick={() => setProfileOpen((v) => !v)}
                aria-label={t.account}
                aria-expanded={profileOpen}
                aria-haspopup="menu"
                title={t.signedIn}
              >
                <UserCircleCheck size={24} weight="fill" />
                <CaretDown size={12} weight="bold" />
              </button>
              {profileOpen ? (
                <div className="dlg-profile-menu" role="menu">
                  <div className="dlg-profile-who">
                    <span className="dlg-profile-label">{t.signedIn}</span>
                    {signedInName ? <strong>{signedInName}</strong> : null}
                  </div>
                  <button
                    className="dlg-profile-item"
                    role="menuitem"
                    onClick={() => { setProfileOpen(false); void signOut(); }}
                  >
                    <SignOut size={16} weight={iconWeight} />
                    <span>
                      {t.signOut}
                      {/* The reason they are here: another Emirates ID on the
                          same screen. Said out loud so nobody has to work out
                          that signing out is how you do it. */}
                      <em>{t.signOutHint}</em>
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <button className="dlg-chip is-auth" onClick={signIn} aria-label={t.signIn} title={t.signIn}>
              <SignIn size={24} weight={iconWeight} />
              <span className="dlg-chip-tag">{t.signIn}</span>
            </button>
          )}
          {embedded && canExpand ? (
            <button className="dlg-chip icon-only dlg-close" onClick={closeWidget} aria-label={t.close} title={t.close}>
              <X size={20} weight="bold" />
            </button>
          ) : null}
          {/* Withdraw permission in one step (pre-launch gate; FB-1737). Shown
              once there is a granted permission or collected data to pull back —
              revokes consent, stops everything, and reports what was erased. */}
          {/* The withdraw, start-over, expand and application controls moved
              into the menu on the left (MIRA 2.0). Their notes stay below. */}
          {false ? (
          <button
            className="dlg-chip icon-only"
            onClick={resetChat}
            disabled={streaming || (messages.length === 0 && !caseState)}
            aria-label={t.reset}
            title={t.reset}
          >
            {/* START OVER, SAID AS "START OVER" (FB-1796).

                It was a reload arrow, which customers read as refresh and
                pressed, losing the conversation. It became a pencil, which says
                "new note" and was read as "edit". Emirates Post asked for a
                start-over icon, so it is one — with the label in the tooltip and
                the aria-label, which is where a phone reads it from.

                The earlier note is kept below because the reason the reload
                arrow was wrong has not changed; it was the wrong reading of it
                that had to go, not the reasoning. */}
            {/* A PENCIL, NOT A RELOAD ARROW.
                Reported from the mobile app, 11 September: "refreshing the chat
                window using the refresh button prompts the user to sign in
                again." There is no refresh button. This one starts a NEW chat —
                it says so in its tooltip, and a phone has no tooltips, so the
                circular arrow was the only thing telling the customer what it
                did, and it was telling them the wrong thing. They pressed what
                they read as reload and lost the conversation. */}
            <ArrowCounterClockwise size={24} weight={iconWeight} />
          </button>
          ) : null}
        </div>
      </header>

      <div className="dlg-split">
        {/* LEFT: conversation */}
        <section className="dlg-chat">
          {/* Progress sits ABOVE the conversation, not in the side panel.
              Emirates Post asked for it where the customer is actually looking:
              on a phone the panel is a tab they have to leave the chat to see,
              so the one thing telling them how far through they are was the one
              thing out of sight. */}
          {progress && agent.progressPlacement === "top" ? (
            <div className="dlg-progress-top" role="status" aria-live="polite">
              {/* The steps, where there are steps to show. The percentage keeps
                  its place on the right — it is the one number the readiness
                  checks actually produce, and Emirates Post's example carries
                  one too. Falls back to the old label + count for a journey with
                  a single step, where a stepper of one is just a dot. */}
              {journeySteps ? (
                <div className="dlg-progress-top-row">
                  <ol className="dlg-steps">
                    {journeySteps.steps.map((s, i) => {
                      const state = s.done ? "done" : i === journeySteps.currentIndex ? "now" : "todo";
                      return (
                        <li key={s.key} className={`dlg-step is-${state}`} aria-current={state === "now" ? "step" : undefined}>
                          {state === "done" ? <CheckCircle size={15} weight="fill" /> : <span className="dlg-step-n">{i + 1}</span>}
                          {/* Only the live step is named: the others are
                              numbers, which is what makes this fit a phone. */}
                          {state === "now" ? <span className="dlg-step-name">{s.title}</span> : null}
                        </li>
                      );
                    })}
                  </ol>
                  <span className="dlg-progress-count">
                    <strong>{progress.pct}%</strong>
                  </span>
                </div>
              ) : (
                <div className="dlg-progress-top-row">
                  <span className="dlg-progress-step">{progress.pct === 100 ? t.ready : t.missing}</span>
                  <span className="dlg-progress-count">
                    <strong>{progress.pct}%</strong>
                    <span className="sep">·</span>
                    {progress.done}/{progress.total} {t.readyShort}
                  </span>
                </div>
              )}
              <div className="dlg-progress-track">
                <div
                  className={`dlg-progress-fill ${progress.pct === 100 ? "done" : ""}`}
                  style={{ width: `${progress.pct}%` }}
                />
              </div>
              {/* The bar only. The full checklist used to sit here too, and above
                  a conversation it read as clutter — seven pills of things not
                  done yet, in front of someone who has only just started. The
                  list is still in the application panel, where it is one tap away
                  and has room to be read. */}
            </div>
          ) : null}
          <RailContext.Provider value={{ title: journeyTitle, step: journeySteps?.currentIndex, steps: journeySteps?.steps.length }}>
          <div className="dlg-messages" ref={scrollRef}>
            {/* The day, above the thread, as the template sets it. */}
            <div className="dlg-day">{t.today}</div>
            <div className="dlg-msg assistant">
              {/* Greeting gets onSelect so a ```buttons service list in it is
                  tappable (feedback FB-1434: structured options, not prose). */}
              <div className="dlg-bubble" dir="auto"><Markdown text={tr(agent.greeting, locale)} onSelect={handleCardSelect} locale={locale} stackChoices={agent.stackedChoices} chosen={messages[0]?.role === "user" ? messages[0].content : undefined} /></div>
            </div>
            {/* A master agent's greeting is the front door, not a service: the
                ready prompts belong to a service (NXN's "Renew in two steps"),
                so they wait until it is opened and sit under its opening. */}
            {messages.length === 0 && (masterSlug ? (front.readyPrompts?.length ?? 0) > 0 : (agent.readyPrompts?.length ?? 0) > 0) ? readyBlock : null}
            {messages.length === 0 && starters.length > 0 && !greetingHasButtons ? (
              <div className="dlg-starters">
                <span className="dlg-starters-label">{t.askAnything}</span>
                <div className="dlg-starters-grid">
                  {starters.map((s, si) => (
                    <button
                      key={s.key}
                      className="dlg-starter"
                      style={{ ["--i" as string]: si }}
                      onClick={() => void send(s.label)}
                      disabled={streaming}
                    >
                      <span>{s.label}</span>
                      <ArrowRight size={14} weight="bold" />
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {messages.map((m, i) => (
              <div key={i} className={`dlg-msg ${m.role}`}>
                {/* EACH BUBBLE DECIDES ITS OWN DIRECTION.
                    The panel is right-to-left for an Arabic session, and an
                    English sentence rendered inside it has its trailing
                    punctuation pushed to the front: "Which bundle suits your
                    company?" appeared as "?Which bundle suits your company".
                    That is the bidirectional algorithm doing exactly what it is
                    told — the paragraph direction was RTL and the sentence was
                    not. It happens whenever the conversation changes language
                    mid-flow, because the replies already on screen do not.
                    dir="auto" lets each message be read in the direction of the
                    language it is actually written in. */}
                <div className="dlg-bubble" dir="auto">
                  {messageTime(m.at, locale) ? (
                    <time className="dlg-msg-time" dateTime={m.at ?? undefined}>{messageTime(m.at, locale)}</time>
                  ) : null}
                  {m.content ? (
                    m.role === "assistant" ? (
                      <VoiceIntentContext.Provider value={i === messages.length - 1 ? voiceCtx : null}>
                        <TypewriterMarkdown text={displayContent(i, m)} animate={streaming && i === messages.length - 1} onSelect={handleCardSelect} uploadCtx={{ ...uploadCtx, ownerIndex: uploadOwner, messageIndex: i }} locale={locale} stackChoices={agent.stackedChoices} chosen={messages[i + 1]?.role === "user" ? messages[i + 1]!.content : undefined} />
                      </VoiceIntentContext.Provider>
                    ) : (
                      displayContent(i, m)
                    )
                  ) : null}
                  {streaming && i === messages.length - 1
                    ? toolStatus || (quiet && m.content) ? (
                        // Shows during a silent tool round — as a standalone line on an
                        // empty bubble, or a trailing line under an in-progress reply.
                        // Also shows when a reply has simply stopped arriving: the model
                        // recording a field is a silent stretch too, and a finished-
                        // looking message that is not finished reads as a hang.
                        <span className={`dlg-tool-status${m.content ? " trailing" : ""}`}>
                          <span className="dlg-tool-spinner" />
                          {toolStatus ?? WORKING(locale === "ar")}
                        </span>
                      ) : !m.content ? (
                        <span className="dlg-typing">
                          <Spinner size={18} weight="bold" />
                          {t.thinking}
                        </span>
                      ) : null
                    : null}
                  {m.payment ? (
                    <PaymentCard
                      payment={m.payment}
                      conversationId={convId.current}
                      strings={t}
                      locale={locale}
                      onPaid={onPaymentPaid}
                    />
                  ) : null}
                  {/* Say what these are.

                      They rendered as bare chips — "NXN Services Guide §7" with
                      nothing around it — and read as internal references leaking
                      into the chat, which is exactly how they were reported. The
                      label existed in the strings all along and was never used. */}
                  {m.citations?.length && agent.showSources !== false ? (
                    <div className="dlg-sources">
                      <span className="dlg-sources-label">{t.sources}</span>
                      {m.citations.map((s, k) => (
                        <span className="dlg-source" key={k} title={t.sources}>
                          {s}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
            {masterSlug && !streaming && messages[messages.length - 1]?.opening && (agent.readyPrompts?.length ?? 0) > 0 ? readyBlock : null}
          </div>
          </RailContext.Provider>

          {newBuild ? (
            <div className="dlg-auth-banner is-info">
              <button className="dlg-chip" onClick={() => window.location.reload()}>
                {t.refresh}
              </button>
            </div>
          ) : staleSince && !streaming ? (
            <div className="dlg-auth-banner is-info">
              <span>{t.staleChat(new Date(staleSince).toLocaleDateString(locale === "ar" ? "ar-AE" : "en-GB", { day: "numeric", month: "short" }))}</span>
              <button className="dlg-chip" onClick={() => { staleAnswered.current = staleSince; setStaleSince(null); resetChat(); }}>
                {t.reset}
              </button>
              <button className="dlg-chip" onClick={() => { staleAnswered.current = staleSince; setStaleSince(null); }}>
                {t.staleContinue}
              </button>
            </div>
          ) : null}

          {authReason ? (
            <div className="dlg-auth-banner">
              <Warning size={18} weight="fill" />
              <span>{authReason}</span>
              <button className="dlg-chip" onClick={signIn}>
                {t.signIn}
              </button>
            </div>
          ) : authInfo ? (
            // Not a warning and not a dead end: no icon, no button, nothing to
            // act on. It is the tap being acknowledged while the app is asked.
            <div className="dlg-auth-banner is-info">
              <span>{authInfo}</span>
            </div>
          ) : null}

          <div className="dlg-input-wrap">
            {/* Invisible for the ordinary visitor (appearance: interaction-only).
                It sits in the flow rather than being hidden so that, on the rare
                turn Cloudflare wants a checkbox, there is somewhere to tick it. */}
            {agent.turnstileSiteKey ? <div className="dlg-turnstile" ref={turnstile.mount} /> : null}
            {voice.active ? (
              <div className={`dlg-voice-bar${voice.error ? " is-error" : voice.speaking ? " is-speaking" : voice.listening ? " is-listening" : ""}`}>
                <span className="dlg-voice-bar-dot" />
                <span>{voice.error ? voice.error : voice.connecting ? t.voiceConnecting : voice.speaking ? t.voiceSpeaking : voice.listening ? voice.hint || t.voiceListening : voice.parked ? t.voiceTapToTalk : t.voiceOn}</span>
                {/* A way to interrupt that does not depend on the microphone
                    hearing them over the assistant: one tap, the voice stops
                    and the mic opens. The automatic barge-in (useVoiceChat)
                    runs on desktop only, and only on words it is sure of. */}
                {/* One request per tap (9 Dec 2026): after a request the mic waits
                    for this, or for the mic button, before it records again. */}
                {voice.speaking || (voice.parked && !voice.listening) ? (
                  <button type="button" className="dlg-voice-bar-stop" onClick={voice.talk}>{t.voiceInterrupt}</button>
                ) : null}
                <button type="button" className="dlg-voice-bar-stop" onClick={voice.toggle}>{t.voiceStop}</button>
              </div>
            ) : null}
            <div className="dlg-input">
              {/* The reference composer begins with a plus. Here it opens the
                  application — the one thing a customer mid-journey reaches
                  for — and is not shown before there is one. */}
              {hasCase ? (
                <button type="button" className="dlg-plus" onClick={() => setMobileCaseOpen(true)} aria-label={t.openCase} title={t.openCase}>
                  <Plus size={20} weight="bold" />
                </button>
              ) : null}
              <textarea
                ref={composerRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
                placeholder={t.placeholder}
                rows={1}
              />
              {voiceReady && voice.supported ? (
                <button
                  type="button"
                  className={`dlg-mic${voice.active ? " is-on" : ""}${voice.listening ? " is-listening" : ""}${voice.speaking ? " is-speaking" : ""}`}
                  onClick={voice.talk}
                  aria-label={voice.active && !voice.parked ? t.voiceStop : t.voiceStart}
                  title={voice.active && !voice.parked ? t.voiceOn : t.voiceStart}
                >
                  <Orb size={36} />
                </button>
              ) : null}
              {streaming ? (
                // While the agent is replying, the send control becomes a stop
                // control — same spot — so the customer can halt it mid-reply.
                <button className="dlg-send is-stop" onClick={stopStreaming} aria-label={t.stop} title={t.stop}>
                  <Stop size={17} weight="fill" />
                </button>
              ) : (
                <button className="dlg-send" onClick={() => void send()} disabled={!input.trim()} aria-label={t.send}>
                  <PaperPlaneRight size={18} weight="fill" />
                </button>
              )}
            </div>
          </div>
        </section>

        {/* RIGHT: realtime case builder */}
        <aside className="dlg-case">
          <div className="dlg-case-inner">
            {/* THE CUSTOMER'S BOXES, ABOVE THE APPLICATION (FB-1792).
                An account with forty-six of them was printing forty-six rows
                into the conversation — box, bundle, expiry, status — above a
                panel that said "Nothing to assemble yet". Emirates Post asked
                for them here and the COUNT in the chat.
                It sits above the case builder because that is where they asked
                for it, and because it is the thing a signed-in customer with
                boxes is most likely to want to look at. */}
            {accountBoxes.length ? (
              <section className="dlg-boxes">
                <div className="dlg-boxes-head">
                  <h2>{t.yourBoxes}</h2>
                  <span className="dlg-boxes-count">{accountBoxes.length}</span>
                </div>
                <ul className="dlg-boxes-list">
                  {accountBoxes.map((b) => (
                    <li key={`${b.box}-${b.emirate}`} className={b.status === "Expired" ? "is-expired" : ""}>
                      <span className="dlg-box-no">
                        {b.box}
                        {b.emirate ? <em>{b.emirate}</em> : null}
                      </span>
                      <span className="dlg-box-meta">
                        {b.bundle ? <span>{b.bundle}</span> : null}
                        {/* The expiry is the one fact worth showing for a box
                            that is fine, and the whole story for one that is
                            not. */}
                        {b.expiry ? <span className="dlg-box-expiry">{b.expiry}</span> : null}
                        {b.status ? <span className="dlg-box-status">{b.status}</span> : null}
                      </span>
                      {/* ONE TAP TO RENEW (2026-10-08): the box is named, so the
                          conversation opens on renewing it — the term is the
                          only question left. The message is the customer's own,
                          in their language, not a shortcut the panel took. */}
                      <button
                        type="button"
                        className="dlg-box-renew"
                        disabled={streaming}
                        onClick={() => {
                          setMobileCaseOpen(false);
                          void send(renewalOpener({ box: b.box, emirate: b.emirate }, locale));
                        }}
                      >
                        {t.renewBox}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <div className="dlg-case-head">
              <button className="dlg-back-chat" onClick={() => setMobileCaseOpen(false)} aria-label={t.backToChat}>
                <CaretLeft size={14} weight="bold" /> {t.backToChat}
              </button>
              <div className="dlg-case-head-main">
                <span className="dlg-case-head-icon">
                  <FileText size={16} weight={iconWeight} />
                </span>
                <div className="dlg-case-head-text">
                  <h2>{t.case}</h2>
                  <span className="dlg-case-sub">{t.caseSub}</span>
                </div>
              </div>
              {caseState && hasCase ? <span className={`dlg-status ${caseState.status}`}>{t.caseStatus[caseState.status] ?? caseState.status}</span> : null}
            </div>

            {!hasCase ? (
              <div className="dlg-empty">
                <span className="dlg-empty-icon">
                  <FileText size={26} weight={iconWeight} />
                </span>
                <h4>{t.emptyTitle}</h4>
                <p>{t.emptyBody}</p>
              </div>
            ) : (
              <>
                {caseState!.reference ? (
                  <div className="dlg-reference">
                    <CheckCircle size={20} weight="fill" color={MIRA.success} />
                    <span className="ref-label">{t.reference}</span>
                    {/* The number the customer can quote, when it is not the
                        same string the system of record is keyed by. EPGL's
                        submit answers with a Salesforce record id; the panel
                        showed a11FW000X3ht67kYIA where the customer needed
                        LR-37319. */}
                    <strong>{caseState!.referenceLabel ?? caseState!.reference}</strong>
                    {/* The receipt has always been generated and never offered.
                        A customer who has just paid wants it now, not after
                        asking for it. Opens in a tab so it can be printed or
                        saved — a download attribute is inert inside an iframe. */}
                    {caseState!.payment.status === "paid" && convId.current ? (
                      <a
                        className="dlg-receipt-link"
                        href={`/api/receipt/${encodeURIComponent(caseState!.payment.reference ?? caseState!.reference!)}?c=${encodeURIComponent(convId.current)}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t.receipt}
                      </a>
                    ) : null}
                  </div>
                ) : null}

                {/* The readiness bar in the panel, which is where it lived until
                    Emirates Post asked for theirs above the chat. Restored for
                    every agent that did not ask for the move. */}
                {progress && agent.progressPlacement !== "top" ? (
                  <div className="dlg-progress">
                    <div className="dlg-progress-row">
                      <span>{progress.pct === 100 ? t.ready : t.missing}</span>
                      <span>
                        <strong>{progress.done}</strong> / {progress.total} {t.readyShort}
                      </span>
                    </div>
                    <div className="dlg-progress-track">
                      <div
                        className={`dlg-progress-fill ${progress.pct === 100 ? "done" : ""}`}
                        style={{ width: `${progress.pct}%` }}
                      />
                    </div>
                    {/* The bar alone here. The requirements themselves read as a
                        wall of pills directly beneath it — eighteen of them on an
                        EPGL licence — and pushed the details the customer came to
                        check off the screen. The list now sits under DETAILS. */}
                  </div>
                ) : null}

                {dataEntries.length ? (
                  <div className="dlg-card">
                    <h3>
                      <TextAlignLeft size={15} weight="bold" /> {t.details}
                    </h3>
                    {dataEntries.map(([k, v]) => (
                      <div className="dlg-field" key={k}>
                        <span className="dlg-field-label">{fieldLabel(k)}</span>
                        {editKey === k ? (
                          <span className="dlg-field-edit">
                            <input
                              value={editVal}
                              onChange={(e) => setEditVal(e.target.value)}
                              onKeyDown={(e) => { if (e.key === "Enter") void saveEdit(); if (e.key === "Escape") setEditKey(null); }}
                              disabled={editBusy}
                              autoFocus
                            />
                            <button type="button" className="dlg-field-editbtn ok" onClick={() => void saveEdit()} disabled={editBusy} aria-label="Save">
                              <Check size={13} weight="bold" />
                            </button>
                            <button type="button" className="dlg-field-editbtn" onClick={() => setEditKey(null)} disabled={editBusy} aria-label="Cancel">
                              <X size={13} weight="bold" />
                            </button>
                          </span>
                        ) : (
                          // dir="auto" per VALUE, not per panel. EPGL, 11 September:
                          // "any data available in Arabic should also be extracted
                          // and displayed correctly". An Arabic company name inside
                          // an English session inherited the panel's ltr, which puts
                          // «ش.ذ.م.م» and any bracket or comma on the wrong end of
                          // the string -- the name is right and reads as gibberish.
                          // The reverse happens to a Latin trade licence number in
                          // an Arabic session. Each value is now laid out by its own
                          // script.
                          <span className="dlg-field-value" dir="auto">
                            {maskForDisplay(k, fieldValue(k, v))}
                            {editableKeys.has(k) ? (
                              // Pencil correction for extracted values (FB-1325).
                              <button
                                type="button"
                                className="dlg-field-pencil"
                                // The unmasked value: a customer who retyped
                                // what the panel showed them would save the mask.
                                onClick={() => { setEditKey(k); setEditVal(displayValue(v)); }}
                                aria-label={`Edit ${fieldLabel(k)}`}
                                title={locale === "ar" ? "تعديل" : "Edit"}
                              >
                                <PencilSimple size={13} weight="bold" />
                              </button>
                            ) : null}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* WHAT WAS DONE IN THEIR NAME. The conversation above is the
                    live account; this is the one you go back to a week later,
                    with the consent beside each action and the reference it
                    produced. Closed by default — it is a record, not a step. */}
                {caseState && agent.showActivityLog ? (
                  <div className="dlg-card">
                    <h3>
                      <ListChecks size={15} weight="bold" /> {t.activity}
                    </h3>
                    {!activityOpen ? (
                      <button type="button" className="dlg-activity-open" onClick={() => setActivityOpen(true)}>
                        {t.activityLoad}
                      </button>
                    ) : activityBusy && !activity ? (
                      <div className="dlg-activity-empty">…</div>
                    ) : !activity?.length ? (
                      <div className="dlg-activity-empty">{t.activityEmpty}</div>
                    ) : (
                      <ol className="dlg-activity">
                        {activity.map((a, i) => (
                          <li key={i} className={a.result === "ok" ? "ok" : a.result === "refused" ? "refused" : "failed"}>
                            <span className="dlg-activity-when">
                              {new Date(a.at).toLocaleString(locale === "ar" ? "ar-AE" : "en-GB", {
                                day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
                              })}
                            </span>
                            <span className="dlg-activity-what" dir="auto">{a.action}</span>
                            <span className="dlg-activity-meta" dir="auto">
                              {a.requestedBy} → {a.executedBy} · {t.activityConsent}: {a.consent}
                              {a.reference ? ` · ${a.reference}` : ""}
                            </span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                ) : null}

                {/* What is actually LEFT (FB-1437), under the details rather than
                    above them, and one per line rather than wrapped into pills:
                    at eighteen requirements the wrapped version was a block of
                    text nobody read, and the order it implies — do this, then
                    this — was lost to whatever fitted on each row. Completed
                    items stay, ticked. */}
                {checklist.length ? (
                  <div className="dlg-card">
                    <h3>
                      <ListChecks size={15} weight="bold" /> {t.requirements}
                    </h3>
                    <ul className="dlg-checklist">
                      {checklist.map((m) => (
                        <li className={m.done ? "done" : "todo"} key={`${m.kind}:${m.key}`}>
                          {m.done ? <CheckCircle size={14} weight="fill" /> : <Circle size={14} weight={iconWeight} />}
                          <span>{fieldLabel(m.key)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {docSlots.length && !agent.documentsInChat ? (
                  <div className="dlg-card">
                    <h3>
                      <FileText size={15} weight="bold" /> {t.documents}
                    </h3>
                    {agent.documentsDisclaimer ? (
                      <div className="dlg-doc-disclaimer">
                        <Info size={15} weight="fill" />
                        <span>{tr(agent.documentsDisclaimer, locale)}</span>
                      </div>
                    ) : null}
                    {docSlots.map((d) => {
                      const uploaded = d.status === "uploaded" || d.status === "accepted";
                      const busy = uploadingKeys.has(d.key);
                      return (
                        <div className="dlg-docslot" key={d.key}>
                          <div className="dlg-docslot-head">
                            <span className="dlg-docslot-name">
                              {tr(d.label, locale)}
                              {d.requirement === "optional" ? <em> ({t.optional})</em> : null}
                            </span>
                            <span className={`dlg-doc-status ${d.status}`}>
                              {uploaded ? <CheckCircle size={12} weight="fill" /> : null}
                              {t.docStatus[d.status] ?? d.status}
                            </span>
                          </div>
                          {uploaded ? (
                            <div className="dlg-docslot-meta">
                              <span className="fname">{d.fileName}</span>
                              <label className={`dlg-upload ghost ${busy ? "busy" : ""}`}>
                                {busy ? t.uploading : t.replace}
                                <input
                                  type="file"
                                  hidden
                                  accept={d.acceptedFormats.map((f) => "." + f).join(",")}
                                  onClick={(e) => { (e.currentTarget as HTMLInputElement).value = ""; }} onChange={(e) => e.target.files?.[0] && uploadDoc(d.key, e.target.files[0])}
                                />
                              </label>
                            </div>
                          ) : (
                            <div className="dlg-docslot-meta">
                              <span className="hint">
                                {d.acceptedFormats.join(", ").toUpperCase()} · {t.upTo} {d.maxSizeMb}MB
                              </span>
                              <div className="dlg-upload-group">
                                {/* Camera capture — only visible on touch devices (FB-6, mobile). */}
                                <label className="dlg-upload cam" title={t.takePhoto} aria-label={t.takePhoto}>
                                  <Camera size={14} weight="bold" />
                                  <input
                                    type="file"
                                    hidden
                                    disabled={busy}
                                    accept="image/*"
                                    capture="environment"
                                    onClick={(e) => { (e.currentTarget as HTMLInputElement).value = ""; }} onChange={(e) => e.target.files?.[0] && uploadDoc(d.key, e.target.files[0])}
                                  />
                                </label>
                                {/* Upload from phone via QR — only on desktop (FB-6, web). */}
                                <button
                                  type="button"
                                  className="dlg-upload-phone"
                                  onClick={openQrHandoff}
                                  title={t.fromPhone}
                                >
                                  <DeviceMobile size={14} weight="bold" /> {t.fromPhone}
                                </button>
                                <label className={`dlg-upload ${busy ? "busy" : ""}`}>
                                  {busy ? (
                                    <>
                                      <ArrowClockwise size={14} weight="bold" className="spin" /> {t.uploading}
                                    </>
                                  ) : (
                                    <>
                                      <UploadSimple size={14} weight="bold" /> {t.upload}
                                    </>
                                  )}
                                  <input
                                    type="file"
                                    hidden
                                    disabled={busy}
                                    accept={d.acceptedFormats.map((f) => "." + f).join(",")}
                                    onClick={(e) => { (e.currentTarget as HTMLInputElement).value = ""; }} onChange={(e) => e.target.files?.[0] && uploadDoc(d.key, e.target.files[0])}
                                  />
                                </label>
                              </div>
                            </div>
                          )}
                          {d.status === "rejected" && d.rejectionReason ? (
                            <div className="dlg-docslot-error">
                              <Warning size={13} weight="fill" /> {d.rejectionReason}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}

              </>
            )}
          </div>
        </aside>
      </div>
      {qrUrl ? <QrModal url={qrUrl} strings={t} onClose={() => setQrUrl(null)} /> : null}
    </div>
  );
}
