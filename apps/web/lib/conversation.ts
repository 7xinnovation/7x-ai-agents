import { currentScope } from "@/lib/scope";
import { getDb, conversations, messages, cases, auditLog, agents } from "@dialog/db";
import { emptyCase, type CaseState, type Locale } from "@dialog/config";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { encryptSecret, decryptSecret } from "./crypto";
import { CASE_STARTED_KEY } from "@dialog/core";

export interface Session {
  conversationId: string;
  caseId: string;
  state: CaseState;
  history: { role: "user" | "assistant"; content: string }[];
  // Decrypted session token stored for this conversation, if any.
  sessionToken?: string;
  /**
   * Where that token came from. "backend" = a real backend session (e.g. minted by
   * the OTP/passwordless flow) which may be used as the bearer for protected
   * integration calls. "uaepass" = a UAE PASS OIDC access token, which proves
   * IDENTITY only — it is NOT a backend API session, so it may only be used as a
   * bearer by integrations that explicitly declare authType "uaepass_live"
   * (FB-1485: using it everywhere made every Emirates Post call 401 for a
   * signed-in customer, and the agent then asked them to sign in again).
   */
  sessionTokenKind?: "backend" | "uaepass";
  // Server-authoritative auth state for this conversation (sticky once signed in
  // via UAE PASS), used for journey gating instead of the client's claim.
  authenticated: boolean;
  // External identity (e.g. UAE PASS sub) attached at sign-in, if any.
  userRef?: string;
  /**
   * Set when THIS request is the one that ended the session, so the turn can say
   * so rather than silently behaving like a stranger. Absent on every ordinary
   * request, including every one after it.
   */
  expired?: SessionExpiry;
}

/**
 * Marker prefix that records a stored token as a UAE PASS identity token rather
 * than a backend API session. Kept inside the encrypted value so no schema change
 * is needed; a value without the prefix is a backend session (legacy rows too).
 */
const UAEPASS_TOKEN_PREFIX = "uaepass:";

/** Persist a session token for a conversation (encrypted at rest). */
export async function saveSessionToken(
  conversationId: string,
  token: string,
  kind: "backend" | "uaepass" = "backend"
) {
  const tagged = kind === "uaepass" ? `${UAEPASS_TOKEN_PREFIX}${token}` : token;
  await getDb().update(conversations).set({ sessionToken: encryptSecret(tagged) }).where(eq(conversations.id, conversationId));
}

/** The session token a conversation holds, decrypted, for a caller that must use it once more (sign-out). */
export async function conversationSessionToken(conversationId: string): Promise<{ token?: string; kind?: "backend" | "uaepass" }> {
  const conv = await getDb().query.conversations.findFirst({ where: eq(conversations.id, conversationId) });
  return readSessionToken(conv?.sessionToken);
}

/** Split a stored token into its provenance + the raw token. */
function readSessionToken(stored: string | null | undefined): {
  token?: string;
  kind?: "backend" | "uaepass";
} {
  const plain = decryptSecret(stored);
  if (!plain) return {};
  if (plain.startsWith(UAEPASS_TOKEN_PREFIX)) {
    return { token: plain.slice(UAEPASS_TOKEN_PREFIX.length), kind: "uaepass" };
  }
  return { token: plain, kind: "backend" };
}

/**
 * Where a verified Emirates ID lives on a case.
 *
 * Bookkeeping, so the "__" prefix: it is filtered out of the case panel and
 * never reaches a submission as a field of its own. It is here rather than on
 * the conversation because the conversations table has nowhere to put it and a
 * migration to hold one string that only EPGL reads is not worth the schema.
 */
export const VERIFIED_EID_KEY = "__verified_emirates_id";

/**
 * WHEN THIS CONVERSATION WAS SIGNED IN.
 *
 * "When I signed in using my UAE PASS from another machine, there is no way to
 * log out of that machine — the active session token remains, with the ability
 * for anyone using it to sign in to the agent using my credentials."
 *
 * Reported against Emirates Post and true of both agents. Signing out worked;
 * what did not exist was an end to a session nobody signed out of. `authenticated`
 * was set once and never cleared, the conversation id sits in that browser's
 * localStorage, and so the next person at that screen resumed as the customer —
 * with their verified Emirates ID, their boxes, and their company.
 *
 * Bookkeeping on the case, like the verified values above, so this needs no
 * migration: a nullable column on `conversations` would say the same thing and
 * cost a schema change on two live databases.
 */
export const AUTH_AT_KEY = "__authenticated_at";

/**
 * How long a signed-in session lasts, and why there are two answers.
 *
 * IDLE is the one that closes the hole reported: a customer walks away and the
 * session goes with them. Thirty minutes is the ordinary figure for a government
 * service and is long enough to read a document, find a licence number, or take
 * a phone call mid-application.
 *
 * ABSOLUTE covers the case idle cannot: a machine somebody keeps using. Twelve
 * hours is a working day — nobody's session survives to the next one.
 *
 * Both tunable, because a tester on a shared laptop and a customer on their own
 * phone do not want the same number, and neither wants to wait for a deploy to
 * change it.
 */
const minutes = (name: string, fallback: number): number => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw * 60_000 : fallback * 60_000;
};
const IDLE_MS = minutes("SESSION_IDLE_MINUTES", 30);
const MAX_MS = minutes("SESSION_MAX_MINUTES", 12 * 60);

/** Why a session ended, for the audit trail and for what the customer is told. */
export type SessionExpiry = "idle" | "max_age";

export function sessionExpired(input: {
  signedInAt?: Date | null;
  lastActivityAt?: Date | null;
  now?: number;
}): SessionExpiry | null {
  const now = input.now ?? Date.now();
  // A session with no recorded sign-in time predates this and is judged on
  // activity alone — better than treating every older conversation as expired
  // the moment this ships.
  if (input.signedInAt && now - input.signedInAt.getTime() > MAX_MS) return "max_age";
  const last = input.lastActivityAt ?? input.signedInAt;
  if (last && now - last.getTime() > IDLE_MS) return "idle";
  return null;
}

/**
 * Remember the Emirates ID UAE PASS just verified.
 *
 * EPGL's licence registry takes an Emirates ID and nothing else, so a sign-in
 * that does not carry this forward leaves the lookup with nothing to work with.
 * Best-effort: a failure here costs the customer a prefilled licence list, not
 * their sign-in.
 */
export async function rememberVerifiedEmiratesId(caseId: string, emiratesId: string): Promise<void> {
  const digits = String(emiratesId ?? "").replace(/\D/g, "");
  if (!/^\d{15}$/.test(digits)) return;
  try {
    await mutateCase(caseId, (st) => ({ ...st, data: { ...st.data, [VERIFIED_EID_KEY]: digits } }));
  } catch {
    /* the sign-in itself has already succeeded; do not fail it for this */
  }
}

/**
 * The Salesforce account a signed-in EPGL customer's portal login belongs to.
 *
 * Same reasoning as the Emirates ID beside it, and for now the same JOB. EPGL's
 * token does not yet carry `idn`, so the registry lookup that turns an Emirates
 * ID into somebody's trade licences has nothing to work with — but the token
 * does carry `accountId`, and that names their company outright rather than
 * finding it. Until the Emirates ID arrives this is what stops a signed-in
 * applicant being asked to type a licence number we could have read.
 *
 * Bookkeeping, so the "__" prefix: out of the case panel, out of submissions.
 */
export const VERIFIED_ACCOUNT_KEY = "__verified_account_id";

/** Salesforce ids are 15 or 18 characters of [A-Za-z0-9], and nothing else. */
const SF_ID = /^[A-Za-z0-9]{15,18}$/;

export async function rememberVerifiedAccountId(caseId: string, accountId: string): Promise<void> {
  const id = String(accountId ?? "").trim();
  if (!SF_ID.test(id)) return;
  try {
    await mutateCase(caseId, (st) => ({ ...st, data: { ...st.data, [VERIFIED_ACCOUNT_KEY]: id } }));
  } catch {
    /* the sign-in itself has already succeeded; do not fail it for this */
  }
}

/**
 * A NEW CONVERSATION FOR A CUSTOMER WHO IS ALREADY SIGNED IN.
 *
 * "Logged-in user — refreshing the chat window using the refresh button prompts
 * the user to sign in again" (mobile bug list, item 10). The control starts a
 * new chat rather than refreshing, and it has been given an icon that says so —
 * but starting one still threw the sign-in away, and that half was never fixed
 * for the path the app is actually on.
 *
 * A UAE PASS sign-in leaves nothing in the widget. The token is stored here,
 * against the CONVERSATION, which is the whole design: it is never handed to the
 * page. So a new conversation is a conversation with no session, and the next
 * turn is a guest — whatever the header said a moment ago. The earlier fix
 * covered only the native handoff, where the app can mint another code. There is
 * nothing to mint here.
 *
 * So the session moves. The new conversation inherits the encrypted token, the
 * verified subject and the Emirates ID that was resolved for it — everything
 * that says WHO, and nothing that says what they were doing, which is what
 * "new chat" means.
 *
 * ON WHY THIS IS NOT A NEW CAPABILITY. The conversation id is already a session
 * bearer: getOrCreateSession above takes one, reads `authenticated` and the
 * stored token off the row, and every /api/chat turn quoting that id continues
 * as that customer. Anyone holding an id can already act with it. This grants
 * exactly what it already grants — to the same holder, in a fresh conversation —
 * and it refuses an id that is not authenticated, so it can never manufacture a
 * session that did not exist.
 */
export async function carrySessionForward(
  agentId: string,
  fromConversationId: string
): Promise<{ conversationId: string } | null> {
  const db = getDb();
  const from = await db.query.conversations.findFirst({
    where: and(eq(conversations.id, fromConversationId), eq(conversations.agentId, agentId)),
  });
  /**
   * Not ours, or never signed in.
   *
   * `authenticated` is the whole test, and a stored token is NOT required. It
   * is set by markAuthenticated, which every sign-in path calls only after a
   * verified subject — so the flag already means "an identity was established
   * here", whether or not a credential came with it. A client cannot set it:
   * getOrCreateSession only honours a claimed one when clientAuthClaimTrusted()
   * says so, and that is UAEPASS_MOCK=1, a dev deployment.
   *
   * Requiring the token as well looked stricter and was simply wrong. The UAE
   * PASS mock deliberately stores none — "a synthetic placeholder no backend
   * would accept" — so the first version of this refused every tester using
   * ?mock=1, which is the whole of QA, while behaving correctly in production
   * where a real sign-in does store one. A guard that only fires for the people
   * testing it is worse than no guard.
   */
  if (!from || !from.authenticated) return null;

  const [conv] = await db
    .insert(conversations)
    .values({
      agentId,
      locale: from.locale,
      authenticated: true,
      userRef: from.userRef,
      // Copied as stored — still encrypted, never decrypted on this path. The
      // token does not need to be read to be carried, and a session that never
      // had one (the mock) carries null, which is what it had.
      sessionToken: from.sessionToken,
    })
    .returning();

  // The identity the old case had resolved travels with it; the application does
  // not. An Emirates ID is a fact about the customer, and asking Emirates Post
  // for it again on the next turn would be a round trip for something we know.
  const oldCase = await db.query.cases.findFirst({ where: eq(cases.conversationId, from.id) });
  const old = (oldCase?.state?.data ?? {}) as Record<string, unknown>;
  const fresh = emptyCase();
  const carried: Record<string, unknown> = {};
  // Both are facts about the CUSTOMER rather than about the application, so both
  // travel; asking for either again on the next turn is a round trip for
  // something the sign-in already settled.
  for (const k of [VERIFIED_EID_KEY, VERIFIED_ACCOUNT_KEY]) {
    if (typeof old[k] === "string" && old[k]) carried[k] = old[k];
  }
  const state = Object.keys(carried).length ? { ...fresh, data: { ...fresh.data, ...carried } } : fresh;

  await db.insert(cases).values({ conversationId: conv!.id, agentId, state });
  return { conversationId: conv!.id };
}

/**
 * Sign a conversation out.
 *
 * The token goes, the authenticated flag goes, and the identity goes — all
 * three, in one statement. Clearing only the client's view of it was the bug
 * behind FB-1485: the header said signed out while the server still held a
 * verified session and the next turn was still authenticated, so the customer
 * could not tell which they were.
 *
 * The VERIFIED Emirates ID and account id are dropped from the case too. The
 * first is the strongest
 * identifier in this system, it is what the ownership and licence checks are
 * keyed on, and leaving it behind after a sign-out would let the next person at
 * the same screen act as the last one.
 */
/**
 * The case as it stands, minus who was holding it.
 *
 * signOutConversation clears these in the database; this is the same removal on
 * the object handed back to the turn that triggered it, which was read a moment
 * BEFORE that clear and would otherwise carry the Emirates ID into the very
 * request that expired the session.
 */
function withoutIdentity(state: CaseState): CaseState {
  const data = { ...state.data };
  delete data[VERIFIED_EID_KEY];
  delete data[VERIFIED_ACCOUNT_KEY];
  delete data[AUTH_AT_KEY];
  return { ...state, data };
}

/**
 * CLOSED BY A SIGN-OUT (2026-10-16).
 *
 * Reported: "on refresh it continues the session again". Our sign-out ended
 * the authentication, but the conversation itself stayed open: the browser
 * kept its id, a refresh reloaded the previous customer's transcript and panel
 * (their name, their PO Boxes), and the next message continued with their
 * history. A sign-out now closes the conversation: it is not served again by
 * id, and any message sent to it starts a new one.
 */
export const CLOSED_AT_KEY = "__closed_at";

export async function closeConversation(conversationId: string): Promise<void> {
  const c = await getDb().query.cases.findFirst({ where: eq(cases.conversationId, conversationId) });
  if (!c) return;
  await mutateCase(c.id, (st) => ({ ...st, data: { ...st.data, [CLOSED_AT_KEY]: new Date().toISOString() } })).catch(() => undefined);
}

export async function conversationClosed(conversationId: string): Promise<boolean> {
  const c = await getDb().query.cases.findFirst({ where: eq(cases.conversationId, conversationId) });
  return Boolean((c?.state as CaseState | undefined)?.data?.[CLOSED_AT_KEY]);
}

export async function signOutConversation(conversationId: string): Promise<void> {
  const db = getDb();
  await db
    .update(conversations)
    .set({ sessionToken: null, authenticated: false, userRef: null })
    .where(eq(conversations.id, conversationId));
  const c = await db.query.cases.findFirst({ where: eq(cases.conversationId, conversationId) });
  if (!c) return;
  await mutateCase(c.id, (st) => {
    const data = { ...st.data };
    delete data[VERIFIED_EID_KEY];
    // And the account it resolved to, for the same reason: it is the other way
    // to reach the same company records.
    delete data[VERIFIED_ACCOUNT_KEY];
    delete data[AUTH_AT_KEY];
    return { ...st, data };
  }).catch(() => undefined);
}

/** Mark a conversation as authenticated and record the external identity (e.g. UAE PASS sub). */
export async function markAuthenticated(conversationId: string, userRef: string) {
  const db = getDb();
  await db.update(conversations).set({ authenticated: true, userRef }).where(eq(conversations.id, conversationId));
  // The clock the absolute limit runs on. Best-effort: a sign-in that succeeded
  // must not fail because a timestamp could not be written, and a session with
  // no stamp still expires on idle.
  try {
    const c = await db.query.cases.findFirst({ where: eq(cases.conversationId, conversationId) });
    if (c) await mutateCase(c.id, (st) => ({ ...st, data: { ...st.data, [AUTH_AT_KEY]: new Date().toISOString() } }));
  } catch {
    /* see above */
  }
}

/**
 * PO Boxes this customer has used in previous conversations (matched by their
 * UAE PASS identity). The EP account-level APIs that would list boxes by
 * identity are disabled upstream (see BLOCKERS §1 #4), so this is how the
 * account pulse avoids re-asking a returning customer for their box number —
 * the first sign-in asks once, every later one starts from what we know.
 */
export async function knownCustomerBoxes(
  agentId: string,
  userRef: string,
  limit = 5
): Promise<{ box: string; emirate?: string }[]> {
  const rows = await getDb()
    .select({ state: cases.state })
    .from(cases)
    .innerJoin(conversations, eq(cases.conversationId, conversations.id))
    .where(and(eq(conversations.agentId, agentId), eq(conversations.userRef, userRef)))
    .orderBy(desc(cases.updatedAt))
    .limit(25);
  const seen = new Map<string, { box: string; emirate?: string }>();
  for (const r of rows) {
    const data = ((r.state as CaseState | null)?.data ?? {}) as Record<string, unknown>;
    let box: string | undefined;
    let emirate: string | undefined;
    for (const [k, v] of Object.entries(data)) {
      const nk = k.replace(/[_\s-]/g, "").toLowerCase();
      if (/^(po)?box(number|no)?$/.test(nk) && (typeof v === "string" || typeof v === "number")) box = String(v);
      else if (nk === "emirate" && typeof v === "string") emirate = v;
    }
    // Number AND emirate: 72002 Dubai and 72002 Sharjah are two boxes (BUG-212).
    const key = `${box}|${(emirate ?? "").trim().toLowerCase()}`;
    if (box && !seen.has(key)) seen.set(key, { box, emirate });
    if (seen.size >= limit) break;
  }
  return [...seen.values()];
}

export interface CustomerFacts {
  boxes: { box: string; emirate?: string }[];
  // Most-recently used branch — offered (never pre-selected) on the next rental.
  preferredBranch?: string;
  // Contact details on file from previous journeys (Round-2 feedback FB-1374/
  // FB-1395: a signed-in customer's mobile + email are prefilled, not re-asked).
  contactPhone?: string;
  contactEmail?: string;
  // Completed requests, newest first (FB-1397: show account history on sign-in).
  history: { reference: string; journey: string; date: string }[];
}

/**
 * Everything we know about a returning signed-in customer from their previous
 * conversations: boxes, preferred branch, contact details, and completed
 * requests. One pass over their recent cases (superset of knownCustomerBoxes).
 */
export async function knownCustomerFacts(agentId: string, userRef: string): Promise<CustomerFacts> {
  const rows = await getDb()
    .select({ state: cases.state, updatedAt: cases.updatedAt })
    .from(cases)
    .innerJoin(conversations, eq(cases.conversationId, conversations.id))
    .where(and(eq(conversations.agentId, agentId), eq(conversations.userRef, userRef)))
    .orderBy(desc(cases.updatedAt))
    .limit(25);
  const facts: CustomerFacts = { boxes: [], history: [] };
  const seenBoxes = new Set<string>();
  for (const r of rows) {
    const st = r.state as CaseState | null;
    const data = (st?.data ?? {}) as Record<string, unknown>;
    let box: string | undefined;
    let emirate: string | undefined;
    for (const [k, v] of Object.entries(data)) {
      const nk = k.replace(/[_\s-]/g, "").toLowerCase();
      if (/^(po)?box(number|no)?$/.test(nk) && (typeof v === "string" || typeof v === "number")) box = String(v);
      else if (nk === "emirate" && typeof v === "string") emirate = v;
    }
    // A BOX NUMBER FROM AN ABANDONED ATTEMPT IS NOT A BOX ON FILE.
    //
    // This reads the customer's past cases, and a case exists from the moment
    // they pick a number — long before anyone pays for it. After an afternoon of
    // testing, five numbers that had been reserved and never paid for were
    // announced to the customer as "your PO Boxes", the agent fetched details
    // for each, and Emirates Post answered BOX NOT FOUND five times, which reads
    // as the customer's own boxes having vanished. Their real boxes — seventeen
    // of them, all Active — were never mentioned, because these came first.
    //
    // A rental counts only once it completed: submitted with a reference, or
    // paid. Anything short of that is an attempt, and attempts are not property.
    const completed = st?.status === "submitted" || Boolean(st?.reference) || st?.payment?.status === "paid";
    if (box && completed && !seenBoxes.has(box) && seenBoxes.size < 5) {
      seenBoxes.add(box);
      facts.boxes.push({ box, emirate });
    }
    if (!facts.preferredBranch && typeof data.branch === "string" && data.branch.trim()) facts.preferredBranch = data.branch.trim();
    if (!facts.contactPhone) {
      const phone = data.contact_phone ?? data.updated_phone;
      if (typeof phone === "string" && phone.trim()) facts.contactPhone = phone.trim();
    }
    if (!facts.contactEmail && typeof data.contact_email === "string" && data.contact_email.trim()) {
      facts.contactEmail = data.contact_email.trim();
    }
    if (st?.status === "submitted" && st.reference && facts.history.length < 6) {
      facts.history.push({
        reference: st.reference,
        journey: (st.journeyKey ?? "request").replace(/_/g, " "),
        date: r.updatedAt ? new Date(r.updatedAt).toISOString().slice(0, 10) : "",
      });
    }
  }
  return facts;
}

// Fields we treat as a returning customer's stable company profile. These are
// prefilled for a signed-in EPGL user (feedback FB-2/FB-3: account/company
// details + EID come from the customer's profile; quarterly figures come from
// IDEP/company data — the customer confirms, does not re-enter). In the absence
// of a live IDEP/Salesforce company-profile read endpoint, the profile is
// reconstructed from the customer's most recent applications (a demo stand-in
// for that feed — swap in the SF/IDEP read once the contract exposes it).
const EPGL_PROFILE_KEYS = [
  "company_name", "company_name_ar", "trade_license_number", "license_expiry_date", "postal_license_number",
  "regulator", "emirate", "region", "address_street", "po_box", "activity_codes",
  "owner_name", "owner_emirates_id", "owner_nationality", "owner_passport_no", "owner_contact_no",
  "contact_name", "contact_email", "contact_phone", "contact_designation",
  "trade_name_en", "trade_name_ar",
  "financial_year", "leviable_income_q1", "leviable_income_q2", "leviable_income_q3", "leviable_income_q4",
  "accountant_name", "accountant_email", "accountant_phone",
];

/**
 * Reconstruct a returning EPGL customer's company profile from their most recent
 * applications: merge the profile-relevant fields across their cases (most
 * recent value wins). Returns an empty object when nothing is on file so the
 * agent cleanly falls back to the documents-first flow for a brand-new customer.
 */
export async function knownEpglProfile(
  agentId: string,
  userRef: string
): Promise<Record<string, string>> {
  const rows = await getDb()
    .select({ state: cases.state })
    .from(cases)
    .innerJoin(conversations, eq(cases.conversationId, conversations.id))
    .where(and(eq(conversations.agentId, agentId), eq(conversations.userRef, userRef)))
    .orderBy(desc(cases.updatedAt))
    .limit(25);
  const profile: Record<string, string> = {};
  for (const r of rows) {
    const data = ((r.state as CaseState | null)?.data ?? {}) as Record<string, unknown>;
    for (const k of EPGL_PROFILE_KEYS) {
      if (profile[k] !== undefined) continue; // most-recent-first: first non-empty wins
      const v = data[k];
      if (v !== undefined && v !== null && v !== "") profile[k] = String(v);
    }
  }
  return profile;
}

/**
 * Server-authoritative conversation state. The client only holds a
 * conversationId; history + case live in the DB so sessions survive reloads and
 * can be resumed (PRD: partial-application retention / resume) and audited.
 */
/**
 * A client's "I am authenticated" claim is honored only while no real UAE PASS
 * integration is live (mock/dev, e2e scripts) — with real UAE PASS in
 * production, the ONLY way a conversation becomes authenticated is the UAE PASS
 * callback (markAuthenticated), which also records the verified identity.
 * Otherwise anyone could claim authenticated:true and e.g. bypass guest PII
 * redaction on integration lookups.
 */
function clientAuthClaimTrusted(): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  if (process.env.UAEPASS_MOCK === "1") return true;
  return !(process.env.UAEPASS_CLIENT_ID && process.env.UAEPASS_CLIENT_SECRET);
}

export async function getOrCreateSession(input: {
  agentId: string;
  conversationId?: string;
  locale: Locale;
  authenticated: boolean;
  userRef?: string;
}): Promise<Session> {
  const db = getDb();
  const claimedAuth = input.authenticated && clientAuthClaimTrusted();

  if (input.conversationId) {
    const conv = await db.query.conversations.findFirst({
      where: and(eq(conversations.id, input.conversationId), eq(conversations.agentId, input.agentId)),
    });
    // A conversation closed by a sign-out is never continued: whoever sends to
    // its id gets a fresh conversation, not the previous person's history.
    if (conv && !(await conversationClosed(conv.id))) {
      // Auth is sticky and server-authoritative: once a conversation is signed in
      // (UAE PASS callback sets authenticated + a session token), a later client
      // request claiming "guest" must NOT downgrade it — otherwise the next
      // message after sign-in would re-gate the journey. Client can only upgrade.
      const effectiveAuth = conv.authenticated || claimedAuth || Boolean(conv.sessionToken);
      if (effectiveAuth !== conv.authenticated || (input.userRef && conv.userRef !== input.userRef)) {
        await db
          .update(conversations)
          .set({ authenticated: effectiveAuth, userRef: input.userRef ?? conv.userRef })
          .where(eq(conversations.id, conv.id));
      }
      const caseRow = await db.query.cases.findFirst({ where: eq(cases.conversationId, conv.id) });
      const history = await db
        .select({ role: messages.role, content: messages.content, at: messages.createdAt })
        .from(messages)
        .where(eq(messages.conversationId, conv.id))
        .orderBy(asc(messages.createdAt));

      /**
       * AND A SESSION NOBODY SIGNED OUT OF STILL ENDS.
       *
       * The whole of the reported problem is above this line: `effectiveAuth`
       * only ever goes up. Once signed in, a conversation stayed signed in for
       * good, and its id sits in that browser's localStorage — so the next
       * person at that machine picked up the customer's verified identity.
       *
       * The APPLICATION is not touched. Only who is holding it: the token, the
       * flag, the identity and the verified values go, exactly as a deliberate
       * sign-out clears them, and everything they had filled in is still there
       * when they sign in again.
       */
      let expiredAs: SessionExpiry | null = null;
      if (effectiveAuth) {
        const stampedAt = (caseRow?.state as CaseState | undefined)?.data?.[AUTH_AT_KEY];
        expiredAs = sessionExpired({
          /**
           * NO STAMP MEANS NO ABSOLUTE CLOCK, not "use the conversation's".
           *
           * This read `conv.createdAt` as the fallback, which is when the CHAT
           * was opened and not when anybody signed in. A customer who had a tab
           * open since yesterday, then signed in, was past the twelve-hour limit
           * the instant they arrived — signed out on the very next turn, having
           * just signed in, with no way to tell why.
           *
           * Absent, the limit simply does not apply and the session is judged on
           * idleness alone, which is what every conversation predating the stamp
           * gets and is already the documented behaviour.
           */
          signedInAt: typeof stampedAt === "string" ? new Date(stampedAt) : null,
          lastActivityAt: history.at(-1)?.at ?? conv.createdAt,
        });
        if (expiredAs) {
          await signOutConversation(conv.id).catch(() => undefined);
          await audit({
            agentId: input.agentId,
            conversationId: conv.id,
            actor: "system",
            action: "session_expired",
            payload: { reason: expiredAs },
          }).catch(() => undefined);
        }
      }
      const stored = expiredAs ? {} : readSessionToken(conv.sessionToken);
      return {
        conversationId: conv.id,
        caseId: caseRow!.id,
        state: expiredAs ? withoutIdentity(caseRow!.state) : caseRow!.state,
        history: history
          .filter((m) => m.role === "user" || m.role === "assistant")
          .map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
        sessionToken: stored.token,
        sessionTokenKind: stored.kind,
        authenticated: effectiveAuth && !expiredAs,
        // The identity goes with the session. Honouring the client's userRef here
        // would hand the next person the customer's subject back on the very
        // request that expired it.
        userRef: expiredAs ? undefined : input.userRef ?? conv.userRef ?? undefined,
        expired: expiredAs ?? undefined,
      };
    }
  }

  // New session.
  const [conv] = await db
    .insert(conversations)
    .values({
      agentId: input.agentId,
      locale: input.locale,
      authenticated: claimedAuth,
      userRef: input.userRef,
    })
    .returning();
  const [caseRow] = await db
    .insert(cases)
    .values({ conversationId: conv!.id, agentId: input.agentId, state: emptyCase() })
    .returning();
  return { conversationId: conv!.id, caseId: caseRow!.id, state: caseRow!.state, history: [], authenticated: claimedAuth, userRef: input.userRef };
}

export async function appendMessage(
  conversationId: string,
  role: "user" | "assistant" | "tool" | "system",
  content: string,
  meta: Record<string, unknown> = {}
) {
  if (!content) return;
  await getDb().insert(messages).values({ conversationId, role, content, meta });
}

export async function saveCase(caseId: string, state: CaseState) {
  await getDb().update(cases).set({ state, updatedAt: new Date() }).where(eq(cases.id, caseId));
}

/**
 * Case data keys written DURING a turn by something that is not the engine.
 *
 * A turn ends with ONE blind write of the whole jsonb blob, built from the
 * state the engine loaded before the turn ran. Anything mutateCase wrote in
 * between is in the row and NOT in that blob, so the save silently erases it.
 * The row lock below cannot help: there is no concurrent writer to queue
 * behind. An older snapshot simply lands on top a second later.
 *
 * That is how LR-54052 was lost on 22 October. The application id came back on
 * Salesforce's composite response and was written at 12:11:53 — the
 * epgl_application_id audit row proves it ran — then the turn ended and took it
 * away again. Their seven status pushes for that application all answered
 * unknown_application, because the endpoint keys on the id the case no longer
 * carried, and the applicant was never told their licence had been issued.
 *
 * These keys are facts about the outside world: an id Salesforce minted, an
 * email that has gone, documents already pushed. The engine never sets them and
 * so has no opinion to overwrite them with — restoring them cannot lose a
 * deliberate change, only an accidental erasure.
 */
export const MID_TURN_DATA_KEYS = [
  "application_id",
  "__viban_finance_notified_at",
  "__sf_documents_sent",
  // EPGL_ADVICE_KEY in lib/epgl20Payment — the payment advice Salesforce raised
  // when the card was opened, written by request_payment and read minutes later
  // by whichever path sees the money settle. Spelled out rather than imported:
  // this module is imported by nearly everything, and that one does the
  // importing. test-epgl-2.0-payment-2026-10-27 holds the two together.
  "__epgl_payment_advice",
] as const;

/**
 * `next` as the turn built it, with any mid-turn facts the row has and it lacks.
 *
 * Only ever ADDS: a key the turn carries wins, so a value the engine genuinely
 * updated is still the one that is saved.
 */
export function withMidTurnWrites(fresh: CaseState, next: CaseState): CaseState {
  // A case started over this turn (startOver) is not missing the old order's
  // facts — it is rid of them. Restoring them would carry the old application
  // id into the new one.
  const started = (next.data as Record<string, unknown> | undefined)?.[CASE_STARTED_KEY];
  if (started && started !== (fresh.data as Record<string, unknown> | undefined)?.[CASE_STARTED_KEY]) return next;
  const restored: Record<string, unknown> = {};
  for (const k of MID_TURN_DATA_KEYS) {
    if (next.data?.[k] === undefined && fresh.data?.[k] !== undefined) restored[k] = fresh.data[k];
  }
  if (!Object.keys(restored).length) return next;
  return { ...next, data: { ...next.data, ...restored } };
}

/**
 * DOCUMENTS UPLOADED WHILE THE TURN WAS RUNNING (28 Dec 2026).
 *
 * The phone (QR hand-off) uploads on its own while the desktop's turn is still
 * answering the previous upload. The front of a representative's ID landed, the
 * proactive turn started, the back landed 28 seconds later — and the turn's end
 * saved the documents list it had loaded before the back existed. The back was
 * in the documents table and gone from the case, so the chat never moved on and
 * the customer uploaded it again from the PC.
 *
 * A turn may change documents itself (record_document, a rejection), so the row
 * does not simply win. Per key: when the row differs from what the turn STARTED
 * with and the turn left that key as it found it, the row's copy is kept.
 * Returns `next` untouched when nothing was restored.
 */
export function withMidTurnDocuments(start: CaseState, fresh: CaseState, next: CaseState): CaseState {
  const sig = (d: CaseState["documents"][number] | undefined) => (d ? JSON.stringify(d) : "");
  const startBy = new Map((start.documents ?? []).map((d) => [d.key, d]));
  const nextBy = new Map((next.documents ?? []).map((d) => [d.key, d]));
  let changed = false;
  const merged = new Map(nextBy);
  for (const d of fresh.documents ?? []) {
    const before = sig(startBy.get(d.key));
    if (sig(d) === before) continue; // nobody else touched it
    if (sig(nextBy.get(d.key)) !== before) continue; // the turn changed it too: the turn's word stands
    merged.set(d.key, d);
    changed = true;
  }
  if (!changed) return next;
  return { ...next, documents: [...merged.values()] };
}

/**
 * Read-modify-write the case under a row lock.
 *
 * A plain getCase() → mutate → saveCase() loses concurrent work: the case is one
 * jsonb blob, so whoever saves last overwrites the other's changes with a state
 * they read before it existed. That is not theoretical — uploading a second
 * document while the first was still being read by the vision model (several
 * seconds) silently un-uploaded the first, and the agent then asked for it again.
 *
 * `mutate` runs INSIDE the transaction against the freshest state, so parallel
 * uploads queue on the lock and each sees the previous one's result.
 */
export async function mutateCase(
  caseId: string,
  mutate: (state: CaseState) => CaseState
): Promise<CaseState> {
  return await getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ state: cases.state })
      .from(cases)
      .where(eq(cases.id, caseId))
      .for("update");
    if (!row) throw new Error("case_not_found");
    const next = mutate(row.state as CaseState);
    await tx.update(cases).set({ state: next, updatedAt: new Date() }).where(eq(cases.id, caseId));
    return next;
  });
}

export async function audit(input: {
  agentId?: string;
  conversationId?: string;
  actor: "user" | "agent" | "system";
  action: string;
  payload?: Record<string, unknown>;
}) {
  await getDb().insert(auditLog).values({
    agentId: input.agentId,
    conversationId: input.conversationId,
    actor: input.actor,
    action: input.action,
    payload: input.payload ?? {},
  });
}

/**
 * Has this exact thing already been recorded for this conversation?
 *
 * For work that must happen once and can be reached from several directions.
 * The EPGL payment notification is the case in point: the gateway webhook, the
 * client's status poll and the reconcile sweep can each be the one that learns a
 * payment settled, and Salesforce should hear about it once.
 *
 * Matched on the payload's `reference` rather than the row alone, so a second
 * payment on the same conversation -- a reissued link, a retry after a decline
 * -- is still notified.
 */
export async function auditSeen(
  conversationId: string,
  action: string,
  reference: string
): Promise<boolean> {
  const row = await getDb()
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.conversationId, conversationId),
        eq(auditLog.action, action),
        sql`${auditLog.payload} ->> 'reference' = ${reference}`
      )
    )
    .limit(1);
  return row.length > 0;
}

/** Fetch the active case for a conversation (used by the upload route). */
export async function getCase(conversationId: string) {
  const row = await getDb().query.cases.findFirst({ where: eq(cases.conversationId, conversationId) });
  if (!row) return null;
  return { caseId: row.id, agentId: row.agentId, state: row.state };
}

export interface InboxItem {
  id: string;
  locale: string;
  authenticated: boolean;
  createdAt: string;
  agentName: string | null;
  agentSlug: string | null;
  primary: string | null;
  lastMessage: string | null;
  lastRole: string | null;
  messageCount: number;
}

/** Conversation list for the Messenger-style admin inbox. */
export async function listConversations(limit = 60): Promise<InboxItem[]> {
  // Scoped accounts see the conversations of their own agents and no others.
  const scope = await currentScope();
  const only = scope ? sql`WHERE a.slug IN (${sql.join(scope.map((s) => sql`${s}`), sql`, `)})` : sql``;
  const res = await getDb().execute(sql`
    SELECT c.id, c.locale, c.authenticated, c.created_at AS "createdAt",
      a.name AS "agentName", a.slug AS "agentSlug",
      a.definition->'theme'->'colors'->>'primary' AS primary,
      (SELECT m.content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS "lastMessage",
      (SELECT m.role FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS "lastRole",
      (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id)::int AS "messageCount"
    FROM conversations c LEFT JOIN agents a ON a.id = c.agent_id
    ${only}
    ORDER BY c.created_at DESC LIMIT ${limit}
  `);
  // drizzle neon-serverless returns { rows }
  return ((res as unknown as { rows?: InboxItem[] }).rows ?? (res as unknown as InboxItem[])) ?? [];
}

/** Full detail for the inbox thread + profile panel (admin-only). */
export async function adminConversationDetail(id: string) {
  const db = getDb();
  const conv = await db.query.conversations.findFirst({ where: eq(conversations.id, id) });
  if (!conv) return null;
  const agent = conv.agentId ? await db.query.agents.findFirst({ where: eq(agents.id, conv.agentId) }) : null;
  // A conversation reached by its id directly is still that agent's, so the
  // scope decides here as it does in the list.
  const scope = await currentScope();
  if (scope && !(agent?.slug && scope.includes(agent.slug))) return null;
  const caseRow = await db.query.cases.findFirst({ where: eq(cases.conversationId, id) });
  const msgs = await db
    .select({ role: messages.role, content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.conversationId, id))
    .orderBy(asc(messages.createdAt));
  const auditRows = await db
    .select({ action: auditLog.action, actor: auditLog.actor, payload: auditLog.payload, createdAt: auditLog.createdAt })
    .from(auditLog)
    .where(eq(auditLog.conversationId, id))
    .orderBy(desc(auditLog.createdAt));
  return {
    id: conv.id,
    locale: conv.locale,
    authenticated: conv.authenticated,
    userRef: conv.userRef,
    createdAt: conv.createdAt,
    agent: agent
      ? { name: agent.name, slug: agent.slug, primary: (agent.definition as { theme?: { colors?: { primary?: string } } })?.theme?.colors?.primary ?? "#344456" }
      : null,
    case: caseRow?.state ?? null,
    messages: msgs.filter((m) => m.role === "user" || m.role === "assistant"),
    audit: auditRows,
  };
}

/** For the status/resume endpoint. */
export async function loadConversation(conversationId: string) {
  const db = getDb();
  const conv = await db.query.conversations.findFirst({ where: eq(conversations.id, conversationId) });
  if (!conv) return null;
  const caseRow = await db.query.cases.findFirst({ where: eq(cases.conversationId, conv.id) });
  // Closed by a sign-out: not served again (see closeConversation).
  if ((caseRow?.state as CaseState | undefined)?.data?.[CLOSED_AT_KEY]) return null;
  const history = await db
    // createdAt so a resumed transcript carries the same times the live one does.
    .select({ role: messages.role, content: messages.content, meta: messages.meta, createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.conversationId, conv.id))
    .orderBy(asc(messages.createdAt));
  return { conversation: conv, case: caseRow?.state ?? emptyCase(), messages: history };
}
