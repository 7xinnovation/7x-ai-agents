import { z } from "zod/v3";
import { LocalizedString, Locale } from "./primitives";
import { Theme } from "./theme";
import { Journey } from "./journey";
import { Integrations } from "./integrations";

/** A supported intent the router can classify a message into. */
export const Intent = z.object({
  key: z.string(),
  description: LocalizedString, // also used to prompt the classifier
  // If set, classifying this intent routes the user into a journey.
  journey: z.string().optional(),
  // Informational intents are answerable without auth (PRD: guests can ask).
  requiresAuth: z.boolean().default(false),
});
export type Intent = z.infer<typeof Intent>;

/**
 * AI safety + accuracy controls (PRD cross-cutting requirement). All values are
 * per-agent so each company can tune grounding strictness independently.
 */
export const Guardrails = z.object({
  // Below this answer-confidence, deflect/escalate instead of guessing.
  confidenceThreshold: z.number().min(0).max(1).default(0.6),
  // PRD AI-governance bands. Intent resolution: ≥proceed act on the intent,
  // between clarify..proceed ask a clarifying question, <clarify request
  // clarification before continuing.
  intentThresholds: z
    .object({ proceed: z.number().min(0).max(1).default(0.85), clarify: z.number().min(0).max(1).default(0.6) })
    .default({ proceed: 0.85, clarify: 0.6 }),
  // PRD AI-governance bands for goal resolution that initiates TRANSACTIONAL
  // journeys: ≥proceed orchestrate, between clarify..proceed ask a clarifying
  // question, <clarify do NOT initiate transactional actions.
  goalThresholds: z
    .object({ proceed: z.number().min(0).max(1).default(0.8), clarify: z.number().min(0).max(1).default(0.6) })
    .default({ proceed: 0.8, clarify: 0.6 }),
  // Topics the agent must refuse and offer escalation for (PRD: refusal set).
  refusalTopics: z.array(z.string()).default([]),
  // If true, licensing/compliance answers must be grounded in the KB; ungrounded
  // answers are suppressed (PRD risk #1).
  requireGroundedAnswers: z.boolean().default(true),
  // Escalation copy shown when deflecting.
  escalationOffer: LocalizedString.optional(),
});
export type Guardrails = z.infer<typeof Guardrails>;

/**
 * The complete, self-contained definition of one embeddable agent. This is the
 * unit the platform "generates": create one row, get a floating widget + full
 * page with its own branding, languages, journeys, knowledge, and integrations.
 */
export const AgentDefinition = z.object({
  // Stable public id used by the embed snippet (data-agent="...").
  slug: z.string(),
  tenantSlug: z.string(),
  name: z.string(),
  // System persona / instructions layered on top of the platform base prompt.
  persona: z.string(),
  // Languages this agent serves; first is the default.
  locales: z.array(Locale).min(1).default(["en"]),
  // Origins allowed to embed this agent (CORS + iframe frame-ancestors).
  allowedOrigins: z.array(z.string()).default([]),
  /**
   * The HOST's own sign-in page.
   *
   * When set, the widget's sign-in button opens THIS page in a popup instead of
   * running our own UAE PASS flow. The host already has a registered UAE PASS
   * client and callback, so the customer signs in on their portal and the token
   * lands in that origin's localStorage. Our embed loader runs first-party on the
   * host page, so a `storage` event from the popup reaches it and it hands the
   * token to the widget, which verifies it server-side before trusting it.
   *
   * This only works where the widget is embedded on the SAME origin as the login
   * (box.emiratespost.ae, app.epgl.ae) -- a different origin gets no storage event
   * and would need the host to postMessage the token to us explicitly.
   *
   * Left unset, sign-in behaves as before and runs our own UAE PASS flow.
   */
  hostLoginUrl: z.string().url().optional(),
  /**
   * The host portal's own SIGN-OUT endpoint, where it has one.
   *
   * Signing out of the chat has to end the session that would otherwise sign
   * the customer straight back in, and a portal keeps that session in one of
   * two places. Emirates Post keep it in `localStorage`, which the relay on
   * their pages can clear once the site opts in. EPGL's portal is Salesforce
   * Experience Cloud and keeps it in an HttpOnly `sid` cookie, which no script
   * of ours can touch from any origin — only Salesforce's own
   * `/secur/logout.jsp` ends it.
   *
   * So this is a URL the sign-out window is sent to, between clearing the
   * host's storage and ending the UAE PASS session. Unset where the portal has
   * no such endpoint, which is the Emirates Post case — there the storage IS
   * the session.
   *
   * It is navigated, never fetched: a logout that matters is a cookie on their
   * origin, and only a top-level navigation there can clear one.
   */
  hostLogoutUrl: z.string().url().optional(),
  /**
   * WHICH WAYS TO PAY THIS AGENT OFFERS, and whether each is switched on.
   *
   * Per agent and therefore per environment, which is the point: UAEPay can be
   * live on EPGL staging while production still offers card and Virtual IBAN
   * only, and switching it on later is a toggle in the admin panel rather than
   * a deploy.
   *
   * `key` is the value the journey records in `payment_method` — "gateway",
   * "viban", "uaepay" — so this list and the surcharge conditions and the
   * gateway bindings all speak about the same thing.
   *
   * AN EMPTY LIST MEANS NO RESTRICTION. Every agent predates this field, and
   * their journeys already offer what they offer; a missing list must not
   * silently switch their payments off. Only a non-empty list is a statement
   * about what may be offered.
   *
   * Separate from the gateway binding on purpose: this says WHETHER a method is
   * offered, the binding says HOW it is charged. A method can be fully wired up
   * and switched off, which is exactly the state UAEPay is in today.
   */
  paymentMethods: z
    .array(
      z.object({
        key: z.string(),
        label: LocalizedString,
        enabled: z.boolean().default(true),
        /** What the customer is told it costs or how it works, if anything. */
        note: LocalizedString.optional(),
        /**
         * "backend": the journey's own backend takes this method on its gateway
         * (2026-11-23 — Emirates Post's Rental/Save and Renewal Save accept
         * paymentProvider 1 for UAE Pay). The save opens the payment and the
         * confirm tool reads it, exactly as for the card; our own checkout for
         * this method is never used. Absent: we take it on our binding.
         */
        via: z.enum(["backend"]).optional(),
        /**
         * false: not offered on PO Box renewals, only on the other journeys
         * (13 December 2026: Emirates Post's production Renewal/Save answered
         * every UAE Pay renewal "Error from payment gateway" while their
         * Rental/Save took it). Absent or true: offered wherever it is enabled.
         */
        renewals: z.boolean().optional(),
        /**
         * The way to pay the agent leads with (2026-12-15). Where a journey
         * offers a choice, this method is named first and is the one recorded
         * when the customer has not said otherwise — the A2A sandbox leads
         * with UAE Pay, as PMO's team asked. At most one method carries it;
         * absent everywhere, the card leads as it always has.
         */
        default: z.boolean().optional(),
      })
    )
    .default([]),
  /**
   * DISUSED (28 September). The widget no longer navigates to this, anywhere.
   *
   * It held a custom scheme — `app://login` — to ask a native app for a sign-in
   * through a URL, for a host that had an interceptor and no message handler.
   * Emirates Post's app now handles the postMessage (`signin-needed`) that was
   * always the documented way, and an UNHANDLED scheme is not a free fallback:
   * iOS answers it with "Unable to open URL: app://login" in a native dialog,
   * over a sign-in that is working.
   *
   * Kept in the schema so definitions that still carry it continue to parse.
   * Nothing reads it; setting it does nothing.
   */
  nativeLoginUrl: z
    .string()
    .regex(/^[a-z][a-z0-9+.-]*:\/\/[^\s]{0,200}$/i, "expected a scheme like app://login")
    .optional(),
  /**
   * Inside a native app, may sign-in still fall through to UAE PASS?
   *
   * The chat asks the app to sign the customer in — `signin-needed` — and an
   * app that listens for it opens its own screen. Emirates Post's app has that
   * handler in a build that is not in TestFlight yet, so on PRODUCTION it hears
   * nothing, and what actually signs customers in there today is the older
   * behaviour: ask the app to open UAE PASS, whose callback returns to this
   * embed's own URL. Screenshots show customers signed in exactly that way.
   *
   * Removing it everywhere would have broken a working path for live customers
   * to fix a TestFlight build. So it is a setting rather than a deploy: ON for
   * production until their app ships the handler, OFF wherever the handler
   * exists, and one line to turn off when it does.
   *
   * Browsers are unaffected — UAE PASS is the ordinary route there.
   */
  nativeUaePassFallback: z.boolean().optional(),
  greeting: LocalizedString,
  /**
   * Ready-to-send prompts shown under the greeting (FB-1831, 2026-10-12).
   *
   * Tapping one puts the prompt in the composer rather than sending it: the
   * customer fills the blanks ([number], [emirate]) and the one message carries
   * every detail the journey needs, so submit-and-pay is two steps.
   */
  readyPrompts: z.array(z.object({ label: LocalizedString, prompt: LocalizedString })).optional(),
  theme: Theme,
  // Shown above the document upload slots in the case panel and on the mobile
  // upload page (feedback: state up-front that documents are team-verified and
  // the customer should ensure accurate data for the fastest processing).
  documentsDisclaimer: LocalizedString.optional(),
  /**
   * How a customer reaches a human when the assistant cannot pass the request on.
   *
   * It was Emirates Post's 600 599 999, hardcoded, for every agent — so an EPGL
   * licensing submission that failed on 16 September sent the applicant to the PO
   * Box helpline about a postal activity licence. Whoever answers there cannot
   * help with it and should not have been given it.
   *
   * Left unset, the assistant names the entity and no number: an entity that has
   * not given us a contact route is not one we may invent a route to.
   */
  supportContact: z.string().optional(),
  // When true, document uploads happen INLINE in the conversation (the agent
  // requests one document at a time and emits an in-chat upload widget), and the
  // case panel's Documents section is suppressed. When false (default) uploads
  // live in the right-side panel. Feedback: keep the upload in the chat.
  documentsInChat: z.boolean().default(false),
  /**
   * A document's validity date comes off the document, never from the keyboard
   * (EPGL 2.0, FB-2382, 24 November 2026: "Manual data input during application
   * should not be permitted" — the applicant had been asked to type a lease
   * expiry). When true, a date that could not be read is answered by asking for
   * a complete, legible copy of the document, and record_document_expiry
   * refuses a typed date. Off by default: every other agent keeps the typed
   * fallback it has today.
   */
  documentDatesFromFileOnly: z.boolean().optional(),
  /**
   * Where the submission-readiness bar and its checklist live.
   *
   * "panel" is how it has always been: in the right-hand case panel, beside the
   * conversation. Emirates Post asked for it ABOVE the chat instead — on a phone
   * the panel is a tab you have to leave the conversation to see, so the one
   * thing telling you how far through you are was the one thing out of sight.
   * That was their request and it was applied to every agent, which moved EPGL's
   * too. It is a per-agent choice now, and the default is what it always was.
   */
  progressPlacement: z.enum(["panel", "top"]).default("panel"),
  /**
   * A two-option choice stacked, full width, instead of two chips side by side.
   *
   * Asked for by Emirates Post (FB-1795): "Give the opposite option correct
   * placement, right after the rent request. Show both messages as one." Side
   * by side, a confirmation and its alternative read as two objects floating
   * under a sentence; stacked they read in the order they are meant to, with
   * the alternative directly beneath the thing it is an alternative to.
   *
   * Per agent because the chat renderer is shared, and one tenant's feedback is
   * not a reason to change another tenant's screens.
   */
  stackedChoices: z.boolean().optional(),
  /**
   * Whether the case panel carries "What has been done" — the plain-language
   * record of every action taken in the customer's name, with the consent
   * beside each one.
   *
   * Built for EPGL, where a licence application commits the applicant to
   * declarations and a payment and the artefact requires a readable action log.
   * It was rendered for every agent, which put it on the Emirates Post PO Box
   * widget too: a box rental does nothing on anyone's behalf worth a ledger,
   * and an empty "Nothing has been done on your behalf yet" is a question the
   * customer never asked. Off unless an agent is asked for it.
   */
  showActivityLog: z.boolean().default(false),
  /**
   * WHETHER THE ANSWER SHOWS WHERE IT CAME FROM.
   *
   * A knowledge-base answer carries the sections it was drawn from, and the
   * widget lists them under "Sources". They were once bare chips that read as
   * internal references leaking into the chat, and the fix then was to label
   * them.
   *
   * Reported on EPGL, 20 October: a licensing answer ended in four chips
   * reading "EPGL Licensing Guide §1, §2, §3, §7". The section numbers are ours
   * — they name documents the customer has never seen and cannot open — so to
   * them it is a citation to nothing, under a paragraph they had already
   * understood.
   *
   * On by default, because an agent that quotes a regulation should be able to
   * say which one, and nothing changes for an agent nobody has complained
   * about. Off where the sources are internal structure rather than something
   * the customer can go and read.
   */
  showSources: z.boolean().default(true),
  /**
   * Hard cap on how many in-chat upload controls one assistant message may show
   * (FB-1565: the next step must be a single, unambiguous ask). The prompt has
   * always told the agent to request one document at a time, but at the opening
   * turn it reliably attaches the whole preparation list's uploads at once, so
   * the customer is handed several boxes before being asked for any of them.
   * Prose alone did not hold; this enforces it at render time.
   *
   * Unset = no cap, which is what agents that legitimately pair blocks need
   * (NXN emits Emirates ID front AND back in one reply by design).
   */
  uploadsPerMessage: z.number().int().positive().optional(),
  intents: z.array(Intent).default([]),
  journeys: z.array(Journey).default([]),
  guardrails: Guardrails.default({}),
  integrations: Integrations.default({}),
  // Which environment of the agent's API integrations is active (staging vs
  // production). Chosen in the agent's main settings; drives which Swagger
  // baseURL/operations the chat uses.
  activeEnvironment: z.enum(["staging", "production"]).default("production"),
  // Business operating hours drive escalation/support routing (PRD: working-hours
  // routing). Empty = always treated as open. Days: 0=Sun..6=Sat. Times "HH:MM"
  // in the given IANA timezone.
  businessHours: z
    .object({
      timezone: z.string().default("Asia/Dubai"),
      days: z
        .array(z.object({ day: z.number().min(0).max(6), open: z.string(), close: z.string() }))
        .default([]),
    })
    .optional(),
  model: z.string().optional(), // override DIALOG_MODEL per agent
  /**
   * A MASTER AGENT: one front door over agents that already exist.
   *
   * Asked for on 4 November 2026: one agent that offers both EPGL and NXN,
   * "without rebuilding everything", and where "if we change anything on EPGL
   * or NXN, it automatically reflects on the master agent".
   *
   * So a master holds nothing of theirs. Each entry names a live agent by slug;
   * every turn is routed to one of them and run by THAT agent's own definition,
   * knowledge, integrations, journeys, payments and sign-in — read fresh from
   * its row on every turn, so an edit to either is the master's behaviour on
   * the very next message. What the master owns is only the front door: its
   * name, theme, greeting, and the words it uses to offer the services.
   *
   * `label` is what the customer sees on the "which service?" buttons and is
   * also matched exactly, so tapping one routes without asking the model.
   * `summary` is optional extra routing guidance; the router already reads the
   * delegate's own name and intents.
   *
   * Empty or absent: an ordinary agent.
   */
  delegates: z
    .array(
      z.object({
        slug: z.string(),
        label: LocalizedString,
        summary: LocalizedString.optional(),
      })
    )
    .optional(),
  /** Which delegate a master starts on before the customer has said anything — its sign-in and settings apply until the first routed turn. Defaults to the first. */
  defaultDelegate: z.string().optional(),
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;
