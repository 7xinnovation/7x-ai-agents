import type { LocalizedString, Theme, Locale } from "@dialog/config";

export interface PublicField {
  key: string;
  label: LocalizedString;
  /** The choices a select-like field offers: the panel shows a chosen value by its label, never by its key. */
  options?: { value: string; label: LocalizedString }[];
  required: boolean;
  type?: string;
  // Required only while this holds — the trade licence number is not asked of a
  // company that has an initial approval and no licence yet.
  condition?: string;
  // Whether the customer may correct this value from the case panel (FB-1566).
  // Undefined on every field of a journey means "not curated" — the panel then
  // falls back to making all text-like fields editable, as it always did.
  editable?: boolean;
}
export interface PublicDocument {
  key: string;
  label: LocalizedString;
  requirement: "mandatory" | "conditional" | "optional";
  // Only requested when this expression holds against the collected case data
  // (same tiny grammar as the engine's evalCondition).
  condition?: string;
  acceptedFormats: string[];
  maxSizeMb: number;
}
export interface PublicStep {
  key: string;
  title: LocalizedString;
  fields: PublicField[];
  documents: PublicDocument[];
}
export interface PublicJourney {
  key: string;
  title: LocalizedString;
  steps: PublicStep[];
}
export interface PublicAgent {
  slug: string;
  /** The entity the service belongs to (nxn, epgl, ep…); picks the entity's mark under the title. */
  tenantSlug?: string;
  name: string;
  locales: Locale[];
  greeting: LocalizedString;
  // Ready-to-send prompts under the greeting; tapped, they fill the composer (FB-1831).
  readyPrompts?: { label: LocalizedString; prompt: LocalizedString }[];
  theme: Theme;
  // Disclaimer shown above the document upload slots (team-verified notice).
  documentsDisclaimer?: LocalizedString;
  // Uploads happen inline in the chat (panel Documents section suppressed).
  documentsInChat?: boolean;
  // Where the readiness bar lives: the case panel (default) or above the chat.
  // Emirates Post asked for theirs above the chat; nobody else did.
  progressPlacement?: "panel" | "top";
  // Cap on upload controls shown per assistant message (FB-1565).
  uploadsPerMessage?: number;
  // Whether the case panel shows the "What has been done" action log. EPGL's
  // artefact asks for it; a PO Box rental has no ledger worth showing.
  showActivityLog?: boolean;
  /** Whether a knowledge-base answer lists the sections it came from.
   *  Off for EPGL: its section numbers name documents the customer cannot open.
   *  See showSources in packages/config/src/agent.ts. */
  showSources?: boolean;
  /**
   * Whether the mobile app's own sign-in (Emirates Post's) signs a customer in
   * to THIS agent — true where the agent can check an Emirates Post token (NXN).
   * False for EPGL, whose sign-in is its own portal: in the app, its Sign in
   * opens that portal instead of asking the app (11 November).
   */
  appSignIn?: boolean;
  journeys: PublicJourney[];
  // Origins permitted to embed this agent. Also the allow-list for the host
  // handoff: a postMessage carrying a session token is only read when it comes
  // from one of these. Empty means no host may hand us a token.
  allowedOrigins?: string[];
  // The host portal's own sign-in page. When set, the sign-in button opens it in a
  // popup and we wait for the host's token rather than running our own UAE PASS
  // flow. See hostLoginUrl in packages/config/src/agent.ts.
  hostLoginUrl?: string;
  // The host portal's own sign-out endpoint, where it has one — Salesforce's
  // /secur/logout.jsp for EPGL. See hostLogoutUrl in packages/config/src/agent.ts.
  hostLogoutUrl?: string;
  /** In-app: still fall through to UAE PASS when the app ignores signin-needed. */
  nativeUaePassFallback?: boolean;
    /** A two-option choice renders stacked and full width (FB-1795). */
  stackedChoices?: boolean;
  /** A URL a native host intercepts to run sign-in itself. See nativeBridge. */
  // Whether real UAE PASS sign-in is configured (vs the dev mock auth toggle).
  uaePassEnabled?: boolean;
  /** Our own UAE PASS sign-in works here (false on prod: callback not registered). Without it the portal is the only door. */
  uaePassDirect?: boolean;
  // Whether GPT Realtime voice mode is configured (AZURE_REALTIME_* env present).
  voiceEnabled?: boolean;
  /**
   * Cloudflare Turnstile site key for Emirates Post's case endpoint.
   *
   * Present only where a callback is actually filed on /nextApi/case, so no
   * other agent loads Cloudflare's script. Site keys are public — the secret
   * half is Emirates Post's, and they verify the token.
   */
  turnstileSiteKey?: string;
  /**
   * A MASTER AGENT's delegates, each as its own public agent, built from its
   * live definition on every page load. The widget takes its behaviour —
   * sign-in, uploads, progress, payments — from whichever delegate holds the
   * conversation, and keeps the master's own name, theme and greeting.
   */
  delegates?: PublicAgent[];
  /** The delegate in charge before anything is routed. */
  defaultDelegate?: string;
}
