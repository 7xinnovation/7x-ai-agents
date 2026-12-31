import { NextRequest } from "next/server";
import { z } from "zod/v3";
import type Anthropic from "@anthropic-ai/sdk";
import { Locale, tr, type AgentDefinition, type CaseState } from "@dialog/config";
import { resolveAdapters, runTurn, classifyIntent, findJourney, evalCondition, adapterContext, documentsAwaitingExpiry, resolveModel, previousJourneyFinished, startOver, CASE_STARTED_KEY, recomputeReadiness } from "@dialog/core";
import { randomUUID } from "node:crypto";
import { getDb, payments, documents as documentsTable, documentBlobs, apiCalls } from "@dialog/db";
import { and, desc, eq, ilike } from "drizzle-orm";
import { getAgentBySlug, getAgentById, type LoadedAgent } from "@/lib/agents";
import { isMaster, delegateSlugs, delegateOf, lastReplyIn, routeTurn, whichService, delegateOpening, isGreeting, worthSearching, answerAtRoot, rootClosing, type RootPassage } from "@/lib/masterAgent";
import { ensureAdapters } from "@/lib/registry";
import {
  HALL_ACCEPTED_KEY,
  HALL_PENDING_KEY,
  hallAcceptedFor,
  hallDirective,
  hallNoticeBlock,
  mustAcceptReply,
  pendingHall,
  readsAsAcceptance,
  readsAsAnotherBranch,
  readsAsBarePush,
} from "@/lib/hallNotice";
import { getOrCreateSession, appendMessage, audit, mutateCase, withMidTurnWrites, withMidTurnDocuments, saveSessionToken, knownCustomerFacts, knownEpglProfile, markAuthenticated, rememberVerifiedEmiratesId, rememberVerifiedAccountId, VERIFIED_EID_KEY, VERIFIED_ACCOUNT_KEY } from "@/lib/conversation";
import { epUsersBaseUrl, hostTokenConfigured, introspectEmiratesPostToken, verifyHostToken } from "@/lib/hostToken";
import { sendEmail, textToHtml, emailConfigured } from "@/lib/email";
import { nxnReplyGuard } from "@/lib/nxnReplyGuard";
import { notifyAuthorisedAgent, notifyOpsForSubmission, notifyVibanRequest } from "@/lib/opsNotify";
import { completionEmail, completionRecipient, plainLinks } from "@/lib/completionEmail";
import { MOCK_PERSONA_SUB, MOCK_PERSONA_EID, MOCK_PERSONA_NAME, MOCK_PERSONA_CONTACT, mockPersonaContext } from "@/lib/mockPersona";
import { uaePassMockAllowed } from "@/lib/uaepass";
import { isBusinessOpen } from "@/lib/businessHours";
import { emitEvent } from "@/lib/analytics";
import { normaliseCompanyKey, buildApiTools, holdTermMismatch, epglServiceRecordId, yearsUntil } from "@/lib/integrations";
import {
  companyByEmiratesId,
  companyByAccountId,
  companyByTradeLicense,
  form9ByAccountId,
  outstandingSummary,
  penaltiesForAccount,
  penaltyNotice,
  penaltyLabel,
  splitPenalties,
  type EpglCompany,
  type PenaltySplit,
} from "@/lib/epglRead";
import { licencesByEmiratesId, licenceHolderMatch, moeIsMock, MoeNotConfiguredError } from "@/lib/moeLicences";
import { trackShipment, TrackingNotConfiguredError } from "@/lib/emxTracking";
import { notifyEpglPayment, paymentAdviceExists } from "@/lib/epglPayment";
import { APPLICATION_ID, EPGL_ADVICE_KEY, readyToPay as epglReadyToPay } from "@/lib/epgl20Payment";
import { rentalTotal, agentCountFrom, wantsKeyDelivery, choseKeyDelivery } from "@/lib/rentalTotal";
import { companiesByAuthority, companyByLicence, listIssuingEntities, ownerMatch, customerPoBoxes, companiesByEmiratesId, resolveIssuingEntityCode, type CustomerPoBox } from "@/lib/gsbLookup";
import { regionsFor, searchRegions, searchOtherEmirates, EMIRATES } from "@/lib/epRegions";
import { addressFromPin } from "@/lib/epGeocode";
import { savedCards, describeCard } from "@/lib/epSavedCards";
import { payFenceGuard } from "@/lib/payFence";
import { internalIdFilter } from "@/lib/internalIds";
import { summaryFeeGuard } from "@/lib/summaryFee";
import { proseTotalGuard } from "@/lib/proseTotal";
import { shouldOfferReceipt, receiptHref, exactAmount } from "@/lib/receiptFacts";
import { faqLine, mentionsFaq, journeyJustCompleted } from "@/lib/faqLine";
import { contactSeed } from "@/lib/knownContact";
import { boxNumberIn, mayManage } from "@/lib/boxOwnership";
import { durationCardGuard } from "@/lib/durationCards";
import {
  cepHolderStep, cepNumberRecheck, CEP_REFUSED_KEY, CEP_NUMBER_KEY as EPGL_CEP_NUMBER_KEY, HOLDS_CEP_KEY as EPGL_HOLDS_CEP_KEY, requiresCepLicence, multiChoiceFromToggles, asksForFreshApplication, hasApplicationInProgress, freshApplication, freshApplicationDirective, openingDirective, productRulesDirective, ownerFromPartner,
  permitOfferAnswer, startsPermit, permitCarryOver, permitStartDirective, permitOfferDirective, permitAfterPaymentDirective,
  PERMIT_OFFER_KEY, PERMIT_STARTED_KEY, CEP_APPLIED_WITH_KEY,
} from "@/lib/epgl20Journey";
import { licenceHolder, licenceNumberOf, holderCaseValues, HOLDER_VERIFIED_KEY } from "@/lib/epglRegister";
/** The CEP number last looked up in EPGL's register, so each number is looked up once. */
const HOLDER_CHECKED_KEY = "__cep_holder_checked";
import { noUploadBeforeProductGuard, productOptions, productFromMessage, productDerived, productDefaults, chainGuards } from "@/lib/productCards";
import {
  offersBatch, offersBatch1x, journeyFromMessage1x, PARTNER_DOCS_HINT, uploadModeFrom, productFirstDirective, modeChoiceDirective, epgl20ConductDirective, batchStartDirective, batchReportDirective,
  missingDocuments, optionalDocuments, BATCH_LOG_KEY, UPLOAD_MODE_KEY, type BatchLog,
} from "@/lib/batchUpload";
import { collectedUploadGuard, asksSomethingElse, asksToReplace, asksHowToUpload } from "@/lib/uploadGuard";
import { outstandingNudge } from "@/lib/outstandingDocument";
import { fillCatalogueTwins } from "@/lib/documentTwinsFill";
import { slotsForJourney } from "@/lib/journeySlots";
import { docKeyGuard } from "@/lib/docKeyGuard";
import { epglDocumentLabels } from "@/lib/epglDocumentLabel";
import { NAME_CONFLICT_DOC_KEY, withPartnerTypes, partnerIndexByName, formatGulfDate } from "@/lib/docIdentity";
import { findBlocked, type BlockedMatch } from "@/lib/blocklist";
import { promisesMapWithout, locateBlock, addressAlreadyKnown, mapOfferGuard, linkGuard, arabicLinks } from "@/lib/locateGuard";
import { messageLocale, historyLocale, askedLanguage } from "@/lib/replyLocale";
import { parseBillingForm, billingCaseValues, hasBillingDetails, continuesWithoutAutoRenew, renewalFixedStep, SIGNIN_FOR_AUTO_RENEW } from "@/lib/billingForm";
import { narrationGuard, durationChosen, durationRequested } from "@/lib/narrationGuard";
import { echoGuard } from "@/lib/echoGuard";
import { identityGuard, identityValues } from "@/lib/identityGuard";
import { internalsGuard } from "@/lib/internalsGuard";
import { bareAckGuard } from "@/lib/bareAckGuard";
import { arabicRegisterGuard } from "@/lib/arabicRegister";
import { dashGuard } from "@/lib/dashGuard";
import { addressGuard } from "@/lib/addressGuard";
import { claimGuard } from "@/lib/claimGuard";
import { boxTapAsRenewPill } from "@/lib/renewPill";
import { messageTooLong, tooLongReply } from "@/lib/messageSize";
import { branchNarrationGuard, branchIndex, branchNamedIn } from "@/lib/branchName";
import { setAutoRenew } from "@/lib/nxnAutoRenew";
import { pulseServiceFor, pulseSurveyToken, pulseIsSandbox } from "@/lib/customerPulse";
import { log } from "@/lib/logger";
import { shrinkImageForUpload } from "@/lib/shrinkImage";
import { withTurnstileToken, hasTurnstileToken } from "@/lib/turnstile";
import { issueConversationToken, withConversationCookie } from "@/lib/conversationToken";
import { provenChatConversations } from "@/lib/conversationAccess";
import { chatTurnAllowed, clientAddress } from "@/lib/rateLimit";
import { isInternalRequest } from "@/lib/internalRequest";
import type { EpglCaseFile } from "@/lib/epglComposite";
import { isEpglCompositeTool, documentCompositeBody, documentOutcomes, sendableDocumentKeys, inBatches, holderOf, type EpglDocumentSlot } from "@/lib/epglComposite";

/** Set while the customer is being asked which of several companies is theirs; cleared by their reply. */
const COMPANY_CHOICE_PENDING = "__company_choice_pending";
/** The trade licence number that choice was asked for, so a re-lookup does not ask again. */
const COMPANY_CHOICE_ASKED = "__company_choice_asked";

export const runtime = "nodejs";
// Multi-tool turns (e.g. a renewal: details + pricing + payment) can run well past
// 60s; allow up to 5 min so the stream isn't cut mid-turn ("connection lost").
export const maxDuration = 300;

const Body = z.object({
  agentSlug: z.string(),
  userMessage: z.string().min(1),
  conversationId: z.string().uuid().optional(),
  locale: Locale.default("en"),
  authenticated: z.boolean().default(false),
  userRef: z.string().optional(),
  // UAE PASS session token forwarded by the embedding site (for uaepass_live auth).
  uaePassToken: z.string().optional(),
  // Proactive "account pulse": fired by the embed right after sign-in. The server
  // substitutes an internal directive (not a visible user message) that has the
  // agent pull the customer's account data and surface what needs attention.
  pulse: z.boolean().optional(),
  // Fired by the embed when the in-chat payment card observes the gateway webhook
  // settle the payment. Like `pulse`, the server substitutes an internal directive
  // (not a visible user message) so the agent confirms and continues the journey.
  paymentSettled: z.boolean().optional(),
  // Fired by the embed after a document is uploaded inline (documents-in-chat
  // flow). The server substitutes a directive so the agent confirms what was
  // captured and requests the NEXT document, one at a time.
  documentUploaded: z.boolean().optional(),
  // TEST-ONLY: the embed was opened with ?mock=1. Honoured only when the server
  // allows mock (uaePassMockAllowed) — lets QA complete flows whose EP ops need a
  // live session / real box by substituting simulated responses.
  mock: z.boolean().optional(),
  /**
   * The payable sandbox (2026-10-14). Set only by the A2A task doorway for the
   * sandbox agent: the Emirates Post calls that need their session are
   * simulated, the simulated order opens a payment on our mock checkout, and
   * the confirm answers from that payment's real state. The widget never sends
   * it, so the demo persona and the `?mock=1` testers are unchanged.
   */
  sandbox: z.boolean().optional(),
  /**
   * A Cloudflare Turnstile token minted by the widget in the customer's browser.
   *
   * Emirates Post's /nextApi/case will not take a callback without one, and only
   * a browser can mint it. It is carried per turn because the token is
   * single-use and expires in minutes — there is nothing worth storing.
   */
  turnstileToken: z.string().max(4096).optional(),
  /**
   * A MASTER AGENT's conversations, one per delegate it has routed to so far
   * ({ "nxn-dialog": "<uuid>", "epgl-dialog": "<uuid>" }). Sent by the widget
   * so a customer who moves from one service to the other and back returns to
   * the conversation they left. Each id is checked against the delegate it is
   * offered for; one that belongs to anything else simply starts afresh.
   */
  delegateConversations: z.record(z.string(), z.string().uuid()).optional(),
});
type ChatBody = z.infer<typeof Body>;

// Internal directive used for the post-sign-in account pulse. Never shown to the
// user as a message; it instructs the agent to assemble the pulse from real data.
const PULSE_DIRECTIVE =
  "(System: the customer just signed in via UAE PASS. Proactively present their \"Account Pulse\" now — do not wait to be asked. " +
  /**
   * SAY SOMETHING BEFORE YOU GO AND LOOK.
   *
   * Reported from the mobile app, 11 September: "on clicking the chatbot icon
   * from the home screen, the 'Working on it…' message keeps loading for almost
   * a minute before responding." It does, and the directive below is most of
   * the reason. It asks for a greeting that uses the customer's name, and the
   * name comes from the account, so the first word of the reply waits on the
   * account lookup — and on the pricing call for every box that turns out to be
   * due, which for an account with sixteen boxes is a great many round trips
   * before anything at all appears.
   *
   * The work still takes what it takes. What changes is that the customer is
   * not staring at a spinner through it: one line lands in the first second,
   * the status beside it says what is being fetched, and the pulse arrives
   * underneath when it is ready.
   */
  "1) FIRST, before calling any tool, write ONE short line of greeting and say you are pulling their account up — this is the only thing the customer can see while the lookups run, so it must not wait on them. " +
  /**
   * THEIR FIRST NAME, NOT THE ONE ON THE CARD (FB-1792).
   *
   * UAE PASS hands over a full legal name, and greeting somebody with four of
   * them reads as a form letter: "Good afternoon, EMRE KARAYALCIN". The name we
   * have is the name to use — the first part of it, the way a person would.
   */
  "Use their FIRST NAME only, not their full legal name, and only if you have already been given it — do not call a tool to find it. A UAE PASS name arrives in full and often in capitals; take the first part and write it as a name is written, \"Emre\", never \"EMRE KARAYALCIN\". If all you have is a full name in capitals, still use just the first word of it. " +
  "2) Then use your tools to pull everything you can about their account. " +
  /**
   * THE COUNT, NOT THE TABLE (FB-1792).
   *
   * "Put all the boxes on the side panel so it gets rid of the clutter, and
   * keep the number of boxes in the chat." An account with forty-six boxes was
   * printing forty-six rows into the conversation — box, bundle, expiry, status
   * — above a side panel that said "Nothing to assemble yet". The full list is
   * now in the panel, where it can be scrolled without burying the reply.
   *
   * What stays in the chat is what a person would say out loud: how many boxes
   * there are, and the ones that need something doing. A box that is fine needs
   * no line of its own.
   */
  "3) Show a concise section titled \"Account Pulse\". Say HOW MANY boxes are on the account — the number, in one sentence — and then ONLY the boxes that need something: expired, expiring soon (with the fee from pricing), or with a payment pending. " +
  "Do NOT list every box, and do NOT draw a table of them. The full list is shown to the customer in the panel beside the conversation, so repeating it here buries your reply under it; say \"the full list is in the panel beside us\" once, and leave it at that. " +
  /**
   * ONE BUTTON TO RENEW THE BOX THAT NEEDS IT (2026-10-08).
   *
   * The pulse already names the expired and expiring boxes. A customer reading
   * that line wants to act on it, and the two-tap renewal starts from exactly
   * this kind of message — so the first box that needs renewing gets a single
   * button, not a list of them and not a question.
   */
  "For the FIRST box that is expired or expiring soon, offer its renewal as ONE ```buttons choice — \"Renew PO Box <number> for another year\" — and nothing else about it; tapping it renews that box for one more year on the same bundle, straight to the payment step. One button, not one per box. " +
  "If NOTHING needs attention, say so plainly — \"all of them are active, nothing needs doing right now\" — rather than listing boxes to prove it. " +
  "EVERY box means every box the account tool returns — an EXPIRED one included, and first. A box past its expiry date is the single thing on that account most worth telling them about, and Emirates Post has no status that says \"expired\", so a box can look ordinary in the data and be lapsed. Never leave one out because its status is unfamiliar, and never call an expired box active. " +
  "If a box the customer believes they hold is not in what the tool returned, say honestly that it is not showing on their Emirates Post account rather than implying it does not exist, and offer to look it up by number and emirate. " +
  /**
   * AND NO RECENT-ACTIVITY LIST (FB-1792).
   *
   * It used to go here, written carefully so each line read as something a
   * person would recognise rather than our filing system talking to itself.
   * Emirates Post do not want it: the pulse is about what needs attention on
   * the account TODAY, and a history of what has already been done is not that.
   * It is still in the panel under "What has been done", where somebody looking
   * for it will find it.
   */
  "Do NOT list recent activity, past requests or a history of what has already been done. The pulse is what needs attention now. " +
  "4) Only if NO PO Box is on file: welcome them, explain their account isn't linked to a PO Box yet, and offer — not require — to link one (\"if you have a box, tell me its number and emirate and I'll add it to your account\"). Never present the box number as a prerequisite for the pulse. " +
  // A LOOKUP THAT FAILED IS NOT AN ACCOUNT WITH NOTHING IN IT.
  //
  // "I had around 46. The second time it showed 5, and now it shows none." The
  // boxes had not gone anywhere — the sign-in had lost the Emirates Post
  // session the lookup needs, and with nothing to read this said "there are no
  // PO Boxes linked to your Emirates Post account yet". Which is the one
  // sentence guaranteed to be believed, and the one that hides the fault.
  "A LOOKUP THAT FAILED IS NOT AN EMPTY ACCOUNT. Step 4 applies ONLY when the tool answered and returned no boxes. If it errored, timed out, refused, or you could not call it at all, say plainly that you could not reach their Emirates Post account just now and that their boxes are not lost — never that they have none, never that nothing is linked yet. The difference matters to someone holding forty of them. " +
  /**
   * HAVING FORTY-ONE BOXES IS NOT A REASON YOU CANNOT RENT A FORTY-SECOND.
   *
   * 17 September: "I clicked on rent a new PO Box but for some reason it's not
   * giving me the option to rent, only renew, after it's fetched the list of PO
   * Boxes I have." The pulse closed on "Renew a box / Manage a box / Nothing
   * right now" — renting was not among them — and everything above told the
   * model that an account with boxes is an account that renews.
   *
   * Renting is a separate journey and the most valuable one Emirates Post has.
   * It belongs in the closing offer for every customer, and an explicit ask for
   * it must not be read as a renewal just because there is a list of boxes in
   * front of the model. Those two sentences are the fix; the rest of the
   * directive stays as it was.
   */
  "5) CLOSE with what they can do next, and ALWAYS include renting a NEW box among the options — a customer who already holds boxes can still rent another, and that offer must appear whether they hold one box or forty. Renewing, managing an existing box and renting a new one are three different things; never fold renting into renewing. " +
  "If the customer then asks to RENT or asks for a NEW box, start the rental journey. Do NOT show them their existing boxes to choose from: that list is for renewing or managing one they already have, and it is not an answer to \"I want a new one\". " +
  "Use ONLY real data returned by tools — never invent boxes, dates, or fees.)";

/**
 * THE SAME MOMENT, FOR A COMPANY WITH A LICENCE RATHER THAN A PERSON WITH A BOX.
 *
 * The directive above is Emirates Post's, and it was the only one there was —
 * so an EPGL applicant who signed in was shown, under their postal licence:
 *
 *   PO Boxes
 *   No PO Boxes are currently showing on your Emirates Post account. If you hold
 *   a box and it's not appearing here, let me know its number and emirate…
 *
 * followed by "Rent a new PO Box" as the first thing offered. The model was
 * doing exactly as it was told: cover EVERY PO Box, say so when there are none,
 * and always include renting one among the options. None of that is this
 * service. EPGL licenses postal ACTIVITY — who may carry mail commercially —
 * and a PO Box is a different Emirates Post product the applicant did not ask
 * about and cannot buy here.
 *
 * Same shape as its neighbour, because the reasoning behind the shape holds:
 * one line before any tool runs, so the customer is not watching a spinner
 * through the lookups; then what is on the account; then what they can do.
 */
/** When EPGL Finance were asked to raise this application's Virtual IBAN. */
const VIBAN_NOTIFIED_KEY = "__viban_finance_notified_at";
/** When the PO Box authorised-agent (representative) email went out — once, after payment. */
const REP_NOTIFIED_KEY = "__rep_notified_at";

/** The customer's PO Boxes, for the panel to list rather than the chat (FB-1792). */
/**
 * WHICH WAYS TO PAY THIS AGENT CURRENTLY OFFERS.
 *
 * The admin toggle is per agent and therefore per environment — UAEPay live on
 * EPGL staging while production has card and Virtual IBAN only — so the model
 * cannot be told this once in a prompt written months ago. It is read from the
 * definition on every turn.
 *
 * This is the UX half. The guarantee is in request_payment, which refuses a
 * payment by a method that is switched off; a model that offers one anyway
 * produces a clear refusal rather than a charge.
 *
 * An empty list is every agent that predates the toggle and means no
 * restriction, so nothing is said at all.
 */
/**
 * THE ONE-TAP RENEWAL, DIRECTED BY THE SERVER (2026-10-11).
 *
 * The Renew button, the deep link and the pulse all send a sentence that names
 * the box and the term — "Renew my PO Box <n> in <emirate> for one more year,
 * same bundle and options", or the pulse button's shorter "Renew PO Box <n> for
 * another year" — and the journey guidance says what to do with it. On staging
 * the model still answered it with "Just to confirm, you'd like to renew…?" one
 * run in two: the rule sits in a long guidance, after stages that each ask for
 * a confirmation. A per-turn directive, like the payment-settled one, is read
 * every time. Only for those sentences, only for Emirates Post.
 *
 * WHAT "ONE TAP" MEANS HERE (user, 11 October: "it should jump straight to
 * payment"). For a signed-in customer the Renew tap is the last thing asked of
 * them before the payment page: the renewal is priced AND saved with Emirates
 * Post in that same turn, so the pay button that comes back opens their payment
 * page itself — not a choice that opens one a turn later. Noqodi (UAE Pay) is
 * offered beside it as "instead", and that tap is directed here too, so the
 * second way to pay never records the renewal a second time. A guest cannot be
 * saved before their identity and subscriber details are known, so a guest
 * still gets the summary and the Before-payment block with the card button.
 */
const ONE_TAP_OPENER = /(renew (?:my )?po box\s*\d+[\s\S]{0,80}?(?:one more|another) year|جدّ?د صندوق البريد\s*\d+[\s\S]{0,60}?لسنة إضافية)/i;
/**
 * The shorter pill the pulse writes for itself — "Renew PO Box 50500 (Dubai)",
 * "Renew PO Box 50500" — says nothing about the term, so it missed the
 * recogniser above and was answered with "Just to confirm, you'd like to
 * renew…?" (seen on 12 October, signed in, in the browser). A bare tap that
 * only names a box IS the same request when the customer is signed in (the
 * box, its emirate and its bundle are on the account) or when it names the
 * emirate itself. Anything longer — a question, a different term, a change of
 * bundle — is not a tap and takes the ordinary path.
 */
const ONE_TAP_PILL = /^\s*(?:renew (?:my )?po box|(?:تجديد|جدّ?د) صندوق البريد)\s*#?\d{3,8}(?:\s*[(（][^)）]{1,40}[)）]|\s+(?:in|في)\s+[^\s.!?]{2,24}(?:\s+[^\s.!?]{2,24})?)?\s*[.!]?\s*$/i;
function isOneTapOpener(message: string, authenticated: boolean): boolean {
  if (ONE_TAP_OPENER.test(message)) return true;
  if (!ONE_TAP_PILL.test(message)) return false;
  return authenticated || /[(（]|\s(?:in|في)\s/i.test(message);
}
/** A request for a new box, in either language: "rent a new PO Box in Dubai", "أريد استئجار صندوق بريد جديد". */
const NEW_RENTAL = /\b(?:rent|open|get|need|want|apply for)\b[^.?!\n]{0,40}\bnew\b[^.?!\n]{0,24}\b(?:po\s*)?box|\bnew (?:po )?box\b|\brent (?:a |an )?(?:po )?box\b|صندوق(?:\s*بريد)?\s*جديد|استئجار صندوق|أستأجر صندوق|استأجر صندوق/i;
/** The guest's answer to "This box is registered to …, is that you?" (route BILLING DETAILS (guest) buttons). */
const IDENTITY_YES = /^\s*(?:yes,?\s*that'?s me|نعم،?\s*هذا أنا)\s*[.!]?\s*$/i;
/** The second way to pay, tapped under the pay button the one-tap reply showed. */
const NOQODI_INSTEAD = /with (?:noqodi \(uae pay\)|uae pay) instead|(?:نقودي|UAE PAY)[\s\S]{0,40}بدلاً/i;
/** The sentence the pay card sends when the customer comes back from Emirates Post's payment page (Markdown.tsx PAID_BACK). */
const PAID_BACK = /completed the payment on the emirates post page|أتممت الدفع على صفحة بريد الإمارات/i;
/**
 * The signed-in renewal's "Before payment" card, confirmed (2026-11-20).
 *
 * Emirates Post: "There is no terms & condition acceptance check box" — the
 * signed-in one-tap went straight to the pay button with a sentence that paying
 * accepts the terms. It now shows a card with the terms tickbox and the
 * auto-renewal switch first, and its confirm sends this (Markdown.tsx ChatToggles:
 * "<label>: Yes. … Continue to payment.").
 */
const BEFORE_PAYMENT_CONFIRMED = /(?:continue to payment|المتابعة إلى الدفع|with card|with noqodi \(uae pay\)|with uae pay|بالبطاقة|عبر نقودي \(UAE Pay\)|عبر UAE PAY)\.?\s*$/i;
/** The confirm named Noqodi rather than the card (the two-button card, 2026-11-23). */
const CONFIRMED_WITH_NOQODI = /(?:with noqodi \(uae pay\)|with uae pay|عبر نقودي \(UAE Pay\)|عبر UAE PAY)\.?\s*$/i;
/** The confirm named the card outright, so the agent's default does not apply. */
const CONFIRMED_WITH_CARD = /(?:with card|بالبطاقة)\.?\s*$/i;
/**
 * Noqodi (UAE Pay) taken on Emirates Post's own gateway (2026-11-23).
 *
 * Their saves accept paymentProvider 1 for UAE Pay, signed-in customers only.
 * The save then opens the Noqodi payment and the confirm tool reads it — the
 * card's path exactly — so the choice has to be made BEFORE the save, and our
 * own checkout is never used for it.
 */
function noqodiViaBackend(def: AgentDefinition): boolean {
  return Array.isArray(def.paymentMethods) && def.paymentMethods.some((m) => m.key === "uaepay" && m.enabled !== false && (m as { via?: string }).via === "backend");
}
/**
 * UAE PAY KEPT OFF RENEWALS (13 December 2026). Emirates Post's production
 * Renewal/Save refused every UAE Pay renewal ("Error from payment gateway")
 * while their Rental/Save took it, so the method can be switched off for
 * renewals alone with `renewals: false`. A renewal is any renewal journey, or
 * no journey yet (the one-tap renewal saves on its first turn).
 */
function uaePayOffRenewals(def: AgentDefinition): boolean {
  return Array.isArray(def.paymentMethods) && def.paymentMethods.some((m) => m.key === "uaepay" && (m as { renewals?: boolean }).renewals === false);
}
function isRenewalJourney(journeyKey: string | null | undefined): boolean {
  return !journeyKey || /renewal/i.test(journeyKey);
}
/**
 * UAE Pay LEADS on this agent (2026-12-15): it is the method switched on via
 * the backend AND marked `default`. The A2A sandbox carries it, as PMO's team
 * asked for "uaepay as the default payment option". Where the customer is
 * offered the choice, UAE PAY is named first; where the one-tap records a way
 * to pay before they are asked, it records UAE PAY for a signed-in customer.
 * The live NXN agent carries no default and leads with the card as before.
 */
function noqodiDefault(def: AgentDefinition, journeyKey: string | null | undefined): boolean {
  // Never on a renewal where UAE PAY is kept off renewals (13 December).
  if (uaePayOffRenewals(def) && isRenewalJourney(journeyKey)) return false;
  return noqodiViaBackend(def) && (uaePayOnly(def) || def.paymentMethods.some((m) => m.key === "uaepay" && m.enabled !== false && (m as { default?: boolean }).default === true));
}
/**
 * UAE PAY IS THE ONLY WAY TO PAY on this agent (31 December 2026): it is taken
 * on the backend's gateway and every other method is switched off. The Mira
 * programme asked for the card to go ("remove card payment option and make the
 * default payment selection UAEPay so we can achieve an agentic experience"):
 * a signed-in customer confirms the Before payment card with ONE button and
 * pays; nobody is asked how they want to pay, and the save always opens UAE
 * PAY. A guest cannot pay here at all (UAE PAY needs a sign-in), so a guest is
 * asked to sign in rather than offered the card. Derived from the methods, not
 * a flag of its own: switching the card off IS the configuration.
 */
function uaePayOnly(def: AgentDefinition): boolean {
  return noqodiViaBackend(def) && def.paymentMethods.every((m) => m.key === "uaepay" || m.enabled === false);
}
/** The confirm line: two buttons in the order this agent leads with, or UAE PAY alone where it is the only way to pay. */
function payChoiceLine(def: AgentDefinition, journeyKey: string | null | undefined, lang: "en" | "ar", withTotal: boolean): string {
  const card = lang === "ar" ? (withTotal ? "ادفع AED <total> بالبطاقة" : "الدفع بالبطاقة") : withTotal ? "Pay AED <total> with Card" : "Pay with Card";
  const uae = lang === "ar" ? (withTotal ? "ادفع AED <total> عبر UAE PAY" : "الدفع عبر UAE PAY") : withTotal ? "Pay AED <total> with UAE PAY" : "Pay with UAE PAY";
  if (uaePayOnly(def)) return uae;
  return noqodiDefault(def, journeyKey) ? `${uae} | ${card}` : `${card} | ${uae}`;
}
/** What the directives say about the confirm button(s) just rendered. */
function payChoiceNote(def: AgentDefinition, oneTap: boolean): string {
  if (uaePayOnly(def)) return "(the real total in the button — UAE PAY is the only way to pay on this agent, the tap confirms and pays, and how to pay is never asked or offered) ";
  return oneTap ? "(with the real total in both buttons — the tap IS their choice of how to pay, so never ask it as a question) " : "(the real total in both buttons) ";
}
/** Their auto-renewal answer in that confirm, or undefined if the card had no such switch. */
function autoRenewAnswer(message: string): boolean | undefined {
  const m = message.match(/(?:auto-?renew|automatically|تلقائي)[^:.]*:\s*(Yes|No)\b/i);
  return m ? /yes/i.test(m[1]!) : undefined;
}
type OneTapState = {
  data: Record<string, unknown>;
  journeyKey?: string | null;
  gatewayPayment?: { reference: string; orderNo?: string | null } | null;
  /** The agent's previous reply, so a box named in answer to its question is read against that question (31 December 2026). */
  lastAssistant?: string;
};
/** The agent's previous reply asked which box for something other than a renewal: auto-renewal, in either language. */
const MANAGE_QUESTION = /auto-?renew|التجديد التلقائي|تجديد تلقائي/i;
function withOneTapOpener(context: string | undefined, message: string | undefined, def: AgentDefinition, authenticated: boolean, state: OneTapState): string | undefined {
  // NOQODI ONLY WHERE IT IS SWITCHED ON (2026-10-12). Production has no Noqodi
  // credentials yet, so its agents carry the method switched off; the one-tap
  // reply there offers the card alone, and a Noqodi tap is answered with "not
  // offered here", never with a checkout that cannot open.
  const offOnThisRenewal = uaePayOffRenewals(def) && isRenewalJourney(state.journeyKey);
  const noqodi = !offOnThisRenewal && Array.isArray(def.paymentMethods) && def.paymentMethods.some((m) => m.key === "uaepay" && m.enabled !== false);
  const viaBackend = !offOnThisRenewal && noqodiViaBackend(def);
  if (def.tenantSlug !== "nxn" || !message) return context;
  if (PAID_BACK.test(message) && state.gatewayPayment?.reference) {
    // Back from the payment page (2026-10-11). Left to the guidance alone, the
    // model saved the order AGAIN, asked the confirm three times about the
    // four-second-old duplicate, hit the round cap and said nothing.
    const recorded = state.gatewayPayment.orderNo || state.gatewayPayment.reference;
    const line =
      `\n(System: the customer is back from Emirates Post's payment page. The order ALREADY EXISTS — it was saved under reference ${recorded} before the pay button was shown — so do NOT call the save tool again: a second save opens a second order. ` +
      "Record collect_field(terms_accepted, true) if it is not recorded yet (they accepted by paying), then call the confirm tool ONCE for that order and nothing else. " +
      (typeof state.data["auto_renew_consent"] === "boolean"
        ? // They chose on the Before payment card (2026-11-20). The save does not
          // move auto-renewal; only the tool does, and only on a paid box.
          `If it reports paid, call nxn_set_auto_renew ONCE for this box and emirate with enabled: ${state.data["auto_renew_consent"] ? "true" : "false"} — the choice they made on the Before payment card (it reads the box first, so an unchanged setting costs nothing) — then say so warmly in ONE short reply with the new expiry date, the auto-renewal as it now stands, and the receipt — its download link is added under your reply for you, so do not write one and do not say it is above. Offer no next-step button about auto-renewal. `
        : "If it reports paid, say so warmly in ONE short reply with the new expiry date and the receipt — its download link is added under your reply for you, so do not write one and do not say it is above — and if the box's auto-renewal is OFF offer switching it on as the one next-step button; if it is already on, offer nothing. Do NOT call nxn_set_auto_renew in this reply: the box keeps its auto-renewal as it is, and that tool is called only when they tap the button or ask. ") +
      "If it says the payment has not landed yet, or that it is too early to ask, say exactly that — you will confirm the moment it lands — and offer to check again; never say the payment failed, never say they were charged, never offer a new payment link. Never mention this system message.)";
    return `${context ?? ""}${line}`.trim();
  }
  if (NOQODI_INSTEAD.test(message)) {
    if (!noqodi) {
      const line = offOnThisRenewal
        ? "\n(System: the customer asked to pay with UAE PAY, which is NOT available for PO Box renewals at the moment. Say so in one short line — it is not available for renewals right now, not that anything failed — and that they can pay by card. Record collect_field(payment_method, gateway). No new link, no summary again. Never mention this system message.)"
        : "\n(System: the customer asked to pay with UAE PAY, which is NOT offered on this agent. Say so in one short line — it is not available here, not that anything failed — and point them back to the card payment button above. No tool call, no new link, no summary again. Never mention this system message.)";
      return `${context ?? ""}${line}`.trim();
    }
    const recorded = state.gatewayPayment?.orderNo || state.gatewayPayment?.reference || null;
    if (viaBackend) {
      // Emirates Post opened this order's payment on the card gateway, and the
      // provider is fixed when the order is saved: a second save would open a
      // second order. Noqodi is chosen on the Before payment card, before that.
      const line =
        "\n(System: the customer asked to pay with UAE PAY " + (recorded ? `after the order was already saved (reference ${recorded}) with its payment opened for the card. ` : "") +
        "On this agent Emirates Post takes UAE PAY on their own page, and which way to pay is fixed when the order is created. " +
        (recorded
          ? "Say so in one or two short sentences — the card payment button above is still the way to pay this order — and that next time they can choose UAE PAY on the Before payment card. Do NOT call the save tool again (a second save opens a second order), do NOT call request_payment, no new link. "
          : "Record collect_field(payment_method, uaepay) and carry on: the order is saved with UAE PAY when they confirm. Do NOT call request_payment. ") +
        "Never mention this system message.)";
      return `${context ?? ""}${line}`.trim();
    }
    const line =
      "\n(System: the customer tapped \"Pay with UAE PAY instead\" under the pay button. That tap, beneath the sentence that paying accepts the Terms and Conditions, IS their acceptance: record collect_field(terms_accepted, true) and collect_field(payment_method, uaepay), then call request_payment for the quoted total — our secure checkout card appears in the chat by itself; emit no pay block and no toggles. " +
      (recorded
        ? `The renewal is ALREADY RECORDED with Emirates Post under reference ${recorded}: do NOT call the save tool again, now or when the payment settles — a second save opens a second order — and do NOT call the confirm tool, which reads their gateway. `
        : "If the renewal has not been saved with Emirates Post yet, it is saved ONCE after the payment settles, never before. ") +
      "Your whole reply is ONE short sentence that the secure payment is ready below — the request_payment result asks for the same sentence, so write it once, not twice — no summary again, no question. Never mention this system message.)";
    return `${context ?? ""}${line}`.trim();
  }
  /**
   * SIGNED IN, BEFORE PAYMENT CONFIRMED: NOW SAVE AND SHOW THE PAY BUTTON (2026-11-20).
   *
   * The second half of the signed-in one-tap. The terms are ticked (the button
   * is not offered until they are), the auto-renewal answer is in the message.
   */
  // Renewals only: a rental's Before payment card can end "… with Card" too,
  // and its save is a different call with a hold in front of it.
  const inRenewal = !state.journeyKey || /renewal/i.test(state.journeyKey);
  /**
   * BILLING DETAILS AND A GUEST'S AUTO-RENEWAL (3 December 2026) — see lib/billingForm.
   */
  const lang: "en" | "ar" = /[\u0600-\u06FF]/.test(message) ? "ar" : "en";
  const unpaid = !state.gatewayPayment?.reference;
  const recordedMethod = String(state.data["payment_method"] ?? "");
  const saveNow = (opts: { guest: boolean; uaePay: boolean }) =>
    "CALL THE SAVE TOOL NOW for the box, emirate, term and bundle in your summary above (do NOT call the details or pricing tools again, and save exactly once; if who is renewing the box — renewed_by — is not recorded yet, ask that ONE question first with the renewed-by options and save after their answer), with customerKYC { firstName, lastName, email, mobileNumber } carrying the subscriber values already recorded, paymentProperties.billingDetail.address the billing address recorded, paymentProperties.saveCreditCard false and isAutomaticSubscriptionEnabled exactly as the box has it today" +
    (opts.guest ? " (false for a guest)" : " (their choice is applied once the payment is confirmed)") + ". " +
    (opts.uaePay ? "Emirates Post opens the payment on UAE PAY for this order — that is set for you from their choice; do NOT call request_payment. " : "") +
    `Your reply is then ONLY the \`\`\`pay block with \`label: ${opts.uaePay ? "Pay AED <total> with UAE PAY" : "Pay AED <total> with Card"}\` (in an Arabic conversation \`${opts.uaePay ? "ادفع AED <total> عبر UAE PAY" : "ادفع AED <total> بالبطاقة"}\`) and the paymentUrl the save returned — no summary again, no terms sentence, no question. ` +
    "If the save tool fails or is refused, say plainly, in one or two sentences, what Emirates Post answered and that nothing has been charged — no pay block, no retry, no second save.";
  // A guest who chose auto-renewal and has just signed in: the SAME renewal,
  // the signed-in card again — Card or UAE PAY, auto-renewal on, saved details.
  if (authenticated && inRenewal && unpaid && state.data[SIGNIN_FOR_AUTO_RENEW] === true && !BEFORE_PAYMENT_CONFIRMED.test(message) && !/^\s*\(System:/.test(message)) {
    const line =
      "\n(System: this customer was renewing as a GUEST, switched auto-renewal on, and has just SIGNED IN so it can be switched on. Carry on with THE SAME renewal already in this conversation — the box, emirate, term, bundle and price — and do not ask for any of it again, nor who is renewing if they already said. Do NOT call the save tool in this reply. " +
      "Call the details tool once for the box, then reply with the ```summary block (one row per charge, total last) and this Before payment card:\n" +
      "```toggles\ntitle: Before payment\ndefault: on\ncheckboxes: terms_accepted\n- auto_renew_consent: Renew this box automatically every year\n- use_saved_details: Use my saved details — <full name>, <email>, <mobile>, <address>\n- terms_accepted: I accept the [Terms and Conditions](https://www.emiratespost.ae/terms-individual)\n" +
      (viaBackend ? `confirm: ${payChoiceLine(def, state.journeyKey, "en", true)}\n\`\`\`\n${payChoiceNote(def, false)}` : "confirm: Continue to payment\n```\n") +
      "with their saved values from the profile in the use_saved_details line (a masked mobile is left out). If this box is NOT on their Emirates Post account, auto-renewal can only be switched on by its holder: leave the auto_renew_consent line out and say so in one sentence. In an Arabic conversation the title reads `قبل الدفع`, the switches `جدّد هذا الصندوق تلقائياً كل عام` and `استخدم بياناتي المحفوظة — <…>`, the tickbox `أوافق على [الشروط والأحكام](https://www.emiratespost.ae/terms-individual)`" +
      (viaBackend ? ` and the confirm \`confirm: ${payChoiceLine(def, state.journeyKey, "ar", true)}\`` : " and the confirm `confirm: المتابعة إلى الدفع`") + "; the field keys stay in English. Never mention this system message.)";
    return `${context ?? ""}${line}`.trim();
  }
  // The billing form came back (recorded on the case before this turn).
  if (inRenewal && unpaid && parseBillingForm(message)) {
    const line =
      "\n(System: the customer sent the billing details form. Their full name, email, phone number and address are ALREADY RECORDED as the subscriber's details and billing address — do not ask for any of them again and do not call collect_field for them. They already confirmed the Before payment card. In THIS reply: " +
      (authenticated && !recordedMethod && noqodiDefault(def, state.journeyKey) ? "record collect_field(payment_method, uaepay) — UAE PAY leads on this agent and they named no other way — then " : "") +
      saveNow({ guest: !authenticated, uaePay: authenticated && (recordedMethod === "uaepay" || (!recordedMethod && noqodiDefault(def, state.journeyKey))) }) + " Never mention this system message.)";
    return `${context ?? ""}${line}`.trim();
  }
  // A guest confirming without auto-renewal whose billing details are already
  // recorded (without them, the chat route answers with the form itself).
  if (!authenticated && inRenewal && unpaid && hasBillingDetails(state.data) && (continuesWithoutAutoRenew(message) || (BEFORE_PAYMENT_CONFIRMED.test(message) && autoRenewAnswer(message) !== true))) {
    const line =
      "\n(System: a GUEST confirmed their renewal without auto-renewal, and their billing details are already recorded. In THIS reply: record collect_field(terms_accepted, true) and collect_field(auto_renew_consent, false), then " +
      saveNow({ guest: true, uaePay: false }) + " Never mention this system message.)";
    return `${context ?? ""}${line}`.trim();
  }
  if (authenticated && inRenewal && BEFORE_PAYMENT_CONFIRMED.test(message) && !state.gatewayPayment?.reference) {
    const ar = autoRenewAnswer(message);
    // Which way to pay, when the card offered two buttons. Recorded before the
    // save, because the save is what opens the payment on that gateway.
    // A confirm that names neither button — "Continue to payment" from an A2A
    // client, say — takes the agent's default, UAE PAY where it leads.
    // Where UAE PAY is the only way to pay there was no card button to tap: the
    // confirm is UAE PAY whatever words the client sent.
    const withNoqodi = viaBackend && (uaePayOnly(def) || CONFIRMED_WITH_NOQODI.test(message) || (noqodiDefault(def, state.journeyKey) && !CONFIRMED_WITH_CARD.test(message)));
    const method = viaBackend ? (withNoqodi ? "uaepay" : "gateway") : null;
    const payLabel = withNoqodi ? "Pay AED <total> with UAE PAY" : "Pay AED <total> with Card";
    const payLabelAr = withNoqodi ? "ادفع AED <total> عبر UAE PAY" : "ادفع AED <total> بالبطاقة";
    const insteadButton = noqodi && !viaBackend;
    const line =
      "\n(System: the customer confirmed the Before payment card of their signed-in renewal: they ticked the Terms and Conditions" +
      (ar === undefined ? "" : ` and chose auto-renewal ${ar ? "ON" : "OFF"}`) + (method ? ` and chose to pay ${withNoqodi ? "with UAE PAY" : "by card"}` : "") + ". " +
      "In THIS reply: record collect_field(terms_accepted, true)" + (ar === undefined ? "" : ` and collect_field(auto_renew_consent, ${ar})`) + (method ? ` and collect_field(payment_method, ${method})` : "") + ", then CALL THE SAVE TOOL NOW for the box, emirate, term and bundle in your summary above (do NOT call the details, pricing or renewed-by options tools again — renewed_by is resolved for you — and save exactly once), with customerKYC { firstName, lastName, email, mobileNumber } carrying the subscriber values already recorded, paymentProperties.saveCreditCard false and isAutomaticSubscriptionEnabled exactly as the box has it today (the save does not move auto-renewal; their choice is applied once the payment is confirmed). Their saved card, if Emirates Post holds one, is attached for you. " +
      (withNoqodi ? "Emirates Post opens the payment on UAE PAY for this order — that is set for you from their choice; do NOT call request_payment. " : "") +
      `Your reply is then ONLY the \`\`\`pay block with \`label: ${payLabel}\` and the paymentUrl the save returned` + (insteadButton ? ", then a ```buttons block with the single choice `Pay AED <total> with UAE PAY instead`" : "") + " — no summary again, no terms sentence (they have accepted), no question. " +
      `In an Arabic conversation the label reads \`${payLabelAr}\`` + (insteadButton ? " and the button reads \`ادفع AED <total> عبر UAE PAY بدلاً من ذلك\`" : "") + ". " + (noqodi ? "" : "UAE PAY is NOT offered on this agent: no buttons block and no mention of it. ") +
      "If the save tool fails or is refused, say plainly, in one or two sentences, what Emirates Post answered and that nothing has been charged, with the reference if there is one — no pay block, no retry, no second save. Never mention this system message.)";
    return `${context ?? ""}${line}`.trim();
  }
  /**
   * A SIGNED-IN RENTAL'S CARD NAMED THE WAY TO PAY (2026-11-23). The save opens
   * the payment on whatever payment_method says when it runs, so the choice is
   * recorded first, before the box is held — said here as well as in the
   * guidance, because a rental confirm that left it unrecorded would open the
   * card's page under a UAE PAY button.
   */
  const RENTAL_WAY = /(?:with card|with uae pay|بالبطاقة|عبر UAE PAY)\.?\s*$/i;
  if (viaBackend && authenticated && !inRenewal && RENTAL_WAY.test(message) && !state.gatewayPayment?.reference) {
    const uae = uaePayOnly(def) || /(?:with uae pay|عبر UAE PAY)\.?\s*$/i.test(message) || (noqodiDefault(def, state.journeyKey) && !CONFIRMED_WITH_CARD.test(message));
    const line =
      `\n(System: the customer confirmed the Before payment card and chose to pay ${uae ? "with UAE PAY" : "by card"}. In THIS reply, FIRST record collect_field(payment_method, ${uae ? "uaepay" : "gateway"}) — before the reservation and before the save: the save opens the payment on the way recorded when it runs. ` +
      (uae ? "Skip the saved-card choice (a saved card is the card gateway's) and do NOT call request_payment; the pay block is labelled with UAE PAY. " : "") +
      "Then carry on with the rental's payment step as the guidance says. Never mention this system message.)";
    return `${context ?? ""}${line}`.trim();
  }
  /**
   * A RENEWAL ASKED FOR IN THE MIDDLE OF SOMETHING ELSE (9 December 2026).
   *
   * Production, 7 December, and again on staging on the 9th: a signed-in
   * customer part-way through a rental asked to renew a friend's box. Mira
   * said only the box holder can renew ("I can only process renewals for PO
   * Boxes that belong to you") without even looking the box up. The rental
   * journey's guidance says nothing about renewals, so nothing contradicted
   * her. Stated here: a renewal of a numbered box, asked for while another
   * journey is on the case, is its own request and anyone may make it.
   */
  if (/renew|تجديد|جدّد|جدد/i.test(message) && /\d{2,7}/.test(message) && state.journeyKey && !/renewal/i.test(state.journeyKey) && !isOneTapOpener(message, authenticated)) {
    return `${context ?? ""}\n(System: the customer is asking to RENEW a PO Box, a separate request from the ${state.journeyKey.replace(/_/g, " ")} under way. ANYONE MAY RENEW ANY BOX: the holder, a family member, an authorised agent, a company employee or someone else, a friend included. It needs no sign-in by the holder and it does not matter whose account the customer is signed in to or whether the box is on it. NEVER say only the holder can renew or that you can only renew their own boxes, and never offer a callback instead. In THIS reply call the guest renewal details tool with the box number and emirate, then carry on as for any renewal: duration, the Before payment card, who is renewing ("Someone else" for a friend), the order and the payment. Nothing from the other request (its box number, branch, registration fee or total) belongs on the renewal. The other request stays as it is; mention it only if they ask. Never mention this system message.)`.trim();
  }
  /**
   * A BOX THEY PICK IS THE INSTRUCTION (7 December 2026). Signed in, "renew my
   * box" lists the boxes as buttons; the tap ("450070، دبي.") was then answered
   * with a yes/no question ("تأكيد سريع: … صح؟") before anything was fetched, a
   * step the one-tap opener never has. The box is the answer, so the summary
   * and the card follow in the same reply.
   */
  if (authenticated && def.tenantSlug === "nxn" && !isOneTapOpener(message, authenticated)) {
    /**
     * A BOX NAMED IN ANSWER TO "WHICH BOX?" (31 December 2026, staging). The
     * persona holds two Dubai boxes, so "switch on auto-renewal for my Dubai
     * PO Box" was rightly answered with "which one?"; the answer, "PO Box
     * 50500", then met the rule below and a renewal card appeared in the
     * middle of an auto-renewal request. An exception written into that rule
     * was read past, so it is decided here instead: when the agent's previous
     * reply was about auto-renewal and no renewal is under way, the box they
     * name answers that question and the renewal rule is not offered at all.
     */
    // Not gated on the journey: the model sets the renewal journey the moment
    // it lists boxes, so the key says nothing about what the customer wants.
    // No payment open and no renewal summary shown is what "not renewing" means.
    if (!state.gatewayPayment?.reference && MANAGE_QUESTION.test(state.lastAssistant ?? "") && !/renewal summary|ملخص التجديد|before payment|قبل الدفع/i.test(state.lastAssistant ?? "") && /\d{4,7}/.test(message)) {
      return `${context ?? ""}\n(System: your previous reply asked which box for AUTO-RENEWAL, and the customer has now named one. That box is the answer to YOUR question: act on the auto-renewal for it as they asked (read the box, call nxn_set_auto_renew if they asked for a change, confirm in one short reply). This is NOT a renewal: do not call set_journey for a renewal, do not call the renewal details or pricing tools, show no summary and no Before payment card, and take no payment. Never mention this system message.)`.trim();
    }
    return `${context ?? ""}\nA BOX THEY PICK IS THE INSTRUCTION: when this signed-in customer names or taps one of the boxes on their account to renew it (a box number, with or without the emirate), do not ask them to confirm it and offer no yes/no buttons. In that same reply call the renewal details tool, then the pricing tool once for one year on the current bundle, and show the summary and the Before payment card, exactly as for the one-tap opener. The same for any clear request ("rent a new PO Box in Dubai"): never "just to confirm", act.`.trim();
  }
  /**
   * THE GUEST SAID THE BOX IS THEIRS (7 December 2026, staging). The one-tap
   * reply may ask "is that you?" first; the "Yes, that's me" that follows was
   * then answered with a duration menu, one year to twenty, because that turn
   * fell back to the journey's ordinary step. The one-tap request stands: one
   * year on the current bundle, the summary and the card, nothing asked.
   */
  if (!authenticated && IDENTITY_YES.test(message) && (/renewal/i.test(state.journeyKey ?? "") || state.data["renewal_period"] === "1_YEAR")) {
    if (uaePayOnly(def)) {
      // No card on this agent and UAE PAY needs a sign-in: the guest gets the
      // summary and the sign-in, never a Before payment card they cannot use.
      return `${context ?? ""}\n(System: the guest just confirmed the box is theirs. Nothing more is to be asked: not the term, not the bundle. ONE YEAR on the current bundle is the default. In THIS reply call the pricing tool ONCE for one year on the current bundle (the details are already fetched), then show the \`\`\`summary block, then ONE short sentence that UAE PAY is the way to pay here and that it needs them to sign in with UAE PASS first, after which the renewal continues from this point. No Before payment card, no confirm line, no pay button, no mention of a card. Do not repeat the holder line and show no duration cards. Never mention this system message.)`.trim();
    }
    return `${context ?? ""}\n(System: the guest just confirmed the box is theirs. Nothing more is to be asked: not the term, not the bundle, not how to pay. ONE YEAR on the current bundle is the default. In THIS reply call the pricing tool ONCE for one year on the current bundle (the details are already fetched), then show the \`\`\`summary block and the Before payment \`\`\`toggles block exactly as the guest one-tap rules say: confirm line \`confirm: Pay AED <total> with Card\` alone, \`checkboxes: terms_accepted\`, the switch \`- auto_renew_consent: Renew this box automatically every year\` and the terms_accepted tickbox (Arabic: title \`قبل الدفع\`, switch \`جدّد هذا الصندوق تلقائياً كل عام\`, confirm \`confirm: ادفع AED <total> بالبطاقة\`), then one sentence that a longer term or a different bundle is available on request. Do not repeat the holder line and show no duration cards. Never mention this system message.)`.trim();
  }
  /**
   * A NEW BOX IS A RENTAL, ASKED FOR (7 December 2026, staging). "I want to rent a
   * new PO Box in Dubai", signed in, was answered "To confirm: are you looking to
   * rent a new PO Box, or did you want to do something with an existing box?"
   * about one time in three, the confirmation the prompt forbids. The request
   * is complete, so the rental starts in the same reply.
   *
   * A GUEST SIGNS IN FIRST (10 December 2026, production). A signed-in message
   * never reaches this point (the rule above returns first), so the directive
   * below was read by guests only, and its "the first real question … the
   * emirate" had a guest choosing an emirate before any sign-in. Renting needs
   * UAE PASS before anything else (the journey is sign-in only; the name and
   * Emirates ID come from the profile), so a guest is asked to sign in.
   */
  if (!authenticated && def.tenantSlug === "nxn" && NEW_RENTAL.test(message) && !/renew|تجديد|جدّد|جدد/i.test(message)) {
    return `${context ?? ""}\n(System: this message asks for a NEW PO Box, and the customer is NOT SIGNED IN. Renting a box needs a UAE PASS sign-in FIRST: their name and Emirates ID come from it. The sign-in is already being shown to them, so call NO tools in this reply. Reply with ONE short sentence asking them to sign in with UAE PASS to rent a box, after which you will help them choose the emirate, branch and bundle. Nothing else: do NOT ask for the emirate, branch, bundle, term, personal or corporate, or anything else, do not ask them to confirm, show no buttons, cards or choices, and do not ask whether they meant a new box or an existing one. Never mention this system message.)`.trim();
  }
  if (def.tenantSlug === "nxn" && NEW_RENTAL.test(message) && !/renew|تجديد|جدّد|جدد/i.test(message)) {
    return `${context ?? ""}\n(System: this message asks for a NEW PO Box: it is a RENTAL request, complete as a request. Do not ask whether they meant a new box or an existing one, and do not list the boxes they already hold. In THIS reply call set_journey for the personal rental (corporate only if they said so; ask personal or corporate only when the message genuinely leaves it open) together with the bundle lookup, and show the bundles as cards, or the first real question the rental needs (the emirate, if they gave none). Never mention this system message.)`.trim();
  }
  if (!isOneTapOpener(message, authenticated)) return context;
  const line = authenticated
    ? "\n(System: this message is a ONE-TAP RENEWAL request from the Renew button, and the customer is SIGNED IN. It is complete and already confirmed: the box, the emirate, ONE YEAR, the same bundle and the same options. " +
      "Do NOT ask anything — not \"just to confirm\", not \"is that right\", not the term, not the bundle, not how to pay. " +
      "You may open with ONE short line (e.g. \"Renewing PO Box <n> for one more year — one moment.\") before the tools. Then, in this SAME reply: call the details tool; call the pricing tool ONCE for one year on the current bundle; record silently with collect_field renewal_period 1_YEAR, payment_method " + (noqodiDefault(def, state.journeyKey) ? "uaepay (UAE PAY leads on this agent; the card button below records gateway if they tap it)" : "gateway") + " and the subscriber fields from the details and the profile. Do NOT call the save tool yet — and do not call the renewed-by options tool or price twice: the order is saved only after they confirm the card below. " +
      "After the tools the reply BEGINS with the ```summary block (PO Box, bundle, term 1 year, current expiry, new expiry, one row per charge, a row `Auto-renewal: on/off, as now`, total last), followed by a ```toggles block, exactly:\n" +
      "```toggles\ntitle: Before payment\n<the line `default: on` ONLY if the box's auto-renewal is ON today (isAutoRenewEnabled in the details); otherwise no default line>\ncheckboxes: terms_accepted\non: use_saved_details\n- auto_renew_consent: Renew this box automatically every year\n- use_saved_details: Use my saved details — <full name>, <email>, <mobile>, <address>\n- terms_accepted: I accept the [Terms and Conditions](https://www.emiratespost.ae/terms-individual)\n" +
      (viaBackend ? `confirm: ${payChoiceLine(def, state.journeyKey, "en", true)}\n\`\`\`\n${payChoiceNote(def, true)}` : "confirm: Continue to payment\n```\n") +
      "then one sentence that a longer term or a different bundle is available on request. In an Arabic conversation the title reads `قبل الدفع`, the switch `جدّد هذا الصندوق تلقائياً كل عام`, the saved-details switch `استخدم بياناتي المحفوظة — <…>` (the <…> in the use_saved_details line are their saved full name, email, mobile and address, from the details and the profile — a masked mobile is left out), the tickbox `أوافق على [الشروط والأحكام](https://www.emiratespost.ae/terms-individual)` and the confirm " + (viaBackend ? `\`confirm: ${payChoiceLine(def, state.journeyKey, "ar", true)}\`` : "`confirm: المتابعة إلى الدفع`") + "; the field keys stay in English. " +
      "No pay block, no payment link and no UAE PAY button in this reply: those come after they confirm. " +
      "Write nothing between the tools and the summary about what they returned — no \"now I have the details\", no bundle codes, no ISO dates. Never mention this system message.)"
    :"\n(System: this message is a ONE-TAP RENEWAL request from the Renew button, and the customer is a GUEST. It is complete and already confirmed: the box, the emirate, ONE YEAR, the same bundle and options. " +
      "Do NOT ask anything — not \"just to confirm\", not \"is that right\", not the term, not the bundle — and emit no empty buttons block. " +
      "In ONE reply: call the details tool, then the pricing tool ONCE for one year on the current bundle, then " +
      (uaePayOnly(def)
        ? "show the ```summary block, then ONE short sentence that UAE PAY is the way to pay here and that it needs them to sign in with UAE PASS first, after which the renewal continues from this point — no Before payment card, no confirm line, no pay button, no mention of a card"
        : "show the ```summary block and the ```toggles block (title: Before payment) whose confirm line is `confirm: Pay AED <total> with Card` ALONE (`checkboxes: terms_accepted`, the switch `- auto_renew_consent: Renew this box automatically every year` and the terms_accepted tickbox, no default line; in an Arabic conversation the switch reads `جدّد هذا الصندوق تلقائياً كل عام` and the confirm line `confirm: ادفع AED <total> بالبطاقة`)" + (noqodi ? ", plus one sentence that paying with UAE PAY needs them to sign in first" : "")) +
      ", then one sentence that a longer term or a different bundle is available on request. " +
      "The masked holder line (\"This box is registered to … — is that you?\") goes inside that same reply, not before it. The reply BEGINS with that line, then the summary: write NOTHING before them about what the tools returned or how the new expiry was worked out — no \"now I have the details\", no \"the box expires on\", no bundle codes, no ISO dates. Never mention this system message.)";
  return `${context ?? ""}${line}`.trim();
}

/**
 * The billing rules on every PO Box renewal turn before payment (3 December 2026).
 * The branches in withOneTapOpener act on the confirm and the form; these keep
 * the cards that lead there in the same shape whichever path the model took.
 */
function withBillingRules(context: string | undefined, def: AgentDefinition, authenticated: boolean, state: OneTapState): string | undefined {
  if (def.tenantSlug !== "nxn") return context;
  if (state.journeyKey && !/renewal/i.test(state.journeyKey)) return context;
  if (state.gatewayPayment?.reference) return context;
  const noUaePay = uaePayOffRenewals(def)
    ? "\nUAE PAY IS NOT AVAILABLE FOR PO BOX RENEWALS AT THE MOMENT: on every Before payment card of a renewal, the confirm line is the card ALONE (`confirm: Pay AED <total> with Card`; Arabic `confirm: ادفع AED <total> بالبطاقة`), whatever any other guidance says about two buttons. Never offer UAE PAY on a renewal and never say it needs a sign-in; if they ask for it, say it is not available for renewals right now and that they can pay by card."
    : uaePayOnly(def)
      ? "\nUAE PAY IS THE ONLY WAY TO PAY ON THIS AGENT (the card is switched off). This changes nothing about WHAT the customer asked for — managing a box (auto-renewal, details) is not a renewal and starts none — it only governs a renewal's payment: wherever a Before payment card is shown, its confirm line is UAE PAY ALONE (`confirm: Pay AED <total> with UAE PAY`; Arabic `confirm: ادفع AED <total> عبر UAE PAY`), whatever any other guidance says about two buttons or a card button. The tap confirms and pays: never ask how they want to pay, never offer, name or mention the card, never show a card button or an \"instead\" button, and record collect_field(payment_method, uaepay) before the save. If they ask for the card, say in ONE short sentence that it is not offered here and carry on with UAE PAY in the SAME reply — never stop at the explanation. A GUEST cannot pay here, because UAE PAY needs a sign-in: a guest renewing gets the summary and one short sentence that they need to sign in with UAE PASS to pay, with no Before payment card and no pay button."
      : "";
  const line = noUaePay + (authenticated
    ? "\nBILLING DETAILS (signed in): never ask for them. Every Before payment ```toggles block of this renewal carries the line `on: use_saved_details` and, after the auto-renewal switch, `- use_saved_details: Use my saved details — <full name>, <email>, <mobile>, <address>` with their saved values from the details and the profile (Arabic: `استخدم بياناتي المحفوظة — …`; a masked mobile is left out). If they turn it off, the system has you show them a form to correct."
    : "\nBILLING DETAILS (guest): NEVER ask a guest for their name, family name, mobile, email, area, street or address — not one at a time, not all at once, not \"before we proceed\": after the duration, the reply is the summary and the Before payment card, and the system shows ONE form for all four (full name, email, phone number, address) once they confirm it. When you ask whether the box is theirs (\"This box is registered to … — is that you?\"), end with ```buttons `- Yes, that's me` and `- No, I'm renewing for someone else` (Arabic `- نعم، هذا أنا` and `- لا، أجدد نيابةً عن شخص آخر`). Never record the subscriber fields from the box details for a guest: those are the holder's MASKED details (with *), not this customer's. A guest's Before payment card carries the auto-renewal switch `- auto_renew_consent: Renew this box automatically every year` beside the terms tickbox, and its confirm line is the card ALONE (`confirm: Pay AED <total> with Card`; Arabic `confirm: ادفع AED <total> بالبطاقة`) — UAE PAY is for signed-in customers only; if they turn auto-renewal on, the system offers a sign-in.");
  return `${context ?? ""}${line}`.trim();
}

function withPaymentMethods(context: string | undefined, def: AgentDefinition): string | undefined {
  const all = Array.isArray(def.paymentMethods) ? def.paymentMethods : [];
  if (!all.length) return context;
  const live = all.filter((m) => m.enabled !== false);
  const off = all.filter((m) => m.enabled === false);
  const name = (m: { key: string; label?: { en?: string } }) => m.label?.en || m.key;
  const line = live.length
    ? `\nWAYS TO PAY THIS AGENT OFFERS RIGHT NOW: ${live.map((m) => `${name(m)}${m.note?.en ? ` — ${m.note.en}` : ""}`).join("; ")}. ` +
      `Offer ONLY these, and all of them. ` +
      (off.length
        ? `${off.map(name).join(" and ")} ${off.length === 1 ? "is" : "are"} switched off for this agent: never offer ${off.length === 1 ? "it" : "them"}, never mention ${off.length === 1 ? "it" : "them"} as coming soon, and if the customer asks for ${off.length === 1 ? "it" : "one"} say it is not available here rather than that it failed.`
        : "")
    : "\nNO PAYMENT METHOD IS AVAILABLE on this agent right now. Do not offer to take a payment; if one is due, say it cannot be taken here and offer a callback.";
  const renewalNote = live.some((m) => m.key === "uaepay") && uaePayOffRenewals(def)
    ? " EXCEPT ON RENEWALS: UAE PAY is not available for PO Box renewals at the moment, so a renewal is paid by card only (never a UAE PAY button on a renewal); every other payment offers it as above."
    : "";
  return `${context ?? ""}${line}${renewalNote}`.trim();
}

const ACCOUNT_BOXES_KEY = "__account_boxes";

const EPGL_PULSE_DIRECTIVE =
  "(System: the customer just signed in. Proactively present their \"Account Pulse\" now — do not wait to be asked. " +
  "1) FIRST, before calling any tool, write ONE short line of greeting and say you are pulling their account up. It is the only thing they can see while the lookups run, so it must not wait on one. Use their name only if you have already been given it; never call a tool to find it. " +
  "2) Then use your tools to read their company and its postal activity licence — the company lookup for a signed-in customer takes no argument and is the one to call first. " +
  "3) Show a concise, scannable section titled \"Account Pulse\": the company name, its postal licence number, its trade licence number and expiry date, and the licence status. Then anything NEEDING ATTENTION — a licence expiring or expired, a renewal due, outstanding fees or approved penalties on file — stated plainly with the amount where there is one, and flagged first. A postal activity licence runs for a year, so an expiry inside the next two months is worth raising whether or not they asked. " +
  "4) If completed or in-progress applications are on file, add a short \"Recent activity\" list written as something a person would recognise: what was applied for, and when. Keep a reference number only if it is one they might quote, in brackets at the end, never at the front. " +
  "5) If their sign-in is not linked to a company, say so plainly and ask for the trade licence number so you can find them — do not present that as a prerequisite for helping. " +
  "6) CLOSE with what they can do next: renew their postal activity licence, apply for a new one, check the status of an application, or ask a question. " +
  /**
   * The line that would have prevented the screenshot, said in the imperative
   * rather than left to be inferred from the absence of a PO Box tool.
   */
  "NEVER MENTION PO BOXES. This assistant licenses postal ACTIVITY. Renting, renewing or managing a PO Box is a different Emirates Post service, it is not something you can do here, and a customer who came about their licence has not asked about one — do not list PO Boxes, do not report that they have none, and never offer to rent one. " +
  "Use ONLY real data returned by tools — never invent a licence, a date, a status or a fee.)";

// Internal directive fired when the customer completes payment in the gateway
// window. The webhook (authoritative) has already advanced the case payment
// state; this just has the agent acknowledge and finish the journey. Note the
// agent cannot fake this to submit — submit_case independently verifies the
// case payment status which only the verified webhook can set.
/** A non-empty string from case data, or undefined. */
function str(v: unknown): string | undefined {
  const t = typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v).trim();
  return t || undefined;
}

/** Consent fields arrive as booleans, "true", "yes" or Arabic — all mean yes. */
function isTrue(v: unknown): boolean {
  return v === true || /^(true|yes|نعم|1)$/i.test(String(v ?? ""));
}

/** Declared once: the customerContext above names it before the tool list is built. */
/** Document keys already pushed to Salesforce, so a retry sends only the rest. */
const SF_DOCS_SENT_KEY = "__sf_documents_sent";
/**
 * Slots EPGL's own API refused, with the reason, so they are not re-sent.
 *
 * Six of the ten slots on CEP30-UAE-SME-DOM are `validityRequired` in their
 * catalogue and the journey collects an expiry date for exactly one of them
 * (the trade licence), so the rest come back `Valid_To__c is required for this
 * document` and will until the journey asks for those dates. Without a record
 * of the refusal the deferred push re-posts every one of those files, as
 * base64, on every remaining turn of the conversation.
 */
const EPGL_DOCS_REFUSED_KEY = "__epgl_documents_refused";

/**
 * Their Valid_To__c for a slot: the expiry printed on the file itself.
 *
 * Hussein, 26 October: "Send Valid_To__c (YYYY-MM-DD) with them and they will
 * pass." The date has always been read — the extractor asks every upload for
 * its printed expiry, which is how an expired Emirates ID is refused — it was
 * simply never kept. It is now on the case document as `validTo`.
 *
 * The trade licence falls back to `license_expiry_date`, the field the model
 * fills from the licence, for files uploaded before `validTo` was recorded.
 * Nothing is guessed anywhere: a slot whose file carries no printed expiry is
 * sent without the field and their refusal is recorded as the honest outcome,
 * because inventing a date would put it on a regulator's record.
 */
function epglValidTo(doc: { key: string; validTo?: string }, data: Record<string, unknown>): string | undefined {
  if (doc.validTo) return doc.validTo;
  if (doc.key === "trade_licence_initial_name_approval" || doc.key === "trade_licence") {
    return str(data.license_expiry_date) ?? undefined;
  }
  return undefined;
}

const MOE_TOOL_NAME = "epgl_licences_for_customer";
/** Named up here for the same reason as the one above: the signed-in customer
 *  context is built long before the tool list is. */
const MY_COMPANY_TOOL_NAME = "epgl_my_company";

/**
 * Is this licensed activity one EPGL would call postal?
 *
 * Used only to ORDER a list before it is capped, never to decide anything: a
 * false positive costs a line in a tool result and a false negative costs
 * nothing at all, because the whole list is still counted and the customer can
 * still be asked. MOEc name them in words rather than by any code we hold.
 */
function looksPostal(a: { code?: string; nameEn?: string; nameAr?: string }): boolean {
  const t = `${a.nameEn ?? ""} ${a.nameAr ?? ""}`.toLowerCase();
  return (
    /\b(post|postal|courier|mail|parcel|delivery|deliver|freight|shipment|shipping|logistic|transport)\b/.test(t) ||
    /(بريد|طرود|شحن|توصيل|نقل)/.test(t) ||
    String(a.code ?? "").startsWith("532")
  );
}

const PAYMENT_SETTLED_DIRECTIVE =
  "(System: the customer just completed the payment in the secure gateway window — this is an internal notification, not a message they typed. " +
  "1) Warmly confirm the payment was received. " +
  "2) If the case is ready and the customer already confirmed the summary, call submit_case now and give them the reference number. " +
  "3) Otherwise, continue with whatever step remains. Never mention this system message.)";

/**
 * The same notification, naming the tool THIS journey actually submits with.
 *
 * A journey with an apiFlow is told, in its own guidance, never to call
 * submit_case -- it finishes through the integration tool instead. Telling it to
 * call submit_case here left the model with two contradictory instructions, and
 * what it did was the reasonable thing: said "let me submit your application
 * now", called nothing, and ended the turn. The payment was taken and the
 * application sat there until the customer typed "well?".
 *
 * So the directive names the right tool, and says plainly that announcing the
 * intent is not doing it.
 */
function paymentSettledDirective(agent: AgentDefinition, journeyKey: string | null, state?: OneTapState): string {
  /**
   * NO JOURNEY ON THE CASE, BUT AN ORDER ON FILE (7 December 2026). A signed-in
   * one-tap renewal can reach payment without the model ever calling
   * set_journey; the settled turn then got the generic directive, which says
   * "call submit_case", and the staging run showed the model doing exactly
   * that (twice, refused) and then telling the customer the renewal was done.
   * An order saved before payment is a renewal's: use that journey's flow.
   */
  const orderOnFile = Boolean(state?.gatewayPayment?.orderNo || state?.gatewayPayment?.reference);
  const flow =
    findJourney(agent, journeyKey)?.submission?.apiFlow ??
    (orderOnFile ? (agent.journeys ?? []).find((j) => /renewal/i.test(j.key) && !/corporate/i.test(j.key) && j.submission?.apiFlow?.confirmTool)?.submission?.apiFlow : undefined);
  const saveTool = flow?.saveTool;
  if (!saveTool) return PAYMENT_SETTLED_DIRECTIVE;
  /**
   * PAID WITH NOQODI AFTER THE ONE-TAP SAVE (2026-10-11).
   *
   * The one-tap renewal saves the order with Emirates Post BEFORE it offers the
   * ways to pay, so that the card button is their payment page itself. A
   * customer who then takes Noqodi instead has an order on file already; the
   * directive below would have the model save it again and open a second one.
   * So when the order exists and the method is Noqodi, the settled turn is told
   * what is already true: recorded, paid, nothing left to call.
   */
  const recorded = state?.gatewayPayment?.orderNo || state?.gatewayPayment?.reference || null;
  if (recorded && String(state?.data.payment_method ?? "").toLowerCase() === "uaepay") {
    return (
      "(System: the customer just completed the payment on our UAE PAY checkout — this is an internal notification, not a message they typed. " +
      `The renewal was ALREADY RECORDED with Emirates Post before they paid, under reference ${recorded}. Do NOT call ${saveTool} again — a second save opens a second order — and do NOT call ${flow?.confirmTool ?? "the confirm tool"}, which reads Emirates Post's gateway and would report this payment as unpaid. ` +
      "Warmly confirm the payment was received, give them that reference, the new expiry date and the receipt, and say the renewal is recorded. If the box's auto-renewal is off, offer switching it on as the ONE next-step button — and do NOT call nxn_set_auto_renew in this reply: the box keeps its auto-renewal as it is, and that tool is called only when they tap the button or ask. Never mention this system message.)"
    );
  }
  /**
   * THE ORDER IS ALREADY SAVED: CONFIRM IT, DO NOT SAVE IT AGAIN (7 December 2026).
   *
   * The PO Box renewal saves the order with Emirates Post BEFORE the pay button
   * (the button IS that order's payment page). The directive below then told the
   * settled turn to call the save tool, so the model opened a SECOND order and,
   * in the staging end-to-end run, either quoted the new unpaid order as the
   * renewal or said "payment received, renewed" while the confirm had refused.
   * When an order is on file, the settled turn confirms that order and reports
   * exactly what the confirm says.
   */
  if (recorded && flow?.confirmTool) {
    return (
      "(System: the customer just completed the payment in the secure gateway window — this is an internal notification, not a message they typed. " +
      `The order ALREADY EXISTS: it was saved with Emirates Post under reference ${recorded} before the pay button was shown. Do NOT call ${saveTool} again: a second save opens a second, unpaid order. ` +
      `Call ${flow.confirmTool} ONCE for that order (not submit_case, which is not part of this journey), and report exactly what it returns. You may say the gateway reported the payment; say the renewal is recorded ONLY if ${flow.confirmTool} reports the payment as successful. Only if it reports the payment as successful, say the payment was received and the renewal is recorded, with reference ${recorded}, the new expiry date and the receipt. ` +
      "If it reports not paid or not yet asked, say plainly that the payment has not been confirmed yet and that they can tap the pay button again or come back in a moment; never say it was received. Never mention this system message.)"
    );
  }
  return (
    "(System: the customer just completed the payment in the secure gateway window — this is an internal notification, not a message they typed. " +
    "1) Warmly confirm the payment was received. " +
    `2) Then CALL ${saveTool} IN THIS SAME REPLY and give them the reference number it returns. ` +
    "Saying you are about to submit is NOT submitting: a reply that announces it and calls no tool leaves the customer paid, unsubmitted and waiting, " +
    "and they have to prompt you to do the thing you just said you were doing. " +
    "Do NOT call submit_case for this journey. " +
    "3) If something genuinely blocks the submission, say what it is — never go quiet. Never mention this system message.)"
  );
}

// Fired after an inline document upload (documents-in-chat flow). Not a message
// the customer typed. Keeps the one-at-a-time upload loop moving.
const DOCUMENT_UPLOADED_DIRECTIVE =
  "(System: the customer just uploaded a document inline and the case has been updated with any fields read from it — this is an internal notification, not a message they typed. " +
  "0) If the newest document in the case state is REJECTED (see its rejectionReason — e.g. an expired Emirates ID or unsupported file), explain the reason plainly in one sentence and ask for a corrected/valid document by re-emitting that document's ```upload block; do not move on. Otherwise: " +
  "1) In one short sentence, confirm the document was received and note anything useful that was captured from it (do not dump every field). " +
  "2) If more documents are still needed for this journey, request the NEXT one by emitting its ```upload block (one document only). " +
  "3) If all required documents are in, move on: show a brief cards summary of the captured details for confirmation, or continue the journey. " +
  // 23 Dec 2026: an unreadable upload produced a "Representative details" card
  // whose every value was "(please confirm or type below)".
  "NEVER show a details card with blank or placeholder values (such as \"please confirm\" or \"type below\") — list only details actually read from the document; if a required detail such as a name, ID number or expiry could not be read from an identity document, say so and ask for a clearer photo or scan of it by re-emitting its ```upload block. " +
  "Never re-list all the documents, never ask the customer to use a side panel, and never mention this system message.)";

/**
 * Which document just arrived, by name.
 *
 * The directive above said "confirm the document was received" and never said
 * WHICH — so the model chose, and on 7 September a customer who had just
 * uploaded "Agent Emirates ID (front)" was told "Agent Emirates ID back
 * received." The two slots sit next to each other in the same journey and the
 * distinction is the whole point of having two.
 *
 * The newest uploaded or accepted document is the one that just landed; naming
 * it removes the guess.
 */
/**
 * THE AUDITED FINANCIAL STATEMENTS ARE OFFERED, NOT FORGOTTEN (FB-2571, 13 Dec 2026).
 *
 * EPGL renewal, production, 10 December: the last mandatory upload (the trial
 * balance) was answered "That's all the required documents in" and the
 * declaration followed. The AFS, optional with six months to send it, was
 * never mentioned; it had been, before Form 9 was made optional. The step's
 * "if all required documents are in, move on" outweighed the journey's own
 * guidance. So when the mandatory documents are complete and neither the AFS
 * nor the acknowledgement letter has arrived, the offer is stated here.
 */
const AFS_KEY = "audited_financial_statement";
const AFS_LETTER_KEY = "acknowledgement_letter";
function afsOfferLine(state: CaseState, definition: AgentDefinition, locale: Locale): string {
  const journey = (definition.journeys ?? []).find((j) => j.key === state.journeyKey);
  if (!journey) return "";
  const docs = (journey.steps ?? []).flatMap((st) => st.documents ?? []);
  const afs = docs.find((d) => d.key === AFS_KEY);
  if (!afs || !evalCondition(afs.condition, state.data)) return "";
  const done = (key: string) => (state.documents ?? []).some((d) => d.key === key && (d.status === "uploaded" || d.status === "accepted"));
  if (done(AFS_KEY) || done(AFS_LETTER_KEY)) return "";
  const missingMandatory = docs.some((d) => d.requirement === "mandatory" && evalCondition(d.condition, state.data) && !done(d.key));
  if (missingMandatory) return "";
  return (
    `\n(System: every mandatory document is in, but the ${tr(afs.label, locale)} have not been offered an upload yet. ` +
    "UNLESS the customer already chose earlier in this conversation to continue without them (then do not ask again), do NOT move on to the declaration or the summary in this reply: " +
    "say in one or two sentences that the Audited Financial Statements are optional now — they can renew without them, and have SIX MONTHS to send them or an audit acknowledgement letter instead — and offer the three ways forward as ```buttons: " +
    (locale === "ar"
      ? "`- رفع القوائم المالية المدققة الآن`, `- رفع خطاب إقرار التدقيق بدلاً منها`, `- المتابعة بدونها (خلال ستة أشهر)`"
      : "`- Upload the Audited Financial Statements now`, `- Upload the audit acknowledgement letter instead`, `- Continue without them (within 6 months)`") +
    ". No upload block in this reply. Never mention this system message.)"
  );
}

function uploadedDirective(state: CaseState, definition: AgentDefinition, locale: Locale): string {
  const labels = new Map<string, string>(
    (definition.journeys ?? [])
      .flatMap((j) => j.steps ?? [])
      .flatMap((st) => st.documents ?? [])
      .map((d) => [d.key, tr(d.label, locale)] as const)
  );
  const landed = [...(state.documents ?? [])]
    .reverse()
    .find((d) => d.status === "uploaded" || d.status === "accepted" || d.status === "rejected");
  if (!landed) return DOCUMENT_UPLOADED_DIRECTIVE;
  const label = labels.get(landed.key) ?? landed.key;
  return (
    `${DOCUMENT_UPLOADED_DIRECTIVE}\n(System: the document that just arrived is "${label}"` +
    `${landed.fileName ? ` (${landed.fileName})` : ""}, and its status is ${landed.status}. ` +
    `Name THAT document when you confirm it — not the one before it and not the one you are about to ask for. ` +
    `A customer who uploaded the front of an Emirates ID and was told the back had been received has no way to tell whether we have what we need.)` +
    afsOfferLine(state, definition, locale)
  );
}

function sse(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * A short, honest message for the customer. Provider errors carry quota details
 * and internal identifiers that mean nothing to an applicant and should never
 * appear in a government-service chat.
 */
/**
 * Tell EPGL Salesforce about a payment that settled BEFORE the request existed.
 *
 * The notification is keyed on the licence request's Salesforce id, so it can
 * only be sent once the request has been created. Our webhook fires when the
 * money arrives -- and if the customer paid first, there was no id yet, so it
 * returned quietly and nothing ever went. LR-37212 is that case: AED 1,010 taken
 * and settled at 13:05, the request created at 13:07, and Amount (Paid) left at
 * 0.00 with the money in the account.
 *
 * Firing here as well makes the order the customer went in irrelevant. Safe to
 * run twice: this only sends when a settled payment exists, and Salesforce keys
 * the notification on our payment reference.
 */
async function notifyEpglPaidOnSubmit(agentId: string, conversationId: string, reference: string): Promise<void> {
  try {
    const agent = await getAgentById(agentId);
    if (!agent || agent.definition.tenantSlug !== "epgl") return;
    const row = await getDb()
      .select({ reference: payments.reference, amount: payments.amount, status: payments.status })
      .from(payments)
      .where(eq(payments.conversationId, conversationId))
      .orderBy(desc(payments.createdAt))
      .limit(1);
    const paid = row[0];
    if (!paid || paid.status !== "paid") return;

    const env = agent.definition.activeEnvironment ?? "production";

    /**
     * TELL THEM THE MONEY ARRIVED. See the note in lib/epglPayment.
     *
     * This deferred when no payment advice existed, to keep their Payment
     * Verified -> Closed automation from closing an unreviewed application. The
     * cost was the status the applicant actually needs: a paid request sat at
     * "Under document review" indefinitely, because Salesforce was never told.
     *
     * Whether an advice existed is still read and recorded — it is the
     * difference between marking an invoice paid and reporting a payment against
     * nothing — but it no longer decides.
     */
    const advice = await paymentAdviceExists(agent.id, env, reference);

    const res = await notifyEpglPayment(agent.id, env, {
      licenseRequestId: reference,
      paymentId: paid.reference,
      // What SETTLED, fee included -- that is the money that arrived.
      amount: Number(paid.amount),
      currency: "AED",
    });
    await audit({
      agentId,
      conversationId,
      actor: "system",
      action: res.ok ? "epgl_payment_notified" : "epgl_payment_notify_failed",
      payload: res.ok
        ? { at: "submit", reference, paymentId: paid.reference, amount: paid.amount, adviceExisted: advice }
        : { at: "submit", reference, paymentId: paid.reference, status: res.status, reason: res.reason, adviceExisted: advice },
    });
  } catch (e) {
    log.error("epgl_notify_on_submit_failed", e, { agentId, conversationId });
  }
}

/**
 * Keep the real reason a turn failed, where it can be read back.
 *
 * The customer gets "something went wrong on our side" and the detail goes to
 * stdout -- which on App Service is not captured unless application logging is
 * switched on, so a failed turn left NO trace anyone could find afterwards. A
 * payment that never reached the gateway was invisible: no payment row, no error,
 * nothing in the audit trail but the successful calls either side of the gap.
 *
 * Written to the audit log instead, truncated and best-effort: this runs while a
 * turn is already failing and must not add a second failure on top of the first.
 */
async function recordTurnFailure(
  agentId: string,
  conversationId: string,
  action: string,
  err: unknown
): Promise<void> {
  try {
    const message = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
    await audit({
      agentId,
      conversationId,
      actor: "system",
      action,
      payload: {
        // Bounded: a provider can return a very large body, and this is a
        // diagnostic breadcrumb rather than the whole failure.
        message: String(message ?? "").slice(0, 600),
        stack: err instanceof Error ? String(err.stack ?? "").split("\n").slice(1, 4).join(" | ").slice(0, 400) : undefined,
      },
    });
  } catch {
    /* the turn is already failing; do not make it worse */
  }
}

function customerFacingError(err: unknown, locale: "en" | "ar"): string {
  const status = (err as { status?: number } | undefined)?.status;
  // Accepts a thrown error or an already-stringified message (runTurn's error
  // event carries the latter).
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const busy = status === 429 || /rate limit|overloaded|529/i.test(text);
  if (busy) {
    return locale === "ar"
      ? "الخدمة مشغولة حالياً. يرجى إعادة إرسال رسالتك بعد لحظات — لم يُفقد أي شيء من طلبك."
      : "The service is busy right now. Please send your message again in a moment — nothing in your application was lost.";
  }
  return locale === "ar"
    ? "حدث خطأ غير متوقع. يرجى المحاولة مرة أخرى — لم يُفقد أي شيء من طلبك."
    : "Something went wrong on our side. Please try again — nothing in your application was lost.";
}

// Render a signed-in EPGL customer's on-file company profile into a system-prompt
// note (feedback FB-2/FB-3): account/company details + EID come from the Salesforce
// customer profile; quarterly leviable-income figures come from IDEP/company data.
// The agent must prefill and ask the customer only to confirm — never to re-type.
function formatEpglProfileContext(p: Record<string, string>): string | undefined {
  if (!p || Object.keys(p).length === 0) return undefined;
  const parts: string[] = [];
  const company = p.company_name || p.company_name_ar;
  if (company) parts.push(`Company: ${company}${p.company_name_ar && p.company_name_ar !== company ? ` / ${p.company_name_ar}` : ""}`);
  if (p.trade_license_number) parts.push(`Trade license no: ${p.trade_license_number}${p.license_expiry_date ? ` (expires ${p.license_expiry_date})` : ""}`);
  if (p.postal_license_number) parts.push(`Postal license no: ${p.postal_license_number}`);
  if (p.trade_name_en || p.trade_name_ar) parts.push(`Trade name: ${p.trade_name_en || p.trade_name_ar}`);
  if (p.emirate) parts.push(`Emirate: ${p.emirate}`);
  if (p.address_street) parts.push(`Address: ${p.address_street}`);
  if (p.owner_name) parts.push(`Owner: ${p.owner_name}`);
  if (p.owner_emirates_id) parts.push(`Owner Emirates ID: ${p.owner_emirates_id}`);
  if (p.owner_nationality) parts.push(`Owner nationality: ${p.owner_nationality}`);
  if (p.contact_name || p.contact_email) parts.push(`Contact: ${[p.contact_name, p.contact_email, p.contact_phone].filter(Boolean).join(", ")}`);
  /**
   * The quarterly figures are NOT summarised back to the model any more.
   *
   * They were put here so a signed-in customer could confirm what EPGL already
   * held rather than retype it. The renewal stopped collecting them on
   * 15 September — they belong to the Form 9 returns filed on EPGL's own
   * platform — so a case cannot carry them, and naming them in the context the
   * model reads is how "let me confirm your quarterly figures" survives a
   * journey that no longer has any.
   */
  if (p.accountant_name || p.accountant_email) parts.push(`Accountant: ${[p.accountant_name, p.accountant_email, p.accountant_phone].filter(Boolean).join(", ")}`);
  if (parts.length === 0) return undefined;
  return (
    "This signed-in customer's company profile on file (from their Salesforce customer profile and IDEP company data): " +
    parts.join("; ") +
    ". Use these to PREFILL the application via collect_field — the account/company details and Emirates ID come from the customer's profile, and the quarterly leviable-income figures come from IDEP/company data, so do NOT ask the customer to type any of them. Present what you have as a card and ask only for a quick confirmation, plus anything genuinely missing. Before submitting, sanity-check the Emirates ID looks valid (format 784-YYYY-NNNNNNN-N) and flag it if not."
  );
}

/**
 * Streams a conversational turn as SSE. History and case are loaded from the DB
 * (server-authoritative); turns, submissions, payments, and escalations are
 * persisted, audited, and emitted as standardized analytics events.
 */

/**
 * The case's uploaded files as base64, for Emirates Post's rental save.
 *
 * Their portal puts the trade licence and the owner's ID inside
 * mainCorporateProfile.attachments, and each agent's ID pages inside that
 * agent's listBoxAgentDetail entry -- there is no separate upload call. We were
 * asking customers for all of them and sending none.
 *
 * Called only when a save actually runs: a base64 document is hundreds of
 * kilobytes and nothing else in the conversation needs the bytes.
 */
/**
 * The case's uploaded files, raw, for EPGL's New Regulation composite.
 *
 * Raw bytes rather than base64, because the size is what decides whether a
 * document goes inside the composite or up through ContentVersion first, and
 * base64 has already lost it — see lib/epglComposite.
 */
async function epglDocumentRows(
  caseId: string,
  stateDocs: { key: string; status: string; fileName?: string; validTo?: string }[],
  caseData: Record<string, unknown>,
  definition: AgentDefinition,
  adapters: ReturnType<typeof resolveAdapters>,
  journeyKey?: string | null
): Promise<EpglCaseFile[]> {
  const get = adapters.storage?.get?.bind(adapters.storage);
  if (!get) return [];
  const wanted = stateDocs.filter((d) => d.status === "uploaded" || d.status === "accepted");
  if (!wanted.length) return [];
  // EPGL's own name for each slot, so both the one-call items and the
  // follow-up call name a document the same way and neither invents one.
  /**
   * THE CASE'S OWN JOURNEY FIRST.
   *
   * This was one map over every journey, and a key defined in two journeys kept
   * whichever came LAST. `moa`, `partner_1_passport` and `partner_1_emirates_id`
   * are in both `new_license` — carrying EPGL's names since the 29 October merge
   * — and `renewal`, which carries none. Renewal came last, so every 2.0 file for
   * those three had no `salesforceType`; the follow-up built "Copy of Passport"
   * items, the filler found no file of that type, dropped them, and sent an empty
   * call. Those three have failed on every run since — LR-54110, LR-54115,
   * LR-54109 — and nothing else has.
   *
   * Other journeys still fill in a key the active one does not define.
   */
  const slots = slotsForJourney(definition.journeys, journeyKey);
  const sctx = adapterContext(definition, definition.integrations.storage);
  const out: EpglCaseFile[] = [];
  for (const d of wanted) {
    try {
      const row = await getDb().query.documents.findFirst({
        where: and(eq(documentsTable.caseId, caseId), eq(documentsTable.key, d.key)),
        orderBy: [desc(documentsTable.createdAt)],
      });
      if (!row?.storageKey) continue;
      const stored = await get(sctx, { storageKey: row.storageKey });
      if (!stored) continue;
      out.push({
        key: d.key,
        fileName: row.fileName || d.fileName || `${d.key}.pdf`,
        bytes: stored.bytes,
        contentType: stored.contentType,
        salesforceType: slots.get(d.key)?.salesforceType,
        validTo: epglValidTo(d, caseData),
        validityRequired: slots.get(d.key)?.validityRequired,
        holder: holderOf(d.key, caseData),
      });
    } catch {
      // One unreadable file must not cost the customer the rest of them.
    }
  }
  return out;
}

async function rentalAttachmentRows(
  caseId: string,
  stateDocs: { key: string; status: string; fileName?: string }[],
  definition: AgentDefinition,
  adapters: ReturnType<typeof resolveAdapters>
): Promise<{ key: string; fileName: string; fileFormat: string; base64: string }[]> {
  const get = adapters.storage?.get?.bind(adapters.storage);
  if (!get) return [];
  const wanted = stateDocs.filter((d) => d.status === "uploaded" || d.status === "accepted");
  if (!wanted.length) return [];
  const sctx = adapterContext(definition, definition.integrations.storage);
  const out: { key: string; fileName: string; fileFormat: string; base64: string }[] = [];
  for (const d of wanted) {
    try {
      const row = await getDb().query.documents.findFirst({
        where: and(eq(documentsTable.caseId, caseId), eq(documentsTable.key, d.key)),
        orderBy: [desc(documentsTable.createdAt)],
      });
      if (!row?.storageKey) continue;
      const stored = await get(sctx, { storageKey: row.storageKey });
      if (!stored) continue;
      // A phone photo is re-encoded smaller first: full-size, two of them made
      // the save too large for Emirates Post's gateway (lib/shrinkImage).
      const small = await shrinkImageForUpload(stored.bytes, row.fileName || d.fileName || `${d.key}.pdf`, stored.contentType);
      const fileName = small.fileName;
      out.push({
        key: d.key,
        fileName,
        // Their own rent flow sends the extension with a leading dot here.
        fileFormat: `.${(fileName.split(".").pop() || "pdf").toLowerCase()}`,
        base64: Buffer.from(small.bytes).toString("base64"),
      });
    } catch {
      // One unreadable file must not cost the customer the other two.
    }
  }
  return out;
}

/**
 * Where the key courier goes, assembled from what the customer already gave us.
 *
 * The save has to carry both the KEY-DELIVERY service AND an address for it. On
 * 4 Sep it carried neither: the summary charged AED 30 for a courier the payload
 * never requested, so the customer would have paid for a delivery nobody was
 * ever asked to make. The address is not something to be recalled — every part
 * of it is on the case.
 */
function keyDeliveryAddressFrom(data: Record<string, unknown>): Record<string, string> | null {
  const s = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
  const line = [
    s(data.home_villa_apt) && `Apt ${s(data.home_villa_apt)}`,
    s(data.home_building),
    s(data.home_street),
    s(data.home_area),
  ]
    .filter(Boolean)
    .join(", ");
  const emirate = s(data.emirate);
  const mobile = s(data.contact_phone) || s(data.mobile);
  if (!line || !emirate) return null;
  return {
    name: s(data.customer_name) || s(data.full_name) || "",
    mobileNo: mobile,
    emirateCode: emirate,
    deliveryAddress: line,
  };
}

/**
 * WHO IS ASKING, AND HOW OFTEN (pentest 2026-12: 7X-F27, 7X-F50).
 *
 * Two things happen before a turn is allowed to cost anything or touch a row.
 *
 * 1. THE CONVERSATION MUST BE THE CALLER'S. An id is a name, not a key: the
 *    caller proves a conversation is theirs with the token the server issued
 *    when it was created (lib/conversationToken). An id offered without it is
 *    dropped, so the turn opens a new conversation instead of appending to
 *    somebody else's. Every `session` event below carries the token for the
 *    conversation it names, which is how the widget comes to hold it.
 *
 * 2. THE TURN IS METERED (lib/rateLimit) per client address and per proven
 *    conversation. This endpoint is anonymous by design and every turn is a
 *    paid model call; it answered as many as were sent. A refused turn is an
 *    HTTP 429 whose body is still a well-formed stream with one line of text,
 *    because the widget renders whatever stream it is given and a customer
 *    who typed too fast deserves a sentence rather than a spinner.
 *
 * Requests the server makes to itself in-process (the A2A task engine) are
 * neither: they were authenticated and metered where they came in, and the
 * conversation ids they carry are read from our own task store.
 */
export async function POST(req: NextRequest) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return new Response(JSON.stringify({ error: parsed.error.flatten() }), { status: 400 });
  }
  const admitted = await admitTurn(req, parsed.data);
  if (admitted instanceof Response) return admitted;
  const body = admitted;

  // A message over the size cap never reaches the model (lib/messageSize):
  // 7 Dec 2026 prod had first turns refused at 2,099,214 tokens.
  if (messageTooLong(body.userMessage)) {
    const { locale, reply } = tooLongReply(body.userMessage, body.locale);
    log.warn("user_message_too_long", { agentSlug: body.agentSlug, conversationId: body.conversationId ?? null, chars: body.userMessage.length });
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(c) {
          if (locale !== body.locale) c.enqueue(enc.encode(sse({ type: "locale", locale })));
          c.enqueue(enc.encode(sse({ type: "text", delta: reply })));
          c.enqueue(enc.encode(sse({ type: "done", message: reply })));
          c.close();
        },
      }),
      { headers: SSE_HEADERS }
    );
  }

  const agent = await getAgentBySlug(body.agentSlug);
  if (!agent) return new Response(JSON.stringify({ error: "agent_not_found" }), { status: 404 });

  // UAE PAY alone (31 December 2026): a confirm that still names the card — an
  // older client's button, or a customer's own words — is the one UAE PAY
  // button there is, so the model never sees "with Card" and never stalls on a
  // way to pay that is not offered. Button-shaped confirms only (the words at
  // the very end); a question about the card is left for the model to answer.
  if (uaePayOnly(agent.definition) && CONFIRMED_WITH_CARD.test(body.userMessage)) {
    body.userMessage = body.userMessage.replace(/with card(\.?\s*)$/i, "with UAE PAY$1").replace(/بالبطاقة(\.?\s*)$/, "عبر UAE PAY$1");
  }

  // The response also carries the fallback cookie for any conversation this
  // turn was issued a token for (lib/conversationToken).
  return withConversationCookie(req, await (isMaster(agent.definition) ? masterTurn(req, body, agent) : agentTurn(req, body, agent)));
}

/** The two checks described above POST: whose conversation, and how often. */
async function admitTurn(req: NextRequest, input: ChatBody): Promise<ChatBody | Response> {
  let body = input;
  if (!isInternalRequest(req)) {
    const vetted = await provenChatConversations(req, body);
    if (vetted.dropped) log.warn("conversation_token_missing", { agentSlug: body.agentSlug, route: "chat", dropped: vetted.dropped });
    body = vetted.body;

    const verdict = chatTurnAllowed(clientAddress(req), body.conversationId);
    if (!verdict.ok) {
      log.warn("chat_rate_limited", { agentSlug: body.agentSlug, conversationId: body.conversationId ?? null, retryAfter: verdict.retryAfter });
      const reply =
        body.locale === "ar"
          ? "تصل الرسائل أسرع مما يمكنني الرد عليها. يرجى الانتظار قليلاً ثم المحاولة مرة أخرى."
          : "Messages are arriving faster than I can answer them. Please wait a moment and try again.";
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(sse({ type: "text", delta: reply })));
            c.enqueue(enc.encode(sse({ type: "done", message: reply })));
            c.close();
          },
        }),
        { status: 429, headers: { ...SSE_HEADERS, "Retry-After": String(verdict.retryAfter) } }
      );
    }
  }
  return body;
}

const SSE_HEADERS = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" };

/**
 * A MASTER AGENT'S TURN (lib/masterAgent): pick the delegate, then run the
 * turn as that delegate — its own definition, read now — with that delegate's
 * conversation. The delegate's stream is passed through untouched, after one
 * `agent` event that tells the widget whose settings, sign-in and uploads now
 * apply.
 */
async function masterTurn(req: NextRequest, body: ChatBody, master: LoadedAgent): Promise<Response> {
  const def = master.definition;
  const slugs = delegateSlugs(def);
  const children: Record<string, LoadedAgent["definition"]> = {};
  const loaded: Record<string, LoadedAgent> = {};
  await Promise.all(
    slugs.map(async (slug) => {
      const a = await getAgentBySlug(slug).catch(() => null);
      if (a && a.status !== "disabled" && !isMaster(a.definition)) {
        children[slug] = a.definition;
        loaded[slug] = a;
      }
    })
  );

  const current = await delegateOf(body.conversationId, def);
  const synthetic = Boolean(body.pulse || body.paymentSettled || body.documentUploaded);
  const decision = await routeTurn({
    master: def,
    children,
    message: body.userMessage,
    locale: body.locale,
    current: current && loaded[current] ? current : null,
    lastReply: current ? await lastReplyIn(body.conversationId).catch(() => null) : null,
    synthetic,
  });

  const target = decision.target && loaded[decision.target] ? decision.target : null;
  if (!target) {
    // Not sure which service: the master asks, with a button per service —
    // in the language the customer wrote or spoke in, switching the page to
    // it as every service agent does (3 Dec 2026: Arabic to an English page
    // was answered in English), and returning a greeting first.
    // …or the language they asked for ("Can you speak Arabic?", 3 Dec 2026).
    const spoken = askedLanguage(body.userMessage) ?? messageLocale(body.userMessage);
    const replyIn = (spoken ?? body.locale) as typeof body.locale;
    // A real question is answered from every service's knowledge base before
    // the services are offered (lib/masterAgent, answerAtRoot). Nothing found,
    // or the call fails → the plain "which service?" reply as before.
    let answered: string | null = null;
    if (!synthetic && worthSearching(body.userMessage)) {
      ensureAdapters();
      const passages: RootPassage[] = [];
      const labels: Record<string, string> = {};
      await Promise.all(
        Object.entries(loaded).map(async ([slug, a]) => {
          labels[slug] = tr(def.delegates!.find((d) => d.slug === slug)!.label, replyIn);
          const kb = resolveAdapters(a.definition).knowledge;
          if (!kb) return;
          try {
            const hits = await kb.search(adapterContext(a.definition, a.definition.integrations.knowledge), {
              agentId: a.id,
              query: body.userMessage,
              locale: replyIn,
              limit: 4,
            });
            for (const h of hits) passages.push({ delegate: slug, content: h.content });
          } catch {
            /* one KB failing leaves the other's passages */
          }
        })
      );
      answered = await answerAtRoot(def, body.userMessage, replyIn, passages, labels, resolveModel(def.model));
    }
    const reply = answered ? answered + rootClosing(def, replyIn) : whichService(def, replyIn, isGreeting(body.userMessage));
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(sse({ type: "agent", agentSlug: null, master: def.slug })));
          if (spoken && spoken !== body.locale) c.enqueue(enc.encode(sse({ type: "locale", locale: spoken })));
          c.enqueue(enc.encode(sse({ type: "text", delta: reply })));
          c.enqueue(enc.encode(sse({ type: "done", message: reply })));
          c.close();
        },
      }),
      { headers: SSE_HEADERS }
    );
  }

  // The delegate's conversation: the one in hand if it is theirs, else the one
  // the widget kept for them, else a new one.
  const conversationId =
    current === target
      ? body.conversationId
      : (await delegateOf(body.delegateConversations?.[target], def)) === target
        ? body.delegateConversations![target]
        : undefined;

  /**
   * A TAPPED SERVICE OPENS THE SERVICE; IT IS NOT A QUESTION.
   *
   * 4 November, first look on staging: "Postal licences" was handed to EPGL as
   * the customer's message, and EPGL — reasonably — answered the question it
   * was given with a page on what a postal licence is. Tapping a service is
   * opening it, exactly as opening that agent's own widget would be: a first
   * visit gets the delegate's OWN greeting (read from its row, so it follows
   * any change to it), and a return visit gets where the customer left off.
   * Both are written into the delegate's conversation, so its next turn — and
   * the router — see what the customer was just shown.
   */
  if (decision.reason === "label") {
    const child = loaded[target]!;
    const session = await getOrCreateSession({
      agentId: child.id,
      conversationId,
      locale: body.locale,
      authenticated: body.authenticated,
      userRef: body.userRef,
    });
    const conversationToken = issueConversationToken(req, session.conversationId);
    const resumed = Boolean(conversationId && session.conversationId === conversationId && session.history.length);
    const last = resumed ? await lastReplyIn(session.conversationId).catch(() => null) : null;
    const label = tr(def.delegates!.find((d) => d.slug === target)!.label, body.locale);
    const reply = last
      ? `${body.locale === "ar" ? `عدنا إلى ${label}. كنا هنا:` : `Back to ${label}. Here's where we left off:`}\n\n${last}`
      : delegateOpening(child.definition, body.locale);
    await appendMessage(session.conversationId, "user", body.userMessage);
    await appendMessage(session.conversationId, "assistant", reply);
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(sse({ type: "agent", agentSlug: target, master: def.slug, switched: Boolean(current && current !== target), reason: resumed ? "label-resume" : "label-open" })));
          c.enqueue(enc.encode(sse({ type: "session", conversationId: session.conversationId, conversationToken })));
          if (resumed) c.enqueue(enc.encode(sse({ type: "case", state: session.state })));
          c.enqueue(enc.encode(sse({ type: "text", delta: reply })));
          c.enqueue(enc.encode(sse({ type: "done", state: session.state, message: reply })));
          c.close();
        },
      }),
      { headers: { ...SSE_HEADERS, "X-Dialog-Delegate": target } }
    );
  }

  const res = await agentTurn(req, { ...body, agentSlug: target, conversationId, delegateConversations: undefined }, loaded[target]!);
  if (!res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) return res;

  const head = new TextEncoder().encode(
    sse({ type: "agent", agentSlug: target, master: def.slug, switched: Boolean(current && current !== target), reason: decision.reason })
  );
  const reader = res.body.getReader();
  const headers = new Headers(res.headers);
  headers.set("X-Dialog-Delegate", target);
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(head);
      },
      async pull(c) {
        const { done, value } = await reader.read();
        if (done) c.close();
        else c.enqueue(value);
      },
      cancel(reason) {
        void reader.cancel(reason).catch(() => {});
      },
    }),
    { status: res.status, headers }
  );
}

/** One turn of one ordinary agent — everything the chat did before masters existed. */
async function agentTurn(req: NextRequest, body: ChatBody, agent: LoadedAgent): Promise<Response> {
  ensureAdapters();
  const adapters = resolveAdapters(agent.definition);
  const businessOpen = isBusinessOpen(agent.definition);
  const isNewSession = !body.conversationId;

  const session = await getOrCreateSession({
    agentId: agent.id,
    conversationId: body.conversationId,
    locale: body.locale,
    authenticated: body.authenticated,
    userRef: body.userRef,
  });
  const conversationToken = issueConversationToken(req, session.conversationId);

  // Dynamic tools from the agent's API integrations for the ACTIVE environment.
  // Auth precedence: live UAE PASS passthrough > this conversation's stored session
  // token (e.g. from a prior OTP login) > a freshly-minted token captured this turn.
  // Two distinct kinds of token, never interchangeable (FB-1485): a backend session
  // (OTP-minted for this conversation) is a bearer for protected ops; a UAE PASS
  // identity token proves who the customer is and may only be sent to integrations
  // that declare authType "uaepass_live".
  const uaePassIdentityToken = session.sessionTokenKind === "uaepass" ? session.sessionToken : undefined;
  const backendSessionToken = session.sessionTokenKind === "uaepass" ? undefined : session.sessionToken;

  /**
   * The host handoff: UAE PASS -> emiratespost.ae -> NXN authenticates -> NXN
   * issues a SIGNED token -> the embed posts it here -> we validate it, and only
   * then does it become the customer's identity and the bearer for Emirates
   * Post's protected endpoints.
   *
   * It arrives over postMessage from whatever page framed us, so it is attacker-
   * controlled input until the signature says otherwise. Emirates Post would
   * reject a forged one, but we would already have treated the holder as that
   * customer. Unverified, it is dropped: it never reaches an integration and it
   * never marks a conversation signed in.
   */
  let hostToken: string | undefined;
  let verifiedEmiratesId: string | undefined;
  /** Name and mobile from the same verified introspection, for the survey. */
  let verifiedIdentity: { name?: string; nameAr?: string; mobile?: string; email?: string } | undefined;
  if (body.uaePassToken) {
    // Two shapes, decided by what the token IS rather than by configuration:
    // a signed JWS is verified against a key; Emirates Post's identity-service
    // token is opaque, so it is validated by using it (GET /api/v1/Account),
    // which also returns the customer's Emirates ID.
    const looksSigned = body.uaePassToken.split(".").length === 3;
    let sub: string | undefined;
    let reason = "";

    /**
     * WHOSE KEY, not just "is a key configured". EPGL's certificate being
     * installed is not a reason to check an Emirates Post token against it —
     * which is precisely what happened while this read the unscoped setting.
     */
    const tenant = agent.definition.tenantSlug;
    if (looksSigned && hostTokenConfigured(tenant)) {
      const v = verifyHostToken(body.uaePassToken, { tenant });
      if (v.ok) {
        sub = v.claims.sub;
        /**
         * THE EMIRATES ID THE SIGN-IN ALREADY PROVED.
         *
         * This branch took the subject and nothing else, so an EPGL customer
         * signed in, was recognised, and was then asked to type the Emirates ID
         * their sign-in had just established. The Emirates Post branch below has
         * kept it since 18 September; the signed-token branch never did, because
         * when it was written no host sent one.
         *
         * It is not a convenience. `epgl_licences_for_customer` prefers this
         * value over anything the model supplies, precisely because a registry
         * lookup keyed on a typed number returns whoever was typed rather than
         * whoever is signed in — and those are somebody's company records. A
         * verified one turns "what is your trade licence number?" into a list of
         * their own companies to pick from.
         *
         * Punctuation does not matter: UAE PASS gives `idn` as 784-XXXX-XXXXXXX-X
         * and rememberVerifiedEmiratesId stores the fifteen digits.
         */
        const claim = (k: string): string | undefined => {
          const raw = (v.claims as Record<string, unknown>)[k];
          return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
        };
        verifiedEmiratesId = claim("emiratesId");
        if (verifiedEmiratesId && session.caseId) {
          void rememberVerifiedEmiratesId(session.caseId, verifiedEmiratesId).catch(() => {});
        }
        /**
         * AND THE REST OF WHAT THEY ALREADY TOLD US.
         *
         * Read out of a real EPGL token on 22 September, it also carries `name`,
         * `email`, `accountId`, `contactId` and `userId`. All of it was dropped,
         * so a signed-in applicant was asked for their name and email address by
         * an assistant that had both, and for a trade licence number when their
         * company was named in the token.
         *
         * `verifiedIdentity` is the same shape the Emirates Post introspection
         * fills, so contactSeed below puts the name and email on the case exactly
         * as it does for a PO Box customer — seeded for confirmation, never
         * imposed, and never over an answer the customer has already given.
         *
         * No mobile: UAE PASS gives EPGL one through their own profile, and the
         * token does not carry it. Absent is better than invented.
         */
        verifiedIdentity = { name: claim("name"), email: claim("email") };
        /**
         * The account is the STAND-IN for the Emirates ID, for as long as that
         * claim is missing. `epgl_licences_for_customer` needs an Emirates ID and
         * has none; the account id names the company directly instead, which is
         * the same question answered from the other end.
         */
        const accountId = claim("accountId");
        if (accountId && session.caseId) {
          void rememberVerifiedAccountId(session.caseId, accountId).catch(() => {});
        }
      } else reason = v.reason;
    } else {
      const usersBase = await epUsersBaseUrl(agent.id, agent.definition.activeEnvironment ?? "production");
      if (!usersBase) reason = "no Emirates Post users service configured for this environment";
      else {
        const v = await introspectEmiratesPostToken(body.uaePassToken, usersBase);
        if (v.ok) {
          sub = v.identity.sub;
          verifiedEmiratesId = v.identity.emiratesId;
          // KEPT, like the token above. This introspection is the only place a
          // host-page sign-in ever learns the customer's Emirates ID, and until
          // now it was used for the turn and thrown away — so a later turn on
          // the same conversation had to ask Emirates Post all over again, or
          // go without.
          if (verifiedEmiratesId && session.caseId) {
            void rememberVerifiedEmiratesId(session.caseId, verifiedEmiratesId).catch(() => {});
          }
          verifiedIdentity = { name: v.identity.name, nameAr: v.identity.nameAr, mobile: v.identity.mobileNumber, email: v.identity.email };
        } else reason = v.reason;
      }
    }

    if (sub) {
      hostToken = body.uaePassToken;
      /**
       * KEPT, NOT JUST USED.
       *
       * This token was the ONLY credential Emirates Post accepts on their PO Box
       * reads, and it lived for exactly one request. The host page sends it when
       * it sends it; on every other turn the bearer slot was empty, and their
       * backend answers 401 to an empty bearer whatever the API key says — I
       * checked, on production, today:
       *
       *   FreeBoxes, no Authorization header        -> 401
       *   FreeBoxes, X-API-KEY only, no bearer      -> 401
       *   FreeBoxes, Bearer <host token>            -> 200, boxes at all 29 branches
       *
       * That is the whole of "no P.O. Box numbers are displayed for the selected
       * branch". Every branch in Dubai, Sharjah and Umm Al Quwain has free boxes
       * right now; we were being turned away at the door and reporting it as the
       * branch being empty. The same empty bearer fails Rental/Select, which is
       * why a reservation "could not be completed" on identical details minutes
       * apart, and why the customer with box 2290 could never pay.
       *
       * Stored under the conversation the customer already proved themselves on,
       * so it can only ever be replayed for them. The verification above has
       * already run, and a token their backend later rejects is cleared by the
       * 401 path rather than retried forever.
       */
      if (session.sessionToken !== body.uaePassToken) {
        try {
          await saveSessionToken(session.conversationId, body.uaePassToken, "uaepass");
          session.sessionToken = body.uaePassToken;
          session.sessionTokenKind = "uaepass";
        } catch {
          /* the turn has a token either way; a storage failure is not the customer's problem */
        }
      }
      // The verified subject is the identity — never the client's `userRef` claim.
      if (!session.authenticated || session.userRef !== sub) {
        await markAuthenticated(session.conversationId, sub);
        session.authenticated = true;
        session.userRef = sub;
      }
      // THE DETAILS THEY HAVE ALREADY GIVEN EMIRATES POST. Signing in hands us
      // the mobile and email on their account, and the journey then asked for
      // both again from someone who had just proved who they were. Seeded into
      // the case so the summary can SHOW them for confirmation — never
      // overwriting an answer already given in this conversation.
      const seed = verifiedIdentity ? contactSeed(session.state, verifiedIdentity) : {};
      if (Object.keys(seed).length) {
        try {
          session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, ...seed } }));
          await audit({
            agentId: agent.id,
            conversationId: session.conversationId,
            actor: "system",
            action: "contact_prefilled_from_account",
            payload: { fields: Object.keys(seed) },
          });
        } catch {
          /* the sign-in has already succeeded; never fail it for a convenience */
        }
      }
    } else {
      log.warn("host_token_rejected", {
        agentId: agent.id,
        conversationId: session.conversationId,
        reason,
        // Distinguishes "NXN sent us something bad" from "we are not set up yet",
        // which look identical from the customer's side and need opposite fixes.
        signed: looksSigned,
        configured: hostTokenConfigured(agent.definition.tenantSlug),
      });
    }
  }
  // Save-before-pay guard (see buildApiTools.blockUnpaidSaves). Collected across
  // every journey rather than just the active one: journeyKey can still be unset
  // at this point in a turn that both starts a journey and runs its tools.
  const paidAlready = session.state.payment?.status === "paid";
  const unpaidSaveTools = paidAlready
    ? []
    : (agent.definition.journeys ?? [])
        // A journey with a confirmTool takes its payment on the BACKEND's gateway:
        // the save is what creates the order and opens the payment, so it has to run
        // before any money moves. Blocking it until paid would deadlock the journey
        // it was written to protect. The gate stays on for internal-checkout
        // journeys, where a save before payment really is a record written too soon.
        //
        // submitBeforePayment is the same argument from the other end, and I built
        // the deadlock it describes before spotting that. EPGL records its payment
        // against the licence request's Salesforce id, so request_payment refuses
        // until the submission exists -- and this gate refused the submission until
        // the payment existed. The assistant worked it out and said so: "the
        // submission tool won't accept the application until payment is made, and
        // the payment tool won't charge until a submission reference exists.
        // Neither will go first." It was right, and it had nowhere to go.
        .filter(
          (j) =>
            j.submission?.requiresPayment &&
            j.submission?.apiFlow?.saveTool &&
            // Paying with Noqodi turns a backend-gateway journey into an
            // internal-checkout one for this customer (2026-10-11): the save
            // must wait for the money, or Emirates Post opens a second payment.
            // Unless UAE PAY is taken by the backend itself (2026-11-23): then
            // the save is what opens the payment, exactly as for the card, and
            // a gate here refused every signed-in UAE PAY order whose method
            // was recorded a turn before the save (found 2026-12-15, with UAE
            // PAY the default in the sandbox).
            (!j.submission?.apiFlow?.confirmTool || (String(session.state.data.payment_method ?? "").toLowerCase() === "uaepay" && !noqodiViaBackend(agent.definition))) &&
            !j.submission?.apiFlow?.submitBeforePayment
        )
        .map((j) => j.submission!.apiFlow!.saveTool as string);
  /**
   * The boxes this customer actually holds, for the ownership gate.
   *
   * Read from Emirates Post against the VERIFIED Emirates ID — never one the
   * customer typed, which would let anyone claim anyone's boxes. Cached for the
   * turn: a management call is rare, and asking twice would double a round trip
   * for no gain. null means "could not establish", which REFUSES the call.
   */
  /**
   * THE CUSTOMER'S EMIRATES ID, WHEREVER IT IS BY NOW.
   *
   * 18 September, from the app: a rental reached the payment step and Emirates
   * Post answered `115 USER_PROFILE_INVALID`. The difference between that save
   * and the one that had worked the day before was a single field —
   * `userProfile.idNumber`, present in one and absent in the other. The model
   * writes that field, from whatever identity it can see in its prompt, and
   * when it cannot see one it leaves the field out and the rental dies at the
   * last step with the box already reserved.
   *
   * It could not see one. `verifiedEmiratesId` above is only ever filled when
   * the widget sends the token in the request BODY, which is the hosting-page
   * handover. A customer signed in through the app hands their token over once,
   * from native code, and it is kept encrypted against the conversation —
   * exactly so it never reaches the WebView — so on every turn after that the
   * body carries no token and nothing ever asked the stored one who it belongs
   * to. Signing in through the app resolved an identity and then discarded the
   * only part of it the rental needs.
   *
   * So it is asked for here instead of assumed: the turn's own verification
   * first, then what a previous turn wrote onto the case, and only then the
   * stored token — one introspection, cached by lib/hostToken for the token's
   * life, and written back onto the case so the next turn does not repeat it.
   */
  /**
   * The rest of who they are — name, mobile, email — for userProfile on a
   * rental save (12 November: every production rental died 115 carrying the
   * id alone). This turn's verification, then what sign-in seeded on the case,
   * then the stored token, introspected once.
   */
  let profileResolved: { name?: string; mobile?: string; email?: string } | null | undefined;
  const resolveProfile = async (): Promise<{ name?: string; nameAr?: string; mobile?: string; email?: string } | null> => {
    if (profileResolved !== undefined) return profileResolved;
    const d = session.state.data as Record<string, unknown>;
    let p: { name?: string; nameAr?: string; mobile?: string; email?: string } = {
      name: verifiedIdentity?.name ?? str(d.contact_name),
      nameAr: verifiedIdentity?.nameAr,
      mobile: verifiedIdentity?.mobile ?? str(d.contact_phone),
      email: verifiedIdentity?.email ?? str(d.contact_email),
    };
    const stored = backendSessionToken ?? uaePassIdentityToken;
    if ((!p.name || !p.nameAr || !p.mobile || !p.email) && stored && session.authenticated) {
      try {
        const usersBase = await epUsersBaseUrl(agent.id, agent.definition.activeEnvironment ?? "production");
        const v = usersBase ? await introspectEmiratesPostToken(stored, usersBase) : null;
        if (v?.ok) p = { name: p.name ?? v.identity.name, nameAr: p.nameAr ?? v.identity.nameAr, mobile: p.mobile ?? v.identity.mobileNumber, email: p.email ?? v.identity.email };
      } catch {
        /* what we have is what goes; the save fills the rest from its own contact details */
      }
    }
    return (profileResolved = p.name || p.mobile || p.email ? p : null);
  };

  let eidResolved: string | null | undefined;
  const resolveEmiratesId = async (): Promise<string | null> => {
    if (eidResolved !== undefined) return eidResolved;
    const known = verifiedEmiratesId ?? str(session.state.data[VERIFIED_EID_KEY]);
    if (known) return (eidResolved = known);
    const stored = backendSessionToken ?? uaePassIdentityToken;
    if (!stored || !session.authenticated) return (eidResolved = null);
    try {
      const usersBase = await epUsersBaseUrl(agent.id, agent.definition.activeEnvironment ?? "production");
      if (!usersBase) return (eidResolved = null);
      const v = await introspectEmiratesPostToken(stored, usersBase);
      const found = v.ok ? v.identity.emiratesId ?? null : null;
      if (found && session.caseId) void rememberVerifiedEmiratesId(session.caseId, found).catch(() => {});
      return (eidResolved = found);
    } catch {
      // Not knowing is an answer; inventing one is not. The save refuses rather
      // than writing a made-up national id into a subscription record.
      return (eidResolved = null);
    }
  };

  /**
   * The customer's boxes, kept WHOLE (FB-1792).
   *
   * This lookup has always returned the full row — number, emirate, bundle,
   * expiry, status — and thrown all but the number away, because the only
   * caller was the ownership gate. The account pulse then printed the rest of
   * it back into the chat as a table: forty-six rows above a side panel reading
   * "Nothing to assemble yet".
   *
   * Emirates Post asked for the boxes in the panel and the COUNT in the chat.
   * So the rows are kept here, handed to the widget on the case, and the pulse
   * stops drawing tables. Same single lookup either way.
   */
  let ownedBoxesCache: { at: number; rows: CustomerPoBox[] | null } | null = null;
  const accountBoxRows = async (): Promise<CustomerPoBox[] | null> => {
    if (ownedBoxesCache) return ownedBoxesCache.rows;
    const eid = verifiedEmiratesId ?? str(session.state.data[VERIFIED_EID_KEY]);
    const caller = backendSessionToken ?? hostToken ?? uaePassIdentityToken;
    let rows: CustomerPoBox[] | null = null;
    if (eid && caller && agent.definition.tenantSlug === "nxn") {
      try {
        rows = await customerPoBoxes(
          agent.id,
          agent.definition.activeEnvironment ?? "production",
          eid,
          caller
        );
      } catch (e) {
        // A lookup that could not run is NOT proof of ownership.
        log.warn("owned_boxes_lookup_failed", { agentId: agent.id, conversationId: session.conversationId, reason: String((e as Error).message ?? e) });
        rows = null;
      }
    }
    ownedBoxesCache = { at: Date.now(), rows };
    return rows;
  };
  const ownedBoxes = async (): Promise<string[] | null> => {
    const rows = await accountBoxRows();
    return rows ? rows.map((b) => String(b.boxNumber ?? "")).filter(Boolean) : null;
  };

  /**
   * TEST-ONLY: the mock persona signs in without an Emirates ID (a real UAE
   * PASS sign-in carries one). Noqodi refuses a payment without it, so the
   * persona is given the UAT-accepted test number — written onto the case once,
   * exactly where a real sign-in would have put it (2026-10-11).
   */
  if (uaePassMockAllowed() && session.userRef === MOCK_PERSONA_SUB && session.caseId && !session.state.data[VERIFIED_EID_KEY]) {
    await rememberVerifiedEmiratesId(session.caseId, MOCK_PERSONA_EID);
    session.state = { ...session.state, data: { ...session.state.data, [VERIFIED_EID_KEY]: MOCK_PERSONA_EID } };
  }
  const apiTools = await buildApiTools(agent.id, agent.definition.activeEnvironment ?? "production", {
    ownedBoxes,
    // A renewal calls the box po_box_number; a rental calls it box_number. Both
    // are the box the conversation is about, which is what the guards need and
    // what a parameterless tool call cannot tell them.
    caseBoxNumber: () => str(liveState.data.po_box_number) ?? str(liveState.data.box_number) ?? null,
    blockUnpaidSaves: unpaidSaveTools.length ? { toolSuffixes: unpaidSaveTools, paid: paidAlready } : undefined,
    // So a backend refusal is recoverable afterwards, not only in this turn's context.
    conversationId: session.conversationId,
    // So notices we emit ourselves are in the customer's language, not English.
    locale: body.locale,
    // Select and Save land in DIFFERENT TURNS — the reservation is made when the
    // payment is taken, the save happens once the payment settles. buildApiTools is
    // rebuilt per request, so without seeding this the hold is forgotten between
    // the two and every save is refused for having no reservation behind it.
    initialHold: session.state.hold ?? null,
    // The payment is opened in one turn and confirmed in a later one, and a guest
    // renewal has no hold to carry it.
    initialGatewayPayment: session.state.gatewayPayment ?? null,
    // The list is shown in one turn and picked from in the next.
    initialOfferedBoxIds: session.state.offeredBoxIds ?? [],
    initialOfferedBoxAt: session.state.offeredBoxAt ?? {},
    initialUniqueByNumber: session.state.uniqueByNumber ?? {},
    // The company is looked up turns before the save that has to declare where
    // its details came from.
    gsbCompanies: session.state.gsbCompanies ?? [],
    // The files this case holds, so the EPGL composite carries a placeholder row
    // per document. Read here rather than left to the model, which was asked for
    // them twice and sent none.
    // The rental duration the customer chose, so the reservation is made for the
    // term they picked rather than the one the model remembers.
    // The rental's payment is opened on the backend's own N-Genius outlet, which
    // is the outlet our checkout is configured against — so the same key reads
    // it, and a refusal can be reported as a refusal instead of as silence.
    gateway: (() => {
      const st = (agent.definition.integrations?.payment?.settings ?? {}) as Record<string, unknown>;
      const apiKey = process.env.NGENIUS_API_KEY ?? "";
      const outletRef = str(st.outletRef) ?? "";
      const baseUrl = str(st.baseUrl) ?? "";
      return apiKey && outletRef && baseUrl ? { apiKey, outletRef, baseUrl } : undefined;
    })(),
    chosenDuration: () => str(liveState.data.duration) ?? str(liveState.data.rental_duration) ?? null,
    // What the save must state, rather than recall. Lazy on purpose: the hold it
    // reads is created several turns after this is wired up.
    rentalSaveFacts: () => ({
      totalAmount: authoritativeAmount(),
      boxNumber: str(liveState.data.box_number) ?? null,
      emirateCode: str(liveState.data.emirate) ?? null,
      bundleId: apiTools.getLastHold()?.bundleId ?? str(liveState.data.package) ?? null,
      keyDelivery:
        wantsKeyDelivery(liveState.data.key_delivery ?? liveState.data.key_delivery_option) || courierSeen,
      keyDeliveryAddress: keyDeliveryAddressFrom(liveState.data as Record<string, unknown>),
      branch: str(liveState.data.branch) ?? null,
    }),
    // Asked once. The duplicate list grows with every attempt, so without this
    // the same question came back on each one -- after the customer had already
    // answered it.
    duplicateDecision: () => str(session.state.data.__duplicate_decision) ?? null,
    // Read live, and per BRANCH: the acceptance is written before this turn's
    // stream opens, so a customer who accepts and is answered in the same turn
    // gets their boxes rather than the refusal they just cleared.
    hallLimitationsAccepted: (officeId: string) => hallAcceptedFor(liveState.data as Record<string, unknown>, officeId),
    // Read from the live case, not remembered in the tool layer: `case` events
    // update this within the turn, so a submission and the resubmission that
    // follows it two messages later both see the same answer.
    submittedReference: () => liveState.reference ?? null,
    // The licence request's own fields, from the case rather than from whatever
    // the model remembers to include. LR-37212 carried the emirate, region,
    // activities, terms acceptance, amount paid and payment reference; LR-37214,
    // submitted after the customer had asked three times whether it was
    // submitting, carried none of them -- same journey, same data, a record with
    // Payment Info empty and Terms and Conditions unticked.
    epglRequestFacts:
      agent.definition.tenantSlug === "epgl"
        ? () => ({
            emirate: str(liveState.data.emirate),
            region: str(liveState.data.region),
            activityCodes: str(liveState.data.activity_codes),
            // Decides whether the request is submitted as awaiting a transfer.
            paymentMethod: str(liveState.data.payment_method),
            regulator: str(liveState.data.regulator),
            // A key, not a detail: EPGL match a Contact on its email address.
            accountantEmail: str(liveState.data.accountant_email),
            termsAccepted:
              isTrue(liveState.data.terms_accepted) || isTrue(liveState.data.declaration_accepted),
            amountPaid:
              liveState.payment.status === "paid" && typeof liveState.payment.amount === "number"
                ? liveState.payment.amount
                : undefined,
            paymentReference:
              liveState.payment.status === "paid" ? liveState.payment.reference ?? undefined : undefined,
            // How much of the settled amount was penalties rather than the
            // licence fee. Only once it is actually paid: before that it is a
            // figure we intend to charge, not one Finance can reconcile.
            penaltiesPaid:
              liveState.payment.status === "paid" && (epglPenalties.value?.chargeableTotal ?? 0) > 0
                ? epglPenalties.value!.chargeableTotal
                : undefined,
            /**
             * The renewal's quarterly figures, straight off the case.
             *
             * q1 is the FIRST quarter of the licence period, not January — the
             * journey collects them in period order and the calendar quarters
             * are walked from license_period_start_quarter.
             */
            financeQuarters: [1, 2, 3, 4].map((n) => {
              const raw = String(liveState.data[`leviable_income_q${n}`] ?? "").replace(/[^\d.-]/g, "");
              const v = Number(raw);
              return raw !== "" && Number.isFinite(v) ? v : null;
            }),
            // Who the trade licence says the partners are, in order. The card in
            // somebody's wallet may spell them differently; the licence is the
            // document that says who a company's partners are.
            partnerNames: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => str(liveState.data[`partner_${n}_name`]) ?? undefined),
            financeStartQuarter: str(liveState.data.license_period_start_quarter),
            financeYear: str(liveState.data.financial_year),
            // An ID-type lookup on every finance row. Latched from the company
            // lookup, because the printed licence number fails the whole
            // composite with "id value of incorrect type".
            licenceRecordId: epglLicenceRecordId.value ?? undefined,
            // And the account the lookup found. Never the model's to invent —
            // JNT's renewal rolled back on "0015f00000XwXwXAAV", an id that does
            // not exist. See withEpglRequestFields.
            accountId: epglAccountId.value ?? undefined,
            accountName: epglAccountId.value ? epglAccountNames.value?.name : undefined,
            accountNameAr: epglAccountId.value ? epglAccountNames.value?.nameAr : undefined,
            // EPGL's own constants for the two services. Both were null on
            // LR-37172 — the model states them on a new licence and not on a
            // renewal, from one instruction covering both.
            ...(liveState.journeyKey === "renewal"
              ? { serviceId: "S-EPG-000003", serviceNameEn: "Renew Postal Activity License" }
              : liveState.journeyKey === "new_license"
                ? { serviceId: "S-EPG-000002", serviceNameEn: "Issue Postal Activity License" }
                : {}),
            // The service RECORD as well (2026-11-20). The model dropped it on
            // a 1.0 new licence and Salesforce's trigger threw a null pointer in
            // updateFinacialYearSummary. A record id belongs to one org, so it is
            // read from this environment's own journey notes, never hard-coded.
            serviceRecordId: epglServiceRecordId(agent.definition.journeys?.find((j) => j.key === liveState.journeyKey)),
          })
        : undefined,
    // The same files, base64, for Emirates Post's rental save -- the trade licence
    // and the agent's ID pages travel inside that payload rather than in a
    // separate upload call.
    rentalAttachments:
      agent.definition.tenantSlug === "nxn"
        ? () => rentalAttachmentRows(session.caseId, session.state.documents, agent.definition, adapters)
        : undefined,
    // The same files, raw, for EPGL's New Regulation composite — which carries
    // its documents inside it, unlike the 1.x submission that sends each on its
    // own call.
    epglDocuments:
      agent.definition.tenantSlug === "epgl"
        ? () => epglDocumentRows(session.caseId, liveState.documents, liveState.data, agent.definition, adapters, liveState.journeyKey)
        : undefined,
    /**
     * The application id onto the case, the moment Salesforce issue it.
     *
     * Their status push finds the conversation by matching its applicationId
     * against `state.data.application_id` (see app/api/epgl/status). Nothing
     * else writes it: the model is told to quote the id, not to file it, and a
     * tool result from twenty turns ago is not a record.
     */
    // The application this case already has — updated in-turn by
    // rememberEpglApplicationId below, so a create earlier in the SAME turn
    // counts. Read by the guard against a second create (lib/integrations).
    epglApplicationId: agent.definition.tenantSlug === "epgl" ? () => epglApplication.id || null : undefined,
    epglCaseData: agent.definition.tenantSlug === "epgl" ? () => liveState.data as Record<string, unknown> : undefined,
    epglHoldSubmit:
      agent.definition.tenantSlug === "epgl"
        ? () =>
            (liveState.data as Record<string, unknown>)[COMPANY_CHOICE_PENDING]
              ? "NOT SUBMITTED — NOTHING WAS SENT, and nothing is wrong. More than one company is registered under this trade licence and the customer has not yet said which is theirs. " +
                "Ask them now, with the company names as buttons, and submit on a later turn once they have answered. Do NOT submit in the same reply as the question."
              : null
        : undefined,
    epglMissingDocuments:
      agent.definition.tenantSlug === "epgl"
        ? () => missingDocuments(agent.definition, liveState, body.locale === "ar" ? "ar" : "en")
        : undefined,
    rememberEpglApplicationId:
      agent.definition.tenantSlug === "epgl"
        ? async (applicationId: string) => {
            // ...and in memory, for the rest of THIS turn. The case row is not
            // what request_payment reads: the engine carries its own state, and
            // nothing here writes into it. On the turn that both creates the
            // application and offers to pay for it -- which is the ordinary
            // turn, since the two steps are numbered 3 and 4 of the same flow
            // -- the tool would otherwise see no application id and refuse the
            // payment for an application Salesforce had just numbered.
            epglApplication.id = applicationId;
            await mutateCase(session.caseId, (st) => ({
              ...st,
              data: { ...st.data, application_id: applicationId },
            }));
            await audit({
              agentId: agent.id,
              conversationId: session.conversationId,
              actor: "system",
              action: "epgl_application_id",
              payload: { applicationId },
            });
          }
        : undefined,
    /**
     * What EPGL said about the documents the create call carried.
     *
     * Kept on the case in the same two places the follow-up push uses, so the
     * two paths cannot disagree about what has gone: whichever ran, the other
     * skips what it already answered for. Also held in memory for this turn,
     * because the deferred push is composed from a state snapshot taken before
     * the submission happened.
     */
    rememberEpglDocuments:
      agent.definition.tenantSlug === "epgl"
        ? async (outcome: { sent: string[]; refused: { key: string; reason: string }[] }) => {
            epglDocumentsHandled.sent.push(...outcome.sent);
            for (const r of outcome.refused) epglDocumentsHandled.refused.set(r.key, r.reason);
            await mutateCase(session.caseId, (st) => ({
              ...st,
              data: {
                ...st.data,
                [SF_DOCS_SENT_KEY]: [
                  ...new Set([
                    ...(Array.isArray(st.data[SF_DOCS_SENT_KEY]) ? (st.data[SF_DOCS_SENT_KEY] as unknown[]).map(String) : []),
                    ...outcome.sent,
                  ]),
                ],
                [EPGL_DOCS_REFUSED_KEY]: {
                  ...((st.data[EPGL_DOCS_REFUSED_KEY] as Record<string, unknown>) ?? {}),
                  ...Object.fromEntries(outcome.refused.map((r) => [r.key, r.reason])),
                },
              },
            }));
            await audit({
              agentId: agent.id,
              conversationId: session.conversationId,
              actor: "system",
              action: outcome.sent.length ? "epgl_documents_attached" : "epgl_documents_failed",
              payload: { via: "create", sent: outcome.sent, refused: outcome.refused },
            });
          }
        : undefined,
    // The card Emirates Post already holds for them, so the payment page opens
    // on it instead of asking for the number again.
    savedCard:
      agent.definition.tenantSlug === "nxn"
        ? async () => {
            const caller = backendSessionToken ?? hostToken ?? uaePassIdentityToken;
            if (!caller) return null;
            const cards = await savedCards(agent.id, agent.definition.activeEnvironment ?? "production", caller).catch(() => []);
            const usable = cards.filter((c) => !c.isExpired && c.cardToken);
            return usable.find((c) => c.isDefault) ?? usable[0] ?? null;
          }
        : undefined,
    // The subscriber the conversation holds, for a renewal save that arrives
    // without customerKYC (the one-tap path records and saves in one breath,
    // 2026-10-12). The recorded fields first; the mock persona's profile is
    // TEST-ONLY and stands in for the UAE PASS profile a real sign-in carries.
    renewalSubscriber:
      agent.definition.tenantSlug === "nxn"
        ? () => {
            const d = liveState.data as Record<string, unknown>;
            // A masked value ("M*******") is no value: the next source is used, never the stars.
            const s = (k: string) => (typeof d[k] === "string" && (d[k] as string).trim() && !(d[k] as string).includes("*") ? (d[k] as string).trim() : undefined);
            // A real UAE PASS sign-in seeds contact_name, contact_phone and
            // contact_email onto the case (lib/knownContact) — the profile the
            // directive tells the model to draw on, read here directly.
            const [nameFirst, ...nameRest] = (s("contact_name") ?? "").split(/\s+/).filter(Boolean);
            const mock = uaePassMockAllowed() && session.userRef === MOCK_PERSONA_SUB;
            const [mockFirst, ...mockRest] = MOCK_PERSONA_NAME.split(" ");
            return {
              firstName: s("subscriber_first_name") ?? nameFirst ?? (mock ? mockFirst : undefined),
              lastName: s("subscriber_last_name") ?? (nameRest.length ? nameRest.join(" ") : undefined) ?? (mock ? mockRest.join(" ") : undefined),
              email: s("subscriber_email") ?? s("contact_email") ?? (mock ? MOCK_PERSONA_CONTACT.email : undefined),
              mobile: s("subscriber_mobile") ?? s("contact_phone") ?? (mock ? MOCK_PERSONA_CONTACT.mobile : undefined),
              // The billing form's single address (3 Dec 2026), else the area and street.
              address: s("billing_street") === s("billing_area") ? s("billing_street") : [s("billing_area"), s("billing_street")].filter(Boolean).join(", ") || undefined,
            };
          }
        : undefined,
    // Stamped onto the rental save as userProfile.idNumber — Emirates Post
    // answers 115 USER_PROFILE_INVALID without it, and the model was the only
    // thing supplying it. See resolveEmiratesId, and the save patch that uses it.
    verifiedEmiratesId: agent.definition.tenantSlug === "nxn" ? resolveEmiratesId : undefined,
    verifiedProfile: agent.definition.tenantSlug === "nxn" ? resolveProfile : undefined,
    // Set on the save payload rather than handed to the model, which pasted it
    // into a pay block and sent the customer to our own return page.
    paymentReturnUrl: (agent.definition.journeys ?? [])
      .map((j) => j.submission?.apiFlow?.paymentReturnUrl)
      .find(Boolean),
    // Whose gateway this journey pays on, decided the same way the prompt decides
    // it — except that a customer who chose Noqodi (UAE Pay) pays on OUR checkout
    // (2026-10-11): the save then RECORDS a settled payment, as a rental paid on
    // our checkout does, rather than opening one on Emirates Post's gateway.
    backendGateway:
      /**
       * On the FIRST turn of a conversation no journey is set yet, and the
       * one-tap renewal saves on that very turn (2026-10-11). Read from the
       * unset journey this was false, and the save came back annotated as a
       * Noqodi payment already settled — for a customer who had paid nothing.
       * With no journey chosen, the agent's own flows decide: an agent whose
       * saves confirm on the backend's gateway is a backend-gateway agent until
       * a chosen method says otherwise.
       */
      (session.state.journeyKey
        ? Boolean((agent.definition.journeys ?? []).find((j) => j.key === session.state.journeyKey)?.submission?.apiFlow?.confirmTool)
        : (agent.definition.journeys ?? []).some((j) => j.submission?.apiFlow?.saveTool && j.submission?.apiFlow?.confirmTool)) &&
      (String(session.state.data.payment_method ?? "").toLowerCase() !== "uaepay" || noqodiViaBackend(agent.definition)),
    // Noqodi on Emirates Post's own gateway (2026-11-23): the save says which
    // provider, read from the choice as it stands when the save runs.
    backendUaePay: noqodiViaBackend(agent.definition)
      ? () =>
          // Off for renewals (13 Dec): a renewal saves on the card gateway whatever was recorded.
          !(uaePayOffRenewals(agent.definition) && isRenewalJourney(liveState.journeyKey)) &&
          // The only way to pay (31 Dec): every save opens UAE PAY, recorded or not.
          (uaePayOnly(agent.definition) || String(liveState.data.payment_method ?? "").trim().toLowerCase() === "uaepay")
      : undefined,
    uaePayOnly: uaePayOnly(agent.definition),
    // Where UAE PAY leads (2026-12-15), a signed-in save with NO way to pay
    // recorded is refused until the Before-payment card has been shown: the
    // model saved straight after the term on 15 December, before the card, and
    // whichever provider that save opened was the wrong one for half the
    // customers. The card's buttons (UAE PAY first) and the confirm directives
    // record the choice; the save then opens the payment on it. Guests are
    // untouched — their saves open the card, as Emirates Post requires.
    // Where UAE PAY is the only way to pay there is no choice to record first.
    payChoiceRequired:
      session.authenticated && noqodiViaBackend(agent.definition) && !uaePayOnly(agent.definition)
        ? () => noqodiDefault(agent.definition, liveState.journeyKey) && !String(liveState.data.payment_method ?? "").trim()
        : undefined,
    uaePassToken: hostToken ?? uaePassIdentityToken,
    sessionToken: backendSessionToken,
    // Guest sessions get PII-redacted tool results (server-authoritative flag).
    authenticated: session.authenticated,
    // TEST-ONLY: in mock demo mode (server allows it + the embed was opened with
    // ?mock=1, or the signed-in user is the mock persona), simulate the EP ops
    // that can't run without a live session (FreeBoxes) or a real box
    // (Guest/Renewal Details+Pricing), so guest AND signed-in demos complete.
    mockSimulate: uaePassMockAllowed() && (session.userRef === MOCK_PERSONA_SUB || body.mock === true || body.sandbox === true),
    mockPayable: uaePassMockAllowed() && body.sandbox === true,
  });
  const { tools: allApiTools, exec: execIntegration } = apiTools;
  /**
   * Attaching a file is the server's job, not the model's.
   *
   * The document upload takes the file's BYTES, which the model has never seen —
   * it only knows a name and a key. Offered the tool, it calls it anyway: on 2
   * Sep it tried twice, once with an invented `documents: [...]` array and once
   * with a bare key and filename, and Salesforce answered 400 both times. The
   * real uploads run after the submission, from the stored file, and they
   * succeeded in the same conversation. So the tool stays callable and stops
   * being offered.
   */
  const serverOnlyDocTool = allApiTools.find((t) => /uploaddocument/i.test(t.name))?.name;
  const baseExtraTools = serverOnlyDocTool
    ? allApiTools.filter((t) => t.name !== serverOnlyDocTool)
    : allApiTools;
  // Emirates Post quotes the real total when it issues the hold; that figure
  // outranks the advertised bundle price when the customer is charged.
  /**
   * What the customer is actually charged, extras included.
   *
   * This used to return the bare hold. The hold is rent + registration + the
   * first agent; it is NOT the total once someone has asked for key delivery or
   * a second agent. So the summary quoted 370 while the payment page charged
   * 400, and the customer agreed to one number and paid another.
   *
   * Computed from the same function the save uses, against the choices actually
   * on the case, so the two cannot drift.
   */
  /**
   * The case as it stands RIGHT NOW, not as it stood when the request arrived.
   *
   * `session.state` is a snapshot taken before the turn runs. Everything the
   * customer answers during the turn — and since the preferences step moved to
   * after the reservation, that now includes the whole payment step — lands on
   * the case afterwards. Reading the snapshot meant the save was priced against
   * a case that did not yet know about the key courier: the breakdown said AED
   * 700 and the order was created for 670.
   */
  /**
   * CATALOGUE TWINS THAT BECAME DECIDABLE SINCE THE UPLOAD.
   *
   * The trade licence is uploaded before the product is chosen, so at the
   * upload nobody can say whether its EPGL twin is the CEP30 slot or the plain
   * one, and lib/documentTwins refuses to guess. The product arrives on a later
   * turn with nothing being uploaded — so the twin is filled here, before the
   * model reads readiness, or it asks for the same licence a second time.
   * EPGL only; a no-op without catalogue slots.
   */
  if (agent.definition.tenantSlug === "epgl") {
    const twins = await fillCatalogueTwins(agent.definition, session.conversationId, agent.id).catch(() => null);
    if (twins) session.state = twins.state;
  }
  let liveState = session.state;
  /**
   * The courier, as the customer was actually offered it.
   *
   * A rental's key delivery is chosen in conversation and shown in the summary
   * card, and on 6 September it reached the case data neither time: a five-year
   * MyBox card listed "Key courier delivery AED 30" over a total of 1,270, then
   * the payment page asked for 1,300. The reservation was right and the card was
   * wrong, because the card's figure was computed from a state that had never
   * been told. Seeing it named in a card is being told.
   */
  let courierSeen = false;
  /**
   * The address a map pin resolved to this turn (24 Dec 2026). Written onto the
   * case at the end of the turn, so the server knows an address exists: the
   * retest pinned one, saved with it, and was then shown the map AGAIN under the
   * payment button because the case held no address field.
   */
  let pinnedAddress: string | null = null;
  /**
   * The reservation is for a term the customer has since changed (21 Oct).
   *
   * Everything authoritative is computed from the hold, so while it disagrees
   * with the chosen duration there is no figure worth stating: AED 400 printed
   * under line items reading 600 + 70 + 30 is worse than no total at all.
   */
  const staleHold = () => {
    const hold = apiTools.getLastHold();
    const d = liveState.data as Record<string, unknown>;
    return holdTermMismatch(hold?.expiryDate ?? null, str(d.duration) ?? str(d.rental_duration) ?? null);
  };

  /** The number of the box held right now, read back from its unique id; null without a hold. */
  const heldBoxNumber = (): string | null => {
    const uid = apiTools.getLastHold()?.uniqueBoxId;
    if (!uid) return null;
    return Object.entries(apiTools.getUniqueByNumber()).find(([, u]) => u === uid)?.[0] ?? null;
  };
  const authoritativeAmount = (extras?: { keyDelivery?: boolean }) => {
    // A hold for the wrong term cannot price this rental. Saying nothing sends
    // the model back to Rental/Select, which is the only thing that fixes it.
    if (staleHold()) return null;
    const hold = apiTools.getLastHold();
    // A renewal has no hold; its authoritative figure is the last price Emirates
    // Post quoted for the chosen term and bundle (2026-10-11), so a Noqodi
    // payment on our checkout charges what the summary said, not the journey's
    // advertised rate and not a figure the model typed.
    if (!hold || typeof hold.amount !== "number") {
      const priced = apiTools.getLastPriced();
      return typeof priced?.amount === "number" && priced.amount > 0 ? priced.amount : null;
    }
    const data = liveState.data as Record<string, unknown>;
    const keyDelivery =
      extras?.keyDelivery ?? (wantsKeyDelivery(data.key_delivery ?? data.key_delivery_option) || courierSeen);
    return rentalTotal(
      { base: hold.amount, agentExtraPrice: hold.agentExtraPrice, keyDeliveryPrice: hold.keyDeliveryPrice },
      { agentCount: agentCountFrom(data), keyDelivery }
    ).total;
  };
  /** Did Emirates Post price key delivery on the reservation we are holding? */
  const courierIsPriced = () => {
    const hold = apiTools.getLastHold();
    return !hold || typeof hold.keyDeliveryPrice === "number";
  };
  // Emirates Post records a rental against a reservation, so a payment taken
  // before one exists cannot be attached to anything. The journey is read live
  // inside the tool — deciding here would use the turn's opening state, which is
  // blank on the very turn the journey starts.
  const holdBackedSaveTools = ["post_api_Rental_Save"];
  const holdPresent = () => Boolean(apiTools.getLastHold());
  /**
   * EPGL's application id as it stands right now, not as the turn opened.
   *
   * Seeded from the case and overwritten by rememberEpglApplicationId the
   * moment Salesforce answer the create. Read as a getter for the same reason
   * holdPresent is: the answer changes partway through the turn, and both the
   * payment gate and the advice depend on it.
   */
  const epglApplication = { id: str(session.state.data.application_id) ?? "" };
  /**
   * WHAT EMIRATES POST HAVE ACTUALLY INVOICED, for the sentence beside the card.
   *
   * The card is stamped with it, the payment row is stamped with it, and on
   * 28 October LR-54087 still said "Amount: AED 2,000 (licence fee AED 1,000 +
   * online payment fee AED 1,000)" directly above a card reading 1,000. The
   * surcharge was 1.x text left under the 2.0 block in this journey's guidance;
   * that is removed, and this is the guard that does not depend on prose.
   *
   * Request-scoped, like the application id beside it: the advice is raised
   * during the turn that offers the payment, so the figure exists before the
   * reply claiming it is written.
   */
  const epglInvoiced = { amount: 0 };
  const currentEpglApplicationId = () => epglApplication.id || null;
  // The company/Form 9 reads are EPGL's Salesforce org; offering them to another
  // tenant's agent would be meaningless (and lib/epglRead would throw).
  const hasEpglSalesforce = agent.definition.tenantSlug === "epgl";

  // Server-authoritative auth (sticky after UAE PASS), not the client's claim.
  const authenticated = session.authenticated;
  const userRef = session.userRef ?? body.userRef;

  // Account pulse runs only for a signed-in customer; otherwise treat as normal.
  // The pulse runs once per case. The client latches it too, but three separate
  // signals report a completed sign-in and a reload re-arms all of them — and a
  // customer having their whole account read back to them twice is worse than
  // missing the second read.
  const alreadyPulsed = Boolean(session.state.pulsedAt);
  const isPulse = Boolean(body.pulse) && authenticated && !alreadyPulsed;
  // A pulse that has already run is not a turn at all: run as an ordinary message
  // it would put the internal directive in the transcript as something the
  // customer said. Answer the stream with nothing and let the client carry on.
  if (Boolean(body.pulse) && authenticated && alreadyPulsed) {
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(sse({ type: "session", conversationId: session.conversationId, conversationToken })));
          c.enqueue(enc.encode(sse({ type: "done", state: session.state, message: "" })));
          c.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } }
    );
  }
  const isPaymentSettled = Boolean(body.paymentSettled) && !isPulse;
  const isDocumentUploaded = Boolean(body.documentUploaded) && !isPulse && !isPaymentSettled;

  /**
   * THE TURN IS HELD IN THE LANGUAGE THE CUSTOMER JUST USED (9 December 2026).
   *
   * Production, 7 December: an English voice session; the customer said one
   * sentence in Arabic and the page moved to Arabic; their next sentence was
   * English, and the reply came back in ARABIC. The page was told the customer
   * had switched back (the locale event below) while the model was still told
   * "reply in Arabic", because the turn ran in the language the page had been
   * in when the message was sent. The page then showed the Arabic reply
   * translated into English and the voice read the Arabic original aloud.
   *
   * So the language the message is written in is the turn's language, for the
   * prompt and everything else. `pageLocale` keeps what the page was in, which
   * is what the locale event compares against.
   */
  const pageLocale = body.locale;
  if (!isPulse && !isPaymentSettled && !isDocumentUploaded) {
    const wrote = messageLocale(body.userMessage);
    if (wrote && wrote !== body.locale) body.locale = wrote;
  }

  /**
   * WHICH COMPANY, ANSWERED (7 December 2026). A choice between several
   * companies on one trade licence, once asked, holds the submission until the
   * customer's next message — this one, when they typed or tapped something.
   */
  if (!isPulse && !isPaymentSettled && !isDocumentUploaded && (session.state.data as Record<string, unknown>)[COMPANY_CHOICE_PENDING]) {
    session.state = await mutateCase(session.caseId, (st: CaseState) => {
      const { [COMPANY_CHOICE_PENDING]: _answered, ...rest } = st.data as Record<string, unknown>;
      return { ...st, data: rest };
    });
    liveState = session.state;
  }

  /**
   * THE P.O. BOX HALL LIMITATIONS ARE A CHECKBOX, NOT A PARAGRAPH (2026-09-28).
   *
   * Reported on Emirates Post: pick a branch that is a hall/complex, the
   * service-limitations notice appears, type "Proceed" — and the rental carries
   * on to box numbers with nothing accepted. Their website and app put the same
   * words behind a mandatory tick that nothing gets past.
   *
   * Three things now stand between a hall and a rental, and only the first of
   * them is a sentence the model chose to write:
   *
   *   1. the notice comes back on every reply until it is accepted (below, at
   *      the end of the turn), with its two buttons;
   *   2. the box lookup for that branch is REFUSED until it is (integrations);
   *   3. and a bare "proceed" is answered HERE, without the model, because that
   *      is the exact keystroke this was reported for.
   *
   * Acceptance is recorded by us off the customer's own words — never by the
   * model, which is what made it unenforceable before.
   */
  const hallToAccept = pendingHall(session.state.data as Record<string, unknown>);
  const hallOutstanding =
    Boolean(hallToAccept) &&
    !hallAcceptedFor(session.state.data as Record<string, unknown>, hallToAccept?.officeId) &&
    !isPulse &&
    !isPaymentSettled &&
    !isDocumentUploaded;
  let hallStillOutstanding = hallOutstanding;
  if (hallOutstanding && hallToAccept) {
    if (readsAsAcceptance(body.userMessage)) {
      // What they accepted, and when. Emirates Post's requirement is a record of
      // acceptance, so it is stored as one: the branch, the branch their key is
      // actually issued at, and the timestamp.
      const at = new Date().toISOString();
      session.state = await mutateCase(session.caseId, (st: CaseState) => ({
        ...st,
        data: {
          ...st.data,
          [HALL_ACCEPTED_KEY]: {
            at,
            branch: hallToAccept.name,
            officeId: hallToAccept.officeId ?? null,
            alternativeBranch: hallToAccept.alternative,
          },
        },
      }));
      liveState = session.state;
      hallStillOutstanding = false;
      await audit({
        agentId: agent.id,
        conversationId: session.conversationId,
        actor: "user",
        action: "hall_limitations_accepted",
        payload: { branch: hallToAccept.name, officeId: hallToAccept.officeId ?? null, alternativeBranch: hallToAccept.alternative, at },
      });
    } else if (readsAsAnotherBranch(body.userMessage)) {
      // The other button. Drop the pending hall so the notice stops following
      // them around a branch they are no longer choosing; picking another hall
      // sets it again, and picking an ordinary branch never does.
      session.state = await mutateCase(session.caseId, (st: CaseState) => {
        const data = { ...st.data };
        delete data[HALL_PENDING_KEY];
        return { ...st, data };
      });
      liveState = session.state;
      hallStillOutstanding = false;
    } else if (readsAsBarePush(body.userMessage)) {
      /**
       * "Proceed". Answered here, with the notice and the two buttons, and the
       * model is not run at all — there is nothing for it to decide, and every
       * turn it does run is a turn it might decide to be helpful.
       */
      const reply = mustAcceptReply(hallToAccept, body.locale);
      await appendMessage(session.conversationId, "user", body.userMessage);
      await appendMessage(session.conversationId, "assistant", reply);
      await audit({
        agentId: agent.id,
        conversationId: session.conversationId,
        actor: "system",
        action: "hall_limitations_push_blocked",
        payload: { branch: hallToAccept.name, officeId: hallToAccept.officeId ?? null, said: body.userMessage },
      });
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(sse({ type: "session", conversationId: session.conversationId, conversationToken })));
            c.enqueue(enc.encode(sse({ type: "text", delta: reply })));
            c.enqueue(enc.encode(sse({ type: "done", state: session.state, message: reply })));
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } }
      );
    }
  }

  /**
   * THE RENEWAL'S FIXED STEPS, ANSWERED HERE (3 December 2026). A guest's
   * auto-renewal offer, a guest's billing form, and a signed-in customer's form
   * when they turn "Use my saved details" off — nothing for the model to decide,
   * and told to, it asked "who is renewing" instead and tried to save. See
   * lib/billingForm renewalFixedStep.
   */
  if (
    agent.definition.tenantSlug === "nxn" && !isPulse && !isPaymentSettled && !isDocumentUploaded &&
    !session.state.gatewayPayment?.reference &&
    (!session.state.journeyKey || /renewal/i.test(session.state.journeyKey))
  ) {
    const viaBackendPay = noqodiViaBackend(agent.definition) && !uaePayOffRenewals(agent.definition);
    const confirmed = BEFORE_PAYMENT_CONFIRMED.test(body.userMessage);
    if (authenticated && confirmed && (session.state.data as Record<string, unknown>)[SIGNIN_FOR_AUTO_RENEW]) {
      session.state = await mutateCase(session.caseId, (st: CaseState) => {
        const data = { ...st.data };
        delete data[SIGNIN_FOR_AUTO_RENEW];
        return { ...st, data };
      });
      liveState = session.state;
    }
    const fixed = renewalFixedStep({
      message: body.userMessage,
      authenticated,
      data: session.state.data as Record<string, unknown>,
      locale: /[\u0600-\u06FF]/.test(body.userMessage) || body.locale === "ar" ? "ar" : "en",
      confirmed,
      autoRenew: autoRenewAnswer(body.userMessage),
      method: viaBackendPay && confirmed ? (uaePayOnly(agent.definition) || CONFIRMED_WITH_NOQODI.test(body.userMessage) ? "uaepay" : "gateway") : null,
    });
    if (fixed) {
      session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, ...fixed.record } }));
      liveState = session.state;
      await appendMessage(session.conversationId, "user", body.userMessage);
      await appendMessage(session.conversationId, "assistant", fixed.reply);
      await audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: `renewal_${fixed.step}`, payload: { recorded: Object.keys(fixed.record) } });
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(sse({ type: "session", conversationId: session.conversationId, conversationToken })));
            c.enqueue(enc.encode(sse({ type: "case", state: session.state })));
            c.enqueue(enc.encode(sse({ type: "text", delta: fixed.reply })));
            c.enqueue(enc.encode(sse({ type: "done", state: session.state, message: fixed.reply })));
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } }
      );
    }
  }

  // Returning customer: boxes we already know from their previous authenticated
  // sessions (current conversation's case included — it's stored per turn).
  // Injected into the system prompt on EVERY authenticated turn, so both the
  // auto-pulse and a typed "show my account" never re-ask for a box number.
  let customerContext: string | undefined;
  // Emirates Post's pulse talks about PO Boxes, which is right for Emirates Post
  // and wrong for a postal-activity licence. See EPGL_PULSE_DIRECTIVE.
  //
  // Keyed on the tenant, not the slug (18 November 2026): EPGL 2.0 is
  // `epgl-dialog-2`, so an exact match on "epgl-dialog" handed it Emirates
  // Post's pulse — and the mock sign-in read its test customer's PO Boxes out to
  // a licence applicant. The company profile below had the same check.
  let pulseDirective = hasEpglSalesforce ? EPGL_PULSE_DIRECTIVE : PULSE_DIRECTIVE;
  if (authenticated && userRef) {
    // EPGL: prefill the signed-in customer's company profile + EID + quarterly
    // figures from their Salesforce/IDEP company data (feedback FB-2/FB-3).
    if (hasEpglSalesforce) {
      const profile = await knownEpglProfile(agent.id, userRef).catch(() => ({}));
      customerContext = formatEpglProfileContext(profile);
      /**
       * WHO IS APPLYING, when they have just told us.
       *
       * UAE PASS hands over the applicant's name and email at sign-in and the
       * case is seeded with them, but nothing put them in front of the model —
       * so the first thing a signed-in applicant was asked was "what's your name
       * and email address?". Emirates Post raised it on 15 September.
       *
       * Read from the CASE, which is where the sign-in put them, so this holds
       * for the rest of the conversation and not only on the turn after the
       * callback. Named as theirs to confirm, not as a value to announce: a
       * profile can be out of date, and the customer is the one who would know.
       */
      const signedInName = str(session.state.data.contact_name);
      const signedInEmail = str(session.state.data.contact_email);
      if (signedInName || signedInEmail) {
        customerContext =
          `${customerContext ?? ""}\nThe applicant is signed in with UAE PASS and we already have ${[signedInName && `their name (${signedInName})`, signedInEmail && `their email (${signedInEmail})`].filter(Boolean).join(" and ")}. Do NOT ask for either. Show them once, early, for a yes-or-correct — "I have you as <name>, <email>; is that right for this application?" — and carry on from their answer. If they correct one, record the correction with collect_field and use it from then on.`.trim();
      }
      // Signed in, and we know their Emirates ID -- so their own trade licences
      // can be fetched rather than asked for. Named here so the model reaches
      // for the tool instead of asking a signed-in customer to type a licence
      // number we could have looked up.
      /**
       * THE COMPANY THEIR LOGIN IS, while the Emirates ID claim is still missing.
       *
       * EPGL's token carries `accountId` today and `emiratesId` not yet, so the
       * registry route below has nothing to key on. This is the same question
       * answered from the other end — their account names the company outright —
       * and it is what keeps a signed-in applicant from being asked to type a
       * licence number until the Emirates ID lands.
       */
      const accountId = str(session.state.data[VERIFIED_ACCOUNT_KEY]);
      if (accountId) {
        customerContext =
          `${customerContext ?? ""}\nThis customer is signed in and their portal account is known to us. Call ${MY_COMPANY_TOOL_NAME} FIRST — it takes no argument — to read the company that account belongs to, and ask them to confirm it is the one this application is for. Do NOT ask a signed-in customer for a trade licence number before you have looked, and never state or repeat an account id to them.`.trim();
      }
      const eid = str(session.state.data[VERIFIED_EID_KEY]);
      if (eid) {
        customerContext =
          `${customerContext ?? ""}\nVerified Emirates ID for this signed-in customer: ${eid} — from their UAE PASS sign-in, not from them. Call ${MOE_TOOL_NAME} FIRST to fetch the trade licences registered to it: it needs no argument from you and the Emirates ID is supplied automatically. Do not ask a signed-in customer for a trade licence number before you have looked.`.trim();
      }
    } else if (userRef === MOCK_PERSONA_SUB) {
      // TEST-ONLY: the mock UAE PASS persona (UAEPASS_MOCK=1) is given a couple of
      // existing PO Boxes so signed-in flows have account data to work with.
      customerContext = mockPersonaContext(session.state.data.__mock_auto_renew as Record<string, boolean> | undefined);
    } else {
      const facts = await knownCustomerFacts(agent.id, userRef).catch(() => null);
      if (facts && (facts.boxes.length || facts.contactPhone || facts.contactEmail || facts.history.length)) {
        const parts: string[] = [];
        if (facts.boxes.length) {
          const list = facts.boxes.map((b) => `${b.box}${b.emirate ? ` (${b.emirate})` : ""}`).join(", ");
          // These come from the customer's own past cases, and an older case may
          // never have recorded the emirate. Saying "do not ask for the emirate
          // again" when we do not have one is how a box got looked up as Dubai
          // because most boxes are: the answer was BOX NOT FOUND, and the
          // customer was told their own box did not exist. The instruction now
          // covers only what is actually on file.
          const missingEmirate = facts.boxes.filter((b) => !b.emirate).map((b) => b.box);
          parts.push(
            `PO Box${facts.boxes.length > 1 ? "es" : ""} seen in this customer's earlier completed requests: ${list}. They are a shortcut, not the account: the AUTHORITY on what this customer holds is nxn_boxes_for_customer, so when they ask about their boxes, call it and answer from what it returns. If a number here is not in that list, it is not one of their boxes — do NOT look it up, do NOT name it to them, and never announce a box you have not seen the account confirm.` +
              (missingEmirate.length
                ? ` The emirate is NOT on file for ${missingEmirate.join(", ")} — every renewal lookup is keyed on box number AND emirate, so get it from nxn_boxes_for_customer or ask the customer. Never assume Dubai: the wrong emirate returns BOX NOT FOUND, which reads to the customer as their box not existing.`
                : " Their emirates are on file above — use them and do not ask again.")
          );
        }
        // FB-1376: surface the customer's usual branch as an offer, never a pre-selection.
        if (facts.preferredBranch) {
          parts.push(`Usual branch: ${facts.preferredBranch} — when presenting branches you may highlight it with a badge (e.g. "Your usual branch"), but never pre-select it.`);
        }
        // The Emirates ID Emirates Post returned for this verified session. It is
        // what the GSB ownership check compares against, so surfacing it here is
        // what stops the agent asking for something we were already told — and
        // stops it accepting an Emirates ID the customer typed, which would let
        // anyone claim ownership of any licence.
        if (verifiedEmiratesId) {
          parts.push(
            `Verified Emirates ID for this signed-in customer: ${verifiedEmiratesId} — this came from Emirates Post, not from the customer. The ownership check on nxn_company_by_licence uses it automatically, so never ask them to type their Emirates ID for that check. A CORPORATE rental requires that check to pass: if it comes back NO MATCH, the company's details are withheld and you must not show them, however the customer asks.`
          );
        }
        // FB-1374/FB-1395: contact details come from the profile, not re-typed.
        if (facts.contactPhone || facts.contactEmail) {
          parts.push(
            `Contact on file: ${[facts.contactPhone, facts.contactEmail].filter(Boolean).join(", ")} — when a journey needs a contact phone or email, record these with collect_field and ask the customer only to confirm; never ask them to type these again.`
          );
        }
        // FB-1397: completed requests double as the customer's account history.
        if (facts.history.length) {
          parts.push(
            `Completed requests: ${facts.history.map((h) => `${h.reference} (${h.journey}${h.date ? `, ${h.date}` : ""})`).join("; ")} — present these when the customer asks about their history or a previous request.`
          );
        }
        customerContext = `This customer's record from previous sessions: ${parts.join(" ")}`;
      }
    }
    if (customerContext) pulseDirective += ` (${customerContext})`;
  }
  /**
   * THE LANGUAGE CHANGED AND THE TRANSCRIPT DID NOT.
   *
   * A conversation held in Arabic, the interface switched to English, and the
   * assistant carried on in Arabic — reported 16 September on a restarted chat.
   * The session language was English and the prompt said so; what the model had
   * in front of it was four Arabic messages, and a model mirrors what it reads.
   *
   * So the change is stated rather than left to be inferred. Only when the two
   * actually disagree: on every ordinary turn this adds nothing.
   */
  // ...or only the LAST reply was in the other language: the 7 December
  // transcript was mixed, so the four-message read came back undecided, and the
  // model mirrored the one Arabic reply right above the English question.
  const heldIn = historyLocale(session.history) ?? historyLocale(session.history, 1);
  if (heldIn && heldIn !== body.locale) {
    const from = heldIn === "ar" ? "Arabic" : "English";
    const to = body.locale === "ar" ? "Arabic" : "English";
    customerContext =
      `${customerContext ?? ""}\nLANGUAGE CHANGED: the earlier messages in this conversation are in ${from}, and the customer has since switched to ${to}. Reply ONLY in ${to} from here — prose, buttons, cards, summaries, every part of it — and do not mirror the ${from} above. Everything already collected still stands; do not ask for any of it again.`.trim();
  }
  /**
   * AND THE REPLY SAYS SO, rather than quietly becoming a stranger.
   *
   * The session ended between their last message and this one. Everything they
   * filled in is still on the case — only the identity went — so the worst
   * possible answer is to start again as though nobody had been here.
   */
  if (session.expired) {
    customerContext =
      `${customerContext ?? ""}\nTHE CUSTOMER WAS SIGNED OUT BEFORE THIS MESSAGE, automatically, because the session had been ` +
      `${session.expired === "idle" ? "idle too long" : "open too long"}. Say so in ONE short line before anything else — plainly, as a security measure and not as a fault of theirs or an error — ` +
      `and ask them to sign in again to carry on. Everything they had already given is still here and must NOT be asked for again once they are back. ` +
      `Until they sign in you cannot read their account, their boxes, their licences or anything else that needs identity: do not call those tools and do not guess at what they would return.`.trim();
  }
  /**
   * And the reply agrees with what the tools will allow.
   *
   * The refusal in the tool layer is the enforcement; this is so the customer is
   * not told a box is on its way by a model that has not tried to fetch one yet.
   */
  if (hallStillOutstanding && hallToAccept) {
    customerContext = `${customerContext ?? ""}${hallDirective(hallToAccept, body.locale)}`.trim();
  }
  /**
   * EPGL 2.0's new licence: the licence first, then the way the documents come
   * in, then — for "Upload all at once" — one report of the whole batch. Each
   * step is stated for the turn it applies to, from the case, rather than left
   * in a 78,000-character guidance block for the model to find. See
   * lib/batchUpload and lib/productCards.
   */
  let batchReport: string | null = null;
  /**
   * THE SIGN-IN BAR COMES WITH THE ANSWER (10 Nov retest).
   * A signed-out "apply" got the fixed reply with a Sign in button, which sent
   * a turn, which then raised the bar: three taps to reach UAE PASS. The bar is
   * raised on the first reply now, as it was before BUG-190.
   */
  let signInBanner: string | null = null;
  if (offersBatch(agent.definition, session.state.journeyKey)) {
    const loc = body.locale === "ar" ? "ar" : "en";
    let data = session.state.data as Record<string, unknown>;
    let hasProduct = typeof data.product_code === "string" && data.product_code.trim() !== "";
    /**
     * "I WANT A NEW APPLICATION" STARTS ONE (BUG-191, 10 November).
     *
     * Asked for in the same chat, the case kept the earlier company, trade
     * licence and partners, and the model carried on with them. The case is
     * emptied here — the signed-in person stays — and the model is told to
     * reuse nothing from earlier in the conversation.
     */
    let freshStart = false;
    if (
      !isDocumentUploaded && !isPaymentSettled &&
      (!session.state.journeyKey || session.state.journeyKey === "new_license") &&
      asksForFreshApplication(body.userMessage) && hasApplicationInProgress(session.state)
    ) {
      const before = { reference: session.state.reference, product: data.product_code ?? null };
      session.state = await mutateCase(session.caseId, (st: CaseState) => freshApplication(st));
      liveState = session.state;
      data = session.state.data as Record<string, unknown>;
      hasProduct = false;
      freshStart = true;
      await audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: "epgl_fresh_application", payload: before });
    }
    /**
     * FB-2387: the permit offered before the licence is paid. The answer is
     * recorded here; "Start my permit application", after the licence is paid,
     * turns this case into the permit's — company, people and identity
     * documents carried over (lib/epgl20Journey, permitCarryOver).
     */
    let permitStarted: string | null = null;
    if (!isDocumentUploaded && !isPaymentSettled) {
      const ans = permitOfferAnswer(body.userMessage);
      if (ans && !data[PERMIT_OFFER_KEY]) {
        session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, [PERMIT_OFFER_KEY]: ans } }));
        liveState = session.state;
        data = session.state.data as Record<string, unknown>;
      }
      if (startsPermit(body.userMessage) && data[PERMIT_OFFER_KEY] === "yes" && !data[PERMIT_STARTED_KEY] && session.state.payment.status === "paid") {
        const before = { applicationId: data.application_id ?? null, product: data.product_code ?? null };
        session.state = await mutateCase(session.caseId, (st: CaseState) => permitCarryOver(st));
        liveState = session.state;
        data = session.state.data as Record<string, unknown>;
        hasProduct = false;
        epglApplication.id = "";
        permitStarted = String(data[CEP_APPLIED_WITH_KEY] ?? "");
        await audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: "epgl_permit_carried_over", payload: before });
      }
    }
    /**
     * The tap on a licence card IS the choice. Recorded now, before the reply,
     * so this very turn offers the two ways of uploading — waiting for the model
     * to record it meant the offer's turn had already passed (staging, 6 Nov).
     */
    const tapped = !isDocumentUploaded && !isPaymentSettled ? productFromMessage(agent.definition, body.userMessage) : null;
    if (tapped && (data.product_code !== tapped || data.product_family !== productDerived(tapped).product_family)) {
      session.state = await mutateCase(session.caseId, (st: CaseState) => ({
        ...st,
        journeyKey: st.journeyKey || "new_license",
        data: { ...st.data, product_code: tapped, ...productDerived(tapped) },
      }));
      liveState = session.state;
      data = session.state.data as Record<string, unknown>;
      hasProduct = true;
    }
    {
      // The product's own answers — the 30 kg ceiling — filled while empty, so
      // they are never asked (lib/productCards productDefaults, BUG-180/182).
      const code = typeof data.product_code === "string" ? data.product_code : "";
      const derived = code ? productDerived(code) : null;
      const defaults = {
        // The product's family and SME flag, whoever recorded the product —
        // the optional-document rules read them (FB-2380).
        ...(derived && (data.product_family !== derived.product_family || data.product_is_sme !== derived.product_is_sme) ? derived : {}),
        ...(code ? productDefaults(code, data, !isDocumentUploaded && !isPaymentSettled ? body.userMessage : undefined) : {}),
        // The owner's ID numbers from the partner who is the owner (FB-2384/2385).
        ...(code ? ownerFromPartner(data, partnerIndexByName) : {}),
      };
      if (Object.keys(defaults).length) {
        session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, ...defaults } }));
        liveState = session.state;
        data = session.state.data as Record<string, unknown>;
      }
    }
    {
      // A checkbox answer for a multi-choice field is recorded here, not left
      // to the model (temperature-sensitive categories, staging 10 Nov).
      const fields = agent.definition.journeys.flatMap((j) => j.steps.flatMap((st) => st.fields)) as unknown as Parameters<typeof multiChoiceFromToggles>[0];
      const picked = !isDocumentUploaded && !isPaymentSettled ? multiChoiceFromToggles(fields, body.userMessage) : null;
      if (picked && data[picked.key] !== picked.value) {
        session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, [picked.key]: picked.value } }));
        liveState = session.state;
        data = session.state.data as Record<string, unknown>;
      }
    }
    const log = data[BATCH_LOG_KEY] as BatchLog | undefined;
    if (isDocumentUploaded && log && (log.placed.length || log.unplaced.length)) {
      // Reported once: cleared before the reply is written.
      session.state = await mutateCase(session.caseId, (st: CaseState) => {
        const { [BATCH_LOG_KEY]: _done, ...rest } = st.data as Record<string, unknown>;
        return { ...st, data: rest };
      });
      liveState = session.state;
      const labelOf = (k: string) => {
        for (const j of agent.definition.journeys) for (const st of j.steps) for (const d of st.documents) if (d.key === k) return tr(d.label, loc);
        return k;
      };
      const refused = new Set(session.state.documents.filter((d) => d.status === "rejected").map((d) => d.key));
      batchReport = batchReportDirective(
        {
          placed: log.placed.filter((p) => !refused.has(p.key)),
          unplaced: [...log.unplaced, ...log.placed.filter((p) => refused.has(p.key)).map((p) => ({ file: `${p.file} (refused by a check)` }))],
        },
        missingDocuments(agent.definition, session.state, loc),
        labelOf
      );
      await audit({ ...{ agentId: agent.id, conversationId: session.conversationId }, actor: "system", action: "batch_upload_reported", payload: { placed: log.placed, unplaced: log.unplaced } });
    } else if (isDocumentUploaded && data[UPLOAD_MODE_KEY] === "batch") {
      /**
       * Batch mode, an upload turn, and nothing in the log: no file of the
       * customer's arrived — every upload in batch mode is logged, one at a
       * time included (app/api/upload). What changed is a slot the server
       * filled itself, the CEP30 "Initial Name Approval" from the trade
       * licence, and answering it with "next, the MOA" talked over the batch
       * control on screen (staging, 6 November). No reply.
       */
      await audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: "batch_upload_turn_skipped", payload: {} });
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(sse({ type: "session", conversationId: session.conversationId, conversationToken })));
            c.enqueue(enc.encode(sse({ type: "done", state: session.state, message: "" })));
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } }
      );
    } else if (!isDocumentUploaded && !isPaymentSettled) {
      let directive = "";
      const applying =
        session.state.journeyKey === "new_license" ||
        (!session.state.journeyKey && (isPulse || /\b(apply|application|new licen[cs]e|postal activity licen[cs]e)\b/i.test(body.userMessage ?? "") || /تقديم|طلب رخصة/.test(body.userMessage ?? "")));
      if (freshStart) directive += freshApplicationDirective();
      if (permitStarted) directive += permitStartDirective(permitStarted);
      if (!hasProduct) {
        if (applying || freshStart || permitStarted) directive += productFirstDirective();
        // Every turn before the product: the question's wording, the lookup
        // that found nothing, and the sign-in answer (BUG-185/186/190).
        directive += openingDirective(!!session.authenticated, loc);
        if (!session.authenticated && (applying || /\bsign[\s-]?in\b|تسجيل الدخول/i.test(body.userMessage ?? "")))
          signInBanner = loc === "ar" ? "سجّل الدخول عبر الهوية الرقمية (UAE PASS) لتقديم الطلب." : "Sign in with UAE PASS to apply.";
      } else if (!data[UPLOAD_MODE_KEY]) {
        /**
         * A PERMIT FOR CEP LICENCE HOLDERS ASKS THAT FIRST (BUG-197/200).
         * Before the upload choice: "are you an existing CEP licence holder?",
         * then the number. Recorded by the server from the answers.
         */
        const code = String(data.product_code);
        const cep = cepHolderStep(code, data, body.userMessage, loc);
        if (cep && Object.keys(cep.set).length) {
          session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, ...cep.set } }));
          liveState = session.state;
          data = session.state.data as Record<string, unknown>;
        }
        if (cep?.directive) directive += cep.directive;
      }
      /**
       * THE CEP LICENCE THEY HOLD, LOOKED UP (FB-2388, 24 November).
       *
       * "Yes, I hold a CEP licence", a number — and then the trade licence,
       * every partner's passport and Emirates ID and the BOD, as if the company
       * were new. EPGL's register holds the licence and the company it was
       * issued to. Found and active: the company's facts come from there and
       * its documents are optional (cep_holder_verified). Not found, or not
       * active: the number is asked for again (cepNumberRecheck). The register
       * unreachable: carry on exactly as before, unverified.
       */
      const checkHolder = async (): Promise<{ directive: string; refused: boolean }> => {
        const code = String(data.product_code ?? "");
        if (!requiresCepLicence(code) || data[EPGL_HOLDS_CEP_KEY] !== true) return { directive: "", refused: false };
        const num = licenceNumberOf(data[EPGL_CEP_NUMBER_KEY]);
        if (!num || data[HOLDER_CHECKED_KEY] === num) return { directive: "", refused: false };
        const env = agent.definition.activeEnvironment ?? "production";
        let h: Awaited<ReturnType<typeof licenceHolder>>;
        try {
          h = await licenceHolder(agent.id, env, num);
        } catch (e) {
          await audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: "epgl_cep_holder_lookup_failed", payload: { number: num, error: String((e as Error)?.message ?? e).slice(0, 200) } });
          return { directive: "", refused: false };
        }
        const set: Record<string, unknown> = { [HOLDER_CHECKED_KEY]: num };
        let line = "";
        if (h?.active) {
          Object.assign(set, holderCaseValues(h, data), { [CEP_REFUSED_KEY]: false });
          line =
            `\nTHIS TURN: CEP licence ${num} is in EPGL's register, ACTIVE${h.expiry ? ` until ${formatGulfDate(new Date(`${h.expiry}T00:00:00Z`))}` : ""}, issued to ` +
            `${h.companyName ?? "their company"}${h.tradeLicenceNumber ? ` (trade licence ${h.tradeLicenceNumber})` : ""}. Say so in one short line and ` +
            "carry on with the permit. EPGL already hold this company's details and documents: do NOT ask for its trade licence, MOA, the " +
            "partners' passports or Emirates IDs, or the Beneficial Ownership Declaration — they are optional here — and ask only for what " +
            "this permit itself needs (its sites and its own documents). Never ask them to confirm the company details read from the register.";
        } else {
          set[CEP_REFUSED_KEY] = true;
          set[HOLDER_VERIFIED_KEY] = false;
        }
        session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, ...set } }));
        liveState = session.state;
        data = session.state.data as Record<string, unknown>;
        await audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: "epgl_cep_holder_lookup", payload: { number: num, found: !!h, status: h?.status ?? null, accountId: h?.accountId ?? null } });
        if (!h?.active) {
          const again = cepNumberRecheck(code, data, undefined, loc);
          line = (h ? `\nCEP licence ${num} is in EPGL's register but its status is ${h.status ?? "not active"}, not Active.` : "") + (again?.directive ?? "");
        }
        return { directive: line, refused: !h?.active };
      };
      {
        const held = await checkHolder();
        directive += held.directive;
      }
      if (hasProduct && !data[UPLOAD_MODE_KEY] && !cepHolderStep(String(data.product_code), data, undefined, loc)?.blocking && data[CEP_REFUSED_KEY] !== true) {
        const mode = uploadModeFrom(body.userMessage);
        const uploadedSoFar = session.state.documents.filter((d) => d.status === "uploaded" || d.status === "accepted").length;
        if (mode) {
          session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, [UPLOAD_MODE_KEY]: mode } }));
          liveState = session.state;
          if (mode === "batch") directive += batchStartDirective(missingDocuments(agent.definition, session.state, loc), loc, optionalDocuments(agent.definition, session.state, loc));
        } else if (uploadedSoFar <= 1) {
          // Only at the start: a conversation already collecting documents
          // one by one is not interrupted to be offered the other way.
          directive += modeChoiceDirective(loc);
        }
      }
      if (hasProduct) {
        const recheck = cepNumberRecheck(String(data.product_code), data, body.userMessage, loc);
        if (recheck && Object.keys(recheck.set).length) {
          session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, ...recheck.set } }));
          liveState = session.state;
          data = session.state.data as Record<string, unknown>;
        }
        // A corrected number is looked up in the same turn; if the register
        // refuses it too, that answer replaces "recorded, carry on".
        const held = await checkHolder();
        if (held.refused) directive += held.directive;
        else directive += (recheck?.directive ?? "") + held.directive;
      }
      // Before the product: from the first applying turn. After it, below — on
      // every turn, the upload and payment turns included.
      if (applying && !hasProduct) directive += epgl20ConductDirective(null, loc);
      if (directive) {
        customerContext = `${customerContext ?? ""}${directive}`.trim();
        if (isPulse) pulseDirective += directive;
      }
    }
    /**
     * The rules for asking hold on EVERY turn once the licence is chosen —
     * not only the ones the customer typed. The reply after a batch upload
     * asked "tracking? consignment notes?" under one "Yes to both" button
     * (staging, 9 November), the very thing BUG-181 reported.
     */
    if (hasProduct) {
      const code = typeof data.product_code === "string" ? data.product_code : null;
      const conduct =
        epgl20ConductDirective(code, loc) +
        // What the chosen product needs before the summary: its sites, its
        // multi-choice questions, the documents still missing (BUG-192..199).
        (code ? productRulesDirective(code, missingDocuments(agent.definition, session.state, loc).map((m) => m.label), data, optionalDocuments(agent.definition, session.state, loc).map((m) => m.label)) : "") +
        permitOfferDirective(data, session.state.payment.status === "paid", loc);
      customerContext = `${customerContext ?? ""}${conduct}`.trim();
      if (isPulse) pulseDirective += conduct;
    }
  } else if (agent.definition.tenantSlug === "epgl" && !isPaymentSettled) {
    /**
     * EPGL 1.0: "UPLOAD ALL AT ONCE" TOO (7 December 2026). The same choice,
     * classifier and report as 2.0, offered when the application starts — 1.0
     * has no licence menu to hang it on. Signed in only: both journeys need
     * it, and the sign-in comes first.
     */
    const loc = body.locale === "ar" ? "ar" : "en";
    const jk = session.state.journeyKey ?? (!isDocumentUploaded ? journeyFromMessage1x(body.userMessage) : null);
    if (offersBatch1x(agent.definition, jk)) {
      const asCase = { ...session.state, journeyKey: jk } as CaseState;
      const data = session.state.data as Record<string, unknown>;
      const log = data[BATCH_LOG_KEY] as BatchLog | undefined;
      if (isDocumentUploaded && log && (log.placed.length || log.unplaced.length)) {
        session.state = await mutateCase(session.caseId, (st: CaseState) => {
          const { [BATCH_LOG_KEY]: _done, ...rest } = st.data as Record<string, unknown>;
          return { ...st, data: rest };
        });
        liveState = session.state;
        const labelOf = (k: string) => {
          for (const j of agent.definition.journeys) for (const st of j.steps) for (const d of st.documents) if (d.key === k) return tr(d.label, loc);
          return k;
        };
        const refused = new Set(session.state.documents.filter((d) => d.status === "rejected").map((d) => d.key));
        batchReport = batchReportDirective(
          {
            placed: log.placed.filter((p) => !refused.has(p.key)),
            unplaced: [...log.unplaced, ...log.placed.filter((p) => refused.has(p.key)).map((p) => ({ file: `${p.file} (refused by a check)` }))],
          },
          missingDocuments(agent.definition, session.state, loc),
          labelOf
        );
        await audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: "batch_upload_reported", payload: { placed: log.placed, unplaced: log.unplaced } });
      } else if (!isDocumentUploaded && session.authenticated && !data[UPLOAD_MODE_KEY]) {
        let directive = "";
        const mode = uploadModeFrom(body.userMessage);
        const uploadedSoFar = session.state.documents.filter((d) => d.status === "uploaded" || d.status === "accepted").length;
        if (mode) {
          session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, journeyKey: st.journeyKey || jk, data: { ...st.data, [UPLOAD_MODE_KEY]: mode } }));
          liveState = session.state;
          if (mode === "batch") {
            const partnersKnown = typeof data.partner_count === "number" || /^\d+$/.test(String(data.partner_count ?? ""));
            directive += batchStartDirective(
              missingDocuments(agent.definition, asCase, loc),
              loc,
              optionalDocuments(agent.definition, asCase, loc),
              partnersKnown ? [] : [PARTNER_DOCS_HINT[loc]]
            );
          }
        } else if (uploadedSoFar === 0) {
          directive += modeChoiceDirective(loc, "the application has started (confirm their name first in the same reply if you normally would).");
        }
        if (directive) {
          customerContext = `${customerContext ?? ""}${directive}`.trim();
          if (isPulse) pulseDirective += directive;
        }
      }
    }
  }
  /**
   * THE GUEST CONFIRMED THE BOX: ONE YEAR IS THE TERM (7 December 2026). After
   * "Yes, that's me" the case still read "missing renewal_period", and the
   * model answered that, about one time in four on staging, with a ladder of
   * pricing calls and a duration menu (one year to twenty) instead of the
   * one-year summary. One more year is the stated default, so it is recorded
   * here, before the model runs; a longer term is still there on request.
   */
  if (!authenticated && agent.definition.tenantSlug === "nxn" && !isPulse && !isPaymentSettled && IDENTITY_YES.test(body.userMessage)) {
    const lastAsked = [...session.history].reverse().find((h) => h.role === "assistant")?.content ?? "";
    if (/is that you|هل هذا أنت|هل أنت صاحب/i.test(lastAsked) && !str(session.state.data.renewal_period)) {
      session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, renewal_period: "1_YEAR" } }));
    }
  }
  /**
   * A RENEWAL UNDER WAY IS THE RENEWAL JOURNEY (9 December 2026).
   *
   * Production, PO Box 533: box found, priced at AED 300, "Yes, that's me",
   * billing form, "The owner" — and the case never had a journey. Without one
   * the renewal's save step is not the model's to take: it said payment was
   * "not required", then that it was "unable to submit due to a system issue",
   * and raised INQ-01315463. Nothing had been sent to Emirates Post at all.
   * set_journey had been left to the model and was never called.
   *
   * So the server sets it, before the model runs, once the renewal has plainly
   * begun: a renewal period recorded (the "Yes, that's me" above) on a case
   * with no journey. Personal or corporate is the box's own rentType, read off
   * the details Emirates Post returned in this conversation.
   */
  const renewalShown = session.history.some((h) => h.role === "assistant" && /title:\s*(Renewal summary|ملخص التجديد)/i.test(String(h.content ?? "")));
  // ...and a renewal begun in the middle of a rental is the renewal from then
  // on (9 December 2026: a friend's renewal was shown under "New Personal PO
  // Box", with the rental's journey still on the case). Only when the reply
  // just before this turn was the renewal's summary, so coming back to the
  // rental later is not undone.
  const lastReply = [...session.history].reverse().find((h) => h.role === "assistant");
  const renewalJustShown = /title:\s*(Renewal summary|ملخص التجديد)/i.test(String(lastReply?.content ?? ""));
  const fromRental = /rental/i.test(session.state.journeyKey ?? "") && renewalJustShown;
  if (agent.definition.tenantSlug === "nxn" && (!session.state.journeyKey || fromRental) && !isPaymentSettled && (str(session.state.data.renewal_period) || renewalShown)) {
    let corporate = false;
    try {
      const [last] = await getDb()
        .select({ body: apiCalls.responseBody })
        .from(apiCalls)
        .where(and(eq(apiCalls.conversationId, session.conversationId), ilike(apiCalls.tool, "%renewal_details%"), eq(apiCalls.ok, true)))
        .orderBy(desc(apiCalls.createdAt))
        .limit(1);
      corporate = /"rentType"\s*:\s*"c/i.test(String(last?.body ?? ""));
    } catch {
      /* unreadable: personal, the common case; both journeys renew through the same calls */
    }
    const key = corporate ? "corporate_po_box_renewal" : "personal_po_box_renewal";
    if (agent.definition.journeys.some((j) => j.key === key)) {
      let startedOver = false;
      session.state = await mutateCase(session.caseId, (st: CaseState) => {
        if (st.journeyKey && !(fromRental && /rental/i.test(st.journeyKey))) return st;
        // A rental already ordered is finished: the renewal gets its own case,
        // keeping only what the customer just told us about THIS box. Without
        // it the renewal's pay button carried the rental's AED 2,565 (15 Dec).
        if (previousJourneyFinished(st, key)) {
          startedOver = true;
          return { ...startOver(st, ["po_box_number", "renewal_period"]), journeyKey: key };
        }
        return { ...st, journeyKey: key };
      });
      if (startedOver) apiTools.forgetCase();
      liveState = session.state;
      await audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: "renewal_journey_set_by_server", payload: { journey: key, from: fromRental ? "rental" : null } });
    }
  }
  const effectiveMessage = isPulse
    ? pulseDirective
    : isPaymentSettled
      ? paymentSettledDirective(agent.definition, session.state.journeyKey, session.state) +
        (offersBatch(agent.definition, session.state.journeyKey) ? permitAfterPaymentDirective(session.state.data as Record<string, unknown>, body.locale === "ar" ? "ar" : "en") : "")
      : isDocumentUploaded
        ? batchReport ?? uploadedDirective(session.state, agent.definition, body.locale)
        : // A bare box tap after "which box?" is the Renew pill (lib/renewPill); the transcript keeps what was typed.
          boxTapAsRenewPill(body.userMessage, session.history, agent.definition);

  const a = { agentId: agent.id, conversationId: session.conversationId };
  /**
   * Where this deployment answers, and who it answers as.
   *
   * A chat link can be relative — the widget resolves it against its own host —
   * but an inbox cannot, so anything an email carries is absolutised against the
   * FORWARDED host: Azure sits behind a proxy and `host` there is the internal
   * name. The brand is the theme's, not the agent's: the record is called "EPGL
   * Dialog" and the customer has never heard of it.
   */
  const fwdHost = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
  const baseUrl = fwdHost
    ? `${req.headers.get("x-forwarded-proto") ?? "https"}://${fwdHost}`
    : process.env.PUBLIC_BASE_URL ?? null;
  const brandName = agent.definition.theme?.brandName?.trim() || agent.definition.name;
  const emailBrand = {
    name: brandName,
    logoUrl: agent.definition.theme?.logoUrl ?? null,
    primary: agent.definition.theme?.colors?.primary ?? null,
    baseUrl,
  };
  const startJourney = session.state.journeyKey;

  // Transactional email as a first-class tool (Round-2 feedback FB-1426: the
  // assistant claimed confirmation emails that were never sent). The tool result
  // is explicit about success vs failure, so the model can only claim "sent"
  // after a real send — and can re-call it to resend.
  const EMAIL_TOOL_NAME = "send_confirmation_email";
  /** Set when the assistant sent one itself this turn — see the completion email. */
  let emailToolSent = false;
  const emailTool: Anthropic.Tool = {
    name: EMAIL_TOOL_NAME,
    description:
      "Send a transactional email to the customer (confirmation, receipt, reference number). Returns SENT or NOT SENT — only tell the customer an email was sent when this tool returns SENT. Call it again to resend if the customer says nothing arrived.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The customer's email address (from their profile or collected this session)" },
        subject: { type: "string" },
        body: { type: "string", description: "Plain-text email body (include the reference number and key details)" },
      },
      required: ["to", "subject", "body"],
    },
  };
  // Company + Form 9 reads (FB-1268 / FB-1269). Salesforce serves these over the
  // standard SOQL query endpoint; the statements are fixed server-side and the
  // model supplies only a value, so it can never compose a query. See lib/epglRead.
  const COMPANY_TOOL = "epgl_company_lookup";
  const COMPANY_BY_EID_TOOL = "epgl_company_by_emirates_id";
  const MY_COMPANY_TOOL = MY_COMPANY_TOOL_NAME;
  const FORM9_TOOL = "epgl_form9_history";
  const MOE_TOOL = MOE_TOOL_NAME;
  /**
   * WHEN WE DO NOT KNOW THE COMPANY, ASK FOR THE LICENCE, NOT THE NUMBER.
   *
   * Three separate tool descriptions ended "ask for the trade licence number",
   * and every one of them was reached at the same moment: the applicant has
   * just said the company we guessed is not theirs. What followed was "What's
   * the trade licence number for the company you're applying for?" — a typed
   * number, from someone holding the document it is printed on.
   *
   * The document is strictly better and it is not close. One upload of it
   * yields fifteen fields on this journey: the company's name in English and
   * Arabic, the licence number and its expiry, the legal form, the regulator,
   * the emirate, the region, the street, the PO box, the activity codes, the
   * owner's name, Emirates ID and nationality, and a contact number. The typed
   * number yields one, unverified, and every other field is then a question.
   *
   * So the fallback is the upload block, every time, and the typed number is
   * what we fall back TO — not from.
   */
  const ASK_FOR_THE_LICENCE_DOCUMENT =
    "When you do not have the company, do NOT ask the customer to type a trade licence number: ask them to upload the trade licence itself, " +
    "and emit the upload block for trade_license in that same reply so there is something to press. The document carries the licence number " +
    "and the registered details with it, so one upload answers what would otherwise be a dozen questions, and it is in their hand already. " +
    "Only if they say they cannot upload it should you take the number as text.";
  /**
   * People the registry named as NOT resident, on a licence it names this
   * customer on. Request-scoped on purpose: the case is owned by the turn and
   * writing to it from a tool handler would race the turn's own save.
   */
  const registryNonResidents = new Set<string>();
  /**
   * Whether this conversation ever SENT a PO Box order save, in an earlier turn
   * — the escalation guard's evidence that a "system issue" could be real.
   */
  let orderSavedBefore = false;
  if (agent.definition.tenantSlug === "nxn") {
    try {
      const [hit] = await getDb()
        .select({ id: apiCalls.id })
        .from(apiCalls)
        .where(and(eq(apiCalls.conversationId, session.conversationId), ilike(apiCalls.tool, "%_save")))
        .limit(1);
      orderSavedBefore = Boolean(hit);
    } catch {
      orderSavedBefore = true; // cannot tell: never block a real escalation on a failed read
    }
  }
  /**
   * Account.EPG_License__c for the company this renewal is for.
   *
   * An ID-type lookup that every EPG_Finance_Summary__c row needs; the printed
   * licence number fails the whole composite with "id value of incorrect type".
   * Latched from whichever company read returned it, so the submit can carry it
   * without the model having to remember it across a dozen turns.
   */
  const epglLicenceRecordId: { value: string | null } = { value: null };
  /**
   * The Account behind this application, when a lookup has already found it.
   *
   * API 5 takes either parent, or both. The licence request alone is enough and
   * is what every upload carries; adding the company puts the same file on the
   * company record too, which is where a renewal reviewer looks first. Null on a
   * new licence until the composite creates the Account, and an absent parent is
   * simply not sent.
   */
  const epglAccountId: { value: string | null } = { value: null };
  /** The chosen account's names as EPGL hold them — see rememberLicenceRecordId. */
  const epglAccountNames: { value: { name?: string; nameAr?: string } | null } = { value: null };
  /** Documents the create call already answered for, this turn. */
  const epglDocumentsHandled = { sent: [] as string[], refused: new Map<string, string>() };
  /**
   * THE GATE EPGL'S OWN RENEWAL MAP PUTS HERE.
   *
   * Their process map, shared 15 September, runs: company exists? → COMPANY
   * BLACKLISTED? → data correct? → fees and penalties → payment. The middle
   * question is Licensing's, its answer is a list they maintain, and the list is
   * uploaded in the admin panel (see lib/blocklist and the Blocklist tab).
   *
   * WHAT THE CUSTOMER IS TOLD is fixed by their map and by decency: the renewal
   * cannot proceed and the Licensing team will contact them. Not that they are
   * on a list, not why, and not Licensing's internal note — which is why the
   * reason is deliberately absent from the text below and lives only in the
   * audit row.
   *
   * A LOOKUP FAILURE BLOCKS NOBODY. If the list cannot be read, or none was ever
   * uploaded, the renewal continues. The failure mode of a missing list has to
   * be that business carries on, never that every renewal stops.
   */
  /**
   * And the gate is the RENEWAL's, not every journey's.
   *
   * The list is "companies whose renewal Licensing handle themselves", and that
   * is the only question their map asks it. The same company applying for a NEW
   * licence — a second trade licence, a different entity — is not what the list
   * is about, and stopping them would be us inventing a rule Licensing never
   * wrote. So the stop only fires on a renewal; elsewhere the match is recorded
   * and the journey continues.
   */
  const renewalInProgress = () => /renew/i.test(String(liveState.journeyKey ?? session.state.journeyKey ?? ""));

  /**
   * The penalties this renewal will charge for, latched at lookup.
   *
   * Emre's decision, 15 September: the renewal collects the APPROVED penalties
   * alongside the licence fee, and states the ones still awaiting approval
   * without charging them. Read once, when the company is identified, and held
   * for the payment — the figure the summary quotes and the figure the card
   * charges have to be the same number, and the only way to guarantee that is
   * for there to be one number.
   */
  const epglPenalties: { value: PenaltySplit | null } = { value: null };
  const loadPenalties = async (accountId: string | undefined) => {
    if (!accountId) return;
    try {
      epglPenalties.value = splitPenalties(
        await penaltiesForAccount(agent.id, agent.definition.activeEnvironment ?? "production", accountId)
      );
    } catch (e) {
      // A penalty we could not read is a penalty we do not charge for.
      log.error("epgl_penalties_failed", e, { agentId: agent.id });
      epglPenalties.value = null;
    }
  };

  /**
   * The company, plus what EPGL's records say is outstanding against it.
   *
   * The figures travel inside the company JSON already; this puts the statement
   * of them in front of it, because ten currency rollups named the Salesforce
   * way are not something to leave a model to interpret. outstandingSummary
   * does the wording and, deliberately, none of the arithmetic.
   */
  const withOutstanding = async (company: EpglCompany) => {
    await loadPenalties(company.accountId);
    // The wording follows the money: if this deployment is not reading the
    // production system of record, the penalties are stated and not collected.
    const collecting = (agent.definition.activeEnvironment ?? "production") === "production";
    const note = penaltyNotice(epglPenalties.value, { collecting }) ?? outstandingSummary(company.fees);
    return note ? `${note}\n\n${JSON.stringify(company)}` : JSON.stringify(company);
  };

  /** The list, read safely: an unreadable list matches nobody. */
  const blockedCompany = async (company: {
    tradeLicenseNumber?: unknown;
    postalLicenseNumber?: unknown;
    name?: unknown;
  }): Promise<BlockedMatch | null> => {
    try {
      return await findBlocked(agent.id, {
        tradeLicenseNumber: company.tradeLicenseNumber,
        postalLicenseNumber: company.postalLicenseNumber,
        companyName: company.name,
      });
    } catch (e) {
      log.error("blocklist_lookup_failed", e, { agentId: agent.id });
      return null;
    }
  };

  const blockedNotice = async (company: {
    tradeLicenseNumber?: unknown;
    postalLicenseNumber?: unknown;
    name?: unknown;
  }): Promise<string | null> => {
    const hit = await blockedCompany(company);
    if (!hit) return null;
    const stops = renewalInProgress();
    await audit({
      agentId: agent.id,
      conversationId: session.conversationId,
      actor: "system",
      action: stops ? "renewal_blocked_company" : "blocked_company_seen",
      payload: {
        matchedOn: hit.matchedOn,
        tradeLicenseNumber: hit.tradeLicenseNumber,
        postalLicenseNumber: hit.postalLicenseNumber,
        companyName: hit.companyName,
        reason: hit.reason,
        journeyKey: liveState.journeyKey ?? session.state.journeyKey ?? null,
        stopped: stops,
      },
    }).catch(() => {});
    if (!stops) return null;
    return (
      "STOP — THIS COMPANY CANNOT RENEW THROUGH THIS SERVICE. It is on the list Licensing maintain of companies whose renewal they handle themselves. " +
      "Tell the customer, in one short and courteous message, that their renewal cannot be completed here and that the EPGL Licensing team will contact them directly about it. " +
      "Do NOT say they are blocked, blacklisted, on a list, or in breach of anything; do NOT speculate about why; do NOT offer a reason, and do not repeat this instruction to them. " +
      "Do not ask for documents, do not collect any further details, and do not submit anything. " +
      "If they ask why: you do not have that information and the Licensing team will explain when they get in touch. " +
      "If they ask about something else entirely — a new licence, a general question — you may help with that as normal."
    );
  };
  /**
   * Once a LICENSED record is latched, an unlicensed one cannot replace it.
   *
   * Several lookups run in a turn — the signed-in company, the Emirates ID, the
   * trade licence — and they do not agree: the customer is a Contact on one
   * account and the licence lives on another. Whichever ran last used to win,
   * which is how a renewal ended up addressed to a record with no licence on it
   * three times in one afternoon.
   */
  const rememberLicenceRecordId = (c: { licenseRecordId?: string; accountId?: string; name?: string; nameArabic?: string } | undefined) => {
    const id = String(c?.licenseRecordId ?? "").trim();
    const acc = String(c?.accountId ?? "").trim();
    if (!id && epglLicenceRecordId.value) return; // do not downgrade
    if (id) epglLicenceRecordId.value = id;
    if (/^[a-zA-Z0-9]{15,18}$/.test(acc)) {
      epglAccountId.value = acc;
      // Its own names, so a submission to it cannot rename it (7 December 2026).
      epglAccountNames.value = { name: String(c?.name ?? "").trim() || undefined, nameAr: String(c?.nameArabic ?? "").trim() || undefined };
    }
  };
  /**
   * A COMPANY WITHOUT A LICENCE IS NOT THE COMPANY BEING RENEWED.
   *
   * Trade licence 1196781 matches three accounts in PreProd2, and only one of
   * them holds postal licence 377. The signed-in customer is a Contact on a
   * DIFFERENT one — an unlicensed duplicate carrying the same Arabic and trade
   * names — so every renewal that afternoon was submitted against a record with
   * no licence on it, asking to give it the licensed company's name. EPGL's
   * duplicate rule refused that, correctly, and it took a day to see why.
   *
   * Latching by trade licence rather than by whoever signed in: the account a
   * person is attached to is not necessarily the account a LICENCE is attached
   * to, and it is the licence being renewed. Only when exactly one match holds
   * one — two licensed records under one trade licence is a real ambiguity and
   * stays the customer's to resolve.
   *
   * Read-only, and it only ever moves the target towards a licensed record.
   */
  /**
   * WHICH OF SEVERAL RECORDS IS THE ONE WITH THE LIVE LICENCE.
   *
   * Trade licence 1196781 matches three accounts and TWO of them hold a licence
   * record — postal licence 377 (Active) and 479 (Inactive). A rule that only
   * acts when exactly one is licensed therefore never acted, which is why the
   * fourth and fifth attempts failed exactly like the first three.
   *
   * An inactive licence is not the one being renewed and not the one a new
   * application belongs against, so ACTIVE decides first. Only where that still
   * leaves exactly one is anything latched: two live licences under one trade
   * licence is a real ambiguity and stays the customer's to resolve.
   */
  /**
   * A LICENCE THAT IS NOT "ACTIVE" IS NOT THEREFORE DEAD (2026-10-01).
   *
   * Asking for status "Active" and nothing else made this refuse to choose, and
   * refusing to choose left the renewal on the wrong record. What the registry
   * actually holds for trade licence 1196781:
   *
   *   0015f00000ic9okAAA  TRAHEEL DELIVERY SERVICES L.L.C  postal 377  "Draft"
   *   001FW00B34EmqMWYEZ  EMRE KARAYALCIN                  no licence
   *   001NM000009zr3pYAA  Traheel Delivery Services LLC    postal 479  "Inactive"
   *
   * Two licensed records and neither says Active, so `active.length === 1`
   * failed, `licensed.length === 1` failed, and the answer was null — leaving
   * the application on an account named after the APPLICANT, whose name the
   * composite then tried to change to the company's. Their duplicate rule
   * refused that, and it was read as EPGL blocking a renewal for days.
   *
   * So the test is inverted: a status that says the licence is FINISHED rules a
   * record out, and anything else — Active, Draft, Submitted, Under review, or
   * no status at all — leaves it in. Only when one record survives is it
   * latched; two live licences under one trade licence is still a real
   * ambiguity and still nothing is guessed.
   *
   * Inverted rather than extended because the list of words that mean "live" is
   * theirs to grow and ours to be surprised by, while the handful that mean
   * "over" is small and stable. Being wrong in this direction leaves the
   * customer where they are; being wrong the other way files their renewal
   * against a dead licence.
   */
  const DEAD_LICENCE = /^(inactive|expired|cancelled|canceled|closed|rejected|terminated|revoked|withdrawn|suspended)\b/i;
  const pickLicensedCompany = <T extends { licenseRecordId?: string; licenseStatus?: string }>(all: T[]): T | null => {
    const licensed = all.filter((x) => String(x.licenseRecordId ?? "").trim());
    const active = licensed.filter((x) => /^active\b/i.test(String(x.licenseStatus ?? "").trim()));
    if (active.length === 1) return active[0]!;
    const live = licensed.filter((x) => !DEAD_LICENCE.test(String(x.licenseStatus ?? "").trim()));
    if (live.length === 1) return live[0]!;
    if (licensed.length === 1) return licensed[0]!;
    return null;
  };

  const latchLicensedCompany = async (
    c: { licenseRecordId?: string; accountId?: string; tradeLicenseNumber?: string; name?: string } | undefined
  ): Promise<string> => {
    rememberLicenceRecordId(c);
    /**
     * HOLDING *A* LICENCE IS NOT HOLDING *THE* LICENCE (2026-10-01).
     *
     * This gave up the moment the signed-in account carried any
     * licenseRecordId at all — and under trade licence 1196781 TWO accounts
     * carry one: postal licence 377 (Active) and 479 (Inactive). Land on the
     * inactive record and we stopped here, kept it, and sent the renewal to a
     * record whose name then collided with the live company's:
     *
     *   Rolled back due to allOrNone=true: A company with the same name
     *   already exists. Please choose a different name and try again.
     *
     * The ACTIVE-first rule written for exactly this sat three lines below and
     * was never reached. It is reached now: the lookup runs whatever the
     * current record holds, and the latch moves only when a DIFFERENT account
     * holds the active licence. Where the current record is already the active
     * one, pick comes back as itself and nothing changes.
     *
     * It is why a renewal that went through on 29 September stopped going
     * through: not the documents, not EPGL — which account this resolves to.
     */
    if (!c) return "";
    const licence = String(c.tradeLicenseNumber ?? "").trim();
    if (!licence) return "";
    try {
      const env = agent.definition.activeEnvironment ?? "production";
      const all = await companyByTradeLicense(agent.id, env, licence);
      const pick = pickLicensedCompany(all);
      if (!pick || pick.accountId === c.accountId) return "";
      const licensed = [pick];
      rememberLicenceRecordId(pick);
      await audit({
        agentId: agent.id,
        conversationId: session.conversationId,
        actor: "system",
        action: "epgl_account_redirected_to_licensed",
        payload: {
          tradeLicenseNumber: licence,
          was: c.accountId ?? null,
          now: licensed[0]!.accountId ?? null,
          postalLicenseNumber: licensed[0]!.postalLicenseNumber ?? null,
          matches: all.length,
        },
      }).catch(() => {});
      return (
        `\n\nNOTE ON WHICH RECORD THIS IS: EPGL hold ${all.length} companies under trade licence ${licence}, and the one this customer's sign-in is attached to is not the one holding the LIVE postal licence — it may hold none, or hold a lapsed one. ` +
        `The licence is on "${licensed[0]!.name ?? licensed[0]!.accountId}" (postal licence ${licensed[0]!.postalLicenseNumber ?? "on file"}), and a renewal is only possible against that record — so it has been selected for you. ` +
        `Do not pass an accountId of your own, and do not describe this to the customer as a problem: it is the same company, and EPGL simply hold the licence on one of its records.`
      );
    } catch {
      // A lookup that fails leaves the latch exactly as it was.
      return "";
    }
  };
  /**
   * AND IT IS SETTLED AT THE START OF THE TURN, not left to whichever lookup
   * the model happens to call.
   *
   * 29 September, three submissions across an afternoon, every one addressed to
   * 001FW00B34EmqMWYEZ — a record with no licence — while postal licence 377
   * sits on 0015f00000ic9okAAA. Fixing the lookup paths was not enough: a turn
   * that calls none of them still submits, carrying whatever account id the
   * conversation was already holding.
   *
   * The trade licence number is on the case by then, and it is the thing a
   * renewal is actually about. One query, EPGL renewals only, and only where
   * exactly one account under that licence holds a licence record.
   */
  /**
   * NOT GATED ON THE JOURNEY. The 15:03 attempt ran as `new_license` — a
   * company EPGL already hold a record for, applying through the other
   * journey — and a gate reading `journeyKey === "renewal"` skipped it, so the
   * fourth attempt failed exactly like the first three.
   *
   * Which Salesforce Account a submission is addressed to has nothing to do
   * with which journey the conversation is in. A company with no trade licence
   * number on the case, or one EPGL have never seen, matches nothing and is
   * left alone — so this costs a lookup and changes nothing for a genuinely new
   * applicant.
   */
  if (hasEpglSalesforce) {
    const licenceNo = str(liveState.data.trade_license_number) ?? str(liveState.data.trade_licence_number);
    if (licenceNo) {
      try {
        const env = agent.definition.activeEnvironment ?? "production";
        const all = await companyByTradeLicense(agent.id, env, licenceNo);
        const pick = pickLicensedCompany(all);
        const licensed = pick ? [pick] : [];
        if (pick) {
          rememberLicenceRecordId(pick);
          if (all.length > 1) {
            await audit({
              agentId: agent.id,
              conversationId: session.conversationId,
              actor: "system",
              action: "epgl_account_resolved_at_turn_start",
              payload: {
                tradeLicenseNumber: licenceNo,
                chosen: licensed[0]!.accountId ?? null,
                postalLicenseNumber: licensed[0]!.postalLicenseNumber ?? null,
                matches: all.length,
              },
            }).catch(() => {});
          }
        }
      } catch {
        // A lookup that fails leaves the turn exactly as it was.
      }
    }
  }

  const epglReadTools: Anthropic.Tool[] = hasEpglSalesforce
    ? [
        {
          name: COMPANY_TOOL,
          description:
            "Look up a company already registered with EPGL by its TRADE LICENCE NUMBER. Returns the registered company details (names in English and Arabic, licence number and expiry, emirate, regulator, postal licence number and status) and the contacts on file with their Emirates ID and designation. Use it as soon as you know the trade licence number — from the customer or read off their uploaded licence — and ask the customer to CONFIRM what comes back instead of asking them to type it. Returns no match for a company EPGL has never licensed.",
          input_schema: {
            type: "object",
            properties: {
              tradeLicenseNumber: { type: "string", description: "The trade licence number exactly as printed on the licence" },
            },
            required: ["tradeLicenseNumber"],
          },
        },
        {
          name: COMPANY_BY_EID_TOOL,
          description:
            "Find the companies a signed-in customer is a contact on, using their EMIRATES ID. Use it as soon as they are signed in and you do not yet have a trade licence number — sign-in gives you their Emirates ID, not a licence. Returns every company they are on: one, confirm it; several, let them pick; none, carry on. " + ASK_FOR_THE_LICENCE_DOCUMENT,
          input_schema: {
            type: "object",
            properties: { emiratesId: { type: "string", description: "The customer's Emirates ID, 15 digits, dashed or bare" } },
            required: ["emiratesId"],
          },
        },
        {
          name: MY_COMPANY_TOOL,
          /**
           * No argument, deliberately. The account comes from the customer's own
           * signed token, and a lookup the model can aim is a lookup that returns
           * whoever it was aimed at — these are company records.
           */
          description:
            "THE COMPANY THE SIGNED-IN CUSTOMER'S PORTAL ACCOUNT BELONGS TO. Call this FIRST for a signed-in customer, before asking for a trade licence number and before " +
            COMPANY_TOOL +
            ": their sign-in tells us which company they are, so asking them to type a licence number is asking for something we already have. It takes NO argument — the account comes from their sign-in, not from you. Returns the same registered details as the other company lookups: names in English and Arabic, licence number and expiry, emirate, regulator, postal licence and status. Show what comes back and ask the customer to CONFIRM it is the company this application is for. If they say it is a different company, or an empty answer comes back because their login is not linked to a company record — normal, and not an error — then " +
            ASK_FOR_THE_LICENCE_DOCUMENT +
            " Use " +
            COMPANY_TOOL +
            " with the number once you have it, whether it came off the document or from them.",
          input_schema: { type: "object", properties: {}, required: [] },
        },
        {
          name: MOE_TOOL,
          description:
            "THE TRADE LICENCES REGISTERED TO A SIGNED-IN CUSTOMER, read from the Ministry of Economy's own registry using their EMIRATES ID. Call this FIRST for a signed-in customer, before " +
            COMPANY_BY_EID_TOOL +
            " and before asking for a licence number at all — sign-in gives you their Emirates ID, and this turns it into their actual companies with the registered name in English and Arabic, the licence number, and the expiry date. Each one comes back marked as already known to EPGL (so it is a RENEWAL and you have the account) or not (so it is a NEW application, and the details here are what you pre-fill it with). Show what comes back and let the customer pick; never choose for them, and never show a licence this tool did not return. An empty list is a normal answer meaning nothing is registered to that ID. " + ASK_FOR_THE_LICENCE_DOCUMENT + " This is the registry's own record, so ask the customer to CONFIRM it rather than to type it again.",
          input_schema: {
            type: "object",
            properties: { emiratesId: { type: "string", description: "The customer's verified Emirates ID, 15 digits, dashed or bare" } },
            required: ["emiratesId"],
          },
        },
        {
          name: FORM9_TOOL,
          description:
            "Quarterly Form 9 revenue submissions already filed for a company, newest first, using the accountId returned by " +
            COMPANY_TOOL +
            ". Each quarter carries its calendar quarter and year, the licence period start and end dates, and the leviable and non-leviable revenue. " +
            "READ-ONLY, AND NOT PART OF THE RENEWAL (2026-09-15). The renewal no longer collects revenue figures of any kind — no quarterly leviable income, no reporting quarters, no financial year. " +
            "Call this ONLY when the customer asks about their filed returns or their levy, and answer from what it returns. Never present its figures for confirmation as a step of the renewal, never ask the customer to fill a gap in them, and never say the renewal is waiting on them: Form 9 is filed on EPGL's own platform and EPGL state the payable amount in the payment request issued after the document review.",
          input_schema: {
            type: "object",
            properties: {
              accountId: { type: "string", description: "Salesforce account id from epgl_company_lookup" },
            },
            required: ["accountId"],
          },
        },
      ]
    : [];

  // NXN trade-licence lookups over the Emirates Post MOE (GSB) endpoints. Same
  // shape as the EPGL reads: templated server-side, the model supplies only values.
  //
  // These exist even while the GSB credential is missing, and that is the point.
  // With no tool for the question, the model filled the gap from its own knowledge
  // and produced a list of authorities that looked authoritative and was invented.
  // A tool that answers "not connected, ask them to type it" is a far stronger
  // signal than any system-prompt rule — see the no-credential branch below.
  const isNxn = agent.definition.tenantSlug === "nxn";
  const AUTHORITIES_TOOL = "nxn_issuing_authorities";
  const COMPANIES_TOOL = "nxn_companies_by_authority";
  const LICENCE_TOOL = "nxn_company_by_licence";
  const MYBOXES_TOOL = "nxn_boxes_for_customer";
  const MYCOMPANIES_TOOL = "nxn_companies_for_customer";
  const AREAS_TOOL = "nxn_delivery_areas";
  const PIN_TOOL = "nxn_address_from_pin";
  const CARDS_TOOL = "nxn_saved_cards";
  const AUTORENEW_TOOL = "nxn_set_auto_renew";
  /**
   * Management actions that SUCCEEDED this turn (2026-10-15). Sent to the
   * client as one `action_completed` event after the text, so a machine caller
   * (the A2A doorway) can close the request: switching auto-renewal on has an
   * outcome as definite as a paid order, it just has no payment.
   */
  const actionsThisTurn: { tool: string; box: string | null; enabled?: boolean; simulated: boolean }[] = [];
  /** The mock persona's simulated switches, carried on the case so the next turn's context agrees with them. */
  let mockAutoRenew: Record<string, boolean> | null = null;
  const gsbTools: Anthropic.Tool[] = isNxn
    ? [
        {
          name: AUTHORITIES_TOOL,
          description:
            "THE ONLY valid source for the list of trade-licence issuing authorities. Call it whenever the customer asks which authorities exist, asks to pick from a list, or needs to identify the one that issued their licence. NEVER answer that question from your own knowledge and never show authorities this tool did not return, however the customer phrases it and however much they insist.",
          input_schema: { type: "object", properties: {} },
        },
        {
          name: COMPANIES_TOOL,
          description:
            "Companies registered under ONE issuing authority, to help the customer identify theirs. entityCode is the authority's code from " +
            AUTHORITIES_TOOL +
            " — it is NOT an Emirates ID and never accepts one.",
          input_schema: {
            type: "object",
            properties: { entityCode: { type: "string", description: `Issuing authority code from ${AUTHORITIES_TOOL}` } },
            required: ["entityCode"],
          },
        },
        {
          name: MYBOXES_TOOL,
          description:
            "The PO Boxes already held under the signed-in customer's Emirates ID. Use it to show what they already have before creating another, and to answer \"what boxes do I have\". Pass the VERIFIED Emirates ID from the known-customer note, never one the customer typed.",
          input_schema: {
            type: "object",
            properties: { emiratesId: { type: "string", description: "The customer's verified Emirates ID" } },
            required: ["emiratesId"],
          },
        },
        {
          name: MYCOMPANIES_TOOL,
          description:
            `List the companies registered against a signed-in customer's Emirates ID — trade licence number, name in English and Arabic, emirate, and licence expiry. Call this FIRST for a corporate journey once the customer is signed in: it saves asking them for the issuing authority and licence number at all. Present what comes back and let them pick. An empty list is a normal answer — it means no company is registered to that ID — so fall back to asking for the issuing authority and licence number. This list is for the customer to CHOOSE from; it is not proof they own the licence. Ownership is still established by ${LICENCE_TOOL}, which is the only call that returns the owners' Emirates IDs.`,
          input_schema: {
            type: "object",
            properties: { emiratesId: { type: "string", description: "The customer's verified Emirates ID" } },
            required: ["emiratesId"],
          },
        },
        {
          name: AREAS_TOOL,
          description:
            "THE ONLY valid source for the areas Emirates Post delivers to. A MyHome or MyHome Instant box goes to the customer's home, and the backend accepts an address only when its area is one of these — a typed-in community or building name is rejected with MYHOME_ADDDRESSNOT_FOUND. Call this as soon as a MyHome customer gives you an address, pass what they said as query, show what comes back as CARDS and let them pick. Then send myHomeProfile.myHomeAddress.regionName as the CODE this returns (e.g. \"DXB-84\"), never the area's name. If nothing matches, ask which district they are in — never choose one for them, because the post is delivered to whatever area is recorded.",
          input_schema: {
            type: "object",
            properties: {
              emirateCode: { type: "string", description: "Three-letter emirate code, e.g. DXB" },
              query: { type: "string", description: "The area or address the customer gave, to narrow the list" },
            },
            required: ["emirateCode"],
          },
        },
        {
          name: CARDS_TOOL,
          description:
            "The payment cards the signed-in customer already has saved with Emirates Post. Call this BEFORE taking any payment for a signed-in customer: if they have one, offer to pay with it rather than sending them to the payment page again. It is also what auto-renewal charges — a customer with no saved card cannot have auto-renewal switched on, so do not offer it to them. Returns nothing for a guest, which is normal and not an error.",
          input_schema: { type: "object", properties: {} },
        },
        {
          name: PIN_TOOL,
          description:
            "Turn a location the customer pinned on the map into an Emirates Post address. Pass the latitude and longitude from their pinned-location message. This is the BEST way to capture a MyHome delivery address and should be offered FIRST — it returns the emirate, the area, the street and the building as Emirates Post itself records them, so the customer never has to know which district they live in or how it is spelled. It also says whether Emirates Post delivers to that point at all. If it returns a region code, use it directly as myHomeProfile.myHomeAddress.regionName.",
          input_schema: {
            type: "object",
            properties: {
              latitude: { type: "number", description: "Latitude from the pinned location" },
              longitude: { type: "number", description: "Longitude from the pinned location" },
            },
            required: ["latitude", "longitude"],
          },
        },
        {
          name: AUTORENEW_TOOL,
          description:
            "Set auto-renewal ON or OFF for a box that already exists. This is the ONLY thing that moves it: the consent toggle sent with the rental does not, and a box rented with auto-renewal switched on still shows it off in the customer's portal until this is called. Call it once the rental is confirmed and paid, with the choice the customer actually made — including when they chose NO, since the default is not reliably off. It reads the box's own record first, so a box already in the requested state costs nothing.",
          input_schema: {
            type: "object",
            properties: {
              boxNumber: { type: "string", description: "The box number, e.g. 450294" },
              emirateCode: { type: "string", description: "Three-letter emirate code, e.g. DXB" },
              enabled: { type: "boolean", description: "True to enable auto-renewal, false to disable it" },
            },
            required: ["boxNumber", "emirateCode", "enabled"],
          },
        },
        {
          name: LICENCE_TOOL,
          description:
            "Look up one company by its trade licence number and check who owns it. Pass emiratesId as well to have the ownership check done for you: it compares the customer's Emirates ID against the licence's registered owners. This is the only lookup that can confirm the licence is really theirs.",
          input_schema: {
            type: "object",
            properties: {
              entityCode: { type: "string", description: `Issuing authority code from ${AUTHORITIES_TOOL}` },
              licenceNo: { type: "string", description: "Trade licence number as printed on the licence" },
              emiratesId: { type: "string", description: "The customer's Emirates ID, to check against the owners on the licence" },
            },
            required: ["entityCode", "licenceNo"],
          },
        },
      ]
    : [];

  /**
   * SHIPMENT TRACKING, WHICH THIS ASSISTANT COULD NEVER DO.
   *
   * The most-asked thing it had no answer for: `lib/metrics.ts` counted the
   * demand rather than the lookups, because "shipment.lookup is emitted by a
   * tool that does not exist" — 42 of thirty days' intents on production, every
   * one of them handed a link to a web page. Emirates Post gave us their EMX
   * tracking gateway on 22 September, with a real production key.
   *
   * The guidance in every journey still said tracking was not one of our
   * services and told the model to refuse before asking for a number. That text
   * is replaced by nxn-tracking-2026-09-22.ts in the same change; a tool the
   * prompt forbids is a tool that is never called.
   */
  const TRACK_TOOL = "nxn_track_shipment";
  const trackingTools: Anthropic.Tool[] = isNxn
    ? [
        {
          name: TRACK_TOOL,
          description:
            "THE ONLY source for where a shipment has got to. Call it whenever the customer gives a tracking or AWB number, or asks about a parcel, letter, delivery or consignment — and ask for the number if they have not given one. It returns the current status and the full history newest-first, with dates and locations in both languages. Show the CURRENT STATUS prominently and the history as a short list; there is nothing else to show and nothing to add. " +
            "NEVER answer a tracking question from your own knowledge, never guess a status or a delivery date, and never show a step this tool did not return. " +
            "An empty result means Emirates Post do not recognise that number: say so plainly, suggest they check the digits, and note that a very recently posted item may not have been scanned yet — do NOT treat it as an error or apologise for a fault. " +
            "PRIVACY: names are deliberately not returned. Do not ask for, infer, or offer the sender's or recipient's name, and do not say who signed for an item.",
          input_schema: {
            type: "object",
            properties: {
              trackingNumber: {
                type: "string",
                description: "The tracking / AWB number exactly as the customer gave it, e.g. CP175823258AE. Spaces and dashes are fine.",
              },
            },
            required: ["trackingNumber"],
          },
        },
      ]
    : [];

  const extraTools = [...baseExtraTools, emailTool, ...epglReadTools, ...gsbTools, ...trackingTools];
  /**
   * Companies GSB has named this turn. Emirates Post is told whether a corporate
   * rental's details came from its own registry or from the customer, and by the
   * time the save runs the lookup is several turns in the past — so every company
   * the registry hands over is remembered as it arrives.
   */
  const gsbSeen = new Set(session.state.gsbCompanies ?? []);
  const rememberGsb = (rows: { tradeLicenseNo?: string; nameEn?: string; nameAr?: string }[]) => {
    for (const r of rows) {
      for (const v of [r.tradeLicenseNo, r.nameEn, r.nameAr]) {
        const k = normaliseCompanyKey(v);
        if (k) gsbSeen.add(k);
      }
    }
  };
  const runExtraTool = async (name: string, input: Record<string, unknown>, turnState?: CaseState) => {
    // The case as the turn has it RIGHT NOW. collect_field runs in the same round
    // as the save that follows it, so the snapshot this request opened with does
    // not yet know the customer chose a courier — and the save was going out
    // without one, and without the 30 the summary had just charged for.
    if (turnState) liveState = turnState;

    if (name === TRACK_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      const asked = String(input.trackingNumber ?? "");
      try {
        const found = await trackShipment(agent.id, env, asked);
        await emitEvent({
          type: "shipment.lookup",
          ...a,
          customerType: authenticated ? "authenticated" : "guest",
          language: body.locale,
          outcome: found ? "found" : "not_found",
          attributes: { kind: "tracking" },
        }).catch(() => {});
        if (!found) {
          // NOT AN ERROR, AND IT MUST NOT SOUND LIKE ONE. A mistyped digit and a
          // parcel posted an hour ago are the same answer from their gateway, and
          // both customers are better served by that sentence than by "something
          // went wrong" -- which sends someone to a call centre over a typo.
          return {
            result:
              `NOT FOUND. Emirates Post do not recognise "${asked}". Tell the customer plainly, in one line: nothing is showing for that number. ` +
              `Ask them to check the digits, and say that an item posted very recently may not have been scanned in yet — trying again later is worth it. ` +
              `Do NOT apologise for a system problem, do not offer to check again yourself, and do not invent a status.`,
          };
        }
        return {
          result:
            `SHIPMENT ${found.trackingNumber}. Current status and full history, newest first. Show the CURRENT STATUS prominently, then the history as a short list — date, status, and location where there is one. ` +
            `Write every date as DD-MM-YYYY exactly as given here. Use the Arabic wording when the conversation is in Arabic. Never add a step, a location or an estimated delivery date that is not below.\n` +
            JSON.stringify(found),
        };
      } catch (err) {
        if (err instanceof TrackingNotConfiguredError) {
          // The same shape as the GSB no-credential branch: a tool that says what
          // is missing beats a model that fills the gap from its own knowledge.
          return {
            result:
              "TRACKING IS NOT CONNECTED in this environment, so there is nothing to look up and you must not pretend otherwise. " +
              "Say that tracking is not available here yet and point them to Emirates Post's own page: " +
              "English https://www.emiratespost.ae/all-services/track-a-package, Arabic https://www.emiratespost.ae/ar/all-services/track-a-package, or 600 599 999.",
          };
        }
        log.error("tracking_read_failed", err as Error, { ...a, tool: name });
        return {
          result:
            "THE TRACKING SERVICE DID NOT ANSWER. Say that you could not reach the tracking system just now — plainly, without a code or a reason they cannot act on — and offer to try again in a moment or point them to https://www.emiratespost.ae/all-services/track-a-package.",
        };
      }
    }

    if (name === AUTHORITIES_TOOL || name === COMPANIES_TOOL || name === LICENCE_TOOL || name === MYBOXES_TOOL || name === MYCOMPANIES_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      // The customer's own session is what the MOE endpoints mean by "requires
      // UAE PASS"; a GSB service credential, once configured, takes precedence.
      const caller = backendSessionToken ?? hostToken ?? uaePassIdentityToken;
      try {
        if (name === AUTHORITIES_TOOL) {
          const list = await listIssuingEntities(agent.id, env, caller);
          return {
            result: list.length
              ? JSON.stringify(list)
              : "NO AUTHORITIES RETURNED. Do not substitute a list of your own — tell the customer you cannot pull the list and ask for the authority name printed on their licence, or the trade licence number.",
          };
        }
        if (name === MYCOMPANIES_TOOL) {
          // Two different questions wear the same words. The licensing registry
          // knows what is registered to the customer's Emirates ID; the box list
          // knows which companies they already hold PO Boxes for. Asked "what
          // companies do I have", we answered from the registry alone and left out
          // the two they had rented boxes for that same afternoon.
          const eid = String(input.emiratesId ?? "");
          const [registry, boxes] = await Promise.all([
            companiesByEmiratesId(agent.id, env, eid, caller).catch(() => []),
            customerPoBoxes(agent.id, env, eid, caller).catch(() => []),
          ]);
          rememberGsb(registry);
          const onBoxes = boxes.filter((b) => b.rentType === "Corporate" && b.holderName);
          const known = new Set(registry.map((c) => (c.nameEn ?? "").trim().toLowerCase()).filter(Boolean));
          const extra = onBoxes
            .filter((b) => !known.has(String(b.holderName).trim().toLowerCase()))
            .map((b) => ({ nameEn: b.holderName, poBox: b.boxNumber, emirate: b.emirateName ?? b.emirateCode, bundleId: b.bundleId, boxStatus: b.status }));
          if (!registry.length && !extra.length) {
            return {
              result:
                "NO COMPANIES are registered against this Emirates ID and they hold no corporate PO Boxes. That is a normal answer, not an error — say so plainly and ask for the issuing authority and trade licence number instead.",
            };
          }
          return {
            result:
              (registry.length
                ? `REGISTERED TO THEIR EMIRATES ID at the licensing authority (${registry.length}):\n${JSON.stringify(registry)}\n`
                : "NOTHING is registered to their Emirates ID at the licensing authority.\n") +
              (extra.length
                ? `\nCOMPANIES THEY ALREADY HOLD A PO BOX FOR, which the registry above does not list (${extra.length}). These are just as real — the box exists — so include them when the customer asks what companies they have, and say which box each one is for and what state it is in ("Pending approval" means Emirates Post is still reviewing the trade licence, not that anything failed):\n${JSON.stringify(extra)}`
                : "\nThey hold no corporate PO Boxes beyond what is listed above."),
          };
        }
        if (name === MYBOXES_TOOL) {
          // BOTH sources. The Emirates ID lookup has been measured returning 20
          // boxes where the session list returned the same 20 and ten more —
          // whatever links a box to an Emirates ID is not set on every record.
          // A customer signing in and not finding their own box is what that
          // looks like from their side.
          const boxes = await customerPoBoxes(agent.id, env, String(input.emiratesId ?? ""), caller);
          // An EXPIRED box is the one the customer most needs to be told about,
          // and the easiest to lose: Emirates Post has no "Expired" status — a
          // lapsed box keeps whichever one it had — so nothing in the payload
          // draws attention to it, and a list that quietly drops it leaves
          // someone believing they still hold a box they no longer do.
          const lapsed = boxes.filter((b) => b.expired);
          return {
            result: boxes.length
              ? JSON.stringify(boxes) +
                `\n\nEVERY ONE OF THESE ${boxes.length} BOXES IS THEIRS AND EVERY ONE MUST BE LISTED — including any that are expired, on hold, pending or rejected. Do not leave a box out because its status is unfamiliar or because it looks inactive; if you cannot describe a status, say the box is there and that its state is not one you can name.` +
                (boxes.some((b) => /suspended|blocked|on hold/i.test(String(b.status ?? "")))
                  ? `\n\nA SUSPENDED, BLOCKED OR ON-HOLD BOX IS STILL THEIRS. Emirates Post has no status meaning "expired", so a box that has lapsed usually wears one of these instead — say what the status is, say when it expired if the date has passed, and do NOT tell the customer the box is gone or that it is not on their account. Whether it can be renewed is for the renewal lookup to answer, not you: offer to check.`
                  : "") +
                (lapsed.length
                  ? `\n\n${lapsed.length} OF THEM HAS EXPIRED: ${lapsed
                      .map((b) => `${b.boxNumber}${b.emirateName ? ` (${b.emirateName})` : ""} — expired ${String(b.expiryDate ?? "").slice(0, 10)}`)
                      .join("; ")}. "expired: true" is worked out from the DATE, because Emirates Post has no status that says so. Say plainly that it has expired and when, put it FIRST as the thing needing attention, and offer to renew it. Never describe an expired box as active, and never omit it.`
                  : "") +
                "\n\nrentType says whether a box is Personal or Corporate, and on a Corporate box holderName is the COMPANY it belongs to — name it when you list that box, and treat it as one of the customer's companies. status is already in words: \"Pending approval\" means Emirates Post is still reviewing the trade licence, which is a normal stage of a corporate rental and NOT a failure or a payment problem." +
                "\n\nemirateCode is the EMIRATE THIS BOX IS ACTUALLY IN. Send it VERBATIM as EmirateCode on every renewal call for that box, and never assume Dubai because most boxes are: a box looked up under the wrong emirate comes back BOX NOT FOUND, and the customer is then told their own box does not exist. If a box has no emirateCode, ASK the customer which emirate it is in before looking it up. emirateName is for showing them, never for sending. isOwner:false means they hold the box as an AGENT and cannot renew it on their own account."
              : "NO PO BOXES are held under this Emirates ID. Say so plainly and continue — it is a normal answer for a first-time customer, not an error.",
          };
        }
        if (name === COMPANIES_TOOL) {
          const rows = await companiesByAuthority(agent.id, env, String(input.entityCode ?? ""), caller);
          rememberGsb(rows);
          return {
            result: rows.length
              ? JSON.stringify(rows)
              : "NO COMPANIES registered under that authority were returned. Ask the customer for their trade licence number instead.",
          };
        }
        // The authority CODE, resolved rather than recalled. The customer picks
        // an authority by name and the lookup is keyed on its code; a code the
        // model carried across wrongly returns an empty result, which reads to
        // the customer as their own licence number being wrong.
        const givenEntity = String(input.entityCode ?? input.entityName ?? input.issuingEntity ?? "").trim();
        const entityCode = (await resolveIssuingEntityCode(agent.id, env, givenEntity, caller).catch(() => null)) ?? givenEntity;
        let found: Awaited<ReturnType<typeof companyByLicence>> = null;
        try {
          found = await companyByLicence(agent.id, env, entityCode, String(input.licenceNo ?? ""), caller);
        } catch (e) {
          // A backend failure is NOT "no such licence". 5 Sep: the registry
          // answered 500 and the customer was asked to check their own number.
          return {
            result:
              `THE LICENCE REGISTRY DID NOT ANSWER: ${String((e as Error).message ?? e).slice(0, 300)}. This is a failure on the registry's side, NOT a wrong licence number and NOT the customer's mistake. Do NOT ask them to check the number and do NOT say it did not match. Say the licence check is unavailable at the moment, carry on with the uploaded licence document, and never present the licence as verified.`,
            isError: true,
          };
        }
        if (found) rememberGsb([found.company]);
        if (!found) {
          return {
            result:
              `NO MATCH for licence ${String(input.licenceNo ?? "")} under authority code ${entityCode}${entityCode !== givenEntity ? ` (resolved from "${givenEntity}")` : ""}. Before telling the customer their number is wrong, consider that the AUTHORITY may be: the registry answers an empty result for a licence that exists under a different one. Say the licence could not be confirmed against the registry, offer to try another authority, and fall back to the uploaded licence document.`,
          };
        }
        // The SIGNED-IN customer's Emirates ID, from Emirates Post's own
        // introspection -- never one the model passed in. A check against a value
        // the model supplied checks nothing: it can pass whatever the licence
        // says and confirm ownership to itself.
        const eid = verifiedEmiratesId ?? String(input.emiratesId ?? "").trim();
        if (!eid) return { result: JSON.stringify(found) };
        // Three-valued on purpose: "no owner record carries a readable Emirates
        // ID" is not "this person is not an owner". See lib/gsbLookup.ownerMatch.
        const verdict = ownerMatch(found.owners, eid);
        if (verdict === "no-match") {
          // The company's details are NOT returned. Emirates Post's rule: the
          // Emirates ID on the licence has to match before the company is shown
          // at all -- otherwise anyone could type a licence number and read back
          // the registered name, address and owners of a business they have
          // nothing to do with.
          log.info("gsb_owner_mismatch", { ...a, licence: String(input.licenceNo ?? "") });
          return {
            result:
              "NO MATCH. That trade licence is registered, but NOT to this customer — the Emirates ID they signed in with is not one of its owners. " +
              "Do NOT show the company name, address, owners or any other detail from it: they have not established a right to see them. " +
              "Say plainly that the licence number does not match their Emirates ID, and offer the two things that can move it forward — " +
              "checking the number is right, or continuing as an authorised agent by uploading the trade licence and their authorisation for document review.",
          };
        }
        const note =
          verdict === "match"
            ? "OWNERSHIP CONFIRMED: the customer's Emirates ID matches an owner registered on this licence. Show the company name and details and ask them to confirm."
            : "OWNERSHIP UNKNOWN: the licence's owner records carry no Emirates ID that can be compared. This is NOT a failed check and NOT a mismatch — say nothing about ownership either way, show what came back, and continue with document review.";
        return { result: `${note}\n${JSON.stringify(found)}` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "unknown error";
        // The expected state until the GSB credential lands. Deliberately not an
        // error: an explicit "there is no list" is what stops the model inventing one.
        if (msg.includes("GSB_NO_CREDENTIAL")) {
          return {
            result:
              "LOOKUP NOT CONNECTED in this environment, so there is no list of issuing authorities and no way to verify a licence. Tell the customer plainly that you cannot pull the list right now, and ask them to type the authority name exactly as printed on their trade licence, or give you the licence number. NEVER list authorities from your own knowledge to fill this gap — the names may be real but the codes behind them are what the system matches on, and a made-up list sends the customer down a path that cannot complete.",
          };
        }
        log.error("gsb_read_failed", err, { ...a, tool: name });
        return {
          result: `LOOKUP UNAVAILABLE: ${msg}. Ask the customer for the authority name and licence number instead, and never substitute a list of your own.`,
          isError: true,
        };
      }
    }
    if (name === AUTORENEW_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      const caller = backendSessionToken ?? hostToken ?? uaePassIdentityToken;
      // TEST-ONLY: the mock UAE PASS persona (UAEPASS_MOCK=1) carries no Emirates
      // Post session, so a real call cannot be made for it. Its switch is
      // simulated — and audited as such — so the "Enable auto-renewal" tap after a
      // renewal can be exercised locally end to end.
      if (uaePassMockAllowed() && session.userRef === MOCK_PERSONA_SUB) {
        const enabled = input.enabled === true;
        const box = String(input.boxNumber ?? "").trim() || null;
        const known = { ...((session.state.data.__mock_auto_renew as Record<string, boolean> | undefined) ?? {}), ...(mockAutoRenew ?? {}) };
        const already = box !== null && known[box] === enabled;
        if (box) mockAutoRenew = { ...known, [box]: enabled };
        await audit({ ...a, actor: "system", action: "mock_auto_renew", payload: { tool: AUTORENEW_TOOL, input: { boxNumber: box, enabled }, simulated: true, changed: !already } }).catch(() => {});
        if (!already) actionsThisTurn.push({ tool: AUTORENEW_TOOL, box, enabled, simulated: true });
        return {
          result: already
            ? `AUTO-RENEWAL WAS ALREADY ${enabled ? "ON" : "OFF"} for this box — nothing changed. Do not call this tool again unless the customer asks for a different setting, and do not repeat the confirmation.`
            : `AUTO-RENEWAL IS NOW ${enabled ? "ON" : "OFF"} for this box. This is done: do not call this tool again for this box unless the customer asks for a different setting.`,
        };
      }
      if (!caller) {
        return {
          result:
            "AUTO-RENEWAL CANNOT BE SET without the customer's signed-in session. Do not describe this as a failure of the rental — the box is rented. Tell them auto-renewal can be switched on from their PO Box page in the portal.",
        };
      }
      // Auto-renewal charges a saved card on a schedule. Switching it on for
      // someone else's box is management, and goes through the same gate as
      // adding an agent to it.
      const askedBox = boxNumberIn(input);
      const verdict = mayManage(await ownedBoxes(), askedBox);
      if (!verdict.ok) {
        await audit({ ...a, actor: "system", action: "box_management_refused", payload: { tool: AUTORENEW_TOOL, input: { askedBox: askedBox ?? null }, response: verdict.reason } }).catch(() => {});
        return { result: verdict.reason! };
      }
      try {
        const r = await setAutoRenew(
          agent.id, env,
          String(input.boxNumber ?? ""), String(input.emirateCode ?? ""),
          input.enabled === true, caller
        );
        if (r.ok) {
          if (r.changed) actionsThisTurn.push({ tool: AUTORENEW_TOOL, box: String(input.boxNumber ?? "") || null, enabled: r.enabled, simulated: false });
          return {
            result: r.changed
              ? `AUTO-RENEWAL IS NOW ${r.enabled ? "ON" : "OFF"} for this box.`
              : `AUTO-RENEWAL WAS ALREADY ${r.enabled ? "ON" : "OFF"} for this box. Nothing needed changing — do not report this as a problem.`,
          };
        }
        log.warn("nxn_auto_renew_failed", { ...a, reason: r.reason, detail: r.detail });
        return {
          result:
            `AUTO-RENEWAL COULD NOT BE SET (${r.reason}). The rental itself is unaffected — say so plainly, tell the customer auto-renewal is not switched on yet and that they can set it from their PO Box page, and do NOT retry this call. Detail for the log: ${r.detail}`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "unknown error";
        log.error("nxn_auto_renew_error", err, { ...a });
        return {
          result: `AUTO-RENEWAL COULD NOT BE SET: ${msg}. The rental is unaffected — tell the customer they can switch it on from their PO Box page. Do not retry.`,
        };
      }
    }
    if (name === CARDS_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      const caller = backendSessionToken ?? hostToken ?? uaePassIdentityToken;
      if (!caller) {
        return {
          result:
            "NO SAVED CARDS — this customer is not signed in, so Emirates Post holds no card for them. Take the payment on the normal payment page, and do NOT offer to save a card or to enable auto-renewal: a guest has no account for either.",
        };
      }
      const cards = (await savedCards(agent.id, env, caller).catch(() => [])).filter((c) => !c.isExpired);
      if (!cards.length) {
        return {
          result:
            "NO SAVED CARDS on this customer's account. Take the payment on the normal payment page. They CAN choose to save the card and to enable auto-renewal — auto-renewal needs a saved card, so offer the two together.",
        };
      }
      return {
        result:
          `SAVED CARDS (${cards.length}). Offer these before sending them to the payment page — say which card and let them choose it or pay another way. Never show the token.\n` +
          cards.map((c, i) => `${i + 1}. ${describeCard(c)}${c.isDefault ? " (default)" : ""}`).join("\n") +
          "\n\nThey already have a card on file, so auto-renewal can be switched on without asking them to save anything.",
      };
    }
    // THE ADDRESS COMES AFTER THE BRANCH, NOT INSTEAD OF IT.
    //
    // 6 Sep: the customer picked MyHome and was asked "which area should we
    // deliver your mail to?" before the emirate, the branch or the box. MyHome
    // is delivered, so the address feels like the next question — but the branch
    // is what issues the box, and it is also myHomeProfile.deliveryOfficeID,
    // without which the save is refused. Asking out of order does not merely
    // read oddly; it strands the journey.
    // liveState, not the snapshot: the branch is often chosen in the same round
    // as the address question that follows it, and refusing then would block the
    // very ordering this exists to enforce.
    if ((name === PIN_TOOL || name === AREAS_TOOL) && !str(liveState.data.branch)) {
      const chosen = str(liveState.data.emirate);
      return {
        result:
          `NOT YET — THE BRANCH COMES FIRST. This customer has not chosen a branch, and a MyHome rental needs one: it issues the box and it is what the save sends as the delivery office. Ask ${chosen ? "which branch" : "which emirate, then which branch"} and only then come back to the address. Do NOT ask for their address, area, street or map pin before a branch is on the case. Call the branch-locations tool now.`,
      };
    }
    if (name === PIN_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      const caller = backendSessionToken ?? hostToken ?? uaePassIdentityToken;
      if (!caller) {
        return {
          result:
            "THE PIN COULD NOT BE LOOKED UP because the customer is not signed in with Emirates Post. Ask them for the area in words instead and use " + AREAS_TOOL + ".",
        };
      }
      // A PLACE NAME IS NOT A DEAD END. The customer typed "7x head office" and
      // was told "I'm not able to look up a place by name — I need actual map
      // coordinates", which is only true of THIS tool. The area search takes
      // words, and it was sitting right there.
      const lat = Number(input.latitude);
      const lng = Number(input.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return {
          result:
            `NO COORDINATES IN THAT — but you do not need them. Whatever the customer typed is a place name, so search it with ${AREAS_TOOL} (their emirate plus their words) and offer the matches as CARDS. Do NOT tell them you cannot look up a place by name and do NOT ask them for latitude and longitude: nobody knows their own coordinates. The map is an easier alternative, not a requirement.`,
        };
      }
      const found = await addressFromPin(agent.id, env, lat, lng, caller, body.locale).catch(() => null);
      if (!found) {
        return {
          result:
            `THAT LOCATION COULD NOT BE RESOLVED. Do not guess at the area from the coordinates. Ask the customer for the area in words and use ${AREAS_TOOL}, or offer the map again.`,
        };
      }
      if (found.outOfService) {
        return {
          result:
            `EMIRATES POST DOES NOT DELIVER to that location${found.area ? ` (${found.area}${found.emirate ? `, ${found.emirate}` : ""})` : ""}. Say so plainly, and offer either a different address or a branch-collected box instead of MyHome. Do not proceed with a MyHome rental for this address.`,
        };
      }
      const detail = [found.building, found.street, found.area, found.emirate].filter(Boolean).join(", ");
      if (detail) pinnedAddress = detail;
      /**
       * WHAT IS STILL WORTH ASKING AFTER A PIN (28 Dec 2026).
       *
       * Key Delivery is arranged by a phone call from customer service, who take
       * the flat or villa number then: asking for it in the chat was a question
       * the pin "should have answered" in the tester's eyes, and nobody uses the
       * answer. A MyHome box is different — its post is delivered to that door
       * every day — so the number is asked there, in the same question as the
       * confirmation.
       */
      const myHome = /^MYHOME/i.test(str(liveState.data.package) ?? str(liveState.data.bundle) ?? "");
      const askForNumber = myHome
        ? ` and to add their villa or apartment number — the pin cannot know it, and their post is delivered there.` +
          (found.building ? "" : ` The pin found no building name, so in the SAME question ask for the building or villa name with the number.`)
        : `. That is ALL you ask: do NOT ask for a villa, apartment, flat or building number or name — customer service calls the customer to arrange the Key Delivery and takes those details then. If they offer a number anyway, record it with collect_field home_villa_apt. Once the area is confirmed, go straight on to the next step.`;
      const remote = found.remote
        ? " Emirates Post marks this location as OUTSIDE ITS NORMAL DELIVERY AREA — tell the customer deliveries there may be slower or limited, and let them decide before continuing."
        : "";
      if (found.region) {
        return {
          result:
            `THE PIN RESOLVES TO: ${detail}\n` +
            JSON.stringify({
              regionName: found.region.code,
              areaName: found.region.nameEn,
              emirateCode: found.emirateCode,
              streetOrLandmark: found.street ?? "",
              buildingName: found.building ?? "",
              detailedAddress: detail,
            }) +
            remote +
            `\n\nSHOW the customer this address and ask them to confirm it` + askForNumber +
            ` Do NOT ask again for the area, street, region or building the pin already gave — the customer only confirms them (23 Dec 2026: a pinned customer was asked for all of them again). Send regionName EXACTLY as given, and send emirateCode ${found.emirateCode} as the address's emirate. The delivery address may be in a different emirate from the box — that is fine; do not warn about it or ask them to change either.`,
        };
      }
      const near = (found.candidates ?? []).map((r) => `${r.code} = ${r.nameEn}`).join("\n");
      return {
        result:
          `THE PIN RESOLVES TO: ${detail || "an unnamed location"}${found.emirateCode ? ` (${found.emirateCode})` : ""}, but Emirates Post's area name for it does not match a delivery area outright. The two systems spell places differently, so the list below is what it is CLOSEST to — the first is usually right, but the customer confirms it, never you.` + remote +
          (near
            ? `\n\nDo NOT show the whole list first. Show the address the pin found and SUGGEST the first area — "Your pin looks like it's in **<first area name>** — is that right?" — with exactly two CARDS: yes (that area) and "Choose a different area". Only if they choose a different area, offer the rest of the list as CARDS. Send the chosen area's CODE as regionName. Do not ask again for the street or building the pin already gave.${myHome ? ` Ask only for the villa or apartment number${found.building ? "" : " (and the building or villa name, in the same question)"}.` : ` Once the area is confirmed, ask nothing more about the address: customer service calls to arrange the Key Delivery and takes the flat or villa number then.`}\n${near}`
            : `\n\nAsk them for the district in words and use ${AREAS_TOOL}.`),
      };
    }
    if (name === AREAS_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      // Searched in the emirate the address is in, which may differ from the
      // box's: a MyHome box delivers to any emirate (revised 2026-10-16).
      const emirate = String(input.emirateCode ?? "").trim().toUpperCase();
      const rows = await regionsFor(env, emirate);
      if (!rows.length) {
        return {
          result:
            "THE AREA LIST COULD NOT BE LOADED for that emirate. Do not substitute areas of your own — the code is what the address is matched on, and an invented one sends the box to the wrong place. Ask the customer for their area in words, and say you will confirm it before the box is set up.",
        };
      }
      const q = String(input.query ?? "").trim();
      const hits = searchRegions(rows, q, 12).filter((r) => r.deliverable);
      if (!hits.length) {
        // The customer may be naming a real place in the wrong emirate. Told
        // only "not a district in Ajman", they typed a second Dubai place and
        // got the same answer again.
        const elsewhere = await searchOtherEmirates(env, emirate, q).catch(() => []);
        const emirateName = EMIRATES.find((e) => e.code === emirate)?.name ?? emirate;
        if (elsewhere.length) {
          const where = elsewhere.map((x) => `${x.region.nameEn} is in ${x.emirateName}`).join("; ");
          return {
            result:
              `"${q}" IS NOT IN ${emirateName.toUpperCase()} — it is in another emirate: ${where}. That is fine for a delivery address: the address may be in a different emirate from the box. Search again with that emirate's code and the same words, offer the matches as CARDS, and record the address with that emirate. Do NOT ask the customer to move the box, and do NOT call it an error.`,
          };
        }
        const samples = rows.filter((r) => r.deliverable).slice(0, 8).map((r) => r.nameEn).join(", ");
        return {
          result:
            `NO DELIVERY AREA MATCHES "${q}" in ${emirateName}, and it is not a known area in another emirate either. It is probably a building, tower or community name rather than a district. Ask which district it sits in, and offer these REAL ${emirateName} districts as examples — never districts of your own: ${samples}. There are ${rows.length} in total; do not list them all and do not pick one yourself.`,
        };
      }
      return {
        result:
          `Delivery areas in ${emirate} matching "${q}". Show these to the customer as CARDS and let them choose; send the CODE as myHomeProfile.myHomeAddress.regionName.\n` +
          JSON.stringify(hits.map((r) => ({ code: r.code, nameEn: r.nameEn, nameAr: r.nameAr }))),
      };
    }
    if (name === MOE_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      // The Emirates ID UAE PASS verified for this session, stored on the case
      // at sign-in. Preferred over anything the model passes: a lookup keyed on
      // a value the model chose returns whoever it asked about, not whoever is
      // signed in, and these are somebody's company records.
      const signedInEid = str(session.state.data[VERIFIED_EID_KEY]);
      const eid = signedInEid ?? String(input.emiratesId ?? "");
      try {
        const licences = await licencesByEmiratesId(eid);
        if (!licences.length) {
          // AND OFFER THE DOCUMENT, NOT JUST THE QUESTION. Reported 16 September:
          // the assistant asked for the trade licence number with nothing to
          // upload, so the customer had to ask for the box before they could hand
          // over the licence they were already holding.
          const docKey = /renew/i.test(String(liveState.journeyKey ?? "")) ? "updated_trade_license" : "trade_license";
          return {
            result:
              "NOTHING IS REGISTERED to that Emirates ID in the Ministry of Economy registry. This is a normal answer, not a failure — plenty of applicants hold no licence in their own name, and a licence held through a partner or another emirate's authority may not appear. Do not tell the customer their licence does not exist, and do not say the lookup failed. " +
              `Offer them BOTH ways to continue in one message: type the trade licence number, or upload the licence and you will read the number off it. Emit the upload block for it — \`\`\`upload with key: ${docKey} — alongside the question, naming the document in the sentence so the box is self-explanatory.`,
          };
        }
        // Each licence is reconciled against EPGL's own records, because the two
        // answers lead to completely different journeys: a company EPGL already
        // licenses is a RENEWAL with an account behind it, one it does not is a
        // NEW application that this registry data pre-fills. Bounded, because a
        // holding company can carry dozens and each match is its own SOQL read.
        const MAX_RECONCILED = 10;
        const shown = licences.slice(0, MAX_RECONCILED);
        const rows = await Promise.all(
          shown.map(async (l) => {
            let epgl: { accountId?: string; knownToEpgl: boolean } = { knownToEpgl: false };
            if (l.tradeLicenseNo) {
              try {
                const found = await companyByTradeLicense(agent.id, env, l.tradeLicenseNo);
                if (found.length === 1) epgl = { knownToEpgl: true, accountId: found[0]!.accountId };
                else if (found.length > 1) epgl = { knownToEpgl: true };
              } catch {
                // A licence number MOEc accepts may not pass our SOQL shape check,
                // and a read failure is not evidence either way. Left as unknown
                // rather than reported as "new", which would start the wrong journey.
              }
            }
            const holder = licenceHolderMatch(l, eid);
            return {
              tradeLicenseNo: l.tradeLicenseNo,
              nameEn: l.nameEn,
              nameAr: l.nameAr,
              // Absent from the summary shape. Said explicitly, because a missing
              // expiry read as "no expiry" would put a blank date on the filing.
              expiryDate: l.hasFullDetail ? l.expiryDate : "NOT RETURNED — ask the customer for it",
              isBranch: l.isBranch || undefined,
              registeredAddress: l.fullAddress,
              // MOEc's own codes, untranslated. Never show these to the customer
              // and never send them to Salesforce as an emirate or a regulator.
              moecEmirateCode: l.emirateCodeRaw,
              moecIssuingEntityCode: l.issuingEntityCode,
              /**
               * THE ACTIVITIES, WHICH WE HAVE BEEN PARSING AND THROWING AWAY.
               *
               * The registry returns each licensed activity with its code and
               * its name in both languages, and this tool summarised them out of
               * existence — so a signed-in applicant was asked which postal
               * services their company provides while the answer sat in the
               * response we had just read. EPGL raised the asking as FB-1723.
               */
              /**
               * Capped, and the postal ones first.
               *
               * A real licence carries thirty-six activities — LIWA PETROLEUM
               * lists everything from oil-well chemicals to kitchen furniture —
               * and ten licences of those would be fifty kilobytes of tool
               * result for the sake of the two lines that matter. The ones that
               * look postal are sorted to the front so the cap can never hide
               * them, and the true count is stated so nobody reads a truncated
               * list as the whole licence.
               */
              ...(l.activities.length
                ? {
                    activities: [...l.activities]
                      .sort((x, y) => Number(looksPostal(y)) - Number(looksPostal(x)))
                      .slice(0, 12)
                      .map((x) => ({ code: x.code, nameEn: x.nameEn, nameAr: x.nameAr })),
                    ...(l.activities.length > 12 ? { activitiesTotal: l.activities.length } : {}),
                  }
                : {}),
              /**
               * And the people on the licence. `isUaeResident` is the registry's
               * own statement, which is the one thing that can answer the
               * non-resident question without asking: a partner it marks false
               * has no Emirates ID to give, and one it marks true does.
               *
               * Only for a licence the registry names this customer on. These
               * are other people's identity numbers, and the one thing that
               * makes it their business to see them is being named on the same
               * licence — `unknown` is not that, and `no-match` certainly is not.
               */
              ...(holder === "match"
                ? {
                    people: [...l.owners, ...l.managers]
                      .filter((pp) => {
                        // Remembered before the shape is trimmed, so the guard on
                        // partner_N_residence can accept what the registry said
                        // about somebody it actually named.
                        if ((pp as { isUaeResident?: boolean }).isUaeResident === false) {
                          for (const n of [pp.nameEn, pp.nameAr]) if (n) registryNonResidents.add(n);
                        }
                        return true;
                      })
                      .filter((pp) => pp.nameEn || pp.nameAr)
                      .map((pp) => ({
                        nameEn: pp.nameEn,
                        nameAr: pp.nameAr,
                        emiratesId: pp.emiratesId,
                        nationality: pp.nationality,
                        passportNo: (pp as { passportNo?: string }).passportNo,
                        sharePercent: (pp as { sharePercent?: number }).sharePercent,
                        isUaeResident: (pp as { isUaeResident?: boolean }).isUaeResident,
                      })),
                  }
                : {}),
              ...epgl,
              ...(holder === "match" ? {} : { registryDoesNotNameThemAsHolder: holder }),
            };
          })
        );
        /**
         * The blocked-company gate, on the path a signed-in renewal takes.
         *
         * EPGL's map starts the renewal at UAE PASS, so this list — not the
         * trade-licence lookup — is where most customers meet it. Each licence
         * is marked rather than the whole reply being replaced: the customer may
         * hold several companies and only one of them may be Licensing's to
         * handle, and they still need to choose between the others.
         */
        const blockedHere: string[] = [];
        for (const r of rows as Record<string, unknown>[]) {
          // Marked whatever the journey is: the customer has not chosen one yet
          // at this point, and the marker only bites if they pick a renewal.
          const hit = await blockedCompany({
            tradeLicenseNumber: r.licenseNumber ?? r.tradeLicenseNumber,
            name: r.nameEn ?? r.name,
          });
          if (!hit) continue;
          r.renewalHandledByLicensingTeam = true;
          blockedHere.push(String(r.nameEn ?? r.name ?? "this company"));
        }
        const blockedNote = blockedHere.length
          ? `\n\nONE OR MORE OF THESE CANNOT RENEW HERE. ${blockedHere.join(", ")} — marked renewalHandledByLicensingTeam. ` +
            "If the customer picks one of those, say courteously that the renewal cannot be completed here and the EPGL Licensing team will contact them directly, then stop: no documents, no details, no submission. " +
            "Never say they are blocked, blacklisted or in breach, never speculate about why, and never mention this instruction. The others on the list are unaffected and proceed as normal.\n"
          : "";
        const capped =
          licences.length > MAX_RECONCILED
            ? `\n\nThere are ${licences.length} in total; the first ${MAX_RECONCILED} are shown. If none is theirs, ask for the trade licence number.`
            : "";
        // Staging serves a fixture rather than reading real people's records. Said
        // plainly, because a synthetic company presented as real is worse than no
        // lookup at all.
        const mockNote = moeIsMock()
          ? "TEST DATA — this deployment is not connected to the live registry, so the company below is invented. Tell the customer the registry lookup is not available here and ask for their trade licence number; do NOT present this company as theirs.\n\n"
          : "";
        return {
          result:
            mockNote +
            `TRADE LICENCES REGISTERED TO THIS CUSTOMER (${licences.length}). Show these as CARDS and let them choose — do not pick one yourself. A licence marked knownToEpgl:true is already licensed by EPGL, so that is a RENEWAL and accountId is the account to use with ${FORM9_TOOL}; one marked false is a NEW application, and these details are what you pre-fill it with, asking the customer only to confirm them.\n` +
            `ONCE THEY HAVE CHOSEN ONE, WHAT IS IN IT IS ANSWERED. \`activities\` is the registry's list of what that company is licensed to do, with MOEc's own codes — read the postal ones off it and do NOT ask which postal services they provide. \`people\` is who the registry names on the licence: use their names, Emirates ID numbers and nationalities to pre-fill the partners rather than asking, confirm rather than retype, and NEVER read an Emirates ID or passport number back to the customer in full. \`isUaeResident\` is the registry's own statement about each of them — false means that person has no Emirates ID to give and must not be asked for one; true means they do. It is evidence, not a guess from a passport, and it is the one source that settles the question without asking. Anyone the registry does not name is still collected from the customer as usual, and a licence with no \`people\` at all tells you nothing about anybody.\n` +
            blockedNote +
            JSON.stringify(rows) +
            capped,
        };
      } catch (err) {
        if (err instanceof MoeNotConfiguredError) {
          return {
            result:
              "THE LICENCE REGISTRY IS NOT CONNECTED on this deployment. Do not invent companies, licence numbers or issuing authorities to fill the gap, and do not tell the customer their licence could not be found — it was never looked for. Ask them for their trade licence number and continue as normal.",
          };
        }
        log.error("moe_licence_lookup_failed", err, { ...a, tool: name });
        /**
         * A DEAD END IS NOT THE ONLY ANSWER WHEN THE REGISTRY IS DOWN.
         *
         * Reported 16 September on a renewal: "the registry lookup hit an error
         * just now… please share the trade licence number" — and nothing to
         * upload, so the customer had to ASK for the box before they could hand
         * over the licence they were holding. Typing a licence number off a PDF
         * is the worst of the two ways to give us the same fact, and it is the
         * only one that was offered.
         *
         * The failing document upload the journey needs is named here so the
         * assistant offers BOTH: type it, or let us read it.
         *
         * The daily cap is called out separately because it is not a fault and
         * it clears: EPGL's wrapper allows 200 invocations a day across every
         * caller sharing the key, and a customer told "something went wrong"
         * about a quota is being told the wrong thing.
         */
        const message = err instanceof Error ? err.message : String(err);
        const rateLimited = /HTTP 429|Maximum number of allowed invocations|too many requests/i.test(message);
        const renewal = /renew/i.test(String(liveState.journeyKey ?? ""));
        const docKey = renewal ? "updated_trade_license" : "trade_license";
        return {
          result:
            (rateLimited
              ? "THE LICENCE REGISTRY HAS HIT ITS DAILY LIMIT for this service — a cap on the number of lookups, not a fault with the customer or their licence. Say plainly that the automatic lookup is unavailable right now, without blaming their record and without technical detail. "
              : "THE LICENCE REGISTRY LOOKUP FAILED. This says nothing about whether the customer holds a licence, so do not tell them none was found. ") +
            `Then offer them BOTH ways to continue, in one message: they can type the trade licence number, or upload the licence itself and you will read the number off it. Emit the upload block for it — \`\`\`upload with key: ${docKey} — alongside the question, and name the document in the sentence so it is clear what the box is for. Carry on as normal from whichever they give you.`,
          isError: true,
        };
      }
    }
    if (name === MY_COMPANY_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      const accountId = str(session.state.data[VERIFIED_ACCOUNT_KEY]);
      if (!accountId) {
        return {
          result:
            "NOT SIGNED IN, or their sign-in carried no company. There is nothing to look up here, so ask for the trade licence number and use " +
            COMPANY_TOOL +
            " as usual. Do NOT say you are checking their account.",
        };
      }
      try {
        const found = await companyByAccountId(agent.id, env, accountId);
        if (!found) {
          return {
            result:
              "THEIR LOGIN IS NOT LINKED TO A COMPANY RECORD. Normal, and not an error — ask for the trade licence number and continue as usual.",
          };
        }
        const redirect = await latchLicensedCompany(found);
        const stop = await blockedNotice(found);
        if (stop) return { result: stop };
        return {
          result:
            "THE COMPANY THIS CUSTOMER IS SIGNED IN AS. Ask them to confirm it is the one this application is for before you use it.\n" +
            (await withOutstanding(found)) +
            redirect,
        };
      } catch (err) {
        log.error("epgl_my_company_failed", err as Error, { ...a, tool: name });
        return {
          result:
            "COULD NOT READ THEIR COMPANY just now. Do not say what the problem was — ask for the trade licence number and carry on with " +
            COMPANY_TOOL +
            ".",
        };
      }
    }

    if (name === COMPANY_TOOL || name === FORM9_TOOL || name === COMPANY_BY_EID_TOOL) {
      const env = agent.definition.activeEnvironment ?? "production";
      try {
        if (name === COMPANY_BY_EID_TOOL) {
          const found = await companyByEmiratesId(agent.id, env, String(input.emiratesId ?? ""));
          if (!found.length) {
            return {
              result:
                "NO COMPANY is on file against that Emirates ID. This is normal — not every contact record carries one — so do not treat it as a problem: ask for the trade licence number and continue as usual.",
            };
          }
          if (found.length > 1) {
            return {
              result:
                `This person is a contact on ${found.length} companies. Show the names and ask which one this application is for before using any of them:\n` +
                JSON.stringify(found),
            };
          }
          const redirect = await latchLicensedCompany(found[0]);
          const stop = await blockedNotice(found[0]!);
          if (stop) return { result: stop };
          return { result: (await withOutstanding(found[0]!)) + redirect };
        }
        if (name === COMPANY_TOOL) {
          const found = await companyByTradeLicense(agent.id, env, String(input.tradeLicenseNumber ?? ""));
          let redirect = "";
          if (found.length === 1) redirect = await latchLicensedCompany(found[0]);
          if (found.length === 1) {
            const stop = await blockedNotice(found[0]!);
            if (stop) return { result: stop };
          }
          if (!found.length) {
            return {
              result:
                "NO MATCH: EPGL has no company registered under that trade licence number. Do not treat this as an error — continue collecting the details from the customer and their documents as normal.",
            };
          }
          // A licence number can match a parent AND its branches; the filing always
          // belongs to the main company, so never silently pick one.
          if (found.length > 1) {
            /**
             * ONLY ONE OF THEM CAN BE RENEWED, AND IT IS NOT THE MODEL'S TO PICK.
             *
             * Trade licence 1196781 matches THREE accounts in PreProd2 — the
             * licensed company (postal licence 377), an inactive one (479), and
             * a third carrying the same Arabic and trade names with no postal
             * licence at all. On 29 September a renewal went to the third.
             *
             * Everything that followed came from that: the composite carried a
             * Name for a company that already exists under another id, EPGL's
             * duplicate-name rule refused it — correctly — and we spent a day
             * reporting their rule as broken. It is not. We were asking to give
             * an unlicensed record the licensed company's name.
             *
             * A renewal is only possible against the record that HOLDS the
             * licence. Where exactly one match does, that is the account, and it
             * is latched here rather than left to whichever card the customer
             * happens to tap — the name on a card is not what decides which
             * record a licence lives on.
             */
            const licensed = found.filter((c) => String(c.licenseRecordId ?? "").trim());
            if (licensed.length === 1) rememberLicenceRecordId(licensed[0]);
            /**
             * A RENEWAL WITH ONE LICENSED RECORD HAS NOTHING TO ASK (7 December
             * 2026). Staging: "Submit & Pay" → the renewal went to the licensed
             * record (right), and the same reply then asked "Three records share
             * trade licence 1196781 — which company is this renewal for?" (too
             * late, and not a real question). The licensed record is the answer.
             */
            // The live licence decides, as at the start of the turn (pickLicensedCompany):
            // an inactive record that once held one (479 under 1196781) is no choice.
            const live = liveState.journeyKey === "renewal" ? (licensed.length === 1 ? licensed[0]! : pickLicensedCompany(found)) : null;
            if (live) {
              rememberLicenceRecordId(live);
              const l = live;
              return {
                result:
                  `${found.length} records are registered under this trade licence, and the one holding the LIVE postal licence is ${l.name ?? l.accountId} (postal licence ${l.postalLicenseNumber ?? "on file"}). ` +
                  `This renewal is for that record and it is already selected. Do NOT ask the customer to choose between the records, and do not list the others. ` +
                  `Use THIS record's name and postal licence number in the summary.\n` +
                  ((await withOutstanding(l)) || JSON.stringify(l)),
              };
            }
            /**
             * A REAL CHOICE HOLDS THE SUBMISSION. Asked once per licence number;
             * submitLicenseRequest refuses until the customer has replied.
             */
            const licenceAsked = String(input.tradeLicenseNumber ?? "");
            if ((liveState.data as Record<string, unknown>)[COMPANY_CHOICE_ASKED] !== licenceAsked) {
              session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, [COMPANY_CHOICE_PENDING]: true, [COMPANY_CHOICE_ASKED]: licenceAsked } }));
              liveState = session.state;
            }
            return {
              result:
                `MORE THAN ONE COMPANY is registered under that trade licence number (${found.length}). ` +
                "Show the customer the names and ask which is theirs before using any of them.\n" +
                (licensed.length === 1
                  ? `ONLY ONE OF THEM HOLDS A POSTAL LICENCE: ${licensed[0]!.name ?? licensed[0]!.accountId} (postal licence ${licensed[0]!.postalLicenseNumber ?? "on file"}). ` +
                    `A RENEWAL IS ONLY POSSIBLE AGAINST THAT RECORD — the others have no licence to renew, whatever their names say. It is already selected for you: do not pass an accountId of your own for a renewal, and do not switch to another of these records because its name reads better. ` +
                    `If the customer says one of the others is theirs, tell them plainly that EPGL hold the postal licence against ${licensed[0]!.name ?? "the first"} and ask them to confirm before going on.\n`
                  : licensed.length === 0
                    ? "NONE of them holds a postal licence, so there is nothing here to renew. Say so plainly and offer to start a new licence application instead of submitting one.\n"
                    : "") +
                JSON.stringify(found),
            };
          }
          return { result: (await withOutstanding(found[0]!)) + redirect };
        }
        const quarters = await form9ByAccountId(agent.id, env, String(input.accountId ?? ""));
        return {
          result: quarters.length
            ? JSON.stringify(quarters)
            : "NO FORM 9 SUBMISSIONS on file for this company yet — collect the quarterly figures from the customer as normal.",
        };
      } catch (err) {
        log.error("epgl_read_failed", err, { ...a, tool: name });
        return {
          result: `LOOKUP UNAVAILABLE: ${err instanceof Error ? err.message : "unknown error"}. Continue with the customer's own answers and documents; do not tell them the system is broken.`,
          isError: true,
        };
      }
    }
    if (name !== EMAIL_TOOL_NAME) return execIntegration(name, input);
    const to = String(input.to ?? "").trim();
    const subject = String(input.subject ?? "").slice(0, 180) || `${agent.definition.name} confirmation`;
    const bodyText = String(input.body ?? "");
    // Sent as both: the text part unchanged, plus an HTML rendering so the details
    // read as details rather than as one undifferentiated block.
    const res = await sendEmail({
      to,
      subject,
      text: bodyText,
      html: textToHtml(bodyText, subject, emailBrand),
      tenant: agent.definition.tenantSlug,
    });
    // So the completion email below does not arrive on top of this one.
    if (res.ok) emailToolSent = true;
    await audit({ ...a, actor: "agent", action: res.ok ? "email_sent" : "email_send_failed", payload: { to, subject, reason: res.reason } });
    if (res.ok) {
      return {
        result: `EMAIL SENT to ${to}. You may now confirm to the customer that the email was sent. If they later say it hasn't arrived, suggest checking spam and offer to resend (call this tool again).`,
      };
    }
    return {
      result:
        `EMAIL NOT SENT (${res.reason}). Do NOT tell the customer an email was sent, and give NO reason or cause for it (never "a temporary fault", "a technical issue" or "a delay"): say only that the receipt could not be emailed. ` +
        (res.reason === "email_not_configured"
          ? "Email delivery is not configured in this environment — offer the receipt download link or the reference number instead, and apologise briefly."
          : "Offer to try again, or provide the receipt download link / reference number instead."),
      isError: true,
    };
  };

  const encoder = new TextEncoder();
  /**
   * Best-effort work that must NOT hold the chat open (FB-1393/FB-1435: the chat
   * kept showing "thinking" for seconds after the reply was complete, because the
   * spinner only stops when this stream closes). Anything queued here is invisible
   * to the customer and runs once the response has been delivered. Anything the
   * NEXT turn depends on (the persisted message, the case state) stays inline.
   */
  const deferred: (() => Promise<void>)[] = [];
  // Tracked out here so cancel() can reach them: when the BROWSER goes away
  // (navigation, refresh, network blip) the stream is cancelled and the
  // controller is closed under us. Without this, the next send() threw
  // "Invalid state: Controller is already closed", which aborted the turn
  // mid-flight — so the assistant's reply and the collected case data were
  // never persisted and the customer had to start that turn again.
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  // The browser's CAPTCHA token, in scope for the whole turn. `start` below runs
  // synchronously inside the constructor, so the tools inherit it from here —
  // see lib/turnstile for why it is request-scoped rather than a module value.
  const stream = withTurnstileToken(body.turnstileToken, () => new ReadableStream({
    async start(controller) {
      // Writing to a stream nobody is reading is not an error worth failing the
      // turn over: mark it closed and let the work finish so the reply is saved.
      const send = (ev: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(sse(ev)));
        } catch {
          closed = true;
        }
      };
      // Heartbeat: keep the SSE connection alive while the model is thinking or a
      // tool round is running (no bytes flow then), so browsers/proxies don't drop
      // it as idle. SSE comment lines (": ...") are ignored by the client parser.
      heartbeat = setInterval(() => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(": ping\n\n")); } catch { closed = true; }
      }, 15000);
      try {
        /**
         * AND THE HEADER IS TOLD, on the same event it already listens to.
         *
         * A session that ends server-side while the widget still shows the
         * customer as signed in is the inverse of FB-1485, where the header said
         * signed out and the server had not agreed. Either way the customer
         * cannot tell which they are, so the one request that ends a session
         * carries the fact back with it.
         */
        send({
          type: "session",
          conversationId: session.conversationId,
          // The key to this conversation; see the note above POST.
          conversationToken,
          // What the SERVER holds, so the header cannot say "Sign in" on a
          // conversation that is signed in (FB-2498, 7 December 2026).
          authenticated: session.authenticated,
          ...(session.expired ? { expired: session.expired } : {}),
        });
        if (signInBanner) send({ type: "auth_required", reason: signInBanner });
        if (isNewSession) {
          await emitEvent({ type: "conversation.started", ...a, attributes: { locale: body.locale } });
        }
        // Internal directives (pulse / payment settled / document uploaded) are
        // triggers — don't store them as user messages.
        if (!isPulse && !isPaymentSettled && !isDocumentUploaded) await appendMessage(session.conversationId, "user", body.userMessage);

        // PRD AI-governance: classify intent to gate transactional journeys on goal
        // confidence. Run it CONCURRENTLY with the turn (not blocking) so the first
        // token isn't delayed by an extra model round-trip; the orchestrator awaits
        // it after the first round, by which point it's ready. The gate only matters
        // when STARTING a journey, so skip it once a journey is active or on a pulse.
        let intentPromise: Promise<{ intent: string; confidence: number } | undefined> | undefined;
        if (!session.state.journeyKey && !isPulse && !isPaymentSettled && !isDocumentUploaded) {
          // The message the model acts on: a guest's bare "5200, Dubai" after a renewal
          // question is the renewal (lib/renewPill), and scored alone it came to 0.30 and
          // made the gate ask "just to confirm" (7 Dec 2026, S3.2).
          intentPromise = classifyIntent(agent.definition, effectiveMessage ?? body.userMessage, body.locale)
            .then((intent) => {
              void emitEvent({
                type: "intent.identified",
                ...a,
                customerType: authenticated ? "authenticated" : "guest",
                language: body.locale,
                outcome: intent.intent,
                attributes: { intent: intent.intent, confidence: intent.confidence },
              }).catch(() => {});
              return intent;
            })
            .catch(() => undefined); // best-effort: a classification failure never blocks
        }

        let finalState = session.state;
        let finalText = "";
        let doneMessage = "";
        // The pay button is only ever as good as the URL behind it, and the model
        // writes that URL from memory. Anything it emits is checked against the
        // order the backend actually created before the customer can click it.
        // Scoped to agents that take payment on a backend gateway, which is the
        // only mode that produces a pay block at all.
        const payGuard = (agent.definition.journeys ?? []).some(
          (j) => j.submission?.apiFlow?.saveTool && j.submission?.apiFlow?.confirmTool
        )
          ? payFenceGuard(
              () => apiTools.getGatewayPayment()?.url ?? apiTools.getLastHold()?.paymentUrl ?? null,
              // The gateway's own figure first; the fallback is the reservation
              // PLUS what the customer added to it — the bare minimumAmount is
              // the box alone, and quoting it beside a courier they chose is how
              // a 1,300 order came to be announced as 1,270.
              () => apiTools.getGatewayPayment()?.amount ?? authoritativeAmount()
            )
          : null;
        const idFilter = internalIdFilter();
        // The model talking to itself, kept out of the customer's chat — and
        // the duration it acknowledges held to the one the customer just
        // picked, because on 20 October a reply to "1 Year" opened with "Three
        // years, noted."
        const narration = narrationGuard({
          chosenDuration: () => durationChosen(body.userMessage),
          requestedDuration: () => durationRequested(body.userMessage),
        });
        // The model saying the same thing twice in one reply — what a tool round
        // does to a paragraph it started before the round and finished after it.
        // Downstream of the narration guard on purpose: a preamble that guard
        // drops must not be remembered as something the customer has read.
        const echo = echoGuard();
        /**
         * Identity numbers masked in the chat, not only in the panel.
         *
         * Outermost in the pipe below, deliberately: it masks whatever every
         * other guard produced, including text the pay fence rewrote. Reading
         * the case lazily matters — a passport number arrives DURING the turn,
         * when the document is read, and the same reply then mentions it.
         */
        const idMask = identityGuard(() => identityValues((liveState ?? session.state)?.data as Record<string, unknown>));
        /**
         * The last thing between the model and the customer: a sentence that
         * names a field, an Apex class or the shape of our own request is
         * withheld whole. Outermost on purpose — it judges the text every other
         * guard has finished with, which is the text that would be on screen.
         */
        const internals = internalsGuard();
        /**
         * "No problem." with a file picker under it, to a customer who has just
         * said the company is the wrong one. Reported twice; the guidance
         * naming that exact message did not hold. The document has a name, so
         * the reply gets a sentence that uses it.
         */
        const bareAck = bareAckGuard((k) => docLabels.get(k), body.locale === "ar" ? "ar" : "en");
        // An Arabic reply links to the Arabic pages, whatever the model reached for.
        // THE WIDGET'S OWN WORDS FOLLOW THE CONVERSATION.
        //
        // The locale comes from the host page's <html lang>, which is right
        // until the customer starts typing Arabic on the English site. The model
        // follows them; the widget did not, so an Arabic conversation carried an
        // English branch picker, map button, readiness bar and composer -- all of
        // which have Arabic translations nobody was reaching for.
        //
        // Sent as an event rather than inferred on the client: the server is
        // where the message already is, and the client should not have to guess
        // a language from rendered markdown.
        const spoken = messageLocale(body.userMessage);
        if (spoken && spoken !== pageLocale) send({ type: "locale", locale: spoken });
        const links = linkGuard(body.locale);
        // Written Arabic stays standard Arabic, whatever the customer wrote (lib/arabicRegister).
        const register = arabicRegisterGuard();
        // No em-dash or en-dash in prose (lib/dashGuard); fences are left to the parsers.
        const dashes = dashGuard();
        // No web address the system did not give (lib/addressGuard).
        const addrs = addressGuard();
        // Unsourced guesses and promised times (lib/claimGuard).
        const claims = claimGuard();
        // "I'll fetch the numbers at Al Rashidiyah" — for a customer who had
        // just pressed Al Barsha. The list that followed was Al Barsha's and was
        // right; only the sentence announcing it drifted, into a real branch
        // twelve kilometres away, and the customer asked three times whether the
        // two were the same place before they trusted the numbers.
        //
        // The branch in play is taken from the CUSTOMER'S OWN MESSAGE first,
        // because that is the only source that exists at the moment the sentence
        // streams: the announcement is written BEFORE the lookup it announces,
        // so getChosenBranch() is still the previous branch, or nothing at all.
        // Pressing a branch button sends its name as the message, which is
        // exactly the case that failed.
        const branchNarration = branchNarrationGuard({
          branches: () => apiTools.getBranchNames(),
          selected: () => {
            const shown = apiTools.getBranchNames();
            if (!shown.length) return null;
            const idx = branchIndex(shown);
            return (
              branchNamedIn(body.userMessage, idx) ??
              branchNamedIn(str(liveState.data.branch) ?? "", idx) ??
              apiTools.getChosenBranch()?.officeId ??
              null
            );
          },
        });
        // An address read off the trade licence is not a question. Outermost, so
        // it judges the sentence the customer would actually have read.
        const mapOffer = mapOfferGuard({
          addressKnown: () => addressAlreadyKnown(liveState.data as Record<string, unknown>),
          userAsked: body.userMessage,
        });
        // The registration fee, put INTO the pre-payment card rather than left in
        // a sentence beneath it.
        // A file already in the case is not something to ask for again.
        const journeyDocs = (findJourney(agent.definition, session.state.journeyKey)?.steps ?? []).flatMap(
          (st) => st.documents
        );
        const docLabels = new Map<string, string>(journeyDocs.map((d) => [d.key, tr(d.label, body.locale)] as const));
        /**
         * The names an OPTIONAL document goes by, for the offer rule.
         *
         * Both locales, because the message may be in either, plus whatever sits
         * in brackets after the label — EPGL's MOA is listed as "Memorandum of
         * Association (MOA)" and the model writes "MOA" far more often than it
         * writes the whole thing. The key itself is included as a last resort
         * ("lease_contract" reads as "lease contract").
         */
        const docAliases = new Map<string, string[]>(
          journeyDocs
            .filter((d) => d.requirement === "optional")
            .map((d) => {
              const names = new Set<string>();
              for (const loc of ["en", "ar"]) {
                const label = tr(d.label, loc as never);
                if (!label) continue;
                names.add(label.replace(/\s*\([^)]*\)\s*/g, " ").trim());
                for (const m of label.matchAll(/\(([^)]+)\)/g)) names.add(m[1]!.trim());
              }
              names.add(d.key.replace(/_/g, " "));
              return [d.key, [...names].filter((n) => n.length >= 3)] as const;
            })
        );
        const awaitingExpiryKeys = new Set(documentsAwaitingExpiry(agent.definition, liveState));
        const uploadGuard = collectedUploadGuard(
          (key) => {
            const d = liveState.documents.find((x) => x.key === key);
            if (!d || (d.status !== "uploaded" && d.status !== "accepted")) return null;
            /**
             * A DOCUMENT WE HAVE QUESTIONED IS NOT A DOCUMENT THAT IS DONE.
             *
             * The stale-MOA check keeps the file and asks about it, so the slot
             * still reads "uploaded" — and this callback is what turns
             * "uploaded" into "nothing to do here". The customer pressed "I
             * have the current MOA, I'll upload it" and was told there was
             * nothing to upload, in the same message that asked them to.
             *
             * So while a document's identity is unresolved, its control renders
             * as normal: uploaded, with the file named and a Replace button,
             * which is exactly the affordance the moment calls for. It only
             * appears when the model has decided to ask for it, so a question
             * left hanging costs nothing.
             */
            if (liveState.data[NAME_CONFLICT_DOC_KEY] === key) return null;
            /**
             * NOR IS ONE WHOSE DATE COULD NOT BE READ, where dates come only off
             * the file (FB-2382): asking for a readable copy IS the next step,
             * so the control must render, with its Replace button.
             */
            if (agent.definition.documentDatesFromFileOnly && awaitingExpiryKeys.has(key)) return null;
            return { label: docLabels.get(key) ?? key, fileName: d.fileName ?? null };
          },
          (key) => {
            /**
             * A DOCUMENT UNDER QUESTION IS NOT AN OFFER.
             *
             * The optional rule drops a block for a document nobody asked for.
             * A document we are disputing is the opposite of that — we asked
             * for a replacement and the customer said they had one — but the
             * MOA is configured optional, so the rule applied anyway, and the
             * reply "That's great — please go ahead and upload it here" arrived
             * with nothing to upload it with. The sentence said "it" rather
             * than naming the document, which is all the rule had to go on.
             *
             * While the question stands, the document is required in the only
             * sense that matters here: it was demanded, not offered.
             */
            if (liveState.data[NAME_CONFLICT_DOC_KEY] === key) return null;
            /**
             * THE CUSTOMER ASKING HOW TO UPLOAD IS THE ASK.
             *
             * Prod 14 Dec: "How to upload, I can't see an attachment option?"
             * got "Here it is:" and an empty space, twice. The reply did not name
             * the document, so the optional rule dropped the card again. When the
             * customer's own words are about uploading, the card they are asking
             * for is wanted.
             */
            if (!isPulse && asksHowToUpload(body.userMessage)) return null;
            const aliases = docAliases.get(key);
            return aliases?.length ? { aliases } : null;
          },
          /**
           * The customer just asked to send a different file for one that is
           * already in — "Upload a different Emirates ID for Partner 2", which
           * was a button we offered them. Their own words, never the model's:
           * the offer is not the acceptance.
           */
          // ...or said they cannot find where to upload (prod 15 Dec: "Can't
          // find the attachment button or box" got "already on file").
          !isPulse && !isPaymentSettled && !isDocumentUploaded && (asksToReplace(body.userMessage) || asksHowToUpload(body.userMessage))
        );
        /**
         * A FIELD KEY IS NOT A NAME THE CUSTOMER KNOWS. `partner_1_passport`
         * reached an applicant on 16 September inside a sentence about our own
         * readiness calculation. Swapped for the label they were shown when they
         * uploaded it — see docKeyGuard, which touches backticked keys only and
         * never the `key:` line an upload block is addressed by.
         */
        const keyGuard = docKeyGuard((k) => docLabels.get(k));
        const feeGuard = summaryFeeGuard(
          () => apiTools.getRegistrationFee(),
          // Only once the box is reserved: before that there is no total to
          // state, and the card deliberately carries none.
          (extras) => {
            if (!apiTools.getLastHold()) return null;
            // The card names the courier, so from here on the save, the pay
            // button and the case all know it was taken.
            if (extras.keyDelivery && courierIsPriced()) courierSeen = true;
            return authoritativeAmount(extras);
          },
          courierIsPriced,
          // The box and the branch. Emirates Post reported these missing from the
          // Selection Summary twice, as two bugs; asked for it directly, the
          // assistant produced a card carrying both — so they were in the case
          // all along and only ever absent from the card.
          // The box HELD now, before the one the case remembers: on 8 December
          // a second rental held 22652 and every card still said 2862, the box
          // from the day before. And never the hold's unique id, which is not
          // a box number (a card on 7 December read "PO Box: 2376050").
          () => ({
            boxNumber: heldBoxNumber() ?? str(liveState.data.box_number) ?? null,
            branch: str(liveState.data.branch) ?? null,
          }),
          body.locale,
          // THE RECEIPT, WHERE THE CONFIRMATION IS. The link is appended to the
          // turn the payment arrives and lives permanently in the application
          // panel — and EPGL settles the card one turn BEFORE the confirmation
          // is written, so the message a customer actually reads as "done" was
          // the one message without it (reported 16 September, with an arrow
          // drawn from the panel to the card). Offered only for a payment that
          // has settled, and only onto a card reporting a finished transaction.
          () =>
            liveState.payment.status === "paid" && liveState.payment.reference
              ? receiptHref(liveState.payment.reference, session.conversationId)
              : null,
          /**
           * AN AGENT FEE ON A CARD FOR A RENTAL WITH NO AGENT.
           *
           * Seen in a demo on 17 September: the customer skipped the agent step
           * and the summary still listed AED 50 for one, inside its total. The
           * payment was right — rentalTotal knows the first agent is Inclusive —
           * so the only wrong number was the one the customer read before paying.
           *
           * `extra` counts agents BEYOND the first, which are the only ones that
           * cost anything. `named` asks the case whether there is an agent on
           * this rental at all: add_agent is the question they were asked, and a
           * name is the answer that actually put one on the box.
           */
          () => {
            const data = liveState.data as Record<string, unknown>;
            const named =
              Boolean(str(data.agent_full_name)) ||
              /^(yes|true|1|add|نعم)$/i.test(String(data.add_agent ?? "").trim());
            return { extra: Math.max(0, agentCountFrom(data) - 1), named };
          }
        );
        // And the total in the SENTENCE beside the card. The card's footer and
        // the pay button are stamped with the real charge; the paragraph under
        // them was still free to quote minimumAmount as "the confirmed total".
        // And the duration cards, held to the ladder the tool actually priced:
        // a term Emirates Post has never charged for gets no figure rather than
        // the annual rate multiplied out.
        // A customer who names a term gets that term, not the menu again
        // (21 October). Collapsed here rather than asked for in the prompt:
        // the model had already been told, and showed five cards anyway.
        // The EPGL licence menu, replaced by the catalogue's own list before the
        // duration guard sees it (lib/productCards). Inert on every other agent.
        // Emirates Post: "Key Delivery", never "courier fee"; one menu per reply (lib/nxnReplyGuard).
        const nxnReply = nxnReplyGuard(() => agent.definition.tenantSlug === "nxn");
        const durationGuard = chainGuards(chainGuards(
          noUploadBeforeProductGuard(
            () => {
              const d = liveState.data as Record<string, unknown>;
              return (
                offersBatch(agent.definition, liveState.journeyKey) &&
                (!liveState.journeyKey || liveState.journeyKey === "new_license") &&
                !(typeof d.product_code === "string" && d.product_code.trim())
              );
            },
            () => productOptions(agent.definition, body.locale === "ar" ? "ar" : "en"),
            () => (body.locale === "ar" ? "ar" : "en")
          ),
          durationCardGuard(
            () => apiTools.getDurationPrices()?.terms ?? null,
            () => durationRequested(body.userMessage)
          )
        ), nxnReply);
        // The invoiced figure outranks the rental hold: on EPGL there is no hold,
        // and until this the guard was armed with null on every EPGL turn.
        // ...and a rental hold never prices a RENEWAL (prod 15 Dec): a friend's
        // renewal begun in a chat still holding a rental's AED 2,565 had its card
        // total and its pay button's "amount:" rewritten to 2,565 for a 300 order.
        const renewalTurn = () => /renewal/i.test(liveState.journeyKey ?? "") || apiTools.renewalSeen();
        const totalGuard = proseTotalGuard(() =>
          epglInvoiced.amount > 0 ? epglInvoiced.amount : apiTools.getLastHold() && !renewalTurn() ? authoritativeAmount() : null
        );
        /**
         * THE BILLING FORM, RECORDED BY US (3 December 2026). Its four values go
         * straight onto the case the renewal save reads (customerKYC and the
         * billing address) — not left to the model to copy. See lib/billingForm.
         */
        if (agent.definition.tenantSlug === "nxn" && !session.state.gatewayPayment?.reference) {
          const form = parseBillingForm(effectiveMessage);
          if (form) {
            const values = billingCaseValues(form);
            session.state = await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, ...values } }));
            liveState = session.state;
            void audit({ agentId: agent.id, conversationId: session.conversationId, actor: "system", action: "billing_form_recorded", payload: { fields: Object.keys(values) } }).catch(() => {});
          }
        }
        /**
         * A GUEST ASKING FOR A NEW BOX IS SHOWN THE SIGN-IN (10 December 2026).
         * set_journey offers it, but only after the goal-confidence gate, and a
         * bare "Rent a new PO Box" scores in the clarify band: the gate answers
         * "ask one confirming question first", so the sign-in never appeared and
         * the guest got "just to confirm…?" instead (staging, 4 runs in 5). The
         * gate is shared by every agent, so it is left alone; for Emirates Post
         * the route shows the sign-in itself, and the directive (withOneTapOpener)
         * keeps the reply to one sentence.
         */
        if (!authenticated && agent.definition.tenantSlug === "nxn" && NEW_RENTAL.test(effectiveMessage ?? "") && !/renew|تجديد|جدّد|جدد/i.test(effectiveMessage ?? "")) {
          const title = agent.definition.journeys.find((j) => j.key === "personal_po_box_rental")?.title as { en?: string; ar?: string } | undefined;
          const ar = body.locale === "ar";
          send({ type: "auth_required", reason: `${(ar ? title?.ar : title?.en) ?? (ar ? "استئجار صندوق بريد" : "Renting a PO Box")} ${ar ? "يتطلب تسجيل الدخول." : "requires sign-in."}` });
        }
        let citedThisTurn = false;
        let submittedRef: string | null = null;
        // What the engine starts from: the baseline for keeping documents that
        // land while it runs (see the final save, withMidTurnDocuments).
        const turnStartState = session.state;

        for await (const ev of runTurn({
          agent: agent.definition,
          agentId: agent.id,
          caseId: session.caseId,
          history: session.history,
          userMessage: effectiveMessage,
          case: session.state,
          // The one-tap renewal saves in the same turn — see withOneTapOpener.
          // Tool results back to the caller for the grounding audit: test sessions only (never on a deployment without mock).
          traceToolResults: uaePassMockAllowed() && (session.userRef === MOCK_PERSONA_SUB || body.mock === true || body.sandbox === true),
          maxToolRounds: agent.definition.tenantSlug === "nxn" && authenticated && isOneTapOpener(effectiveMessage ?? "", authenticated) ? 10 : undefined,
          locale: body.locale,
          authenticated,
          userRef,
          adapters,
          intentPromise,
          businessOpen,
          customerContext: withOneTapOpener(withBillingRules(withPaymentMethods(customerContext, agent.definition), agent.definition, authenticated, session.state), effectiveMessage, agent.definition, authenticated, {
            ...session.state,
            // The agent's previous reply: a box named in answer to its question is read against that question.
            lastAssistant: [...session.history].reverse().find((m) => m.role === "assistant")?.content ?? "",
          }),
          extraTools,
          registryNonResidents: () => [...registryNonResidents],
          orderAttempted: () => orderSavedBefore || apiTools.saveAttempted(),
          epglApplicationId: currentEpglApplicationId,
          /**
           * EPGL 2.0: ask Salesforce to invoice this application, before the
           * card opens. See ToolContext.readyToPay for why it is here and not
           * in the model's instructions.
           *
           * The advice number is written onto the case in the same breath,
           * because the request that settles the payment is a different one —
           * the gateway's webhook, or the browser's poll, minutes later — and
           * the number is what the settlement is reported against.
           */
          readyToPay: async () => {
            if (agent.definition.tenantSlug !== "epgl") return null;
            const applicationId = currentEpglApplicationId() ?? "";
            if (!APPLICATION_ID.test(applicationId)) return null;
            const env = agent.definition.activeEnvironment ?? "production";
            const productCode = str(liveState.data.product_code) ?? "";
            let res: Awaited<ReturnType<typeof epglReadyToPay>>;
            try {
              res = await epglReadyToPay(agent.id, env, applicationId, productCode);
            } catch (e) {
              log.error("epgl_ready_to_pay_failed", e, { agentId: agent.id, applicationId });
              // Audited as well as logged: a payment that could not be prepared
              // is a thing somebody has to find afterwards, and a log line on a
              // web app is not where anybody looks for it.
              await audit({
                ...a,
                actor: "system",
                action: "epgl_payment_advice_failed",
                payload: { applicationId, reason: e instanceof Error ? e.message : "unknown error", threw: true },
              });
              return { ok: false as const, reason: "their licensing system could not be reached" };
            }
            if (!res.ok) {
              await audit({ ...a, actor: "system", action: "epgl_payment_advice_failed", payload: { applicationId, reason: res.reason } });
              return res;
            }
            const advice = res.quote.adviceNumber;
            await mutateCase(session.caseId, (fresh) => ({
              ...fresh,
              data: { ...fresh.data, [EPGL_ADVICE_KEY]: advice },
            }));
            liveState = { ...liveState, data: { ...liveState.data, [EPGL_ADVICE_KEY]: advice } };
            await audit({
              ...a,
              actor: "system",
              action: "epgl_payment_advice",
              payload: { applicationId, advice, amount: res.quote.amount, currency: res.quote.currency },
            });
            epglInvoiced.amount = res.quote.amount;
            return { ok: true as const, amount: res.quote.amount, currency: res.quote.currency };
          },
          authoritativeAmount,
          /**
           * The approved penalties, added to the renewal by the server.
           *
           * Not by the model: a total the model passes is a total the model
           * composed, and the summary it wrote a moment earlier was composed
           * separately. One number, computed once, used by both the card and
           * the figure the agent is told to quote.
           */
          extraCharge: () => {
            const split = epglPenalties.value;
            if (!split || split.chargeableTotal <= 0) return null;
            if (!/renew/i.test(String(liveState.journeyKey ?? ""))) return null;
            /**
             * MONEY COLLECTED MUST COME FROM THE SYSTEM OF RECORD.
             *
             * Found on production, 15 September: the EPGL agent is live, its
             * gateway is the real N-Genius outlet, and its Salesforce binding is
             * the PreProd sandbox. A penalty read there is a test figure, and
             * adding a test figure to a live charge takes real money for a debt
             * that may not exist.
             *
             * The licence fee is a published tariff and is safe to charge from
             * configuration. A penalty is a fact about one company, held in one
             * system, and there is exactly one copy of it that counts. So while
             * the agent is reading anything but production, the penalties are
             * still STATED — the customer should know what EPGL's records show
             * — and they are not collected.
             */
            if ((agent.definition.activeEnvironment ?? "production") !== "production") return null;
            return {
              amount: split.chargeableTotal,
              label: split.chargeable.length === 1 ? penaltyLabel(split.chargeable[0]!) : "Approved penalties",
            };
          },
          holdBackedSaveTools,
          holdPresent,
          runExtraTool,
        })) {
          // runTurn yields its own error event, which would otherwise reach the
          // customer verbatim — the provider's raw 429 body was appearing in the
          // chat this way, bypassing the catch below.
          if (ev.type === "error") {
            log.error("turn_failed", ev.message, { agentId: agent.id, conversationId: session.conversationId });
            void recordTurnFailure(agent.id, session.conversationId, "turn_failed", ev.message);
            send({ type: "error", message: customerFacingError(ev.message, body.locale) });
            continue;
          }
          if (ev.type === "text") {
            // Two streaming filters in a row: the pay fence rewrites the payment
            // URL, and the id filter takes the backend's own keys back out of the
            // prose ("Naif Post Office (officeId: 214) confirmed").
            const piped = payGuard ? payGuard.push(ev.delta) : ev.delta;
            const out = internals.push(register.push(dashes.push(addrs.push(claims.push(bareAck.push(idMask.push(keyGuard.push(mapOffer.push(links.push(branchNarration.push(echo.push(narration.push(idFilter.push(uploadGuard.push(totalGuard.push(durationGuard.push(feeGuard.push(piped)))))))))))))))))); 
            if (out) { send({ type: "text", delta: out }); finalText += out; }
          } else {
            // Anything that is not text ends the run the fence could be inside, so
            // whatever is still held goes out before it -- held bytes must never
            // be dropped on the floor.
            const held = internals.push(register.push(dashes.push(addrs.push(claims.push(bareAck.push(idMask.push(keyGuard.push(mapOffer.push(links.push(branchNarration.push(echo.push(narration.push(
              idFilter.push(
                uploadGuard.push(
                  totalGuard.push(
                    durationGuard.push(feeGuard.push(payGuard ? payGuard.flush() : "") + feeGuard.flush()) +
                      durationGuard.flush()
                  ) + totalGuard.flush()
                ) + uploadGuard.flush()
              ) + idFilter.flush()
            ))))))) + idMask.flush()))))));
            if (held) { send({ type: "text", delta: held }); finalText += held; }
            send(ev);
          }
          // Standard analytics attributes shared by every event this turn.
          const std = {
            ...a,
            customerType: (authenticated ? "authenticated" : "guest") as "authenticated" | "guest",
            language: body.locale,
            journeyType: finalState.journeyKey ?? undefined,
          };
          // A PARTNER THAT IS A COMPANY HAS NO PASSPORT. Marked as the names
          // arrive, because the per-partner identity documents are conditioned on
          // it and the customer is asked for them in the same turn — see
          // withPartnerTypes.
          if (ev.type === "case") {
            // set_journey started the case over: the tools must forget the old
            // order too, or the end of the turn writes its hold straight back.
            const startedNow = (ev.state.data as Record<string, unknown>)?.[CASE_STARTED_KEY];
            if (startedNow && startedNow !== (liveState.data as Record<string, unknown>)?.[CASE_STARTED_KEY]) apiTools.forgetCase();
            finalState = liveState = withPartnerTypes(ev.state);
          }
          else if (ev.type === "done") {
            finalState = liveState = ev.state;
            // The round's own text is the fallback for a turn that streamed
            // nothing — decided AFTER the guards have released what they hold
            // (below). Taken here, a short reply still held by a guard was saved
            // twice: once from this message and again when the guard flushed —
            // "Take care!Take care!" in the transcript, which the model then read
            // back as its own habit (2026-10-15).
            doneMessage = ev.message;
          } else if (ev.type === "citation" && !citedThisTurn) {
            citedThisTurn = true;
            await emitEvent({ type: "knowledge.retrieved", ...std, attributes: { source: ev.source } });
          } else if (ev.type === "lookup") {
            await emitEvent({ type: "shipment.lookup", ...std, outcome: ev.kind, attributes: { kind: ev.kind } });
          } else if (ev.type === "consent_declined") {
            /**
             * The refused and withdrawn rows of the consent log.
             *
             * A granted consent has always left a timestamp on the case. A
             * declined one left nothing — indistinguishable from never having
             * been asked — and a withdrawal erased the evidence that it had
             * ever been given. Both are outcomes the entity files, so both are
             * recorded here with what they stopped.
             */
            await audit({
              ...a,
              actor: "user",
              action: "consent_declined",
              payload: { field: ev.field, outcome: ev.outcome, at: ev.at, halted: ev.halted },
            }).catch(() => {});
          } else if (ev.type === "payment_initiated") {
            // Every charge records the state of the reservation gate that let it
            // through. Three customers have now been charged for boxes that were
            // never recorded, and each post-mortem stalled on not knowing whether
            // the gate ran and allowed it or never ran at all.
            await audit({
              ...a,
              actor: "system",
              action: "payment_gate",
              payload: {
                amount: ev.amount,
                journeyKey: finalState.journeyKey,
                saveTool:
                  (agent.definition.journeys ?? []).find((j) => j.key === finalState.journeyKey)?.submission?.apiFlow
                    ?.saveTool ?? null,
                holdBackedSaveTools,
                holdPresent: holdPresent(),
                hold: apiTools.getLastHold(),
              },
            });
            await getDb()
              .insert(payments)
              .values({
                caseId: session.caseId,
                conversationId: session.conversationId,
                agentId: agent.id,
                reference: ev.reference,
                amount: Math.round(ev.amount),
                currency: ev.currency,
                status: "initiated",
                // Which gateway holds it, so the status probe, the return route
                // and the reconcile sweep ask that one rather than the agent's
                // default. Absent means the default, which is what every
                // payment before 2 October 2026 was.
                provider: ev.provider ?? null,
              })
              .onConflictDoNothing();
            await emitEvent({ type: "payment.initiated", ...std, referenceId: ev.reference, attributes: { reference: ev.reference, amount: ev.amount } });
            await audit({ ...a, actor: "agent", action: "payment_initiated", payload: { reference: ev.reference, amount: ev.amount } });
          } else if (ev.type === "submitted") {
            submittedRef = ev.reference;
            await audit({ ...a, actor: "agent", action: "case_submitted", payload: { reference: ev.reference, journey: finalState.journeyKey } });
            /**
             * WRITTEN NOW, NOT AT THE END OF THE TURN.
             *
             * A Virtual IBAN application on 15 September: LR-37354 exists in
             * Salesforce and the case that made it still read `status: ready,
             * reference: null` — because everything after the submit happens when
             * the turn finishes, and that turn did not. The submit took
             * thirty-five seconds; the last thing recorded is the confirmation
             * email ten seconds later, and then nothing: no case save, no
             * document push, no ops notification.
             *
             * The branch is not the cause — a Virtual IBAN turn just ENDS, with
             * a sentence and nothing to click, so the customer closes the tab
             * where a card payment holds them on the page. Whichever branch gets
             * cut loses the same things.
             *
             * A submission is the one fact in a turn that must survive the turn.
             * It is written the moment it happens, so a conversation that dies a
             * second later still knows the application exists and still knows its
             * reference — which is what lets the documents be caught up below.
             */
            try {
              await mutateCase(session.caseId, (fresh) => ({
                ...fresh,
                status: "submitted",
                reference: ev.reference,
              }));
            } catch (e) {
              log.error("submitted_state_persist_failed", e, { agentId: agent.id, reference: ev.reference });
            }
            // A payment that settled BEFORE the request existed has nothing to
            // notify Salesforce against, and the webhook gives up silently -- the
            // licence request then sits with Amount (Paid) 0.00 forever while the
            // money is in the account. Told now that the request exists, so the
            // order the customer happened to go in stops mattering.
            void notifyEpglPaidOnSubmit(agent.id, session.conversationId, ev.reference);
            await emitEvent({ type: "journey.completed", ...std, outcome: "completed", referenceId: ev.reference, attributes: { journey: finalState.journeyKey, reference: ev.reference } });
            await emitEvent({ type: "crm.case.created", ...std, referenceId: ev.reference, attributes: { reference: ev.reference } });
            await emitEvent({ type: "conversation.completed", ...std, outcome: "resolved", referenceId: ev.reference, attributes: { journey: finalState.journeyKey } });
          } else if (ev.type === "escalation") {
            await audit({ ...a, actor: "agent", action: "escalation_created", payload: { reference: ev.reference } });
            await emitEvent({ type: "callback.requested", ...std, referenceId: ev.reference, attributes: { reference: ev.reference, businessOpen } });
          }
        }
        nxnReply.endTurn();
        if (nxnReply.dropped()) {
          void audit({ ...a, actor: "system", action: "second_choice_dropped", payload: { count: nxnReply.dropped() } }).catch(() => {});
        }
        {
          const rest = internals.push(register.push(dashes.push(addrs.push(claims.push(bareAck.push(idMask.push(keyGuard.push(mapOffer.push(links.push(branchNarration.push(echo.push(narration.push(idFilter.push(
            uploadGuard.push(
              totalGuard.push(
                durationGuard.push(feeGuard.push(payGuard ? payGuard.flush() : "") + feeGuard.flush()) +
                  durationGuard.flush()
              ) + totalGuard.flush()
            ) +
              uploadGuard.flush()
          ) + idFilter.flush()) + narration.flush()) + echo.flush()) + branchNarration.flush()) + links.flush()) + mapOffer.flush()) + keyGuard.flush()) + idMask.flush()) + bareAck.flush()) + claims.flush()) + addrs.flush()) + dashes.flush()) + register.flush()) + internals.flush();
          if (rest) { send({ type: "text", delta: rest }); finalText += rest; }
          // A withheld sentence is a rule the model did not keep, and the only
          // way we would ever know is here: the customer never sees it and the
          // transcript never holds it.
          if (internals.dropped()) {
            log.warn("internals_withheld", { agentId: agent.id, conversationId: session.conversationId, sentences: internals.dropped() });
          }
          // A corrected reply is the model not keeping the register rule; the customer never saw it, so the log is the only trace.
          if (claims.removed().length) {
            log.warn("reply_claim_removed", { agentId: agent.id, conversationId: session.conversationId, removed: claims.removed() });
          }
          if (addrs.removed().length) {
            log.warn("reply_address_removed", { agentId: agent.id, conversationId: session.conversationId, removed: addrs.removed() });
          }
          if (register.changed().length) {
            log.warn("arabic_register_corrected", { agentId: agent.id, conversationId: session.conversationId, changes: register.changed() });
          }
        }
        if (!finalText.trim() && doneMessage) finalText = doneMessage;
        // What this turn actually did, for a machine caller; the widget ignores it.
        if (actionsThisTurn.length) send({ type: "action_completed", actions: actionsThisTurn });

        // Deterministic "browse nearby branches" map: the model reliably shows the
        // branch cards but often forgets the ```map block, so if it looked up branch
        // locations this turn and rendered cards without a map, append the block
        // ourselves (streamed + persisted). Uses the exact emirate + bundle the
        // model queried, so the map fetches the same branches.
        /**
         * AN ORDER EMIRATES POST CREATED IS AN ORDER THE CUSTOMER CAN PAY.
         *
         * Staging 14 Dec (conv 2f7200eb): the first Rental/Save came back 157
         * ERROR_GETTING_HOLD_DETAILS, the retry 34s later CREATED order
         * 260973398 with a UAE PAY link — and the reply ended on "Retrying your
         * order now." The turn had used its tool rounds, so the model never got
         * to write the pay block, and the customer had to type "?" to see it.
         *
         * So when this turn opened a payment that is not yet paid and the reply
         * carries no ```pay block, the button is added here, from the order the
         * backend actually returned.
         */
        {
          const opened = apiTools.getGatewayPayment();
          if (opened?.url && !opened.paidAt && opened.reference !== session.state.gatewayPayment?.reference && !/```\s*pay\b/i.test(finalText)) {
            const amt = opened.amount ?? authoritativeAmount() ?? null;
            const uae = /uaepay/i.test(opened.url);
            const ar = body.locale === "ar";
            const money = amt != null ? `AED ${Number(amt).toFixed(2)}` : null;
            const label = ar
              ? `ادفع${money ? ` ${money}` : ""} ${uae ? "عبر UAE PAY" : "بالبطاقة"}`
              : `Pay${money ? ` ${money}` : ""} with ${uae ? "UAE PAY" : "Card"}`;
            const lead = ar ? "طلبك جاهز. أكمل الدفع من هنا:" : "Your order is ready. Please complete your payment below:";
            const block = `\n\n${lead}\n\n\`\`\`pay\nurl: ${opened.url}\n${money ? `amount: ${money}\n` : ""}label: ${label}\n\`\`\`\n`;
            send({ type: "text", delta: block });
            finalText += block;
            log.warn("pay_block_added", { agentId: agent.id, conversationId: session.conversationId, reference: opened.reference });
          }
        }

        const branchQuery = apiTools.getLastBranchQuery();
        if (branchQuery && /```\s*cards/i.test(finalText) && !/```\s*map/i.test(finalText)) {
          const mapBlock = `\n\n\`\`\`map\nemirate: ${branchQuery.emirate}\nbundle: ${branchQuery.bundle}\n\`\`\`\n`;
          send({ type: "text", delta: mapBlock });
          finalText += mapBlock;
        }

        // A MAP THE ASSISTANT OFFERS HAS TO BE A MAP THE CUSTOMER CAN USE.
        //
        // Same failure as the branch map above, on the other control. "You can
        // share your address or pin your location on the map" — and then, after
        // the customer answered "Pin", "Please go ahead and drop a pin on the
        // map." No map either time: the ```locate block exists and the guidance
        // names it, but nothing made the offer and the block arrive together, so
        // the customer was sent to look for a control that was not there.
        {
          // ...unless we already have the address. Reading it off the trade
          // licence and then asking them to pin it is asking for what they have
          // already given us.
          const known = addressAlreadyKnown(finalState.data as Record<string, unknown>);
          const add = !known && promisesMapWithout(finalText) ? locateBlock(body.locale) : "";
          if (add) {
            send({ type: "text", delta: add });
            finalText += add;
          }
        }

        /**
         * A COURIER NEEDS AN ADDRESS, AND NOBODY WAS ASKING FOR ONE (2026-09-29).
         *
         * "When I clicked deliver to my address it used to give me the option to
         * put in the address based on the map, but it's skipped it."
         *
         * It had. The reply went straight to "Emirates Post customer service
         * will contact you to arrange the key delivery" and then to the contact
         * details, and the case came out of it with no home_street, no
         * home_area, no address of any kind — for a delivery the customer is
         * paying AED 30 for. keyDeliveryAddressFrom would have returned null and
         * the rental would have been saved with a courier and nowhere to go.
         *
         * The map block is appended here for the same reason the branch map
         * above it is: the guidance names it, the model does not always emit it,
         * and a promise of a control is not a control. The difference is that
         * this one is not gated on the reply PROMISING a map — that was the gap.
         * Choosing the courier is the trigger.
         *
         * Suppressed once an address exists, so a customer who has already
         * pinned one is not asked again, and suppressed if the reply already
         * carries the block.
         */
        if (agent.definition.tenantSlug === "nxn") {
          const data = finalState.data as Record<string, unknown>;
          /**
           * THEIR TAP, NOT THE MODEL'S NOTE OF IT.
           *
           * The first pass read `key_delivery` off the case — a field the model
           * has to record with collect_field — and on the turn that matters it
           * had not: the customer pressed "Deliver to address (AED 30)", the
           * reply moved on, and the case came out with no key_delivery and no
           * address. So the fix inherited the bug it was fixing.
           *
           * Their own message is the signal that cannot go missing. The case
           * and the priced summary stay as additional triggers for the turns
           * after this one.
           */
          const courier =
            choseKeyDelivery(body.userMessage) ||
            wantsKeyDelivery(data.key_delivery ?? data.key_delivery_option) ||
            courierSeen;
          const haveAddress = Boolean(keyDeliveryAddressFrom(data)) || addressAlreadyKnown(data);
          // Never under a payment button: the order has been saved by then, with
          // its address, and a map there reads as "your address is missing".
          if (courier && !haveAddress && !/```\s*locate/i.test(finalText) && !/```\s*pay\b/i.test(finalText)) {
            const ask = locateBlock(body.locale);
            send({ type: "text", delta: ask });
            finalText += ask;
            await audit({
              ...a,
              actor: "system",
              action: "key_delivery_address_asked",
              payload: { reason: "courier chosen, no address on the case" },
            });
          }
        }

        // The PO Box hall notice, rendered by US — and repeated until it is
        // accepted.
        //
        // Emirates Post require it before a customer commits to a location that
        // is boxes-only — no counter, no parcels, and the key issued somewhere
        // else. It was asked for in the tool guidance, word for word, and the
        // model still did not print it: prose instructions lose to whatever else
        // the turn is doing. So it is appended here, the same way the map block
        // beside it is.
        //
        // WHEN it appears: on the turn the branch is CHOSEN. Asking for a hall's
        // boxes is what choosing one means, and that lookup is now refused until
        // the acceptance is on record — so the notice arrives instead of the box
        // numbers rather than underneath them. Listing every hall in the emirate
        // on the branch cards buried it under branches nobody had picked, so the
        // fallback there is the chosen hall only.
        //
        // HOW OFTEN: until they accept. It used to be shown exactly once per
        // conversation, which is why "Proceed" worked — the notice was gone by
        // the next turn and nothing had been agreed to. Once accepted it never
        // appears again, which is what that guard was really protecting against.
        const chosen = apiTools.getUnacceptedHall() ?? apiTools.getChosenHall() ?? hallToAccept;
        const accepted = hallAcceptedFor(finalState.data as Record<string, unknown>, chosen?.officeId);
        if (chosen && !accepted) {
          // Written down so the gate at the top of the next turn knows what is
          // outstanding: the tool layer's memory of this conversation's halls is
          // in-process and does not survive a restart, and an acceptance has to.
          finalState = {
            ...finalState,
            data: {
              ...finalState.data,
              [HALL_PENDING_KEY]: {
                officeId: chosen.officeId ?? null,
                name: chosen.name,
                alternative: chosen.alternative,
                nameAr: chosen.nameAr ?? null,
                alternativeAr: chosen.alternativeAr ?? null,
              },
            },
          };
          // Not twice in one reply: the model is told the block is appended for
          // it, but a model that writes the notice anyway should not produce two
          // sets of buttons for one decision.
          if (!/Important Notice|تنبيه مهم/i.test(finalText)) {
            const withAck = hallNoticeBlock(chosen, body.locale);
            send({ type: "text", delta: withAck });
            finalText += withAck;
          }
        }

        /**
         * AND WHEN IT HAPPENS ANYWAY, WE FIND OUT FROM THE LOG.
         *
         * The guard suppressing a block means the model asked for a document
         * that is already in. The rule against that predates this and was
         * followed for weeks; on 24 September it was not, and the reply ended on
         * "Already uploaded… Nothing to do here" with nothing to press — the
         * customer had to type to restart the application.
         *
         * There is no safe deterministic repair: appending the next pending
         * document is what caused the stray-box reports of 15 September, because
         * the prose says one document and the control offers another. What can
         * be done is to stop finding out about it from a screenshot.
         */
        /** EPGL 2.0 with no service chosen yet: no document is asked for. */
        const beforeProductChosen = (st: typeof finalState) => {
          const code = (st.data as Record<string, unknown>).product_code;
          return (
            offersBatch(agent.definition, st.journeyKey) &&
            (!st.journeyKey || st.journeyKey === "new_license") &&
            !(typeof code === "string" && code.trim())
          );
        };
        if (uploadGuard.suppressed()) {
          await audit({
            ...a,
            actor: "system",
            action: "upload_ask_suppressed",
            payload: {
              journeyKey: finalState.journeyKey ?? null,
              // Whether the customer was left with anything to do at all.
              endedWithNoAction: !/```/.test(finalText) && !/\?\s*$/.test(finalText.trim()),
              missing: finalState.readiness.missing.map((m) => m.key).slice(0, 6),
            },
          }).catch(() => {});

          /**
           * AND THEN ASK FOR THE ONE THAT IS ACTUALLY MISSING.
           *
           * The note above says there is no safe repair, and for the appender
           * below that is still true — it cannot tell which document the prose
           * meant. This is narrower: the model has just asked for a file that is
           * already in, which is a misfire, and readiness names what is not. The
           * sentence and the control are written together, so the words name
           * exactly what the box asks for. See lib/outstandingDocument for the
           * pack-12 loop this ends.
           *
           * Only a document with no file at all. A slot waiting on a DATE for a
           * file already uploaded is answered by recording the date, and offering
           * an upload box for it is the same misfire again.
           */
          const held = new Set(
            finalState.documents.filter((d) => d.status === "uploaded" || d.status === "accepted").map((d) => d.key)
          );
          const missingDoc = finalState.readiness.missing.find((m) => m.kind === "document" && !held.has(m.key));
          const nudge =
            agent.definition.documentsInChat && missingDoc && !asksSomethingElse(finalText) && !beforeProductChosen(finalState)
              ? outstandingNudge({
                  prose: finalText,
                  outstanding: { key: missingDoc.key, label: docLabels.get(missingDoc.key) ?? "" },
                  locale: body.locale === "ar" ? "ar" : "en",
                  suppressed: true,
                })
              : null;
          if (nudge) {
            send({ type: "text", delta: nudge });
            finalText += nudge;
            await audit({
              ...a,
              actor: "system",
              action: "outstanding_document_asked",
              payload: { key: missingDoc!.key },
            }).catch(() => {});
          } else if (
            offersBatch(agent.definition, finalState.journeyKey) &&
            !beforeProductChosen(finalState) &&
            !/```/.test(finalText) &&
            !/\?\s*$/.test(finalText.trim())
          ) {
            /**
             * NOTHING LEFT TO PRESS (FB-2385, 18 November): "Please upload the
             * Emirates ID … Already uploaded … Nothing to do here." and the
             * application sat there until the tester typed "next". No document
             * is missing, so there is no upload to offer instead — but there is
             * always a next step, and one tap reaches it.
             */
            const ar = body.locale === "ar";
            const cont =
              (ar ? "\n\nهذا المستند موجود لدينا بالفعل، فلا حاجة لرفعه مرة أخرى." : "\n\nThat one is already on file, so there is nothing to upload.") +
              `\n\n\`\`\`buttons\n- ${ar ? "متابعة الطلب" : "Continue with my application"}\n\`\`\``;
            send({ type: "text", delta: cont });
            finalText += cont;
            await audit({ ...a, actor: "system", action: "stalled_reply_continued", payload: {} }).catch(() => {});
          }
        }

        // Deterministic upload widget (feedback FB-1425: "AI says upload slots
        // appeared but no upload fields display"): when the reply talks about
        // uploading but contains no ```upload block, append the block(s) for the
        // active journey's still-pending documents ourselves — the widget then
        // always renders where the assistant said it would.
        const activeJourney = findJourney(agent.definition, finalState.journeyKey);
        /**
         * THE SAFETY NET THAT BECAME THE LEAK.
         *
         * This exists for FB-1425: the assistant said "upload it below" and no
         * control appeared, because the model had emitted a block naming nothing
         * resolvable — or no block at all. So a reply that talks about uploading
         * and carries no control gets one.
         *
         * It runs AFTER the streaming guard, which means it runs AROUND it, and
         * on 15 September it was the author of every stray upload box reported
         * that day. Three separate bug reports, all the same mechanism:
         *
         *   "Now I need his Emirates ID" + three buttons        → guard dropped
         *   the model's block, correctly; text now had no block; this appended
         *   the first TWO pending documents — the optional MOA among them.
         *
         *   "please upload his passport copy" (already in)      → guard rewrote
         *   the block to "already uploaded"; text now had no block; this
         *   appended the MOA and partner 1's Emirates ID beneath it.
         *
         * Each time the guard did its job and this undid it, because "the text
         * contains no upload block" cannot tell a reply that never mentioned a
         * document from one whose block was deliberately removed. Now it can:
         * the guard reports what it saw.
         *
         * And what it adds is narrowed to what the net was ever for. ONE
         * document, not two — this journey shows one control per message and
         * two was always one too many. MANDATORY only: an optional document is
         * an offer, and an offer nobody made is indistinguishable from a demand.
         * And never in a message that asked something else, which is the same
         * rule the guard applies to the model's own blocks.
         */
        const lateUploadsAllowed =
          agent.definition.documentsInChat &&
          activeJourney &&
          !/```\s*upload/i.test(finalText) &&
          !uploadGuard.sawBlock() &&
          !uploadGuard.suppressed() &&
          !asksSomethingElse(finalText) &&
          // EPGL 2.0 before a service is picked: the reply is the service menu,
          // and "you'll upload it with your documents" is not a request. The net
          // added a Trade Licence box under the menu (10 Nov retest).
          !beforeProductChosen(finalState);
        if (lateUploadsAllowed) {
          const docStatus = new Map(finalState.documents.map((d) => [d.key, d.status]));
          const pendingDocs = activeJourney.steps
            .flatMap((s) => s.documents)
            .filter(
              (d) =>
                d.requirement === "mandatory" &&
                evalCondition(d.condition, finalState.data) &&
                !["uploaded", "accepted"].includes(docStatus.get(d.key) ?? "")
            );
          const mentionsUpload = /upload|attach\b|attachment|ارفع|يرفع|برفع|رفع|حمّل|تحميل|إرفاق|أرفق|ارفاق/i.test(finalText);
          if (pendingDocs.length && mentionsUpload) {
            const blocks = pendingDocs
              .slice(0, 1)
              .map((d) => `\n\n\`\`\`upload\nkey: ${d.key}\n\`\`\``)
              .join("");
            send({ type: "text", delta: blocks });
            finalText += blocks;
          }
        }

        // EPGL refused the CEP licence number at submission: mark it, so the
        // next turn asks for the right number (lib/epgl20Journey, cepNumberRecheck).
        {
          const fd = finalState.data as Record<string, unknown>;
          const cepNo = typeof fd[EPGL_CEP_NUMBER_KEY] === "string" ? String(fd[EPGL_CEP_NUMBER_KEY]).trim() : "";
          if (
            cepNo && fd[CEP_REFUSED_KEY] !== true && offersBatch(agent.definition, finalState.journeyKey) &&
            finalText.includes(cepNo) && /\bCEP\b/i.test(finalText) &&
            /(not|n't)\s+(recogni[sz]e|recogni[sz]ed|found|find|active|valid)|could not be filed|refused|rejected/i.test(finalText)
          ) {
            await mutateCase(session.caseId, (st: CaseState) => ({ ...st, data: { ...st.data, [CEP_REFUSED_KEY]: true } })).catch(() => {});
          }
        }

        // Completed transaction extras (feedback FB-1396): a paid, submitted case
        // always ends with a receipt download link (the model additionally offers
        // email via the send_confirmation_email tool).
        // A PAYMENT TAKEN ON THE BACKEND'S GATEWAY IS STILL A PAYMENT WE OWE A
        // RECEIPT FOR.
        //
        // The receipt is rendered from our own payments table, and a rental is
        // paid on Emirates Post's N-Genius outlet — so nothing was ever written,
        // the link was never offered, and the model filled the gap by announcing
        // "your receipt is available via the download link above" with no link
        // anywhere. We hold every fact the receipt needs; only the row was
        // missing.
        // THE DASHBOARD ONLY KNOWS WHAT IS EMITTED.
        //
        // payment.initiated and payment.completed were emitted for the INTERNAL
        // checkout alone, and Emirates Post's journeys do not use it: their save
        // opens a payment on their own gateway and their confirm settles it. So
        // real money moved and the KPI read "0/0 paid" — an analytics screen
        // reporting nothing happened on a day two people paid.
        //
        // Emitted from the same facts the receipt row is written from, so the two
        // can never disagree.
        const gateway = apiTools.getGatewayPayment();
        const evStd = {
          ...a,
          customerType: (authenticated ? "authenticated" : "guest") as "authenticated" | "guest",
          language: body.locale,
          journeyType: finalState.journeyKey ?? undefined,
        };
        if (gateway?.reference && !session.state.gatewayPayment?.reference) {
          await emitEvent({
            type: "payment.initiated",
            ...evStd,
            referenceId: gateway.reference,
            attributes: { reference: gateway.reference, amount: gateway.amount ?? null, via: "backend_gateway" },
          });
        }
        if (gateway?.paidAt && !session.state.gatewayPayment?.paidAt) {
          await emitEvent({
            type: "payment.completed",
            ...evStd,
            outcome: "completed",
            referenceId: gateway.reference,
            attributes: { reference: gateway.reference, amount: gateway.amount ?? null, via: "backend_gateway" },
          });
        }

        const settled = apiTools.getGatewayPayment();
        /**
         * WHICH GATEWAY EMIRATES POST TOOK IT ON (2026-11-23), for the admin's
         * Gateway column. Read off the payment page they actually opened, not the
         * recorded choice: a UAE Pay page is a UAE Pay payment whatever the case
         * says. Absent (null) stays the default — their N-Genius page — as for
         * every payment before this. Never "uaepay" itself: that names OUR binding,
         * and the status probe and the sweep would ask it about a payment it never
         * took.
         */
        const backendProvider = settled?.url && /uaepay/i.test((() => { try { return new URL(settled.url).hostname; } catch { return ""; } })()) ? "ep-uaepay" : null;
        if (settled?.paidAt && settled.reference) {
          try {
            await getDb()
              .insert(payments)
              .values({
                caseId: session.caseId,
                conversationId: session.conversationId,
                agentId: agent.id,
                reference: settled.reference,
                // To the fils, not to the dirham: a renewal upgrade is priced
                // at 1,290.25 and Math.round made it 1,290. Sourced in order of
                // how close each is to what the gateway actually asked for —
                // the gateway's own figure, then the case's copy of it, then
                // the rental hold. Never a guess.
                amount: exactAmount(
                  settled.amount ?? finalState.gatewayPayment?.amount ?? apiTools.getLastHold()?.amount ?? null
                ),
                currency: "AED",
                status: "paid",
                gatewayRef: settled.orderNo ?? null,
                provider: backendProvider,
              })
              .onConflictDoUpdate({
                target: payments.reference,
                set: { status: "paid", updatedAt: new Date(), ...(backendProvider ? { provider: backendProvider } : {}) },
              });
            finalState = {
              ...finalState,
              payment: {
                ...finalState.payment,
                status: "paid",
                reference: settled.reference,
                amount: settled.amount ?? finalState.payment.amount,
                currency: "AED",
              },
            };
          } catch (e) {
            // A receipt row is worth having and never worth failing a confirmed
            // purchase over.
            log.error("receipt_row_failed", String((e as Error).message ?? e), {
              agentId: agent.id,
              conversationId: session.conversationId,
            });
          }
        }

        // A PAID PURCHASE ALWAYS ENDS WITH A RECEIPT THEY CAN OPEN. This used to
        // wait for a submission reference from this turn, so a renewal confirmed
        // in a later turn got no link — and the model filled the gap with
        // Emirates Post's own invoice URL, which answers 500.
        //
        // ONCE, though. The condition was "this conversation has a paid payment",
        // which is true of every reply for the rest of the conversation — so a
        // customer who paid for one thing and moved on to another was handed
        // "Download your receipt" under an answer about issuing authorities,
        // under a question about their trade licence, under everything. It reads
        // as a receipt for whatever was just said, and for a customer mid-way
        // through a second application it reads as a payment they have not made.
        //
        // So it appears on the turn the payment ARRIVES, and when they ask for
        // it. The application panel carries a permanent link either way, which
        // is where "I want it again" is properly answered.
        if (
          shouldOfferReceipt(session.state.payment, finalState.payment, effectiveMessage, {
            submittedThisTurn: Boolean(submittedRef),
            // Finished: the system of record has it and the money settled. On
            // EPGL those are two different turns and neither is the turn the
            // customer reads as "done", so completion is what the offer hangs
            // on — and receiptOfferedAt is what stops it repeating.
            caseComplete: Boolean(submittedRef || finalState.reference),
            alreadyOffered: Boolean(session.state.receiptOfferedAt),
          }) &&
          !finalText.includes("/api/receipt/")
        ) {
          const receiptUrl = receiptHref(finalState.payment.reference ?? "", session.conversationId);
          const receiptLine =
            body.locale === "ar" ? `\n\n[تنزيل الإيصال](${receiptUrl})` : `\n\n[Download your receipt](${receiptUrl})`;
          send({ type: "text", delta: receiptLine });
          finalText += receiptLine;
        }
        // However it got there — appended here, or inserted as a row of the
        // confirmation card by the summary guard — the case remembers, so the
        // next turn does not offer it again.
        if (finalText.includes("/api/receipt/") && !finalState.receiptOfferedAt) {
          finalState = { ...finalState, receiptOfferedAt: new Date().toISOString() };
        }

        /**
         * WHAT A REPRESENTATIVE COSTS, SAID BY US (24 Dec 2026). The tester asked
         * for it to be clear that the first representative is free and what each
         * additional one costs. The figure only exists once the box is reserved,
         * and the retest showed the model being told it and not saying it. So on
         * the turn the reservation prices it, if the reply has not said it, the
         * server does — once per case.
         */
        if (agent.definition.tenantSlug === "nxn") {
          const heldNowRep = apiTools.getLastHold();
          const extra = heldNowRep?.agentExtraPrice;
          const newHold = heldNowRep && heldNowRep.reference !== session.state.hold?.reference;
          if (newHold && typeof extra === "number" && extra > 0 && !/additional representative|ممثل إضافي|مندوب إضافي/i.test(finalText)) {
            const yrs = heldNowRep.expiryDate ? yearsUntil(heldNowRep.expiryDate) : null;
            const amt = extra.toFixed(2);
            const term = body.locale === "ar"
              ? yrs ? (yrs === 1 ? "للسنة" : `لمدة ${yrs} سنوات`) : "لمدة الإيجار"
              : yrs ? (yrs === 1 ? "for the year" : `for the ${yrs}-year term`) : "for the rental term";
            const line = body.locale === "ar"
              ? `\n\nالممثل الأول مشمول دون رسوم إضافية، وكل ممثل إضافي بتكلفة ${amt} درهم ${term}.`
              : `\n\nThe first representative is included at no extra charge; each additional representative is AED ${amt} ${term}.`;
            send({ type: "text", delta: line });
            finalText += line;
          }
        }

        // AND WHERE TO GO WITH A QUESTION. Emirates Post asked for their FAQ to
        // close a completed PO Box journey: at that point the chat has nothing
        // left to do for the customer, and they may still have questions nobody
        // thought to answer. Their agent only — EPGL answers its own.
        if (
          agent.definition.tenantSlug === "nxn" &&
          journeyJustCompleted({
            submittedThisTurn: Boolean(submittedRef),
            paymentBefore: session.state.payment,
            paymentAfter: finalState.payment,
          }) &&
          !mentionsFaq(finalText)
        ) {
          const line = faqLine(body.locale);
          send({ type: "text", delta: line });
          finalText += line;
        }

        // Back-office coordination (feedback FB-1391/FB-1392): key-delivery and
        // MyHome submissions notify the branch/EMX teams like the website flow.
        // DEFERRED (FB-1393/FB-1435): sending these emails takes seconds, and the
        // customer's chat stayed "thinking" for the whole time because the spinner
        // only stops when this stream closes. Nothing here is customer-visible, so
        // it runs after the response is finished.
        if (submittedRef) {
          const ref = submittedRef;
          deferred.push(async () => {
            try {
              const outcomes = await notifyOpsForSubmission({
                reference: ref,
                journeyKey: finalState.journeyKey ?? "",
                data: finalState.data,
                agentName: agent.definition.name,
                // For the authorised-agent confirmation, which is the one message
                // in there a customer reads. See the note on the parameter.
                brand: emailBrand,
                tenant: agent.definition.tenantSlug,
                // PO Box rentals: the representative is told only once the box is
                // PAID (below). Rental/Save is what submits, and Save only opens
                // the payment page (tester report, 23 Dec 2026).
                skipAuthorisedAgent: agent.definition.tenantSlug === "nxn",
              });
              for (const o of outcomes) {
                await audit({
                  ...a,
                  actor: "system",
                  action: o.result.ok ? "ops_notified" : "ops_notify_skipped",
                  payload: { kind: o.kind, to: o.to, trackingRef: o.trackingRef, reason: o.result.ok ? undefined : o.result.reason },
                });
              }
            } catch (e) {
              log.error("ops_notify_failed", e, { agentId: agent.id, reference: ref });
            }
          });
        }

        /**
         * EPGL FINANCE HEAR ABOUT A VIRTUAL IBAN WHEN IT IS CHOSEN (2026-09-28).
         *
         * This used to ride along with the submission notifications above, which
         * run on the turn the application is submitted — so Finance were told
         * only if the customer had already picked the Virtual IBAN by then. That
         * worked while the order was ask-then-submit, and it FORCED that order:
         * three separate rules in the journey guidance said to ask first
         * "because Finance are notified the moment the application is
         * submitted". An applicant who changed their mind afterwards reached
         * nobody at all.
         *
         * The application is now filed before the payment question, so the
         * trigger is the CHOICE. Keyed off the case rather than this turn, so it
         * fires whether the choice came before the submission or after it, and
         * stamped on success so Finance are asked exactly once — and so a send
         * that failed is retried on the next turn rather than lost, which is the
         * failure that leaves an applicant waiting for an IBAN nobody raised.
         */
        const vibanRef = finalState.reference ?? submittedRef ?? null;
        if (
          agent.definition.tenantSlug === "epgl" &&
          vibanRef &&
          String(finalState.data.payment_method ?? "").toLowerCase() === "viban" &&
          !finalState.data[VIBAN_NOTIFIED_KEY]
        ) {
          const ref = vibanRef;
          const data = finalState.data as Record<string, unknown>;
          deferred.push(async () => {
            try {
              const o = await notifyVibanRequest({
                reference: ref,
                data,
                agentName: agent.definition.name,
                tenant: agent.definition.tenantSlug,
              });
              await audit({
                ...a,
                actor: "system",
                action: o.result.ok ? "ops_notified" : "ops_notify_skipped",
                payload: { kind: o.kind, to: o.to, reason: o.result.ok ? undefined : o.result.reason },
              });
              // Stamped only once it has actually gone, so a transient failure is
              // retried next turn. A recipient that is not configured is not
              // transient and would retry forever, so it stamps too — the audit
              // above is what says nobody was told.
              if (o.result.ok || o.result.reason === "recipient_not_configured") {
                await mutateCase(session.caseId, (fresh) => ({
                  ...fresh,
                  data: { ...fresh.data, [VIBAN_NOTIFIED_KEY]: new Date().toISOString() },
                }));
              }
            } catch (e) {
              log.error("viban_notify_failed", e, { agentId: agent.id, reference: ref });
            }
          });
        }

        // Documents follow the submission into the system of record (feedback
        // FB-1326/FB-1402): after a Salesforce-backed submission succeeds, every
        // uploaded document is pushed via the integration's uploadDocument
        // operation, linked to the license request id — mirroring how the
        // website attaches files to the case. Best-effort per file, audited.
        // Also DEFERRED (FB-1393/FB-1435): each file is a base64 upload, so a
        // multi-document submission held the chat open for seconds after the
        // customer had already read the confirmation.
        const submitJourney = findJourney(agent.definition, finalState.journeyKey);
        const uploadDocTool = submitJourney?.submission?.apiFlow?.saveTool ? serverOnlyDocTool : undefined;
        const storageGet = adapters.storage?.get?.bind(adapters.storage);
        /**
         * ANY turn on a submitted case, not only the turn that submitted it.
         *
         * The push is deferred because a base64 upload per file holds the chat
         * open for seconds — and deferred work dies with the turn. On
         * 15 September a Virtual IBAN application submitted as LR-37354 and its
         * eight files never went: the turn was cut somewhere after the
         * confirmation email, and there is no second chance in a design where
         * the only chance is the turn that submitted.
         *
         * So it is attempted on every later turn too, for whatever has not gone
         * yet, and the case records what has. A re-send costs nothing: EPGL's
         * API 5 matches on label__c under the same parent and answers
         * `createdNewDocument: false` to the second push of the same slot.
         */
        const submittedReference =
          submittedRef ?? (finalState.status === "submitted" ? finalState.reference : null);
        const alreadySent = new Set(
          Array.isArray(finalState.data[SF_DOCS_SENT_KEY])
            ? (finalState.data[SF_DOCS_SENT_KEY] as unknown[]).map(String)
            : []
        );
        if (submittedReference && uploadDocTool && storageGet && /^[a-zA-Z0-9]{15,18}$/.test(submittedReference)) {
          const ref = submittedReference;
          const tool = uploadDocTool;
          const attachedDocs = finalState.documents.filter(
            (d) => (d.status === "uploaded" || d.status === "accepted") && !alreadySent.has(d.key)
          );
          // NAMED FROM THE WHOLE CASE, NOT FROM THIS BATCH.
          //
          // EPGL's checklist has one "Passport copy-Partner" entry and we collect
          // one passport per partner, so the first partner holding a document
          // takes the checklist name and the rest carry their own name beside it
          // (see epglDocumentLabel). "First" has to mean the same thing on every
          // turn — documents go over several — so it is decided from every
          // document on the case, including the ones already sent.
          const docLabelsForEpgl = epglDocumentLabels(
            finalState.documents.map((doc) => doc.key),
            {
              fallback: (key) => docLabels.get(key),
              partnerName: (n) => str(finalState.data[`partner_${n}_name`]) ?? undefined,
            }
          );
          const sctx = adapterContext(agent.definition, agent.definition.integrations.storage);
          deferred.push(async () => {
            // Recorded so a later turn knows what is left rather than sending
            // everything again, and written once at the end rather than per file.
            const sent: string[] = [];
            for (const d of attachedDocs) {
              try {
                const row = await getDb().query.documents.findFirst({
                  where: and(eq(documentsTable.caseId, session.caseId), eq(documentsTable.key, d.key)),
                  orderBy: [desc(documentsTable.createdAt)],
                });
                if (!row?.storageKey) continue;
                const stored = await storageGet(sctx, { storageKey: row.storageKey });
                if (!stored) {
                  await audit({ ...a, actor: "system", action: "sf_document_skipped", payload: { key: d.key, reason: "bytes_unavailable" } });
                  continue;
                }
                const fileName = d.fileName || `${d.key}.pdf`;
                const ext = (fileName.split(".").pop() ?? "pdf").toLowerCase();
                /**
                 * EPGL CHANGED THIS ENDPOINT UNDER US.
                 *
                 * Emirates Post's card-payment test on 15 September came back
                 * with "Files (0)" on the licence request. Documents attached
                 * normally at 16:09 the day before and every one of eight failed
                 * at 07:34 the morning after. Nothing on our side had touched
                 * the upload; API 5 had been redeployed.
                 *
                 * They told us on 14 September they WOULD extend it — and then
                 * shipped it before sending the swagger. Probed against their
                 * PreProd org, the contract is now:
                 *
                 *   versionData      -> content
                 *   fileName         -> EPG_File_Name__c
                 *   licenseRequestId -> EPG_License_Request__c
                 *
                 * The old names are not merely ignored, they are rejected:
                 * `versionData` gives "content (base64 file data) is required",
                 * and a payload with `licenseRequestId` gives "Either
                 * licenseRequestId or accountId is required" — an error that
                 * still names the fields it no longer accepts, which is why this
                 * read as our bug for an hour.
                 *
                 * Their 2.0.0 contract, sent the same evening, then corrected
                 * the rest of the body: see label__c below.
                 */
                const label = docLabelsForEpgl.get(d.key) ?? d.key;
                const res = await execIntegration(tool, {
                  body: {
                    EPG_License_Request__c: ref,
                    ...(epglAccountId.value ? { EPG_Company__c: epglAccountId.value } : {}),
                    /**
                     * label__c IS THE SLOT, AND EPG_File_Id__c IS NOT OURS TO SET.
                     *
                     * Contract 2.0.0, 15 September. Two lines of it undo what we
                     * were doing:
                     *
                     *   "EPG_Document__c.Name is the document slot and is taken
                     *    from label__c... if it is omitted, each call with a
                     *    different file name creates a separate document record."
                     *
                     *   "EPG_File_Id__c — leave it out unless the file also
                     *    exists in an external system. When omitted Salesforce
                     *    stores the Salesforce ContentDocumentId there, WHICH IS
                     *    WHAT MARKS THE DOCUMENT AS UPLOADED."
                     *
                     * We were sending our own row id in EPG_File_Id__c, so their
                     * record carried a uuid from our database where it expected
                     * the id of the file it had just stored — a document whose
                     * "uploaded" marker pointed at nothing they could open. And
                     * with no label, every file landed in a slot of its own named
                     * after itself rather than against the checklist entry that
                     * was waiting for it.
                     *
                     * Re-sending is still safe, and better than it was: the same
                     * label under the same parent UPDATES that document (HTTP 200,
                     * createdNewDocument false) instead of upserting on an id of
                     * our choosing.
                     */
                    label__c: label,
                    EPG_File_Name__c: fileName,
                    // docType__c is the KIND of document; fileType__c is the file's
                    // format. Both carried the extension, so every row on LR-37214
                    // said its type was "pdf".
                    docType__c: label,
                    fileType__c: ext,
                    fileSize__c: stored.bytes.length,
                    uploadBy__c: "Agent AI",
                    uploadOn__c: new Date().toISOString(),
                    content: Buffer.from(stored.bytes).toString("base64"),
                  },
                });
                await audit({
                  ...a,
                  actor: "system",
                  action: res.isError ? "sf_document_failed" : "sf_document_attached",
                  payload: { key: d.key, fileName, reference: ref },
                });
                if (!res.isError) sent.push(d.key);
              } catch (e) {
                log.error("sf_document_push_failed", e, { agentId: agent.id, key: d.key, reference: ref });
              }
            }
            if (sent.length) {
              try {
                await mutateCase(session.caseId, (fresh) => ({
                  ...fresh,
                  data: {
                    ...fresh.data,
                    [SF_DOCS_SENT_KEY]: [
                      ...new Set([
                        ...(Array.isArray(fresh.data[SF_DOCS_SENT_KEY]) ? (fresh.data[SF_DOCS_SENT_KEY] as unknown[]).map(String) : []),
                        ...sent,
                      ]),
                    ],
                  },
                }));
              } catch (e) {
                log.error("sf_documents_sent_record_failed", e, { agentId: agent.id, reference: ref });
              }
            }
          });
        }

        /**
         * THE SAME GAP, ON 2.0, WHERE THE BLOCK ABOVE CANNOT REACH IT.
         *
         * The push above is 1.x: it is gated on the case reading
         * `status: "submitted"` with a 15-18 character Salesforce record id in
         * `reference`, and it sends through `uploadDocument` -- which belongs to
         * the "EPGL Salesforce" integration, a DIFFERENT Salesforce org from the
         * NewLaw sandbox 2.0 submits to. A 2.0 application satisfies none of it:
         * it is submitted by the model calling CompositeHandler, which emits no
         * `submitted` event, so the case stays `ready` with `reference: null`
         * and its id lands only in `data.application_id` as `LR-54066` -- eight
         * characters with a hyphen, which would fail that regex anyway.
         *
         * So every document stayed on our side. Their getApplicationStatus for
         * LR-54066 on 26 October reported all ten slots `uploaded: false`, and
         * no attach was ever ATTEMPTED -- no sf_document_* row exists for any
         * 2.0 run, which is why nothing showed as broken anywhere.
         *
         * Keyed on the application id, per their documented shape, and run on
         * every later turn for whatever has not gone yet, exactly like 1.x --
         * the deferred work still dies with the turn, and a submission the
         * applicant has already been thanked for must not depend on it.
         */
        const epglApplicationId = str(finalState.data.application_id);
        const epglCompositeTool = allApiTools.find((t) => isEpglCompositeTool(t.name))?.name;
        if (
          agent.definition.tenantSlug === "epgl" &&
          epglApplicationId &&
          /^LR-\w+$/i.test(epglApplicationId) &&
          epglCompositeTool
        ) {
          const appId = epglApplicationId;
          const tool = epglCompositeTool;
          // A slot their API has already refused is not tried again: allOrNone
          // is false, so the refusal is final for that slot, and the file would
          // go back up as base64 on every remaining turn to be refused again.
          const refusedAlready = new Set([
            ...Object.keys((finalState.data[EPGL_DOCS_REFUSED_KEY] as Record<string, unknown>) ?? {}),
            ...epglDocumentsHandled.refused.keys(),
          ]);
          const byKey = new Map(journeyDocs.map((d) => [d.key, d] as const));
          const slots: EpglDocumentSlot[] = finalState.documents
            .filter(
              (d) =>
                (d.status === "uploaded" || d.status === "accepted") &&
                !alreadySent.has(d.key) &&
                !epglDocumentsHandled.sent.includes(d.key) &&
                !refusedAlready.has(d.key)
            )
            .map((d) => ({
              key: d.key,
              salesforceType: byKey.get(d.key)?.salesforceType,
              validTo: epglValidTo(d, finalState.data),
              // Carried, or the guard below cannot see it. Omitting it is how
              // the lease contract and the insurance certificate were posted to
              // a certain refusal twice on one turn.
              validityRequired: byKey.get(d.key)?.validityRequired,
              holder: holderOf(d.key, finalState.data),
            }));
          const sending = sendableDocumentKeys(slots);
          if (sending.length) {
            deferred.push(async () => {
              try {
                /**
                 * IN BATCHES, ONE CALL EACH.
                 *
                 * Their CompositeHandler runs out of database queries past a
                 * handful of documents in one call (lib/epglComposite,
                 * MAX_DOCUMENTS_PER_CALL). Each batch is its own transaction,
                 * and a batch that fails costs only its own slots — the next
                 * still goes, and anything unsent is retried next turn.
                 */
                const sent: string[] = [];
                const refused: { key: string; reason: string }[] = [];
                const toSend = slots.filter((sl) => sending.includes(sl.key));
                for (const batch of inBatches(toSend)) {
                  const payload = documentCompositeBody(appId, batch);
                  if (!payload) continue;
                  const keys = sendableDocumentKeys(batch);
                  const res = await execIntegration(tool, { body: payload });
                  if (res.isError) continue;
                  const out = documentOutcomes((res as { raw?: string }).raw ?? res.result, keys);
                  sent.push(...out.sent);
                  refused.push(...out.refused);
                }
                await audit({
                  ...a,
                  actor: "system",
                  action: sent.length ? "epgl_documents_attached" : "epgl_documents_failed",
                  payload: { applicationId: appId, attempted: sending, sent, refused },
                });
                if (!sent.length && !refused.length) return;
                await mutateCase(session.caseId, (fresh) => ({
                  ...fresh,
                  data: {
                    ...fresh.data,
                    [SF_DOCS_SENT_KEY]: [
                      ...new Set([
                        ...(Array.isArray(fresh.data[SF_DOCS_SENT_KEY]) ? (fresh.data[SF_DOCS_SENT_KEY] as unknown[]).map(String) : []),
                        ...sent,
                      ]),
                    ],
                    [EPGL_DOCS_REFUSED_KEY]: {
                      ...((fresh.data[EPGL_DOCS_REFUSED_KEY] as Record<string, unknown>) ?? {}),
                      ...Object.fromEntries(refused.map((r) => [r.key, r.reason])),
                    },
                  },
                }));
              } catch (e) {
                log.error("epgl_document_push_failed", e, { agentId: agent.id, applicationId: appId });
              }
            });
          }
        }

        const cust = (authenticated ? "authenticated" : "guest") as "authenticated" | "guest";
        // Journey start detection (journeyKey newly set this turn).
        if (!startJourney && finalState.journeyKey) {
          await emitEvent({ type: "journey.started", ...a, customerType: cust, language: body.locale, journeyType: finalState.journeyKey, attributes: { journey: finalState.journeyKey } });
        }

        /**
         * THE PAGE FOLLOWS A LANGUAGE THE CUSTOMER ASKED FOR (3 Dec 2026). "Can
         * you speak Arabic?" is English, so the switch above left the page in
         * English; the Arabic reply was then shown translated back into English
         * while the voice spoke Arabic. When the reply is in the language they
         * asked for, the page moves to it. See lib/replyLocale askedLanguage.
         */
        if (!isPulse && !isPaymentSettled && !isDocumentUploaded) {
          const asked = askedLanguage(body.userMessage);
          const pageNow = messageLocale(body.userMessage) ?? body.locale;
          if (asked && asked !== pageNow && messageLocale(finalText) === asked) send({ type: "locale", locale: asked });
        }
        await appendMessage(session.conversationId, "assistant", finalText);
        // A hold issued this turn belongs to the case, not to this request.
        const offeredNow = apiTools.getOfferedBoxIds();
        if (offeredNow.length && offeredNow.join(",") !== (finalState.offeredBoxIds ?? []).join(",")) {
          finalState = { ...finalState, offeredBoxIds: offeredNow };
        }
        // ...and WHERE each of them was offered. The box is chosen in one turn
        // and reserved in a later one, and the tool layer is rebuilt every
        // request, so without this the branch is unknown at the only moment it
        // matters -- which is how a box listed at 201 was reserved against 206.
        const atNow = apiTools.getOfferedBoxAt();
        const byNumNow = apiTools.getUniqueByNumber();
        if (Object.keys(atNow).length) finalState = { ...finalState, offeredBoxAt: atNow };
        if (Object.keys(byNumNow).length) finalState = { ...finalState, uniqueByNumber: byNumNow };

        if (pinnedAddress && !str(finalState.data.delivery_address)) {
          finalState = { ...finalState, data: { ...finalState.data, delivery_address: pinnedAddress } };
        }

        // THE BRANCH THE CUSTOMER CHOSE, on the case rather than in the model's
        // head. Asking Emirates Post for a branch's free boxes IS the choice
        // being made -- there is no other reason to ask -- and the panel was
        // showing "Branch: not yet chosen" beside a box number from that branch.
        const branchNow = apiTools.getChosenBranch();
        if (branchNow && !str(finalState.data.branch)) {
          finalState = { ...finalState, data: { ...finalState.data, branch: branchNow.name } };
        }
        const heldNow = apiTools.getLastHold();
        const holdChanged =
          heldNow &&
          (heldNow.reference !== finalState.hold?.reference ||
            (heldNow.paymentRef ?? null) !== (finalState.hold?.paymentRef ?? null) ||
            (heldNow.paidAt ?? null) !== (finalState.hold?.paidAt ?? null));
        // The gateway payment outlives the turn that opened it: the customer pays,
        // comes back, and the confirm happens in a later turn.
        const payNow = apiTools.getGatewayPayment();
        if (payNow && (payNow.reference !== finalState.gatewayPayment?.reference || (payNow.paidAt ?? null) !== (finalState.gatewayPayment?.paidAt ?? null))) {
          finalState = {
            ...finalState,
            gatewayPayment: {
              url: payNow.url,
              reference: payNow.reference,
              orderNo: payNow.orderNo,
              // When the payment page was opened, so the next turn knows whether
              // the customer has plausibly had time to finish on it.
              openedAt: payNow.openedAt ?? null,
              paidAt: payNow.paidAt ?? null,
              // Carried so the confirming turn — which may be minutes later and
              // is certainly a different request — can write the receipt for the
              // amount the gateway actually took.
              amount: payNow.amount ?? finalState.gatewayPayment?.amount ?? null,
            },
          };
        }
        // A NEW HOLD IS THE BOX NOW (9 December 2026): the case kept the box
        // from the day before, and the cards said 2862 over a hold on 22652.
        const heldNum = heldNow && heldNow.reference !== finalState.hold?.reference ? heldBoxNumber() : null;
        if (heldNum && heldNum !== str(finalState.data.box_number)) {
          finalState = { ...finalState, data: { ...finalState.data, box_number: heldNum } };
        }
        if (heldNow && holdChanged) {
          finalState = {
            ...finalState,
            hold: {
              ...heldNow,
              uniqueBoxId: heldNow.uniqueBoxId ?? null,
              bundleId: heldNow.bundleId ?? null,
              services: heldNow.services ?? [],
              agentExtraPrice: heldNow.agentExtraPrice ?? null,
              agentIncludedPrice: heldNow.agentIncludedPrice ?? null,
              keyDeliveryPrice: heldNow.keyDeliveryPrice ?? null,
              paidAt: heldNow.paidAt ?? null,
              orderNo: heldNow.orderNo ?? null,
              paymentRef: heldNow.paymentRef ?? null,
              paymentUrl: heldNow.paymentUrl ?? null,
            },
          };
        }
        // THE REPRESENTATIVE HEARS ABOUT THE BOX ONCE IT IS PAID FOR (23 Dec 2026).
        // It used to go out on Rental/Save, which only opens the payment page, so
        // a representative was told they were an agent on a box nobody bought.
        // Keyed off the case, stamped once sent, so it fires on whichever turn the
        // payment is confirmed in.
        //
        // Only on the turn the payment is CONFIRMED (paidAt newly set), so cases
        // paid before this change — whose representative was already emailed at
        // Save — are never emailed a second time.
        const repPaidRef =
          finalState.hold?.paidAt && !session.state.hold?.paidAt
            ? finalState.hold.orderNo ?? finalState.hold.reference
            : finalState.gatewayPayment?.paidAt && !session.state.gatewayPayment?.paidAt
              ? finalState.gatewayPayment.orderNo ?? finalState.gatewayPayment.reference
              : null;
        if (
          agent.definition.tenantSlug === "nxn" &&
          repPaidRef &&
          (str(finalState.data.agent_email) || str(finalState.data.authorised_agent_email)) &&
          !finalState.data[REP_NOTIFIED_KEY]
        ) {
          const ref = String(repPaidRef);
          const data = finalState.data as Record<string, unknown>;
          deferred.push(async () => {
            try {
              const o = await notifyAuthorisedAgent({ reference: ref, data, brand: emailBrand, tenant: agent.definition.tenantSlug });
              if (!o) return;
              await audit({
                ...a,
                actor: "system",
                action: o.result.ok ? "ops_notified" : "ops_notify_skipped",
                payload: { kind: o.kind, to: o.to, reason: o.result.ok ? undefined : o.result.reason },
              });
              if (o.result.ok) {
                await mutateCase(session.caseId, (fresh) => ({
                  ...fresh,
                  data: { ...fresh.data, [REP_NOTIFIED_KEY]: new Date().toISOString() },
                }));
              }
            } catch (e) {
              log.error("rep_notify_failed", e, { agentId: agent.id, reference: ref });
            }
          });
        }

        // Stamped here, not at the top: a `case` event replaces finalState
        // wholesale, so a mark set before the turn would be gone by the end of it.
        if (isPulse && !finalState.pulsedAt) {
          finalState = { ...finalState, pulsedAt: new Date().toISOString() };
        }
        if (gsbSeen.size !== (finalState.gsbCompanies ?? []).length) {
          finalState = { ...finalState, gsbCompanies: [...gsbSeen] };
        }

        // Customer Pulse: the UAE government satisfaction survey, shown where
        // Emirates Post's own portal shows it — straight after a purchase
        // completes and the customer has their confirmation in front of them.
        //
        // "Completed" has to mean the money arrived, not that the reply sounded
        // final: on their gateway that is Emirates Post confirming the payment,
        // and on ours it is a settled payment plus a submitted case. Everything
        // about this is best-effort — the box is rented either way, so a survey
        // that cannot be minted is never mentioned to the customer.
        const pulseService = pulseServiceFor(finalState.journeyKey);
        // Three ways a purchase completes: a rental confirmed against its hold, a
        // guest renewal confirmed against its gateway payment, and anything paid
        // on our own checkout — EPGL's licence fee among them, which settles in a
        // LATER turn than the one that submitted, so the submission is read from
        // the case rather than from this turn.
        //
        // EPGL splits on how the applicant chose to pay, and it has to.
        //
        // A licence paid by VIRTUAL IBAN is never paid in the conversation at
        // all: Finance issues the IBAN the next working day and the transfer
        // settles days later. Waiting for payment there means the survey is
        // shown never. Their own portal fires it on the first submit out of
        // Draft, so submission is both their behaviour and the only workable
        // moment for that branch.
        //
        // A licence paid by CARD is a different matter. Surveying on submission
        // puts a satisfaction modal over the payment step the customer is in the
        // middle of -- which is what happened on 10 September -- and asks them
        // how it went before it has gone. Same rule as Emirates Post there: the
        // money first.
        const licensing = pulseService === "license_new" || pulseService === "license_renewal";
        const byViban = String(finalState.data.payment_method ?? "").toLowerCase() === "viban";
        const submitted = submittedRef ?? finalState.reference;
        const purchase = licensing
          ? submitted && (byViban || finalState.payment.status === "paid")
            ? { reference: submitted, amount: finalState.payment.amount }
            : null
          : finalState.hold?.paidAt
            ? { reference: finalState.hold.orderNo ?? finalState.hold.reference, amount: finalState.hold.amount }
            : finalState.gatewayPayment?.paidAt
              ? { reference: finalState.gatewayPayment.orderNo ?? finalState.gatewayPayment.reference, amount: finalState.payment.amount }
              : finalState.payment.status === "paid" && (submittedRef || finalState.reference)
                ? { reference: finalState.payment.reference ?? submittedRef ?? finalState.reference, amount: finalState.payment.amount }
                : null;
        if (pulseService && purchase?.reference && !finalState.surveyIssuedAt) {
          const token = await pulseSurveyToken({
            service: pulseService,
            transactionId: String(purchase.reference),
            feesAed: typeof purchase.amount === "number" ? purchase.amount : null,
            customer: {
              emiratesId: verifiedEmiratesId,
              name: verifiedIdentity?.name,
              mobile: verifiedIdentity?.mobile ?? (finalState.data.contact_phone as string | undefined),
              email: (finalState.data.contact_email as string | undefined) ?? undefined,
            },
          }).catch(() => null);
          if (token) {
            finalState = { ...finalState, surveyIssuedAt: new Date().toISOString() };
            send({ type: "survey", token, locale: body.locale, sandbox: pulseIsSandbox(pulseService) });
            await audit({ ...a, actor: "system", action: "survey_offered", payload: { service: pulseService, transactionId: String(purchase.reference) } });
          }
        }
        // THE CONFIRMATION EMAIL, SENT BY THE COMPLETION RATHER THAN BY THE MODEL.
        //
        // Reported 16 September: the email arrives "sometimes, not every single
        // time". The only sender was the send_confirmation_email tool, which the
        // assistant calls at its discretion — Emirates Post's guidance tells it to
        // OFFER one, EPGL's never mentions email — so "sometimes" was the design
        // working as written.
        //
        // Fired from the same moment the survey is: the transaction settled and
        // the application in the system of record. Once per case, whatever else
        // the conversation goes on to do, and skipped when the assistant has
        // already sent one this turn so nobody receives two.
        //
        // The body is the assistant's own confirmation message. A second summary
        // written here would be a parallel copy of every journey's completion
        // wording — including its review SLA — and the two would drift.
        /**
         * EMIRATES POST SEND THEIR OWN, so ours is a second one.
         *
         * Asked for on 24 September: their PO Box APIs already email the
         * customer when a rental or renewal completes, and this arrived beside
         * it saying the same thing in different words. Two confirmations for one
         * purchase is worse than one — the customer cannot tell which is
         * authoritative, and the references are formatted differently.
         *
         * EPGL send nothing, so theirs stays. Read from the tenant rather than a
         * flag, because the reason is whose backend is doing the emailing.
         */
        const hostSendsItsOwn = agent.definition.tenantSlug === "nxn";
        const emailTo = hostSendsItsOwn ? null : completionRecipient(finalState.data);
        if (purchase?.reference && !finalState.confirmationEmailedAt && emailTo && emailConfigured(agent.definition.tenantSlug)) {
          const customerRef = String(finalState.referenceLabel ?? finalState.reference ?? purchase.reference);
          const receiptPath =
            finalState.payment.status === "paid" && finalState.payment.reference
              ? receiptHref(finalState.payment.reference, session.conversationId)
              : null;
          const mail = completionEmail({
            agentName: brandName,
            locale: body.locale,
            reference: customerRef,
            contactName: str(finalState.data.contact_name) ?? null,
            replyText: finalText,
            // The case, for a journey that confirms without drawing a card —
            // EPGL's Virtual IBAN branch states the IBAN is coming and never
            // draws one, and that is the branch with the longest wait.
            facts: {
              data: finalState.data,
              documents: finalState.documents,
              payment: finalState.payment,
            },
            baseUrl,
            receiptPath,
            // The receipt's own facts, where money actually settled. A link to a
            // receipt is not a receipt: it asks the customer to go and look up a
            // figure they have already paid.
            receipt:
              finalState.payment.status === "paid" && finalState.payment.reference
                ? {
                    reference: finalState.payment.reference,
                    amount: finalState.payment.amount,
                    currency: finalState.payment.currency,
                    method: str(finalState.data.payment_method) ?? "card",
                  }
                : null,
          });
          // Stamped now, not on success: a retry loop that re-sends a confirmation
          // every turn is worse than one that failed once and said so in the audit.
          finalState = { ...finalState, confirmationEmailedAt: new Date().toISOString() };
          if (emailToolSent) {
            await audit({ ...a, actor: "system", action: "confirmation_email_skipped", payload: { to: emailTo, reason: "already_sent_by_assistant" } });
          } else {
            deferred.push(async () => {
              const res = await sendEmail({
                to: emailTo,
                subject: mail.subject,
                tenant: agent.definition.tenantSlug,
                // The HTML half renders a named link with its name; the plain
                // half has to spell the address out, or a text-only client is
                // handed a link it cannot follow.
                text: plainLinks(mail.text),
                html: textToHtml(mail.text, mail.subject, emailBrand),
              });
              await audit({
                ...a,
                actor: "system",
                action: res.ok ? "confirmation_email_sent" : "confirmation_email_failed",
                payload: { to: emailTo, reference: customerRef, reason: res.reason },
              });
            });
          }
        }

        /**
         * THE BOXES GO ON THE CASE, SO THE PANEL CAN SHOW THEM (FB-1792).
         *
         * Written once we have them and only while they are worth writing: the
         * pulse is where the lookup runs, and after that the panel keeps what it
         * was given rather than re-fetching on every turn. Numbers, emirate,
         * bundle, expiry and status — the same row the ownership gate already
         * fetches, kept whole instead of reduced to a box number.
         */
        if (agent.definition.tenantSlug === "nxn" && authenticated) {
          const rows = ownedBoxesCache?.rows ?? (isPulse ? await accountBoxRows() : null);
          if (rows?.length) {
            finalState = {
              ...finalState,
              data: {
                ...finalState.data,
                [ACCOUNT_BOXES_KEY]: rows.map((b) => ({
                  box: String(b.boxNumber ?? ""),
                  emirate: b.emirateName || b.emirateCode || "",
                  bundle: b.bundleId ?? "",
                  expiry: String(b.expiryDate ?? "").slice(0, 10),
                  status: b.expired ? "Expired" : String(b.status ?? ""),
                })).filter((b) => b.box),
              },
            };
          }
        }

        // The courier the card sold, written down. Without this the choice lives
        // only inside the turn that made it, and the next turn prices the box
        // again as though it had never been offered.
        if (courierSeen && !finalState.data.key_delivery) {
          finalState = { ...finalState, data: { ...finalState.data, key_delivery: "courier" } };
        }
        if (mockAutoRenew) finalState = { ...finalState, data: { ...finalState.data, __mock_auto_renew: mockAutoRenew } };
        /**
         * The last write of the turn MERGES rather than overwrites.
         *
         * finalState was built from the state the engine loaded before the turn
         * ran, so a plain saveCase here erases whatever mutateCase wrote during
         * it — see MID_TURN_DATA_KEYS. That is not hypothetical: it is why
         * LR-54052 had no application id and every one of Salesforce's status
         * pushes for it came back unknown_application.
         */
        // Documents too: a phone upload that landed while this turn ran is kept
        // (lib/conversation withMidTurnDocuments), and readiness is recounted.
        await mutateCase(session.caseId, (fresh) => {
          const merged = withMidTurnWrites(fresh, finalState);
          const withDocs = withMidTurnDocuments(turnStartState, fresh, merged);
          return withDocs === merged ? merged : recomputeReadiness(agent.definition, withDocs);
        });
        // Persist a BACKEND session token minted this turn (e.g. OTP login) for later
        // turns. Never overwrite a stored UAE PASS identity token with it: the two
        // serve different integrations (uaepass_live needs the identity token), and
        // one column holds one token — so identity wins and the captured token is
        // used for this turn only.
        const captured = apiTools.getCapturedToken();
        if (captured && captured !== session.sessionToken && session.sessionTokenKind !== "uaepass") {
          await saveSessionToken(session.conversationId, captured, "backend");
        }
      } catch (err) {
        log.error("chat_stream_failed", err, { agentId: agent.id, conversationId: session.conversationId });
        void recordTurnFailure(agent.id, session.conversationId, "chat_stream_failed", err);
        // Never relay the provider's own text: a throttled model returned a raw
        // 429 JSON blob ("Rate limit of 50000 per 60s exceeded for
        // UserByModelByMinuteUncachedInputTokens…") straight into the chat.
        // The full error is already logged above for us.
        send({ type: "error", message: customerFacingError(err, body.locale) });
      } finally {
        clearInterval(heartbeat);
        /**
         * The browser's CAPTCHA token was spent on this turn — mint the next.
         *
         * Cloudflare burns a Turnstile token on first verify, and the verify
         * happens at Emirates Post's end. The widget cannot see that, so the
         * one fact the server has — the token went out of scope because
         * `raiseEpCase` took it — is what tells the browser to refresh.
         */
        if (body.turnstileToken && !hasTurnstileToken()) send({ type: "turnstile_spent" });
        // Already closed means the client cancelled — closing again throws and
        // would skip the deferred drain below.
        if (!closed) {
          closed = true;
          try { controller.close(); } catch { /* client already gone */ }
        }
        // Now that the customer's turn is complete, drain the deferred work. Not
        // awaited into the stream — failures are logged, never surfaced.
        for (const job of deferred) {
          try {
            await job();
          } catch (e) {
            log.error("deferred_job_failed", e, { agentId: agent.id, conversationId: session.conversationId });
          }
        }
      }
    },
    // The consumer went away. Stop writing; the turn itself carries on so the
    // reply and case state still get persisted and the customer can resume.
    cancel() {
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
    },
  }));

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
