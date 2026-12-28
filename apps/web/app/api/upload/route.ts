import { NextRequest, NextResponse } from "next/server";
import {
  setDocument,
  setField,
  recomputeReadiness,
  resolveAdapters,
  adapterContext,
  extractFieldsFromDocument,
  DOC_TYPE_LABELS,
  classifyDocumentIntoSlot,
} from "@dialog/core";
import { BATCH_KEY, BATCH_LOG_KEY, UPLOAD_MODE_KEY, batchCandidates, assignPartnerSlot, slotByFormat, type BatchLog } from "@/lib/batchUpload";
import { getDb, documents as documentsTable, conversations } from "@dialog/db";
import { eq } from "drizzle-orm";
import type { DocumentRequirement } from "@dialog/config";
import { getAgentBySlug } from "@/lib/agents";
import { mayUseConversation } from "@/lib/conversationAccess";
import { ensureAdapters } from "@/lib/registry";
import { getCase, mutateCase, audit } from "@/lib/conversation";
import { acceptedDocTypes, expiredForSlot } from "@/lib/documentSlots";
import { fillCatalogueTwins } from "@/lib/documentTwinsFill";
import { entityMismatch, expiredLicence, formatGulfDate, partnerDocumentCheck, partnerSlot, partnerIndexByName, ownerDocumentCheck, PARTNER_NAMES_KEY, NAME_CONFLICT_DOC_KEY } from "@/lib/docIdentity";

/** Case-data bookkeeping key: which fields each document's extraction filled. */
const DOC_FIELDS_KEY = "__doc_fields";
/** A company-name disagreement awaiting the customer's answer. */
const NAME_CONFLICT_KEY = "__name_conflict";
/** The fields that can hold a company name, for the audit line below. */
const NAME_FIELDS_FOR_AUDIT = ["company_name", "company_name_ar", "trade_name_en", "trade_name_ar"] as const;

/** Owner document slots, and the partner slot each one satisfies. */
const OWNER_TO_PARTNER: Record<string, string> = {
  emirates_id: "emirates_id",
  owner_emirates_id: "emirates_id",
  owner_passport: "passport",
  passport: "passport",
};

/**
 * One card, one upload — mirror an identity document between the owner slot and
 * the matching partner slot, in EITHER direction.
 *
 * The owner is very often also partner 1, and their Emirates ID is one card.
 * Asked for it as "the owner's" and then again as "Partner 1's", the customer
 * uploads the same file twice and is right to find that stupid.
 *
 * Both directions matter. Mirroring only owner → partner left the reverse case
 * untouched: upload partner 1's card first and the owner slot is still empty, so
 * it gets asked for anyway. Whichever arrives first now fills the other.
 *
 * Returns the updated case and which slot it filled, or null. Best-effort: a
 * failure here costs a duplicate upload request, so it must never fail the
 * upload itself.
 */
async function mirrorIdentityDoc(
  definition: Parameters<typeof setDocument>[0],
  caseId: string,
  key: string,
  fileName: string,
  extracted: Record<string, unknown>
): Promise<{ state: Awaited<ReturnType<typeof mutateCase>>; filled: string } | null> {
  try {
    const fresh = await getCase(caseId);
    const data = (fresh?.state.data ?? {}) as Record<string, unknown>;

    /**
     * Which partner is the owner?
     *
     * Worked out from the CASE first, not from the document. An Emirates ID card
     * often yields a number and no readable name -- the audit log shows
     * emirates_id uploads extracting owner_emirates_id and nothing else -- so a
     * mirror that waited for a name on the document never fired, and the
     * customer was asked for the same card twice.
     *
     * Three ways, cheapest first: the owner's name against the partner names on
     * the licence; the Emirates ID number the document DID yield; then the name,
     * if there was one.
     */
    const ownerIndex = (): number | null => {
      const ownerName = ["owner_name", "owner_name_ar"]
        .map((k) => data[k])
        .find((v): v is string => typeof v === "string" && v.trim().length > 1);
      if (ownerName) {
        const byName = partnerIndexByName(data, ownerName);
        if (byName) return byName;
      }
      const eid = String(extracted.owner_emirates_id ?? data.owner_emirates_id ?? "").replace(/\D/g, "");
      if (eid.length === 15) {
        for (let i = 1; i <= 12; i++) {
          if (String(data[`partner_${i}_emirates_id`] ?? "").replace(/\D/g, "") === eid) return i;
        }
      }
      const docName = ["owner_name", "owner_name_ar", "full_name", "name"]
        .map((k) => extracted[k])
        .find((v): v is string => typeof v === "string" && v.trim().length > 1);
      return docName ? partnerIndexByName(data, docName) : null;
    };

    let target: string | null = null;
    const ownerKind = OWNER_TO_PARTNER[key];
    if (ownerKind) {
      const index = ownerIndex();
      if (index) target = `partner_${index}_${ownerKind}`;
    } else {
      // A partner document, where that partner IS the owner, fills the owner slot.
      const slot = partnerSlot(key);
      if (slot && (slot.kind === "emirates_id" || slot.kind === "passport")) {
        if (ownerIndex() === slot.index) target = slot.kind === "emirates_id" ? "emirates_id" : "owner_passport";
      }
    }
    if (!target || target === key) return null;

    const already = fresh?.state.documents.find((d) => d.key === target);
    if (already && (already.status === "uploaded" || already.status === "accepted")) return null;
    const state = await mutateCase(caseId, (st) =>
      setDocument(definition, st, { key: target!, status: "uploaded", fileName })
    );
    return { state, filled: target };
  } catch {
    return null;
  }
}

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Inline document upload (PRD: upload as an inline action with clear status).
 * Validates format/size against the journey's document matrix, stores via the
 * storage adapter, updates the case (uploaded/rejected with reason), persists,
 * and audits. Returns the updated case so the case-builder panel re-renders.
 */
export async function POST(req: NextRequest) {
  const form = await req.formData();
  const agentSlug = String(form.get("agentSlug") ?? "");
  const conversationId = String(form.get("conversationId") ?? "");
  let key = String(form.get("key") ?? "");
  const file = form.get("file");

  if (!agentSlug || !conversationId || !key || !(file instanceof File)) {
    return NextResponse.json({ error: "missing_fields" }, { status: 400 });
  }

  // A document lands on a case only from that conversation's holder: the widget
  // sends the conversation's token in its header, the phone upload page (which
  // got it from the QR code) the same way or as a form field (pentest 2026-12,
  // same root cause as 7X-F27 — quoting an id used to be enough to put a file
  // on somebody else's application).
  if (!(await mayUseConversation(req, conversationId, form.get("conversationToken")))) {
    return NextResponse.json({ error: "conversation_not_found" }, { status: 404 });
  }

  const agent = await getAgentBySlug(agentSlug);
  if (!agent) return NextResponse.json({ error: "agent_not_found" }, { status: 404 });

  const caseRow = await getCase(conversationId);
  if (!caseRow) return NextResponse.json({ error: "conversation_not_found" }, { status: 404 });

  /**
   * "UPLOAD ALL AT ONCE": THE FILE NAMES ITS OWN SLOT (lib/batchUpload).
   *
   * Only the slot is decided here. From the line after this block the file is
   * a single upload to that slot like any other — same type gate, same
   * extraction, same expiry and identity checks — so a batch cannot let in
   * anything one-at-a-time would refuse.
   */
  let batchPlaced: string | null = null;
  if (key === BATCH_KEY) {
    // English labels: they are read by the classifier, never shown.
    const candidates = batchCandidates(agent.definition, caseRow.state, "en");
    let choice: Awaited<ReturnType<typeof classifyDocumentIntoSlot>> = { key: null };
    const byFormat = slotByFormat(agent.definition, caseRow.state, file.name, candidates);
    if (byFormat) choice = { key: byFormat, why: "placed by its format" };
    else try {
      choice = await classifyDocumentIntoSlot({
        fileName: file.name,
        contentType: file.type || "application/octet-stream",
        bytes: new Uint8Array(await file.arrayBuffer()),
        candidates,
      });
    } catch (e) {
      choice = { key: null, why: e instanceof Error ? e.message : "classification failed" };
    }
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "batch_upload_placed",
      payload: { fileName: file.name, key: choice.key, holderName: choice.holderName ?? null, why: choice.why ?? null, candidates: candidates.map((c) => c.key) },
    });
    if (!choice.key) {
      const state = await mutateCase(caseRow.caseId, (st) => {
        const log = ((st.data as Record<string, unknown>)[BATCH_LOG_KEY] as BatchLog | undefined) ?? { placed: [], unplaced: [] };
        return { ...st, data: { ...st.data, [BATCH_LOG_KEY]: { ...log, unplaced: [...log.unplaced, { file: file.name, why: choice.why }] } } };
      });
      return NextResponse.json({ case: state, batch: { placed: null, why: choice.why ?? null } });
    }
    // The partner is settled under the row lock, against what the rest of the
    // batch has already reserved — see assignPartnerSlot.
    let placedKey = choice.key;
    await mutateCase(caseRow.caseId, (st) => {
      const data = st.data as Record<string, unknown>;
      const log = (data[BATCH_LOG_KEY] as BatchLog | undefined) ?? { placed: [], unplaced: [] };
      placedKey = assignPartnerSlot(choice.key!, choice.holderName, data, st.documents, log.placed.map((p) => p.key));
      return { ...st, data: { ...st.data, [BATCH_LOG_KEY]: { ...log, placed: [...log.placed, { file: file.name, key: placedKey }] } } };
    });
    key = placedKey;
    batchPlaced = placedKey;
  } else if ((caseRow.state.data as Record<string, unknown>)[UPLOAD_MODE_KEY] === "batch") {
    /**
     * A single file in batch mode — a Replace on a refused card, say — is
     * logged like a batch file, so its turn is reported the batch way (what is
     * in, what is still missing) rather than "next, the MOA". It also lets the
     * chat route tell an upload the customer made from a slot the server
     * filled itself (the CEP30 twin), which in batch mode needs no reply at all.
     */
    await mutateCase(caseRow.caseId, (st) => {
      const log = ((st.data as Record<string, unknown>)[BATCH_LOG_KEY] as BatchLog | undefined) ?? { placed: [], unplaced: [] };
      return { ...st, data: { ...st.data, [BATCH_LOG_KEY]: { ...log, placed: [...log.placed, { file: file.name, key }] } } };
    });
  }

  // Locate the document requirement across the agent's journeys.
  let req_: DocumentRequirement | undefined;
  /** The journey this slot belongs to — needed when the case has not picked one yet. */
  let reqJourney: string | undefined;
  for (const j of agent.definition.journeys)
    for (const s of j.steps) {
      const found = s.documents.find((d) => d.key === key);
      if (found) { req_ = found; reqJourney = j.key; }
    }
  if (!req_) return NextResponse.json({ error: "unknown_document" }, { status: 400 });

  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  const sizeMb = file.size / (1024 * 1024);

  // Validate, recording a rejection on the case if it fails (never a silent fail).
  let reason: string | null = null;
  if (!req_.acceptedFormats.map((f) => f.toLowerCase()).includes(ext)) {
    reason = `Unsupported format ".${ext}". Accepted: ${req_.acceptedFormats.join(", ").toUpperCase()}.`;
  } else if (sizeMb > req_.maxSizeMb) {
    reason = `File is ${sizeMb.toFixed(1)}MB, over the ${req_.maxSizeMb}MB limit.`;
  }

  ensureAdapters();
  const adapters = resolveAdapters(agent.definition);

  if (reason) {
    const state = await mutateCase(caseRow.caseId, (fresh) =>
      setDocument(agent.definition, fresh, {
        key,
        status: "rejected",
        fileName: file.name,
        rejectionReason: reason,
      })
    );
    return NextResponse.json({ case: state, slot: key, rejected: true, reason });
  }

  // Read the bytes once — used for both storage and field extraction.
  const bytes = new Uint8Array(await file.arrayBuffer());

  // Store via the configured storage adapter.
  let storageKey = `inline://${caseRow.caseId}/${key}/${file.name}`;
  if (adapters.storage) {
    const sctx = adapterContext(agent.definition, agent.definition.integrations.storage);
    const res = await adapters.storage.put(sctx, {
      caseId: caseRow.caseId,
      key,
      fileName: file.name,
      bytes,
      contentType: file.type || "application/octet-stream",
    });
    storageKey = res.storageKey;
  }

  // Documents-first auto-fill: read the document with a vision model BEFORE
  // recording it, so an expired identity document can be rejected up front and
  // journey fields can be pre-filled from a valid one. Best-effort — extraction
  // failure never blocks the upload itself.
  const sessionLocale = ((await getDb().query.conversations.findFirst({ where: eq(conversations.id, conversationId) }))?.locale ?? agent.definition.locales?.[0] ?? "en") as "en" | "ar";
  const reqLabel = typeof req_.label === "string" ? req_.label : (req_.label[sessionLocale] ?? req_.label.en ?? key);
  let extraction: Awaited<ReturnType<typeof extractFieldsFromDocument>> = { values: {} };
  let extractionError: string | null = null;
  const journeyForExtraction = caseRow.state.journeyKey || reqJourney;
  try {
    extraction = await extractFieldsFromDocument({
      agent: agent.definition,
      /**
       * READ IT AGAINST THE JOURNEY THE SLOT BELONGS TO, NOT THE ONE THE CASE
       * HAPPENS TO BE ON.
       *
       * extractFieldsFor takes its field list from the case's journey and
       * returns [] when there isn't one — and an empty field list makes the
       * extractor return `{}` without ever looking at the document. No error,
       * no audit, nothing: the file is stored, ticked green, and not one value
       * is read from it.
       *
       * 16 September, a signed-in EPGL applicant: the company came off their
       * UAE PASS profile, the assistant offered the licence upload straight
       * away — before calling set_journey — and an EXPIRED 2021 trade licence
       * went in unread and was accepted. The expiry check had nothing to check
       * (`expiredLicence` reads the extracted values), so the only thing that
       * questioned the file was the model noticing the word "old" in its
       * filename. Both uploads in that conversation audit as `extracted: []`.
       *
       * The slot itself always knows its journey — this route already found the
       * requirement by walking every journey to get here — so use that when the
       * case has not chosen one yet.
       */
      state: { ...caseRow.state, journeyKey: journeyForExtraction ?? null },
      locale: sessionLocale,
      fileName: file.name,
      contentType: file.type || "application/octet-stream",
      bytes,
      expected: { key, label: reqLabel },
    });
  } catch (e) {
    /* extraction is best-effort — but never silent again: see below. */
    extractionError = e instanceof Error ? e.message : "unknown error";
  }

  /**
   * A DOCUMENT THAT YIELDED NOTHING IS NOT A DOCUMENT THAT WAS READ.
   *
   * Every check downstream of here — the expiry, the entity match, the partner
   * identity — works off `extraction.values`. An empty one silently turns all
   * of them into no-ops, and the upload still goes green. The only trace it
   * left was `extracted: []` buried in a later audit line, which reads exactly
   * like a document that legitimately printed nothing we wanted.
   *
   * So say it plainly, with the reason: threw, no journey to read against, or
   * read and found nothing.
   */
  if (!Object.keys(extraction.values ?? {}).length) {
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "document_not_read",
      payload: {
        key,
        fileName: file.name,
        reason: extractionError
          ? `extraction failed: ${extractionError}`
          : !journeyForExtraction
            ? "no journey to read the document against"
            : "the model returned no values",
        journeyKey: journeyForExtraction ?? null,
        docType: extraction.docType ?? null,
      },
    });
  }

  /**
   * AN IDENTITY CARD WE COULD NOT READ AT ALL IS NOT ACCEPTED (24 Dec 2026).
   *
   * The staging retest of the plant photo: the classifier returned no type and
   * no values at all, so the `other` refusal below never fired and the plant
   * went in as the representative's Emirates ID. On an identity slot, a read
   * that ran and found nothing — no type, no fields, no name — is refused with
   * a request for a clearer copy. A read that FAILED (threw) is not: that is
   * our outage, not the customer's file, and the review team backstops it.
   */
  {
    const acceptedHere = acceptedDocTypes(key, reqLabel);
    const idSlot = Boolean(acceptedHere?.includes("emirates_id") || acceptedHere?.includes("passport"));
    const readNothing =
      !extractionError &&
      Boolean(journeyForExtraction) &&
      !extraction.docType &&
      !Object.keys(extraction.values ?? {}).length &&
      !extraction.holderName;
    if (idSlot && readNothing) {
      const idName = acceptedHere!.includes("emirates_id")
        ? sessionLocale === "ar" ? "هوية إماراتية" : "an Emirates ID"
        : sessionLocale === "ar" ? "جواز سفر" : "a passport";
      const unreadReason =
        sessionLocale === "ar"
          ? `لم نتمكن من قراءة ${idName} من هذا الملف. يرجى رفع صورة أو نسخة واضحة من "${reqLabel}".`
          : `We couldn't read ${idName} from this file. Please upload a clear photo or scan of the "${reqLabel}".`;
      const state = await mutateCase(caseRow.caseId, (fresh) =>
        setDocument(agent.definition, fresh, { key, status: "rejected", fileName: file.name, rejectionReason: unreadReason })
      );
      await audit({
        agentId: agent.id,
        conversationId,
        actor: "system",
        action: "document_rejected_wrong_type",
        payload: { key, fileName: file.name, classified: null, reason: "identity slot, nothing read" },
      });
      return NextResponse.json({ case: state, slot: key, rejected: true, reason: unreadReason });
    }
  }

  // Document TYPE validation (Round-1-internal FB-1443/1449/1451/1452/1455):
  // when the slot maps to a known document family and the vision model
  // confidently classified the file as something else (another official doc, a
  // business card, or an unrecognised file), REJECT the upload with a clear
  // reason and apply none of its data. Classification failures (no docType) are
  // not rejected — extraction stays best-effort and the review team backstops.
  /**
   * `other` IS A CLASSIFICATION FAILURE, NOT A VERDICT.
   *
   * The line above says classification failures are not rejected, and `other`
   * is one: it is what the classifier returns when the taxonomy has no name for
   * the document, not when it has recognised something else. Treating it as a
   * mismatch produced "This file looks like a Unrecognised document, not the
   * requested X" — twice now, both times for a correct file the taxonomy simply
   * does not cover (the SME certificate in October, the Principal Licensee
   * Contract on 2 November, which stopped the outsourcing permit dead).
   *
   * A POSITIVE mismatch still refuses: a passport dropped into the trade licence
   * slot is classified `passport`, and that is a recognition, not a shrug.
   */
  const accepted = acceptedDocTypes(key, reqLabel);
  /**
   * EXCEPT ON AN IDENTITY CARD (23 Dec 2026). The taxonomy has a name for an
   * Emirates ID and a passport, so `other` there is not a gap in the list — it is
   * the classifier saying "this is not an ID". A tester put a photo of a plant
   * into the representative's Emirates ID slot and it was accepted, followed by a
   * details card of blanks. The exemption above is for documents the taxonomy
   * cannot name; an ID it can.
   */
  const identitySlot = Boolean(accepted?.includes("emirates_id") || accepted?.includes("passport"));
  if (
    accepted &&
    extraction.docType &&
    (extraction.docType !== "other" || identitySlot) &&
    !accepted.includes(extraction.docType)
  ) {
    const typeLabel = DOC_TYPE_LABELS[extraction.docType][sessionLocale];
    const notAnId = extraction.docType === "other";
    const idName = accepted.includes("emirates_id")
      ? sessionLocale === "ar" ? "هوية إماراتية" : "an Emirates ID"
      : sessionLocale === "ar" ? "جواز سفر" : "a passport";
    const mismatchReason = notAnId
      ? sessionLocale === "ar"
        ? `لا يبدو أن هذا الملف ${idName}. يرجى رفع صورة أو نسخة واضحة من "${reqLabel}".`
        : `This file doesn't look like ${idName}. Please upload a clear photo or scan of the "${reqLabel}".`
      : sessionLocale === "ar"
        ? `الملف المرفوع يبدو أنه ${typeLabel} وليس "${reqLabel}". يرجى رفع المستند الصحيح.`
        : `This file looks like a ${typeLabel}, not the requested "${reqLabel}". Please upload the correct document.`;
    const state = await mutateCase(caseRow.caseId, (fresh) =>
      setDocument(agent.definition, fresh, {
        key,
        status: "rejected",
        fileName: file.name,
        rejectionReason: mismatchReason,
      })
    );
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "document_rejected_wrong_type",
      payload: { key, fileName: file.name, classified: extraction.docType },
    });
    return NextResponse.json({ case: state, slot: key, rejected: true, reason: mismatchReason });
  }

  // An identity document for somebody this licence does not name is REFUSED, not
  // remarked upon. A stranger's Emirates ID used to be accepted with a note that
  // the name did not seem to appear on the licence -- the card stayed on the
  // case, its number filled the owner's field, and the application carried
  // somebody else's identity into Salesforce.
  const ownerKind = OWNER_TO_PARTNER[key];
  if (ownerKind) {
    const verdict = ownerDocumentCheck(
      (caseRow.state.data ?? {}) as Record<string, unknown>,
      extraction.values ?? {},
      ownerKind === "passport" ? "passport" : "Emirates ID",
      { holderName: extraction.holderName }
    );
    if (verdict.reject) {
      const state = await mutateCase(caseRow.caseId, (fresh) =>
        setDocument(agent.definition, fresh, {
          key,
          status: "rejected",
          fileName: file.name,
          rejectionReason: verdict.reject!,
        })
      );
      await audit({
        agentId: agent.id,
        conversationId,
        actor: "system",
        action: "document_rejected_wrong_person",
        payload: { key, fileName: file.name },
      });
      return NextResponse.json({ case: state, slot: key, rejected: true, reason: verdict.reject });
    }
  }

  // An EXPIRED trade licence stops the application. The client's rule, and the
  // right place for it is here: the licence copy is the evidence, so this is the
  // moment we can see the date rather than take it from the conversation. Refusing
  // at submission instead would be after the customer had done all the work.
  /**
   * The licence's OWN printed expiry, read as a fact about the file rather than
   * as a field of the application. `license_expiry_date` is what the model was
   * asked to map into the case and it can legitimately come back empty — on an
   * Initial Approval, say — while `__document_expiry_date` is asked of every
   * document there is. Either one being in the past is the same refusal.
   */
  const printedExpiry =
    extraction.docType === "trade_license" && extraction.docExpiryDate
      ? { license_expiry_date: extraction.docExpiryDate }
      : {};
  const stale = expiredLicence({ ...printedExpiry, ...(extraction.values ?? {}) });
  if (stale) {
    const on = formatGulfDate(stale.expiredOn);
    const reason =
      sessionLocale === "ar"
        ? `الرخصة التجارية في هذا المستند منتهية الصلاحية بتاريخ ${on}. لا يمكن متابعة الطلب برخصة منتهية — يرجى تجديد الرخصة ورفع نسخة سارية.`
        : `The trade licence in this document expired on ${on}. An application cannot proceed on an expired licence — please renew it and upload a valid copy.`;
    const state = await mutateCase(caseRow.caseId, (fresh) =>
      setDocument(agent.definition, fresh, {
        key,
        status: "rejected",
        fileName: file.name,
        rejectionReason: reason,
      })
    );
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "document_rejected_expired_licence",
      payload: { key, fileName: file.name, expiredOn: on, field: stale.field },
    });
    return NextResponse.json({ case: state, slot: key, rejected: true, reason });
  }

  // Cross-check against the entity already on the application: the right KIND of
  // document for the WRONG company must not be accepted either.
  const conflict = entityMismatch(caseRow.state.data ?? {}, extraction.values ?? {}, { documentKey: key });
  /**
   * WHAT THE CHECK DECIDED, AND WHAT IT HAD TO DECIDE IT ON.
   *
   * FB-1722 took three reproductions to explain because the only evidence a
   * document had been checked was the absence of a complaint. Recorded on every
   * upload now: the names we held, the names the document yielded, and the
   * verdict. A document that went through because it named nobody looks
   * completely different here from one that went through because it matched.
   */
  await audit({
    agentId: agent.id,
    conversationId,
    actor: "system",
    action: "document_entity_check",
    payload: {
      key,
      fileName: file.name,
      verdict: conflict?.severity ?? "clear",
      holderName: extraction.holderName ?? null,
      heldNames: NAME_FIELDS_FOR_AUDIT.map((f) => (caseRow.state.data ?? {})[f]).filter(Boolean).slice(0, 4),
      documentNames: NAME_FIELDS_FOR_AUDIT.map((f) => (extraction.values ?? {})[f]).filter(Boolean).slice(0, 4),
    },
  }).catch(() => {});
  if (conflict?.severity === "block") {
    const reason =
      sessionLocale === "ar"
        ? `بيانات هذا المستند لا تطابق الشركة المسجلة في هذا الطلب. يرجى رفع مستند الشركة نفسها، أو تصحيح البيانات أولاً.`
        : conflict.reason;
    const state = await mutateCase(caseRow.caseId, (fresh) =>
      setDocument(agent.definition, fresh, {
        key,
        status: "rejected",
        fileName: file.name,
        rejectionReason: reason,
      })
    );
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "document_rejected_entity_mismatch",
      payload: { key, fileName: file.name },
    });
    return NextResponse.json({ case: state, slot: key, rejected: true, reason });
  }
  // Names disagree and nothing exact settles it. The document is KEPT -- a
  // registered name beside a trade name looks identical to a wrong company, and
  // refusing guessed wrong for a customer whose MOA was perfectly correct. The
  // question goes to the customer instead, and the extracted names are not
  // applied over what is already on file.
  // A partner's document is matched to a partner by the NAME on it, not by the
  // slot it was dropped into. A shuffled but complete set is worse than a short
  // one: every slot shows a tick and partner 3 has partner 1's passport.
  const partner = partnerDocumentCheck(key, caseRow.state.data ?? {}, extraction.values ?? {}, {
    holderName: extraction.holderName,
  });
  // A document that positively belongs to ANOTHER partner on this application is
  // refused outright. It used to be accepted with a note beneath it -- a green
  // tick against partner 1 with partner 3's card behind it -- and a tick reads as
  // done however carefully the note is worded.
  if (partner.conflict?.severity === "block") {
    const reason = partner.conflict.reason;
    const state = await mutateCase(caseRow.caseId, (fresh) =>
      setDocument(agent.definition, fresh, { key, status: "rejected", fileName: file.name, rejectionReason: reason })
    );
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "document_rejected_wrong_partner",
      payload: { key, fileName: file.name },
    });
    return NextResponse.json({ case: state, slot: key, rejected: true, reason });
  }
  const nameQuery =
    partner.conflict?.reason ?? (conflict?.severity === "confirm" ? conflict.reason : null);
  if (nameQuery) {
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "document_name_needs_confirmation",
      payload: { key, fileName: file.name },
    });
  }

  // Feedback (Round 2): detect an expired Emirates ID and request a valid one
  // before proceeding — an identity document whose printed expiry is in the past
  // is rejected, its fields are NOT applied, and the agent asks for a valid card.
  // The PO Box representative's card too (agent_eid_front / agent_eid_back):
  // an expired one was accepted because its key matched neither pattern.
  const isIdentityDoc = key === "emirates_id" || key.endsWith("_emirates_id") || /^agent_eid_(front|back)$/.test(key);
  const today = new Date().toISOString().slice(0, 10);
  if (isIdentityDoc && extraction.docExpiryDate && extraction.docExpiryDate < today) {
    const expiredReason =
      sessionLocale === "ar"
        ? `الهوية الإماراتية منتهية الصلاحية (انتهت في ${extraction.docExpiryDate}). يرجى رفع هوية سارية المفعول.`
        : `This Emirates ID is expired (expiry date ${extraction.docExpiryDate}). Please upload a valid, unexpired Emirates ID.`;
    const state = await mutateCase(caseRow.caseId, (fresh) =>
      setDocument(agent.definition, fresh, {
        key,
        status: "rejected",
        fileName: file.name,
        rejectionReason: expiredReason,
      })
    );
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "document_rejected_expired",
      payload: { key, fileName: file.name, expiry: extraction.docExpiryDate },
    });
    return NextResponse.json({ case: state, slot: key, rejected: true, reason: expiredReason });
  }

  /**
   * ANY document EPGL owe a date for, whose date has already passed.
   *
   * The two checks above cover an identity card and a trade licence, each with
   * its own sentence. Everything else went through with an expiry in the past
   * and was SENT that way: the push asks whether a `validityRequired` slot has
   * a Valid_To__c, never whether it is still in the future, so an out-of-date
   * certificate reached Emirates Post looking current.
   *
   * On the SME licence that is the eligibility check itself — the certificate
   * is what says the company still qualifies as an SME, and an expired one
   * says it does not. The slot label names the document, because this rule is
   * general and has no better name for it than the one the customer was asked
   * for.
   */
  const stalePrinted = expiredForSlot({
    validityRequired: req_.validityRequired,
    expiry: extraction.docExpiryDate,
    today,
  });
  if (stalePrinted) {
    const on = formatGulfDate(new Date(`${stalePrinted}T00:00:00Z`));
    const reason =
      sessionLocale === "ar"
        ? `المستند المرفوع لـ "${reqLabel}" منتهي الصلاحية بتاريخ ${on}. ترفض بريد الإمارات المستندات المنتهية — يرجى رفع نسخة سارية المفعول.`
        : `This "${reqLabel}" expired on ${on}. Emirates Post do not accept an expired document on this application — please upload a copy that is still valid.`;
    const state = await mutateCase(caseRow.caseId, (fresh) =>
      setDocument(agent.definition, fresh, {
        key,
        status: "rejected",
        fileName: file.name,
        rejectionReason: reason,
      })
    );
    await audit({
      agentId: agent.id,
      conversationId,
      actor: "system",
      action: "document_rejected_expired_validity",
      payload: { key, fileName: file.name, expiredOn: on, docType: extraction.docType ?? null },
    });
    return NextResponse.json({ case: state, slot: key, rejected: true, reason });
  }

  // Everything from here runs against the FRESHEST case state, not the snapshot
  // read before extraction: a document uploaded in parallel finished while the
  // vision model was reading this one, and writing the stale snapshot back would
  // erase it.
  const extractedKeys: string[] = [];
  const state = await mutateCase(caseRow.caseId, (fresh) => {
    let next = setDocument(agent.definition, fresh, {
      key,
      status: "uploaded",
      fileName: file.name,
      // Kept, not just checked. EPGL store it as Valid_To__c and refuse the
      // document without it on the slots their catalogue marks validityRequired.
      validTo: extraction.docExpiryDate,
    });

    /**
     * A REPRESENTATIVE'S ID MEANS THERE IS A REPRESENTATIVE (28 Dec 2026).
     *
     * Their two ID slots apply only when add_agent is "yes", and the model can
     * show the upload card without having recorded the answer. The file then
     * landed on a slot the case did not count: the desktop's live-sync never
     * looked for it and readiness never asked for the back. An unanswered
     * add_agent is answered by the upload itself; a recorded "no" is left alone.
     */
    if (/^agent_eid_(front|back)$/.test(key) && !String(next.data.add_agent ?? "").trim()) {
      next = recomputeReadiness(agent.definition, { ...next, data: { ...next.data, add_agent: "yes" } });
    }

    /**
     * A REPLACED FILE IS A NEW CHANCE, so forget what happened to the old one.
     *
     * Both markers are per-slot: one records what EPGL accepted, the other what
     * they refused and why, and each exists to stop the push re-sending the
     * same bytes every turn. Neither should outlive the file it was about —
     * re-uploading a passport because the first had no expiry date on it must
     * not leave the slot pinned to "Valid_To__c is required".
     */
    const sentKeys = Array.isArray(next.data.__sf_documents_sent)
      ? (next.data.__sf_documents_sent as unknown[]).map(String).filter((k) => k !== key)
      : null;
    const refused = { ...((next.data.__epgl_documents_refused as Record<string, unknown>) ?? {}) };
    const hadRefusal = key in refused;
    delete refused[key];
    if (sentKeys || hadRefusal) {
      next = {
        ...next,
        data: {
          ...next.data,
          ...(sentKeys ? { __sf_documents_sent: sentKeys } : {}),
          ...(hadRefusal ? { __epgl_documents_refused: refused } : {}),
        },
      };
    }

    // Re-upload replaces its own data (FB-1442: values from an earlier file in
    // this slot must not survive a replacement — e.g. another company's license).
    // Fields filled by OTHER documents or typed by the customer are untouched.
    const docFields = { ...((next.data[DOC_FIELDS_KEY] as Record<string, string[]> | undefined) ?? {}) };
    const previouslyFilled = docFields[key] ?? [];
    if (previouslyFilled.length) {
      const cleared = { ...next.data };
      for (const fk of previouslyFilled) delete cleared[fk];
      next = recomputeReadiness(agent.definition, { ...next, data: cleared });
    }

    extractedKeys.length = 0;
    for (const [fieldKey, value] of Object.entries(extraction.values)) {
      // Do not overwrite a value the customer already provided.
      if (next.data[fieldKey] !== undefined && next.data[fieldKey] !== null && next.data[fieldKey] !== "") continue;
      const r = setField(agent.definition, next, fieldKey, value);
      if (!r.error) { next = r.state; extractedKeys.push(fieldKey); }
    }
    docFields[key] = extractedKeys;
    // A name disagreement the customer has to settle. Bookkeeping, not a field:
    // the "__" prefix keeps it out of the case panel and out of any submission.
    const data: Record<string, unknown> = { ...next.data, [DOC_FIELDS_KEY]: docFields };
    if (nameQuery) {
      data[NAME_CONFLICT_KEY] = nameQuery;
      data[NAME_CONFLICT_DOC_KEY] = key;
    } else {
      delete data[NAME_CONFLICT_KEY];
      // Only THIS document's question is answered by THIS upload. Another
      // document landing cleanly says nothing about the one still in doubt.
      if (data[NAME_CONFLICT_DOC_KEY] === key) delete data[NAME_CONFLICT_DOC_KEY];
    }
    // Remember whose name this partner's documents carry, so the second document
    // of a pair can be matched against the first even when the licence named
    // nobody. Not recorded when the name is already disputed -- storing it would
    // make the misfiled document the reference for everything after it.
    const slot = partnerSlot(key);
    if (slot && partner.observedName && !partner.conflict) {
      const seen = { ...((data[PARTNER_NAMES_KEY] as Record<string, string> | undefined) ?? {}) };
      seen[String(slot.index)] = partner.observedName;
      data[PARTNER_NAMES_KEY] = seen;
    }
    return { ...next, data };
  });
  // The owner is usually also one of the partners, and their Emirates ID is ONE
  // card. Asked for it as "the owner's" and then again as "Partner 1's", the
  // customer uploads the same file twice -- which is what happened on the first
  // run through with partners. When the name on an owner document matches a
  // partner we already know about, that partner's slot is satisfied by the same
  // file rather than asked for again.
  const mirrored = await mirrorIdentityDoc(agent.definition, caseRow.caseId, key, file.name, extraction.values ?? {});

  await getDb()
    .insert(documentsTable)
    .values({ caseId: caseRow.caseId, key, status: "uploaded", fileName: file.name, storageKey });

  /**
   * THE SAME FILE INTO ITS CATALOGUE TWIN.
   *
   * Our slot reads the company off the trade licence; EPGL's slot is the only
   * one that reaches their checklist. Both are now required, so without this
   * the applicant is asked to upload one document twice. See lib/documentTwins
   * for what is and is not a twin.
   *
   * The row matters as much as the state: `epglDocumentRows` finds a file by
   * looking the slot up in `documents` and reading its storageKey, so a twin
   * recorded only in the case state would tick in the panel and still never be
   * sent — which is what the existing identity mirror does, and a separate
   * thing to fix.
   */
  // getCase is keyed on the CONVERSATION. The first version of this passed the
  // case id, got null every time, and inside its own try that looked exactly
  // like "no twin" — zero document_twin_filled rows in its first day.
  const twins = await fillCatalogueTwins(agent.definition, conversationId, agent.id).catch(() => null);
  const twinFilled = twins?.filled.map((f) => f.to).join(", ") || null;

  await audit({
    agentId: agent.id,
    conversationId,
    actor: "user",
    action: "document_uploaded",
    payload: { key, fileName: file.name, extracted: extractedKeys },
  });

  return NextResponse.json({
    // The latest state there is: a twin filled just now must not come back
    // looking empty to the client.
    case: twins?.state ?? mirrored?.state ?? state,
    rejected: false,
    extracted: extractedKeys,
    needsConfirmation: nameQuery ?? undefined,
    // Named so the assistant can say it out loud rather than silently skipping a
    // slot the customer was expecting to fill.
    alsoFilled: mirrored?.filled ?? twinFilled ?? undefined,
    batch: batchPlaced ? { placed: batchPlaced } : undefined,
  });
}
