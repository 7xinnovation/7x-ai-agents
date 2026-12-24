"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "next/navigation";
import {
  Camera,
  UploadSimple,
  CheckCircle,
  ArrowClockwise,
  FileText,
  Info,
  Warning,
} from "@phosphor-icons/react";
import { tr, evalCondition, type Locale, type LocalizedString } from "@dialog/config";
import { miraRootVars } from "@/lib/miraBrand";

/**
 * Mobile document-upload hand-off page (feedback FB-6). A desktop user scans the
 * case panel's QR code, which opens this page on their phone for a specific
 * conversation. It shows the same document slots and posts to the same
 * /api/upload endpoint, so uploads land on the exact case the agent is building;
 * the desktop panel polls the conversation and reflects them live.
 */

type PublicDoc = {
  key: string;
  label: LocalizedString;
  requirement: "mandatory" | "conditional" | "optional";
  condition?: string;
  acceptedFormats: string[];
  maxSizeMb: number;
};
type PublicJourney = { key: string; title: LocalizedString; steps: { key: string; documents: PublicDoc[] }[] };
type PublicAgent = {
  slug: string;
  name: string;
  locales: Locale[];
  theme: {
    brandName?: string;
    logoUrl?: string;
    fontFamily?: string;
    bodyFont?: string;
    headingFont?: string;
    colors: Record<string, string>;
  };
  documentsDisclaimer?: LocalizedString;
  journeys: PublicJourney[];
};
type CaseDoc = { key: string; status: string; fileName?: string; rejectionReason?: string };
type CaseState = { journeyKey: string | null; data: Record<string, unknown>; documents: CaseDoc[] };

/**
 * The document keys the chat has asked for, newest card last (FB-2505, 13 Dec
 * 2026). Production, 10 December: Mira showed a trade licence upload card
 * before the application was set on the case, and this page, which listed the
 * case's journey only, said there was nothing to upload. A slot the
 * conversation asked for is shown here too, whatever the journey says.
 */
function askedKeys(messages: { role: string; content: string }[]): string[] {
  const keys: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const block of m.content.match(/```[ \t]*upload[\s\S]*?```/gi) ?? [])
      for (const k of block.matchAll(/key:\s*([A-Za-z0-9_]+)/g)) if (!keys.includes(k[1]!)) keys.push(k[1]!);
  }
  return keys;
}

const STR = {
  en: {
    title: "Upload your documents",
    subtitle: "Add the documents for your application. They sync back to your session automatically.",
    takePhoto: "Take photo",
    upload: "Upload file",
    uploading: "Uploading…",
    replace: "Replace",
    optional: "optional",
    upTo: "up to",
    allDone: "All documents received. You can return to your other device.",
    notFound: "This upload link is no longer valid. Please scan the QR code again from your session.",
    noDocs: "There are no documents to upload for this application yet.",
    done: "Received",
  },
  ar: {
    title: "ارفع مستنداتك",
    subtitle: "أضف مستندات طلبك. تتم مزامنتها مع جلستك تلقائياً.",
    takePhoto: "التقاط صورة",
    upload: "رفع ملف",
    uploading: "جارٍ الرفع…",
    replace: "استبدال",
    optional: "اختياري",
    upTo: "حتى",
    allDone: "تم استلام جميع المستندات. يمكنك العودة إلى جهازك الآخر.",
    notFound: "رابط الرفع هذا لم يعد صالحاً. يرجى مسح رمز QR مرة أخرى من جلستك.",
    noDocs: "لا توجد مستندات لرفعها لهذا الطلب بعد.",
    done: "تم الاستلام",
  },
} as const;

// The engine's own evaluator. The copy that used to stand here shared the embed
// widget's gap: no numeric form, so a partner's documents never surfaced here.
const condHolds = evalCondition;

/**
 * The conversation's token (lib/conversationToken), from the QR code.
 *
 * The desktop widget puts it in the link's FRAGMENT (#t=…), which the phone's
 * browser keeps to itself: it is never sent to a server or written to a log.
 * Every request this page makes presents it, because the conversation's id in
 * the path is a name, not a key — a link without the token opens nothing.
 */
function linkToken(): string {
  if (typeof window === "undefined") return "";
  try {
    return new URLSearchParams(window.location.hash.replace(/^#/, "")).get("t") ?? "";
  } catch {
    return "";
  }
}
const withToken = (init: RequestInit = {}): RequestInit => {
  const t = linkToken();
  if (!t) return init;
  const headers = new Headers(init.headers);
  headers.set("X-Conversation-Token", t);
  return { ...init, headers };
};

export default function MobileUploadPage() {
  const params = useParams<{ agent: string; cid: string }>();
  const slug = String(params.agent);
  const cid = String(params.cid);
  const [agent, setAgent] = useState<PublicAgent | null>(null);
  const [cs, setCs] = useState<CaseState | null>(null);
  const [asked, setAsked] = useState<string[]>([]);
  const [locale, setLocale] = useState<Locale>("en");
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [notFound, setNotFound] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [ar, cr] = await Promise.all([
          // The document slots of THIS conversation's agent; the public config
          // no longer lists them (see app/api/agents/[agent]/route.ts).
          fetch(`/api/agents/${encodeURIComponent(slug)}?view=upload&conversation=${encodeURIComponent(cid)}`, withToken()),
          fetch(`/api/conversations/${encodeURIComponent(cid)}`, withToken()),
        ]);
        if (!alive) return;
        if (ar.ok) setAgent(await ar.json());
        if (cr.ok && ar.ok) {
          const d = await cr.json();
          setCs(d.case);
          setAsked(askedKeys(d.messages ?? []));
          if (d.locale === "ar" || d.locale === "en") setLocale(d.locale);
        } else {
          setNotFound(true);
        }
      } catch {
        if (alive) setNotFound(true);
      } finally {
        if (alive) setLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug, cid]);

  /**
   * KEEP UP WITH THE CONVERSATION (FB-2505). The page used to read the case
   * once, so a phone opened before the documents step (or before the partner
   * count, which decides the partners' slots) stayed empty for good. Re-read
   * every few seconds while the page is visible and nothing is uploading.
   */
  useEffect(() => {
    if (notFound) return;
    const id = setInterval(async () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (uploadingKey) return;
      try {
        const cr = await fetch(`/api/conversations/${encodeURIComponent(cid)}`, withToken());
        if (!cr.ok) return;
        const d = await cr.json();
        if (d.case) setCs(d.case);
        setAsked(askedKeys(d.messages ?? []));
      } catch {
        /* the next tick tries again */
      }
    }, 5000);
    return () => clearInterval(id);
  }, [cid, notFound, uploadingKey]);

  const docSlots = useMemo(() => {
    if (!agent || !cs) return [];
    const j = cs.journeyKey ? agent.journeys.find((x) => x.key === cs.journeyKey) : undefined;
    const byKey = new Map(cs.documents.map((d) => [d.key, d]));
    const own = j ? j.steps.flatMap((s) => s.documents) : [];
    // A slot the chat asked for that the case's journey does not list (or no
    // journey yet): found across the agent's journeys, as /api/upload does.
    const extra: PublicDoc[] = [];
    for (const k of [...asked, ...byKey.keys()]) {
      if (own.some((d) => d.key === k) || extra.some((d) => d.key === k)) continue;
      const found = agent.journeys.flatMap((x) => x.steps.flatMap((s) => s.documents)).find((d) => d.key === k);
      if (found) extra.push(found);
    }
    return [...own, ...extra]
      .filter((d) => condHolds(d.condition, cs.data) || byKey.has(d.key) || asked.includes(d.key))
      .map((d) => ({
        ...d,
        status: byKey.get(d.key)?.status ?? "pending",
        fileName: byKey.get(d.key)?.fileName,
        rejectionReason: byKey.get(d.key)?.rejectionReason,
      }));
  }, [agent, cs, asked]);

  const upload = useCallback(
    async (key: string, file: File) => {
      setUploadingKey(key);
      try {
        const fd = new FormData();
        fd.append("agentSlug", slug);
        fd.append("conversationId", cid);
        fd.append("key", key);
        fd.append("file", file);
        const res = await fetch("/api/upload", withToken({ method: "POST", body: fd }));
        const json = await res.json();
        if (json.case) setCs(json.case);
      } catch {
        /* ignore — the slot stays pending so the user can retry */
      } finally {
        setUploadingKey(null);
      }
    },
    [slug, cid]
  );

  const t = STR[locale];
  const dir = locale === "ar" ? "rtl" : "ltr";
  // MIRA 2.0: the page wears Mira's palette; the entity keeps its logo in the header.
  const rootStyle = miraRootVars() as React.CSSProperties;

  const allDone = docSlots.length > 0 && docSlots.every((d) => d.status === "uploaded" || d.status === "accepted");

  return (
    <div className="dlg-root dlg-m" style={rootStyle} dir={dir}>
      <header className="dlg-m-head">
        {agent?.theme.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="dlg-header-logo" src={agent.theme.logoUrl} alt={agent.theme.brandName || agent.name} />
        ) : (
          <span className="dlg-m-brand">{agent?.theme.brandName || agent?.name || ""}</span>
        )}
      </header>

      <main className="dlg-m-body">
        {!loaded ? (
          <div className="dlg-m-note">
            <ArrowClockwise size={18} weight="bold" className="spin" />
          </div>
        ) : notFound || !agent ? (
          <div className="dlg-m-note">{t.notFound}</div>
        ) : (
          <>
            <h1 className="dlg-m-title">{t.title}</h1>
            <p className="dlg-m-sub">{t.subtitle}</p>
            {agent.documentsDisclaimer ? (
              <div className="dlg-doc-disclaimer">
                <Info size={15} weight="fill" />
                <span>{tr(agent.documentsDisclaimer, locale)}</span>
              </div>
            ) : null}

            {docSlots.length === 0 ? (
              <div className="dlg-m-note">{t.noDocs}</div>
            ) : (
              <div className="dlg-m-slots">
                {docSlots.map((d) => {
                  const uploaded = d.status === "uploaded" || d.status === "accepted";
                  const busy = uploadingKey === d.key;
                  const accept = d.acceptedFormats.map((f) => "." + f).join(",");
                  return (
                    <div className="dlg-m-slot" key={d.key}>
                      <div className="dlg-docslot-head">
                        <span className="dlg-docslot-name">
                          <FileText size={15} weight="regular" /> {tr(d.label, locale)}
                          {d.requirement === "optional" ? <em> ({t.optional})</em> : null}
                        </span>
                        {uploaded ? (
                          <span className="dlg-doc-status uploaded">
                            <CheckCircle size={13} weight="fill" /> {t.done}
                          </span>
                        ) : null}
                      </div>
                      {uploaded ? (
                        <div className="dlg-m-fname">{d.fileName}</div>
                      ) : (
                        <div className="dlg-m-actions">
                          <label className="dlg-upload">
                            <Camera size={15} weight="bold" /> {t.takePhoto}
                            <input
                              type="file"
                              hidden
                              disabled={busy}
                              accept="image/*"
                              capture="environment"
                              onChange={(e) => e.target.files?.[0] && upload(d.key, e.target.files[0])}
                            />
                          </label>
                          <label className={`dlg-upload ghost ${busy ? "busy" : ""}`}>
                            {busy ? (
                              <>
                                <ArrowClockwise size={14} weight="bold" className="spin" /> {t.uploading}
                              </>
                            ) : (
                              <>
                                <UploadSimple size={15} weight="bold" /> {t.upload}
                              </>
                            )}
                            <input
                              type="file"
                              hidden
                              disabled={busy}
                              accept={accept}
                              onChange={(e) => e.target.files?.[0] && upload(d.key, e.target.files[0])}
                            />
                          </label>
                        </div>
                      )}
                      <div className="dlg-m-hint">
                        {d.acceptedFormats.join(", ").toUpperCase()} · {t.upTo} {d.maxSizeMb}MB
                      </div>
                      {d.status === "rejected" && d.rejectionReason ? (
                        <div className="dlg-docslot-error">
                          <Warning size={13} weight="fill" /> {d.rejectionReason}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}

            {allDone ? (
              <div className="dlg-m-done">
                <CheckCircle size={20} weight="fill" /> {t.allDone}
              </div>
            ) : null}
          </>
        )}
      </main>
    </div>
  );
}
