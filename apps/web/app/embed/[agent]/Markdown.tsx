import React from "react";
import { UploadSimple, Camera, DeviceMobile, CheckCircle, ArrowClockwise, FileText, Warning, LockSimple, CaretDown, MagnifyingGlass } from "@phosphor-icons/react";
import { tr, type LocalizedString, type Locale } from "@dialog/config";
import { ChatMap } from "./ChatMap";
import { toEmirateCode } from "@/lib/emirates";
import { ChatLocate } from "./ChatLocate";
import { toggleHits, itemFor, pickConfirm, PROCEED } from "@/lib/voiceToggles";
import { openExternal, onNativeEvent, isNative, type ExternalWindow } from "./nativeBridge";

/**
 * Context the chat needs to render an inline upload widget (feedback: keep the
 * upload in the conversation, one document at a time). Built in Experience and
 * threaded into assistant-message markdown; a ```upload block names the doc key.
 */
export interface UploadDocMeta {
  label: LocalizedString;
  requirement: "mandatory" | "conditional" | "optional";
  acceptedFormats: string[];
  maxSizeMb: number;
}
export interface UploadCtx {
  locale: Locale;
  docs: Record<string, UploadDocMeta>;
  statuses: Record<string, { status: string; fileName?: string; rejectionReason?: string }>;
  // Every upload currently in flight — overlapping uploads each show their
  // own spinner instead of one clobbering the other.
  uploadingKeys: Set<string>;
  // Active journey's documents still awaiting an upload (condition satisfied) —
  // the safety net when an ```upload block names no resolvable key: rather than
  // rendering NOTHING (feedback FB-1425: "AI says upload slots appeared but no
  // upload fields display"), the pending documents' widgets render instead.
  pendingDocs?: string[];
  // Cap on upload controls rendered per assistant message (FB-1565). Undefined
  // = no cap, for agents that pair blocks deliberately (EID front + back).
  maxUploads?: number;
  /**
   * Which message currently owns each document's outcome, and which message is
   * being rendered. An upload block in an older message shows the control
   * without the verdict — see ChatUpload. Both absent means one message, which
   * is how the non-streaming callers use this.
   */
  ownerIndex?: Record<string, number>;
  messageIndex?: number;
  onUpload: (key: string, file: File) => void;
  /** "Upload all at once" (lib/batchUpload): many files, each placed by the server. */
  onBatch?: (files: File[]) => void;
  batch?: BatchFile[];
  onQr: () => void;
  strings: {
    upload: string; uploading: string; replace: string; optional: string;
    upTo: string; takePhoto: string; fromPhone: string; uploaded: string;
  };
}

export interface BatchFile {
  name: string;
  status: "uploading" | "placed" | "unplaced" | "refused";
  /** The slot it went to, when it went to one. */
  key?: string;
}

/**
 * "Upload all at once": one control, many files (6 November 2026).
 *
 * The files are sent one request each, and each comes back with the slot it was
 * placed in — or none — so every file shows where it went as it lands. The
 * agent speaks once, when the whole batch is in (Experience.uploadBatch).
 */
function BatchUpload({ ctx }: { ctx: UploadCtx }) {
  const ar = ctx.locale === "ar";
  const files = ctx.batch ?? [];
  const busy = files.some((f) => f.status === "uploading");
  const label = (f: BatchFile) => {
    if (f.status === "uploading") return ar ? "جارٍ القراءة…" : "Reading…";
    if (f.status === "unplaced") return ar ? "لم يتم التعرف عليه" : "Not recognised";
    const name = f.key && ctx.docs[f.key] ? tr(ctx.docs[f.key]!.label, ctx.locale) : "";
    if (f.status === "refused") return ar ? `${name} — لم يُقبل` : `${name} — not accepted`;
    return name;
  };
  return (
    <div className={`dlg-chat-upload dlg-batch-upload${files.length && !busy ? " is-done" : ""}`}>
      <div className="dlg-chat-upload-head">
        <FileText size={15} weight="regular" />
        <span className="dlg-chat-upload-name">{ar ? "ارفع جميع مستنداتك" : "Upload all your documents"}</span>
      </div>
      {files.length ? (
        <ul className="dlg-batch-list" style={{ listStyle: "none", margin: "6px 0", padding: 0, fontSize: 13 }}>
          {files.map((f, i) => (
            <li key={i} style={{ display: "flex", gap: 8, alignItems: "center", padding: "3px 0" }}>
              {f.status === "uploading" ? (
                <ArrowClockwise size={13} weight="bold" className="spin" />
              ) : f.status === "placed" ? (
                <CheckCircle size={13} weight="fill" />
              ) : (
                <Warning size={13} weight="fill" />
              )}
              <span className="fname" style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.name}</span>
              <span style={{ opacity: 0.75, whiteSpace: "nowrap" }}>{label(f)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="dlg-chat-upload-actions">
        <button type="button" className="dlg-upload-phone" onClick={ctx.onQr} title={ctx.strings.fromPhone}>
          <DeviceMobile size={14} weight="bold" /> {ctx.strings.fromPhone}
        </button>
        <label className={`dlg-upload ${busy ? "busy" : ""}`}>
          {busy ? (
            <>
              <ArrowClockwise size={14} weight="bold" className="spin" /> {ctx.strings.uploading}
            </>
          ) : (
            <>
              <UploadSimple size={14} weight="bold" /> {ar ? (files.length ? "إضافة ملفات" : "اختر الملفات") : files.length ? "Add more files" : "Choose files"}
            </>
          )}
          <input
            type="file"
            hidden
            multiple
            disabled={busy || !ctx.onBatch}
            accept=".pdf,.png,.jpg,.jpeg"
            onClick={resetFileInput}
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []);
              if (picked.length && ctx.onBatch) ctx.onBatch(picked);
            }}
          />
        </label>
      </div>
      <div className="dlg-chat-upload-hint">
        {ar ? "يمكنك اختيار عدة ملفات معاً · PDF أو صور" : "Select several files together · PDF or photos"} · {ctx.strings.upTo} 10MB
      </div>
    </div>
  );
}

/**
 * Resolve the document keys an ```upload block refers to. Tolerant by design
 * (FB-1425 — a mis-emitted block must not silently render nothing):
 *  - accepts any number of `key: <docKey>` lines (front + back in one block);
 *  - accepts `- <docKey>` bullets and bare `<docKey>` lines;
 *  - strips backticks/quotes and fuzzy-matches unknown keys against the known
 *    document keys (case/punctuation-insensitive);
 *  - if nothing resolves, falls back to the journey's still-pending documents.
 */
export function resolveUploadKeys(body: string[], ctx: UploadCtx): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const known = new Map(Object.keys(ctx.docs).map((k) => [norm(k), k]));
  const out: string[] = [];
  for (const raw of body) {
    const line = raw.replace(/^\s*(?:key\s*:|-)\s*/i, "").replace(/[`'"]/g, "").trim();
    if (!line || /\s.{24,}/.test(line)) continue; // skip prose lines
    const hit = known.get(norm(line));
    if (hit && !out.includes(hit)) out.push(hit);
  }
  /**
   * THE FALLBACK GUESSES, SO IT MUST GUESS WELL.
   *
   * It exists because a mis-emitted block used to render nothing at all
   * (FB-1425). On 15 September it rendered the wrong thing instead, which is
   * worse: a message asking for Partner 2's Emirates ID, with three buttons to
   * answer it, and beneath them an upload control for the Memorandum of
   * Association marked "(optional)". The text and the box disagreed, and the box
   * is the part people press.
   *
   * So: only MANDATORY outstanding documents, and only ONE of them. An optional
   * document is never what an unresolved block was reaching for -- nothing is
   * urgently asking for it -- and offering two guesses doubles the chance that
   * one of them contradicts the sentence above it.
   */
  /**
   * A BLOCK THAT NAMES TWO DOCUMENTS IS ABOUT THE ONE THAT IS REQUIRED.
   *
   * Several keys in one block is a real pattern — an Emirates ID's front and
   * back belong together. Two DIFFERENT documents do not, and EPGL's new-licence
   * flow was pairing the optional MOA into every block it emitted:
   *
   *   [key: moa / key: partner_1_emirates_id]
   *   [key: moa / key: partner_2_emirates_id]
   *   [key: moa / key: partner_3_emirates_id]
   *
   * EPGL cap the controls at one per message, so the FIRST rendered — the MOA —
   * and the Emirates ID the message was actually asking for never appeared. The
   * customer was shown the same optional box at every step of a flow that had
   * moved on three partners ago.
   *
   * So when a block names something still REQUIRED and something optional, the
   * optional one goes: the message is about the requirement, and the offer can
   * be made again when it is the only thing left. A block naming only optional
   * documents is untouched — that IS the offer.
   */
  if (out.length > 1) {
    const required = out.filter((k) => {
      const st = ctx.statuses[k]?.status;
      if (st === "uploaded" || st === "accepted") return false;
      return ctx.docs[k]?.requirement === "mandatory";
    });
    if (required.length) return required;
  }

  if (!out.length && ctx.pendingDocs?.length) {
    const required = ctx.pendingDocs.find((k) => ctx.docs[k]?.requirement === "mandatory");
    if (required) out.push(required);
  }
  return out;
}

/**
 * Clear the input before the picker opens.
 *
 * A file input fires `change` only when the selection CHANGES. Replace a
 * document with the same file -- which is exactly what someone does after being
 * told the wrong one went into a slot, or when a first attempt seemed not to
 * register -- and the picker opens, they choose the file, and nothing happens at
 * all. The button looks broken because from the outside it is.
 */
function resetFileInput(e: React.MouseEvent<HTMLInputElement>) {
  (e.currentTarget as HTMLInputElement).value = "";
}

/** Inline, in-conversation upload control for a single document (by key). */
function ChatUpload({ dkey, ctx }: { dkey: string; ctx: UploadCtx }) {
  const doc = ctx.docs[dkey];
  if (!doc) return null;
  /**
   * THE OUTCOME BELONGS TO THE CARD THAT ASKED FOR IT.
   *
   * EPGL widget, 21 September: "the same rejection error message is displayed
   * twice in a row". It was not said twice — it was RENDERED twice. Every
   * upload block for a document key reads one shared status map, so a card in
   * a message written before the file arrived showed the rejection that
   * happened after it, directly above the message that reports the same thing.
   *
   * A control in a superseded turn is history: the verdict is shown once, on
   * the card that is current.
   */
  const owns = ctx.ownerIndex === undefined || ctx.messageIndex === undefined
    ? true
    : (ctx.ownerIndex[dkey] ?? ctx.messageIndex) === ctx.messageIndex;
  const st = owns ? ctx.statuses[dkey] : undefined;
  const uploaded = st?.status === "uploaded" || st?.status === "accepted";
  const busy = ctx.uploadingKeys.has(dkey);
  const accept = doc.acceptedFormats.map((f) => "." + f).join(",");
  const t = ctx.strings;
  /**
   * ...BUT ONE LIVE CONTROL PER DOCUMENT (23 Dec 2026). A tester saw two
   * "Agent Emirates ID (back)" cards on screen, each with its own Upload button,
   * one in the message that asked for both sides and one in "Front received, now
   * please upload the back". A superseded card now keeps only its name; the
   * buttons live on the newest card for that document.
   */
  if (!owns) {
    return (
      <div className="dlg-chat-upload is-superseded">
        <div className="dlg-chat-upload-head">
          <FileText size={15} weight="regular" />
          <span className="dlg-chat-upload-name">{tr(doc.label, ctx.locale)}</span>
        </div>
      </div>
    );
  }
  return (
    <div className={`dlg-chat-upload${uploaded ? " is-done" : ""}`}>
      <div className="dlg-chat-upload-head">
        <FileText size={15} weight="regular" />
        <span className="dlg-chat-upload-name">
          {tr(doc.label, ctx.locale)}
          {doc.requirement === "optional" ? <em> ({t.optional})</em> : null}
        </span>
        {uploaded ? (
          <span className="dlg-chat-upload-status">
            <CheckCircle size={13} weight="fill" /> {t.uploaded}
          </span>
        ) : null}
      </div>
      {uploaded ? (
        <div className="dlg-chat-upload-file">
          <span className="fname">{st?.fileName}</span>
          {/* Replace showed no sign of working. The label never changed, so a
              replacement that took several seconds to read looked identical to a
              dead button -- and people clicked it again, which is why it read as
              broken even on the runs where it worked. */}
          <label className={`dlg-upload ghost ${busy ? "busy" : ""}`}>
            {busy ? (
              <>
                <ArrowClockwise size={13} weight="bold" className="spin" /> {t.uploading}
              </>
            ) : (
              t.replace
            )}
            <input type="file" hidden disabled={busy} accept={accept} onClick={resetFileInput} onChange={(e) => e.target.files?.[0] && ctx.onUpload(dkey, e.target.files[0])} />
          </label>
        </div>
      ) : (
        <div className="dlg-chat-upload-actions">
          <label className="dlg-upload cam" title={t.takePhoto} aria-label={t.takePhoto}>
            <Camera size={14} weight="bold" />
            <input type="file" hidden disabled={busy} accept="image/*" capture="environment" onClick={resetFileInput} onChange={(e) => e.target.files?.[0] && ctx.onUpload(dkey, e.target.files[0])} />
          </label>
          <button type="button" className="dlg-upload-phone" onClick={ctx.onQr} title={t.fromPhone}>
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
            <input type="file" hidden disabled={busy} accept={accept} onClick={resetFileInput} onChange={(e) => e.target.files?.[0] && ctx.onUpload(dkey, e.target.files[0])} />
          </label>
        </div>
      )}
      {st?.status === "rejected" && st?.rejectionReason ? (
        <div className="dlg-docslot-error">
          <Warning size={13} weight="fill" /> {st.rejectionReason}
        </div>
      ) : (
        <div className="dlg-chat-upload-hint">
          {doc.acceptedFormats.join(", ").toUpperCase()} · {t.upTo} {doc.maxSizeMb}MB
        </div>
      )}
    </div>
  );
}

/**
 * Inline action buttons (a ```buttons block). Tapping sends the label as the reply.
 *
 * A TWO-OPTION CHOICE READS AS ONE THING, NOT AS PROSE WITH CHIPS UNDER IT
 * (FB-1795). "Give the opposite option correct placement, right after the rent
 * request. Show both messages as one."
 *
 * Side by side, the confirmation and its alternative are two objects floating
 * below a sentence: the eye reads the question, then hunts left and right for
 * what to do about it. Stacked and full width they read in the order they are
 * meant to — do this, or else do that — and the alternative sits directly under
 * the thing it is an alternative to, which is what "right after the rent
 * request" asks for.
 *
 * Only TWO. Three or more are a set of choices, and a set of choices is what
 * chips are for; stacking six of them makes a menu out of a question. And only
 * where the agent asks for it, because this renderer is shared.
 */
/**
 * Is the second option a way OUT rather than a second thing to do?
 *
 * This is what separates a confirmation from a menu, and the difference was
 * costing us: FB-1795 asked for a confirmation and its alternative to read as
 * one block, and the rule I wrote stacked EVERY two-option prompt. "Rent a new
 * personal PO Box / Ask a question about services" is not a confirmation — it
 * is two things a customer might want — and full width it reads as a wall.
 *
 * A confirmation's second option declines. "No, I meant something else", "No,
 * skip", "Not now", "Cancel". A menu's does not. Matched on the decline rather
 * than on the question, because the question is prose and the options are not.
 */
// `\b` is ASCII-only in JavaScript, so it never fires between an Arabic letter
// and a comma — "لا، شكراً" slipped straight past. The Arabic alternatives use a
// unicode-aware boundary instead.
const DECLINES =
  /^\s*(no\b|not now|nope|cancel|don'?t|do not|skip|maybe later|nothing|neither|لا(?!\p{L})|ليس الآن|إلغاء|الغاء|تخطي|لاحقا)/iu;

function ChatButtons({ labels, onSelect, stacked, chosen }: { labels: string[]; onSelect: (text: string) => void; stacked?: boolean; chosen?: string }) {
  if (!labels.length) return null;
  const asPair = Boolean(stacked) && labels.length === 2 && DECLINES.test(labels[1] ?? "");
  // MIRA 2.0: the row the customer chose stays slate with a check, the others
  // fade — the reference's rows after a choice. `chosen` is what they said next.
  const norm = (s: string) => s.trim().toLowerCase();
  const picked = chosen ? labels.findIndex((l) => norm(l) === norm(chosen)) : -1;
  /**
   * A LIST OF EQUALS HAS NO RECOMMENDED ANSWER.
   *
   * "Don't have Abu Dhabi a different colour on the emirate selection, all
   * should be the same." Quite right: the first option was painted as the
   * primary action whatever the question, so "Which emirate would you like the
   * box in?" came back with Abu Dhabi picked out in solid blue — a
   * recommendation nobody made, for a choice that has no better answer.
   *
   * Two options usually DO have a leading one: yes/no, confirm/change, and the
   * primary is what tells them apart at a glance. Three or more are a list, and
   * a list of places is a list of equals.
   */
  const hasPrimary = labels.length === 2;
  return (
    <div className={`dlg-chat-buttons${asPair ? " is-pair" : ""}${picked >= 0 ? " has-pick" : ""}`}>
      {labels.map((l, i) => (
        <button
          key={i}
          type="button"
          className={`dlg-chat-btn${hasPrimary && i === 0 ? " primary" : ""}${picked === i ? " is-on" : picked >= 0 ? " is-off" : ""}`}
          onClick={() => onSelect(l)}
          disabled={picked >= 0}
          aria-pressed={picked === i ? true : undefined}
        >
          <span className="dlg-chat-btn-text">{l}</span>
          {picked === i ? (
            <span className="dlg-chat-btn-check" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none"><path d="M3.5 8.5l3 3 6-6.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

/**
 * Inline toggle switches (a ```toggles block) plus a confirm button — for
 * capturing on/off choices (e.g. save card, auto-renewal) without a text Q&A.
 * On confirm it sends a readable summary of the switches so the agent records
 * each choice and continues. With `style: checkbox` the switches render as
 * acknowledgment checkboxes (e.g. EPGL Declaration & Undertaking) and the
 * confirm button stays disabled until every box is ticked.
 */
/**
 * A payment that happens on the BACKEND's own hosted page.
 *
 * The internal checkout renders a PaymentCard driven by a payment_initiated
 * event, and polls our own gateway for the result. A rental is paid on Emirates
 * Post's N-Genius page instead, so there is no event and nothing of ours to poll
 * — but the customer should still get a button that opens a popup over the chat,
 * not a bare link that throws them into a new tab and loses the conversation.
 */
/**
 * The hosts a pay button may open.
 *
 * The URL inside a ```pay block is rewritten server-side to the one the payment
 * gateway issued for THIS order (lib/payFence), so in the flows that take money
 * it is never the model's to choose. This is the second lock: a button that
 * navigates the customer somewhere is worth constraining at the point it
 * navigates, not only at the point it was written.
 *
 * A new gateway goes here. Refusing to open an unknown host is the failure we
 * want — a payment page that does not open is recoverable, a customer sent to
 * someone else's is not.
 *
 * UAEPay (noqodi) added 2026-10-07: its hosted page is `uat-pay.uaepay.ae` on
 * UAT and `pay-stg02.noqodi.com` / `pay.noqodi.com` behind it. Listed now so a
 * backend that starts returning a UAEPay link — Emirates Post's, one day — is
 * not silently refused by this lock.
 */
const PAY_HOSTS = ["ngenius-payments.com", "network.ae", "uaepay.ae", "noqodi.com"];

export function isPaymentUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    return PAY_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/**
 * What the customer "says" when they come back from the payment page.
 *
 * It is sent as their own message, so it has to be in their own language — an
 * Arabic conversation showed an English sentence in the customer's own bubble.
 */
/**
 * MIRA 2.0 (PMO, 2 December 2026): THE JOURNEY CARD.
 *
 * The reference app shows each step of a service inside one card: the
 * journey's name on a slate-to-sand gradient, a white card under it with the
 * question and its options, and a dot per step along the bottom. Here the
 * conversation still asks one thing at a time, so each block that presents a
 * choice or takes a payment is wrapped in that card; the name and the dots
 * come from the journey the conversation is in (RailContext, set by the
 * Experience around its messages).
 */
export const RailContext = React.createContext<{ title: string; step?: number; steps?: number }>({ title: "" });

export function Rail({ children, title: own }: { children: React.ReactNode; title?: string }) {
  const rail = React.useContext(RailContext);
  const title = own ?? rail.title;
  /**
   * NO DOTS (FB-2508, 7 December 2026). Under a single card, three dots read
   * as "swipe for more pages" and there were none — and they were wrong as
   * progress too, still on the first step at the Declaration. Kept switchable
   * rather than deleted, off.
   */
  const SHOW_DOTS = false;
  const dots = SHOW_DOTS && rail.steps && rail.steps > 1 ? rail.steps : 0;
  return (
    <div className={`dlg-rail${title ? "" : " is-plain"}`}>
      {title ? <div className="dlg-rail-head">{title}</div> : null}
      <div className="dlg-rail-body">{children}</div>
      {dots ? (
        <div className="dlg-rail-dots" aria-hidden="true">
          {Array.from({ length: dots }, (_, i) => (
            <span key={i} className={i === (rail.step ?? 0) ? "is-now" : i < (rail.step ?? 0) ? "is-done" : ""} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A block that belongs inside the journey card. Markdown marks each one with
 * this and, once the message is built, folds every run of them into ONE card —
 * the summary, the switches and the payment of a step are one card in the
 * reference, not three stacked heads.
 */
export function RailItem({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
export function foldRails(nodes: React.ReactNode[]): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let run: React.ReactNode[] = [];
  const flush = () => {
    if (!run.length) return;
    out.push(<Rail key={`rail-${out.length}`}>{run}</Rail>);
    run = [];
  };
  for (const n of nodes) {
    if (React.isValidElement(n) && n.type === RailItem) run.push(n);
    else {
      flush();
      out.push(n);
    }
  }
  flush();
  return out;
}

/**
 * SLIDE TO PAY — the reference's payment control: a sage track, a knob the
 * customer drags to the end, the payment method's name in the middle, "Slide
 * to pay" under it; once paid, the track stays filled with a tick.
 *
 * The knob is a real button: Enter or Space pays too, for a keyboard or a
 * switch. The drag uses pointer capture so a thumb that drifts off the track
 * still counts. A slide that stops short springs back.
 */
export function SlideToPay({
  method,
  onPay,
  state,
  disabled,
  locale,
}: {
  method: React.ReactNode;
  onPay: () => void;
  state: "ready" | "busy" | "done";
  disabled?: boolean;
  locale?: string;
}) {
  const ar = locale === "ar";
  const track = React.useRef<HTMLDivElement | null>(null);
  const [x, setX] = React.useState(0);
  const [drag, setDrag] = React.useState(false);
  const start = React.useRef<{ px: number; max: number; dir: 1 | -1 } | null>(null);
  const done = state === "done";
  const can = !disabled && state === "ready";
  const max = () => {
    const el = track.current;
    if (!el) return 0;
    return el.clientWidth - 48 - 8;
  };
  const dirOf = () => (track.current && getComputedStyle(track.current).direction === "rtl" ? -1 : 1) as 1 | -1;
  const down = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!can) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { px: e.clientX, max: max(), dir: dirOf() };
    setDrag(true);
  };
  const move = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!start.current) return;
    const d = (e.clientX - start.current.px) * start.current.dir;
    setX(Math.max(0, Math.min(start.current.max, d)));
  };
  const up = () => {
    if (!start.current) return;
    const { max: m } = start.current;
    start.current = null;
    setDrag(false);
    if (m > 0 && x >= m * 0.82) {
      setX(m);
      onPay();
    } else {
      setX(0);
    }
  };
  // The track fills to the end once the payment is through, or while it is
  // being taken, so the control never offers a second slide.
  const fill = done || state === "busy" ? 1 : track.current ? x / Math.max(1, max()) : 0;
  const sign = dirOf();
  return (
    <div className="dlg-slide-wrap">
      <div
        ref={track}
        className={`dlg-slide${drag ? " is-dragging" : ""}${done ? " is-done" : ""}${state === "busy" ? " is-busy" : ""}${!can ? " is-off" : ""}`}
        style={{ ["--fill" as string]: fill }}
      >
        <span className="dlg-slide-label">{method}</span>
        <button
          type="button"
          className="dlg-slide-knob"
          style={{ transform: `translateX(${(done || state === "busy" ? max() : x) * sign}px)` }}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
          onKeyDown={(e) => {
            if (!can) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onPay();
            }
          }}
          disabled={!can && !done}
          aria-label={done ? (ar ? "تم الدفع" : "Paid") : ar ? "اسحب للدفع" : "Slide to pay"}
        >
          {done ? (
            <svg viewBox="0 0 16 16" width="18" height="18" fill="none" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          ) : state === "busy" ? (
            <span className="dlg-tool-spinner" />
          ) : (
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true" className="dlg-slide-arrow"><path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          )}
        </button>
      </div>
      <div className="dlg-slide-hint">{done ? (ar ? "تم الدفع ✓" : "Paid ✓") : state === "busy" ? (ar ? "قيد المعالجة…" : "Processing…") : ar ? "اسحب للدفع" : "Slide to pay"}</div>
    </div>
  );
}

/** "Pay AED 695.00 with Card" → "Pay with Card": the number is shown once, large. */
export function stripAmount(label: string | undefined, amount: string | undefined): string {
  if (!label) return "";
  if (!amount) return label;
  const num = amount.replace(/[^\d.,]/g, "");
  if (!num) return label;
  const esc = num.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\s*(?:AED|د\\.إ)?\\s*${esc}\\s*(?:درهم(?:\\s*إماراتي(?:اً)?)?|AED)?\\s*`, "i");
  return label.replace(re, " ").replace(/\s{2,}/g, " ").trim();
}

const PAID_BACK: Record<string, string> = {
  en: "I have completed the payment on the Emirates Post page. Please verify it and confirm my booking.",
  ar: "لقد أتممت الدفع على صفحة بريد الإمارات. يُرجى التحقق منه وتأكيد الحجز.",
};

/**
 * The payment card's own words.
 *
 * Every one of these was English no matter what language the conversation was
 * in — reported on 11 September alongside "Looking up your box" and the
 * branch picker's "16 to choose from". A customer paying AED 300 in Arabic
 * should not have to read "Pay now" to do it.
 */
const PAY_STR = {
  en: {
    secure: "Secure payment",
    pay: "Pay now",
    reopen: "Reopen payment page",
    again: "Open the payment page again",
    checking: "Checking your payment…",
    inWindow: "Finish in the payment window — I will pick it up from there.",
    closed:
      "The payment window closed. If your payment went through, I confirm it in the chat below — reopen this only if you did not finish.",
  },
  ar: {
    secure: "دفع آمن",
    pay: "ادفع الآن",
    reopen: "إعادة فتح صفحة الدفع",
    again: "افتح صفحة الدفع مرة أخرى",
    checking: "جارٍ التحقق من الدفع…",
    inWindow: "أكمل الدفع في نافذة الدفع — وسأتابع من هناك.",
    closed:
      "أُغلقت نافذة الدفع. إذا تم الدفع فسأؤكده في المحادثة أدناه — لا تعِد فتحها إلا إذا لم تكمل الدفع.",
  },
} as const;

function ChatPay({
  url,
  amount,
  label,
  onSelect,
  locale,
}: {
  url: string;
  amount?: string;
  label?: string;
  onSelect?: (text: string) => void;
  locale?: string;
}) {
  const [opened, setOpened] = React.useState(false);
  const [returned, setReturned] = React.useState(false);
  const win = React.useRef<ExternalWindow | null>(null);
  const [everOpened, setEverOpened] = React.useState(false);

  // A closed window is not a completed payment. Whether the customer paid or gave
  // up, the button has to come back — it sat on "Checking your payment…" for good,
  // with no way to reopen the page.
  React.useEffect(() => {
    if (!opened) return;
    const t = setInterval(() => {
      if (win.current && win.current.closed) {
        win.current = null;
        setOpened(false);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [opened]);

  // The chat asks the backend whether the money arrived; that answer lands in the
  // conversation below, so this card stops speaking for it after a moment. What it
  // must NOT do is go back to "Pay now" — a customer who has just paid reads that
  // as the payment not having happened.
  React.useEffect(() => {
    if (!returned) return;
    const t = setTimeout(() => setReturned(false), 20000);
    return () => clearTimeout(t);
  }, [returned]);

  // The return page tells us the customer came back; it does NOT tell us they
  // paid, because only the backend can say that. So close the window and let the
  // conversation ask — rather than leaving them on a page wondering, or making
  // them type "I paid" to a chat that already knows they returned.
  React.useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const m = e.data as { source?: string; action?: string };
      if (m?.source !== "dialog-extpay" || m.action !== "returned" || returned) return;
      setReturned(true);
      try {
        win.current?.close();
      } catch {
        /* already gone */
      }
      win.current = null;
      setOpened(false);
      onSelect?.(PAID_BACK[locale === "ar" ? "ar" : "en"]!);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [onSelect, returned, locale]);

  /**
   * THE APP CAME BACK TO THE FOREGROUND.
   *
   * On iOS the payment page opens in an in-app browser presented OVER the
   * WebView the chat is in. That browser is not a window we opened, has no
   * `opener` to post back to and cannot be closed by script — so on 11
   * September the customer paid, dismissed it themselves, and found the chat
   * exactly where they had left it, still offering to take their money.
   *
   * But the WebView underneath is not asleep: it is hidden while the browser is
   * in front of it and visible again the moment that browser goes away. That is
   * the return signal, it needs nothing from the app, and it is the one the
   * customer's own gesture produces.
   *
   * Deliberately native-only and only while a payment window is open. On the
   * desktop web the same event fires for switching tabs, which is not a
   * customer coming back from anywhere.
   */
  React.useEffect(() => {
    if (!opened || returned || !isNative()) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      setReturned(true);
      win.current = null;
      setOpened(false);
      onSelect?.(PAID_BACK[locale === "ar" ? "ar" : "en"]!);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [opened, returned, onSelect, locale]);

  // The native host reports the customer back from the payment page; a browser
  // reports it by postMessage from the return page. Both end up here.
  React.useEffect(
    () =>
      onNativeEvent((e) => {
        if (e.action !== "returned" || returned) return;
        setReturned(true);
        win.current = null;
        setOpened(false);
        onSelect?.(PAID_BACK[locale === "ar" ? "ar" : "en"]!);
      }),
    [onSelect, returned, locale]
  );

  const open = () => {
    // Checked again here: everything below navigates the customer away, and a
    // URL that is not a payment page has no business doing that.
    if (!isPaymentUrl(url)) return;
    const opened = openExternal(url, { name: "dlg-extpay", kind: "payment" });
    // Nothing opened: a same-tab navigation still gets them there, which beats a
    // button that silently does nothing.
    if (!opened) window.location.assign(url);
    else {
      win.current = opened;
      setOpened(true);
      setEverOpened(true);
    }
  };
  const p = PAY_STR[locale === "ar" ? "ar" : "en"];
  // MIRA 2.0: the reference's payment card — what is being paid, the amount
  // large, and a slide to pay. The slide opens the gateway's page exactly as
  // the button did; the page it opens is the one the gateway issued.
  // UAE Pay shows its own mark on the slide, as the template does; a card
  // payment says what it is in words.
  // The amount is said once, large. A label that repeats it ("Pay AED 695.00
  // with Card") is read without the number: "Pay with Card".
  const title = stripAmount(label, amount) || p.secure;
  const method = /noqodi|uae ?pay/i.test(url) || /noqodi|uae ?pay/i.test(label ?? "")
    ? // eslint-disable-next-line @next/next/no-img-element
      <img className="dlg-slide-logo" src="/uaepay-logo.svg" alt="UAE Pay" />
    : p.secure;
  return (
    <>
      <div className="dlg-paycard ready">
        <div className="dlg-paycard-head">
          <span className="dlg-paycard-icon">
            <LockSimple size={15} weight="fill" />
          </span>
          <span className="dlg-paycard-title">{title}</span>
          {amount ? <span className="dlg-paycard-amount">{amount}</span> : null}
        </div>
        <div className="dlg-paycard-body">
          <SlideToPay method={method} onPay={open} state={returned || opened ? "busy" : "ready"} locale={locale} />
          {opened && !returned ? (
            <>
              <div className="dlg-paycard-note">{p.inWindow}</div>
              <button className="dlg-paybtn ghost" onClick={open}>{p.reopen}</button>
            </>
          ) : null}
          {!opened && !returned && everOpened ? <div className="dlg-paycard-note">{p.closed}</div> : null}
        </div>
      </div>
    </>
  );
}

/**
 * A long list of cards, as a dropdown.
 *
 * Twenty-one Dubai branches rendered as cards filled several screens, and the
 * customer had to scroll past all of them to reach the question. Below the
 * threshold cards are better — three bundles, ten box numbers — so this only
 * takes over when the list is genuinely long, and it keeps everything the card
 * carried: the badge, the hours, and whether the option can be chosen at all.
 */
/** Above this many buttons the list stops being a set of choices and becomes a pile. */
const BUTTON_LIST_MAX = 12;

/**
 * A PILE IS MADE OF LENGTH AS WELL AS COUNT.
 *
 * Twelve buttons reading "Yes" and "Dubai" are a row of chips. Twelve reading
 * "450367 (MyHome Flex, Al Barsha)" are twelve full-width rows, and on the 17
 * September screenshot they fill a phone screen and push the question that
 * introduced them out of sight — at exactly twelve, one under the count above.
 *
 * It also got worse the moment a long label was allowed to wrap rather than
 * overflow the conversation, which is the right fix for the cropping and turns
 * each of those rows into two. So the threshold now reads the labels: a short
 * list of long options collapses into the same searchable dropdown that a very
 * long list already did.
 */
const LONG_LABEL = 24;
const LONG_LABEL_LIST_MAX = 5;

function isAPile(labels: string[]): boolean {
  if (labels.length > BUTTON_LIST_MAX) return true;
  if (labels.length <= LONG_LABEL_LIST_MAX) return false;
  const avg = labels.reduce((n, l) => n + l.length, 0) / labels.length;
  return avg > LONG_LABEL;
}

const SELECT_STR = {
  en: { count: (n: number) => `${n} to choose from`, search: "Search", empty: "Nothing matches that." },
  ar: { count: (n: number) => `${n} خيارات متاحة`, search: "بحث", empty: "لا توجد نتائج مطابقة." },
} as const;

function ChatCardSelect({
  cards,
  locale,
  onSelect,
}: {
  cards: OptionCard[];
  locale?: string;
  onSelect: (text: string) => void;
}) {
  const t = SELECT_STR[locale === "ar" ? "ar" : "en"];
  const [open, setOpen] = React.useState(false);
  const [q, setQ] = React.useState("");
  const boxRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const panelRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    inputRef.current?.focus({ preventScroll: true });
    /**
     * THE LIST IS BROUGHT INTO VIEW (BUG-192, 10 November).
     *
     * The panel opens BELOW its trigger, and on the last message that is
     * under the fold: the tester saw the search box and nothing else —
     * "no dropdown list of temperature-sensitive categories". Scrolled to
     * its nearest edge, so a panel already in view does not move.
     */
    const panel = panelRef.current;
    if (panel && typeof panel.scrollIntoView === "function") {
      requestAnimationFrame(() => panel.scrollIntoView({ block: "nearest", behavior: "smooth" }));
    }
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const needle = q.trim().toLowerCase();
  const shown = needle
    ? cards.filter((c) =>
        [c.title, c.desc, c.badge, ...c.attrs.map((a) => `${a.label} ${a.value}`)]
          .filter(Boolean)
          .join(" ")
          .toLowerCase()
          .includes(needle)
      )
    : cards;
  const available = cards.filter((c) => !c.disabled).length;

  return (
    <div className={`dlg-cardselect${open ? " is-open" : ""}`} ref={boxRef}>
      <button type="button" className="dlg-cardselect-trigger" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span>{t.count(available)}</span>
        <CaretDown size={14} weight="bold" className={open ? "is-open" : ""} />
      </button>
      {open ? (
        <div className="dlg-cardselect-panel" ref={panelRef}>
          <div className="dlg-cardselect-search">
            <MagnifyingGlass size={14} weight="bold" />
            <input
              ref={inputRef}
              type="text"
              value={q}
              placeholder={t.search}
              aria-label={t.search}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <div className="dlg-cardselect-list">
            {shown.length ? (
              shown.map((c, i) => (
                <button
                  key={i}
                  type="button"
                  className={`dlg-cardselect-row${c.disabled ? " is-disabled" : ""}`}
                  disabled={c.disabled}
                  onClick={() => { if (!c.disabled) { setOpen(false); onSelect(c.title); } }}
                >
                  <span className="dlg-cardselect-name">
                    {c.title}
                    {c.badge ? <span className="dlg-cardselect-badge">{c.badge}</span> : null}
                  </span>
                  {c.desc ? <span className="dlg-cardselect-desc">{c.desc}</span> : null}
                  {c.price ? <span className="dlg-cardselect-price">{c.price}</span> : null}
                  {c.priceNote ? <span className="dlg-cardselect-pricenote">{c.priceNote}</span> : null}
                </button>
              ))
            ) : (
              <div className="dlg-cardselect-row is-empty">{t.empty}</div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A dropdown, for a list too long to be buttons.
 *
 * The corporate journey asks which authority issued the trade licence, and there
 * are around sixty of them. Rendered as chips they filled the screen twice over
 * before the customer had read the question — so the whole list loaded, pushed
 * the conversation off the top, and asked them to hunt. A native <select> is one
 * line, groups by emirate, and on a phone opens the platform's own picker with
 * type-ahead already in it.
 */
function ChatSelect({
  options, title, placeholder, confirmLabel, onSelect,
}: {
  options: { label: string; group?: string }[];
  title?: string;
  placeholder: string;
  confirmLabel: string;
  onSelect: (text: string) => void;
}) {
  const [value, setValue] = React.useState("");
  const [sent, setSent] = React.useState(false);
  if (!options.length) return null;
  // Preserve the order the groups arrived in; an alphabetical re-sort would
  // separate an emirate's authorities from its heading.
  const groups: { name: string; items: string[] }[] = [];
  for (const o of options) {
    const name = o.group ?? "";
    const last = groups[groups.length - 1];
    if (last && last.name === name) last.items.push(o.label);
    else groups.push({ name, items: [o.label] });
  }
  const grouped = groups.some((g) => g.name);
  return (
    <div className="dlg-select">
      {title ? <div className="dlg-select-title">{title}</div> : null}
      <div className="dlg-select-row">
        <select
          className="dlg-select-input"
          value={value}
          disabled={sent}
          onChange={(e) => setValue(e.target.value)}
          aria-label={title ?? placeholder}
        >
          <option value="">{placeholder}</option>
          {grouped
            ? groups.map((g) =>
                g.name ? (
                  <optgroup key={g.name} label={g.name}>
                    {g.items.map((l) => (
                      <option key={l} value={l}>{l}</option>
                    ))}
                  </optgroup>
                ) : (
                  g.items.map((l) => (
                    <option key={l} value={l}>{l}</option>
                  ))
                )
              )
            : options.map((o) => (
                <option key={o.label} value={o.label}>{o.label}</option>
              ))}
        </select>
        <button
          type="button"
          className="dlg-select-confirm"
          disabled={!value || sent}
          onClick={() => { setSent(true); onSelect(value); }}
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}

/**
 * A spoken instruction for the "Before payment" card (23 Dec 2026, lib/voiceToggles).
 * Provided by the page around the LATEST message only, so an answered card in
 * the history never changes. `reply` speaks a line back when the sentence was
 * handled here rather than sent as a message.
 */
export type VoiceIntent = { seq: number; text: string; reply: (line: string) => void; locale?: string };
export const VoiceIntentContext = React.createContext<VoiceIntent | null>(null);

function ChatToggles({
  items, title, confirmLabels, variant, defaultOn, onSelect, pickAny, onKeys,
}: {
  items: { key: string; label: string; variant?: "switch" | "checkbox" }[];
  title?: string;
  /**
   * One button, or several: `confirm: Pay with Card | Pay with Noqodi (UAE Pay)`
   * (2026-10-11). The tap that confirms the switches is also the choice of how
   * to pay, so the customer is not asked twice. Each sends its own label.
   */
  confirmLabels: string[];
  variant?: "switch" | "checkbox";
  defaultOn?: boolean;
  onSelect: (text: string) => void;
  /**
   * A MULTI-CHOICE LIST, not an acknowledgment (10 Nov retest): "select all
   * that apply" needs ONE box ticked, not every one. `select: any` on the
   * block, or a checkbox list whose labels acknowledge nothing.
   */
  pickAny?: boolean;
  /**
   * Switches that start ON by key (`on: use_saved_details`, 3 Dec 2026) — for
   * one switch the customer is expected to keep ("Use my saved details") on a
   * card whose other switch keeps its own default (auto-renewal, on only when
   * the box has it today). Never a checkbox: an acknowledgment is never pre-ticked.
   */
  onKeys?: string[];
}) {
  const checkbox = variant === "checkbox";
  /**
   * Style per ITEM, not per block.
   *
   * Payment preferences are switches and the Terms acceptance is a tickbox --
   * different kinds of thing, and merging them into one list made the switches
   * look like consent tickboxes. Splitting them into two blocks instead gave the
   * customer TWO confirm buttons for one decision. They belong in one block,
   * rendered differently.
   */
  const isCheck = (it: { variant?: "switch" | "checkbox" }) => (it.variant ?? variant) === "checkbox";
  /** Only acknowledgments gate the button; a preference left off is an answer. */
  const required = items.filter(isCheck);
  // Switches may start on when the journey opts in (a preference the customer is
  // expected to want, which they can still turn off before confirming).
  // CHECKBOXES NEVER DO: that variant is the terms-and-conditions acknowledgment,
  // and a pre-ticked acknowledgment is not an acknowledgment.
  const [on, setOn] = React.useState<Record<string, boolean>>(() => ({
    ...(defaultOn ? Object.fromEntries(items.filter((it) => !isCheck(it)).map((it) => [it.key, true])) : {}),
    ...Object.fromEntries(items.filter((it) => !isCheck(it) && (onKeys ?? []).includes(it.key)).map((it) => [it.key, true])),
  }));
  /**
   * SENT IS FINAL (prod 15 Dec 2026). The switches stayed live after "Pay with
   * Card", so "Save my card" could be turned off with the order already sent as
   * Yes: the screenshot showed it off, Emirates Post had saveCreditCard true.
   */
  const [sent, setSent] = React.useState(false);
  function submitWith(label: string, state: Record<string, boolean>) {
    // Strip markdown links from labels (e.g. the T&C link) so the sent reply
    // reads clean.
    const plain = (s: string) => s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    const summary = items.map((it) => `${plain(it.label)}: ${state[it.key] ? "Yes" : "No"}`).join(". ");
    if (sent) return;
    setSent(true);
    onSelect(`${summary}. ${label}.`);
  }
  const voice = React.useContext(VoiceIntentContext);
  const lastVoice = React.useRef(0);
  React.useEffect(() => {
    if (!voice || voice.seq === lastVoice.current) return;
    lastVoice.current = voice.seq;
    const ar = voice.locale === "ar";
    if (sent) return;
    const next = { ...on };
    for (const h of toggleHits(voice.text)) {
      const it = itemFor(h.kind, items);
      if (it) next[it.key] = h.on;
    }
    setOn(next);
    const req = items.filter(isCheck);
    const ready = pickAny ? items.some((it) => next[it.key]) : req.length === 0 || req.every((it) => next[it.key]);
    if (PROCEED.test(voice.text)) {
      if (!ready) {
        voice.reply(ar ? "يرجى قبول الشروط والأحكام أولاً. قل «أوافق على الشروط» أو ضع علامة في المربع." : "Please accept the Terms and Conditions first. Say \"I accept the terms\" or tick the box.");
        return;
      }
      const label = pickConfirm(confirmLabels, voice.text);
      if (label) { submitWith(label, next); return; }
      voice.reply(ar ? `كيف تود الدفع؟ ${confirmLabels.join(" أو ")}` : `How would you like to pay? ${confirmLabels.join(", or ")}.`);
      return;
    }
    voice.reply(
      ar
        ? "تم. قل «المتابعة إلى الدفع» أو اضغط الزر عندما تكون جاهزاً."
        : "Done. Say \"proceed to payment\" or tap the button when you're ready."
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voice?.seq]);
  if (!items.length) return null;
  const allOn = (required.length ? required : items).every((it) => on[it.key]);
  // The button is not offered until the acknowledgment is made. Disabled was not
  // enough: a greyed-out "Proceed to payment" still reads as the next step, and
  // the customer taps it and nothing happens. Where there is nothing to
  // acknowledge, the button is simply there.
  const showConfirm = pickAny ? items.some((it) => on[it.key]) : required.length === 0 || allOn;
  const submit = (label: string) => submitWith(label, on);
  return (
    <div className={`dlg-toggles${checkbox ? " is-checkbox" : ""}${sent ? " is-sent" : ""}`}>
      {title ? <div className="dlg-toggles-title">{title}</div> : null}
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          role={isCheck(it) ? "checkbox" : "switch"}
          aria-checked={!!on[it.key]}
          aria-disabled={sent || undefined}
          className={`dlg-toggle${on[it.key] ? " is-on" : ""}${isCheck(it) ? " is-checkbox-row" : ""}`}
          onClick={() => { if (!sent) setOn((s) => ({ ...s, [it.key]: !s[it.key] })); }}
        >
          {isCheck(it) ? (
            <span className="dlg-checkbox-box" aria-hidden="true">
              {on[it.key] ? (
                <svg viewBox="0 0 12 12" fill="none">
                  <path d="M2.4 6.3l2.2 2.2 5-5.1" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : null}
            </span>
          ) : null}
          {/* A link inside the label (e.g. Terms & Conditions) must open without
              flipping the switch the row-button controls. */}
          <span
            className="dlg-toggle-label"
            onClick={(e) => {
              if ((e.target as HTMLElement).closest("a")) e.stopPropagation();
            }}
          >
            {renderInline(it.label)}
          </span>
          {isCheck(it) ? null : (
            <span className="dlg-toggle-track" aria-hidden="true"><span className="dlg-toggle-thumb" /></span>
          )}
        </button>
      ))}
      {showConfirm ? (
        <div className="dlg-toggles-confirms">
          {confirmLabels.map((label) => (
            <button key={label} type="button" className="dlg-toggles-confirm" disabled={sent} onClick={() => submit(label)}>{label}</button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

interface FormField {
  key: string;
  label: string;
  type: "text" | "email" | "tel";
  value: string;
}

/**
 * A short form (a ```form block, 3 Dec 2026) — the PO Box renewal's billing
 * details in one go instead of six questions one at a time. Every field is
 * required; email and phone are checked before the button is offered. On
 * confirm it sends "<Label>: <value>" one per line, which the chat route reads
 * and records (lib/billingForm parseBillingForm). Prefilled values (a
 * signed-in customer's saved details) are editable.
 */
function ChatForm({ fields, title, confirm, onSelect, ar }: { fields: FormField[]; title?: string; confirm: string; onSelect: (text: string) => void; ar?: boolean }) {
  const [vals, setVals] = React.useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.key, f.value])));
  const [sent, setSent] = React.useState(false);
  const bad = (f: FormField) => {
    const v = (vals[f.key] ?? "").trim();
    if (!v) return true;
    if (f.type === "email") return !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
    if (f.type === "tel") return (v.match(/\d/g) ?? []).length < 7;
    return false;
  };
  const ready = fields.every((f) => !bad(f));
  const submit = () => {
    if (!ready || sent) return;
    setSent(true);
    onSelect(fields.map((f) => `${f.label}: ${(vals[f.key] ?? "").replace(/\s+/g, " ").trim()}`).join("\n"));
  };
  return (
    <form
      className="dlg-toggles dlg-form"
      dir={ar ? "rtl" : undefined}
      onSubmit={(e) => { e.preventDefault(); submit(); }}
    >
      {title ? <div className="dlg-toggles-title">{title}</div> : null}
      {fields.map((f) => (
        <label key={f.key} className="dlg-form-row">
          <span className="dlg-form-label">{f.label}</span>
          <input
            className="dlg-form-input"
            type={f.type}
            inputMode={f.type === "tel" ? "tel" : f.type === "email" ? "email" : undefined}
            autoComplete={f.key === "full_name" ? "name" : f.type === "email" ? "email" : f.type === "tel" ? "tel" : f.key === "address" ? "street-address" : undefined}
            dir={f.type === "email" || f.type === "tel" ? "ltr" : undefined}
            value={vals[f.key] ?? ""}
            disabled={sent}
            onChange={(e) => setVals((s) => ({ ...s, [f.key]: e.target.value }))}
          />
        </label>
      ))}
      {!sent ? (
        <div className="dlg-toggles-confirms">
          <button type="submit" className="dlg-toggles-confirm" disabled={!ready} aria-disabled={!ready}>{confirm}</button>
        </div>
      ) : null}
    </form>
  );
}

/**
 * A premium review card (a ```summary block) for confirming collected details —
 * a PO Box's details, a pre-payment summary. Labeled rows with an optional
 * emphasised total footer; cleaner and more considered than a raw markdown table.
 */
function ChatSummary({
  title, rows, total,
}: {
  title?: string;
  rows: { label: string; value: string }[];
  total?: { label: string; value: string };
}) {
  if (!rows.length && !total) return null;
  return (
    <div className="dlg-summary">
      {title ? <div className="dlg-summary-title">{title}</div> : null}
      {rows.length ? (
        <div className="dlg-summary-rows">
          {rows.map((r, i) => (
            <div className="dlg-summary-row" key={i}>
              <span className="dlg-summary-k">{renderInline(r.label)}</span>
              <span className="dlg-summary-v">{renderInline(r.value)}</span>
            </div>
          ))}
        </div>
      ) : null}
      {total ? (
        <div className="dlg-summary-total">
          <span className="dlg-summary-k">{renderInline(total.label)}</span>
          <span className="dlg-summary-v">{renderInline(total.value)}</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Minimal, dependency-free Markdown renderer for assistant messages: paragraphs,
 * bullet lists, **bold**, *italic* / _italic_, `code`, and [links](url). Builds
 * React elements (no raw HTML) so it's XSS-safe. Tolerant of partial markdown
 * mid-stream (unmatched tokens render as plain text until they complete).
 */
function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let rest = text;
  let key = 0;
  const push = (n: React.ReactNode) => out.push(<React.Fragment key={key++}>{n}</React.Fragment>);

  const patterns: { re: RegExp; make: (m: RegExpMatchArray) => React.ReactNode }[] = [
    { re: /\[([^\]]+)\]\(([^)\s]+)\)/, make: (m) => (
      <a href={m[2]} target="_blank" rel="noopener noreferrer" className="dlg-md-link">{m[1]}</a>
    ) },
    { re: /\*\*([^*]+)\*\*/, make: (m) => <strong>{renderInline(m[1]!)}</strong> },
    { re: /`([^`]+)`/, make: (m) => <code className="dlg-md-code">{m[1]}</code> },
    // A MASKED VALUE is literal text, not emphasis. Guest results star out the
    // holder's name (FB-1323: "O*** A****** ******m"), and those runs of
    // asterisks were being consumed as italic markers — the customer saw a
    // mangled name like "O* A**** ****m" and could no longer recognise their
    // own. Any run of two or more asterisks is therefore emitted verbatim.
    // Placed after **bold** so a genuine bold span, which matches at the same
    // position, still wins; single-asterisk italics are unaffected because this
    // needs two in a row.
    { re: /[A-Za-z0-9؀-ۿ*]*\*{2,}[A-Za-z0-9؀-ۿ*]*/, make: (m) => m[0] },
    { re: /_([^_]+)_|\*([^*\s][^*]*)\*/, make: (m) => <em>{m[1] ?? m[2]}</em> },
  ];

  while (rest.length) {
    let best: RegExpMatchArray | null = null;
    let bestAt = Infinity;
    let bestMake: ((m: RegExpMatchArray) => React.ReactNode) | null = null;
    for (const p of patterns) {
      const m = rest.match(p.re);
      if (m && m.index !== undefined && m.index < bestAt) { best = m; bestAt = m.index; bestMake = p.make; }
    }
    if (!best || !bestMake) { push(rest); break; }
    if (bestAt > 0) push(rest.slice(0, bestAt));
    push(bestMake(best));
    rest = rest.slice(bestAt + best[0].length);
  }
  return out;
}

/** A row of `| a | b |` markdown split into trimmed cells (outer pipes dropped). */
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  // Split on unescaped pipes.
  return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}
const isTableSep = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
const isTableRow = (line: string) => /\|/.test(line) && line.trim().length > 0;

/**
 * Parse a ```cards fenced block into selectable option cards (PRD/feedback
 * FB-1169: show products or options to choose from as visual cards, not tables).
 * Each card is a `- ` item followed by `key: value` lines; recognised keys —
 * title, price, desc/subtitle, badge, meta — get dedicated styling, anything
 * else renders as a labeled attribute row.
 */
interface OptionCard {
  title: string;
  price?: string;
  /**
   * A small line UNDER the price — what else the customer will pay.
   *
   * Without it the registration fee had nowhere to go, so the model put it in
   * `badge`, which renders as a large pill at the TOP of the card: a fee shouted
   * above the product name and the price it qualifies. It belongs beneath the
   * number it modifies, in the quieter type a footnote gets.
   */
  priceNote?: string;
  desc?: string;
  badge?: string;
  /** Shown, but not choosable — a branch with no boxes left, say. */
  disabled?: boolean;
  attrs: { label: string; value: string }[];
}
/**
 * Should this attribute value sit on its own line rather than beside its label?
 *
 * Two cases, and the second is the one that was rendering badly: a long phrase
 * (which crowds the label), and a long SINGLE TOKEN with no spaces — a product
 * code, a reference, an IBAN — which cannot wrap at all and so gets broken
 * mid-word into "CEP30-UAE-SME-" / "DOM".
 */
export function isOwnLineValue(value: string): boolean {
  const v = String(value ?? "").trim();
  if (v.length > 32) return true;
  return v.length > 12 && !/\s/.test(v);
}

function parseCards(body: string[]): OptionCard[] {
  const cards: OptionCard[] = [];
  let cur: OptionCard | null = null;
  for (const raw of body) {
    const item = raw.match(/^\s*-\s+(.*)$/);
    const kv = raw.match(/^\s*([A-Za-z][\w ]*?):\s*(.*)$/);
    if (item) {
      if (cur) cards.push(cur);
      cur = { title: "", attrs: [] };
      const inline = item[1]!.match(/^([A-Za-z][\w ]*?):\s*(.*)$/);
      if (inline) applyCardKey(cur, inline[1]!, inline[2]!);
      else cur.title = item[1]!.trim();
    } else if (kv && cur) {
      applyCardKey(cur, kv[1]!, kv[2]!);
    }
  }
  if (cur) cards.push(cur);
  return cards.filter((c) => c.title || c.desc || c.attrs.length);
}
function applyCardKey(card: OptionCard, key: string, value: string) {
  const k = key.trim().toLowerCase();
  const v = value.trim();
  if (k === "title" || k === "name") card.title = v;
  else if (k === "price" || k === "cost") card.price = v;
  else if (k === "pricenote" || k === "price_note" || k === "fee" || k === "feenote") card.priceNote = v;
  else if (k === "desc" || k === "description" || k === "subtitle") card.desc = v;
  else if (k === "badge" || k === "tag") card.badge = v;
  else if (k === "disabled" || k === "unavailable") card.disabled = !/^(no|false|0)$/i.test(v);
  else if (!card.title) card.title = v;
  else card.attrs.push({ label: key.trim(), value: v });
}

/**
 * Reveals assistant text with a smooth typewriter effect, decoupled from the
 * network: SSE deltas grow `text`, and this animates the visible slice up to it
 * at a steady pace, accelerating to catch up after a burst (e.g. text resuming
 * after a tool round) so it never lags far behind. When `animate` is false
 * (completed / resumed messages) it renders in full immediately.
 */
export function TypewriterMarkdown({ text, animate, onSelect, uploadCtx, locale, stackChoices, chosen }: { text: string; animate: boolean; onSelect?: (text: string) => void; uploadCtx?: UploadCtx; locale?: string; stackChoices?: boolean; chosen?: string }) {
  const [shown, setShown] = React.useState(animate ? 0 : text.length);
  const shownRef = React.useRef(shown);
  const textRef = React.useRef(text);
  textRef.current = text;

  React.useEffect(() => {
    if (!animate) {
      shownRef.current = textRef.current.length;
      setShown(textRef.current.length);
      return;
    }
    let raf = 0;
    let last = performance.now();
    const BASE_CPS = 260; // steady typing speed
    const tick = (now: number) => {
      const dt = Math.min(now - last, 60) / 1000;
      last = now;
      const target = textRef.current.length;
      let cur = shownRef.current;
      if (cur < target) {
        const gap = target - cur;
        // Type steadily; speed up (up to ~7x) the further behind the buffer runs.
        const cps = BASE_CPS * (1 + Math.min(gap / 55, 6));
        cur = Math.min(target, cur + cps * dt);
        if (Math.floor(cur) !== shownRef.current) {
          shownRef.current = Math.floor(cur);
          setShown(shownRef.current);
        } else {
          shownRef.current = cur;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [animate]);

  // When the turn ends, make sure nothing is left half-revealed.
  React.useEffect(() => {
    if (!animate) setShown(text.length);
  }, [animate, text]);

  // Cards/uploads are interactive only once the reply has fully rendered.
  return <Markdown text={animate ? text.slice(0, Math.floor(shown)) : text} onSelect={animate ? undefined : onSelect} uploadCtx={animate ? undefined : uploadCtx} locale={locale} stackChoices={stackChoices} chosen={chosen} />;
}

/**
 * `locale` is passed in its own right rather than read off uploadCtx.
 *
 * TypewriterMarkdown deliberately withholds uploadCtx while a message is still
 * animating, so every control rendered during streaming fell back to English —
 * an Arabic conversation showed "18 to choose from" and "Browse nearby branches
 * on a map". The language of the conversation is not part of the upload
 * context and should never have depended on it.
 */
/**
 * A FENCE THAT ENDED UP MID-LINE IS STILL A FENCE.
 *
 * 18 September, from the app: the customer read
 *
 *   How long would you like to rent the box? ```cards
 *     • title: 1 Year
 *       price: AED 370.00
 *
 * The parser below wants a fence alone on its line, and markdown agrees with
 * it. The cause was ours and is fixed where it belongs — a streaming guard
 * dropped the sentence in between and took the paragraph break with it — but
 * the model can put a fence in the wrong place by itself just as easily, and
 * when it does the customer gets the raw text of a card list.
 *
 * So a line that ends in an opener for one of OUR blocks is split in two. Only
 * a named block, never a bare ```: a bare one could be an inline code span
 * somebody meant, while "```cards" at the end of a sentence has never been
 * anything but a card list that missed its newline.
 */
const TRAILING_OPENER =
  /^(.*\S)[ \t]+(```[ \t]*(?:cards|upload|buttons|toggles|summary|map|locate|pay|select|form)[ \t]*)$/;

export function openFencesOnTheirOwnLine(lines: string[]): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    // Inside a block the contents are data, not markdown; leave them exactly.
    if (/^\s*```/.test(line)) {
      inBlock = !inBlock;
      out.push(line);
      continue;
    }
    const m = !inBlock && TRAILING_OPENER.exec(line);
    if (m) {
      out.push(m[1]!, m[2]!.trim());
      inBlock = true;
      continue;
    }
    out.push(line);
  }
  return out;
}

export function Markdown({ text, onSelect, uploadCtx, locale, stackChoices, chosen }: { text: string; onSelect?: (text: string) => void; uploadCtx?: UploadCtx; locale?: string; stackChoices?: boolean; chosen?: string }) {
  const lang: Locale = locale === "ar" ? "ar" : locale === "en" ? "en" : uploadCtx?.locale ?? "en";
  const lines = openFencesOnTheirOwnLine(text.split("\n"));
  const nodes: React.ReactNode[] = [];
  let i = 0;
  let k = 0;
  // Collapse a paragraph that exactly repeats the one right before it — the model
  // sometimes re-emits the same sentence across a tool round (they arrive as two
  // identical paragraphs), which reads as a stutter.
  let lastPara = "";
  // Upload controls already rendered for THIS message (see uploadCtx.maxUploads).
  let uploadsShown = 0;
  /**
   * WHICH CONTROLS A CAPPED MESSAGE SHOWS, DECIDED BEFORE ANY OF THEM RENDER.
   *
   * EPGL cap uploads at one per message. Before this, the one shown was
   * whichever block the model happened to emit first, and the opening message of
   * a new licence emits two: the trade licence it is asking for, and the MOA it
   * is merely listing. Today the licence comes first and the right box wins.
   * Swap them and the optional offer is the only box on a screen asking for a
   * trade licence — which is the bug reported twice on 15 September in a
   * different coat.
   *
   * A message is a whole thing by the time it renders, so the choice does not
   * have to be made in arrival order: MANDATORY outstanding documents claim the
   * cap first, and optional ones take what is left. The server drops an optional
   * block the prose never named (see uploadGuard); this decides the remaining
   * case, where it was named in a preparation list that named everything.
   */
  const allowedUploads: Set<string> | null = (() => {
    const cap = uploadCtx?.maxUploads;
    if (!uploadCtx || cap === undefined) return null;
    const keys: string[] = [];
    for (let j = 0; j < lines.length; j++) {
      if (!/^\s*```\s*upload\s*$/.test(lines[j]!)) continue;
      const body: string[] = [];
      for (j++; j < lines.length && !/^\s*```\s*$/.test(lines[j]!); j++) body.push(lines[j]!);
      if (body.some((l) => /^\s*(?:-\s*)?key\s*:\s*batch\s*$/i.test(l))) continue; // the batch control, not a slot
      for (const key of resolveUploadKeys(body, uploadCtx)) if (!keys.includes(key)) keys.push(key);
    }
    if (keys.length <= cap) return null; // nothing to choose between
    const rank = (key: string) => (uploadCtx.docs[key]?.requirement === "mandatory" ? 0 : 1);
    return new Set([...keys].sort((a, b) => rank(a) - rank(b)).slice(0, cap));
  })();
  while (i < lines.length) {
    const line = lines[i]!;
    // Fenced blocks: ```cards (choice cards) or ```upload (in-chat upload widget).
    const fence = line.match(/^\s*```\s*(cards|upload|buttons|toggles|summary|map|locate|pay|select|form)?\s*$/);
    if (fence) {
      const isCards = fence[1] === "cards";
      const isUpload = fence[1] === "upload";
      const isButtons = fence[1] === "buttons";
      const isToggles = fence[1] === "toggles";
      const isSummary = fence[1] === "summary";
      const isMap = fence[1] === "map";
      const isLocate = fence[1] === "locate";
      const isPay = fence[1] === "pay";
      const isSelect = fence[1] === "select";
      const isForm = fence[1] === "form";
      i++;
      const body: string[] = [];
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) { body.push(lines[i]!); i++; }
      i++; // closing fence
      if (isUpload) {
        // Body names which document(s) to upload; parsing is tolerant and falls
        // back to the journey's pending documents so the block never renders as
        // nothing once the message is complete (FB-1425).
        // "key: batch" is the many-files control, never a slot to resolve.
        if (uploadCtx && body.some((l) => /^\s*(?:-\s*)?key\s*:\s*batch\s*$/i.test(l))) {
          if (uploadCtx.onBatch && (uploadCtx.maxUploads === undefined || uploadsShown < uploadCtx.maxUploads)) {
            uploadsShown++;
            nodes.push(<BatchUpload key={k++} ctx={uploadCtx} />);
          }
          continue;
        }
        if (uploadCtx) {
          for (const dkey of resolveUploadKeys(body, uploadCtx)) {
            // FB-1565: one ask at a time. An agent that declares a per-message
            // cap shows at most that many upload controls, however many blocks
            // the model emitted; the extra documents are requested next turn.
            if (allowedUploads && !allowedUploads.has(dkey)) continue;
            if (uploadCtx.maxUploads !== undefined && uploadsShown >= uploadCtx.maxUploads) break;
            uploadsShown++;
            nodes.push(<ChatUpload key={k++} dkey={dkey} ctx={uploadCtx} />);
          }
        }
        // No ctx (still streaming) → render nothing for the block yet.
        continue;
      }
      if (isPay) {
        // `url:` (required), optional `amount:` and `label:`.
        const get = (k: string) => body.map((l) => l.match(new RegExp(`^\\s*${k}\\s*:\\s*(.+?)\\s*$`, "i"))).find(Boolean)?.[1];
        const purl = get("url");
        // A payment page is somewhere else by definition. Our own origin here means
        // the return URL -- the page the gateway sends the customer BACK to -- which
        // opens, reports them returned, and closes before they can pay.
        const external = (u: string) => {
          try { return new URL(u).origin !== window.location.origin; } catch { return false; }
        };
        if (purl && external(purl) && isPaymentUrl(purl))
          nodes.push(<RailItem key={k++}><ChatPay url={purl} amount={get("amount")} label={get("label")} onSelect={onSelect} locale={lang} /></RailItem>);
        continue;
      }
      if (isLocate) {
        // Optional `label: <cta text>` line; confirms send the pinned location.
        const labelLine = body.map((l) => l.match(/^\s*label\s*:\s*(.+?)\s*$/i)).find(Boolean);
        if (onSelect)
          nodes.push(
            <ChatLocate
              key={k++}
              label={labelLine ? labelLine[1] : undefined}
              locale={lang}
              onSelect={onSelect}
            />
          );
        continue;
      }
      if (isSelect) {
        // `title:` / `placeholder:` / `confirm:` lines, `group: <heading>` to open
        // a section, and `- Label` for each option.
        let sTitle: string | undefined;
        let sPlaceholder = "Choose an option";
        let sConfirm = "Continue";
        let sGroup: string | undefined;
        const sOptions: { label: string; group?: string }[] = [];
        for (const l of body) {
          const item = l.match(/^\s*-\s+(.*\S)\s*$/);
          const meta = l.match(/^\s*(title|placeholder|confirm|group)\s*:\s*(.+?)\s*$/i);
          if (item) sOptions.push({ label: item[1]!.trim(), group: sGroup });
          else if (meta) {
            const v = meta[2]!.trim();
            if (/^title$/i.test(meta[1]!)) sTitle = v;
            else if (/^placeholder$/i.test(meta[1]!)) sPlaceholder = v;
            else if (/^group$/i.test(meta[1]!)) sGroup = v;
            else sConfirm = v;
          }
        }
        if (onSelect && sOptions.length)
          nodes.push(
            <ChatSelect
              key={k++}
              options={sOptions}
              title={sTitle}
              placeholder={sPlaceholder}
              confirmLabel={sConfirm}
              onSelect={onSelect}
            />
          );
        continue;
      }
      if (isButtons) {
        // Each `- Label` line is an action button; tapping sends that label.
        const labels = body.map((l) => l.match(/^\s*-\s+(.*\S)\s*$/)).filter(Boolean).map((m) => m![1]!.trim());
        // The same wall the cards had. Sixty licensing authorities as chips
        // filled the screen twice and pushed the question out of sight, so a
        // long run of buttons collapses into the searchable dropdown too — the
        // customer types two letters instead of hunting through the pile.
        if (onSelect && isAPile(labels)) {
          nodes.push(
            <ChatCardSelect
              key={k++}
              cards={labels.map((l) => ({ title: l, attrs: [] }))}
              locale={lang}
              onSelect={onSelect}
            />
          );
          continue;
        }
        if (onSelect && labels.length) nodes.push(<ChatButtons key={k++} labels={labels} onSelect={onSelect} stacked={stackChoices} chosen={chosen} />);
        continue;
      }
      if (isForm) {
        // `title:` / `confirm:` lines, and `- key: Label | type | prefill` per field.
        let fTitle: string | undefined;
        let fConfirm = locale === "ar" ? "متابعة" : "Continue";
        const fFields: FormField[] = [];
        for (const l of body) {
          const item = l.match(/^\s*-\s+([\w.-]+)\s*:\s*(.+?)\s*$/);
          const meta = l.match(/^\s*(title|confirm)\s*:\s*(.+?)\s*$/i);
          if (item) {
            const [label, type, ...rest] = item[2]!.split("|").map((x) => x.trim());
            const value = rest.join(" | ").trim();
            fFields.push({ key: item[1]!.trim(), label: label || item[1]!, type: /^(email|tel|text)$/i.test(type ?? "") ? (type!.toLowerCase() as FormField["type"]) : "text", value: /^<.*>$/.test(value) ? "" : value });
          } else if (meta) {
            if (/^title$/i.test(meta[1]!)) fTitle = meta[2]!.trim();
            else fConfirm = meta[2]!.trim();
          }
        }
        if (onSelect && fFields.length) nodes.push(<RailItem key={k++}><ChatForm fields={fFields} title={fTitle} confirm={fConfirm} onSelect={onSelect} ar={locale === "ar"} /></RailItem>);
        continue;
      }
      if (isToggles) {
        // `title:` / `confirm:` / `style:` lines, and `- key: label` lines for
        // each switch. `style: checkbox` renders acknowledgment checkboxes.
        let tTitle: string | undefined;
        let tConfirms: string[] = ["Confirm"];
        let tVariant: "switch" | "checkbox" = "switch";
        let tDefaultOn = false;
        const tItems: { key: string; label: string; variant?: "switch" | "checkbox" }[] = [];
        let tCheckKeys = new Set<string>();
        let tSelect = "";
        let tOnKeys: string[] = [];
        for (const l of body) {
          const item = l.match(/^\s*-\s+([\w.-]+)\s*:\s*(.+?)\s*$/);
          const meta = l.match(/^\s*(title|confirm|style|default|checkboxes|select|on)\s*:\s*(.+?)\s*$/i);
          if (item) tItems.push({ key: item[1]!.trim(), label: item[2]!.trim() });
          else if (meta) {
            if (/^title$/i.test(meta[1]!)) tTitle = meta[2]!.trim();
            else if (/^style$/i.test(meta[1]!)) tVariant = /checkbox/i.test(meta[2]!) ? "checkbox" : "switch";
            else if (/^default$/i.test(meta[1]!)) tDefaultOn = /^(on|yes|true)$/i.test(meta[2]!.trim());
            else if (/^select$/i.test(meta[1]!)) tSelect = meta[2]!.trim().toLowerCase();
            else if (/^checkboxes$/i.test(meta[1]!)) tCheckKeys = new Set(meta[2]!.split(",").map((x) => x.trim()).filter(Boolean));
            else if (/^on$/i.test(meta[1]!)) tOnKeys = meta[2]!.split(",").map((x) => x.trim()).filter(Boolean);
            else tConfirms = meta[2]!.split("|").map((x) => x.trim()).filter(Boolean);
          }
        }
        for (const it of tItems) if (tCheckKeys.has(it.key)) it.variant = "checkbox";
        const tPickAny =
          tSelect === "any" ||
          (tSelect !== "all" && tVariant === "checkbox" && tCheckKeys.size === 0 && tItems.length >= 3 &&
            !tItems.some((it) => /\]\(|agree|accept|acknowledg|confirm|declar|undertak|I have read|أوافق|أقر|أتعهد/i.test(it.label)));
        if (onSelect && tItems.length) nodes.push(<RailItem key={k++}><ChatToggles items={tItems} title={tTitle} confirmLabels={tConfirms.length ? tConfirms : ["Confirm"]} variant={tVariant} defaultOn={tDefaultOn} onSelect={onSelect} pickAny={tPickAny} onKeys={tOnKeys} /></RailItem>);
        continue;
      }
      if (isSummary) {
        // A review card: `title:` line, `- Label: Value` rows, and an optional
        // `total: <amount>` line rendered as the emphasised footer.
        let sTitle: string | undefined;
        let sTotal: { label: string; value: string } | undefined;
        const sRows: { label: string; value: string }[] = [];
        for (const l of body) {
          const meta = l.match(/^\s*(title|total)\s*:\s*(.+?)\s*$/i);
          const row = l.match(/^\s*-\s+(.+?)\s*:\s*(.+?)\s*$/);
          if (meta && /^title$/i.test(meta[1]!)) sTitle = meta[2]!.trim();
          else if (meta) {
            const t = meta[2]!.trim();
            const split = t.match(/^(.+?)\s*:\s*(.+)$/);
            sTotal = split ? { label: split[1]!.trim(), value: split[2]!.trim() } : { label: lang === "ar" ? "الإجمالي" : "Total", value: t };
          } else if (row) sRows.push({ label: row[1]!.trim(), value: row[2]!.trim() });
        }
        if (sRows.length || sTotal) nodes.push(<RailItem key={k++}><ChatSummary title={sTitle} rows={sRows} total={sTotal} /></RailItem>);
        continue;
      }
      if (isMap) {
        // `emirate: <code>` + `bundle: <bundleId>` — the in-chat nearby-branches map.
        let mEmirate = "";
        let mBundle = "";
        for (const l of body) {
          const m = l.match(/^\s*(emirate|bundle)\s*:\s*(.+?)\s*$/i);
          if (m && /^emirate$/i.test(m[1]!)) mEmirate = m[2]!.trim().toUpperCase();
          else if (m) mBundle = m[2]!.trim();
        }
        // An emirate we cannot read is not a map: the model writes this block by
        // hand and sometimes writes "Dubai" where the code belongs (2026-10-19).
        // The name is understood; anything else shows nothing, rather than a red
        // "Couldn't load the map" over a branch list that is perfectly usable.
        const mCode = toEmirateCode(mEmirate);
        if (onSelect && mCode && mBundle) nodes.push(<ChatMap key={k++} emirate={mCode} bundle={mBundle} onSelect={onSelect} locale={lang} />);
        continue;
      }
      if (isCards) {
        const cards = parseCards(body);
        // Above this many, cards stop being a way to compare options and start
        // being a wall to scroll past. Ten box numbers still read well as cards;
        // twenty-one branches do not.
        if (cards.length > 12 && onSelect) {
          nodes.push(<RailItem key={k++}><ChatCardSelect cards={cards} locale={lang} onSelect={onSelect} /></RailItem>);
          continue;
        }
        if (cards.length) {
          nodes.push(
            <RailItem key={k++}>
            <div className="dlg-cards">
              {cards.map((c, ci) => {
                const selected = !!c.badge && /^\s*selected\s*$/i.test(c.badge);
                // A tappable card sends its title as the customer's choice, so the
                // user can pick by tapping instead of typing. The already-selected
                // card and any card rendered without a handler stay inert.
                const tappable = !!onSelect && !selected && !c.disabled;
                const cls =
                  `dlg-card-opt${selected ? " is-selected" : ""}${tappable ? " is-tappable" : ""}` +
                  (c.disabled ? " is-disabled" : "");
                const inner = (
                  <>
                    <div className="dlg-card-opt-head">
                      <span className="dlg-card-opt-title">{renderInline(c.title)}</span>
                      {c.badge ? (
                        <span className={`dlg-card-opt-badge${selected ? " is-selected" : ""}`}>
                          {selected ? (
                            <>
                              <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
                                <path d="M2.4 6.3l2.2 2.2 5-5.1" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                              </svg>
                              Selected
                            </>
                          ) : (
                            c.badge
                          )}
                        </span>
                      ) : null}
                    </div>
                    {c.desc ? <p className="dlg-card-opt-desc">{renderInline(c.desc)}</p> : null}
                    {c.attrs.length ? (
                      <div className="dlg-card-opt-attrs">
                        {c.attrs.map((a, ai) => (
                          <span className="dlg-card-opt-attr" key={ai}>
                            <span className="k">{a.label}</span>
                            {/* A value that cannot share the line with its label goes under
                                it. Length alone was the wrong test: a product code like
                                CEP30-NONUAE-SME-INTL is 21 characters of UNBREAKABLE token,
                                so it was squeezed against "key" and chopped mid-word, while
                                a 30-character phrase of short words wraps perfectly well. */}
                            <span className={`v${isOwnLineValue(a.value) ? " long" : ""}`}>{renderInline(a.value)}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {c.price ? <div className="dlg-card-opt-price">{c.price}</div> : null}
                    {c.priceNote ? <div className="dlg-card-opt-pricenote">{renderInline(c.priceNote)}</div> : null}
                  </>
                );
                return tappable ? (
                  <button type="button" className={cls} key={ci} onClick={() => onSelect!(c.title)} aria-label={`Choose ${c.title}`}>
                    {inner}
                  </button>
                ) : (
                  <div className={cls} key={ci}>
                    {inner}
                  </div>
                );
              })}
            </div>
            </RailItem>
          );
        }
      } else {
        // Plain fenced code block.
        nodes.push(<pre className="dlg-md-pre" key={k++}><code>{body.join("\n")}</code></pre>);
      }
      continue;
    }
    // Table: a header row followed by a |---|---| separator, then body rows.
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const header = splitRow(line);
      i += 2; // skip header + separator
      const rows: string[][] = [];
      while (i < lines.length && isTableRow(lines[i]!) && !isTableSep(lines[i]!)) {
        rows.push(splitRow(lines[i]!));
        i++;
      }
      nodes.push(
        <div className="dlg-md-tablewrap" key={k++}>
          <table className="dlg-md-table">
            <thead>
              <tr>{header.map((h, j) => <th key={j}>{renderInline(h)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {header.map((_, ci) => <td key={ci}>{renderInline(r[ci] ?? "")}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }
    // Horizontal rule: --- / *** on its own line (not a table separator — those
    // are consumed by the table branch above).
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      nodes.push(<hr key={k++} className="dlg-md-hr" />);
      i++;
      continue;
    }
    // Headings: #..#### — rendered as compact section titles inside the bubble.
    const h = line.match(/^\s*(#{1,4})\s+(.*)$/);
    if (h) {
      nodes.push(
        <div key={k++} className={`dlg-md-h dlg-md-h${h[1]!.length}`}>
          {renderInline(h[2]!)}
        </div>
      );
      i++;
      continue;
    }
    // Blockquote: consecutive "> " lines grouped into one quote block.
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quote.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i++;
      }
      nodes.push(
        <blockquote key={k++} className="dlg-md-quote">
          {quote.map((q, j) => (
            <React.Fragment key={j}>{j > 0 ? <br /> : null}{renderInline(q)}</React.Fragment>
          ))}
        </blockquote>
      );
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      nodes.push(
        <ul key={k++} className="dlg-md-list">
          {items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}
        </ul>
      );
    } else if (line.trim() === "") {
      i++;
    } else {
      // A paragraph ends at the next block, INCLUDING a fence. Without the fence
      // test a line like "1. Current trade / postal licence" followed straight by
      // ```upload (no blank line) swallowed the whole block, so the upload widget
      // rendered as literal backticks and `key: updated_trade_license` lost its
      // underscores to italics.
      const isBlock = (l: string) =>
        /^\s*```/.test(l) || /^\s*[-*]\s+/.test(l) || /^\s*(-{3,}|\*{3,})\s*$/.test(l) || /^\s*#{1,4}\s+/.test(l) || /^\s*>\s?/.test(l);
      // The first line is ALWAYS consumed, so this branch can never fail to
      // advance `i`. It reaches here having matched no earlier branch, which
      // includes a fence the block matcher rejected — a half-typed one mid-stream
      // (```s … ```sum) or an unrecognised type (```json). Testing isBlock before
      // taking anything left those spinning forever and locked up the tab.
      const para: string[] = [lines[i]!];
      i++;
      while (i < lines.length && lines[i]!.trim() !== "" && !isBlock(lines[i]!)) {
        para.push(lines[i]!);
        i++;
      }
      const paraText = para.join("\n").trim();
      // Skip a paragraph identical to the previous one (a cross-round re-emit).
      if (paraText && paraText === lastPara) continue;
      lastPara = paraText;
      nodes.push(
        <p key={k++} className="dlg-md-p">
          {para.map((pl, j) => (
            <React.Fragment key={j}>{j > 0 ? <br /> : null}{renderInline(pl)}</React.Fragment>
          ))}
        </p>
      );
    }
  }
  // MIRA 2.0: a set of choices that ends a message sits UNDER the bubble, as
  // the reference's rows do, not inside it. The words keep the bubble.
  const folded = foldRails(nodes);
  const last = folded[folded.length - 1];
  if (folded.length > 1 && React.isValidElement(last) && last.type === ChatButtons) {
    return (
      <>
        <div className="dlg-bubble-body">{folded.slice(0, -1)}</div>
        <div className="dlg-choices">{last}</div>
      </>
    );
  }
  return <>{folded}</>;
}
