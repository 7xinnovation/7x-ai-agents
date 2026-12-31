import type Anthropic from "@anthropic-ai/sdk";
import { personMatches } from "./docIdentity";
import { getDb, agentIntegrations } from "@dialog/db";
import { and, eq, desc } from "drizzle-orm";
import type { ApiOperation } from "./openapi";
import { encryptSecret, decryptSecret, isEncrypted } from "./crypto";
import { redactGuestPII } from "./pii";
import { withoutFileBytes } from "./fileBytes";
import { log } from "./logger";

/**
 * WHAT A FAILED CALL IS, AND WHAT IT IS NOT.
 *
 * EPGL, 30 October 2026. A 2.0 submission failed, a customer asked "what is the
 * technical issue", and the assistant answered with Emirates Post's internals.
 *
 * What Salesforce actually returned, in `api_calls` (09:52:24):
 *
 *   Rolled back due to allOrNone=true: Invalid value was provided for
 *   "UAE PASS Assurance Level". Please send a valid value. | Unhandled
 *   processing error: No contact found for Signatory_UAE_PASS_Id
 *   "<the applicant's id>". Send the signatory in a User item first. |
 *   Class.NewRegulationApiAdapter.enrichRequest: line 88, column 1 …
 *
 * What the customer was told: that EPGL's system "requires a UAE PASS assurance
 * level value to be passed with the application", that assurance levels "are
 * set when you authenticate" and "confirm the strength of the identity
 * verification done at sign-in (basic, enhanced, etc.)", and that this was "a
 * configuration issue between this assistant and EPGL's backend".
 *
 * Note what that is and is not. The term was real — it came from Salesforce.
 * Everything built on top of it did not: where the value comes from, what the
 * levels mean, their names, and which of the two systems is at fault are
 * nowhere in that body. One line of a real error became a paragraph of
 * confident explanation, handed to an applicant who had asked a question none
 * of it answered.
 *
 * So the body still reaches the model, because it is what decides what to DO —
 * a duplicate, an expired licence, "No License found for this Account" all
 * change the next move and some of them the customer genuinely needs told. What
 * changes is that it now arrives labelled: material for the decision, not a
 * passage to paraphrase, and never a licence to explain a cause it does not
 * state. Everything is written to `api_calls` in full, which is where a real
 * diagnosis is made — this one took one query.
 */
/** The first words of a write that timed out; other notes key off it. */
const TIMED_OUT_UNKNOWN = "TIMED OUT WITH THE OUTCOME UNKNOWN.";

const FAILURE_PREFACE =
  "SYSTEM DETAIL — FOR YOUR DECISION, NOT FOR THE CUSTOMER. What follows is Emirates Post's own internal output. " +
  "Use it to work out what to do and to tell the customer, in ordinary words, what it means for them and what happens next. " +
  "Do NOT put its mechanics in front of them: no field, parameter or object names, no endpoint or tool name, no status code, " +
  "no stack trace, and nothing about configuration, integrations, APIs, tokens or which system is at fault. " +
  "Do NOT explain anything this body does not actually state. A term you recognise is not permission to describe what it means, " +
  "where it comes from, what its values are or whose fault it is: one line of a real error became a paragraph of invented " +
  "explanation that way, and it read as authoritative because the rest of it was true. " +
  "If it says something about THEIR application that they could act on, say that plainly in their own terms. " +
  "If it does not, say the application could not be submitted, give them the reference, and tell them who picks it up — and stop there.";
import { recordApiCall, trackedFetch } from "./apiCallLog";
import {
  isEpglCompositeTool,
  createsApplication,
  withDatedDocuments,
  capDocumentItems,
  withEpglDocumentFiles,
  withEpglDocumentItems,
  documentOutcomes,
  documentKeysByReference,
  documentOutcomesByReference,
  contentVersionMultipart,
  applicationIdFrom,
  type EpglCaseFile,
} from "./epglComposite";

/** Who a hand-written call belongs to, for the admin's API Logs page. */
type LogCtx = { agentId?: string; conversationId?: string; environment?: string };
import {
  withoutForeignApplicationId,
  maskForeignApplicationRefs,
  isTwoZeroDuplicateCheck,
  FOREIGN_REFS_NOTE,
} from "./epglCrossOrg";
import { withoutInternalStatusFields } from "./epglStatusFields";
import { simulateNxnMockOp, stagingTestBoxNumbers } from "./mockPersona";
import { audit } from "./conversation";
import { regionsFor, exactRegion, searchRegions } from "./epRegions";
import { parseHours, openNow } from "./branchHours";
import { prepareBranches, poBoxHallNotice, type BranchRow } from "./branchList";
import type { HallRef } from "./hallNotice";
import { rentalTotal, bundlePeriods, describePeriods, periodSavings, describeSavings, registrationFee, type BundlePeriod } from "./rentalTotal";
import { registrationFees, observedRents, observedServices, rememberFees, feesInSelectResponse, rentInSelectResponse, rentKey } from "./registrationFees";
import { gatewayOrderState } from "./gatewayOrder";
import { renewalChoices, upgradesAmong, describeBundle, type RenewalBundle } from "./renewalBundles";
import { isManagementPath, boxNumberIn, mayManage } from "./boxOwnership";
import { withEpglFieldNames, postalActivityCodes, epglLicenceItemCreates, withLicenceRegion, withoutLatinArabicNames } from "./epglFields";

export type EnvKey = "staging" | "production";

export type AuthType = "none" | "bearer" | "apiKey" | "uaepass_test" | "uaepass_live" | "oauth2_cc";

export interface EnvSpec {
  specUrl: string;
  baseUrl: string;
  // uaepass_test: use the stored token (authValue) as the session bearer.
  // uaepass_live: use the UAE PASS session token forwarded by the embedding site.
  // oauth2_cc: OAuth2 client-credentials (e.g. Salesforce External Client App) —
  //   authValue holds the client SECRET (encrypted); oauthClientId/oauthTokenUrl
  //   below complete the grant. Tokens are fetched + cached server-side.
  authType: AuthType;
  authValue: string | null;
  authHeader: string | null;
  // OAuth2 client-credentials fields (authType "oauth2_cc" only).
  oauthClientId?: string | null;
  oauthTokenUrl?: string | null;
  // Gateway/app API key sent on EVERY request (e.g. NXN guest APIs require an
  // X-API-KEY header). Independent of the per-user session above; both can apply.
  apiKey?: string | null;
  apiKeyHeader?: string | null; // defaults to "X-API-KEY"
  operations: ApiOperation[];
}

export interface IntegrationRow {
  id: string;
  name: string;
  enabled: boolean;
  environments: Partial<Record<EnvKey, EnvSpec>>;
}

export async function listIntegrations(agentId: string): Promise<IntegrationRow[]> {
  const rows = await getDb()
    .select()
    .from(agentIntegrations)
    .where(eq(agentIntegrations.agentId, agentId))
    .orderBy(desc(agentIntegrations.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    environments: (r.environments ?? {}) as Partial<Record<EnvKey, EnvSpec>>,
  }));
}

/** Mask an integration's stored secrets before sending to the admin UI (never leak tokens). */
export function maskIntegrations(rows: IntegrationRow[]): IntegrationRow[] {
  return rows.map((r) => ({
    ...r,
    environments: Object.fromEntries(
      Object.entries(r.environments).map(([k, spec]) => [
        k,
        spec ? { ...spec, authValue: spec.authValue ? "••••••••" : null } : spec,
      ])
    ) as IntegrationRow["environments"],
  }));
}

/** Add or replace one environment's spec on an integration (matched by name). */
export async function upsertEnvironment(agentId: string, name: string, env: EnvKey, spec: EnvSpec) {
  const db = getDb();
  const existing = (await listIntegrations(agentId)).find((i) => i.name.toLowerCase() === name.toLowerCase());
  // Encrypt secrets at rest (PRD: encryption at rest for integration tokens).
  // A masked placeholder means "keep the existing secret" (admin re-save).
  const prev = existing?.environments[env];
  const authValue = spec.authValue === "••••••••" ? (prev?.authValue ?? null) : encryptSecret(spec.authValue);
  const apiKey = spec.apiKey === "••••••••" ? (prev?.apiKey ?? null) : encryptSecret(spec.apiKey);
  spec = { ...spec, authValue, apiKey };
  if (existing) {
    const environments = { ...existing.environments, [env]: spec };
    await db.update(agentIntegrations).set({ environments }).where(eq(agentIntegrations.id, existing.id));
    return existing.id;
  }
  const [row] = await db
    .insert(agentIntegrations)
    .values({ agentId, name, environments: { [env]: spec }, enabled: true })
    .returning();
  return row!.id;
}

export async function setIntegrationEnabled(agentId: string, id: string, enabled: boolean) {
  await getDb().update(agentIntegrations).set({ enabled }).where(and(eq(agentIntegrations.id, id), eq(agentIntegrations.agentId, agentId)));
}

export async function deleteIntegration(agentId: string, id: string) {
  await getDb().delete(agentIntegrations).where(and(eq(agentIntegrations.id, id), eq(agentIntegrations.agentId, agentId)));
}

/** Remove a single environment from an integration (deletes the integration if none left). */
export async function deleteEnvironment(agentId: string, id: string, env: EnvKey) {
  const it = (await listIntegrations(agentId)).find((i) => i.id === id);
  if (!it) return;
  const environments = { ...it.environments };
  delete environments[env];
  if (Object.keys(environments).length === 0) return deleteIntegration(agentId, id);
  await getDb().update(agentIntegrations).set({ environments }).where(and(eq(agentIntegrations.id, id), eq(agentIntegrations.agentId, agentId)));
}

const prefix = (name: string) => name.replace(/[^a-zA-Z0-9]/g, "").slice(0, 14).toLowerCase() || "api";

/**
 * Did a box-availability response actually carry any box numbers? Used to decide
 * whether the staging test set is needed — so a working upstream response (even a
 * shape we do not fully parse) always wins over the fallback.
 */
function hasBoxNumbers(result: string): boolean {
  const body = result.slice(result.indexOf("\n") + 1);
  if (!/^HTTP 2/.test(result)) return false;
  try {
    const json = JSON.parse(body);
    let found = false;
    const walk = (v: unknown, depth: number) => {
      if (found || depth > 5 || v === null) return;
      if (Array.isArray(v)) {
        // A non-empty array of box-shaped entries (or bare numbers) counts.
        if (v.length && v.some((x) => typeof x === "string" || typeof x === "number" || (x && typeof x === "object"))) found = true;
        for (const x of v) walk(x, depth + 1);
        return;
      }
      if (typeof v === "object") for (const x of Object.values(v as Record<string, unknown>)) walk(x, depth + 1);
    };
    // Only look under keys that would hold the list, so an error envelope with a
    // populated "errors" array is not mistaken for availability.
    for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
      if (/^(payload|data|result|freeboxes|availableboxnumbers|boxes)$/i.test(k)) walk(v, 0);
    }
    return found;
  } catch {
    return false;
  }
}

/**
 * Login/token operations are callable WITHOUT an existing session — they are how
 * a session is obtained (e.g. UAE PASS-independent OTP: passwordLessToken →
 * verifyPasswordLessToken). Everything else is "protected" and needs a session.
 */
function isAuthOperation(op: ApiOperation): boolean {
  return /(^|\/)(token|login|sign-?in|authenticate|auth|otp|passwordless)/i.test(op.path) || /token|login|otp|passwordless/i.test(op.toolName);
}

/** Best-effort extraction of a session/bearer token from a JSON response body. */
export function extractSessionToken(body: string): string | null {
  let json: unknown;
  try { json = JSON.parse(body); } catch { return null; }
  const KEY = /(access_?token|session_?token|id_?token|auth_?token|bearer|^token$|jwt)/i;
  let found: string | null = null;
  const walk = (v: unknown, depth: number) => {
    if (found || depth > 4 || v === null || typeof v !== "object") return;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (found) return;
      if (typeof val === "string" && KEY.test(k) && val.length >= 20) { found = val; return; }
      if (typeof val === "object") walk(val, depth + 1);
    }
  };
  walk(json, 0);
  return found;
}

/**
 * Build Claude tools + executor for the agent's ACTIVE environment. Each enabled
 * integration that has a spec for `activeEnv` contributes its operations.
 *
 * Session tokens (auth). These are NOT interchangeable (FB-1485):
 *  - `sessionToken`  : a BACKEND session for THIS conversation (e.g. minted by the
 *                      OTP/passwordless flow on a previous turn). Valid bearer for
 *                      any token-auth integration.
 *  - captured at runtime: if a login op returns a backend token mid-turn, it is
 *                      captured and reused for subsequent protected calls;
 *                      `getCapturedToken()` lets the caller persist it.
 *  - `uaePassToken`  : a UAE PASS OIDC access token. It proves IDENTITY, it is not a
 *                      backend API session, so it is only sent to integrations that
 *                      declare authType "uaepass_live". Sending it to an integration
 *                      holding its own service token (authType "uaepass_test") made
 *                      every Emirates Post call 401 and the agent then asked an
 *                      already-signed-in customer to sign in again.
 */
/**
 * One key for a company, whichever way it is named.
 *
 * The model rewrites a licence number ("CN-1234567" / "CN 1234567") and a company
 * name ("PRINCIPLE EXPRESS CARGO L.L.C" / "Principle Express Cargo LLC") on the
 * way through, so the two sides of this comparison are flattened to letters and
 * digits before they meet.
 */
/**
 * A request body fit to keep.
 *
 * An upload carries a base64 file -- megabytes of it -- and there is nothing to
 * learn from the bytes, only from the fact and the name. Anything long enough to
 * be a document is replaced by its size.
 */
function auditableInput(input: unknown): unknown {
  const MAX = 400;
  const walk = (v: unknown, depth = 0): unknown => {
    if (depth > 6) return "…";
    if (typeof v === "string") return v.length > MAX ? `<${v.length} chars omitted>` : v;
    if (Array.isArray(v)) return v.slice(0, 40).map((x) => walk(x, depth + 1));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val, depth + 1);
      return out;
    }
    return v;
  };
  return walk(input ?? {});
}

/**
 * The box halls in a conversation's branch list, remembered across turns.
 *
 * The list is fetched in the turn the branches are shown; the customer picks one
 * in the NEXT turn, by which time the annotated rows are long gone. That is why
 * the hall notice never appeared for Naif: nothing that could recognise a hall
 * still existed at the moment one was chosen. So the halls outlive their turn.
 */
/**
 * How long a customer needs before "have you paid?" is a fair question.
 *
 * Measured, not chosen: today's settled payments were confirmed after the
 * customer had finished, and every "not paid" answer came from a check made
 * 26-57 seconds after the order was created -- while they were still typing.
 */
const PAYMENT_SETTLE_GRACE_MS = 75_000;

/** How many times we have asked about one order's payment, so the answer stops repeating. */
const paymentChecks = new Map<string, number>();

/**
 * The rental end dates Emirates Post offered, remembered across turns.
 *
 * Same shape as the halls: the durations are fetched in one turn and the box is
 * reserved in a later one, so by the time the term matters the list is gone —
 * and the correction that exists to reserve the right term had nothing to
 * correct against. 15:53: a two-year choice reserved for one year, again.
 */
const expiryMemory = new Map<string, { at: number; byBundle: Record<string, string[]> }>();
/** The published term prices per bundle, for the turn the durations are shown in. */
const priceBookMemory = new Map<string, { at: number; byBundle: Record<string, BundlePeriod[]> }>();

function rememberPriceBook(conversationId: string | undefined, book: Map<string, BundlePeriod[]>) {
  if (!conversationId || !book.size) return;
  if (priceBookMemory.size > 500) for (const [k, v] of priceBookMemory) if (Date.now() - v.at > HALL_TTL_MS) priceBookMemory.delete(k);
  priceBookMemory.set(conversationId, { at: Date.now(), byBundle: Object.fromEntries(book) });
}

function recallPriceBook(conversationId: string | undefined): Map<string, BundlePeriod[]> {
  if (!conversationId) return new Map();
  const hit = priceBookMemory.get(conversationId);
  if (!hit || Date.now() - hit.at > HALL_TTL_MS) return new Map();
  return new Map(Object.entries(hit.byBundle));
}

function rememberExpiryDates(conversationId: string | undefined, byBundle: Map<string, string[]>) {
  if (!conversationId || !byBundle.size) return;
  if (expiryMemory.size > 500) for (const [k, v] of expiryMemory) if (Date.now() - v.at > HALL_TTL_MS) expiryMemory.delete(k);
  expiryMemory.set(conversationId, { at: Date.now(), byBundle: Object.fromEntries(byBundle) });
}

function recallExpiryDates(conversationId: string | undefined): Map<string, string[]> {
  if (!conversationId) return new Map();
  const hit = expiryMemory.get(conversationId);
  if (!hit || Date.now() - hit.at > HALL_TTL_MS) return new Map();
  return new Map(Object.entries(hit.byBundle));
}

/**
 * Branch name to officeId, remembered across turns.
 *
 * `myHomeProfile.deliveryOfficeID` is the branch the customer picked, and the
 * only place we ever learned it was a FreeBoxes call made with a numeric
 * officeId. Teaching the model to ask for MyHome boxes by EMIRATE — which is
 * correct, and is what makes the boxes appear at all — removed that. 6 Sep: a
 * MyHome save went out with no deliveryOfficeID and Emirates Post answered 173
 * MYHOME_ADDDRESS_NOT_FOUND, which names the address and not the missing field.
 *
 * The branch list carries both, so it is read from there instead.
 */
/**
 * How to write a branch's name, in the language the conversation is in.
 *
 * Emirates Post send BOTH names on every row — nameEn and nameAr — and until
 * 10 September this note asked for nameEn and said nothing about the other one.
 * That rule was written for a real bug (a branch renamed to "Sharjah Industrial
 * Zone Branch", which exists nowhere in their data) and it fixed that bug, and
 * in an Arabic conversation it did this instead:
 *
 *   - the cards and buttons came back in English, to a customer who had just
 *     written to say she is elderly and cannot read English;
 *   - and where the model wanted Arabic prose anyway it had no Arabic name to
 *     copy, so it made one: «الرشيدية» for a branch Emirates Post call
 *     «مكتب بريد الراشدية», in one turn, and «الراشدية» in the next.
 *
 * Both faults are the same missing sentence. The rule was never "use English",
 * it was "use THEIR name" — and which of their two names is theirs depends on
 * the language the customer is being answered in.
 */
function branchNameRule(locale?: string): string {
  const shared =
    " These are Emirates Post's own branch names and the customer will see them again at the counter, on their receipt and in the portal. Do not reorder the words, do not add one, do not drop the \"NXN - \" prefix and do not tidy the spacing -- on 10 September \"NXN - Industrial Sharjah Branch\" was shown as \"Sharjah Industrial Zone Branch\", a branch that does not exist under that name anywhere in this list." +
    " NEVER TRANSLATE, TRANSLITERATE OR SHORTEN A BRANCH NAME YOURSELF, in either language. Every branch here carries both spellings; use the one for this conversation and copy it character for character.";
  if (locale === "ar") {
    return (
      "\n\nTHIS CONVERSATION IS IN ARABIC, SO NAME EVERY BRANCH BY ITS nameAr, EXACTLY AS IT IS WRITTEN HERE — on the cards, in the buttons you offer and in your prose, including the sentence that introduces the list." +
      shared +
      " On 10 September a branch was announced as \"فرع الرشيدية\"; the row says \"مكتب بريد الراشدية\" and that is the only spelling that exists. If a row has no nameAr, use its nameEn unchanged rather than inventing one."
    );
  }
  return (
    "\n\nUSE EACH BRANCH'S nameEn EXACTLY AS IT IS WRITTEN HERE, on the cards, in your prose and in the buttons you offer." +
    shared
  );
}

const branchDirectory = new Map<string, { at: number; byName: Record<string, string>; byId: Record<string, string> }>();

function rememberBranches(
  conversationId: string | undefined,
  rows: { officeId?: unknown; nameEn?: unknown; nameAr?: unknown }[]
) {
  if (!conversationId || !rows.length) return;
  const prev = branchDirectory.get(conversationId);
  const cur = prev?.byName ?? {};
  const ids = prev?.byId ?? {};
  for (const r of rows) {
    const id = String(r.officeId ?? "").trim();
    const name = String(r.nameEn ?? "").trim();
    if (id && name) {
      cur[name.toLowerCase()] = id;
      // The name we show the customer is the one they will hand back, and in an
      // Arabic conversation that is the ARABIC one. Indexing only nameEn meant
      // an Arabic branch never resolved to an officeId -- so a MyHome save went
      // out with no deliveryOfficeID and Emirates Post could not place the
      // delivery. Seen on staging today: a three-year MyHome at Dubai Central,
      // AED 2,155, held and never saved, three attempts, all in Arabic.
      //
      // byId keeps the English name: it is what our own notes and the audit log
      // read back, and it does not change with the customer's language.
      const ar = String(r.nameAr ?? "").trim();
      if (ar) cur[ar.toLowerCase()] = id;
      ids[id] = name;
    }
  }
  if (branchDirectory.size > 500) for (const [k, v] of branchDirectory) if (Date.now() - v.at > HALL_TTL_MS) branchDirectory.delete(k);
  branchDirectory.set(conversationId, { at: Date.now(), byName: cur, byId: ids });
}

/**
 * Every name this conversation has been shown a branch under, in both
 * languages, paired with its officeId.
 *
 * branchesShown() answers "what is branch 244 called"; this answers "which
 * branch is that name". The guard on progress lines needs the second, and needs
 * the Arabic names in it — the sentence that named the wrong branch on
 * 10 September named it in Arabic.
 */
function branchNamesShown(conversationId: string | undefined): { officeId: string; name: string }[] {
  if (!conversationId) return [];
  const hit = branchDirectory.get(conversationId);
  if (!hit || Date.now() - hit.at > HALL_TTL_MS) return [];
  return Object.entries(hit.byName).map(([name, officeId]) => ({ officeId, name }));
}

/** The branches this conversation was actually shown, as officeId -> name. */
function branchesShown(conversationId: string | undefined): Record<string, string> {
  if (!conversationId) return {};
  const hit = branchDirectory.get(conversationId);
  if (!hit || Date.now() - hit.at > HALL_TTL_MS) return {};
  return hit.byId;
}

/** The officeId for a branch the customer named, however they cased it. */
function officeIdForBranch(conversationId: string | undefined, branch: string | null | undefined): string | null {
  const name = String(branch ?? "").trim().toLowerCase();
  if (!conversationId || !name) return null;
  const hit = branchDirectory.get(conversationId);
  if (!hit || Date.now() - hit.at > HALL_TTL_MS) return null;
  if (hit.byName[name]) return hit.byName[name]!;
  // "Al Barsha" for "Al Barsha Post Office" — the customer rarely types the
  // suffix. Every Arabic branch name in this list begins "مكتب بريد" or
  // "الشبكة الوطنية", so a prefix can now match several branches where it used
  // to match one. AMBIGUITY, not length, is the test: "Naif" still resolves
  // because only one branch starts with it, and a shared Arabic prefix resolves
  // to nothing rather than confidently to the first one in the list.
  const ids = new Set(
    Object.entries(hit.byName)
      .filter(([k]) => k.startsWith(name) || name.startsWith(k))
      .map(([, id]) => id)
  );
  return ids.size === 1 ? [...ids][0]! : null;
}

const hallMemory = new Map<string, { at: number; halls: HallRef[] }>();
const HALL_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Which box numbers a customer has already been shown, per branch.
 *
 * Rental/FreeBoxes takes a bundle and a location and NOTHING ELSE — no page, no
 * offset, no cursor — so every call returns the same list. The journey shows ten
 * at a time with a "Refresh" for the next ten, and "the next ten" was left to
 * the model to work out from a payload identical to the one before it. Dubai
 * Central has 41 free boxes; a customer pressing Refresh could be shown the same
 * ten again and reasonably conclude the rest never load.
 *
 * So the pages are counted here. Keyed by conversation, bundle and branch, and
 * kept for the life of a conversation.
 */
/**
 * What we call ourselves on Emirates Post's PO Box APIs.
 *
 * Their website sends "Web"; their API team asked for a distinct value so bot
 * transactions can be identified, and added ours to their own enum:
 * `Source` = Web | Mobile | AutoRenewJobEngine | Wayn | Escher | PoBoxAIBot
 * (checked live against their production swagger, 20 October 2026).
 *
 * It must be exactly that string. "ChatBot", which this used to send, is not a
 * value their API knows. Overridable by env in case they settle on a different
 * one, so changing it is a setting rather than a deploy.
 */
const REQUEST_SOURCE = process.env.NXN_REQUEST_SOURCE || "PoBoxAIBot";

/**
 * The name their schema gives the field, which is not the same on every call:
 * the saves declare `requestSource`, a few of the card and device operations
 * declare `source`. We stamp the one THIS operation declares and nothing else —
 * every save schema is `additionalProperties: false`, so a field they did not
 * ask for is not a harmless extra, it is an invalid body.
 */
function sourceFieldOf(op: { inputSchema?: { properties?: Record<string, unknown> } }): string | null {
  const body = op.inputSchema?.properties?.body as { properties?: Record<string, unknown> } | undefined;
  const names = Object.keys(body?.properties ?? {});
  return names.find((n) => /^(request)?source$/i.test(n)) ?? null;
}

const offeredBoxMemory = new Map<string, { at: number; shown: string[] }>();
const OFFERED_TTL_MS = 2 * 60 * 60 * 1000;

/** How many box numbers a customer is shown at once. Emirates Post asked for ten. */
export const BOXES_PER_PAGE = 10;

export function nextBoxPage(
  conversationId: string | undefined,
  bundleId: string,
  locationId: string,
  all: string[]
): { page: string[]; shownBefore: number; remaining: number; exhausted: boolean } {
  const key = `${conversationId ?? "-"}|${bundleId}|${locationId}`;
  if (offeredBoxMemory.size > 500) {
    for (const [k, v] of offeredBoxMemory) if (Date.now() - v.at > OFFERED_TTL_MS) offeredBoxMemory.delete(k);
  }
  const seen = offeredBoxMemory.get(key)?.shown ?? [];
  const fresh = all.filter((b) => !seen.includes(b));
  // Every one has been offered already: start again rather than show nothing —
  // the customer is still looking for a box, and the list may itself have moved.
  const exhausted = fresh.length === 0 && all.length > 0;
  const source = exhausted ? all : fresh;
  const page = source.slice(0, BOXES_PER_PAGE);
  offeredBoxMemory.set(key, { at: Date.now(), shown: exhausted ? [...page] : [...seen, ...page] });
  return {
    page,
    shownBefore: seen.length,
    remaining: Math.max(0, source.length - page.length),
    exhausted,
  };
}

/**
 * The upgrades a renewal may offer, by bundle id.
 *
 * Renewing is the moment a customer is already thinking about the box, so it is
 * the moment to ask whether they want a better one — Emirates Post asked for the
 * MyHome customer to be offered MyHome Instant at that point, and their own
 * backend supports it: Renewal/Pricing takes a `newBundleId` with
 * `isBundleChanged: true` and prices the new bundle for the same term.
 *
 * Only moves Emirates Post has confirmed belong here. MyBox to MyHome is not one
 * of them: it turns a box collected at a branch into one delivered to a door,
 * which needs an address and a delivery office, and a renewal has neither.
 */
const RENEWAL_UPGRADES: Record<string, string> = { MYHOME3: "MYHOMEF" };

/**
 * Who is renewing the box, in English.
 *
 * Emirates Post returns these options in Arabic only — [{key:"19147",
 * value:"المالك"}, …] — so an English conversation had the model translating
 * them itself and, on 7 September, saying out loud: "'Company employee' maps to
 * key 19150." The customer has no use for that sentence and the key is not
 * theirs to see.
 *
 * The keys are Emirates Post's and are sent on the save unchanged. This is only
 * how each one is READ OUT, and a key that is not listed here keeps whatever
 * Emirates Post called it.
 */
const RENEWED_BY_EN: Record<string, string> = {
  "19147": "The owner",
  "19148": "A family member",
  "19149": "An authorised agent",
  "19150": "A company employee",
  "19151": "Someone else",
};

function rememberHalls(conversationId: string | undefined, halls: HallRef[]) {
  if (!conversationId) return;
  if (hallMemory.size > 500) for (const [k, v] of hallMemory) if (Date.now() - v.at > HALL_TTL_MS) hallMemory.delete(k);
  hallMemory.set(conversationId, { at: Date.now(), halls });
}

function recallHalls(conversationId: string | undefined) {
  if (!conversationId) return [];
  const hit = hallMemory.get(conversationId);
  if (!hit || Date.now() - hit.at > HALL_TTL_MS) return [];
  return hit.halls;
}

/**
 * How many years is a recorded duration? `2_YEAR`, "2 years", "24 months", "2".
 * Anything unreadable returns null, and the model's own date is left alone.
 */
export function durationYears(duration: string | null | undefined): number | null {
  const t = String(duration ?? "").trim().toLowerCase();
  if (!t) return null;
  const months = /(\d+)\s*_?\s*month/.exec(t);
  if (months) {
    const m = Number(months[1]);
    return Number.isFinite(m) && m > 0 && m % 12 === 0 ? m / 12 : null;
  }
  const n = /(\d+)/.exec(t);
  if (!n) return null;
  const v = Number(n[1]);
  return Number.isFinite(v) && v > 0 && v <= 20 ? v : null;
}

/**
 * The offered date that is `years` away, copied verbatim.
 *
 * Emirates Post offers 1, 2, 3, 5 and 10 years as absolute dates, and the string
 * must go back exactly as it came — recomputing one returns "Invalid date value".
 * Matched by the YEAR it lands in rather than by position, so a list that offers
 * a different set still resolves correctly, and an unmatched year returns null.
 */
export function dateForYears(dates: string[], years: number): string | null {
  const now = new Date();
  for (const d of dates) {
    const t = new Date(d);
    if (Number.isNaN(t.getTime())) continue;
    // Whole years between today and that date, rounded to the nearest year: the
    // dates sit on the anniversary, so this is exact in practice.
    const diff = (t.getTime() - now.getTime()) / (365.2425 * 24 * 60 * 60 * 1000);
    if (Math.round(diff) === years) return d;
  }
  return null;
}

/** The reservation tool in a tool map, which scopes what we have observed. */
function selectToolFor(map: Map<string, unknown>): string | undefined {
  return [...map.keys()].find((t) => /rental_select$/i.test(t));
}

/** Whole years from today to an offered expiry date, or null if it is not readable. */
export function yearsUntil(date: string, now: Date = new Date()): number | null {
  const t = new Date(date);
  if (Number.isNaN(t.getTime())) return null;
  const years = Math.round((t.getTime() - now.getTime()) / (365.2425 * 24 * 60 * 60 * 1000));
  return years >= 1 && years <= 20 ? years : null;
}

/**
 * The reservation is for one term and the customer has since chosen another.
 *
 * Reported 21 October. A customer with a box held for ONE year asked to change
 * to two. The duration card, the line items and the case all moved to two
 * years; the hold did not, because nothing called Rental/Select again. Every
 * figure downstream is computed from `hold.amount`, so the summary footed a
 * 2-year rental at AED 400 — 370 for one year plus the AED 30 courier — and the
 * payment card and the gateway order were opened for the same 400.
 *
 * The line items were right and the total was wrong, which is the worst
 * arrangement: 600 + 70 + 30 is printed directly above a total of 400, and the
 * customer who notices is the lucky one. The customer who does not pays for one
 * year and believes they bought two.
 *
 * The hold's own expiry date is what it was taken for, so the two can simply be
 * compared. Null when either is unreadable: an unknown term is not a mismatch,
 * and refusing a rental over a date we could not parse would be its own bug.
 */
export function holdTermMismatch(
  holdExpiry: string | null | undefined,
  chosenDuration: string | null | undefined,
  now: Date = new Date()
): { held: number; chosen: number } | null {
  if (!holdExpiry) return null;
  const chosen = durationYears(chosenDuration);
  if (chosen === null) return null;
  const held = yearsUntil(holdExpiry, now);
  if (held === null) return null;
  return held === chosen ? null : { held, chosen };
}

/** A priced line from Rental/Select, by service and (optionally) criteria. */
function priceOf(details: unknown, serviceType: string, criteria?: string): number | null {
  if (!Array.isArray(details)) return null;
  const row = details.find((d: Record<string, unknown>) => {
    if (String(d?.serviceType ?? "").toUpperCase() !== serviceType.toUpperCase()) return false;
    if (!criteria) return true;
    return String(d?.serviceCriteria ?? "").toUpperCase() === criteria.toUpperCase();
  }) as Record<string, unknown> | undefined;
  return typeof row?.totalAmount === "number" ? row.totalAmount : null;
}

/**
 * Take the documents OUT of the composite.
 *
 * They went in on 2 September because the portal's Documents panel lists
 * EPG_Document__c rows, not files, and LR-37176 and LR-37177 both uploaded
 * cleanly and both looked empty. A placeholder row per file fixed the panel.
 *
 * Salesforce replaced that arrangement on 15 September (contract 2.0.0, Fuad
 * Alnsour): "The Agent does not send EPG_Document__c items inside
 * compositeRequest; every file goes to API 5 as a separate call carrying the
 * file bytes as base64." Their API 5 now creates the EPG_Document__c itself,
 * matches it to the checklist entry by name, and attaches the file to it — so
 * the row and the file arrive together instead of being assembled from two
 * calls that had no key in common. The composite path still exists on their
 * side, for the DET integration that supplies a file id for them to fetch; it
 * is explicitly out of scope for us.
 *
 * So this STRIPS rather than adds. The instruction to send these rows was in
 * the journey guidance for a fortnight and a model that has read it will keep
 * emitting them; leaving one in would file a document record with no file
 * behind it, which is the empty panel again with the blame reversed.
 */
export function withoutEpglDocuments(
  input: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
  const items = Array.isArray(body.compositeRequest)
    ? (body.compositeRequest as Record<string, unknown>[])
    : [];
  if (!items.length) return input;
  const kept = items.filter((i) => !/sobjects\/EPG_Document__c$/i.test(String(i?.url ?? "")));
  if (kept.length === items.length) return input;
  body.compositeRequest = kept;
  return { ...input, body };
}

/**
 * Fill the licence request's own fields from the case, deterministically.
 *
 * The composite is composed BY THE MODEL, so which fields it carries varies run
 * to run -- and under repeated prompting it gets shorter. LR-37212's request
 * carried the emirate, region, activity codes, service, terms acceptance, the
 * amount paid and the payment reference. LR-37214, submitted after the customer
 * had to ask three times whether it was submitting, carried five fields and none
 * of those. Same journey, same data collected, a record with Payment Info empty
 * and Terms and Conditions unticked.
 *
 * These are not judgement calls: every one of them is a value already on the case
 * or a payment already settled. So they are written here rather than requested in
 * a prompt and hoped for. The model's own values win where it supplied one --
 * this fills gaps, it does not overrule.
 */
export interface EpglRequestFacts {
  emirate?: string;
  region?: string;
  activityCodes?: string;
  regulator?: string;
  termsAccepted?: boolean;
  /** What actually settled, fee included. */
  amountPaid?: number;
  /** How much of that was approved penalties rather than the licence fee. */
  penaltiesPaid?: number;
  paymentReference?: string;
  /** "gateway" or "viban" — how the applicant chose to pay. */
  paymentMethod?: string;
  /**
   * The renewal's quarterly figures, and the licence record they hang off.
   *
   * Four quarters of leviable income in the order the journey collects them —
   * q1 is the FIRST quarter of the licence period, not January.
   */
  financeQuarters?: (number | null)[];
  /** The calendar quarter the licence period starts in: "Q1".."Q4". */
  financeStartQuarter?: string;
  /** The year that starting quarter falls in. */
  financeYear?: string;
  /** Account.EPG_License__c — an ID-type lookup, never the printed number. */
  licenceRecordId?: string;
  /**
   * The Salesforce Account id EPGL's own lookup returned for this company.
   *
   * JNT's renewal, 16 September. The composite carried
   * `"Id": "0015f00000XwXwXAAV"` on the Account — an id that does not exist.
   * JNT's is 0015f00000ic9okAAA, and the lookup had returned it minutes
   * earlier. Salesforce answered "invalid cross reference id | portal account
   * owner must have a role", allOrNone rolled the whole thing back, and the
   * applicant was told EPGL had a configuration problem. EPGL did not: we sent a
   * made-up key.
   *
   * A record id is never the model's to write. Where the lookup gave us one, it
   * is stamped over whatever the composite says.
   */
  accountId?: string;
  /**
   * That account's own Name and Arabic company name, as EPGL hold them.
   *
   * 7 December 2026, staging renewal of TRAHEEL (0015f00000ic9okAAA): the
   * composite carried Name "7X TEST - DO NOT PROCESS - 20261022A" — another
   * company the signed-in person is a contact on — and EPGL refused it, rightly:
   * "A company with the same name already exists". A submission to an existing
   * record is not a rename; its names are stamped from the record.
   */
  accountName?: string;
  accountNameAr?: string;
  /**
   * The ACCOUNTANT's own email, from the case rather than from the composite.
   *
   * EPGL confirmed on 29 September that their handler matches a Contact on
   * EMAIL — "we are using email for contact to match and update". That makes
   * the address a key, not a detail: a renewal's accountant Contact sent under
   * the applicant's address does not create a second contact, it overwrites the
   * applicant's with the accountant's name.
   *
   * The two are collected separately (contact_email vs accountant_email) and the
   * guidance has said so since 15 September, which is exactly the kind of rule
   * that holds most of the time. On 24 September's renewal the accountant's
   * Contact went out carrying the applicant's address.
   */
  accountantEmail?: string;
  /**
   * The partners AS THE TRADE LICENCE NAMES THEM, in order.
   *
   * LR-37377, 15 September: the licence and the MOA both name partner 2
   * "Abdelaziz Mohamed Obaid". His Emirates ID names him "Mohamed Abdelaziz
   * Mohamed Balhaif Alnuaimi" — the same man, as UAE names routinely are — and
   * the model sent the card's version. EPGL's account now carries both, as two
   * partners, and the next submission would add a third spelling.
   *
   * The licence is the document that says who the partners of a company ARE, so
   * it is the one the partner record should agree with.
   */
  partnerNames?: (string | undefined)[];
  /**
   * Which EPGL service this request is, as constants from their spec.
   *
   * On LR-37172, a renewal that landed cleanly on 26 August, both came back
   * NULL — the model sends them on a new licence and not on a renewal, from the
   * same instruction. They are fixed per journey, so they are filled here.
   */
  serviceId?: string;
  serviceNameEn?: string;
  /** EPG_Service__c — the service RECORD, read from this environment's journey notes by epglServiceRecordId. */
  serviceRecordId?: string;
}

/**
 * The EPG_Service__c record id a journey's own notes give ("EPG_Service__c a1H…").
 *
 * A record id belongs to one Salesforce org, so it is not hard-coded: each
 * environment's journey states its own, and this reads it from there. Absent
 * when the notes do not name one, in which case nothing is filled.
 */
export function epglServiceRecordId(journey: unknown): string | undefined {
  if (!journey) return undefined;
  const m = JSON.stringify(journey).match(/EPG_Service__c[\s:'"=]{1,6}([a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?)\b/);
  return m?.[1];
}

/**
 * The quarters a licence period covers, walked forward from where it starts.
 *
 * "Q3 of 2023" followed by three more quarters is Q4 2023, Q1 2024, Q2 2024 —
 * the year rolls after Q4. This is arithmetic, which is why it is here rather
 * than in a prompt: the guidance has described the walk since 11 August and the
 * rows it describes have never once been created.
 */
/**
 * Emirates Post's renewal price lines, summed by service in the customer's words.
 * Their list splits each service by calendar year (Dec 2038 and the rest of
 * 2039 are two RENT lines); the customer wants one line per thing they pay for.
 */
export function renewalBreakdown(list: unknown): { label: string; amount: number }[] {
  if (!Array.isArray(list)) return [];
  const NAMES: Record<string, string> = { RENT: "Box rental", TIJARI: "Tijari licence", AGENT: "Representative" };
  const sums = new Map<string, number>();
  for (const l of list as Record<string, unknown>[]) {
    const amt = Number(l?.amount);
    if (!Number.isFinite(amt)) continue;
    // "I" is Inclusive: the representative the bundle includes free. It is
    // listed at its price and not charged — counting it made 3,590 read 3,690.
    if (String(l?.serviceCriteriaDesc ?? "").trim().toUpperCase() === "I") continue;
    const code = String(l?.service ?? "").toUpperCase();
    const label = NAMES[code] ?? (String(l?.serviceDesc ?? "").trim() || code || "Other");
    sums.set(label, (sums.get(label) ?? 0) + amt);
  }
  return [...sums].map(([label, amount]) => ({ label, amount: Math.round(amount * 100) / 100 }));
}

export function financePeriod(startQuarter: string, year: string, count = 4): { quarter: string; year: string }[] {
  const q0 = Number(/^Q([1-4])$/.exec(String(startQuarter).trim().toUpperCase())?.[1]);
  const y0 = Number(String(year).trim());
  if (!Number.isFinite(q0) || !Number.isFinite(y0) || y0 < 1900) return [];
  const out: { quarter: string; year: string }[] = [];
  for (let i = 0; i < count; i++) {
    const n = q0 - 1 + i;
    out.push({ quarter: `Q${(n % 4) + 1}`, year: String(y0 + Math.floor(n / 4)) });
  }
  return out;
}

export function withEpglRequestFields(
  input: Record<string, unknown> | undefined,
  facts: EpglRequestFacts
): Record<string, unknown> | undefined {
  const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
  const items = Array.isArray(body.compositeRequest)
    ? [...(body.compositeRequest as Record<string, unknown>[])]
    : [];
  if (!items.length) return input;

  /**
   * THE FIELD NAMES EPGL'S HANDLER ACTUALLY READS.
   *
   * Their Apex wrapper is not generic DML. The names in a composite item are its
   * OWN contract: `EPG_Account__c` and `EPG_Emirates_Id__c` on the User item do
   * not exist on the Salesforce User object at all, and a SOQL for either is a
   * 400 — the handler reads them out of the JSON and does its own thing with
   * them. So a near-miss on a name is not a field that gets ignored; it is a
   * field the handler never sees.
   *
   * 16 September, YI FANG TAIWAN FRUIT TEA L.L.C, three attempts: the User item
   * carried `EPG_Company__c` — right for a partner, wrong for the applicant —
   * and every attempt came back "Value does not exist or does not match filter
   * criteria." with all seven records rolled back. Nothing in that message names
   * a field, so the model retried by guessing at picklists and got nowhere. With
   * the one key renamed and nothing else changed, the same payload submits.
   *
   * Members__c is the quieter half of the same problem. `EPG_Role__c`,
   * `EPG_Nationality__c` and `EPG_Name_Arabic__c` do not exist on that object
   * either, but there the handler does NOT fail — it writes the row with a name
   * and an account and silently drops the rest. Every licence member this agent
   * has recorded landed with their role and nationality missing. The object's
   * real fields are the DUL_ ones, and sending those was verified to land.
   *
   * Names are not the model's to get right by memory: it composes the payload
   * from guidance, and guidance drifts. Corrected here, where it is one map.
   */
  /**
   * THE DESIGNATIONS THEIR PICKLIST ACTUALLY ACCEPTS (2026-09-29).
   *
   * Sent by EPGL after a submission was rolled back by their own flow —
   * "Populating the primary contact information on account contact_2" —
   * with INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST: Designation: bad value for
   * restricted picklist field: Applicant.
   *
   * A restricted picklist fails the WHOLE composite under allOrNone, so a
   * designation the model reaches for reasonably — "Applicant" is the obvious
   * word for the person applying — loses every record in the submission. They
   * may add Applicant to the list; until they do, a value that is not on it is
   * dropped rather than sent. A contact with no designation is recorded; a
   * composite that rolls back is not.
   */
  const DESIGNATIONS = [
    "Manager",
    "Owner",
    "Accountant",
    "General Manager",
    "Finance Manager",
    "External Auditor",
    "Agent",
    "Sponsor",
    "Partner",
  ];
  const designation = (raw: unknown): string | undefined => {
    // Multi-select: their own reads split on ";", so each part is judged alone.
    const kept = String(raw ?? "")
      .split(";")
      .map((part) => DESIGNATIONS.find((d) => d.toLowerCase() === part.trim().toLowerCase()))
      .filter((d): d is string => Boolean(d));
    return kept.length ? [...new Set(kept)].join(";") : undefined;
  };

  let patched0 = false;
  const RENAME: Record<string, Record<string, string>> = {
    User: { EPG_Company__c: "EPG_Account__c" },
    /**
     * The same rename, on the object it drifted to next (2026-09-29).
     *
     * TRAHEEL's renewal, 12:19: the Contact item went out carrying
     * `EPG_Company__c`, and the composite came back with "Value does not exist
     * or does not match filter criteria" — the identical message this exact
     * field name produced on the User item on 16 September. The payload EPGL
     * reviewed from 24 September had `EPG_Account__c` on the Contact and got
     * past this error to a different one, so the working name is not in doubt.
     *
     * `EPG_Company__c` IS correct on EPG_Partner__c, which is why the model
     * keeps reaching for it: one composite, three objects, and the company is
     * spelled differently on each. That is not something to keep re-teaching in
     * prose.
     */
    Contact: { EPG_Company__c: "EPG_Account__c" },
    Members__c: {
      EPG_Role__c: "DUL_License_Members_MemberRoleEn__c",
      EPG_Nationality__c: "DULLicenseMembersNationalityEn__c",
      EPG_Name_Arabic__c: "DUL_License_Members_Person_NameAr__c",
      EPG_Member_Name_Arabic__c: "DUL_License_Members_Person_NameAr__c",
      EPG_Member_Name_English__c: "DUL_License_Members_Person_NameEn__c",
    },
  };
  for (const item of items) {
    const object = /\/sobjects\/([A-Za-z0-9_]+)$/.exec(String(item?.url ?? ""))?.[1] ?? "";
    const map = RENAME[object];
    if (!map) continue;
    for (const row of (Array.isArray(item.body) ? item.body : [item.body]) as Record<string, unknown>[]) {
      if (!row || typeof row !== "object") continue;
      for (const [from, to] of Object.entries(map)) {
        if (row[from] === undefined) continue;
        // A correct name already present wins; the wrong one is simply dropped.
        if (row[to] === undefined || row[to] === null || row[to] === "") row[to] = row[from];
        delete row[from];
        patched0 = true;
      }
      // The member's English name lives on the record name AND on the portal's
      // own field for it. One value, both places, rather than a row that reads
      // as unnamed everywhere the portal looks.
      if (object === "Members__c" && row.Name && !row.DUL_License_Members_Person_NameEn__c) {
        row.DUL_License_Members_Person_NameEn__c = row.Name;
        patched0 = true;
      }
    }
  }

  const fill = (item: Record<string, unknown> | undefined, values: Record<string, unknown>) => {
    if (!item) return false;
    const b = { ...((item.body ?? {}) as Record<string, unknown>) };
    let changed = false;
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined || v === null || v === "") continue;
      // Never overwrite what the model read off the documents.
      if (b[k] !== undefined && b[k] !== null && b[k] !== "") continue;
      b[k] = v;
      changed = true;
    }
    if (changed) item.body = b;
    return changed;
  };

  /**
   * A RECORD ID IS NEVER THE MODEL'S TO WRITE.
   *
   * JNT's renewal, 16 September: the composite's Account item carried
   * `"Id": "0015f00000XwXwXAAV"`. JNT's account is 0015f00000ic9okAAA and the
   * lookup had returned it minutes before. Salesforce answered "invalid cross
   * reference id | portal account owner must have a role" — the first half is
   * the whole story — allOrNone rolled back six records, and the applicant was
   * told EPGL had a configuration problem they do not have.
   *
   * So where the lookup gave us the id, it is stamped over whatever the
   * composite says — this one OVERWRITES, unlike everything else here, because
   * the model's version of a key is not a reading off a document. Every
   * reference to it in the same composite is corrected with it.
   */
  const account = items.find((i) => /sobjects\/Account$/i.test(String(i?.url ?? "")));
  let patched = patched0;
  if (facts.accountId && /^[a-zA-Z0-9]{15,18}$/.test(facts.accountId)) {
    const wrong = new Set<string>();
    if (account) {
      const b = { ...((account.body ?? {}) as Record<string, unknown>) };
      const had = String(b.Id ?? "").trim();
      if (had && had !== facts.accountId) wrong.add(had);
      if (had !== facts.accountId) {
        b.Id = facts.accountId;
        account.body = b;
        patched = true;
      }
      for (const [field, value] of [["Name", facts.accountName], ["EPG_Company_Name_Arabic__c", facts.accountNameAr]] as const) {
        if (value && b[field] !== undefined && b[field] !== value) {
          b[field] = value;
          account.body = b;
          patched = true;
        }
      }
    }
    // The children point at the account by id or by @{reference}. An id that was
    // wrong on the parent is wrong wherever it was copied to.
    for (const item of items) {
      const b = { ...((item?.body ?? {}) as Record<string, unknown>) };
      let changed = false;
      for (const key of ["EPG_Company__c", "EPG_Account__c", "AccountId__c", "AccountId"]) {
        const v = String(b[key] ?? "").trim();
        if (!v || !wrong.has(v)) continue;
        b[key] = facts.accountId;
        changed = true;
      }
      if (changed) { item.body = b; patched = true; }
    }
  }
  /**
   * THE ACCOUNTANT'S CONTACT CARRIES THE ACCOUNTANT'S EMAIL.
   *
   * Corrected rather than filled, which is rare here and is what the email
   * being a MATCH KEY buys it: an address the model borrowed from the applicant
   * does not make a wrong contact, it rewrites the right one. The case is
   * authoritative — the customer typed it into a field labelled for it.
   *
   * Only the contact marked as the accountant, and only when the case actually
   * holds an accountant address.
   */
  /**
   * EVERY OBJECT THAT CARRIES THE FIELD, not only the Contact (2026-10-01).
   *
   * This was scoped to /sobjects/Contact, and on 1 October a renewal was rolled
   * back by the same restricted picklist — from the USER item, which carried
   * `EPG_Designation__c: "Applicant"` and went through untouched:
   *
   *   the "Populating the primary contact information on account contact_2"
   *   process failed ... INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST: Designation:
   *   bad value for restricted picklist field: Applicant
   *
   * Their flow copies the designation from whatever we send onto a Contact, so
   * filtering the Contact and not the User filtered the copy and not the
   * source. The field is the same field wherever it appears; the guard follows
   * the field.
   */
  for (const item of items) {
    for (const row of (Array.isArray(item.body) ? item.body : [item.body]) as Record<string, unknown>[]) {
      if (!row || typeof row !== "object" || row.EPG_Designation__c === undefined) continue;
      const ok = designation(row.EPG_Designation__c);
      if (ok === row.EPG_Designation__c) continue;
      if (ok) row.EPG_Designation__c = ok;
      else delete row.EPG_Designation__c;
      patched0 = true;
    }
  }

  /**
   * A CONTACT HAS A LAST NAME, NOT A NAME (2026-10-01).
   *
   * Same rollback, second error in the same response:
   *
   *   A required field value is missing: "Last Name".
   *
   * The accountant's contact was sent as `{"Name": "M B C Auditing &
   * Accounting"}`. On a Salesforce Contact, `Name` is a compound field built
   * FROM FirstName and LastName and cannot be written at all, while LastName is
   * required — so the value was both rejected and lost. It is a natural thing
   * for a model to write, because every other object in this composite does
   * have a writable Name: Account, Members__c, EPG_Partner__c.
   *
   * An accountant is often a FIRM rather than a person, so there is no first
   * name to split off and inventing one would put a surname on a company. The
   * whole name becomes the last name, which is what Salesforce itself does when
   * a single-word contact is created.
   */
  for (const item of items) {
    if (!/\/sobjects\/Contact$/i.test(String(item?.url ?? ""))) continue;
    for (const row of (Array.isArray(item.body) ? item.body : [item.body]) as Record<string, unknown>[]) {
      if (!row || typeof row !== "object") continue;
      const name = String(row.Name ?? "").trim();
      if (row.Name === undefined) continue;
      // Never over a LastName the model did supply: that one is the person.
      if (!String(row.LastName ?? "").trim() && name) row.LastName = name;
      delete row.Name;
      patched0 = true;
    }
  }

  if (facts.accountantEmail && /.@./.test(facts.accountantEmail)) {
    for (const item of items) {
      if (!/\/sobjects\/Contact$/i.test(String(item?.url ?? ""))) continue;
      const rows = (Array.isArray(item.body) ? item.body : [item.body]) as Record<string, unknown>[];
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        if (!/accountant/i.test(String(row.EPG_Designation__c ?? ""))) continue;
        if (String(row.Email ?? "").trim().toLowerCase() === facts.accountantEmail.trim().toLowerCase()) continue;
        row.Email = facts.accountantEmail.trim();
        patched = true;
      }
    }
  }

  /**
   * THE COMPANY NAME STAYS ON THE ACCOUNT. REVERTED SAME DAY (2026-09-29).
   *
   * For a few hours this dropped `Name` from the Account item whenever we held
   * its `Id`. The reasoning looked sound: EPGL had just told us the unique
   * constraint behind 24 September's rollback is "the company name — there is
   * duplicate rule on SF to prevent any company name duplication", a renewal
   * does not rename a company, and a name we resend is a name their rule can
   * match on.
   *
   * The first renewal through it, LR-37641, came back showing EMRE KARAYALCIN
   * where TRAHEEL DELIVERY SERVICES L.L.C belongs — the applicant's name on the
   * company. Their handler does not leave an absent Name alone; something
   * downstream fills it, and the only name left in that composite is the
   * applicant's, from the User item.
   *
   * So the Account is sent exactly as it was: with its Id AND its Name. That
   * reopens the duplicate-rule question, and reopening it is correct — a record
   * is not its own duplicate, so a name rule firing on a record addressed by Id
   * was never fully explained by the name being present. The likelier reading
   * is the one already in the write-up: PreProd2 holds a SECOND account with
   * that name, from a submission before the account id was stamped on
   * 16 September. That is a question for EPGL, not a field for us to withhold.
   *
   * A guess about another team's handler is not worth a company record.
   */
  patched = fill(account, {
    EPG_Regulator__c: facts.regulator,
    EPG_Emirates__c: facts.emirate,
  }) || patched;

  // The licence request's own emirate and region are NOT the Account's fields of
  // the same name -- Salesforce's review named EPG_Current_Emirate__c and
  // EPG_Current_Region__c as the targets here. Activity codes are numeric, and
  // terms live on EPG_Terms_and_Conditions__c.
  /**
   * A VIRTUAL IBAN APPLICATION IS SUBMITTED, NOT HELD.
   *
   * EPGL's process for it: capture everything, submit the request to Salesforce
   * so it is locked, and tell the applicant their Virtual IBAN will be issued
   * within one working day. The request carries a status saying it is waiting
   * for money rather than waiting for us.
   *
   * WE NO LONGER STATE THE STATUS. We asked EPGL on 9 September what
   * EPG_Request_Status__c should read between submission and the transfer
   * arriving, because "Pending Payment" and "Virtual Iban Approved" both exist
   * on the picklist and we were guessing between them. They answered on
   * 11 September with the whole progression, and every step of it is theirs:
   *
   *   Under document review -> Documents approved -> Virtual Iban Approved
   *   -> Payment Verified (once we send the payment notification) -> Closed
   *
   * "Pending Payment", which is what we had been setting, appears nowhere in it.
   * A request stamped with a status their own process never assigns is a request
   * their process does not know how to move, so the default is now to say
   * nothing and let their handler drive. EPGL_VIBAN_STATUS still exists and
   * still overrides, so if they ask for a value it is a setting rather than a
   * deploy -- and an unaccepted value would fail the WHOLE composite under
   * allOrNone, which is why it was worth a question rather than a guess.
   */
  const vibanStatus = process.env.EPGL_VIBAN_STATUS ?? "";
  patched = fill(items.find((i) => /EPG_License_Request__c$/i.test(String(i?.url ?? ""))), {
    EPG_Request_Status__c:
      facts.paymentMethod?.toLowerCase() === "viban" && vibanStatus ? vibanStatus : undefined,
    EPG_Current_Emirate__c: facts.emirate,
    EPG_Current_Region__c: facts.region,
    Activity_Codes__c: postalActivityCodes(facts.activityCodes) ?? undefined,
    serviceId__c: facts.serviceId,
    ServiceNameEN__c: facts.serviceNameEn,
    EPG_Service__c: facts.serviceRecordId,
    EPG_Terms_and_Conditions__c: facts.termsAccepted === true ? true : undefined,
    EPG_Amount_Paid__c: facts.amountPaid,
    /**
     * The penalty portion of what was collected, on their own field for it.
     *
     * EPG_Penalty_Paid_Amount__c exists on the request and we were leaving it
     * null while charging the customer for penalties inside EPG_Amount_Paid__c.
     * Finance reconciling a payment would have had no way to tell the licence
     * fee from the penalties in one figure.
     */
    EPG_Penalty_Paid_Amount__c: facts.penaltiesPaid,
    /**
     * THE LICENCE THIS REQUEST IS ABOUT.
     *
     * LR-37362's "License" lookup was empty, and it is writable — a describe of
     * their org on 15 September says createable and updateable, and 3,010 of
     * their portal's own requests have it set. Every request this agent has ever
     * created had it null.
     *
     * On a NEW licence that is correct and stays correct: there is no licence
     * record until Licensing issue one, so there is nothing to point at. On a
     * RENEWAL there is, we already hold it — the company lookup latches
     * Account.EPG_License__c so the finance rows can carry it — and the request
     * should say which licence it renews rather than leaving the reviewer to
     * work it out from the company.
     *
     * `licenceRecordId` is only ever populated for an already-licensed company,
     * which is what makes this safe to set unconditionally here.
     */
    EPG_License__c: facts.licenceRecordId,
    // EPG_Payment_Reference__c is NOT sent. Two answers arrived on 11 September
    // and they agree: EPGL confirmed they already store
    // notifyPayment.payment.paymentId from the payment notification, and a
    // describe of EPG_License_Request__c on their org reports no such field at
    // all. We were sending a reference nobody could receive.
  }) || patched;

  /**
   * THE QUARTERLY FIGURES, WHICH HAVE NEVER ONCE REACHED SALESFORCE.
   *
   * Measured 15 September: five renewals submitted by this agent, every one at
   * "Under document review" with all four mandatory flags true and an accountant
   * contact on the account — and `EPG_Finance_Summary__c` rows in the whole org:
   * ZERO. Not rejected: `allOrNone` would have rolled the licence request back
   * with them, and the requests exist. They were never sent.
   *
   * The instructions for them are complete and have been since 11 August — one
   * row per quarter, the real calendar quarter walked forward from the licence
   * period's start, the licence RECORD id in EPG_License_No__c. All of it left
   * to the model, none of it ever emitted. The whole financial summary step the
   * journey collects went nowhere.
   *
   * So they are built here, like the document placeholders beside them. Only
   * when the model sent NONE: `EPG_Finance_Summary__c` has no upsert key in
   * their CompositeHandler, so a row we add beside a row it sent is a duplicate
   * nobody can remove.
   */
  /**
   * ONE PERSON, ONE PARTNER ROW.
   *
   * Only where the two names are the SAME PERSON written differently —
   * personMatches, the test that already knows "Abdelaziz Mohamed Obaid" and
   * "Mohamed Abdelaziz Mohamed Balhaif Alnuaimi" are one man. A genuinely
   * different name is left alone: that is a misfiled partner, a different
   * problem, and silently renaming it would hide it.
   *
   * The index comes from the referenceId the model assigns (NewPartner1,
   * NewPartner2...), which is how it builds these rows from partner_1..N in the
   * first place.
   */
  for (const item of items) {
    if (!/sobjects\/EPG_Partner__c$/i.test(String(item?.url ?? ""))) continue;
    const n = Number(/(\d+)\s*$/.exec(String(item.referenceId ?? ""))?.[1]);
    const onLicence = Number.isInteger(n) && n > 0 ? facts.partnerNames?.[n - 1] : undefined;
    if (!onLicence) continue;
    const rows = Array.isArray(item.body) ? item.body : [item.body];
    for (const row of rows as Record<string, unknown>[]) {
      const sent = String(row?.Name ?? "").trim();
      if (!sent || sent === onLicence) continue;
      if (!personMatches(onLicence, sent)) continue;
      row.Name = onLicence;
      patched = true;
    }
  }

  const licenceRequest = items.find((i) => /sobjects\/EPG_License_Request__c$/i.test(String(i?.url ?? "")));
  const hasFinance = items.some((i) => /sobjects\/EPG_Finance_Summary__c$/i.test(String(i?.url ?? "")));
  const quarters = facts.financeQuarters ?? [];
  if (
    licenceRequest &&
    !hasFinance &&
    facts.financeStartQuarter &&
    facts.financeYear &&
    quarters.some((q) => typeof q === "number")
  ) {
    const period = financePeriod(facts.financeStartQuarter, facts.financeYear, quarters.length || 4);
    const rows = period
      .map((p, i) => ({ p, amount: quarters[i] }))
      .filter((x): x is { p: { quarter: string; year: string }; amount: number } => typeof x.amount === "number")
      .map(({ p, amount }) => ({
        EPG_License_Request__c: `@{${String(licenceRequest.referenceId ?? "NewLicenseRequest")}.id}`,
        Quarter__c: p.quarter,
        EPG_Year__c: p.year,
        Name: `${p.quarter} ${p.year}`,
        EPG_Leviable_Income__c: amount,
        EPG_Non_Leviable_Income__c: 0,
        ...(facts.licenceRecordId ? { EPG_License_No__c: facts.licenceRecordId } : {}),
      }));
    if (rows.length) {
      items.push({
        method: "POST",
        referenceId: "NewTrialBalance",
        url: "/services/data/v66.0/sobjects/EPG_Finance_Summary__c",
        body: rows,
      });
      patched = true;
    }
  }

  if (!patched) return input;
  body.compositeRequest = items;
  return { ...input, body };
}

export function normaliseCompanyKey(v: unknown): string {
  return String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export async function buildApiTools(
  agentId: string,
  activeEnv: EnvKey,
  opts: {
    uaePassToken?: string;
    sessionToken?: string;
    authenticated?: boolean;
    mockSimulate?: boolean;
    /**
     * The payable sandbox (2026-10-14): the simulated Emirates Post order opens a
     * payment on OUR mock checkout and the simulated confirm answers from that
     * payment's real state. Also simulates Rental/Select and Rental/Save, which
     * the demo persona never needed. Set only for sandbox callers.
     */
    mockPayable?: boolean;
    /**
     * Submission writes that must not run before the customer has paid.
     * `toolSuffixes` are unprefixed operation tool names (e.g. post_api_Rental_Save)
     * for journeys whose submission requiresPayment; the gate is live while the
     * case's payment status is anything other than "paid".
     */
    blockUnpaidSaves?: { toolSuffixes: string[]; paid: boolean };
    /** Ties a failed backend call to the conversation it broke, for the audit log. */
    conversationId?: string;
    /** The conversation's language, for text we emit ourselves rather than the model. */
    locale?: string;
    /**
     * True when the ACTIVE journey takes payment on the backend's own gateway (its
     * apiFlow declares a confirmTool). It changes what a save returning a payment
     * URL means: there, the URL is the payment and an unpaid order is the whole
     * story; here, the customer has already paid on our checkout and the save is
     * only the record — so the same response must not be reported the same way.
     */
    backendGateway?: boolean;
    /**
     * Where the backend's gateway sends the customer back to. It is set here and
     * never shown to the model: handed the URL in its prompt, the model put it in
     * a pay block, and the popup opened our own return page, announced the
     * customer was back, and closed -- for a payment that had never been offered.
     */
    paymentReturnUrl?: string;
    /**
     * Trade licence numbers and company names GSB returned in this case, already
     * normalised. A corporate save whose company is one of these is flagged to
     * Emirates Post as auto-populated — their own portal makes the same
     * distinction, and skips the document upload when it holds.
     */
    gsbCompanies?: string[];
    /** What the customer already decided about existing applications, if anything. */
    duplicateDecision?: () => string | null;
    /** Has the customer accepted the limitations of THIS P.O. Box hall? */
    hallLimitationsAccepted?: (officeId: string) => boolean;
    /**
     * The licence request this CASE already has, read fresh on every call.
     *
     * Deliberately not a variable in this closure. Everything here is rebuilt
     * per HTTP request, so a value remembered locally is empty on the next turn
     * -- which is exactly the turn a duplicate arrives on. `offeredBoxAt` was
     * the same mistake, and it was empty precisely when it was needed.
     */
    submittedReference?: () => string | null;
    /**
     * Licence-request values taken from the case rather than from the model.
     * See withEpglRequestFields: the composite is the model's to compose, so
     * which fields it carries varies run to run, and the ones it drops are the
     * ones nobody notices until the record is reviewed.
     */
    /**
     * Read at the moment of the submit, not when the tools were built: the
     * licence record id these rows need is latched by the company lookup partway
     * through the same turn, and a snapshot taken earlier has never seen it.
     */
    epglRequestFacts?: () => EpglRequestFacts;
    /**
     * The case's uploaded files, base64, for Emirates Post's rental save.
     *
     * A corporate rental carries the trade licence inside
     * mainCorporateProfile.attachments and an agent's ID inside that agent's
     * listBoxAgentDetail entry. We were collecting both from the customer and
     * sending neither, so Emirates Post received an application with no documents
     * on it.
     */
    rentalAttachments?: () => Promise<{ key: string; fileName: string; fileFormat: string; base64: string }[]>;
    /**
     * The case's uploaded files, raw, for EPGL's New Regulation composite.
     *
     * Raw rather than base64 because the size decides the route: under about
     * 4 MB the bytes go inside the composite, over it they are uploaded first
     * and referenced by id, and a base64 string has already lost the one fact
     * that choice turns on. See lib/epglComposite.
     */
    epglDocuments?: () => Promise<EpglCaseFile[]>;
    /**
     * Keep the application id Salesforce just minted.
     *
     * Their status push is keyed on it: the receiver finds the conversation by
     * matching the pushed applicationId against the case. Without this the
     * create succeeds, the customer gets their number — and every push about
     * it afterwards arrives unmatched.
     */
    rememberEpglApplicationId?: (applicationId: string) => void | Promise<void>;
    /**
     * The 2.0 application this CASE already has, read at the moment of the call.
     *
     * Its own reader, not `submittedReference`: that one is the 1.x request on
     * `state.reference`, which a 2.0 case never sets, and it also fills in the id
     * for status lookups — which on this agent go to the OTHER org.
     */
    epglApplicationId?: () => string | null;
    /** The case's collected values, read at the moment of the call (the region match, FB-2386). */
    epglCaseData?: () => Record<string, unknown>;
    /**
     * The documents this case still owes, by their customer-facing names — the
     * journey's mandatory slots whose conditions hold (FB-2499).
     */
    epglMissingDocuments?: () => { key: string; label: string }[];
    /** A reason to hold a 1.x submission this turn (the company choice not yet answered), or null. */
    epglHoldSubmit?: () => string | null;
    /**
     * What EPGL said about each document the create call carried.
     *
     * The one-call body attaches the documents to the application as it is
     * created, so by the time the turn ends they have already been answered
     * for. Without this the follow-up push would re-post every one of them.
     */
    rememberEpglDocuments?: (outcome: {
      sent: string[];
      refused: { key: string; reason: string }[];
    }) => void | Promise<void>;
    /**
     * The rental duration the customer actually chose, from the case.
     *
     * 4 Sep: they picked "2 Years — expires 03-09-2028, AED 670", the case
     * recorded `duration: 2_YEAR`, and the reservation went out with the ONE
     * YEAR date. Emirates Post held 370 for a year, the save then claimed two
     * years and AED 400, and the gateway — which prices from the hold — asked
     * for 370. They were about to buy a different box from the one they chose.
     * The date is not something to be recalled; it is read from the case here.
     */
    /** Read-only access to the gateway the backend opened the payment on. */
    gateway?: { baseUrl: string; outletRef: string; apiKey: string };
    chosenDuration?: () => string | null;
    /**
     * The facts a rental save must state, from the reservation and the case.
     *
     * `totalAmount` is the money. It was left to the model, which wrote 700 on
     * one attempt and 670 on the retry twenty seconds later for the same box —
     * the second one dropping the AED 30 courier the breakdown had just promised
     * — and Emirates Post charges whatever it is sent. The same payload also
     * arrived once without boxNumber, emirateCode, expiryDate or newBundleId and
     * was refused 157. None of it was ever unknown to us.
     */
    rentalSaveFacts?: () => {
      totalAmount: number | null;
      boxNumber?: string | null;
      emirateCode?: string | null;
      bundleId?: string | null;
      /** Did the customer ask for the key by courier? */
      keyDelivery?: boolean;
      /** Where that courier goes, assembled from the case. */
      keyDeliveryAddress?: Record<string, string> | null;
      /** The branch they picked, which is also MyHome's delivery office. */
      branch?: string | null;
    };
    /**
     * The card Emirates Post already holds for this signed-in customer.
     *
     * Their own rent flow puts it on paymentProperties.savedCard and still sends
     * the customer to the payment page, so this pre-selects their card there
     * rather than charging anything on its own. Resolved lazily: it is one more
     * call and only the save needs it.
     */
    savedCard?: () => Promise<{ cardToken?: string; maskedPan?: string; expiry?: string; scheme?: string; cardholderName?: string } | null>;
    /**
     * The subscriber the conversation already holds, for a renewal save that
     * arrives without one (2026-10-12).
     *
     * The one-tap renewal records the subscriber fields and saves in the same
     * breath, and on 12 October one save came in with no customerKYC at all: it
     * was refused, the model went round again, and the customer waited ten
     * seconds longer for an order we could have opened at once. Filled in from
     * here before the save is refused; what is still missing is then named
     * exactly.
     */
    renewalSubscriber?: () => { firstName?: string; lastName?: string; email?: string; mobile?: string; address?: string };
    /**
     * Noqodi (UAE Pay) on the BACKEND's gateway (2026-11-23): true when the
     * customer chose it and the agent's uaepay method is `via: "backend"`. Read
     * at call time — the choice is usually recorded in the same turn as the save.
     * The save then carries paymentProvider 1 (Emirates Post: 0 N-Genius, 1 UAE
     * Pay; signed-in rentals and renewals only).
     */
    backendUaePay?: () => boolean;
    /**
     * UAE PAY is the ONLY way to pay on this agent (31 December 2026): the card
     * is switched off, so a refusal must never offer it. The sandbox simulation
     * is told the same.
     */
    uaePayOnly?: boolean;
    /**
     * UAE PAY leads on this agent and this signed-in customer has not yet
     * recorded a way to pay (2026-12-15): a save now is refused and the model is
     * sent to the Before-payment card, whose buttons record the choice. Read at
     * call time, like backendUaePay.
     */
    payChoiceRequired?: () => boolean;
    /**
     * The signed-in customer's Emirates ID, as Emirates Post themselves gave it.
     *
     * A rental save carries it as userProfile.idNumber and their backend answers
     * 115 USER_PROFILE_INVALID without one — see the save patch, where it is
     * stamped rather than left to the model to remember. Resolved lazily: only
     * the save needs it, and getting it can cost an introspection.
     */
    verifiedEmiratesId?: () => Promise<string | null>;
    /**
     * The rest of the signed-in customer's profile — name, mobile, email — for
     * userProfile on a rental save. See the save patch (12 November).
     */
    verifiedProfile?: () => Promise<{ name?: string; nameAr?: string; mobile?: string; email?: string } | null>;
    /**
     * The PO Boxes this customer actually holds, for the ownership gate.
     *
     * Resolved lazily and only when a management call is about to run. Returning
     * null means "could not establish", and that REFUSES the call — see
     * lib/boxOwnership.
     */
    ownedBoxes?: () => Promise<string[] | null>;
    /**
     * The box THIS APPLICATION is about, from the live case.
     *
     * Not the same question as "which box does this tool call name". Some of
     * Emirates Post's calls name none — GetRenewedByOptions takes no parameters
     * at all — and the guards that need to know which box we are on were reading
     * the tool's own input, so on those calls they read nothing and did nothing.
     */
    caseBoxNumber?: () => string | null;
    /** uniqueBoxIds offered in an earlier turn; the customer picks in a later one. */
    initialOfferedBoxIds?: string[];
    /** uniqueBoxId -> officeId, and printed number -> uniqueBoxId, from the case. */
    initialOfferedBoxAt?: Record<string, string>;
    initialUniqueByNumber?: Record<string, string>;
    /** The gateway payment opened in an earlier turn; the confirm comes later. */
    initialGatewayPayment?: { url: string; reference: string; orderNo?: string | null; paidAt?: string | null; amount?: number | null } | null;
    /** A hold carried over from an earlier turn; Select and Save are turns apart. */
    initialHold?: { reference: string; amount: number | null; expiresAt: string | null; uniqueBoxId?: string | null; bundleId?: string | null; expiryDate?: string | null; services?: string[]; agentExtraPrice?: number | null; agentIncludedPrice?: number | null; keyDeliveryPrice?: number | null; orderNo?: string | null; paymentRef?: string | null; paymentUrl?: string | null; paidAt?: string | null } | null;
  } = {}
): Promise<{
  tools: Anthropic.Tool[];
  exec: (toolName: string, input: Record<string, unknown>) => Promise<{ result: string; isError?: boolean }>;
  getCapturedToken: () => string | null;
  getLastBranchQuery: () => { emirate: string; bundle: string } | null;
  /** PO Box halls in the branch list this turn, and where their keys are issued. */
  getLastBranchHalls: () => HallRef[];
  /** The hall the customer chose, if the box lookup was made against one. */
  getChosenHall: () => HallRef | null;
  /** The hall the customer chose but has not accepted the limitations of. */
  getUnacceptedHall: () => HallRef | null;
  /** The one-time registration fee, as Emirates Post has priced it. */
  getRegistrationFee: () => number | null;
  /**
   * What each rental term costs, for the bundle whose durations were last
   * fetched. A term Emirates Post has never been seen to charge for is present
   * with a null total — it has a date and no price, and must be shown that way
   * rather than have one worked out for it.
   */
  getDurationPrices: () => { bundle: string; terms: { years: number; rent: number | null; fee: number | null; total: number | null }[] } | null;
  /** The last renewal price Emirates Post quoted — bundle, expiry date and total — if any. */
  getLastPriced: () => { bundleId: string; expiryDate: string; amount: number | null } | null;
  /** The Emirates Post hold from the last successful Rental/Select, if any. */
  getLastHold: () => { reference: string; amount: number | null; expiresAt: string | null; uniqueBoxId?: string | null; bundleId?: string | null; expiryDate?: string | null; services?: string[]; agentExtraPrice?: number | null; agentIncludedPrice?: number | null; keyDeliveryPrice?: number | null; orderNo?: string | null; paymentRef?: string | null; paymentUrl?: string | null; paidAt?: string | null } | null;
  /** uniqueBoxIds from the most recent availability lookup. */
  getOfferedBoxIds: () => string[];
  getOfferedBoxAt: () => Record<string, string>;
  /** The branch the last availability lookup was made against, as officeId + name. */
  getChosenBranch: () => { officeId: string; name: string } | null;
  /** Every branch name shown in this conversation, English and Arabic, with its officeId. */
  getBranchNames: () => { officeId: string; name: string }[];
  getUniqueByNumber: () => Record<string, string>;
  /** Normalised company keys GSB has returned in this case. */
  getGsbCompanies: () => string[];
  /** The payment Emirates Post opened on their gateway, from either save. */
  getGatewayPayment: () => { url: string; reference: string; orderNo: string | null; amount?: number | null; openedAt?: string | null; gatewayOrderId?: string | null; paidAt?: string | null } | null;
  /** Whether a PO Box order save (rental or renewal) was sent this turn, whatever came back. */
  saveAttempted: () => boolean;
  /**
   * The case was started over mid-turn (engine startOver): forget the hold, the
   * payment and the boxes it was seeded with, or the end of the turn writes the
   * old order back onto the new case.
   */
  forgetCase: () => void;
  /** A renewal's details or price were read this turn: the turn is about a renewal, whatever the case's journey says. */
  renewalSeen: () => boolean;
}> {
  const integrations = (await listIntegrations(agentId)).filter((i) => i.enabled);
  const tools: Anthropic.Tool[] = [];
  const map = new Map<string, { spec: EnvSpec; op: ApiOperation; integration: string }>();

  for (const intg of integrations) {
    const spec = intg.environments[activeEnv];
    if (!spec) continue; // no spec for the active environment
    const pfx = prefix(intg.name);
    for (const op of spec.operations) {
      // Operations can be explicitly disabled (e.g. a backend write that isn't
      // provisioned, or an auth-only duplicate) so they never become a tool.
      if ((op as { enabled?: boolean }).enabled === false) continue;
      const toolName = `${pfx}__${op.toolName}`.slice(0, 64);
      if (map.has(toolName)) continue;
      map.set(toolName, { spec, op, integration: intg.name });
      tools.push({
        name: toolName,
        description: `[${intg.name}] ${op.summary}`.slice(0, 380),
        input_schema: op.inputSchema as Anthropic.Tool["input_schema"],
      });
    }
  }

  /**
   * IS THE DUPLICATE CHECK LOOKING AT A DIFFERENT ORG FROM THE CREATE?
   *
   * In EPGL 2.0 it is: the check is the 1.x one on preprod2, the application is
   * created in newlaw, and newlaw has never heard of the records it returns.
   * Worked out from the hosts rather than hard-coded, so the day EPGL publish a
   * duplicate check on the new org — or the 2.0 agent stops carrying the old
   * one — this disarms itself and the references come back. See lib/epglCrossOrg.
   */
  const hostOfTool = (t: string | undefined) => {
    if (!t) return "";
    try {
      return new URL(String(map.get(t)?.spec.baseUrl ?? "")).host.toLowerCase();
    } catch {
      return "";
    }
  };
  const createHost = hostOfTool([...map.keys()].find(isEpglCompositeTool));
  const duplicateHost = hostOfTool([...map.keys()].find((t) => /duplicatecheck$/i.test(t)));
  const duplicateCheckIsForeign = Boolean(createHost && duplicateHost && createHost !== duplicateHost);

  // Runtime BACKEND session token: one captured this turn takes priority over one
  // persisted from a previous turn. The UAE PASS identity token is deliberately NOT
  // part of this chain — it is offered separately and only honoured by uaepass_live.
  let captured: string | null = null;
  /** The live Emirates Post hold from the most recent successful Rental/Select. */
  /**
   * A reservation is only a reservation while it is CURRENT. Seeding the last one
   * from the case carried it across attempts: a Select that came back BOX_NOT_FREE
   * left the previous hold in place, the payment gate saw one and allowed the
   * charge, and the save then quoted a reference belonging to a box the customer
   * had not chosen — ERROR_GETTING_HOLD_DETAILS, after taking the money.
   */
  const freshHold = (
    h: { reference: string; amount: number | null; expiresAt: string | null; uniqueBoxId?: string | null; orderNo?: string | null; paymentRef?: string | null; paymentUrl?: string | null } | null | undefined
  ) => {
    if (!h?.reference) return null;
    if (!h.expiresAt) return h;
    const t = Date.parse(h.expiresAt);
    return Number.isFinite(t) && t <= Date.now() ? null : h;
  };
  /** Companies GSB has named in this case, so a save can say where they came from. */
  const gsbCompanies = new Set(opts.gsbCompanies ?? []);
  /** uniqueBoxIds the customer was offered, so a reservation can use a real one. */
  let offeredBoxIds: string[] = opts.initialOfferedBoxIds ?? [];
  /**
   * The branch each offered box actually came from, and the uniqueBoxId behind
   * each printed box number.
   *
   * FreeBoxes is per branch, so a box number only means anything alongside the
   * location it was listed at. Production, 8 September: boxes were listed at
   * officeId 201, and Rental/Select went out with the same box number and
   * locationId 206 -- a different branch entirely. Emirates Post answered 108
   * BOX_NOT_FREE, correctly, and the customer was told their box had just been
   * taken. It was free the whole time, at 201.
   */
  const offeredBoxAt: Record<string, string> = { ...(opts.initialOfferedBoxAt ?? {}) };
  /**
   * The branch whose boxes we last listed.
   *
   * Asking FreeBoxes about a branch IS the customer having chosen it — there is
   * no other reason to look. The case panel showed "Branch: not yet chosen"
   * beside a box number from that very branch, because recording it was left to
   * the model and the model was busy listing boxes.
   */
  let lastFreeBoxesBranch: { officeId: string; name: string } | null = null;
  const uniqueByNumber: Record<string, string> = { ...(opts.initialUniqueByNumber ?? {}) };
  /**
   * The licence request the last successful EPGL submit created.
   *
   * getRequestStatus takes `id` as a query parameter their swagger marks
   * OPTIONAL, and their endpoint answers 404 without it -- so the model, reading
   * the spec correctly, called it bare twice after every submission and got two
   * failures for a request that had just succeeded. It recovered by accident,
   * through duplicate-check. The id is not a judgement call: it is the one this
   * conversation just created.
   */
  let lastLicenceRequestId: string | null = null;

  let lastHold: { reference: string; amount: number | null; expiresAt: string | null; uniqueBoxId?: string | null; bundleId?: string | null; expiryDate?: string | null; services?: string[]; agentExtraPrice?: number | null; agentIncludedPrice?: number | null; keyDeliveryPrice?: number | null; orderNo?: string | null; paymentRef?: string | null; paymentUrl?: string | null; paidAt?: string | null } | null =
    freshHold(opts.initialHold) ?? null;
  const runtimeToken = () => captured ?? opts.sessionToken ?? undefined;

  // Remember the emirate + bundle of the most recent branch-locations lookup so
  // the route can deterministically render the "browse nearby branches" map even
  // when the model forgets to emit the ```map block (which it does often).
  /**
   * The payment Emirates Post opened, whichever save opened it.
   *
   * A rental gets here through a hold; a guest renewal has no hold at all. Kept
   * apart from the hold so both can find it.
   */
  /** PO Box order saves sent this turn — see saveAttempted. */
  let saveAttempts = 0;
  let gatewayPayment: { url: string; reference: string; orderNo: string | null; amount?: number | null; openedAt?: string | null; gatewayOrderId?: string | null; paidAt?: string | null } | null =
    opts.initialGatewayPayment
      ? {
          url: opts.initialGatewayPayment.url,
          reference: opts.initialGatewayPayment.reference,
          orderNo: opts.initialGatewayPayment.orderNo ?? null,
          paidAt: opts.initialGatewayPayment.paidAt ?? null,
          // Without this the confirm turn knows the payment happened and not
          // what it was for.
          amount: opts.initialGatewayPayment.amount ?? null,
        }
      : null;
  let lastBranchQuery: { emirate: string; bundle: string } | null = null;
  /** The duration ladder as last priced, for the guard that stamps the cards. */
  let durationPrices: { bundle: string; terms: { years: number; rent: number | null; fee: number | null; total: number | null }[] } | null = null;
  // The branch a MyHome customer picked. Their boxes are listed by emirate, so the
  // officeId is dropped from that lookup -- but Rental/Save still wants it as
  // myHomeProfile.deliveryOfficeID, and nothing later in the flow carries it.
  let lastMyHomeOfficeId: string | null = null;
  const asStr = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
  // How many times each branch's box list has been asked for this turn, so a
  // "Refresh" pages further into the staging test set instead of repeating.
  const freeBoxPages = new Map<string, number>();

  // The box's own expiry, learned from any renewal Details response this turn.
  // Renewal pricing is only accepted on that box's ANNIVERSARY (see
  // anniversaryExpiry) and the model kept substituting 31 December, so the date
  // is corrected here rather than left to prompting.
  let knownExpiry: { box: string; iso: string; bundle?: string } | null = null;
  /**
   * Whether the box being managed is Personal or Corporate.
   *
   * A trade licence belongs to a CORPORATE box. The manage menu offered "Link
   * trade license" on a personal one because the menu was the same list every
   * time, whatever the box was.
   */
  let knownRentType: "Personal" | "Corporate" | null = null;

  /**
   * Per-term prices for each bundle, learned when the bundle list is read.
   *
   * The registration fee is nowhere in any response. It is the hold's
   * minimumAmount minus the published price of the term the customer chose, so
   * that published price has to survive from the bundle list to the hold.
   */
  // Seeded from the conversation: the bundles are listed in one turn and the
  // durations priced in a later one, so a per-request map was empty exactly when
  // the duration cards needed it — which is why they showed five dates and no
  // prices. Same shape as the box halls and the offered dates.
  const bundlePriceBook = recallPriceBook(opts.conversationId);

  /**
   * Halls in the branch list this turn.
   *
   * Kept so the notice can be rendered by US rather than asked for in prose. The
   * guidance told the model to show it word for word and the model did not --
   * which is what guidance does under pressure, and why the map block beside it
   * is appended deterministically too.
   */
  let lastBranchHalls: HallRef[] = recallHalls(opts.conversationId);
  /**
   * The hall the customer actually PICKED, if they picked one.
   *
   * Listing the notice for every hall in the emirate the moment the branch cards
   * appear is noise: Emirates Post shows it when a hall is CHOSEN. Choosing is
   * not a thing the model reports — but asking FreeBoxes for a hall's officeId
   * is exactly what choosing it does, so that is the signal.
   */
  let chosenHall: HallRef | null = null;
  /** A hall whose box lookup was refused this turn for want of an acceptance. */
  let unacceptedHall: HallRef | null = null;
  /** Registration fees observed for this integration, loaded when bundles are listed. */
  let feeBook: Map<string, number> = new Map();
  /** The rental end dates Emirates Post offered for a bundle, exactly as written. */
  const expiryDatesByBundle = recallExpiryDates(opts.conversationId);
  /**
   * The renewal that was actually PRICED: its bundle id and expiry, as sent.
   *
   * 5 Sep: pricing ran for `newBundleId: "BR"` and came back AED 13,872; the
   * save then went out as "PRE", and again as "PREMIUM", and Emirates Post
   * answered 105 INVALID BUNDLE OR RENT TYPE both times. The chat told the
   * customer it was "an issue with the bundle on the backend side". The bundle
   * id was on the pricing call twenty seconds earlier.
   */
  let lastPriced: { bundleId: string; expiryDate: string; amount: number | null } | null = null;
  /**
   * The bundle the box is on TODAY, read from the renewal details Emirates Post
   * returned — never from the conversation. It decides whether an upgrade is
   * possible, and it is what `isBundleChanged` is compared against.
   */
  let currentBundleId: string | null = null;
  /** Emirates Post's renewed-by options, key to label, as last read. */
  let renewedByOptions = new Map<string, string>();

  /**
   * The bundle's per-term prices, re-fetching if this turn has not seen them.
   *
   * The book is filled when Rental/Bundle is read, and that usually happened
   * SEVERAL TURNS EARLIER -- the customer picks a bundle, then a branch, then a
   * box, and only then a period. The book lives for one turn, so by the time the
   * periods are shown it is empty and the prices are gone. One extra call is
   * cheaper than showing a customer a price that was multiplied rather than
   * quoted.
   */
  const bundlePricesFor = async (bundleId: string): Promise<BundlePeriod[]> => {
    if (!bundleId) return [];
    const known = bundlePriceBook.get(bundleId);
    if (known?.length) return known;
    const bundleTool = [...map.keys()].find((t) => /rental_bundle$/i.test(t));
    if (!bundleTool) return [];
    try {
      // exec() runs the tool through the same path, which fills the book on the
      // way past -- so this is a cache warm, not a second parser.
      await exec(bundleTool, {});
    } catch {
      /* best-effort: without it the periods simply carry no prices */
    }
    return bundlePriceBook.get(bundleId) ?? [];
  };

  /** Learn the box's expiry from any renewal Details response, cached or fresh. */
  const rememberExpiry = (toolName: string, r: { result: string; isError?: boolean }) => {
    if (r.isError || !/renewal_details/i.test(toolName)) return;
    const iso = r.result.match(/"currentExpiryDate"\s*:\s*"(\d{4}-\d{2}-\d{2})/)?.[1];
    if (!iso) return;
    const box = r.result.match(/"boxNumber"\s*:\s*"?(\d+)/)?.[1];
    // The bundle id is quoted straight after it in poBoxSubscriptionDetails and
    // is what pricing must be asked for when the bundle is not being changed.
    const bundle = r.result.match(/"bundle"\s*:\s*"([^"]+)"/)?.[1];
    const rent = r.result.match(/"rentType"\s*:\s*"([^"]+)"/)?.[1];
    if (rent) knownRentType = /^c/i.test(rent) ? "Corporate" : "Personal";
    knownExpiry = { box: box ?? "", iso, bundle };
  };

  /**
   * Pricing was asked for a box whose expiry we have not seen this turn. Look it
   * up from the box number the pricing call itself carries, so the anniversary
   * correction still applies. Best-effort: a failure here just leaves the date
   * as the model supplied it, exactly as before.
   */
  const learnExpiryForPricing = async (input: Record<string, unknown>) => {
    const body = ((input?.body ?? input) ?? {}) as Record<string, unknown>;
    const pick = (...names: string[]) => {
      for (const n of names) {
        const k = Object.keys(body).find((x) => x.toLowerCase() === n);
        if (k && body[k]) return String(body[k]);
      }
      return "";
    };
    const box = pick("boxnumber", "box");
    const emirate = pick("emiratecode", "emirate");
    if (!box) return;
    const detailsTool = [...map.keys()].find((t) => /guest_renewal_details/i.test(t)) ?? [...map.keys()].find((t) => /renewal_details/i.test(t));
    if (!detailsTool) return;
    try {
      const r = await exec(detailsTool, { BoxNumber: box, EmirateCode: emirate });
      rememberExpiry(detailsTool, r);
    } catch {
      /* best-effort */
    }
  };

  const exec = async (toolName: string, input: Record<string, unknown>) => {
    const entry = map.get(toolName);
    if (!entry) return { result: `Unknown integration tool ${toolName}.`, isError: true };

    /** Set when a document slot could not be filled; appended to the result below. */
    let documentNote: string | null = null;
    /** Which of our slots each document item was filled from (lib/epglComposite FillResult.byRef). */
    let filledByRef: Map<string, string> | null = null;

    // A BOX YOU DO NOT HOLD IS NOT YOURS TO MANAGE.
    //
    // The manage journey requires a signed-in customer and stopped there — it
    // never checked that the box they NAMED was one of theirs. Signed in as
    // yourself, you could type a stranger's box number and add an authorised
    // agent to it, change its lock, or change where its mail goes. Reported on
    // production, 7 September.
    //
    // Renewing is deliberately not gated: Emirates Post's own guest flow renews
    // any box from its number and emirate, and paying to extend someone's
    // subscription takes nothing from them.
    // A TRADE LICENCE BELONGS TO A CORPORATE BOX.
    //
    // The manage menu offered "Link trade license" on a personal box because the
    // menu was the same list every time. Tijari is the corporate licence link;
    // on a personal subscription there is nothing for it to attach to, and the
    // customer is sent down a path that cannot finish.
    if (/tijari/i.test(entry.op.path) && knownRentType === "Personal") {
      void audit({
        agentId,
        conversationId: opts.conversationId,
        actor: "system",
        action: "tijari_on_personal_box_refused",
        payload: { tool: toolName, method: entry.op.method, path: entry.op.path, input: input ?? {},
          response: "A trade licence link was attempted on a Personal box." },
      }).catch(() => {});
      return {
        result:
          "REFUSED: this is a PERSONAL PO Box, and a trade licence belongs to a CORPORATE one. There is nothing on a personal subscription for a licence to attach to. Tell the customer plainly that linking a trade licence applies to corporate boxes, do NOT offer it again for this box, and do not describe this as an error — it is simply not one of the things this box can do.",
        isError: true,
      };
    }

    if (isManagementPath(entry.op.path, entry.op.method)) {
      const asked = boxNumberIn(input);
      const owned = opts.ownedBoxes ? await opts.ownedBoxes().catch(() => null) : null;
      const verdict = mayManage(owned, asked);
      if (!verdict.ok) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "box_management_refused",
          payload: {
            tool: toolName,
            method: entry.op.method,
            path: entry.op.path,
            input: { askedBox: asked ?? null, ownsBoxes: owned?.length ?? null },
            response: verdict.reason ?? "refused",
          },
        }).catch(() => {});
        return { result: verdict.reason!, isError: true };
      }
    }

    // Renewal pricing: force the target expiry onto the box's own anniversary.
    // The box's expiry is normally learned from the Details call earlier in the
    // turn, but it may not be: Details can be served from the cache below, and
    // in a multi-turn renewal it may have been called in an earlier request
    // altogether (a different process, even a different instance). So if the
    // expiry is not known, fetch it — the same cache usually makes that free —
    // rather than letting the date fall back to whatever the model guessed.
    if (/renewal_pricing/i.test(toolName)) {
      if (!knownExpiry) await learnExpiryForPricing(input);
      const corrected = correctPricingInputs(input, knownExpiry);
      if (corrected) input = corrected;
    }
    // Read-only lookups are served from a short-lived cache. Profiling showed the
    // model re-fetching the same catalogue (bundles, branches) on consecutive
    // turns, and every repeat cost a whole model round (~3s) plus a call to a
    // backend that is not always healthy. Cached only for GETs, only on success,
    // and keyed so a different customer or a different privacy view can never
    // read another's entry (see readCache).
    // A paid submission must not be written before the money is taken.
    //
    // Enabling the save operations (2026-08-19) made Rental/Save callable for the
    // first time, and the model started calling it at the consent step -- before
    // payment. It needs an Emirates Post session it does not have there, so it 401d
    // and the journey stopped dead: personal_po_box_rental reached payment 22 times
    // up to 2026-08-18 and zero times after. The apiFlow notes already said "after
    // the payment settles", but a note is guidance and this is an ordering
    // invariant, so it is enforced here rather than asked for.
    // Reserve the box for the TERM the customer actually chose.
    //
    // `poBoxExpiryDate` is the only place the duration exists in a reservation,
    // and the model writes it from memory: on 4 Sep it wrote the one-year date
    // over a two-year choice, and every figure after that described a rental
    // nobody had asked for. The offered dates are known — Rental/ExpiryDates
    // returned them minutes earlier — and so is the choice, so neither is left
    // to recall.
    if (/rental_select$/i.test(toolName) && opts.chosenDuration) {
      const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
      const bundle = asStr(body.bundleId ?? body.BundleId);
      const dates = expiryDatesByBundle.get(bundle) ?? [];
      const years = durationYears(opts.chosenDuration());
      const wanted = years !== null ? dateForYears(dates, years) : null;
      if (wanted && asStr(body.poBoxExpiryDate) !== wanted) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "rental_select_expiry_corrected",
          payload: {
            tool: toolName,
            method: entry.op.method,
            path: entry.op.path,
            input: { sent: body.poBoxExpiryDate, used: wanted, duration: opts.chosenDuration(), offered: dates },
            response: `The customer chose ${years} year(s); the reservation was about to be made to ${String(body.poBoxExpiryDate)}.`,
          },
        }).catch(() => {});
        body.poBoxExpiryDate = wanted;
        input = { ...input, body };
      }
    }

    // Reserve the box the customer actually chose, with the id the backend issued,
    // AT THE BRANCH IT WAS OFFERED FROM.
    if (/rental_select$/i.test(toolName) && offeredBoxIds.length) {
      const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
      // The model writes the box under whichever key it feels like -- uniqueBoxID,
      // uniqueBoxId, or boxNumber carrying the PRINTED number. All three mean the
      // same box to the customer, so all three are read.
      const sent = String(body.uniqueBoxID ?? body.uniqueBoxId ?? body.boxNumber ?? "");
      let chosen: string | null = offeredBoxIds.includes(sent) ? sent : null;
      if (sent && !chosen) {
        // The model builds this id rather than copying it, so it arrives with a
        // prefix added or dropped. Match on the digits that are actually a box.
        chosen = uniqueByNumber[sent] ?? offeredBoxIds.find((id) => id.endsWith(sent) || sent.endsWith(id)) ?? null;
      }
      /**
       * A WRONG PREFIX, NOT A MISSING ONE (12 November, staging).
       *
       * FreeBoxes listed box 72423 as uniqueBoxId 172423; the model wrote
       * 2072423 — the "2" prefix it had seen on other MyBox ids, plus a 0. Neither
       * id ends with the other, so the match above found nothing, the invented id
       * went out, and Emirates Post answered 108 BOX_NOT_FREE for a box they had
       * just listed as free. Twice, two boxes. So: the printed number the sent id
       * ends with, and failing that the box the customer chose on the case.
       */
      if (sent && !chosen) {
        const nums = Object.keys(uniqueByNumber)
          .filter((n) => n.length >= 3 && sent.endsWith(n) && offeredBoxIds.includes(uniqueByNumber[n]!))
          .sort((a, b) => b.length - a.length);
        const caseBox = String(opts.caseBoxNumber?.() ?? "").trim();
        chosen =
          (nums[0] ? uniqueByNumber[nums[0]] : undefined) ??
          (caseBox && offeredBoxIds.includes(uniqueByNumber[caseBox] ?? "") ? uniqueByNumber[caseBox] : undefined) ??
          null;
      }
      /**
       * ON `uniqueBoxID`, WHICHEVER KEY IT ARRIVED UNDER.
       *
       * This used to run only in the branch above — only when the id the model
       * sent did NOT match one we had offered. On MyBox that is every time,
       * because their uniqueBoxId carries a prefix the printed number does not
       * (2098 is offered as 22098), so the correction always fired and the key
       * was always fixed on the way through.
       *
       * On MyHome and MyHome Instant uniqueBoxId and boxId are THE SAME NUMBER.
       * So a model that wrote the box under `boxNumber` sent a number that
       * matched perfectly, took the early exit, and went out with no
       * `uniqueBoxID` at all. Emirates Post answered 108 BOX_NOT_FREE — for a box
       * they had listed as free ninety seconds earlier — and the customer was
       * told their box had been taken, twice, in two emirates.
       *
       * Production, 10 September: MYHOMEF box 970081 at Sharjah, then 910500 at
       * Dubai. A reservation that succeeds carries `uniqueBoxID` and nothing
       * else identifying the box, so the other spellings go with it.
       */
      if (chosen) {
        if (body.uniqueBoxID !== chosen || body.uniqueBoxId !== undefined || body.boxNumber !== undefined) {
          void audit({
            agentId,
            conversationId: opts.conversationId,
            actor: "system",
            action: "integration_input_corrected",
            payload: {
              tool: toolName,
              field: "uniqueBoxID",
              was: JSON.stringify({ uniqueBoxID: body.uniqueBoxID, uniqueBoxId: body.uniqueBoxId, boxNumber: body.boxNumber }),
              now: chosen,
              reason: "the reservation identifies the box by uniqueBoxID",
            },
          }).catch(() => {});
        }
        body.uniqueBoxID = chosen;
        delete body.uniqueBoxId;
        delete body.boxNumber;
        input = { ...input, body };
      }

      /**
       * WHETHER THERE IS A PHYSICAL BOX TO COLLECT.
       *
       * Emirates Post price the reservation on this flag and refuse to price it
       * when it disagrees with the bundle: a MyBox reserved with false, or a
       * MyHome with true, comes back unpriced. It was left entirely to the model
       * and named only in the error text it gets afterwards — so the first the
       * customer heard was a reservation that failed for a reason nobody could
       * see.
       *
       * The bundle decides it, not a judgement: MyHome and MyHome Instant are
       * delivered to the customer's door and carry no box to collect; MyBox and
       * every corporate bundle are collected at a branch. Set only when the
       * model left it out — an explicit choice is theirs to make and to be told
       * about by the error.
       */
      const bundleForBox = String(body.bundleId ?? body.bundleID ?? "").toUpperCase();
      if (body.physicalBoxRequired === undefined && bundleForBox) {
        const delivered = /^MYHOME/.test(bundleForBox);
        body.physicalBoxRequired = !delivered;
        input = { ...input, body };
      }

      // THE BRANCH THE BOX CAME FROM, NOT THE ONE THE MODEL REMEMBERS.
      //
      // Production, 8 September. FreeBoxes was called for officeId 201 and
      // returned box 2062 (uniqueBoxId 22062). Rental/Select then went out as
      // {boxNumber: "2062", locationId: "206"} -- the right box, the wrong
      // branch -- and Emirates Post answered 108 BOX_NOT_FREE, which is true of
      // 2062 at 206 and false of 2062 at 201. The customer was told the box had
      // been taken since they picked it, walked back to the list, and given
      // numbers from a branch they had not chosen.
      //
      // A box number only means something next to the branch it was listed at,
      // and we know that branch: it is the one we asked FreeBoxes about.
      const at = chosen ? offeredBoxAt[chosen] : undefined;
      const locKey = body.locationId !== undefined ? "locationId" : body.LocationId !== undefined ? "LocationId" : null;
      if (at && locKey && String(body[locKey] ?? "") !== at) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "integration_input_corrected",
          payload: { tool: toolName, field: locKey, was: String(body[locKey] ?? ""), now: at, box: chosen, reason: "the box was offered at a different branch" },
        }).catch(() => {});
        body[locKey] = at;
        input = { ...input, body };
      }
    }

    // A BOX WE ALREADY HOLD IS NOT A BOX SOMEONE ELSE TOOK.
    //
    // 4 Sep: box 902015 was reserved at 13:16:21 (hold 260612174, AED 765). The
    // customer tapped "Pay with my saved Visa", the model called Select AGAIN on
    // the same box 26 seconds later, and Emirates Post answered 108 BOX_NOT_FREE
    // — correctly, because WE were holding it. The chat told the customer someone
    // else had just taken their box and walked them back to the box list, with
    // the reservation they had already been quoted still live behind them. The
    // same shape ended the corporate flow.
    //
    // Selecting a box twice is not a second reservation; the reservation already
    // in hand IS the answer. Serve it, and never spend the customer's box on a
    // call that can only refuse it.
    if (/rental_select$/i.test(toolName) && lastHold) {
      const body = (input?.body ?? {}) as Record<string, unknown>;
      const asked = String(body.uniqueBoxID ?? body.uniqueBoxId ?? "");
      const bundle = String(body.bundleId ?? "");
      const live = !lastHold.expiresAt || Date.parse(
        lastHold.expiresAt.endsWith("Z") || /[+-]\d\d:?\d\d$/.test(lastHold.expiresAt)
          ? lastHold.expiresAt
          : `${lastHold.expiresAt}Z`
      ) > Date.now();
      // The TERM has to match too. 15:54: the customer had picked two years, the
      // first reservation went out for one, the model corrected itself and asked
      // again with the two-year date — and this guard handed back the one-year
      // hold because the box number was the same. Same box, different term, is a
      // different reservation and must be made afresh.
      const wantedExpiry = asStr(body.poBoxExpiryDate);
      const sameTerm = !wantedExpiry || !lastHold.expiryDate || wantedExpiry === lastHold.expiryDate;
      if (asked && asked === lastHold.uniqueBoxId && (!bundle || bundle === lastHold.bundleId) && sameTerm && live) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "rental_select_reused_hold",
          payload: { tool: toolName, method: entry.op.method, path: entry.op.path, input: input ?? {}, response: `hold ${lastHold.reference} already covers box ${asked}` },
        }).catch(() => {});
        return {
          result:
            `This box is ALREADY RESERVED BY THIS CONVERSATION — reservation ${lastHold.reference}` +
            (typeof lastHold.amount === "number" ? `, total AED ${lastHold.amount.toFixed(2)}` : "") +
            (lastHold.expiresAt ? `, held until ${lastHold.expiresAt}` : "") +
            ". Emirates Post was NOT called again: reserving a box a second time answers 108 BOX_NOT_FREE because the first reservation is holding it, and relaying that told a customer their own box had been taken by someone else. Nothing has gone wrong and the customer has lost nothing. Do NOT tell them the box is unavailable, do NOT offer them another number, and do NOT reserve anything again — continue from this reservation straight to Rental/Save.",
        };
      }
    }

    // DO NOT ASK WHETHER THEY HAVE PAID WHILE THEY ARE STILL PAYING.
    //
    // 4 Sep, order 260972870: created 15:36:18, asked about at 15:36:44. Nobody
    // opens a payment page, reads a card number off a card and types it in
    // twenty-six seconds. Every payment that settled today was confirmed after
    // the customer had finished; every "not paid" came from a check made 26 to
    // 57 seconds after the order was created, while the page was still open.
    //
    // Asking early is not free. It is a POST against the backend's payment
    // record, it answers paymentStatus 2 for an order that has simply not been
    // paid YET, and the chat then tells the customer their payment failed and
    // hands them another link -- while the page they are typing into is open in
    // front of them. So the first check waits until they have plausibly had time.
    // NOT anchored, deliberately. The rental's confirm tool is called
    // `…post_api_Rental_UpdatePayment_paymentReferenceNo` — the path parameter is
    // part of the name — so `/updatepayment$/` matched nothing, and both this
    // wait and the paid-at stamp below were dead code for every rental. The
    // signed-in renewal's `post_api_Renewal_ConfirmPayment` was missed the other
    // way, by a pattern that only named the GUEST one.
    if (/(updatepayment|confirmpayment)/i.test(toolName) && gatewayPayment?.openedAt && !gatewayPayment.paidAt && !opts.mockPayable) {
      const age = Date.now() - Date.parse(gatewayPayment.openedAt);
      if (Number.isFinite(age) && age >= 0 && age < PAYMENT_SETTLE_GRACE_MS) {
        const wait = Math.ceil((PAYMENT_SETTLE_GRACE_MS - age) / 1000);
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "payment_check_too_early",
          payload: {
            tool: toolName,
            method: entry.op.method,
            path: entry.op.path,
            input: input ?? {},
            response: `The order was opened ${Math.round(age / 1000)}s ago; not asking for another ${wait}s.`,
          },
        }).catch(() => {});
        return {
          result:
            `NOT ASKED YET. This order was created ${Math.round(age / 1000)} seconds ago and the customer is very likely still on the payment page — nobody types a card number in that time. Asking now would come back "not paid" for an order that has simply not been paid YET, and telling them that while their payment page is open is how a payment that was about to go through gets abandoned. Say you will confirm it the moment it lands, ask them to finish on the payment page, and check again in about ${wait} seconds. Do NOT say the payment failed, do NOT say it has not come through, and do NOT offer them a new payment link.`,
        };
      }
    }

    // WHO IS RENEWING: the words the customer chose, turned back into Emirates
    // Post's key here rather than carried through the conversation as a number.
    // If the options have not been read this turn, read them — the same cache
    // usually makes that free — rather than sending a label the backend will
    // refuse.
    if (/(guest_renewal_save|renewal_save)$/i.test(toolName)) {
      const body = (input?.body ?? {}) as Record<string, unknown>;
      const kyc = (body.customerKYC ?? {}) as Record<string, unknown>;
      const asked = asStr(body.renewedBy) ?? asStr(kyc.renewalUserCapacity) ?? "";
      if (asked && !/^\d+$/.test(asked)) {
        if (!renewedByOptions.size) {
          const optionsTool = [...map.keys()].find((t) => /renewedbyoptions/i.test(t));
          if (optionsTool) await exec(optionsTool, {}).catch(() => null);
        }
        const want = asked.trim().toLowerCase();
        const key =
          [...renewedByOptions].find(([, v]) => v.trim().toLowerCase() === want)?.[0] ??
          Object.entries(RENEWED_BY_EN).find(([, v]) => v.trim().toLowerCase() === want)?.[0] ??
          // "Owner" for "The owner", "company employee" for "A company employee".
          Object.entries(RENEWED_BY_EN).find(([, v]) => v.toLowerCase().includes(want) || want.includes(v.toLowerCase().replace(/^(the|a|an) /, "")))?.[0];
        if (key) {
          body.renewedBy = key;
          if (kyc.renewalUserCapacity !== undefined) (body.customerKYC as Record<string, unknown>).renewalUserCapacity = key;
          void audit({
            agentId,
            conversationId: opts.conversationId,
            actor: "system",
            action: "renewed_by_resolved",
            payload: {
              tool: toolName,
              method: entry.op.method,
              path: entry.op.path,
              input: { asked },
              response: `"${asked}" is Emirates Post's option ${key}; the key was substituted for the save.`,
            },
          }).catch(() => {});
        }
      }
    }

    // A RENEWAL IS SAVED AS WHAT IT WAS PRICED AS.
    //
    // The bundle id and the expiry are chosen by the customer, priced by
    // Emirates Post, and then rewritten from memory on the save: "BR" was
    // priced, "PRE" and "PREMIUM" were sent, and 105 INVALID BUNDLE OR RENT TYPE
    // came back both times. Neither value was ever in doubt.
    if (/(guest_renewal_save|renewal_save)$/i.test(toolName) && lastPriced) {
      const body = (input?.body ?? {}) as Record<string, unknown>;
      const fixes: string[] = [];
      if (asStr(body.newBundleId) && asStr(body.newBundleId) !== lastPriced.bundleId) {
        fixes.push(`newBundleId ${String(body.newBundleId)} -> ${lastPriced.bundleId}`);
        body.newBundleId = lastPriced.bundleId;
      }
      if (asStr(body.expiryDate) && asStr(body.expiryDate) !== lastPriced.expiryDate) {
        fixes.push(`expiryDate ${String(body.expiryDate)} -> ${lastPriced.expiryDate}`);
        body.expiryDate = lastPriced.expiryDate;
      }
      if (lastPriced.amount !== null && body.totalAmount !== lastPriced.amount) {
        fixes.push(`totalAmount ${String(body.totalAmount)} -> ${lastPriced.amount}`);
        body.totalAmount = lastPriced.amount;
      }
      if (fixes.length) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "renewal_save_corrected",
          payload: {
            tool: toolName,
            method: entry.op.method,
            path: entry.op.path,
            input: { fixes },
            response: "The save was rewritten to match the renewal Emirates Post actually priced.",
          },
        }).catch(() => {});
      }
    }

    // Rental/Save: use the hold we were actually issued, whatever the model wrote.
    if (/rental_save$/i.test(toolName)) {
      if (!lastHold) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "integration_call_failed",
          payload: { tool: toolName, method: entry.op.method, path: entry.op.path, input: input ?? {}, response: "REFUSED LOCALLY: no hold on this case" },
        }).catch(() => {});
        return {
          result:
            "No hold exists for this rental. Emirates Post records a rental against a reservation created by Rental/Select, and that call has not succeeded in this conversation — so this save would fail with ERROR_GETTING_HOLD_DETAILS whatever is sent. Call Rental/Select first with the box's uniqueBoxId, then save. Do NOT invent a reference and do NOT take payment until the hold is confirmed.",
          isError: true,
        };
      }
      /**
       * AND A HOLD FOR ONE TERM CANNOT PAY FOR ANOTHER.
       *
       * The refusal above covers having no reservation at all. This covers
       * having the WRONG one: the customer changed the duration after the box
       * was held, nothing re-reserved it, and Emirates Post would charge the
       * held term while the customer believes they bought the chosen one.
       *
       * Refusing costs one more call. Not refusing costs a customer a year of
       * the subscription they paid for.
       */
      const mismatch = holdTermMismatch(lastHold.expiryDate, opts.chosenDuration?.() ?? null);
      if (mismatch) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "integration_call_failed",
          payload: {
            tool: toolName,
            method: entry.op.method,
            path: entry.op.path,
            input: input ?? {},
            response: `REFUSED LOCALLY: the hold is for ${mismatch.held} year(s), the customer chose ${mismatch.chosen}`,
          },
        }).catch(() => {});
        return {
          result:
            `THE RESERVATION IS FOR THE WRONG TERM — NOTHING WAS SENT AND NOTHING IS LOST. The box is held for ${mismatch.held} year(s), ` +
            `but the customer has since chosen ${mismatch.chosen}. Emirates Post charges against the reservation, so saving now would sell them ` +
            `${mismatch.held} year(s) at the ${mismatch.held}-year price while every figure on screen says ${mismatch.chosen}. ` +
            `Call Rental/Select again for the SAME box with the expiry date for ${mismatch.chosen} year(s), then save. ` +
            `Do not quote a total, and do not open a payment, until that reservation has come back.`,
          isError: true,
        };
      }
      const body = (input?.body ?? {}) as Record<string, unknown>;
      let patched = false;
      if (body.subscriptionReferenceNumber !== lastHold.reference) {
        body.subscriptionReferenceNumber = lastHold.reference;
        patched = true;
      }
      // THE AMOUNT IS NOT THE MODEL'S TO WRITE. Emirates Post charges what this
      // field says: 700 on one attempt, 670 on the retry, for one unchanged
      // rental. It is computed from the reservation and the customer's own
      // choices — the same function the summary card uses — so the card and the
      // charge cannot say different things.
      const facts = opts.rentalSaveFacts?.();
      // PRICE WHAT THIS PAYLOAD ACTUALLY ASKS FOR.
      //
      // Reading the customer's choices off the CASE looked right and is not:
      // the case is written when the turn ends, and since the preferences step
      // moved after the reservation, the courier choice and the save now happen
      // in the same round — so the save was priced against a case that did not
      // yet know about it. Summary AED 700, order AED 670, twice in a row.
      //
      // The payload does know. It carries `additionalServiceDetailList` and a
      // `keyDeliveryAddress`, and those are the services Emirates Post is being
      // asked to provide. Charging for exactly what is being requested cannot
      // drift from it, whatever the case knows at that instant.
      const services = Array.isArray(body.additionalServiceDetailList)
        ? (body.additionalServiceDetailList as Record<string, unknown>[])
        : [];
      // Only if Emirates Post PRICED it on this reservation. A KEY-DELIVERY
      // line sent for a bundle that has none returns 223
      // INVALID_ADDITIONAL_SERVICE and takes the whole rental with it — and
      // charging for it would be charging for a service they do not sell.
      const courierOffered = (lastHold.services ?? []).some((sv) => /key[-_ ]?delivery/i.test(sv));
      const courierAsked =
        courierOffered &&
        (services.some((sv) => /key[-_ ]?delivery/i.test(String(sv?.serviceType ?? ""))) ||
          Boolean(body.keyDeliveryAddress) ||
          Boolean(facts?.keyDelivery));
      // Asked for on a bundle that cannot provide it: drop it rather than fail.
      if (!courierOffered && (services.length || body.keyDeliveryAddress)) {
        body.additionalServiceDetailList = services.filter(
          (sv) => !/key[-_ ]?delivery/i.test(String(sv?.serviceType ?? ""))
        );
        delete body.keyDeliveryAddress;
        patched = true;
      }
      // The customer asked for it and the payload forgot to request it: a
      // courier they chose, paid for and never receive is the worse half of this.
      if (courierAsked && !services.some((sv) => /key[-_ ]?delivery/i.test(String(sv?.serviceType ?? "")))) {
        body.additionalServiceDetailList = [...services, { quantity: 1, serviceType: "KEY-DELIVERY" }];
        patched = true;
      }
      // And somewhere to deliver it to. A courier line with no address is a
      // charge for a delivery nobody can make.
      if (courierAsked && !body.keyDeliveryAddress && facts?.keyDeliveryAddress) {
        body.keyDeliveryAddress = facts.keyDeliveryAddress;
        patched = true;
      }
      /**
       * AND A COURIER WITH NOWHERE TO GO IS NOT SAVED (2026-09-29).
       *
       * The two repairs above cover a payload that forgot the service line or
       * forgot to copy an address we hold. Neither covers the case that was
       * reported: nobody ever ASKED for the address, so the case has none, the
       * payload has none, and there is nothing to copy.
       *
       * Emirates Post accepts that save. The customer pays AED 30 for a
       * delivery, the order carries no destination, and the failure surfaces
       * days later as a key that never came. Refusing costs one more question;
       * not refusing costs the customer their key.
       */
      if (courierAsked && !body.keyDeliveryAddress) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "rental_save_blocked_no_address",
          payload: { tool: toolName, method: entry.op.method, path: entry.op.path },
        }).catch(() => {});
        return {
          result:
            `NOT SAVED, AND NOTHING HAS GONE WRONG. This rental asks Emirates Post to COURIER the key, and the payload carries no address to deliver it to. ` +
            `Saving it would charge the customer for a delivery with no destination, and they would find out when the key did not arrive. ` +
            `Ask them where to send it — a map control is offered in the chat for exactly this, so let them pin it or type it — and record what they give you with collect_field: home_building, home_street, home_area, and home_villa_apt if there is one. Then call this again. ` +
            `Do NOT tell the customer the booking failed, do NOT offer a callback, and do NOT re-reserve the box: the reservation is intact and nothing has been charged. ` +
            `If they would rather collect the key from the branch after all, record that instead and save without Key Delivery.`,
          isError: true,
        };
      }
      if (courierAsked !== Boolean(services.length) || !body.keyDeliveryAddress) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "rental_save_courier_checked",
          payload: {
            tool: toolName,
            method: entry.op.method,
            path: entry.op.path,
            input: { courierAsked, servicesSent: services.length, addressPresent: Boolean(body.keyDeliveryAddress) },
            response: "Key delivery reconciled between the customer's choice and the save payload.",
          },
        }).catch(() => {});
      }
      const agents = Array.isArray(body.listBoxAgentDetail) ? (body.listBoxAgentDetail as unknown[]).length : 1;
      const owed =
        typeof lastHold.amount === "number"
          ? rentalTotal(
              { base: lastHold.amount, agentExtraPrice: lastHold.agentExtraPrice, keyDeliveryPrice: lastHold.keyDeliveryPrice },
              { agentCount: Math.max(1, agents), keyDelivery: courierAsked }
            ).total
          : null;
      if (owed !== null && owed > 0 && body.totalAmount !== owed) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "rental_save_amount_corrected",
          payload: {
            tool: toolName,
            method: entry.op.method,
            path: entry.op.path,
            input: { sent: body.totalAmount, charged: owed, courier: courierAsked, agents },
            response: `The save was about to ask for ${String(body.totalAmount)}; the reservation plus the services it requests come to ${owed}.`,
          },
        }).catch(() => {});
        body.totalAmount = owed;
        patched = true;
      }
      // The rest of what the payload must state, and what a 157 was hiding: a
      // save arrived with none of these and Emirates Post answered
      // ERROR_GETTING_HOLD_DETAILS, which names the hold and not the four
      // missing fields.
      for (const [key, value] of [
        ["boxNumber", facts?.boxNumber],
        ["emirateCode", facts?.emirateCode],
        ["newBundleId", facts?.bundleId ?? lastHold.bundleId],
      ] as const) {
        if (value && !body[key]) { body[key] = /^\d+$/.test(String(value)) && key === "boxNumber" ? Number(value) : value; patched = true; }
      }
      // THE SAVED CARD IS NOT THE MODEL'S TO WRITE.
      //
      // 15:54: `"savedCard": {"scheme":"Visa","cardToken":"1111","maskedPan":
      // "XXXXXXXXXXXX1111"}`. The customer's real token is a 60-character
      // tokenised pan; "1111" is the last four digits of their card, made up to
      // fill the field. Emirates Post refused with 157 ERROR_GETTING_HOLD_DETAILS
      // — an error that names the hold and says nothing about the card — and the
      // chat told the customer AED 400 had been charged to their Visa. Nothing
      // had been charged. No order existed.
      //
      // There is exactly one place a card token can come from: the saved-cards
      // lookup. If it says the customer has one, that is what goes; if it says
      // they have none, no card goes at all.
      const props = (body.paymentProperties ?? {}) as Record<string, unknown>;
      const written = props.savedCard as Record<string, unknown> | undefined;
      // ONLY the five fields the spec defines for savedCard: expiry, scheme,
      // cardToken, maskedPan, cardholderName. The saved-cards lookup returns the
      // whole card record — isDefault, isExpired and the rest — and substituting
      // it wholesale started sending Emirates Post a shape their contract does
      // not describe. Every payment that has ever settled carried exactly these
      // five; the three that did not settle after 16:10 carried seven.
      const raw = opts.savedCard ? await opts.savedCard().catch(() => null) : null;
      const real = raw
        ? (Object.fromEntries(
            (["expiry", "scheme", "cardToken", "maskedPan", "cardholderName"] as const)
              .map((k) => [k, (raw as Record<string, unknown>)[k]])
              .filter(([, v]) => v !== undefined && v !== null && v !== "")
          ) as Record<string, unknown>)
        : null;
      if (written) {
        if (!real) {
          delete props.savedCard;
          patched = true;
        } else if (
          String(written.cardToken ?? "") !== String(real.cardToken ?? "") ||
          Object.keys(written).some((k) => !(k in real))
        ) {
          props.savedCard = real;
          patched = true;
          void audit({
            agentId,
            conversationId: opts.conversationId,
            actor: "system",
            action: "rental_save_card_corrected",
            payload: {
              tool: toolName,
              method: entry.op.method,
              path: entry.op.path,
              input: { sentTokenLength: String(written.cardToken ?? "").length },
              response: "The save carried a card token the saved-cards lookup did not issue; the real one was substituted.",
            },
          }).catch(() => {});
        }
      }
      // A SAVE CANNOT DISAGREE WITH ITS OWN RESERVATION. On 4 Sep the save
      // claimed `expiryDate: 2028-09-03` and AED 400 over a hold made to
      // 2027-09-03 for 370. Emirates Post prices from the hold, so the gateway
      // asked for a year — and the two-year rental the customer had chosen
      // existed only in our sentences. The reservation is the fact.
      if (lastHold.expiryDate && body.expiryDate && body.expiryDate !== lastHold.expiryDate) {
        body.expiryDate = lastHold.expiryDate;
        patched = true;
      }
      // billingDetail is optional in the spec and mandatory in practice. Without it
      // the call comes back 400 {"Error":"Error from payment gateway"} — a message
      // that names the gateway and says nothing about the field it is missing, and
      // which the agent duly relayed as a fault on Emirates Post's side. Verified
      // against staging: identical payload, billingDetail added, HTTP 200.
      // COMPLETE it, do not merely supply it when absent. Skipping whenever the
      // model had written something left a billingDetail of firstName, lastName and
      // emailAddress only — no address, city or country — and that save came back
      // 157. Every save that carried all six fields has succeeded.
      /**
       * THE WHOLE PROFILE, NOT ONLY THE ID (12 November).
       *
       * Every new rental on production — 21 Oct, 2 Nov, 11 Nov, three paid
       * customers — died at the save with 115 USER_PROFILE_INVALID while every
       * renewal went through. All six failed saves carried `userProfile:
       * {idNumber}` and nothing else, and the billing name and email built from
       * that profile went out blank. The contract asks for customerNameEN,
       * mobileNumber, email and idNumber; the model wrote one of the four and
       * the idNumber stamp below made sure of that one only.
       *
       * Filled where missing from the signed-in customer's own Emirates Post
       * profile, then from the contact details already on this save. Never
       * overwrites what was written.
       */
      if (opts.verifiedProfile || body.contactEmail || body.contactPhone) {
        const up = (body.userProfile ?? {}) as Record<string, unknown>;
        const blank = (v: unknown) => !String(v ?? "").trim();
        // The documented save that worked sent idType beside idNumber; none of
        // the failed ones did.
        if (!blank(up.idNumber) && blank(up.idType)) {
          up.idType = "EmiratesID";
          body.userProfile = up;
          patched = true;
        }
        /**
         * The shape Emirates Post IT gave as correct (12 November): customerNameAr,
         * customerNameEN, email, idNumber, idType, language, mobileNumber, the
         * mobile written 971XXXXXXXXX. The account record masks its mobile
         * (`*********123`), so a masked one is never sent: the save's own
         * contact phone is, normalised.
         */
        const realMobile = (v: unknown) => {
          const s = String(v ?? "").trim();
          if (!s || s.includes("*")) return "";
          const d = s.replace(/[^\d]/g, "");
          if (/^9715\d{8}$/.test(d)) return d;
          if (/^05\d{8}$/.test(d)) return "971" + d.slice(1);
          if (/^5\d{8}$/.test(d)) return "971" + d;
          return d.length >= 9 ? d : "";
        };
        if (!blank(up.mobileNumber)) {
          const n = realMobile(up.mobileNumber);
          if (n && n !== up.mobileNumber) {
            up.mobileNumber = n;
            body.userProfile = up;
            patched = true;
          } else if (!n) {
            delete up.mobileNumber;
            body.userProfile = up;
            patched = true;
          }
        }
        // "English" or "Arabic", whatever was written. The model writes "en" or
        // "EN", Emirates Post refuses both (400, userProfile.language), and every
        // production rental on 7 and 8 December failed its first save on it.
        {
          const was = String(up.language ?? "").trim();
          const lang = (blank(up.language) ? String(opts.locale ?? "") : was).toLowerCase().startsWith("ar") ? "Arabic" : "English";
          if (was !== lang) {
            up.language = lang;
            body.userProfile = up;
            patched = true;
          }
        }
        if (blank(up.customerNameEN) || blank(up.customerNameAr) || blank(up.mobileNumber) || blank(up.email)) {
          const known = opts.verifiedProfile ? await opts.verifiedProfile().catch(() => null) : null;
          const before = JSON.stringify(up);
          if (blank(up.customerNameEN) && known?.name) up.customerNameEN = known.name;
          if (blank(up.customerNameAr) && known?.nameAr) up.customerNameAr = known.nameAr;
          if (blank(up.mobileNumber)) {
            const m = realMobile(known?.mobile) || realMobile(body.contactPhone);
            if (m) up.mobileNumber = m;
          }
          if (blank(up.email)) {
            const e = known?.email || String(body.contactEmail ?? "").trim();
            if (e) up.email = e;
          }
          if (JSON.stringify(up) !== before) {
            body.userProfile = up;
            patched = true;
            void audit({
              agentId,
              conversationId: opts.conversationId,
              actor: "system",
              action: "rental_save_profile_completed",
              payload: {
                tool: toolName,
                method: entry.op.method,
                path: entry.op.path,
                input: { fields: ["customerNameEN", "customerNameAr", "mobileNumber", "email"].filter((k) => !blank(up[k])), hadName: Boolean(known?.name) },
                response: "userProfile carried only some of customerNameEN, mobileNumber, email; completed from the signed-in profile and the save's contact details.",
              },
            }).catch(() => {});
          }
        }
      }
      const pay = (body.paymentProperties ?? {}) as Record<string, unknown>;
      const u = (body.userProfile ?? {}) as Record<string, unknown>;
      const full = String(u.customerNameEN ?? u.customerNameAr ?? "").trim();
      const cut = full.lastIndexOf(" ");
      const emirate = String((input as Record<string, unknown>)?.emirateCode ?? body.emirateCode ?? "").trim();
      const given = (pay.billingDetail ?? {}) as Record<string, unknown>;
      const filled = {
        firstName: String(given.firstName ?? "") || (cut > 0 ? full.slice(0, cut) : full),
        lastName: String(given.lastName ?? "") || (cut > 0 ? full.slice(cut + 1) : ""),
        emailAddress: String(given.emailAddress ?? "") || String(u.email ?? ""),
        address: String(given.address ?? "") || emirate || "United Arab Emirates",
        cityName: String(given.cityName ?? "") || emirate || "United Arab Emirates",
        countryName: String(given.countryName ?? "") || "United Arab Emirates",
      };
      if (JSON.stringify(given) !== JSON.stringify(filled)) {
        pay.billingDetail = filled;
        body.paymentProperties = pay;
        patched = true;
      }

      /**
       * WHO THE SUBSCRIPTION IS FOR. STAMPED, NOT REMEMBERED.
       *
       * 18 September, from the app: a rental reached the payment step and came
       * back `115 USER_PROFILE_INVALID` with the box already reserved. The save
       * that had worked the day before differed by one field —
       * `userProfile.idNumber` — and their check is presence, not validity: the
       * save that succeeded carried the literal string "784-XXXX-XXXXXXX-X",
       * which is a placeholder the model typed, and Emirates Post wrote it into
       * a real subscription record without complaint.
       *
       * So the field was deciding whether a rental completed on whether the
       * model happened to have an identity in front of it, and when it did not
       * have one it made a plausible-looking one up. Both are ours to stop. The
       * Emirates ID is a verified fact about the customer, held by us, and it is
       * stamped here the way the billing detail above is.
       *
       * A value the model wrote is kept only if it is a real Emirates ID —
       * fifteen digits beginning 784. Anything else is replaced where we know
       * better, and where we do not, the call is refused: a save that fails is
       * recoverable and a national id invented for someone else's records is not.
       */
      if (opts.verifiedEmiratesId) {
        const written = String(u.idNumber ?? "").trim();
        const plausible = (v: string) => /^784\d{12}$/.test(v.replace(/\D/g, ""));
        if (!plausible(written)) {
          const verified = await opts.verifiedEmiratesId().catch(() => null);
          if (verified && plausible(verified)) {
            u.idNumber = verified.replace(/\D/g, "");
            body.userProfile = u;
            patched = true;
            if (written) {
              void audit({
                agentId,
                conversationId: opts.conversationId,
                actor: "system",
                action: "rental_save_identity_corrected",
                payload: {
                  tool: toolName,
                  method: entry.op.method,
                  path: entry.op.path,
                  input: { wrote: written.length, shape: written.replace(/\d/g, "#") },
                  response: "The save carried an Emirates ID that is not one; the verified id was substituted.",
                },
              }).catch(() => {});
            }
          } else {
            void audit({
              agentId,
              conversationId: opts.conversationId,
              actor: "system",
              action: "rental_save_identity_missing",
              payload: {
                tool: toolName,
                method: entry.op.method,
                path: entry.op.path,
                input: { wrote: written.replace(/\d/g, "#") },
                response: "No verified Emirates ID for this session; the save was refused rather than sent without one.",
              },
            }).catch(() => {});
            return {
              result:
                "REFUSED LOCALLY: this rental cannot be saved because we do not hold a verified Emirates ID for this customer, " +
                "and Emirates Post answers 115 USER_PROFILE_INVALID without one. Do NOT invent an id, do not put a placeholder " +
                "in idNumber, and do not retry this call with one. Nothing has been charged and their box reservation still " +
                "stands. Ask the customer to sign in again — that is what supplies it — and if they already are, offer them a " +
                "callback and give them ONLY the reservation reference.",
              isError: true,
            };
          }
        }
      }

      // Did these company details come from Emirates Post, or from the customer?
      //
      // A corporate rental carries IsCorporateInfoAutoPopulated. It is true when
      // the company was picked from the GSB licence registry — Emirates Post
      // already holds those details and its own portal then sends no trade
      // licence scan at all — and false when the customer typed the licence
      // number and uploaded the documents. We were never setting it, so every
      // corporate rental looked like the manual kind.
      const corp = (body.mainCorporateProfile ?? {}) as Record<string, unknown>;
      if (Object.keys(corp).length) {
        const known = gsbCompanies;
        const fromGsb =
          known.has(normaliseCompanyKey(corp.tradeLicenseNo)) ||
          known.has(normaliseCompanyKey(corp.companyNameEn)) ||
          known.has(normaliseCompanyKey(corp.companyNameAr));
        if (body.IsCorporateInfoAutoPopulated !== fromGsb) {
          body.IsCorporateInfoAutoPopulated = fromGsb;
          patched = true;
        }
      }

      // The key delivery address, in the shape their own flow writes it.
      //
      // keyDeliveryAddress.deliveryAddress is a single string, and their portal
      // builds it from the parts: "<area>, <street>, No:<villa>, <extra>". We
      // sent whatever the customer typed -- the same field, but not the same
      // thing to read on a delivery run. Where the structured parts exist, and
      // only where they say more than what is already there, compose it.
      const kd = body.keyDeliveryAddress as Record<string, unknown> | undefined;
      if (kd) {
        const next = { ...kd };
        const mh = (body.myHomeProfile ?? {}) as Record<string, unknown>;
        const addr = (mh.myHomeAddress ?? {}) as Record<string, unknown>;
        const custAddr = (u.customersAddress ?? {}) as Record<string, unknown>;
        // regionName on myHomeAddress is the CODE; the readable name is the one
        // written onto the customer's own address record when the pin resolved.
        const area = asStr(custAddr.regionName);
        const street = asStr(addr.streetOrLandmark) || asStr(custAddr.streetOrLandmark);
        const villa = asStr(addr.villaOrApartmentNo) || asStr(custAddr.villaOrApartmentNo);
        const building = asStr(addr.buildingName) || asStr(custAddr.buildingName);
        const composed = [area, street, villa ? `No:${villa}` : "", building].filter(Boolean).join(", ");
        if (composed && (street || villa) && composed.length > asStr(next.deliveryAddress).length) {
          next.deliveryAddress = composed;
        }
        if (!asStr(next.emirateCode)) next.emirateCode = asStr(addr.emirateCode) || asStr(custAddr.emirateCode);
        if (!asStr(next.name)) next.name = asStr(u.customerNameEN);
        if (!asStr(next.mobileNo)) next.mobileNo = asStr(u.mobileNumber);
        if (JSON.stringify(next) !== JSON.stringify(kd)) {
          body.keyDeliveryAddress = next;
          patched = true;
        }
      }

      // The card they already have with Emirates Post.
      //
      // A signed-in customer with a card on file was being sent to the payment
      // page to type it again -- the journey said "if a saved card is on file,
      // use it directly" and nothing behind that sentence did anything. Their own
      // rent flow puts the card on paymentProperties.savedCard and still opens
      // the payment page, so this pre-selects it there. It charges nothing by
      // itself; the customer still completes the payment and can change the card.
      if (opts.savedCard && !pay.savedCard) {
        const card = await opts.savedCard().catch(() => null);
        if (card?.cardToken) {
          pay.savedCard = {
            cardToken: card.cardToken,
            maskedPan: card.maskedPan ?? "",
            expiry: card.expiry ?? "",
            scheme: card.scheme ?? "",
            cardholderName: card.cardholderName ?? "",
          };
          body.paymentProperties = pay;
          patched = true;
        }
      }

      // The return URL is ours to set, not the model's to remember.
      const ret = opts.paymentReturnUrl;
      if (ret && pay.paymentReturnUrl !== ret) {
        pay.paymentReturnUrl = ret;
        body.paymentProperties = pay;
        patched = true;
      }

      // MyHome is delivered to the customer's door, and Emirates Post will only
      // accept an address whose AREA it recognises -- as a code from its masters
      // service ("DXB-84"), which is what the portal puts in regionName. A typed
      // address goes in as "Sobha Hartland" and comes back 173
      // MYHOME_ADDDRESSNOT_FOUND, an error that names no field and reads like an
      // outage. Resolve the code here, and refuse rather than guess: delivering a
      // year of someone's post to the wrong area is worse than asking again.
      const bundleId = String(lastHold.bundleId ?? "").toUpperCase();
      if (/^MYHOME/.test(bundleId) || body.myHomeProfile) {
        const mh = { ...((body.myHomeProfile ?? {}) as Record<string, unknown>) };
        const addr = { ...((mh.myHomeAddress ?? {}) as Record<string, unknown>) };
        /**
         * THE ADDRESS'S OWN EMIRATE (revised 2026-10-16).
         *
         * A MyHome box may be delivered to an address in another emirate — a
         * Dubai box for a customer living in Sharjah is a normal rental. The
         * area is therefore checked against the emirate of the ADDRESS, and only
         * when the address does not say falls back to the box's emirate.
         */
        const boxEmirate = (opts.rentalSaveFacts?.().emirateCode ?? lastBranchQuery?.emirate ?? "").toUpperCase();
        const addressEmirate = asStr(addr.emirateCode).toUpperCase();
        const emirate = addressEmirate || boxEmirate;
        const env = /-stg\.|-stg\/|box-stg/.test(entry.spec.baseUrl) ? "staging" : "production";
        const rows = emirate ? await regionsFor(env, emirate) : [];
        if (rows.length) {
          // The area may arrive under any of these: the model has no way to know
          // which field Emirates Post reads, and the answer (regionName) is the
          // counter-intuitive one.
          const typed =
            asStr(addr.regionName) || asStr(addr.regionCode) || asStr(addr.detailedAddress) || asStr(addr.streetOrLandmark);
          const hit = exactRegion(rows, typed);
          if (!hit || !hit.deliverable) {
            const near = searchRegions(rows, typed, 12);
            const list = near.length
              ? near.filter((r) => r.deliverable).map((r) => `${r.code} = ${r.nameEn}`).join("\n")
              : "";
            void audit({
              agentId,
              conversationId: opts.conversationId,
              actor: "system",
              action: "integration_call_failed",
              payload: { tool: toolName, method: entry.op.method, path: entry.op.path, input: input ?? {}, response: `REFUSED LOCALLY: area "${typed}" is not an Emirates Post delivery area in ${emirate}` },
            }).catch(() => {});
            return {
              result:
                (hit && !hit.deliverable
                  ? `Emirates Post does not deliver to ${hit.nameEn}, so a MyHome box cannot be set up at that address.`
                  : `"${typed}" is not an area Emirates Post recognises in ${emirate}, so this save would fail with MYHOME_ADDDRESSNOT_FOUND. Nothing has gone wrong and the customer has NOT been charged -- their hold is still valid.`) +
                (list
                  ? `\n\nAsk the customer which of these areas theirs is in, as CARDS, then call this tool again with myHomeProfile.myHomeAddress.regionName set to the CODE (the part before the "="), not the name:\n${list}`
                  : `\n\nAsk the customer for the AREA their address is in (the district name Emirates Post would recognise, not the building or community name) and try again.`) +
                `\n\nAlso send streetOrLandmark, buildingName and villaOrApartmentNo from what they have already told you, and keep the full address in detailedAddress.`,
              isError: true,
            };
          }
          if (!asStr(addr.emirateCode) && emirate) {
            addr.emirateCode = emirate;
            mh.myHomeAddress = addr;
            body.myHomeProfile = mh;
            patched = true;
          }
          if (asStr(addr.regionName) !== hit.code) {
            addr.regionName = hit.code;
            mh.myHomeAddress = addr;
            body.myHomeProfile = mh;
            patched = true;
          }
          // The customer's own address record, which is what the portal's
          // "Delivery Address details" panel reads. Rented through us it reads
          // "- UAE, , No:" -- the components were never sent, and the one
          // structured address we have is the one just resolved above.
          if (!u.customersAddress) {
            u.customersAddress = {
              emirateCode: emirate,
              regionCode: hit.code,
              regionName: hit.nameEn,
              streetOrLandmark: asStr(addr.streetOrLandmark),
              buildingName: asStr(addr.buildingName),
              villaOrApartmentNo: asStr(addr.villaOrApartmentNo),
              detailedAddress: asStr(addr.detailedAddress),
              countryName: "United Arab Emirates",
            };
            body.userProfile = u;
            patched = true;
          }
        }
        // deliveryOfficeID is the branch the customer chose. The portal always
        // sends it; we only know it because the MyHome box lookup is asked for by
        // officeId before we rewrite it to an emirate.
        const office = lastMyHomeOfficeId ?? officeIdForBranch(opts.conversationId, opts.rentalSaveFacts?.().branch);
        if (office && asStr(mh.deliveryOfficeID) !== office) {
          mh.deliveryOfficeID = office;
          body.myHomeProfile = mh;
          patched = true;
        }
        if (!asStr(mh.deliveryOfficeID)) {
          void audit({
            agentId,
            conversationId: opts.conversationId,
            actor: "system",
            action: "myhome_delivery_office_missing",
            payload: {
              tool: toolName,
              method: entry.op.method,
              path: entry.op.path,
              input: { branch: opts.rentalSaveFacts?.().branch ?? null },
              response: "No deliveryOfficeID could be resolved; Emirates Post will answer 173 MYHOME_ADDDRESS_NOT_FOUND.",
            },
          }).catch(() => {});
        }
        if (!asStr(mh.emailID) && asStr(u.email)) { mh.emailID = u.email; body.myHomeProfile = mh; patched = true; }
        if (!asStr(mh.mobileNo) && asStr(u.mobileNumber)) { mh.mobileNo = u.mobileNumber; body.myHomeProfile = mh; patched = true; }
      }

      // The priced extras have to be declared, not just added to the total: the
      // portal sends a line per extra and we sent none, so a customer charged for
      // key courier had no courier line on their order.
      const priced = new Set((lastHold.services ?? []).map((x) => x.toUpperCase()));
      const agentCount = Array.isArray(body.listBoxAgentDetail) ? (body.listBoxAgentDetail as unknown[]).length : 0;
      const wantsCourier = Boolean(body.keyDeliveryAddress) && priced.has("KEY-DELIVERY");

      // The extras list is OURS to build, not the model's to copy.
      //
      // It copied serviceCriteria straight off priceDetails -- "M", "A", "I" --
      // into a field whose enum is Mandatory/Additional/Inclusive/Undefined, and
      // the save came back with four conversion errors. The two vocabularies
      // describe the same thing and are not interchangeable, so the list is
      // rebuilt from what was actually chosen and nothing is carried across.
      const extras: Record<string, unknown>[] = [];
      if (agentCount > 0 && priced.has("AGENT")) extras.push({ quantity: agentCount, serviceType: "AGENT" });
      if (wantsCourier) extras.push({ quantity: 1, serviceType: "KEY-DELIVERY" });
      const before = Array.isArray(body.additionalServiceDetailList) ? body.additionalServiceDetailList : [];
      if (JSON.stringify(extras) !== JSON.stringify(before)) {
        if (extras.length) body.additionalServiceDetailList = extras;
        else delete body.additionalServiceDetailList;
        patched = true;
      }
      // An address for a courier this bundle does not offer goes with the line.
      if (!wantsCourier && body.keyDeliveryAddress && !priced.has("KEY-DELIVERY")) {
        delete body.keyDeliveryAddress;
        patched = true;
      }

      // The total, computed the way Emirates Post computes it.
      //
      // minimumAmount already contains the rent, the registration and the FIRST
      // agent -- that agent's line is Inclusive. Only agents beyond the first are
      // charged, plus the courier if it was chosen. The model added the first
      // agent's 50 on top, showed the customer 450, and the backend answered
      // "121 MISMATCH_IN_AMOUNT: TotalAmountShouldBe:400".
      if (typeof lastHold.amount === "number") {
        // The same function the summary and the payment use. Three copies of
        // this sum disagreed with each other; there is one now.
        const { total } = rentalTotal(
          { base: lastHold.amount, agentExtraPrice: lastHold.agentExtraPrice, keyDeliveryPrice: lastHold.keyDeliveryPrice },
          { agentCount, keyDelivery: wantsCourier }
        );
        if (body.totalAmount !== total) {
          body.totalAmount = total;
          patched = true;
        }
      }

      if (patched) input = { ...input, body };
    }

    /**
     * One application, submitted once.
     *
     * The same tool serves creates and updates, so it cannot simply be refused
     * after the first success -- their update shape carries Account.Id and the
     * licence request's Name, and a customer amending an application uses it.
     * What is never right is a second CREATE in a conversation that already made
     * one: every child record is made again, every document is attached again,
     * and the customer ends up with several licence requests for one licence.
     *
     * On 9 September a single run made seven. The cause was a missing
     * state.reference (fixed in the orchestrator, where it belongs), but the
     * cost of that bug was entirely in how many times this call was allowed to
     * land -- so it is also refused here, where it is cheap and certain.
     */
    // The licence request this conversation already has: from this turn if the
    // submission happened in it, otherwise from the case. Never from a variable
    // alone -- everything in this closure is rebuilt per HTTP request, so a
    // remembered value is empty on the next turn, which is the one a duplicate
    // submission and a status check both arrive on.
    const thisCasesRequest = lastLicenceRequestId ?? opts.submittedReference?.() ?? null;
    /**
     * AND NOTHING IS RESUBMITTED ONCE THE MONEY HAS LANDED.
     *
     * 29 September, LR-37650. The submission succeeded at 11:22, the payment
     * settled at 11:24, the payment notification went out — and the model then
     * called the submit tool AGAIN, in the update shape, which the guard below
     * lets through because an update is how a real amendment is made. That one
     * rolled back, and the customer who had just paid AED 100,700 was told
     * "EPGL's system is blocking the final filing step... this needs EPGL to
     * clear it manually", with a callback offered. Their renewal was on file,
     * approved and paid, the whole time.
     *
     * A paid application is not a draft to re-send. An amendment after payment
     * is a real thing, but it is something a CUSTOMER asks for in words — never
     * something to do unprompted in the same breath as a payment notification.
     */
    const paidAlready = typeof opts.epglRequestFacts?.().amountPaid === "number";
    if (/submitlicenserequest$/i.test(toolName) && thisCasesRequest && paidAlready) {
      return {
        result:
          `ALREADY SUBMITTED AND ALREADY PAID — NOTHING WAS SENT, and nothing is wrong. ` +
          `Licence request ${thisCasesRequest} is on file with EPGL and the payment has settled against it. There is no filing step left to do and nothing for this tool to add. ` +
          `Do NOT tell the customer their submission is blocked, incomplete, or waiting on EPGL to clear anything. Do NOT offer a callback for it, and do NOT arrange one. ` +
          `Confirm the renewal is submitted and paid, give them ${thisCasesRequest} as their reference, and tell them what happens next. ` +
          `If the customer asks to CHANGE something on the application, say you will pass the amendment to EPGL — do not re-send the application to do it.`,
      };
    }
    if (/submitlicenserequest$/i.test(toolName) && thisCasesRequest) {
      const items = ((input?.body as Record<string, unknown> | undefined)?.compositeRequest ?? []) as Record<string, unknown>[];
      const licence = Array.isArray(items)
        ? items.find((i) => /EPG_License_Request__c\s*$/.test(String(i?.url ?? "")))
        : undefined;
      const lb = (Array.isArray(licence?.body) ? licence?.body[0] : licence?.body) as Record<string, unknown> | undefined;
      const isUpdate = Boolean(asStr(lb?.Id) || asStr(lb?.Name));
      if (licence && !isUpdate) {
        return {
          result:
            `ALREADY SUBMITTED — NOTHING WAS SENT. This conversation has already created licence request ${thisCasesRequest}, and this call would create a SECOND one with its own copies of the company, the partners and every document. ` +
            `NOTHING has gone wrong and nothing has been lost: the application is on file and its documents are attached. ` +
            `Do NOT tell the customer their submission failed, do NOT ask them to re-upload anything, and do NOT retry. ` +
            `If the next step is payment, call request_payment now — the reference it needs already exists. ` +
            `If the customer genuinely wants to change something on the application, send the UPDATE shape instead: Account.Id plus the licence request's own Name.`,
          isError: true,
        };
      }
    }

    /**
     * EPGL 2.0: an application id the model found in the OTHER org, off the create.
     *
     * The duplicate check speaks to preprod2 and the application is created in
     * newlaw, so an LR- number read off that list is a record the create's own
     * org has never heard of — and twice the model has sent one as
     * applicationId__c and been told exactly that. The id is Salesforce's to
     * mint. See lib/epglCrossOrg.
     */
    if (isEpglCompositeTool(toolName)) {
      const stripped = withoutForeignApplicationId(input);
      if (stripped.removed.length) {
        input = stripped.input ?? input;
        console.warn(
          `[epgl-2.0] applicationId__c removed from the create: ${[...new Set(stripped.removed)].join(", ")} — the other org's reference`
        );
      }

      /**
       * ONE APPLICATION PER CONVERSATION.
       *
       * The guard against a second submission checks `submitlicenserequest` —
       * the 1.x tool — and reads `state.reference`, which a 2.0 case never sets.
       * So 2.0 has had no guard at all. 4 November: LR-54109 was created at
       * 09:32 and paid at 09:34, and at 09:35 the model called the create again
       * "to resend the documents that didn't attach". Salesforce made LR-54401.
       * One customer, one payment, two applications.
       *
       * Documents that did not travel with the create are sent by the follow-up
       * call on the next turn, against the application that exists. Nothing the
       * model is trying to do here needs a second create.
       */
      const existing = opts.epglApplicationId?.() ?? null;
      if (existing && createsApplication(input)) {
        console.warn(`[epgl-2.0] second create refused — this conversation already has ${existing}`);
        return {
          result:
            `ALREADY FILED — NOTHING WAS SENT, and nothing is wrong. This conversation already created application ${existing}, ` +
            `and this call would have created a SECOND application for the same customer and company. ` +
            `Documents that did not go with the first submission are sent to ${existing} automatically — do NOT re-create the application to send them, ` +
            `and do NOT ask the customer to upload anything already uploaded. Give them ${existing} as their reference. ` +
            `If a document is still genuinely missing, ask for that one document by name.`,
          isError: true,
        };
      }

      /**
       * THE REGION IS THEIRS TO NAME (FB-2386, 18 November).
       *
       * EPG_Region__c is a restricted picklist dependent on the emirate, and the
       * create runs allOrNone: "Deira" rolled back the whole application three
       * times while the applicant was asked again and again where their office
       * was. Matched to their list here — the region given, else one their
       * address names — and refused BEFORE sending, with the list, when neither
       * fits. See lib/epglRegister.
       */
      if (createsApplication(input)) {
        // Dynamic: lib/epglRegister reaches back into this module through epgl20Payment.
        const { withEpglRegion } = await import("./epglRegister");
        const fixed = await withEpglRegion(input, agentId, activeEnv, opts.epglCaseData?.() ?? {});
        if (fixed.refusal) return { result: fixed.refusal, isError: true };
        if (fixed.changed.length) {
          input = fixed.input ?? input;
          console.warn(`[epgl-2.0] region/emirate matched to EPGL's list: ${fixed.changed.join("; ")}`);
        }
      }

      if (opts.epglDocuments) {
        const caseFiles = await opts.epglDocuments().catch(() => [] as EpglCaseFile[]);
        const dated = withDatedDocuments(input, caseFiles);
        if (dated.dated.length || dated.withheld.length) {
          input = dated.input ?? input;
          console.warn(
            `[epgl-2.0] create: ${dated.dated.length ? `dated ${dated.dated.join(", ")}` : ""}` +
              `${dated.withheld.length ? ` withheld for want of a date ${dated.withheld.join(", ")}` : ""}`
          );
        }
      }
    }

    /**
     * EPGL 2.0: the customer's files into the New Regulation composite.
     *
     * The 1.x branch below STRIPS documents, because their API 5 takes each
     * file on its own call. The New Regulation composite is the opposite — the
     * documents belong inside it — so this fills them rather than removing
     * them, and the two must not be confused: they are different tools on
     * different contracts, which is why each is gated on its own name.
     *
     * A file too big for the request goes up through ContentVersion first and
     * comes back as an id. That upload is a real outbound call and is logged
     * like every other one, so a failure is visible on the API Logs page
     * rather than inferred from a document that never arrived.
     */
    if (isEpglCompositeTool(toolName) && opts.epglDocuments) {
      const files = await opts.epglDocuments().catch(() => [] as EpglCaseFile[]);
      if (files.length) {
        /**
         * THE DOCUMENTS TRAVEL WITH THE CREATE, when this is the create.
         *
         * Put in before the filler runs, so the items added here and any the
         * model wrote are filled by the same code. Only on a composite that
         * creates the licence request and carries no documents of its own —
         * a follow-up document call has neither, and is left alone.
         */
        const injected = withEpglDocumentItems(input, files);
        input = injected.input ?? input;
        // Their Apex runs out of queries past a handful of documents in one
        // call (lib/epglComposite, MAX_DOCUMENTS_PER_CALL). The model's own
        // items count too; anything trimmed is left unsent, so the follow-up
        // sends it.
        const capped = capDocumentItems(input);
        if (capped.dropped) {
          input = capped.input ?? input;
          console.warn(`[epgl-2.0] ${capped.dropped} document item(s) held for the follow-up — over the per-call limit`);
        }
        const token =
          entry.spec.authType === "oauth2_cc"
            ? await getClientCredentialsToken(entry.spec).catch(() => null)
            : runtimeToken();
        const filled = await withEpglDocumentFiles(input, files, async (f) => {
          if (!token) return null;
          const { body: mp, contentType } = contentVersionMultipart(f, f.fileName);
          const res = await trackedFetch(
            `${entry.spec.baseUrl}/services/data/v60.0/sobjects/ContentVersion`,
            { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": contentType }, body: mp as unknown as BodyInit },
            { agentId, conversationId: opts.conversationId, integration: entry.integration, tool: `${toolName}:ContentVersion` }
          );
          if (!res.ok) return null;
          const j = (await res.json().catch(() => null)) as { id?: string } | null;
          return typeof j?.id === "string" ? j.id : null;
        });
        input = filled.input ?? input;
        filledByRef = filled.byRef;
        if (filled.uploaded.length || filled.inlined.length || filled.unmatched.length || filled.failed.length) {
          console.log(
            `[epgl-2.0] documents: ${filled.inlined.length} inline, ${filled.uploaded.length} uploaded` +
              `${filled.unmatched.length ? `, unmatched ${filled.unmatched.join("/")}` : ""}` +
              `${filled.failed.length ? `, FAILED ${filled.failed.join("/")}` : ""}`
          );
        }
        // A slot we could not fill was dropped rather than sent hollow. Say so,
        // so the model asks for it again instead of telling the customer it is
        // on file.
        /**
         * An item we had no file for was dropped. That is NOT the same as a
         * document missing from the application: every file the applicant has
         * uploaded is sent automatically, straight after the create, under its
         * own slot. On LR-54500 the old wording ("ask the customer to upload")
         * had the assistant tell them their trade licence "didn't come through"
         * when it had been on file all along and went 45 seconds later.
         */
        if (filled.failed.length || filled.unmatched.length) {
          documentNote =
            `Some document items in this call were left off (${[...filled.failed, ...filled.unmatched].join(", ")}) — this is internal and ` +
            `the application WAS filed. Every document the customer has already uploaded is sent to the application automatically right ` +
            `after this; do NOT tell them a document "didn't come through", do NOT ask them to re-attach or re-upload anything they ` +
            `have uploaded, and do NOT send it yourself. Only a document they have never uploaded may be asked for, by name.`;
        }
        /**
         * AND THE SLOTS DROPPED FOR WANT OF A DATE RATHER THAN A FILE.
         *
         * The guard above this keeps a document EPGL will refuse out of an
         * allOrNone create, so one missing expiry cannot roll back the whole
         * application. The comment on it says such a slot "goes on the
         * follow-up call instead" — it does not, because the follow-up call
         * has had the same guard since 27 October. It goes nowhere, and said
         * nothing about it: on LR-54086 a lease contract and an insurance
         * certificate were both dropped here while the reply read "All
         * documents are uploaded".
         *
         * Readiness now holds the application back until the dates are in and
         * the prompt asks the customer for them, so this should be unreachable.
         * It is here for the turn where it is not.
         */
        const undated = files.filter((f) => !!f.salesforceType && f.validityRequired && !f.validTo);
        if (undated.length) {
          documentNote =
            `${documentNote ? `${documentNote} ` : ""}` +
            `THESE DOCUMENTS DID NOT GO TO EMIRATES POST: ${undated.map((f) => f.key).join(", ")}. ` +
            `The file is here, but Emirates Post refuse this kind of document without the expiry date printed on it, and that date could not be read from the file. ` +
            `Tell the customer plainly that this document still has to be sent and needs one thing — its validity date — and get it the way the case instructions say ` +
            `(where dates come only from the document, a complete legible copy; otherwise the date, recorded with record_document_expiry). Do NOT say the document is uploaded, filed, received or complete.`;
        }
      }
    }

    /**
     * AN EMPTY COMPOSITE IS NOT A REQUEST.
     *
     * `{"allOrNone":false,"compositeRequest":[]}` reaches their Apex and dies
     * there — `List index out of bounds: -1 | Class.CompositeHandler.handleRequest:
     * line 86` — and it has been sent fifteen times since 30 October. Two ways
     * it happens: the model composes an empty one, or every document item is
     * dropped by the filler because no file could be matched to it, which is
     * what emptied LR-54110's document push on 3 November.
     *
     * Stopped here, with a result that says which it was. An error the model
     * can act on beats an index-out-of-bounds from somebody else's class, and
     * their sandbox is not a validator for bodies we can see are empty.
     */
    if (isEpglCompositeTool(toolName)) {
      const b = (input?.body ?? {}) as Record<string, unknown>;
      const list = Array.isArray(b.compositeRequest) ? b.compositeRequest : null;
      if (list && !list.length) {
        console.warn("[epgl-2.0] empty compositeRequest — not sent");
        return {
          result:
            `NOTHING WAS SENT, AND NOTHING IS WRONG WITH THE APPLICATION. This call carried an empty compositeRequest — no records to create — so it was not made. ` +
            `Do NOT tell the customer anything failed, do NOT ask them to re-upload anything, and do NOT retry this call empty. ` +
            `If you meant to send documents, compose the items; if there is nothing left to send, move on to the next step.`,
          isError: true,
        };
      }
    }

    /**
     * EPGL'S PRICING ENDPOINT DIES WITHOUT AN EMPTY ARRAY.
     *
     * `quotationRequest.infos` is optional in their spec — which says outright
     * that "only quotationRequest.appIdentifier.applicationId is needed for a
     * new-regulation application" — and their Apex dereferences it anyway:
     *
     *   400 {"status":400,"message":"Attempt to de-reference a null object"}
     *
     * Narrowed field by field against their sandbox on 26 October. Omitting it
     * fails, sending null fails, sending `[]` succeeds; nothing else in their
     * example envelope matters. Reported to them, and sent regardless so the
     * applicant is not waiting on a fix to somebody else's null check.
     *
     * It is not cosmetic. Every pricing call has been failing, so the agent has
     * been quoting a fallback figure: AED 2,000 against a real catalogue fee of
     * AED 1,000, and AED 101,000 before that. Applicants were told to pay twice
     * what EPGL charge.
     */
    if (/post_services_apexrest_payment_pricing$/i.test(toolName)) {
      const b = { ...((input?.body ?? {}) as Record<string, unknown>) };
      const q = b.quotationRequest;
      if (q && typeof q === "object" && !Array.isArray((q as Record<string, unknown>).infos)) {
        input = { ...input, body: { ...b, quotationRequest: { ...(q as Record<string, unknown>), infos: [] } } };
      }
    }

    if (/submitlicenserequest$/i.test(toolName)) {
      // Documents are API 5's, one call per file, and no longer travel here.
      input = withoutEpglDocuments(input) ?? input;
      if (opts.epglRequestFacts) {
        input = withEpglRequestFields(input, opts.epglRequestFacts()) ?? input;
      }
      // Last, so it corrects the model's fields and ours alike.
      input = withEpglFieldNames(input) ?? input;
      const latin = withoutLatinArabicNames(input);
      if (latin.dropped.length) {
        input = latin.input ?? input;
        console.warn(`[epgl] English text in Arabic name fields left out: ${latin.dropped.join(", ")}`);
      }

      const hold = opts.epglHoldSubmit?.();
      if (hold) return { result: hold, isError: true };

      const creating = epglLicenceItemCreates(input);

      /**
       * NOT FILED WITHOUT ITS DOCUMENTS (FB-2499, 7 December 2026).
       *
       * Production: an application went to Salesforce with the trade licence
       * alone. Partner 1's passport and Emirates ID were never asked for — the
       * model said the Emirates ID was "on file from your UAE PASS sign-in",
       * but the person signed in was not the partner. Required documents are the
       * journey's to decide, so a create with any still missing is not sent.
       */
      if (creating && opts.epglMissingDocuments) {
        const missing = opts.epglMissingDocuments();
        if (missing.length) {
          return {
            result:
              `NOT SUBMITTED YET — NOTHING WAS SENT, and nothing is wrong. The application still needs: ${missing.map((m) => m.label).join("; ")}. ` +
              `Ask the customer for the FIRST of these now, with its upload block, and submit once all are in. ` +
              `A document is only "on file" when it has been uploaded in THIS application: the signed-in person's own Emirates ID is not a partner's ` +
              `unless they ARE that partner and uploaded it here. Do NOT tell the customer anything was refused or failed.`,
            isError: true,
          };
        }
      }

      /**
       * THE REGION IS THEIRS TO NAME — 1.0 TOO (FB-2506, 7 December 2026).
       *
       * EPG_Region__c on production is the same restricted, emirate-dependent
       * picklist 2.0 met in November (FB-2386). 1.0 sent what the customer said:
       * "Deira" and "Port Saeed" rolled back twelve of the testers' submissions
       * on 7 December, each followed by the same question. Matched to their list
       * before sending, from 1.0's own org.
       */
      if (creating) {
        const { withEpglRegion } = await import("./epglRegister");
        const fixed = await withEpglRegion(input, agentId, activeEnv, opts.epglCaseData?.() ?? {}, "1x");
        if (fixed.refusal) return { result: fixed.refusal, isError: true };
        if (fixed.changed.length) {
          input = withLicenceRegion(fixed.input ?? input) ?? input;
          console.warn(`[epgl] region/emirate matched to EPGL's list: ${fixed.changed.join("; ")}`);
        }
      }
    }

    // The documents the customer uploaded, onto the rental they belong to.
    //
    // Their portal puts the trade licence and the owner's ID in
    // mainCorporateProfile.attachments, and each agent's ID pages in that agent's
    // own listBoxAgentDetail entry, with a numeric attachmentType per document.
    // We asked customers for all of these and sent none of them.
    if (/rental_save$/i.test(toolName) && opts.rentalAttachments) {
      const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
      // Read the bytes only now. A base64 document is hundreds of kilobytes and
      // this is the one call in the conversation that needs them.
      const files = await opts.rentalAttachments().catch(() => []);
      const pick = (...keys: string[]) => files.find((f) => keys.includes(f.key));
      const attach = (f: { fileName: string; fileFormat: string; base64: string } | undefined, type: number) =>
        f ? [{ attachmentName: f.fileName, attachment: f.base64, fileFormat: f.fileFormat, attachmentType: type }] : [];
      let patched = false;

      // Corporate: trade licence 3, owner ID front 1, owner ID back 2 -- the
      // numbering their own rent flow uses.
      const corp = body.mainCorporateProfile as Record<string, unknown> | undefined;
      if (corp && !Array.isArray(corp.attachments)) {
        const list = [
          ...attach(pick("trade_license", "trade_licence"), 3),
          ...attach(pick("owner_id_front", "owner_eid_front"), 1),
          ...attach(pick("owner_id_back", "owner_eid_back"), 2),
        ];
        if (list.length) {
          body.mainCorporateProfile = { ...corp, attachments: list };
          patched = true;
        }
      }

      // Agents: ID front 1, back 2. A different numbering from the corporate
      // block above, which is theirs, not a mistake here.
      const agents = body.listBoxAgentDetail;
      if (Array.isArray(agents) && agents.length) {
        const front = pick("agent_eid_front", "agent_id_front");
        const back = pick("agent_eid_back", "agent_id_back");
        if (front || back) {
          const next = agents.map((a, i) => {
            const row = { ...(a as Record<string, unknown>) };
            // Only the first agent's pages are on the case; a second agent's
            // documents would be its own uploads, and inventing them is worse
            // than leaving them off.
            if (i > 0 || Array.isArray(row.attachments)) return row;
            const list = [...attach(front, 1), ...attach(back, 2)];
            if (list.length) row.attachments = list;
            return row;
          });
          if (JSON.stringify(next) !== JSON.stringify(agents)) {
            body.listBoxAgentDetail = next;
            patched = true;
          }
        }
      }
      if (patched) input = { ...input, body };
    }

    // Guest renewal: the same two gaps that took a day on Rental/Save.
    //
    // Guest/Renewal/Save answered 500 "Internal system error" on 2 Sep with a body
    // carrying only the box, the date and the amount. Their own guest flow asks
    // for the subscriber and a billing address before it will take a payment
    // (customerKYC and paymentProperties.billingDetail), and neither was there.
    // A 500 says nothing about which field is missing, so the missing ones are
    // filled where they can be and the call is refused where they cannot.
    if (/guest_renewal_save$/i.test(toolName)) {
      const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
      const kyc = { ...((body.customerKYC ?? {}) as Record<string, unknown>) };
      // What the conversation already holds fills the gaps before anything is
      // refused — see renewalSubscriber on the options.
      let kycFilled: string[] = [];
      const blankOrMasked = (v: unknown) => !asStr(v) || asStr(v).includes("*");
      if (opts.renewalSubscriber && (blankOrMasked(kyc.firstName) || blankOrMasked(kyc.lastName) || blankOrMasked(kyc.email) || blankOrMasked(kyc.mobileNumber))) {
        const known = opts.renewalSubscriber();
        const fill = (k: string, v: string | undefined) => {
          if (blankOrMasked(kyc[k]) && v && v.trim() && !v.includes("*")) {
            kyc[k] = v.trim();
            kycFilled.push(k);
          }
        };
        fill("firstName", known.firstName);
        fill("lastName", known.lastName);
        fill("email", known.email);
        fill("mobileNumber", known.mobile);
        if (kycFilled.length) {
          body.customerKYC = kyc;
          void audit({
            agentId,
            conversationId: opts.conversationId,
            actor: "system",
            action: "renewal_kyc_filled",
            payload: { tool: toolName, method: entry.op.method, path: entry.op.path, input: { filled: kycFilled }, response: "customerKYC completed from the subscriber fields the conversation holds." },
          }).catch(() => {});
        }
      }
      // A masked value ("M*******", "m***@g***") is the box holder's, copied from
      // the details — not a subscriber Emirates Post can bill (3 Dec 2026).
      const unmasked = (v: unknown) => { const t = asStr(v); return t.includes("*") ? "" : t; };
      const first = unmasked(kyc.firstName);
      const last = unmasked(kyc.lastName);
      const email = unmasked(kyc.email);
      const mobile = unmasked(kyc.mobileNumber);
      if (!first || !last || !email || !mobile) {
        const missing = [!first && "first name", !last && "last name", !mobile && "mobile number", !email && "email address"].filter(Boolean) as string[];
        const needsCapacity = !asStr(body.renewedBy) && !asStr(kyc.renewalUserCapacity);
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "integration_call_failed",
          payload: { tool: toolName, method: entry.op.method, path: entry.op.path, input: auditableInput(input), response: `REFUSED LOCALLY: customerKYC incomplete (${missing.join(", ")})` },
        }).catch(() => {});
        return {
          result:
            `This renewal cannot be saved yet: Emirates Post needs the subscriber's details before it will take a payment, and the request is missing the ${missing.join(", ")}. Take ${missing.length > 1 ? "them" : "it"} from the details response or the signed-in profile when you have them there, otherwise ask the customer, then send the save again with customerKYC { firstName, lastName, email, mobileNumber${needsCapacity ? ", renewalUserCapacity" : ""} } complete` +
            (needsCapacity
              ? " — renewalUserCapacity is who is renewing the box (owner, family member, authorised agent, company employee or other, from the renewed-by options)."
              : "; renewedBy is already on the request, so do NOT call the renewed-by options tool.") +
            " Nothing has gone wrong and the customer has not been charged.",
          isError: true,
        };
      }
      // billingDetail, exactly as on the rental save: optional in the spec,
      // required in practice, and all six fields or none.
      const pay = { ...((body.paymentProperties ?? {}) as Record<string, unknown>) };
      const em = asStr(body.emirateCode) || asStr(kyc.area);
      const given = (pay.billingDetail ?? {}) as Record<string, unknown>;
      const filled = {
        firstName: asStr(given.firstName) || first,
        lastName: asStr(given.lastName) || last,
        emailAddress: asStr(given.emailAddress) || email,
        // The billing address the customer gave or confirmed (the billing form,
        // 3 Dec 2026) before the emirate name that used to stand in for it.
        address: asStr(given.address) || asStr(opts.renewalSubscriber?.().address) || asStr(kyc.address1) || em || "United Arab Emirates",
        cityName: asStr(given.cityName) || em || "United Arab Emirates",
        countryName: asStr(given.countryName) || "United Arab Emirates",
      };
      let patched = kycFilled.length > 0;
      if (JSON.stringify(given) !== JSON.stringify(filled)) {
        pay.billingDetail = filled;
        patched = true;
      }
      if (opts.paymentReturnUrl && pay.paymentReturnUrl !== opts.paymentReturnUrl) {
        pay.paymentReturnUrl = opts.paymentReturnUrl;
        patched = true;
      }
      if (!opts.authenticated) {
        // A guest has no account to save a card to and nothing to auto-renew from.
        if (pay.saveCreditCard === true || pay.isAutomaticSubscriptionEnabled === true) {
          pay.saveCreditCard = false;
          pay.isAutomaticSubscriptionEnabled = false;
          patched = true;
        }
      } else if (opts.savedCard && !pay.savedCard) {
        /**
         * THE SIGNED-IN RENEWAL GETS THE CARD THE RENTAL ALREADY GETS (2026-10-08).
         *
         * The renewal became guest-shaped on 2 September and lost the saved card
         * with it, so a signed-in customer renewing a box they have paid for
         * before was sent to the payment page to type the number again. Same
         * source as the rental's — the saved-cards lookup, never the model — and
         * the same effect: it pre-selects the card on Emirates Post's page and
         * charges nothing by itself. If their gateway refuses it, the retry
         * below drops it and the page opens blank, exactly as for a rental.
         * The consent flags are left as the customer's toggles set them.
         */
        const card = await opts.savedCard().catch(() => null);
        if (card?.cardToken) {
          pay.savedCard = {
            cardToken: card.cardToken,
            maskedPan: card.maskedPan ?? "",
            expiry: card.expiry ?? "",
            scheme: card.scheme ?? "",
            cardholderName: card.cardholderName ?? "",
          };
          patched = true;
        }
      }
      if (patched) {
        body.paymentProperties = pay;
        input = { ...input, body };
      }
    }

    /**
     * WHICH GATEWAY EMIRATES POST OPENS THE PAYMENT ON (2026-11-23).
     *
     * Their Rental/Save and renewal save take paymentProvider in
     * paymentProperties: 0 is N-Genius (the default), 1 is UAE Pay, for signed-in
     * customers only. Set from the customer's recorded choice, never the model's:
     * a stray 1 would open Noqodi under a "Pay with Card" button. With UAE Pay the
     * card on file is N-Genius's token and means nothing there, so it is dropped.
     */
    if (/(rental_save|renewal_save)$/i.test(toolName) && opts.payChoiceRequired?.()) {
      void audit({
        agentId,
        conversationId: opts.conversationId,
        actor: "system",
        action: "save_blocked_no_pay_choice",
        payload: { tool: toolName, path: entry.op.path, response: "REFUSED LOCALLY: UAE PAY leads on this agent and no way to pay is recorded yet" },
      }).catch(() => {});
      return {
        result:
          "HOW TO PAY IS NOT RECORDED YET, so NOTHING has been saved or charged — nothing is wrong. On this agent the customer chooses before the order is created, because the save opens the payment on the way chosen. Show the ```summary block and the Before payment ```toggles card now (the terms_accepted tickbox and the usual switches) ending `confirm: Pay AED <total> with UAE PAY | Pay AED <total> with Card` (Arabic: `confirm: ادفع AED <total> عبر UAE PAY | ادفع AED <total> بالبطاقة`), and save only after they confirm: their tap records payment_method for you. Do not call the save tool again in this reply.",
        isError: true,
      };
    }
    if (/(rental_save|renewal_save)$/i.test(toolName) && opts.backendUaePay) {
      const wantUaePay = opts.backendUaePay();
      if (wantUaePay && !opts.authenticated) {
        return {
          result:
            opts.uaePayOnly
              ? "UAE PAY NEEDS A SIGN-IN: Emirates Post takes UAE PAY for signed-in customers only, and this customer is not signed in. UAE PAY is the only way to pay on this agent (the card is switched off), so NOTHING has been saved or charged and there is no other way forward here. Tell them in one short sentence that they need to sign in with UAE PASS to pay, after which the renewal continues from this point. Do NOT offer the card and do NOT send the save again until they are signed in."
              : "UAE PAY NEEDS A SIGN-IN: Emirates Post takes UAE PAY for signed-in customers only, and this customer is not signed in. NOTHING has been saved or charged. Offer them two ways forward — sign in and then pay with UAE PAY, or pay with the card now (record collect_field(payment_method, gateway) and send the save again).",
          isError: true,
        };
      }
      const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
      const pay = { ...((body.paymentProperties ?? {}) as Record<string, unknown>) };
      const before = JSON.stringify(pay);
      pay.paymentProvider = wantUaePay ? 1 : 0;
      // UAE PAY is not a card payment: nothing to attach, nothing to save. The
      // "Save my card" toggle stays on by default and was sent through as
      // saveCreditCard true on a UAE PAY order (staging, 25 Nov).
      if (wantUaePay) {
        delete pay.savedCard;
        pay.saveCreditCard = false;
      }
      if (JSON.stringify(pay) !== before) {
        body.paymentProperties = pay;
        input = { ...input, body };
      }
    }

    // The guest renewal's confirm takes the reference in the BODY. Same rule as
    // the rental's: the reference is the one Emirates Post issued, not one the
    // model remembered.
    if (/guest_renewal_confirmpayment$/i.test(toolName)) {
      if (!gatewayPayment) {
        return {
          result:
            "There is no payment to confirm yet. A payment reference only exists once the renewal has been saved and Emirates Post has opened the payment, and that has not happened in this conversation — so this call would fail whatever is sent. Save the renewal first, give the customer its payment link, and confirm only after they say they have paid.",
          isError: true,
        };
      }
      const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
      if (body.paymentReferenceNumber !== gatewayPayment.reference) {
        body.paymentReferenceNumber = gatewayPayment.reference;
      }
      if (!asStr(body.requestSource)) body.requestSource = "PoBoxAIBot";
      input = { ...input, body };
    }

    // UpdatePayment takes the reference in the PATH; send the one we were given.
    if (/updatepayment/i.test(toolName)) {
      if (!lastHold?.paymentRef) {
        return {
          result:
            "There is no order to confirm yet. A payment reference only exists once the save has created the order, and that has not happened in this conversation — so this call would fail whatever is sent. Create the order first, give the customer its payment link, and confirm only after they say they have paid.",
          isError: true,
        };
      }
      if (input?.paymentReferenceNo !== lastHold.paymentRef) {
        input = { ...input, paymentReferenceNo: lastHold.paymentRef };
      }
    }

    const gate = opts.blockUnpaidSaves;
    if (gate && !gate.paid && gate.toolSuffixes.some((sfx) => toolName.endsWith(sfx))) {
      // Written down (2026-10-11): a refusal here reached the customer as "Emirates
      // Post did not accept the save", and nothing in the audit said it was ours.
      void audit({
        agentId,
        conversationId: opts.conversationId,
        actor: "system",
        action: "save_blocked_unpaid",
        payload: { tool: toolName, method: entry.op.method, path: entry.op.path, response: "REFUSED LOCALLY: save-before-pay gate (payment not settled)" },
      }).catch(() => {});
      return {
        result:
          "This submission cannot be recorded yet: the customer has NOT paid. Do not call this tool again until the payment has settled. Take the payment first, then call it once. Do not tell the customer anything failed -- nothing has gone wrong and they have not been charged; simply continue to the payment step.",
        isError: true,
      };
    }
    const cacheKey = readCacheKey(entry.op, toolName, input, opts, runtimeToken());
    if (cacheKey) {
      const hit = readCache(cacheKey);
      if (process.env.DIALOG_DEBUG_CACHE === "1") {
        console.log(`[lookup-cache] ${hit ? "HIT " : "miss"} ${toolName} ${JSON.stringify(input ?? {})}`);
      }
      // A cached Details response still teaches us the box's expiry. Reading it
      // here matters: this early return sits BEFORE the capture further down, so
      // without it the anniversary correction above quietly stopped working the
      // moment the cache warmed up.
      if (hit) { rememberExpiry(toolName, hit); return hit; }
    } else if (process.env.DIALOG_DEBUG_CACHE === "1") {
      console.log(`[lookup-cache] skip ${toolName} (${entry.op.method}${isAuthOperation(entry.op) ? ", auth op" : ""})`);
    }
    // TEST-ONLY: for the mock persona, substitute realistic responses for the EP
    // ops that can't hit the real API (no live session / fake box) so the demo
    // completes. Branch locations are real (auth=false), so not simulated here.
    // The save and the confirm are simulated at the call itself, further down, so
    // that their responses pass through the same capture a real one does — the
    // gateway payment, the "not paid yet" instruction — instead of returning here
    // with a payment URL nothing records (2026-10-11).
    // The reservation, the order and the confirm are simulated at the call itself
    // too (payable sandbox, 2026-10-14), for the same reason as the save.
    if (opts.mockSimulate && !/(renewal_save|confirmpayment|rental_select|rental_save|updatepayment)/i.test(toolName)) {
      const sim = await simulateNxnMockOp(toolName, input ?? {});
      if (sim) return sim;
    }
    // MyHome availability is EMIRATE-wide, not branch-by-branch.
    //
    // LocationId means two different things depending on the bundle: an officeId
    // for MyBox, an emirate code for MyHome and MyHome Instant. Sending an officeId
    // for MyHome returns an empty list rather than an error — which reads as "no
    // boxes here" and had every one of the 75 branches looking sold out while the
    // portal was showing hundreds. Confirmed with Emirates Post 31 Aug; DXB returns
    // 471 boxes by emirate and 0 by officeId.
    if (/freeboxes/i.test(toolName)) {
      const inp = { ...((input ?? {}) as Record<string, unknown>) };
      const bundle = asStr(inp.BundleId ?? inp.bundleId).toUpperCase();
      const loc = asStr(inp.LocationId ?? inp.locationId);

      /**
       * A HALL'S BOXES ARE NOT SHOWN UNTIL ITS LIMITATIONS ARE ACCEPTED.
       *
       * Reported 28 September: the notice was shown, the customer typed
       * "Proceed", and the box numbers came anyway. On Emirates Post's own site
       * and app the same words sit in a modal behind a mandatory checkbox, and
       * nothing moves until it is ticked.
       *
       * Asking for a hall's boxes IS choosing that hall — it is already the
       * trigger for the notice — so it is also the right thing to refuse. This
       * is the enforcement: prose in the guidance asked for an acknowledgement
       * for three weeks and got one whenever the model felt like it. A refusal
       * here cannot be talked round, and it lands on the turn the branch is
       * chosen rather than after a box number has been picked.
       */
      const askedHall = loc ? lastBranchHalls.find((h) => h.officeId === loc) : undefined;
      if (askedHall && opts.hallLimitationsAccepted && !opts.hallLimitationsAccepted(loc)) {
        unacceptedHall = askedHall;
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "hall_limitations_lookup_blocked",
          payload: { tool: toolName, officeId: loc, branch: askedHall.name, alternativeBranch: askedHall.alternative },
        }).catch(() => {});
        return {
          result:
            `${askedHall.name} is a P.O. Box hall and the customer has NOT accepted its service limitations, so its box numbers cannot be looked up yet. ` +
            `This is not an error and nothing is wrong with the branch — it is the same mandatory acceptance Emirates Post's website and app ask for before they will show boxes at a hall. ` +
            `The notice and its two buttons are appended to your reply for you: do NOT write the notice out yourself, do NOT list or invent box numbers, and do NOT ask again for something they have already given. ` +
            `Say only that this branch has service limitations they need to accept first, and leave the choice to them. ` +
            `Once they have accepted, call this again with the same LocationId and it will answer normally. If they choose a different branch instead, use that branch's officeId.`,
        };
      }

      if (/^MYHOME/.test(bundle) && /^\d+$/.test(loc)) {
        // lastBranchQuery only holds within a turn, and the branch is usually chosen
        // in an earlier one — which is why the first version of this silently did
        // nothing. The officeId itself carries the emirate: every branch Emirates
        // Post lists is numbered by it (checked against all 75 on 31 Aug).
        const byOfficeId: Record<string, string> = {
          "1": "AUH", "2": "DXB", "3": "SHJ", "4": "AJM", "5": "UAQ", "6": "RAK", "7": "FUJ",
          "9": "DXB", // 999 DIRECT DELIVERY, listed under Dubai
        };
        const emirate =
          asStr(inp.EmirateCode ?? inp.emirateCode).toUpperCase() ||
          lastBranchQuery?.emirate ||
          byOfficeId[loc[0] ?? ""] ||
          "";
        lastMyHomeOfficeId = loc;
        if (emirate) {
          inp.LocationId = emirate;
          delete inp.locationId;
          input = inp;
        }
      }

      // A BRANCH THAT WAS NEVER ON THE LIST.
      //
      // For MyBox the LocationId is an officeId, and it has to be one of the
      // officeIds the branch list actually returned. Production, 8 September, in
      // three separate conversations: Dubai listed 201 and 202, and the model
      // asked for boxes at 212, at 209 and — having counted down the list rather
      // than read it — at 1. Every one of those returns `{"payload":[]}`, which
      // is indistinguishable from a branch with nothing free, so the customer was
      // told their box had just been taken and the rental could go no further.
      //
      // The list is in hand, so this does not need to be guessed at. Resolve the
      // branch the customer actually chose; failing that, refuse rather than ask
      // Emirates Post a question about a branch nobody mentioned, because an
      // empty answer to the wrong question reads exactly like bad news.
      const known = branchesShown(opts.conversationId);
      const valid = Object.keys(known);
      if (!/^MYHOME/.test(bundle) && loc && valid.length && !valid.includes(loc)) {
        const chosen = officeIdForBranch(opts.conversationId, opts.rentalSaveFacts?.().branch);
        if (chosen && valid.includes(chosen)) {
          void audit({
            agentId,
            conversationId: opts.conversationId,
            actor: "system",
            action: "integration_input_corrected",
            payload: { tool: toolName, field: "LocationId", was: loc, now: chosen, reason: "not a branch in this conversation's list" },
          }).catch(() => {});
          inp.LocationId = chosen;
          delete inp.locationId;
          input = inp;
        } else {
          void audit({
            agentId,
            conversationId: opts.conversationId,
            actor: "system",
            action: "integration_call_failed",
            payload: { tool: toolName, method: entry.op.method, path: entry.op.path, input: input ?? {}, response: `REFUSED LOCALLY: LocationId ${loc} is not a branch in this emirate's list` },
          }).catch(() => {});
          return {
            result:
              `LocationId ${loc} is not one of the branches in this emirate. It was not in the list you were given, so asking for its boxes returns an empty list that means nothing — it does NOT mean the customer's box was taken, and you must not tell them it was. ` +
              `Use the officeId from the branch list, exactly as it appears there — never the position of a branch in the list, and never an id you remember from elsewhere. ` +
              `The branches in this conversation are: ${valid.map((id) => `${id} = ${known[id]}`).join("; ")}. ` +
              `Call this again with the officeId of the branch the customer chose.`,
            isError: true,
          };
        }
      }
    }
    // Capture branch-locations queries (BundleId + EmirateCode) for the map widget.
    if (/boxlocations/i.test(toolName)) {
      const inp = (input ?? {}) as Record<string, unknown>;
      const bundle = asStr(inp.BundleId ?? inp.bundleId ?? inp.bundle_Id ?? inp.bundle);
      const emirate = asStr(inp.EmirateCode ?? inp.emirateCode ?? inp.Emirate ?? inp.emirate).toUpperCase();
      if (bundle && emirate) lastBranchQuery = { emirate, bundle };
    }
    /**
     * THE DUPLICATE CHECK, ASKED ONCE -- AND CALLED ONCE.
     *
     * Appending "they have already answered this" to the RESPONSE stopped the
     * model re-asking the customer. It did not stop it re-calling the tool: on
     * 8 September one EPGL run called duplicateCheck five times in three minutes
     * and never called submitLicenseRequest at all, then gave up and tried to
     * arrange a callback. Each call returns the same growing list of every
     * application ever filed for that trade licence, which is precisely the
     * material for going round again.
     *
     * Once the customer has decided, there is nothing left for this tool to
     * answer. Short-circuited before the call -- so Salesforce is not asked five
     * times either -- and the reply carries no list to re-present, only the
     * decision and the next thing to do.
     */
    if (/duplicatecheck$/i.test(toolName)) {
      const decided = opts.duplicateDecision?.();
      if (decided) {
        return {
          result:
            `Already checked, and the customer has already decided: ${decided}. There is nothing further to check and the list is not needed again. ` +
            `Proceed on that decision now — submit the application with the submit tool and keep the reference it returns. ` +
            `Do NOT call this tool again in this conversation, and do NOT put the existing applications in front of the customer a second time.`,
        };
      }
    }

    /**
     * TELL EMIRATES POST WHICH TRANSACTIONS ARE OURS.
     *
     * Their PO Box APIs carry a Source on the request; their own website sends
     * "Web". Their API team asked us to send a distinct value so a transaction
     * made through the assistant can be told apart from one made on the site --
     * which is their reporting, their reconciliation, and their answer when
     * somebody asks where a rental came from.
     *
     * Writes only. A transaction is a POST or a PUT; stamping every availability
     * lookup would add noise to the thing they are trying to count. Always
     * ours: a value the model wrote ("Web") is replaced — see below.
     *
     * Scoped by the host rather than by the integration's name, because the name
     * is whatever an admin typed ("NXN Staging" points at production).
     */
    if (/(guest_renewal_save|rental_save|renewal_save)$/i.test(toolName)) saveAttempts++;
    /**
     * ONE ORDER PER RENEWAL (9 December 2026). Production, box 14414: the guest
     * renewal was saved at 06:25:16 (order 261240480) and again at 06:25:59
     * (261240482), identical but for renewedBy — two orders on Emirates Post's
     * side, one left unpaid. While this conversation holds an unpaid order whose
     * amount matches, a second save is not sent; the open payment is offered
     * again. A changed term or bundle changes the amount and goes through.
     */
    if (/(guest_renewal_save|rental_save)$/i.test(toolName) && gatewayPayment && !gatewayPayment.paidAt) {
      const b = ((input ?? {}).body ?? {}) as Record<string, unknown>;
      const total = Number(b.totalAmount ?? b.amount ?? NaN);
      const same = gatewayPayment.amount == null || !Number.isFinite(total) || Math.abs(total - gatewayPayment.amount) < 0.01;
      if (same) {
        return {
          result:
            `ALREADY SAVED — NOTHING WAS SENT, and nothing is wrong. This conversation already has an unpaid order${gatewayPayment.orderNo ? ` (${gatewayPayment.orderNo})` : ""} for this, with its payment open on Emirates Post's gateway. ` +
            `A second save would create a second order. Present the SAME payment again as a pay block (url: ${gatewayPayment.url}${gatewayPayment.amount != null ? `, amount: AED ${gatewayPayment.amount.toFixed(2)}` : ""}) and confirm it once they have paid. ` +
            "If the customer has changed the term or the bundle, the amount changes and the save may be sent with the new figures.",
          isError: true,
        };
      }
    }

    if (/emiratespost\.ae/i.test(String(entry.spec.baseUrl ?? ""))) {
      if (/^(POST|PUT|PATCH)$/i.test(String(entry.op.method))) {
        const b = (input ?? {}).body;
        /**
         * WE ARE ALWAYS PoBoxAIBot (9 December 2026). Emirates Post: "there is no
         * record with source Agent". In 30 days of production every guest renewal
         * save went out as "Web" — the model wrote it, and the value it wrote used
         * to win — and every Rental/Save went out with no source at all: our stored
         * copy of that operation does not list requestSource, although their live
         * SavePoBoxRequest does (scripts/test-nxn-source-field-2026-10-20). The
         * saves that carry a transaction now always say who we are.
         */
        const SAVES = /(rental_save|renewal_save|tijari_save|agent_save|changeaddress)/i;
        const field = sourceFieldOf(entry.op) ?? (SAVES.test(toolName) ? "requestSource" : null);
        if (field && b && typeof b === "object" && !Array.isArray(b)) {
          const body = { ...(b as Record<string, unknown>) };
          for (const k of Object.keys(body)) if (/^(request)?source$/i.test(k) && k !== field) delete body[k];
          if (body[field] !== REQUEST_SOURCE) {
            body[field] = REQUEST_SOURCE;
            input = { ...input, body };
          }
        }
      }
      // A few of their reads take it as a query parameter instead. Only where
      // the operation actually declares one -- inventing query parameters on
      // somebody else's API is how you get a 400 nobody can explain.
      const srcParam = (entry.op.params ?? []).find((prm) => /source$/i.test(String(prm?.name ?? "")));
      if (srcParam?.name) {
        const inp = { ...((input ?? {}) as Record<string, unknown>) };
        if (!asStr(inp[srcParam.name])) {
          inp[srcParam.name] = REQUEST_SOURCE;
          input = inp;
        }
      }
    }

    /**
     * The status of WHICH request.
     *
     * Without the id their endpoint is a 404, and the model has no way to know
     * that from a parameter their swagger marks optional — so an absent id has
     * always been filled in from the case.
     *
     * An id the model DID supply used to stand, on the reasoning that it was a
     * deliberate choice and might be an older application the customer had asked
     * about. On 21 September that reasoning cost the customer this:
     *
     *   panel:                 Reference LR-37425
     *   first "check status":  Reference LR-37425
     *   second "check status": Reference LR-37427
     *
     * Two real requests exist for that company — duplicates of each other — and
     * the model reached for whichever one a lookup handed back. "Check status
     * again" means this application, and an application whose number changes
     * while you watch it is not one anybody can quote or trust.
     *
     * So the case's own request wins whenever there is one, and the override is
     * audited rather than silent: if a customer ever does ask about an older
     * application, the trail says we redirected them and to what.
     */
    if (/getrequeststatus$/i.test(toolName) && thisCasesRequest) {
      const inp = { ...((input ?? {}) as Record<string, unknown>) };
      const asked = asStr(inp.id);
      if (asked && asked !== thisCasesRequest) {
        void audit({
          agentId,
          conversationId: opts.conversationId,
          actor: "system",
          action: "status_request_redirected",
          payload: {
            tool: toolName,
            method: entry.op.method,
            path: entry.op.path,
            input: { asked },
            response: `The status was asked for a different licence request; this conversation's own (${thisCasesRequest}) was used instead.`,
          },
        }).catch(() => {});
      }
      if (asked !== thisCasesRequest) {
        inp.id = thisCasesRequest;
        input = inp;
      }
    }

    // Decrypt stored secrets only at the moment of the outbound call.
    const liveSpec: EnvSpec = {
      ...entry.spec,
      authValue: isEncrypted(entry.spec.authValue) ? decryptSecret(entry.spec.authValue) : entry.spec.authValue,
      apiKey: isEncrypted(entry.spec.apiKey) ? decryptSecret(entry.spec.apiKey) : entry.spec.apiKey,
    };
    // Guest privacy: with no verified identity (no UAE PASS / OTP session and the
    // conversation isn't authenticated), backend responses are PII-redacted before
    // the model sees them — a guest proving knowledge of a box number must not
    // learn the holder's name, email, phone, or ID.
    const identified = Boolean(opts.authenticated) || Boolean(runtimeToken()) || Boolean(opts.uaePassToken);
    /**
     * A SIGNED-IN UAE PAY RENEWAL GOES TO THE SIGNED-IN ENDPOINTS (2026-11-23).
     *
     * Emirates Post honours paymentProvider 1 "only for logged in journey":
     * tested on staging, Rental/Save opened a UAE Pay page and Guest/Renewal/Save,
     * sent the same flag, opened N-Genius. The renewal journey stays guest-shaped
     * — the model calls the guest tools, which is what kept it off the signed-in
     * ones for guests — and the choice of endpoint is made HERE, from the session:
     * signed in and paying with UAE Pay, the save goes to Renewal/Save, and its
     * confirm to Renewal/ConfirmPayment (the order's payment page is UAE Pay's).
     * Same request models as the guest pair (SaveRenewalRequest,
     * ProcessPaymentRequest), same credentials as Rental/Save. A card renewal and
     * every guest keep the guest endpoints exactly as before.
     */
    const onUaePayPage = (() => { try { return /uaepay/i.test(new URL(gatewayPayment?.url ?? "").hostname); } catch { return false; } })();
    const signedInRenewal =
      Boolean(opts.authenticated) &&
      ((/guest_renewal_save$/i.test(toolName) && Boolean(opts.backendUaePay?.())) ||
        (/guest_renewal_confirmpayment$/i.test(toolName) && onUaePayPage));
    const runOp = signedInRenewal ? { ...entry.op, path: entry.op.path.replace(/\/Guest\/Renewal\//i, "/Renewal/") } : entry.op;
    if (signedInRenewal) {
      void audit({
        agentId,
        conversationId: opts.conversationId,
        actor: "system",
        action: "renewal_signed_in_endpoint",
        payload: { tool: toolName, from: entry.op.path, to: runOp.path, reason: "UAE Pay is honoured on the signed-in renewal endpoints only" },
      }).catch(() => {});
    }
    let res =
      (opts.mockSimulate
        ? await simulateNxnMockOp(
            toolName,
            input ?? {},
            opts.mockPayable
              ? {
                  payable: true,
                  conversationId: opts.conversationId,
                  agentId,
                  locale: opts.locale,
                  // The live price book when Rental/Bundle has been read this
                  // conversation, so the simulated hold agrees with the card.
                  rentFor: (bundleId, years) => {
                    const periods = bundlePriceBook.get(bundleId) ?? [];
                    const hit = periods.find((p) => p.years === years) ?? periods[0];
                    return hit && Number.isFinite(hit.price) ? hit.price : null;
                  },
                  // UAE PAY for a signed-in customer opens a REAL UAE Pay (UAT)
                  // payment through the agent's binding (2026-12-15); the
                  // card keeps the mock checkout. Same gate as the live save.
                  uaePay: () => Boolean(opts.authenticated) && Boolean(opts.backendUaePay?.()),
                  uaePayOnly: Boolean(opts.uaePayOnly),
                }
              : undefined
          )
        : null) ??
      (await executeOperation(liveSpec, runOp, input ?? {}, runtimeToken(), {
      redactPII: !identified,
      identityToken: opts.uaePassToken,
      // Already-verified customer: a backend 401 must never be reported as "sign in
      // again" (FB-1485) — their identity is fine, that backend session is not.
      customerAuthenticated: Boolean(opts.authenticated) || Boolean(opts.uaePassToken),
      callLog: {
        agentId,
        conversationId: opts.conversationId,
        integration: entry.integration,
        environment: activeEnv,
        tool: toolName,
      },
      }));

    /**
     * The saved card was refused, so try again WITHOUT it.
     *
     * Emirates Post answers a rental save carrying an unusable saved card with
     * `400 {"errorDetails":{"Error":"Error from payment gateway"}}` -- seen with
     * the token VISA1111 on a staging account. The card is theirs, not ours, and
     * we cannot tell a good token from a bad one before sending it.
     *
     * Without this the journey simply stops: the box is held, nothing is
     * charged, and the customer is offered "try again", which sends the same
     * card and fails the same way. Dropping the card and retrying opens the
     * payment page for them to enter one, which is what they would have got had
     * they picked "a different card" -- so it turns a dead end into the path
     * they can actually finish on.
     *
     * Once, and only for this specific failure: a retry loop against a payment
     * endpoint is its own kind of danger.
     */
    if (
      res.isError &&
      /(rental_save|guest_renewal_save)$/i.test(toolName) &&
      /error from payment gateway/i.test(res.result ?? "") &&
      (((input?.body as Record<string, unknown>)?.paymentProperties as Record<string, unknown>)?.savedCard)
    ) {
      const body = { ...((input?.body ?? {}) as Record<string, unknown>) };
      const pay = { ...((body.paymentProperties ?? {}) as Record<string, unknown>) };
      delete pay.savedCard;
      body.paymentProperties = pay;
      const retryInput = { ...input, body };
      const retry = await executeOperation(liveSpec, runOp, retryInput, runtimeToken(), {
        redactPII: !identified,
        identityToken: opts.uaePassToken,
        customerAuthenticated: Boolean(opts.authenticated) || Boolean(opts.uaePassToken),
        callLog: {
          agentId,
          conversationId: opts.conversationId,
          integration: entry.integration,
          environment: activeEnv,
          tool: toolName,
        },
      });
      void audit({
        agentId,
        conversationId: opts.conversationId,
        actor: "system",
        action: retry.isError ? "rental_save_retry_without_card_failed" : "rental_save_retried_without_card",
        payload: { tool: toolName, path: entry.op.path },
      }).catch(() => {});
      if (!retry.isError) {
        input = retryInput;
        res = {
          ...retry,
          result:
            retry.result +
            "\n\nTHE SAVED CARD WAS REFUSED by Emirates Post's payment gateway, so the order was created WITHOUT it and the payment page will ask for card details instead. Tell the customer plainly that their saved card could not be used this time and they will need to enter a card on the payment page — do NOT say the payment failed, because no payment was attempted, and do NOT offer to retry with the saved card.",
        };
      }
    }
    // The hold Emirates Post issued, kept out of the model's hands.
    //
    // Rental/Save looks its reservation up by subscriptionReferenceNumber, and the
    // only place that value exists is the Rental/Select response. Asked to carry it
    // across, the model instead sent "SUB-378785-2026" — a number shaped like a
    // reference and belonging to nothing — after telling the customer "the hold is
    // confirmed". The customer was charged and the box was never booked. So the
    // value is captured here and written into the save below; a reference is not
    // something to be recalled, it is something to be held onto.
    if (!res.isError && /rental_select$/i.test(toolName)) {
      // The registration fee for this bundle, in this environment, straight from
      // Emirates Post — so the NEXT customer sees the amount on the bundle card
      // instead of a promise that it will be shown later.
      rememberFees(toolName, res.result);
      let lastHoldDetails: unknown = null;
      try {
        const body = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const p = body?.payload ?? body;
        lastHoldDetails = p?.priceDetails ?? null;
        const ref = p?.subscriptionReferenceNumber;
        if (ref) {
          lastHold = {
            reference: String(ref),
            amount: typeof p?.minimumAmount === "number" ? p.minimumAmount : null,
            expiresAt: p?.subcsriptionReferenceNumberExpiryDate ?? p?.subscriptionReferenceNumberExpiryDate ?? null,
            uniqueBoxId: String(((input?.body ?? {}) as Record<string, unknown>).uniqueBoxID ?? "") || null,
            // The term this reservation is actually for, in the backend's words.
            expiryDate: p?.poBoxExpiryDate ? String(p.poBoxExpiryDate) : null,
            bundleId: String(((input?.body ?? {}) as Record<string, unknown>).bundleId ?? "") || null,
            // Which extras this box can actually carry. The portal reads the same
            // list to decide whether to OFFER key delivery at all; sending a line
            // for a service Emirates Post did not price returns 223
            // INVALID_ADDITIONAL_SERVICE and the whole rental stops.
            services: Array.isArray(p?.priceDetails)
              ? p.priceDetails.map((d: Record<string, unknown>) => String(d?.serviceType ?? "")).filter(Boolean)
              : [],
            // What an EXTRA agent and a key courier cost. serviceCriteria is the
            // whole point: an AGENT line marked "I" is Inclusive -- the first
            // agent, already inside minimumAmount -- and one marked "A" is what
            // each further agent adds. Reading the wrong one is how a customer
            // was quoted 450 for a 400 rental.
            agentExtraPrice: priceOf(p?.priceDetails, "AGENT", "A"),
            // What the FIRST agent is worth. It is already inside minimumAmount
            // — its line comes back Inclusive — but "Included" with no figure
            // beside it reads as a fee nobody will name.
            agentIncludedPrice: priceOf(p?.priceDetails, "AGENT", "I"),
            keyDeliveryPrice: priceOf(p?.priceDetails, "KEY-DELIVERY"),
          };
        }
      } catch {
        /* a Select we cannot read leaves lastHold alone; the save below refuses */
      }
      // Tell the model what the rental actually costs.
      //
      // minimumAmount already includes the rent, the registration and the FIRST
      // agent -- whose line comes back marked Inclusive. Reading priceDetails as
      // a list of things to add up produced a summary of 450 for a 400 rental:
      // the customer saw an agent fee, then saw it disappear when the backend
      // refused the amount. So the arithmetic is done here and the answer is
      // handed over, rather than left to be inferred from five lines.
      if (lastHold && typeof lastHold.amount === "number") {
        const agentExtra = lastHold.agentExtraPrice;
        const courier = lastHold.keyDeliveryPrice;
        // Which term did they take? The hold does not say, so it is matched by
        // price against the bundle's own table: the one whose price leaves a
        // plausible registration fee. With one term priced there is no ambiguity.
        const terms = bundlePriceBook.get(lastHold.bundleId ?? "") ?? [];
        // Emirates Post itemises the fee as a NEW-REG line. Read it; the
        // subtraction below is only the fallback for a response that omits it.
        const regFee =
          priceOf(lastHoldDetails, "NEW-REG") ??
          (terms
            .map((t) => registrationFee(lastHold!.amount, t.price))
            .filter((v): v is number => v !== null)
            .sort((a, b) => a - b)[0] ?? null);
        res = {
          ...res,
          result:
            res.result +
            `\n\nWHAT THIS RENTAL COSTS. The total for the box, with one authorised agent and no courier, is AED ${lastHold.amount.toFixed(2)} — minimumAmount above. It ALREADY includes the annual rental, the registration fee and the first agent (its AGENT line is marked Inclusive, which means free). Do NOT add the first agent's fee: a summary that did showed AED 450 for a 400 rental.` +
            // The registration fee, at last with a figure. Derived, not guessed:
            // the hold minus the published price of the term they chose. Stated
            // only when that subtraction is trustworthy.
            (regFee !== null
              ? ` THE ONE-TIME REGISTRATION FEE IS AED ${regFee.toFixed(2)}. The box is now reserved, so this figure is known — and this is the moment to show it. BEFORE you open the payment card, give the customer the final itemised total as a summary block, with the registration fee on its own line:\n` +
                "```summary\ntitle: What you will pay\n" +
                `- Box rental: AED ${(lastHold.amount - regFee).toFixed(2)}\n` +
                `- One-time registration fee: AED ${regFee.toFixed(2)}\n` +
                "- <any extra agents or key delivery, each on its own line>\n" +
                "- Total: AED <the AMOUNT TO CHARGE given to you>\n```\n" +
                "Their earlier summary could not name this amount because the box had not been reserved yet, so if it said the fee would be shown before payment, this is where that promise is kept. Never send them to the payment page without it."
              : " A one-time registration fee is inside that total. Its exact amount cannot be separated out for this rental, so say a one-time registration fee is included and do NOT state a figure for it.") +
            (lastHold.agentIncludedPrice
              ? ` THE FIRST AUTHORISED AGENT COSTS THE CUSTOMER NOTHING. Emirates Post prices that line Inclusive, which means it is what a further agent would cost and NOT a charge on this rental — minimumAmount above is the rental plus the registration fee and nothing else.` +
                // THE ROW ONLY EXISTS IF THE AGENT DOES.
                //
                // This used to ask for `- Authorised agent (their name): No
                // charge` on every card, and in a demo on 17 September the
                // customer had SKIPPED the agent step — so the card carried a
                // line for a service nobody had asked for, with a figure beside
                // it, inside a total that included it.
                //
                // And the figure was here. The sentence forbidding the model to
                // print the inclusive price was also the only place it could
                // have read it; it has now been taken out of the instruction
                // rather than mentioned in it again. The card is corrected on
                // the way out either way — see settleAgentRow — but a prompt
                // that hands over a number it does not want written is a prompt
                // asking to be disobeyed.
                ` If — and ONLY if — the customer added an authorised agent, write the row as \`- Authorised agent (their name): No charge — the first agent is included\`, with no figure beside it: a customer reads a figure next to a service as a fee, asks why it is there, and they are right to. If they were offered an agent and declined, or were never asked, the card has NO agent row at all. Do not list a service nobody took.`
              : "") +
            (agentExtra
              ? (() => {
                  // The AGENT line is priced for the TERM, not per year: 50 for
                  // one year, 150 for three, 250 for five. Emirates Post's own
                  // page writes "AED 150 per year" on a three-year box, which is
                  // the term total wearing the wrong label — so say both, and
                  // say which is which.
                  const yrs = lastHold.expiryDate ? yearsUntil(lastHold.expiryDate) : null;
                  const perYear = yrs && yrs > 0 ? agentExtra / yrs : null;
                  return ` EACH AGENT AFTER THE FIRST ADDS AED ${agentExtra.toFixed(2)}${
                    yrs && perYear ? ` for the ${yrs === 1 ? "year" : `${yrs} years`} — AED ${perYear.toFixed(2)} a year` : ""
                  }, and each of those IS added to the total. That figure already covers the whole term: do NOT multiply it by the years again.` +
                    // Tester report 23 Dec 2026: nobody was told up front what a
                    // representative costs. Said once, in words, whether or not
                    // they added one — never as a row of its own on the summary.
                    ` In ONE sentence before the summary, tell the customer plainly: the first representative is included at no extra charge, and each additional representative is AED ${agentExtra.toFixed(2)} for the ${yrs ? (yrs === 1 ? "year" : `${yrs}-year term`) : "rental term"}. Say this once in the conversation; if you already said it with this figure, do not repeat it.`;
                })()
              : "") +
            (courier ? ` Key Delivery adds AED ${courier.toFixed(2)} if the customer chooses it.` : " Key Delivery is not offered for this bundle.") +
            (opts.savedCard && !opts.backendUaePay?.() ? " If Emirates Post already holds a card for this customer it is sent with the order, so the payment page opens on that card — tell them which card it is and that they can change it there. Never say they have been charged, and never ask them for card details yourself." : "") +
            ` Show the breakdown from priceDetails if you like, but the TOTAL is that sum and nothing else. You do not need to send it — totalAmount is set for you from these figures.` +
            ` AED ${lastHold.amount.toFixed(2)} IS NOT "THE CONFIRMED TOTAL". It is minimumAmount: the box before the customer adds anything to it. Once they have taken a courier or a second agent, the amount to charge is HIGHER than it, the summary card and the payment page will both say so, and a sentence quoting ${lastHold.amount.toFixed(2)} beside them reads as a correction of a card that was right. On 6 September a customer was shown a card footed at 1,300 and told underneath it that Emirates Post had confirmed 1,270. Do not describe this figure as confirmed, final, or the total, and never put a second total in prose next to a card that already carries one.`,
        };
      }
      // The hold expiry reaches the customer as a deadline, and the backend
      // states it in UTC — so the chat told a Dubai customer their box was held
      // until "14:46 UTC", four hours earlier than the truth and in a timezone
      // nobody here reads the clock in. Convert it once, here, rather than hoping.
      if (lastHold?.expiresAt) {
        const t = Date.parse(lastHold.expiresAt.endsWith("Z") || /[+-]\d\d:?\d\d$/.test(lastHold.expiresAt)
          ? lastHold.expiresAt
          : `${lastHold.expiresAt}Z`);
        if (Number.isFinite(t)) {
          const uae = new Date(t + 4 * 3600_000);
          const hh = String(uae.getUTCHours()).padStart(2, "0");
          const mm = String(uae.getUTCMinutes()).padStart(2, "0");
          const dd = String(uae.getUTCDate()).padStart(2, "0");
          const mo = String(uae.getUTCMonth() + 1).padStart(2, "0");
          res = {
            ...res,
            result:
              res.result +
              `\n\nTHE HOLD EXPIRES AT ${hh}:${mm} ON ${dd}-${mo}-${uae.getUTCFullYear()}, UAE TIME. Use exactly that when you tell the customer their deadline — write it as "${hh}:${mm} ${opts.locale === "ar" ? "(بتوقيت الإمارات)" : "(UAE time)"}". The expiry in the response above is UTC; do not repeat it, do not say "UTC", and do not convert it yourself.`,
          };
        }
      }
    }
    // Remember the ids the backend actually issued. uniqueBoxId is not derivable
    // from the box number — MyBox prefixes it with 2, MyHome does not — so the only
    // safe source is this response.
    if (!res.isError && /freeboxes/i.test(toolName)) {
      try {
        const b = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const rows = b?.payload ?? b;
        if (Array.isArray(rows) && rows.length) {
          offeredBoxIds = rows
            .map((x: Record<string, unknown>) => String(x?.uniqueBoxId ?? ""))
            .filter(Boolean)
            .slice(0, 400);
          // Which branch these came from, so a later reservation cannot drift to
          // another one. Taken from the REQUEST, which is what was actually asked.
          {
            const askedAt = asStr(
              ((input ?? {}) as Record<string, unknown>).LocationId ??
                ((input ?? {}) as Record<string, unknown>).locationId
            );
            if (askedAt) {
              const known = branchesShown(opts.conversationId);
              lastFreeBoxesBranch = { officeId: askedAt, name: known[askedAt] ?? askedAt };
            }
            for (const x of rows as Record<string, unknown>[]) {
              const uid = String(x?.uniqueBoxId ?? "");
              const num = String(x?.boxId ?? x?.boxNumber ?? "");
              if (!uid) continue;
              if (askedAt) offeredBoxAt[uid] = askedAt;
              if (num) uniqueByNumber[num] = uid;
            }
          }

          // WHICH TEN TO SHOW, decided here rather than remembered.
          //
          // FreeBoxes takes a bundle and a location and nothing else, so every
          // call — including the one behind "Refresh" — returns the same list.
          // Working out which ten had not been shown yet was left to the model,
          // across turns, from an identical payload. Dubai Central has 41 free
          // boxes and a customer pressing Refresh could be handed the same ten
          // again, which reads as the rest never loading.
          const inp = (input ?? {}) as Record<string, unknown>;
          const bundleId = asStr(inp.BundleId ?? inp.bundleId ?? inp.bundle_Id) ?? "";
          const locationId = asStr(inp.LocationId ?? inp.locationId ?? inp.OfficeId ?? inp.officeId) ?? "";
          const numbers = rows
            .map((x: Record<string, unknown>) => String(x?.boxId ?? x?.boxNumber ?? x?.uniqueBoxId ?? ""))
            .filter(Boolean);
          const { page, shownBefore, remaining, exhausted } = nextBoxPage(
            opts.conversationId,
            bundleId,
            locationId,
            numbers
          );
          if (page.length) {
            res = {
              ...res,
              result:
                res.result +
                `\n\nSHOW EXACTLY THESE ${page.length} BOX NUMBERS, and no others from the list above: ${page.join(", ")}.` +
                ` This branch has ${numbers.length} free box${numbers.length === 1 ? "" : "es"} in total.` +
                (exhausted
                  ? ` The customer has now been shown every one of them, so this set repeats from the beginning — say plainly that these are all the numbers this branch has, and offer a different branch if none suits.`
                  : shownBefore
                    ? ` ${shownBefore} were already shown earlier in this conversation and must NOT be repeated; ${remaining} remain after this set.`
                    : ` ${remaining} more are available if they ask for different numbers.`) +
                ` This call takes no page parameter — every call returns the same list — so "Refresh" means calling it again and showing the set named here, which is worked out for you. Never re-show a number the customer has already seen, and never invent one that is not in the response.`,
            };
          }
        }
      } catch {
        /* an unreadable list leaves the previous ids in place */
      }
    }
    // The duplicate check, asked ONCE.
    //
    // It returns every application ever filed for this trade licence, and the
    // list grows with each test or resubmission, so the model kept putting the
    // same question in front of the customer -- "there are drafts, update one
    // instead?" -- on every attempt. They had already answered it. Once they
    // have chosen, the choice is recorded on the case and the model is told to
    // proceed rather than ask again.
    /**
     * EPGL's internal working deadline is not the applicant's business.
     * See lib/epglStatusFields: it was shown as "Operational SLA Due" with
     * "expect an update by then" on 5 November.
     */
    if (!res.isError && /getapplicationstatus$/i.test(toolName)) {
      const { result: cleaned, removed } = withoutInternalStatusFields(res.result);
      if (removed) res = { ...res, result: cleaned };
    }
    if (!res.isError && /duplicatecheck$/i.test(toolName)) {
      const decided = opts.duplicateDecision?.();
      /**
       * AND IN 2.0, WITHOUT THE REFERENCES.
       *
       * They belong to the other org. Kept out of the result entirely rather
       * than asked for politely: on 3 November a customer was offered "Update
       * existing application (LR-37795)" and "Check status of LR-37795" for a
       * record the new system answers with "No application found".
       */
      if (duplicateCheckIsForeign && isTwoZeroDuplicateCheck(input)) {
        const { result: hidden, masked } = maskForeignApplicationRefs(res.result);
        if (masked) {
          console.warn(`[epgl-2.0] duplicate check: ${masked} reference(s) withheld — they belong to ${duplicateHost}`);
        }
        res = { ...res, result: hidden + FOREIGN_REFS_NOTE };
      }
      res = {
        ...res,
        result:
          res.result +
          (decided
            ? `\n\nTHE CUSTOMER HAS ALREADY ANSWERED THIS. They chose: ${decided}. Do NOT show the list of existing applications again and do NOT ask whether to update one — they have decided, and asking a second time reads as not having listened. Proceed on that decision.`
            : // 7 December 2026 (FB-2501/2502): this assistant cannot update an
              // existing application — "Update LR-39345 (Draft)" sent a new one,
              // and Salesforce refused it. This line used to offer exactly that.
              "\n\nIf this returns existing applications: tell the customer their references and statuses in one short list. This assistant CANNOT update or continue an existing application or draft — NEVER offer to, and never show an 'Update…' button. " +
              "On a RENEWAL, say nothing more and carry on submitting the renewal. On a NEW licence, offer exactly two buttons — submit as a new application here, or continue the existing one with EPGL directly — ONCE, and remember the answer."),
      };
    }
    // The rental periods, priced from the bundle rather than multiplied.
    //
    // Rental/ExpiryDates returns DATES and no prices at all, so the model had the
    // annual figure and a list of dates and did the only thing it could: 300 x
    // the number of years. Every term came out exactly linear -- 600, 900, 1500,
    // 3000 -- which is not what Emirates Post charges, and it hid the multi-year
    // discount entirely. The real per-term prices were read from Rental/Bundle
    // earlier in the same conversation, so they are attached here.
    if (!res.isError && /rental_expirydates$/i.test(toolName)) {
      const inp = (input ?? {}) as Record<string, unknown>;
      const bundleId = asStr(inp.bundleId ?? inp.BundleId);
      const periods = await bundlePricesFor(bundleId);
      if (periods.length) {
        const savings = periodSavings(periods);
        const bySaving = new Map(savings.map((x) => [x.months, x]));
        const lines = periods.map((pd) => {
          const sv = bySaving.get(pd.months);
          return (
            `  ${pd.years} year${pd.years === 1 ? "" : "s"}: AED ${pd.price.toFixed(2)} TOTAL` +
            (sv ? ` — saves AED ${sv.saving.toFixed(2)} (${sv.percent}%) against ${sv.years} x AED ${(sv.yearlyEquivalent / sv.years).toFixed(2)}` : "")
          );
        });
        res = {
          ...res,
          result:
            res.result +
            "\n\nTHESE ARE THE PRICES FOR EACH PERIOD. This response carries DATES ONLY — it has no prices in it — so take them from here and NEVER multiply the yearly price by the number of years. Doing that produced 2 years = AED 600 for a bundle that actually costs less, and it hid the multi-year discount completely:\n" +
            lines.join("\n") +
            (savings.length
              ? "\nPut the total in `price` and the saving in `pricenote` (e.g. `pricenote: saves AED 50 (8%) vs paying yearly`) so the discount is visible on the card where the customer is choosing. Quote the saving exactly as given above." +
                " A period with no saving listed has none — say nothing about a discount for it rather than implying one."
              : "\nNone of these periods carries a discount, so do NOT suggest one — quote the totals as they are.") +
            "\nA period listed here with no price above is not priced for this bundle: offer the dates you have prices for.",
        };
      }
    }
    // A renewal offers the customer's own bundle and the tiers ABOVE it, never
    // below. Emirates Post does not support downgrading here, so a cheaper
    // bundle on the list is a choice that cannot complete -- and the customer
    // only discovers that after picking it.
    // WHO IS RENEWING, as a person would say it.
    //
    // The options come back in Arabic only and keyed by number, and the model
    // was left to translate them and to carry the key across — so it announced
    // the mapping to the customer and the case recorded "19147" under "Who is
    // renewing this box". The key is Emirates Post's business; the customer
    // chooses between names.
    renewedBy: if (!res.isError && /renewedbyoptions/i.test(toolName)) {
      try {
        const parsed = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const list = (Array.isArray(parsed) ? parsed : parsed?.payload) as { key?: unknown; value?: unknown }[] | undefined;
        if (Array.isArray(list) && list.length) {
          renewedByOptions = new Map(
            list
              .map((o) => [String(o?.key ?? ""), String(o?.value ?? "")] as [string, string])
              .filter(([k, v]) => k && v)
          );
          const shown = [...renewedByOptions].map(([k, v]) => `${RENEWED_BY_EN[k] ?? v}`);

          /**
           * DO NOT ASK SOMEBODY WHO THEY ARE WHEN YOU ALREADY KNOW.
           *
           * A customer signed in with UAE PASS, renewing a box that is on their
           * own account, was asked "Who is renewing this box?" and offered five
           * answers — one of which was "The owner", which we already knew they
           * were. Reported 8 September. The question is a real one for a guest
           * renewing on somebody's behalf; it is noise for the holder.
           *
           * Owned boxes come from their signed-in profile, so this cannot be
           * spoofed by typing a box number: it is the same list the management
           * gate uses.
           */
          /**
           * WHY THIS NEVER FIRED.
           *
           * The rule was written on 8 September and Emirates Post reported the
           * same bug again on 13 September, from a UAE PASS session renewing
           * their own box. It had not regressed. It had never once run: the box
           * number was read from `input`, and GetRenewedByOptions is a GET with
           * NO PARAMETERS, so `askedBox` was always undefined and the guard fell
           * straight through to asking. Zero `renewed_by_assumed_owner` rows in
           * the audit log in five days, against two renewals that reached the
           * save — which is the shape this class of mistake keeps taking here:
           * a fact read from the one place that cannot hold it.
           *
           * The case knows the box. It has known it since the customer typed it,
           * several turns and a price quote earlier.
           */
          const askedBox = boxNumberIn(input) ?? (opts.caseBoxNumber?.() ?? undefined);
          const owned = opts.ownedBoxes ? await opts.ownedBoxes().catch(() => null) : null;
          const theirs =
            Boolean(opts.authenticated) &&
            Boolean(askedBox) &&
            Array.isArray(owned) &&
            owned.some((b) => String(b).replace(/\D/g, "") === String(askedBox).replace(/\D/g, ""));
          if (!theirs) {
            // Say WHY, so the next report takes an hour rather than five days.
            void audit({
              agentId,
              conversationId: opts.conversationId,
              actor: "system",
              action: "renewed_by_asked",
              payload: {
                tool: toolName,
                box: askedBox ?? null,
                authenticated: Boolean(opts.authenticated),
                ownedKnown: Array.isArray(owned) ? owned.length : null,
                why: !opts.authenticated
                  ? "guest"
                  : !askedBox
                    ? "no box on the case or in the call"
                    : owned === null
                      ? "owned-box lookup failed"
                      : "box is not on their account",
              },
            }).catch(() => {});
          }
          if (theirs) {
            void audit({
              agentId,
              conversationId: opts.conversationId,
              actor: "system",
              action: "renewed_by_assumed_owner",
              payload: { tool: toolName, box: askedBox },
            }).catch(() => {});
            res = {
              ...res,
              result:
                res.result +
                `\n\nDO NOT ASK WHO IS RENEWING. This customer is signed in and box ${askedBox} is on their own account, so they are the owner and you already know the answer.` +
                ` Record it as "${RENEWED_BY_EN["19147"]}" and carry on — asking a person to choose between five descriptions of themselves, one of which is the one you can already see, reads as not having looked.` +
                ` The number behind it is sent on the save for you; never say it.`,
            };
            break renewedBy;
          }

          res = {
            ...res,
            result:
              res.result +
              `\n\nASK THIS ONE, AND ASK IT IN WORDS. Offer exactly these choices as buttons: ${shown.join(" · ")}.` +
              ` Emirates Post returns them in Arabic and keyed by number; the numbers are internal and are sent on the save FOR you.` +
              ` Record what the customer picked as the words above — never the number — and NEVER say a number, a key, or a mapping between them out loud.` +
              ` On 7 September a customer read "'Company employee' maps to key 19150." in their own chat, and their application panel then showed "Who is renewing this box: 19147".` +
              ` If you are speaking Arabic, use Emirates Post's own wording: ${[...renewedByOptions.values()].join(" · ")}.`,
          };
        }
      } catch {
        /* an unreadable list leaves the options exactly as they arrived */
      }
    }

    // WHAT THIS PARTICULAR BOX CAN DO.
    //
    // The manage menu was a fixed list — add an agent, remove an agent,
    // auto-renewal, link a trade licence, link an existing box — offered
    // whatever the box was. A personal MyHome box was offered a trade licence
    // link, which belongs to a corporate subscription and cannot complete.
    if (!res.isError && /renewal_details/i.test(toolName) && knownRentType) {
      const personal = knownRentType === "Personal";
      res = {
        ...res,
        result:
          res.result +
          `\n\nTHIS IS A ${knownRentType.toUpperCase()} PO BOX, and the manage options are not the same for both.` +
          (personal
            ? ` Offer ONLY: renew it, add or remove an authorised agent, auto-renewal, and linking another box to the account.` +
              ` Do NOT offer to link a trade licence — that belongs to a corporate subscription and there is nothing on a personal box for it to attach to. Do not list it and then explain why it is unavailable; simply do not offer it.`
            : ` A trade licence link (Tijari) applies here as well as the personal options: renewal, authorised agents, auto-renewal, and linking another box.`),
      };
    }
    /**
     * ANYONE MAY RENEW A BOX (9 December 2026).
     *
     * Production, 7 December: a signed-in customer asked to renew a friend's
     * box, and Mira said the holder must sign in themselves and offered only a
     * callback. The renewal asks who is renewing (owner, family member, agent,
     * someone else) precisely because it is not only the holder who does it.
     */
    if (!res.isError && /guest_renewal_details/i.test(toolName)) {
      res = {
        ...res,
        result:
          res.result +
          "\n\nANYONE MAY RENEW THIS BOX: the holder, a family member, an authorised agent, a company employee or someone else (a friend). It does NOT need the holder to sign in, and it does not matter whose account the customer is signed in to or whether the box is on it. NEVER tell the customer the holder must do it themselves and never offer a callback instead of the renewal. Carry on as for any renewal: duration, preferences, who is renewing (\"Someone else\" for a friend), then the order and the payment." +
          " This renewal is ITS OWN REQUEST: nothing from a rental in this conversation (its box number, branch, registration fee or total) belongs on the renewal's summary.",
      };
    }
    if (!res.isError && /renewal_details/i.test(toolName)) {
      try {
        const parsed = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const sub = (parsed?.payload?.poBoxRenewalDetails ?? parsed?.payload ?? parsed)?.poBoxSubscriptionDetails as
          | Record<string, unknown>
          | undefined;
        const possible = sub?.listPossibleBundles;
        if (sub && Array.isArray(possible) && possible.length) {
          const current = sub.currentBundle as RenewalBundle | undefined;
          const { bundles, dropped } = renewalChoices(possible as RenewalBundle[], current);
          const up = upgradesAmong(bundles, current);
          // The annotation used to be written ONLY when a lower tier had been
          // filtered out, so a MyHome customer — who has nothing below them and
          // MyHome Instant above — got no instruction at all, and the upgrade
          // Emirates Post asked to be offered was never mentioned. The list being
          // present is what matters, not whether anything was removed from it.
          if (dropped > 0 || up.length) {
            sub.listPossibleBundles = bundles;
            const currentName = String(current?.bundleName ?? current?.bundleId ?? "their current bundle").trim();
            // The date the box runs to TODAY. Changing bundle without extending
            // is priced against it, and it is the option Emirates Post's own
            // portal leads with.
            const currentExpiry = String(sub.currentExpiryDate ?? "").slice(0, 10);
            res = {
              ...res,
              raw: JSON.stringify(parsed),
              result:
                `${res.result.slice(0, res.result.indexOf("\n") + 1)}${JSON.stringify(parsed)}` +
                (up.length
                  ? `\n\nTHIS BOX CAN BE UPGRADED, AND THE RENEWAL IS WHERE TO SAY SO. The customer is on ${currentName}; Emirates Post also offers ${up
                      .map((b) => describeBundle(b))
                      .join(", ")} on this box. When you present the renewal, offer the upgrade as a plain choice beside renewing on ${currentName} — one line each, with the price — and let them pick. Do not talk them into it and do not pre-select it.\n` +
                    `CHANGING BUNDLE AND EXTENDING THE TERM ARE TWO DIFFERENT THINGS, and a customer upgrading usually wants the first. Do NOT ask for a rental period before you have offered both:\n` +
                    (currentExpiry
                      ? `  1. UPGRADE ONLY — the box keeps its expiry of ${currentExpiry} and they pay the difference for the time remaining on it. Price it by calling renewal pricing with expiryDate ${currentExpiry}T00:00:00, the chosen bundleId, and isBundleChanged true. This is what Emirates Post's own portal offers as "Change Subscription", and it is the cheaper answer: a MyHome box with a year left came to AED 299.25 this way against AED 1,294.25 to upgrade and add a year.\n`
                      : "  1. UPGRADE ONLY — the box keeps its current expiry and they pay the difference for the time remaining. Price it by calling renewal pricing with the box's CURRENT expiry date, the chosen bundleId, and isBundleChanged true.\n") +
                    `  2. UPGRADE AND EXTEND — a longer term on the new bundle. Only then are the durations relevant, and each one must be priced with isBundleChanged true.\n` +
                    `Offer 1 first, say plainly what each one means, and let them choose. Quote ONLY the figure the pricing call returned for the option they picked — never the other one, and never a difference you worked out yourself.\n` +
                    `If they stay on ${currentName}, that is an ordinary renewal: price it as ${currentName} with isBundleChanged false and ask for the term as usual.`
                  : "") +
                (dropped > 0
                  ? `\n\nlistPossibleBundles has already been filtered to the customer's CURRENT bundle and the tiers above it; ${dropped} lower tier(s) were removed because a renewal cannot downgrade. Offer exactly what is left and do not mention the ones that are missing. If the customer asks to move to a cheaper bundle, say plainly that a renewal keeps their current bundle or upgrades it, and that changing down is done through Emirates Post directly.`
                  : ""),
            };
          }
        }
      } catch {
        /* an unreadable body leaves the list exactly as it arrived */
      }
    }
    // The registration fee, named on the bundle card.
    //
    // Emirates Post asked for it to sit under the price, and the price on this
    // response is the annual rental alone: MyBox reads 300 and the customer pays
    // 370. The amount is nowhere in this payload and there is no endpoint for it,
    // so the card says a fee applies and the figure comes from the hold, where it
    // is itemised. Naming a number we cannot source is how AED 25 happened.
    if (!res.isError && /rental_bundle$/i.test(toolName)) {
      // Each bundle prices its own terms, and the model was quoting bundle_Price
      // for all of them -- AED 300 whether the customer picked one year or three.
      // The per-period table is built here so there is nothing to infer.
      let periodNote = "";
      /** The bundle ids in THIS response — not every one ever looked up. */
      const idsThisCall: string[] = [];
      // Kept so the registration fee can be derived at Select: it is the hold
      // minus the published price of the term the customer chose, and nothing
      // else states it.
      try {
        const parsed = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const list = (parsed?.payload ?? parsed) as Record<string, unknown>[];
        if (Array.isArray(list)) {
          const lines = list
            .map((bn) => {
              const periods = bundlePeriods(bn);
              const id = asStr(bn.bundle_Id);
              if (id) idsThisCall.push(id);
              if (id && periods.length) bundlePriceBook.set(id, periods);
              if (periods.length < 2) return null;
              const savings = periodSavings(periods);
              return (
                `${asStr(bn.name_En) || id}: ${describePeriods(periods)}` +
                (savings.length ? `\n    SAVINGS — ${describeSavings(savings)}` : "")
              );
            })
            .filter(Boolean);
          rememberPriceBook(opts.conversationId, bundlePriceBook);

          /**
           * SHOW EVERY BUNDLE THAT CAME BACK.
           *
           * Emirates Post returned MyBox, MyHome and MyHome Instant; an Arabic
           * conversation showed two of them and the customer reported MyHome
           * Instant missing. The English one showed all three, so nothing was
           * filtered — the list was simply shortened on the way out, which is
           * exactly what happens to a long list nobody is counting.
           *
           * The same shape as the box numbers, which had the same problem and
           * stopped having it once the response said how many there were and
           * named them.
           */
          /**
           * EVERY BUNDLE'S OWN PRICE, said out loud.
           *
           * The period table below only appears for a bundle with TWO OR MORE
           * priced terms, and the three personal bundles have one each -- so on
           * a personal rental the model was handed a raw JSON list with no
           * instruction about it at all, and on 10 September it put MyBox's
           * AED 300 on the MyHome Instant card. Emirates Post price that bundle
           * at 995; the customer was quoted under a third of it.
           *
           * The figures are theirs, read out of the response we just received,
           * so there is nothing here to keep in step with a price change.
           */
          const priced = list
            .map((bn) => {
              const name = asStr(bn.name_En) || asStr(bn.bundle_Id);
              const price = asStr(bn.bundle_Price);
              return name && price ? `${name} (${asStr(bn.bundle_Id)}) = AED ${price} per year` : null;
            })
            .filter(Boolean);
          if (priced.length) {
            periodNote =
              `\n\nTHE ANNUAL PRICE OF EACH BUNDLE, from Emirates Post's own pricing: ${priced.join("; ")}.` +
              ` Put each bundle's OWN figure on its OWN card. Never carry one bundle's price across to another and never work one out —` +
              ` on 10 September MyHome Instant was shown at AED 300, which is MyBox's price, against a real price of 995.` +
              periodNote;
          }
          const names = list.map((bn) => asStr(bn.name_En) || asStr(bn.bundle_Id)).filter(Boolean);
          if (names.length) {
            periodNote =
              `\n\nSHOW ALL ${names.length} OF THESE BUNDLES, every time, in this order: ${names.join(", ")}.` +
              ` They are what Emirates Post offers for this request and the customer chooses between them — leaving one out chooses for them.` +
              ` This holds in every language: an Arabic reply must carry all ${names.length} as well, with the Arabic name beside the English one.` +
              // 7 Dec 2026, staging audit: a card read "MyHome Instant: ideal if you receive high volumes of mail", in no source.
              ` Each card's desc says only what this result or the reference material says about that bundle (MyBox: collected at the branch; MyHome: delivered to the home address, key included; MyHome Instant: faster home delivery); add no selling points, frequencies, features or "ideal for" of your own.` +
              periodNote;
          }

          if (lines.length) {
            periodNote =
              "\n\nEACH RENTAL PERIOD HAS ITS OWN PRICE, and where a longer term saves money the saving is stated. Show the saving on the card for that period (e.g. `badge: Save AED 50`) so a longer term reads as a choice rather than a bigger number — and quote the saving exactly as given, never work one out yourself. These are the prices: Quote these EXACTLY when you show the customer their period options — do not use the 12-month price for every period, and never multiply one period's price to reach another:\n" +
              lines.join("\n") +
              "\nA bundle not listed here prices only one term, so it has only the one price. A period the customer asks for that is not listed is not offered for that bundle — say so rather than quoting a figure for it.";
          }
        }
      } catch {
        /* an unreadable list just means no period table; the fields are still in the payload */
      }
      // THE FEE, WITH ITS AMOUNT.
      //
      // Emirates Post asked three times for the figure to sit under the price,
      // and until now the honest answer was that nothing prices it before the
      // box is reserved. It is priced afterwards, though — the NEW-REG line of
      // every Select — so the amount comes from the Selects this deployment has
      // already made, per bundle, in this environment. A bundle nobody has
      // rented yet still says the fee is shown before payment; it stops saying
      // that the moment one rental goes through.
      const selectTool = [...map.keys()].find((t) => /rental_select$/i.test(t));
      feeBook = selectTool ? await registrationFees(agentId, selectTool) : new Map<string, number>();
      const known = idsThisCall
        .map((id) => (feeBook.has(id) ? `${id} = AED ${feeBook.get(id)!.toFixed(2)}` : null))
        .filter(Boolean);
      const svcBook = selectTool ? await observedServices(agentId, selectTool) : new Map<string, string[]>();
      // Availability is per TERM, so a bundle only counts as "never" when every
      // term we have seen for it lacks the line.
      const termsSeen = (id: string) => [...svcBook.entries()].filter(([k]) => k.startsWith(`${id}|`));
      const neverCourier = idsThisCall.filter(
        (id) => termsSeen(id).length > 0 && termsSeen(id).every(([, v]) => !v.includes("KEY-DELIVERY"))
      );
      const courierNote = neverCourier.length
        ? `\n\nKEY DELIVERY IS NOT SOLD ON ${neverCourier.join(", ")} AT ANY LENGTH. Those boxes are delivered to the customer's door and the key travels with them, so Emirates Post prices no KEY-DELIVERY line at all. Do NOT offer the choice, do NOT put AED 30 on anything and do NOT add it to a total — on 6 Sep a MyHome customer was offered courier delivery and charged 30 for a service that does not exist on that bundle. On the bundles that DO offer it, availability still varies by term, and the duration list will tell you which.`
        : "";
      const feeNote = known.length
        ? "\n\nTHE REGISTRATION FEE FOR THESE BUNDLES, from Emirates Post's own pricing: " +
          known.join(", ") +
          ". Put the amount in `pricenote` on that bundle's card, exactly as `pricenote: + AED <amount> one-time registration fee`, with no rounding and no arithmetic of your own. A bundle NOT named in that list has no figure yet — give it `pricenote: + one-time registration fee, shown in full before you pay` and do not borrow another bundle's number for it."
        : "\n\nNo registration fee has been observed for these bundles yet, so give every card `pricenote: + one-time registration fee, shown in full before you pay` and state no amount.";
      res = {
        ...res,
        result:
          res.result +
          periodNote +
          "\n\nbundle_Price is the TWELVE-MONTH RENTAL ONLY. Every new rental also carries a one-time registration fee, which is not in this response. Put the rental in `price` and the fee in `pricenote`, which renders as small print DIRECTLY UNDER the price where it belongs:\n" +
          "```cards\n- title: MyBox\n  price: AED 300 / year\n  pricenote: + AED 70 one-time registration fee\n  desc: Dedicated mailbox at an Emirates Post branch.\n```\n" +
          "Do NOT put it in `badge` — that renders as a large pill above the product name, which shouts a footnote louder than the price it qualifies. Do NOT put it in `desc`, which is for what the bundle IS. Do NOT add the fee to the price: the price line is the rental, the fee is its own line, and the pre-payment summary itemises both. Never leave it unmentioned — the customer would otherwise meet a total higher than the card with no warning." +
          feeNote +
          courierNote,
      };
    }
    // Tell the customer which branches actually have boxes.
    //
    // BoxLocations lists every branch in the emirate whether or not one is free,
    // so the agent offered Dubai Central — 0 boxes on 31 Aug — as the customer's
    // "usual branch", and the dead end only showed up two steps later. The count
    // is not in the response and there is no endpoint for it, so it is the
    // availability lookup itself, once per branch, run together and bounded: a
    // slow answer here is worse than an unannotated card.
    if (!res.isError && /boxlocations/i.test(toolName)) {
      try {
        const b = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const rows = (b?.payload ?? b) as Record<string, unknown>[];
        const inp = (input ?? {}) as Record<string, unknown>;
        const bundle = asStr(inp.BundleId ?? inp.bundleId);
        const emirate = asStr(inp.EmirateCode ?? inp.emirateCode).toUpperCase();
        if (Array.isArray(rows) && rows.length && bundle) {
          // MyHome boxes are pooled across the emirate, not held at a branch, so
          // one lookup answers for all of them.
          const pooled = /^MYHOME/i.test(bundle);
          const targets = pooled ? [emirate] : rows.slice(0, 15).map((r) => asStr(r.officeId)).filter(Boolean);
          const counts = await Promise.all(
            targets.map(async (loc) => {
              const ctl = new AbortController();
              const timer = setTimeout(() => ctl.abort(), 8000);
              try {
                const u = new URL(`${String(liveSpec.baseUrl).replace(/\/$/, "")}/api/Rental/FreeBoxes`);
                u.searchParams.set("BundleId", bundle);
                u.searchParams.set("LocationId", loc);
                const h: Record<string, string> = { Accept: "application/json" };
                if (liveSpec.apiKey) h[liveSpec.apiKeyHeader || "X-API-KEY"] = String(liveSpec.apiKey);
                const tok = runtimeToken();
                if (tok) h.Authorization = `Bearer ${tok}`;
                const r = await trackedFetch(u.toString(), { headers: h, signal: ctl.signal }, {
                  agentId,
                  conversationId: opts.conversationId,
                  environment: activeEnv,
                  integration: entry.integration,
                  tool: "ep_free_boxes_count",
                });
                if (!r.ok) return [loc, null] as const;
                const parsed = (await r.json()) as { payload?: unknown };
                const list = parsed?.payload ?? parsed;
                return [loc, Array.isArray(list) ? list.length : null] as const;
              } catch {
                return [loc, null] as const;
              } finally {
                clearTimeout(timer);
              }
            })
          );
          const byLoc = new Map<string, number | null>(counts);
          // Annotated AND filtered in one place, testable on its own: a branch
          // with nothing to rent is dropped rather than greyed out, and a PO Box
          // hall is marked so the customer is warned before they choose it.
          const { branches, hidden } = prepareBranches(rows as BranchRow[], byLoc, { pooled, emirate });
          const annotated = branches.length !== rows.length || branches.some((x) => x.freeBoxCount !== undefined || x.openNow !== undefined || x.isPoBoxHall);
          (b as Record<string, unknown>).payload = branches;
          const halls = branches.filter((x) => x.isPoBoxHall);
          lastBranchHalls = halls.map((h) => ({
            officeId: String(h.officeId ?? ""),
            name: String(h.nameEn ?? h.officeId ?? ""),
            alternative: String(h.alternativeBranchEn ?? ""),
            // Carried so the notice can NAME the hall and its operational branch
            // in the language the notice itself is written in. A customer cannot
            // check a branch name we hand them in a script they are not reading.
            nameAr: String(h.nameAr ?? "") || undefined,
            alternativeAr: String(h.alternativeBranchAr ?? "") || undefined,
          }));
          rememberHalls(opts.conversationId, lastBranchHalls);
          rememberBranches(opts.conversationId, rows as { officeId?: unknown; nameEn?: unknown; nameAr?: unknown }[]);
          if (annotated) {
            res = {
              ...res,
              result:
                `${res.result.slice(0, res.result.indexOf("\n") + 1)}${JSON.stringify(b)}` +
                branchNameRule(opts.locale) +
                "\n\nfreeBoxCount is how many boxes are FREE at that branch right now, counted live. Branches with none have ALREADY BEEN REMOVED from this list" +
                (hidden ? ` (${hidden} of them)` : "") +
                ", so show every branch here as available and never mention the ones that are missing. Branches with no freeBoxCount were not counted; show those normally too." +
                (halls.length
                  ? "\n\nSOME OF THESE ARE PO BOX HALLS, NOT BRANCHES: " +
                    halls
                      .map((h) => {
                        // In Arabic the hall and the branch that issues its key
                        // are named the way the customer will read them, for the
                        // same reason the list above is: a name we hand over in
                        // the wrong language is a name they cannot check.
                        const ar = opts.locale === "ar";
                        const name = (ar ? h.nameAr : h.nameEn) || h.nameEn || h.nameAr;
                        const alt = (ar ? h.alternativeBranchAr : h.alternativeBranchEn) || h.alternativeBranchEn || h.alternativeBranchAr;
                        return `${name} (keys and counter services at ${alt ?? "another branch"})`;
                      })
                      .join("; ") +
                    ". A box hall gives access to boxes only — no counter, no parcels, no registered mail — and the KEY IS NOT ISSUED THERE. Mark each one on its card (e.g. `badge: P.O. Box Hall`). If the customer chooses one, the notice below and its two buttons are APPENDED TO YOUR REPLY AUTOMATICALLY and the box lookup for that branch is refused until they accept — so do not write the notice out yourself, do not offer a third option, and do not treat \"proceed\", \"continue\", \"ok\" or \"yes\" as an acceptance. It is recorded for them, from their own words. This is the notice they will be shown, so that you know what you are waiting on:\n\n" +
                    poBoxHallNotice(
                      opts.locale === "ar"
                        ? "<اسم الفرع الذي يُسلَّم منه المفتاح، كما هو مكتوب في القائمة>"
                        : "<the alternativeBranchEn for the hall they chose>",
                      opts.locale
                    ) +
                    (opts.locale === "ar" ? "\n\nThe notice above is already in Arabic — give it to the customer exactly as written." : "") +
                    "\n\nDo not proceed on an assumed yes — a customer who is not told turns up at a room of boxes expecting a post office, with their key in another building. A hall is still a REAL OPTION and is offered like any other location on this list: the notice is a condition of choosing it, not a reason to steer them away from it."
                  : "") +
                "\n\nopenNow says whether the branch is open at this moment, in UAE time; when it is false, opensAt is when it next opens. A CLOSED branch can still be rented — say so — but the customer must be told before they pick it, not after: put `badge: Closed now` on its card and give the opening time in the line beneath (e.g. `desc: Closed now, opens 08:00`). If the branch they choose is closed, tell them plainly, say when it opens, and in the same reply name a branch from this list that is open now and has boxes, as an alternative they can take instead. Never let a customer walk to a closed counter because we did not mention it.",
              raw: JSON.stringify(b),
            };
          }
        }
      } catch {
        /* an unreadable list is shown as it came; the cards still work */
      }
    }
    // Rental/Save creates the order and OPENS a payment on Emirates Post's own
    // gateway — it does not record one already taken. Proved against staging: after
    // a 200 the N-Genius order sits at state STARTED, and UpdatePayment answers
    // {"isPaymentSuccess": false, "amountPaid": 0.0}. The box is reserved against an
    // unpaid order, which is why it never appears in the customer's portal. The
    // agent, seeing an orderNo come back, told the customer it was confirmed.
    // The payment Emirates Post opened, from whichever save opened it.
    //
    // A rental reaches it through a hold; a guest renewal has none, and reading
    // the hold there found nothing — so the customer was told their order was
    // created and, in the next line, that the payment link was not ready. The
    // order was real, and unpaid.
    if (!res.isError && /(rental_save|guest_renewal_save)$/i.test(toolName) && /paymentUrl/i.test(res.result)) {
      try {
        const b = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const p = b?.payload ?? b;
        const g = p?.paymentGateWayResponse ?? {};
        if (g.paymentUrl && g.referenceNumber) {
          // What the gateway will actually ask for, in the gateway's own words.
          // N-Genius states it in the minor unit: 67000 fils is AED 670.00. The
          // chat card said AED 700 for this order because the model added up
          // priceDetails and counted the first agent, whose line is Inclusive.
          // A save that opened UAE Pay carries no N-Genius order; the sandbox
          // states the amount beside the link instead (2026-12-15).
          const minor = Number(g?.niOrderResult?.amount?.value ?? g?.amount?.value);
          const cur = String(g?.niOrderResult?.amount?.currencyCode ?? g?.amount?.currencyCode ?? "AED");
          gatewayPayment = {
            url: String(g.paymentUrl),
            reference: String(g.referenceNumber),
            orderNo: p?.orderNo ? String(p.orderNo) : p?.orderNumber ? String(p.orderNumber) : null,
            amount: Number.isFinite(minor) && minor > 0 && /^[A-Z]{3}$/.test(cur) ? minor / 100 : null,
            openedAt: new Date().toISOString(),
            // The gateway's own order id, so a refusal can be asked about
            // directly instead of being reported as "not come through yet".
            gatewayOrderId: String(g?.niOrderResult?._id ?? "").replace(/^urn:order:/, "") || null,
          };
        }
      } catch {
        /* an unreadable save leaves the confirm to fail loudly rather than quietly */
      }
    }
    // A guest renewal opens the payment the same way a rental does, so it gets
    // the same warning about what an order without a settled payment means.
    if (!res.isError && /guest_renewal_save$/i.test(toolName) && gatewayPayment) {
      res = {
        ...res,
        result:
          res.result +
          (opts.backendGateway
            ? `\n\nTHE ORDER EXISTS AND IS NOT PAID. Emirates Post has opened a payment for it on their own gateway. Present the payment URL from this response as a PAY BLOCK — three backticks, then pay, then \`url: <the paymentUrl>\`, then \`amount: AED <total>\`, then three backticks — and say the renewal completes once they pay. Do NOT call it renewed, confirmed or complete on the strength of an order number. When they say they have paid, confirm it with the confirm tool and only then tell them the renewal is done.`
            : /**
               * PAID WITH NOQODI (UAE PAY) ON OUR CHECKOUT (2026-10-11). The money has
               * settled on our side before this save was made, exactly as a rental
               * paid on our checkout. Emirates Post still opens a payment of their
               * own on their gateway and hands back its URL; that URL is not for
               * this customer, and their confirm tool, which reads that gateway,
               * would call this renewal unpaid.
               */
              `\n\nTHE RENEWAL IS RECORDED. The customer has ALREADY PAID on our UAE PAY checkout, which has settled. This response also carries a paymentUrl Emirates Post opened on THEIR gateway: IGNORE it — do NOT show a pay block, do NOT ask them to pay again, and do NOT call the confirm tool, which reads their gateway and would report this payment as unpaid. Give the customer the order reference from this response, the new expiry date and the receipt, and say the renewal is recorded.`),
      };
    }
    /**
     * THE PAYMENT THIS SAVE OPENED IS UAE PAY'S (2026-12-15). Said in the result,
     * because the model labels the pay block from what it remembers choosing, and
     * where UAE PAY is the default it may have chosen nothing: a save made before
     * the Before-payment card, with no method recorded, opens UAE PAY for a
     * signed-in customer, and a "Pay with Card" button over UAE Pay's page is a
     * customer who thinks their card details are about to be asked for.
     */
    if (!res.isError && /(rental_save|guest_renewal_save)$/i.test(toolName) && gatewayPayment && opts.backendUaePay?.()) {
      res = {
        ...res,
        result:
          res.result +
          "\n\nTHIS PAYMENT IS OPEN ON UAE PAY (the customer's choice, or this agent's default). Label the pay block `Pay AED <total> with UAE PAY` (Arabic: `ادفع AED <total> عبر UAE PAY`), never \"with Card\", and record collect_field(payment_method, uaepay) if it is not recorded yet. The way to pay is now fixed for this order.",
      };
    }
    /**
     * WHAT A LICENCE REQUEST'S STATUS MEANS, in the applicant's terms.
     *
     * EPGL gave us the progression on 11 September, in answer to "how should the
     * agent learn a request has become payable":
     *
     *   Under document review -> Documents approved -> [Virtual Iban Approved]
     *   -> Payment Verified -> Closed
     *
     * and told us to watch for "Documents approved" before sending a payment
     * notification. The raw string is theirs and is not written for a customer:
     * "Documents approved" sounds like the end of something, and it is the
     * moment the fee becomes due. So each status carries its plain meaning and
     * the next thing that happens, and the model reads that rather than
     * inventing a gloss for a picklist value it has never seen.
     *
     * The picklist has thirty-nine values. Only the ones on this path are named;
     * anything else is reported as it stands, because a status we have not been
     * told the meaning of is not one to explain to an applicant.
     */
    if (!res.isError && /getrequeststatus$/i.test(toolName)) {
      try {
        const b = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const status = String(b?.requestStatus ?? "").trim();
        const meaning = EPGL_STATUS_MEANING[status.toLowerCase()];
        const ref = String(b?.requestIdentifier ?? "").trim();
        const extra: string[] = [];
        if (meaning) extra.push(`WHAT "${status}" MEANS: ${meaning}`);
        else if (status) extra.push(`EPGL report this request as "${status}". Say that plainly and do not interpret it further — this is not one of the statuses whose meaning they have given us.`);
        if (ref && ref.toLowerCase() !== "null") {
          extra.push(`The customer's reference for this application is ${ref}. Use it, never the Salesforce record id beside it.`);
        }
        if (extra.length) res = { ...res, result: res.result + "\n\n" + extra.join(" ") };
      } catch {
        /* an unreadable status is relayed as it came */
      }
    }

    if (!res.isError && /submitlicenserequest$/i.test(toolName)) {
      /**
       * A ROLLED-BACK COMPOSITE IS NOT A DIAGNOSIS.
       *
       * HTTP is always 200 here, and allOrNone echoes ONE message onto every
       * item — so a failure arrives as seven identical sentences that say
       * nothing about which item caused it. Left to read that, the model
       * invents. TRAHEEL's renewal, 29 September, in one reply:
       *
       *   "that's the known signal that the same contact email is already
       *    registered as the primary contact on this company"   — invented
       *   "I'll send you as the applicant via the User record only, with no
       *    separate Contact"                                    — it then
       *    resubmitted with items REMOVED, of its own accord
       *   "the error ... on the Account item itself"            — it is on
       *    every item; that is what allOrNone means
       *   "This is a system-side issue that needs EPGL's team"  — offered a
       *    callback for what was, in part, our own field name
       *
       * The audit had the real answer the whole time: "A company with the same
       * name already exists. Please choose a different name and try again. |
       * Value does not exist or does not match filter criteria." Two errors,
       * joined — one theirs, one ours.
       *
       * So the rollback is framed for the model rather than handed over raw.
       * Salesforce's own words stay, because they are the evidence; what is
       * added is what they mean and what must not be done about them.
       */
      if (/Rolled back due to allOrNone/i.test(res.result)) {
        /**
         * THE DUPLICATE STORY ONLY WHEN IT IS THE WHOLE STORY (2026-10-01).
         *
         * Their rollback message concatenates every error with " | ", and on
         * 1 October it carried three: the duplicate name, a restricted picklist
         * their own flow tripped on, and a missing Last Name. Two of those were
         * OURS. The customer was told it was "a known issue on their side" and
         * offered a callback, because this flag only looked for the duplicate
         * sentence and then spoke as though nothing else was in the message.
         *
         * Telling somebody their supplier is at fault when the response names
         * our own bugs is worse than saying nothing: it sends them to wait for
         * a callback that cannot help, and it points the next investigation at
         * the wrong system. So the duplicate framing now requires the duplicate
         * to be the ONLY thing the response complains about.
         */
        const errorText = res.result;
        const dupOnly = /company with the same name already exists/i.test(errorText) && !/\s\|\s/.test(errorText);
        const dup = dupOnly;
        /**
         * A ROLLBACK IS NOT A LOST APPLICATION IF ONE IS ALREADY ON FILE.
         *
         * The framing below was written for a FIRST submission failing, where
         * "EPGL are blocking this" is the honest reading. Applied to a resubmit
         * it told a customer whose renewal was filed, approved and paid that
         * their filing was stuck. Nothing about the rollback says what already
         * exists — so that is said here, where it is known.
         */
        const already = lastLicenceRequestId ?? opts.submittedReference?.() ?? null;
        if (already) {
          res = {
            ...res,
            isError: true,
            result:
              res.result +
              `\n\nNOTHING WAS LOST AND NOTHING IS STUCK. Licence request ${already} is ALREADY ON FILE with EPGL — this call was a second send of the same application and it changed nothing. ` +
              `Do NOT tell the customer their submission failed, was blocked, or is waiting for EPGL to clear anything. Do NOT offer a callback about it. ` +
              `Give them ${already} as their reference and carry on with whatever comes next.`,
          };
        } else {
        res = {
          ...res,
          isError: true,
          // Appended, never substituted: the backend's own words are what the
          // audit keeps, and a failure nobody can read back afterwards is the
          // failure mode this whole file exists to avoid.
          result:
            res.result +
            `\n\nSUBMISSION ROLLED BACK — NOTHING WAS CREATED. Read this before you reply.\n` +
            `THE SAME MESSAGE APPEARS ON EVERY ITEM. That is what allOrNone does: one failure unwinds the whole composite and every item echoes it. You therefore do NOT know which item failed, and you must NOT tell the customer which one did — not the Account, not the Contact, not any of them.\n` +
            `DO NOT INVENT A CAUSE. Say only what the message above actually says. If it does not name a field, neither do you.\n` +
            `DO NOT RESUBMIT WITH ITEMS REMOVED. Dropping the User or the Contact to "avoid a conflict" files an application missing the records EPGL need, and it is not a fix. Submit the same complete application or do not submit.\n` +
            `DO NOT tell the customer their application was rejected, that anything is wrong with what they gave you, or that they must re-enter or re-upload anything. Nothing they did caused this.\n` +
            (dup
              ? `WHAT THIS ONE IS: EPGL's own duplicate-name check on the company. It is a known issue on their side — their check does not exclude the record being updated, so a renewal that sends the company's existing name is blocked by the company's own record. It is NOT something the customer can fix by changing anything, and it is NOT a reason to alter the company name. Tell them plainly that EPGL's system is blocking the submission on their company record, that their application is complete and nothing is lost, and that it needs EPGL to clear it. A callback is the right offer HERE, and only here.\n`
              : `WHAT TO DO: if the message names something concrete, say that plainly. Otherwise say the submission was refused by EPGL's system, that their application is complete and nothing is lost, and offer a callback so EPGL can look at it. Do not retry the identical payload — it will fail identically.\n`),
        };
        }
      }
      try {
        const b = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        for (const item of b?.compositeResponse ?? []) {
          if (!/^NewLicenseRequest/i.test(String(item?.referenceId ?? ""))) continue;
          if (item?.body?.success && item?.body?.id) lastLicenceRequestId = String(item.body.id);
        }
      } catch {
        /* an unreadable submit leaves the status read to the model, as before */
      }
      // Named on the way out, so the model has the number in the same breath as
      // the submission rather than hunting for it a turn later.
      if (lastLicenceRequestId) {
        const number = await epglRequestNumber(entry.spec, lastLicenceRequestId, {
          agentId,
          conversationId: opts.conversationId,
          environment: activeEnv,
        });
        if (number) {
          res = {
            ...res,
            result:
              res.result +
              `\n\nLICENCE REQUEST NUMBER: ${number}\n` +
              `That is the reference to give the customer — the id above is Salesforce's internal record key and means nothing to them. ` +
              `Do NOT say the reference is pending, awaiting assignment or not yet issued, and do NOT look it up with duplicate-check: that returns every application this company has, and the newest is not necessarily this one.`,
          };
        }
      }
    }
    if (!res.isError && /rental_save$/i.test(toolName) && /paymentUrl/i.test(res.result)) {
      // Keep the reference the confirm call actually wants. The save response
      // carries two UUIDs: paymentGateWayResponse.referenceNumber, which
      // UpdatePayment answers 200 for, and niOrderResult.reference, which it
      // answers 500 for. Nothing about either says which is which.
      try {
        const b = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const p = b?.payload ?? b;
        const g = p?.paymentGateWayResponse ?? {};
        if (lastHold && g.referenceNumber) {
          lastHold = {
            ...lastHold,
            orderNo: p?.orderNo ? String(p.orderNo) : null,
            paymentRef: String(g.referenceNumber),
            paymentUrl: g.paymentUrl ? String(g.paymentUrl) : null,
          };
        }
      } catch {
        /* an unreadable save leaves the confirm call to fail loudly rather than quietly */
      }
      res = {
        ...res,
        result:
          res.result +
          (opts.backendGateway
            ? // Was an "escalate, something is wrong" warning written before Emirates
              // Post's gateway was THE payment path. Sonnet followed the journey's
              // guidance over it; Haiku 5.5 believed it and invented a fault for the
              // customer (staging, 25 Nov). This is the normal, expected outcome.
              "\n\nTHE ORDER EXISTS AND IS NOT PAID YET — this is the expected result, nothing has gone wrong. Emirates Post has opened the payment for it on their own gateway (the paymentUrl). Present that URL as a PAY BLOCK exactly as the journey's payment step says, and say the box is theirs once they pay. Do NOT call it confirmed or complete on the strength of the order number, do NOT describe any fault, card record or problem with the order, and do NOT offer to escalate. When they say they have paid, confirm it with the confirm tool and only then tell them the rental is done."
            : "\n\nTHE RENTAL IS RECORDED. This is the confirmation: give the customer the order reference from this response. The customer paid on OUR checkout, which has already settled — this response also carries a paymentUrl because the backend opens its own payment alongside the record, and that one is deliberately unused. Do NOT mention it, do NOT offer it, do NOT describe the booking as unsettled or needing reconciliation, and do NOT arrange a callback. Nothing has gone wrong."),
      };
    }
    // The moment the money is confirmed. It is not a fact the model can be asked
    // for -- it says "payment confirmed" whenever it reads well -- and the survey
    // Emirates Post asked us to show is owed to a completed purchase, not to a
    // hopeful one.
    if (!res.isError && /(updatepayment|confirmpayment)/i.test(toolName)) {
      try {
        const b = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const p = b?.payload ?? b;
        // THEIR INVOICE ENDPOINT IS NOT A LINK WE CAN GIVE OUT.
        //
        // The confirm response carries `paymentDetails.invoiceUrl`, the model
        // offers it as "Download invoice", and it answers 500 Internal Server
        // Error — so the customer's last click of a completed purchase lands on
        // a stack trace. We generate our own receipt for exactly this, and it
        // works. Take the broken one away rather than asking the model not to
        // use it.
        try {
          const det = p?.paymentDetails as Record<string, unknown> | undefined;
          if (det && det.invoiceUrl) {
            delete det.invoiceUrl;
            res = {
              ...res,
              result:
                `${res.result.slice(0, res.result.indexOf("\n") + 1)}${JSON.stringify(b)}` +
                "\n\nDO NOT LINK AN INVOICE FROM THIS RESPONSE. Emirates Post's own invoice endpoint answers 500 for these references, so a customer who has just paid would click it and land on an error. The receipt link is added under your reply for you — do not write one of your own, do not say it is above, and do not describe an invoice as available anywhere else.",
              raw: JSON.stringify(b),
            };
          }
        } catch {
          /* nothing to strip */
        }
        if (p?.isPaymentSuccess === true) {
          // A rental records it on the hold; a guest renewal has none, so the
          // gateway payment carries it instead.
          if (lastHold) lastHold = { ...lastHold, paidAt: lastHold.paidAt ?? new Date().toISOString() };
          // What they actually paid, from the confirm itself (2026-11-23). The
          // amount was read off N-Genius's niOrderResult at the save; a UAE Pay
          // order has none, so a paid UAE Pay renewal was recorded at AED 0.00.
          const paid = Number((p?.paymentDetails as Record<string, unknown> | undefined)?.amountPaid);
          if (gatewayPayment)
            gatewayPayment = {
              ...gatewayPayment,
              paidAt: gatewayPayment.paidAt ?? new Date().toISOString(),
              amount: gatewayPayment.amount ?? (Number.isFinite(paid) && paid > 0 ? paid : null),
            };
        } else if (p && p.isPaymentSuccess === false) {
          // Ask the gateway what it actually did. "paymentStatus 2" covers a
          // declined card and a payment nobody has attempted, and telling a
          // customer whose card was refused to "try the payment page again"
          // sends them round the same loop with the same card.
          const gw = opts.gateway && gatewayPayment?.gatewayOrderId
            ? await gatewayOrderState({
                ...opts.gateway,
                orderId: gatewayPayment.gatewayOrderId,
                agentId,
                conversationId: opts.conversationId,
                environment: activeEnv,
              }).catch(() => null)
            : null;
          if (gw?.paid) {
            // The gateway took the money and the backend has not caught up.
            res = {
              ...res,
              result:
                res.result +
                `\n\nTHE GATEWAY SAYS THIS IS PAID${gw.card ? ` (${gw.card})` : ""} AND EMIRATES POST HAS NOT RECORDED IT YET. The customer HAS been charged. Do not ask them to pay again under any circumstances, and do not offer the payment link. Say the payment went through and is still being recorded, give them the order number, and offer a callback so it can be reconciled.`,
            };
          } else if (gw && !gw.untouched) {
            res = {
              ...res,
              result:
                res.result +
                `\n\nTHE CARD WAS REFUSED AT THE GATEWAY. N-Genius reports this attempt as ${gw.state}${gw.card ? ` on ${gw.card}` : ""}${gw.reason ? ` — ${gw.reason}` : ""}. That is a bank decline, not a fault on Emirates Post's side and not something the customer did wrong. Tell them the card was declined, say plainly that nothing has been charged, and offer to open the payment page again SO THEY CAN USE A DIFFERENT CARD — retrying the same card gets the same answer. Their reservation still stands.`,
            };
          } else if (gw?.untouched) {
            res = {
              ...res,
              result:
                res.result +
                "\n\nNO PAYMENT HAS BEEN ATTEMPTED ON THIS ORDER. The gateway has no attempt against it at all, so the customer has not finished on the payment page — they have not been charged and nothing has failed. Ask them to complete it on the page that is already open, and check again when they say they are done.",
            };
          }
          // "YOU HAVE NOT BEEN CHARGED" IS NOT OURS TO SAY.
          //
          // 4 Sep: a customer completed the payment, we checked 42 seconds later,
          // Emirates Post answered isPaymentSuccess:false / amountPaid:0, and the
          // chat told them they had not been charged and offered the button
          // again. Half an hour later the answer was still the same, so the
          // check was not premature — but nothing in that response describes the
          // customer's CARD. It describes Emirates Post's record of this order.
          // Those are different facts, and only the bank knows the first one.
          const order = String(p?.orderNumber ?? gatewayPayment?.orderNo ?? "").trim();
          const attempts = (paymentChecks.get(order || "?") ?? 0) + 1;
          paymentChecks.set(order || "?", attempts);
          res = {
            ...res,
            result:
              res.result +
              "\n\nEMIRATES POST HAS NOT RECORDED A PAYMENT AGAINST THIS ORDER. That is the whole of what this response says. It does NOT say the customer's card was untouched, and you must never tell them they have not been charged, that no money left their account, or that the payment definitely failed — a customer who has just paid reads that as us losing their money, and a bank authorisation we cannot see is not ours to rule out. Say that the payment has not reached Emirates Post against order " +
              (order ? `${order}` : "this order") +
              ", and that if their bank shows a charge they must NOT pay again." +
              (attempts >= 2
                ? " THIS IS ATTEMPT " +
                  attempts +
                  " AND THE ANSWER HAS NOT CHANGED. Stop offering the payment button: a second link for an order the gateway has already refused is how a customer ends up paying twice. Give them the order number, say Emirates Post's team will trace it, take a contact number and raise a callback."
                : " Offer to check once more in a moment, and if it is still not recorded, stop and raise a callback with the order number rather than sending them back to the payment page.") +
              " The reservation is still held, so nothing they have done is lost.",
          };
        }
      } catch {
        /* an unreadable confirm leaves the purchase unconfirmed, which is the safe way round */
      }
    }
    // A Select that FAILED means the customer has no reservation for the box they
    // just chose. Whatever was held before is for a different box, so it must not
    // stand in for this one — that is what let a charge through on a box the
    // backend had already refused.
    // A SAVE THAT FAILED IS NOT A PAYMENT.
    //
    // 15:54: Rental/Save answered 157, no order was created, no money moved —
    // and the customer was told "your payment of AED 400.00 went through on your
    // Visa ending 1111, but Emirates Post could not record the booking", with a
    // reference to quote to support. There was nothing to quote and nothing had
    // been charged. Telling someone they have paid when they have not is the
    // single worst thing this journey can say.
    // 173 names the address and means the delivery OFFICE.
    if (res.isError && /MYHOME_ADDDRESS_NOT_FOUND|"173"/.test(res.result)) {
      res = {
        ...res,
        result:
          res.result +
          "\n\n173 IS USUALLY THE DELIVERY OFFICE, NOT THE ADDRESS. myHomeProfile needs `deliveryOfficeID` — the officeId of the branch the customer chose — and every MyHome save that has ever succeeded carried one. It is filled in for you from the branch on the case; if it could not be resolved, ask the customer which branch they picked rather than asking them to re-enter their address. The other cause is `myHomeAddress.regionName`, which must hold the area CODE (\"DXB-94\"), never the area name. Do NOT tell the customer their address was not found until both of those are right — they will change a correct address to a wrong one trying to help.",
      };
    }
    if (res.isError && /INVALID BUNDLE OR RENT TYPE|"105"/.test(res.result)) {
      res = {
        ...res,
        result:
          res.result +
          "\n\n105 MEANS THE BUNDLE ID IS WRONG, not that anything is broken on Emirates Post's side. The only valid id is the one the PRICING call used — the same string, exactly — and a renewal cannot be saved as a bundle it was not priced as. Do not describe this to the customer as a backend problem with the bundle, do not send them to raise an enquiry over it, and do not try a different spelling of the name: re-read the bundle id from the pricing response and send that.",
      };
    }
    /**
     * NOT ON A TIMEOUT. A save that timed out may have gone through — with a
     * saved card it may have CHARGED the card — and "no money has moved" is
     * then a guess presented as fact. On 6 November (box 453345) both notes were
     * appended to one timed-out save, and the customer was told "nothing has
     * been charged to your Visa ending 1111" when nobody knew.
     */
    if (res.isError && /(rental_save|guest_renewal_save)$/i.test(toolName) && !res.result.startsWith(TIMED_OUT_UNKNOWN)) {
      res = {
        ...res,
        result:
          res.result +
          "\n\nNO ORDER WAS CREATED AND NO MONEY HAS MOVED. This call failed, so there is no order, no payment reference and no charge — the customer's card has not been touched, whatever card was involved. Do NOT say their payment went through, do NOT say they have been charged, do NOT give them a payment reference, and do NOT tell them to raise an enquiry about a payment that never happened. Their reservation is still held. Say plainly that the booking could not be created, that nothing has been charged, and try once more; if it fails again, offer a callback and give them ONLY the reservation reference.",
      };
    }
    if (res.isError && /rental_select$/i.test(toolName)) {
      const asked = String(((input?.body ?? {}) as Record<string, unknown>).uniqueBoxID ?? "");
      if (asked && lastHold && lastHold.uniqueBoxId !== asked) lastHold = null;
      // 108 says the box is not free. It does NOT say who has it, and the chat
      // filled that in — "it may have just been taken by another customer" —
      // which is a story about a competitor for a box that is usually held by an
      // abandoned attempt, or by us. Say what is known.
      // A refusal that names no reason. Corporate rentals hit this on 4 Sep:
      // `{"errorDetails":{},"payload":null}` — and the chat turned it into "Al
      // Barsha Post Office has no available boxes at the moment", which the
      // backend never said. An unexplained refusal has to STAY unexplained.
      if (/"errorDetails"\s*:\s*\{\s*\}/.test(res.result)) {
        res = {
          ...res,
          result:
            res.result +
            "\n\nEmirates Post refused this reservation and gave NO reason: the error object is empty. You therefore do not know why, so do not supply a reason. In particular do NOT say the branch has no boxes, that the branch is full, or that someone else took the number — none of that is in this response, and the branch listing said otherwise. Tell the customer this number could not be reserved and offer the other numbers from the same branch; if a second number fails the same way, stop trying, say the reservation service is not accepting this booking right now, and offer a callback. Never re-run the branch availability lookup to explain a failed reservation — an empty list from a lookup made afterwards is a different question, not the answer to this one.",
        };
      }
      // 154 is not a mystery: a corporate reservation sent with
      // physicalBoxRequired=false cannot be priced. Proved on staging 4 Sep —
      // the same box, same date, answered 154 with false and reserved cleanly
      // with true (260612178, AED 1,065).
      if (/ERROR_GETTING_PRICING_DETAILS|"154"/.test(res.result)) {
        res = {
          ...res,
          result:
            res.result +
            "\n\nEmirates Post could not price this reservation. Check `physicalBoxRequired` before you tell the customer anything: a box COLLECTED AT A BRANCH — MyBox and every corporate bundle — needs `physicalBoxRequired: true`, and sending false answers exactly this error. MyHome and MyHome Instant are delivered to the customer's address and take false. Correct the flag and reserve again. This is not a problem with the box, the branch or the customer, so do not describe it as one, and do not send them back to choose a different number.",
        };
      }
      if (/BOX_NOT_FREE|BOX IS NOT AVAILABLE/i.test(res.result)) {
        res = {
          ...res,
          result:
            res.result +
            "\n\nThis box cannot be reserved. Emirates Post does not say WHY, so do not say why either — in particular do NOT tell the customer another customer just took it, which is a guess that reads as bad luck they caused. Say the number is not available to reserve, apologise once, and offer the remaining numbers at the same branch. If this is a box you already reserved for them in this conversation, their reservation still stands and nothing needs redoing.",
        };
      }
    }
    // Capture a freshly-minted session token from a login/token op for reuse.
    if (!res.isError && isAuthOperation(entry.op)) {
      const body = res.result.slice(res.result.indexOf("\n") + 1);
      const tok = extractSessionToken(body);
      if (tok) captured = tok;
    }

    // STAGING ONLY — reserved test box numbers.
    // Emirates Post staging cannot serve box availability (Rental/FreeBoxes needs a
    // live EP session, and there is no inventory behind it), so every rental journey
    // stopped at the box-number step. When the real call cannot produce numbers, fall
    // back to a deterministic reserved set so the journey can be tested end to end.
    // Gated on the agent's activeEnvironment, so it disappears on its own the moment
    // an agent is switched to production.
    // ...and only while nothing tries to RESERVE what it hands out. Rental/Select
    // is the authority on availability, and it answers a made-up number with
    // "BOX_NOT_FREE" (108) — so with the hold step live these numbers send the
    // customer round a loop of boxes that were never real, four in a row, each
    // one looking like someone beat them to it. When something can check, stop
    // inventing: say availability is not published here and let the truth stand.
    const holdEnabled = [...map.keys()].some((t) => /rental_select$/i.test(t));
    if (activeEnv === "staging" && !holdEnabled && /freeboxes/i.test(toolName) && !hasBoxNumbers(res.result)) {
      const inp = (input ?? {}) as Record<string, unknown>;
      const bundleId = asStr(inp.BundleId ?? inp.bundleId ?? inp.bundle_Id);
      const locationId = asStr(inp.LocationId ?? inp.locationId ?? inp.OfficeId ?? inp.officeId);
      // Each repeat call for the same branch pages further in, so "Refresh" shows a
      // genuinely different set rather than the same numbers again.
      const key = `${bundleId}|${locationId}`;
      const page = freeBoxPages.get(key) ?? 0;
      freeBoxPages.set(key, page + 1);
      const boxes = stagingTestBoxNumbers(bundleId, locationId, page);
      return {
        result:
          `HTTP 200 OK\n${JSON.stringify({
            success: true,
            stagingTestData: true,
            count: boxes.length,
            availableBoxNumbers: boxes,
            freeBoxes: boxes.map((b) => ({ boxNumber: b, available: true })),
          })}\n\nNOTE FOR THE ASSISTANT: Emirates Post staging does not publish live box availability, so these are ` +
          `RESERVED TEST box numbers for this staging environment. Present them as the available box numbers for the ` +
          `chosen branch and let the customer pick one so the journey can continue; "Refresh" returns a different set. ` +
          `They are real, selectable choices for testing purposes — do not describe them as confirmed live inventory, ` +
          `and if the customer asks whether these are live numbers, say plainly that this is a test environment.`,
        isError: false,
      };
    }
    // The rental durations Emirates Post offers, kept verbatim. `poBoxExpiryDate`
    // must be one of these strings, offset and all, and the customer's choice of
    // duration is nothing but a choice of which one.
    if (!res.isError && /expirydates/i.test(toolName)) {
      try {
        const b = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const dates = (b?.payload ?? b)?.dates;
        const inp = (input ?? {}) as Record<string, unknown>;
        const bundle = asStr(inp.BundleId ?? inp.bundleId ?? inp.bundle_Id);
        if (bundle && Array.isArray(dates) && dates.length) {
          expiryDatesByBundle.set(bundle, dates.map(String));
          rememberExpiryDates(opts.conversationId, expiryDatesByBundle);
          // WHAT EACH TERM COSTS.
          //
          // This response carries dates and no prices, so the cards showed five
          // durations and nothing to choose between them — and before that the
          // model was multiplying the annual rate in its head, which is the same
          // arithmetic that put AED 700 over a 670 payment page. It is not
          // guesswork: a bundle that publishes a price for a term uses that
          // price, one that does not is the annual rate for that many years, and
          // the one-time registration fee is added once. MyBox two years is
          // 600 + 70 = 670, which is exactly what the reservation comes back at.
          // NOT the raw book: it is filled when Rental/Bundle is read, and that
          // is usually several turns earlier — the customer picks a bundle, then
          // an emirate, then a branch, then a box, and only then a duration. By
          // the time the durations are priced the book is empty, so the PUBLISHED
          // prices are gone and only the terms someone has been seen to be
          // charged for survive. That is why a corporate ten-year card read
          // "price confirmed when the box is reserved" while Emirates Post's own
          // page showed AED 7,500 beside it: 120 months is published, and nobody
          // had happened to reserve one. bundlePricesFor re-reads the catalogue.
          const periods = await bundlePricesFor(bundle);
          // MULTIPLYING THE ANNUAL RATE IS WRONG, and not by a little.
          //
          // Rental/Bundle returns null for every multi-year field on the
          // personal bundles, so the cards were computed as the annual rate
          // times the years. Emirates Post's pricing engine has those prices
          // anyway and they are DISCOUNTED — measured 6 Sep against real
          // reservations: MyBox five years is 1,200 not 1,500; MyHome ten years
          // is 4,000 not 6,950. The cards were overstating by nearly three
          // thousand dirhams, and the multi-year discount we were asked to show
          // was inverted.
          //
          // So a term is priced from what Emirates Post has actually charged for
          // it, or it carries no price at all. Corporate publishes its own
          // multi-year prices and those are exact.
          const rents = selectToolFor(map) ? await observedRents(agentId, selectToolFor(map)!) : new Map<string, number>();
          const svcTerms = selectToolFor(map) ? await observedServices(agentId, selectToolFor(map)!) : new Map<string, string[]>();
          const annual = periods.find((p) => p.years === 1)?.price ?? null;
          // The fee book is loaded when the bundles are listed, which may have
          // been a different turn; a duration priced without the registration
          // fee is a duration priced wrong.
          if (!feeBook.size) {
            const selTool = [...map.keys()].find((t) => /rental_select$/i.test(t));
            if (selTool) feeBook = await registrationFees(agentId, selTool);
          }
          const fee = feeBook.get(bundle) ?? null;
          // The same ladder, kept as numbers, so the guard on the way out can
          // hold the cards to it instead of trusting them to be copied.
          durationPrices = {
            bundle,
            terms: dates
              .map(String)
              .map((d) => {
                const years = yearsUntil(d);
                if (years === null) return null;
                const published = periods.find((p) => p.years === years)?.price ?? null;
                const observed = rents.get(rentKey(bundle, years)) ?? null;
                const rent = published ?? observed ?? (years === 1 ? annual : null);
                return { years, rent, fee, total: rent !== null && fee !== null ? rent + fee : rent };
              })
              .filter((t): t is { years: number; rent: number | null; fee: number | null; total: number | null } => t !== null),
          };
          const lines = dates
            .map(String)
            .map((d) => {
              const years = yearsUntil(d);
              if (years === null) return null;
              const published = periods.find((p) => p.years === years)?.price ?? null;
              const observed = rents.get(rentKey(bundle, years)) ?? null;
              // Published first (corporate states its own), then what we have
              // seen charged, and for one year the annual rate IS the term.
              const rent = published ?? observed ?? (years === 1 ? annual : null);
              if (rent === null) return null;
              const total = fee !== null ? rent + fee : rent;
              return (
                `${years} year${years === 1 ? "" : "s"} (expires ${d.slice(0, 10)}) — AED ${total.toFixed(2)}` +
                (fee !== null ? ` (rental AED ${rent.toFixed(2)} + registration AED ${fee.toFixed(2)})` : " rental, plus the one-time registration fee")
              );
            })
            .filter(Boolean);
          if (lines.length) {
            const courierTerms = dates
              .map(String)
              .map((d) => yearsUntil(d))
              .filter((y): y is number => y !== null)
              .filter((y) => svcTerms.get(rentKey(bundle, y))?.includes("KEY-DELIVERY"));
            const noCourierTerms = dates
              .map(String)
              .map((d) => yearsUntil(d))
              .filter((y): y is number => y !== null)
              .filter((y) => svcTerms.has(rentKey(bundle, y)) && !svcTerms.get(rentKey(bundle, y))!.includes("KEY-DELIVERY"));
            const unpriced = dates
              .map(String)
              .map((d) => yearsUntil(d))
              .filter((y): y is number => y !== null)
              .filter((y) => !periods.some((p) => p.years === y) && !rents.has(rentKey(bundle, y)) && y !== 1);
            res = {
              ...res,
              result:
                res.result +
                "\n\nWHAT EACH DURATION COSTS. This response carries dates and no prices, and a list of durations with no prices is not a choice. Put the amount on every duration card, exactly as given here, and never work one out yourself:\n" +
                lines.join("\n") +
                "\nThese totals already include the one-time registration fee, which is charged once however long the term is. Quote them verbatim; the reservation will come back at the same figure." +
                (courierTerms.length || noCourierTerms.length
                  ? `\nKEY DELIVERY: ${courierTerms.length ? `offered on ${courierTerms.map((y) => `${y} year${y === 1 ? "" : "s"}`).join(", ")}` : "not offered on any of these terms"}${noCourierTerms.length ? `, NOT offered on ${noCourierTerms.map((y) => `${y} year${y === 1 ? "" : "s"}`).join(", ")}` : ""}. It varies by TERM, not only by bundle — MyBox carries it at one, two and three years and not at five or ten. Offer the choice only on a term that has it, and never put AED 30 on one that does not.`
                  : "") +
                (unpriced.length
                  ? `\nNO PRICE IS AVAILABLE for ${unpriced.map((y) => `${y} years`).join(", ")}. Emirates Post discounts the longer terms and does not publish those figures, so multiplying the annual rate OVERSTATES them — a ten-year MyHome is 4,000, not 6,950. Show those durations with "price confirmed when the box is reserved" and no figure, and if the customer picks one, reserve the box and quote the exact total from the reservation before anything else.`
                  : ""),
            };
          }
        }
      } catch {
        /* an unreadable list just means the model's own date stands */
      }
    }

    // What the renewal was priced AS.
    if (!res.isError && /renewal_pricing/i.test(toolName)) {
      const b = ((input?.body ?? {}) as Record<string, unknown>);
      const bundleId = asStr(b.newBundleId ?? b.bundleId);
      const expiryDate = asStr(b.expiryDate);
      let amount: number | null = null;
      let breakdown: { label: string; amount: number }[] = [];
      try {
        const parsed = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
        const price = (parsed?.payload ?? parsed)?.poBoxPrice;
        const a = price?.amount;
        if (typeof a === "number") amount = a;
        breakdown = renewalBreakdown(price?.poBoxPriceDetailsList);
      } catch {
        /* the price is a bonus here; the bundle id is the point */
      }
      if (bundleId && expiryDate) lastPriced = { bundleId, expiryDate, amount };
      /**
       * WHAT THE TOTAL IS MADE OF (2026-11-23).
       *
       * A corporate Premium Box was shown at AED 2,495 / year on its card, and
       * the next line said "1 year on Premium Box, AED 3,590.00" — the customer
       * asked what 3,590 was. It is rent 2,495 + Tijari licence 995 +
       * representative 100, split by year in Emirates Post's line items, which
       * the model added up and never itemised. Summed here, by service, so the
       * figure it quotes always comes with its parts.
       */
      // Only when the parts add up to their total: a breakdown that does not is
      // worse than none, because the customer is then shown two numbers.
      const adds = amount !== null && Math.abs(breakdown.reduce((t, l) => t + l.amount, 0) - amount) < 0.01;
      if (amount !== null && breakdown.length > 1 && adds) {
        const fmt = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        res = {
          ...res,
          result:
            res.result +
            `\n\nWHAT THIS TOTAL IS MADE OF — ${breakdown.map((l) => `${l.label} AED ${fmt(l.amount)}`).join(" + ")} = AED ${fmt(amount)}. ` +
            "Whenever you quote this total, give these lines with it — one summary row per line with EXACTLY these labels and figures, total last — never the total alone, and never a figure that differs from a bundle's per-year price without saying what was added. " +
            "Add NO other money rows: no discount row (any Emirates Post offer is already inside these figures), and no row saying a charge listed here is \"Included\" or free — every line above is charged. A representative that comes with the bundle at no charge is already left out of this list.",
        };
      }
    }

    // Which branch did they choose? Asking for the boxes at a hall IS choosing it.
    if (/freeboxes/i.test(toolName)) {
      const inp = (input ?? {}) as Record<string, unknown>;
      const loc = asStr(inp.LocationId ?? inp.locationId ?? inp.OfficeId ?? inp.officeId);
      const hall = loc ? lastBranchHalls.find((h) => h.officeId === loc) : undefined;
      if (hall) chosenHall = hall;
      else if (loc) chosenHall = null;
    }
    rememberExpiry(toolName, res);
    if (cacheKey && !res.isError) writeCache(cacheKey, res);
    // Keep the backend's own words. Until now a failed call existed only in the
    // model's context for that turn: the customer was told, correctly, that the
    // backend refused -- and afterwards nobody could find out what it actually said,
    // which makes "do the logs show anything?" unanswerable for the one failure mode
    // this system has most of. Errors only; a success is already visible as a case.
    // A lookup that answers 200 with an empty list is not an error, and used to
    // leave no trace at all — so "the branch has no boxes" and "we asked for the
    // wrong branch" were indistinguishable afterwards. They are very different:
    // Naif holds boxes under officeId 214 and none under its mainOfficeId 209.
    const emptyLookup =
      !res.isError && /freeboxes|boxlocations|bundle/i.test(toolName) && !hasBoxNumbers(res.result);
    // A WRITE is audited whether it succeeded or not.
    //
    // "A success is already visible as a case" held until a submission succeeded
    // and created the wrong thing. EPGL's composite answered 200, the case
    // recorded a reference, and the licence request in Salesforce was a different
    // record from the one we had recorded -- with no trace of what was sent or
    // what came back, that took a chain of inference to find rather than a query.
    // A write changes someone else's system; it is worth the row.
    const isWriteCall = entry.op.method !== "GET";
    if (res.isError || emptyLookup || isWriteCall) {
      void audit({
        agentId,
        conversationId: opts.conversationId,
        actor: "system",
        action: res.isError
          ? "integration_call_failed"
          : isWriteCall
            ? "integration_write"
            : "integration_empty_result",
        payload: {
          tool: toolName,
          method: entry.op.method,
          path: entry.op.path,
          // What we ASKED for. Without it a wrong parameter is invisible: the
          // response says "nothing here" and never says which "here".
          input: auditableInput(input),
          // Already PII-redacted for an unidentified customer, and truncated again
          // here: this is for diagnosing a backend, not for keeping their payload.
          // A write gets more room -- a composite response names an item per
          // record and the interesting one is rarely first.
          response: res.result.slice(0, isWriteCall ? 4000 : 600),
          // WHICH BUNDLES CAME BACK, before the truncation hides them.
          //
          // A read is stored to 600 characters, and MyBox's English and Arabic
          // descriptions alone are longer than that -- so an audited bundle list
          // can never show more than its first entry. A tester reported MyHome
          // Instant missing from the plans on 8 September and the log could not
          // say whether Emirates Post had returned it, which is the one thing
          // worth knowing. Ids and names are small; they go in whole.
          ...(!res.isError && /rental_bundle$/i.test(toolName)
            ? (() => {
                try {
                  const parsed = JSON.parse(res.raw ?? res.result.slice(res.result.indexOf("\n") + 1));
                  const list = (parsed?.payload ?? parsed) as Record<string, unknown>[];
                  if (!Array.isArray(list)) return {};
                  return {
                    bundles: list
                      .map((bn) => `${asStr(bn.bundle_Id)}:${asStr(bn.name_En)}`)
                      .filter((x) => x !== ":"),
                  };
                } catch {
                  return {};
                }
              })()
            : {}),
          // The registration fee, extracted before that truncation can lose it.
          // A corporate reservation prices seven services and its NEW-REG line
          // sits past 4000 characters, so the row that was meant to remember the
          // fee for the bundle cards remembered everything except the fee.
          ...(!res.isError && /rental_select$/i.test(toolName)
            ? (() => {
                const f = feesInSelectResponse(res.result);
                const r = rentInSelectResponse(res.result, new Date());
                return {
                  ...(f.size ? { fees: Object.fromEntries(f) } : {}),
                  ...(r.size ? { rents: Object.fromEntries(r) } : {}),
                };
              })()
            : {}),
        },
      }).catch(() => {
        /* diagnostics must never take down the call they are describing */
      });
    }
    /**
     * A document that could not be filled is reported WITH the success.
     *
     * The application itself went; one slot did not. Returning an error would
     * have the model tell the customer the submission failed and ask them to do
     * it all again, which is the 2 September failure in reverse — so the result
     * stands and the gap is named next to it.
     */
    if (documentNote && !res.isError) res = { ...res, result: `${res.result}\n\n${documentNote}` };

    /**
     * What their composite did with the documents it carried.
     *
     * Recorded so the follow-up push does not immediately re-send everything
     * that has just gone. Their items answer per document, and a refusal is
     * final for that slot under allOrNone: false, so both halves are kept --
     * exactly as the follow-up call keeps them.
     */
    if (!res.isError && isEpglCompositeTool(toolName) && opts.rememberEpglDocuments) {
      // Off the request, so it covers documents the MODEL composed as well as
      // ones put in here — see documentKeysByReference.
      // Our slot keys where the filler knows them; EPGL's name, slugged, otherwise.
      const byRef = documentKeysByReference(input);
      for (const [ref, key] of filledByRef ?? []) byRef.set(ref, key);
      const outcome = byRef.size
        ? documentOutcomesByReference((res as { raw?: string }).raw ?? res.result, byRef)
        : { sent: [] as string[], refused: [] as { key: string; reason: string }[] };
      if (outcome.sent.length || outcome.refused.length) {
        try {
          await opts.rememberEpglDocuments(outcome);
        } catch {
          // Losing the record costs a redundant re-send, never the submission.
        }
      }
    }

    // The id their status push will be keyed on, written down while we have it.
    if (!res.isError && isEpglCompositeTool(toolName) && opts.rememberEpglApplicationId) {
      const id = applicationIdFrom((res as { raw?: string }).raw ?? res.result);
      if (id) {
        try {
          await opts.rememberEpglApplicationId(id);
        } catch {
          // Losing the id costs the push, not the submission — never the turn.
        }
      }
    }
    return res;
  };

  return {
    tools,
    exec,
    getCapturedToken: () => captured,
    getLastBranchQuery: () => lastBranchQuery,
    getLastBranchHalls: () => lastBranchHalls,
    getChosenHall: () => chosenHall,
    getUnacceptedHall: () => unacceptedHall,
    getRegistrationFee: () => {
      // The bundle they chose, when we know it. Otherwise: every bundle Emirates
      // Post prices charges the same registration fee, and while that stays true
      // the figure does not depend on which one they picked. The moment two
      // differ, this stops answering rather than guessing between them.
      const forBundle = lastHold?.bundleId ? feeBook.get(lastHold.bundleId) : undefined;
      if (forBundle !== undefined) return forBundle;
      const vals = [...feeBook.values()];
      return vals.length && vals.every((v) => v === vals[0]) ? vals[0]! : null;
    },
    getDurationPrices: () => durationPrices,
    getLastPriced: () => lastPriced,
    getLastHold: () => lastHold,
    getOfferedBoxIds: () => offeredBoxIds,
    getOfferedBoxAt: () => offeredBoxAt,
    getChosenBranch: () => lastFreeBoxesBranch,
    getBranchNames: () => branchNamesShown(opts.conversationId),
    getUniqueByNumber: () => uniqueByNumber,
    getGatewayPayment: () => gatewayPayment,
    saveAttempted: () => saveAttempts > 0,
    getGsbCompanies: () => [...gsbCompanies],
    renewalSeen: () => knownExpiry !== null || lastPriced !== null,
    forgetCase: () => {
      lastHold = null;
      gatewayPayment = null;
      offeredBoxIds = [];
      for (const k of Object.keys(offeredBoxAt)) delete offeredBoxAt[k];
      for (const k of Object.keys(uniqueByNumber)) delete uniqueByNumber[k];
      lastPriced = null;
      knownExpiry = null;
    },
  };
}

/**
 * Put a renewal's target expiry on the box's OWN anniversary.
 *
 * Emirates Post accepts a renewal price only for a date that is the box's
 * current expiry with the same month and day, some whole number of years later,
 * and strictly in the future. Verified on staging: a box expiring 27-12 prices
 * on 27-12 and returns "SYSTEM ERROR ... 171" on 31-12; a past date is rejected
 * too. Our guidance used to say "year-end", which happened to work only for the
 * boxes that genuinely expire on 31 December and silently broke the rest.
 *
 * The correct date is arithmetic, not judgement, so it is computed here instead
 * of being asked of the model: the YEAR the model chose is respected (that is
 * the customer's chosen duration), while the month and day are taken from the
 * box, and the result is advanced until it is in the future. Returns a new input
 * object, or null when there is nothing to correct.
 */
export function correctPricingInputs(
  input: Record<string, unknown>,
  known: { box: string; iso: string; bundle?: string } | null,
  today = new Date()
): Record<string, unknown> | null {
  if (!known) return null;
  const body = (input?.body ?? input) as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object") return null;
  const find = (name: string) => Object.keys(body).find((k) => k.toLowerCase() === name);
  const nextBody = { ...body };
  let changed = false;

  // ── expiry: the box's own anniversary, in the future ──
  // Missing or empty (7 Dec 2026, S2: the first call went out with expiryDate ""
  // and the model narrated its own retry to the customer, ISO date and all): one
  // year, the renewal's default term, on the box's anniversary.
  let key = find("expirydate");
  if (!key || !String(body[key] ?? "").trim()) {
    const [y0, m0, d0] = known.iso.split("-").map(Number);
    if (y0 && m0 && d0) {
      key = key ?? "expiryDate";
      nextBody[key] = `${y0 + 1}-${String(m0).padStart(2, "0")}-${String(d0).padStart(2, "0")}T00:00:00`;
      changed = true;
    }
  }
  if (key) {
    const requested = String(nextBody[key] ?? "");
    const reqYear = Number(requested.slice(0, 4));
    const [expYear, month, day] = known.iso.split("-").map(Number);
    if (reqYear && expYear && month && day) {
      // Keep the model's chosen year (the duration), take month/day from the box,
      // then step forward whole years until the date is genuinely in the future.
      let year = Math.max(reqYear, expYear);
      const pad = (n: number) => String(n).padStart(2, "0");
      const build = (y: number) => `${y}-${pad(month)}-${pad(day)}`;
      while (new Date(`${build(year)}T00:00:00Z`).getTime() <= today.getTime()) year++;
      const fixed = `${build(year)}T00:00:00`;
      if (fixed !== requested) { nextBody[key] = fixed; changed = true; }
    }
  }

  // ── bundle: unless the customer is CHANGING bundle, it is the box's current
  // one. The model was guessing here too and retrying after the same opaque
  // error, which cost a round and sometimes failed outright.
  const bundleKey = find("newbundleid") ?? find("bundleid");
  const changedKey = find("isbundlechanged");
  const isChanging = changedKey ? body[changedKey] === true || String(body[changedKey]).toLowerCase() === "true" : false;
  const asked = bundleKey ? String(body[bundleKey] ?? "") : "";
  // An UPGRADE is a different bundle asked for deliberately. Emirates Post only
  // prices one when `isBundleChanged` is true, and without that flag the
  // correction below would quietly put the old bundle back — so the customer
  // would be told MyHome Instant's price and charged MyHome's, or the reverse.
  // A move we recognise sets the flag; anything else is still treated as the
  // model having mistyped the current bundle.
  const upgrading = Boolean(known.bundle && asked && RENEWAL_UPGRADES[known.bundle] === asked);
  if (upgrading && !isChanging) {
    nextBody[changedKey ?? "isBundleChanged"] = true;
    changed = true;
  }
  if (bundleKey && known.bundle && !isChanging && !upgrading && asked !== known.bundle) {
    nextBody[bundleKey] = known.bundle;
    changed = true;
  }
  // No bundle at all: the box's own, under Emirates Post's field name.
  if (!bundleKey && known.bundle && !isChanging) {
    nextBody.newBundleId = known.bundle;
    changed = true;
  }

  if (!changed) return null;
  return input?.body ? { ...input, body: nextBody } : nextBody;
}

/**
 * Short-lived cache for read-only integration lookups.
 *
 * Why: profiling a live NXN rental showed Rental/Bundle fetched again on the very
 * next turn. Each repeat is a full model round (~3s) plus a call to a backend
 * that is not always healthy, so caching removes both the latency and a failure
 * mode. Catalogue data (bundles, branches, expiry dates) does not change within
 * a conversation.
 *
 * Safety — the key includes everything that could change what a caller is
 * allowed to see, so an entry can never be served to the wrong person:
 *   - the operation and its exact inputs,
 *   - the caller's PRIVACY VIEW (guest results are PII-redacted; an identified
 *     caller must not be served a redacted entry, nor the reverse),
 *   - a fingerprint of the session token in play (a customer's own session can
 *     make the backend return their record rather than a public one).
 * Writes, auth/login operations and error responses are never cached.
 */
const LOOKUP_TTL_MS = 90_000;
const LOOKUP_CACHE_MAX = 400;
const lookupCache = new Map<string, { at: number; value: { result: string; isError?: boolean } }>();

/** Cheap, non-reversible fingerprint — the token itself is never used as a key. */
function fingerprint(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

function readCacheKey(
  op: ApiOperation,
  toolName: string,
  input: Record<string, unknown>,
  opts: { authenticated?: boolean; uaePassToken?: string; mockSimulate?: boolean },
  token: string | undefined
): string | null {
  if (op.method.toUpperCase() !== "GET") return null;   // never cache writes
  if (isAuthOperation(op)) return null;                 // never cache token minting
  const identified = Boolean(opts.authenticated) || Boolean(token) || Boolean(opts.uaePassToken);
  return [
    toolName,
    JSON.stringify(input ?? {}),
    identified ? "id" : "guest",
    token ? fingerprint(token) : "-",
  ].join("|");
}

function readCache(key: string): { result: string; isError?: boolean } | null {
  const hit = lookupCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > LOOKUP_TTL_MS) { lookupCache.delete(key); return null; }
  return hit.value;
}

function writeCache(key: string, value: { result: string; isError?: boolean }) {
  lookupCache.set(key, { at: Date.now(), value });
  // Bounded: drop the oldest entries once over the cap (insertion-ordered Map).
  while (lookupCache.size > LOOKUP_CACHE_MAX) {
    const oldest = lookupCache.keys().next().value;
    if (oldest === undefined) break;
    lookupCache.delete(oldest);
  }
}

/**
 * The statuses on EPGL's own path, and what each one means to the applicant.
 *
 * Their words on 11 September, turned into the applicant's. Keyed lowercase
 * because a picklist value is not a promise about capitalisation.
 */
const EPGL_STATUS_MEANING: Record<string, string> = {
  draft: "the application has not been submitted yet.",
  open: "EPGL have received the application and it is waiting to be picked up for review.",
  "under document review":
    "EPGL are checking the uploaded documents. Nothing is required from the customer while this is the status — tell them that plainly rather than offering to chase it.",
  "request for more documents":
    "EPGL need something further before they can approve the documents. Ask the customer to check the email EPGL sent them for which document it is; do not guess at it.",
  "documents approved":
    "THE DOCUMENTS ARE APPROVED AND THE FEE IS NOW DUE. This is the point the application becomes payable — it is not the end of the process, and must not be described as the licence being issued.",
  "virtual iban approved":
    "EPGL Finance have issued the Virtual IBAN. The customer transfers the fee to it; the licence follows once the transfer is confirmed.",
  "pending payment": "the fee is outstanding.",
  "payment under review": "EPGL Finance are confirming the payment. Nothing is required from the customer.",
  "payment under review (finance)": "EPGL Finance are confirming the payment. Nothing is required from the customer.",
  "payment verified": "the payment has been confirmed. The licence is being issued.",
  "under license issuance": "the licence is being issued.",
  "license generated": "the licence has been issued and appears in the EPGL portal.",
  closed: "the application is complete.",
  rejected: "EPGL have rejected the application. Do not speculate about why — the reason comes from EPGL, and a callback is the right offer.",
  cancelled: "the application was cancelled.",
};

/**
 * The licence request NUMBER behind a Salesforce record id.
 *
 * The composite answers with ids and nothing else, so at the moment a licence
 * is submitted we know it exists and cannot name it. That is not cosmetic: the
 * customer was shown "Application reference: awaiting assignment" beside a panel
 * displaying a11FW000X3ht67kYIA, and on the next turn the model went looking for
 * a number the only way it could -- duplicate-check, which returns every match
 * on the company -- and quoted a DIFFERENT application's number back to them.
 *
 * On 10 September neither of their reads could answer it: getRequestStatus
 * returned `requestIdentifier: null` on every request we tried, and
 * duplicate-check returns a LIST of every application the company has — taking
 * the newest from it is what quoted a different application's number back to a
 * customer. So this used the plain SOQL endpoint instead.
 *
 * EPGL FIXED IT on 11 September, and it is measured rather than taken on trust:
 * four consecutive licence requests on their PreProd org now answer with their
 * own number — LR-37337, LR-37336, LR-37335, LR-37333 — from
 * GET /EPGL/LicenseRequest/status?id=<record id>.
 *
 * So that is asked first: it is the endpoint they support, it is one call, and
 * it carries the status in the same breath. SOQL stays behind it because it is
 * already written, costs nothing while it is not called, and is the only thing
 * that answers if their handler regresses — which is exactly what this function
 * was written for.
 *
 * Best-effort by design either way. A failure here costs a nicer reference, not
 * a submission, and the id still works everywhere it is actually needed.
 */
async function epglRequestNumber(spec: EnvSpec, id: string, ctx: LogCtx): Promise<string | null> {
  const viaStatus = await epglStatusIdentifier(spec, id, ctx).catch(() => null);
  if (viaStatus) return viaStatus;
  return epglRequestNumberViaSoql(spec, id, ctx);
}

/** Their own endpoint, which now carries the request number beside the status. */
async function epglStatusIdentifier(spec: EnvSpec, id: string, ctx: LogCtx): Promise<string | null> {
  if (!/^[a-zA-Z0-9]{15,18}$/.test(id)) return null;
  const live: EnvSpec = {
    ...spec,
    authValue: isEncrypted(spec.authValue) ? decryptSecret(spec.authValue) : spec.authValue,
  };
  const token = await getClientCredentialsToken(live);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const res = await trackedFetch(
      `${String(live.baseUrl).replace(/\/$/, "")}/services/apexrest/EPGL/LicenseRequest/status?id=${encodeURIComponent(id)}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: ctl.signal },
      { ...ctx, integration: "EPGL Salesforce", tool: "epgl_request_status" }
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { requestIdentifier?: unknown };
    const name = String(body?.requestIdentifier ?? "").trim();
    // It answered null for a week. An empty string is not a reference.
    return name && name.toLowerCase() !== "null" ? name : null;
  } finally {
    clearTimeout(timer);
  }
}

async function epglRequestNumberViaSoql(spec: EnvSpec, id: string, ctx: LogCtx): Promise<string | null> {
  // Salesforce's own id, straight into a SOQL string. It is theirs rather than
  // anybody's input, and it is still checked before it is interpolated.
  if (!/^[a-zA-Z0-9]{15,18}$/.test(id)) return null;
  try {
    const live: EnvSpec = {
      ...spec,
      authValue: isEncrypted(spec.authValue) ? decryptSecret(spec.authValue) : spec.authValue,
    };
    const token = await getClientCredentialsToken(live);
    const soql = `SELECT Name FROM EPG_License_Request__c WHERE Id = '${id}'`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    try {
      const res = await trackedFetch(
        `${String(live.baseUrl).replace(/\/$/, "")}/services/data/v62.0/query?q=${encodeURIComponent(soql)}`,
        { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: ctl.signal },
        { ...ctx, integration: "EPGL Salesforce", tool: "epgl_request_name_soql" }
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { records?: { Name?: unknown }[] };
      const name = String(body?.records?.[0]?.Name ?? "").trim();
      return name || null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/**
 * OAuth2 client-credentials token cache (e.g. Salesforce External Client App).
 * Salesforce's token endpoint takes x-www-form-urlencoded grant_type=client_credentials
 * and REJECTS a "scope" parameter (scope policy lives on the app). Tokens are
 * cached per (tokenUrl, clientId) and invalidated on a 401 so the next call
 * re-mints; Salesforce doesn't reliably return expires_in for this grant, so we
 * cap cache age conservatively.
 */
const OAUTH_CACHE_TTL_MS = 20 * 60_000;
const oauthTokens = new Map<string, { token: string; fetchedAt: number }>();

async function getClientCredentialsToken(spec: EnvSpec, forceRefresh = false): Promise<string> {
  const tokenUrl = spec.oauthTokenUrl || "";
  const clientId = spec.oauthClientId || "";
  const clientSecret = spec.authValue || "";
  if (!tokenUrl || !clientId || !clientSecret) {
    throw new Error("OAuth2 client-credentials integration is not fully configured (token URL / client id / secret).");
  }
  const key = `${tokenUrl}|${clientId}`;
  const hit = oauthTokens.get(key);
  if (!forceRefresh && hit && Date.now() - hit.fetchedAt < OAUTH_CACHE_TTL_MS) return hit.token;

  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret });
  const res = await trackedFetch(
    tokenUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
    },
    // No agent in scope: the token cache is shared by token URL and client id,
    // so this row shows under "All agents".
    { integration: "OAuth", tool: "oauth_client_credentials" }
  );
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw new Error(`OAuth2 token request failed (HTTP ${res.status}): ${text}`);
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new Error("OAuth2 token response had no access_token.");
  oauthTokens.set(key, { token: json.access_token, fetchedAt: Date.now() });
  return json.access_token;
}

export async function executeOperation(
  spec: EnvSpec,
  op: ApiOperation,
  input: Record<string, unknown>,
  runtimeToken?: string,
  opts: {
    redactPII?: boolean;
    identityToken?: string;
    customerAuthenticated?: boolean;
    /**
     * Who this call belongs to, for the admin's API Logs page. Absent in the
     * test scripts, which call this directly and should not write rows.
     */
    callLog?: { agentId?: string; conversationId?: string; integration?: string; environment?: string; tool?: string };
  } = {}
): Promise<{ result: string; isError?: boolean; raw?: string }> {
  const startedAt = Date.now();
  // Hoisted so the catch below can say WHICH call failed: everything else is
  // scoped inside the try, and a timeout has no response to read it from.
  let calledUrl = "";
  let sentBody: string | undefined;
  const record = (outcome: { status?: number | null; ok: boolean; error?: string | null; responseBody?: string | null }) => {
    if (!opts.callLog) return;
    recordApiCall({
      ...opts.callLog,
      method: op.method,
      path: op.path,
      url: calledUrl || `${spec.baseUrl}${op.path}`,
      durationMs: Date.now() - startedAt,
      requestBody: sentBody ?? null,
      ...outcome,
    });
  };
  try {
    const tokenAuth = spec.authType === "bearer" || spec.authType === "uaepass_test" || spec.authType === "uaepass_live";
    // Effective bearer, in strict precedence (FB-1485):
    //  1. a BACKEND session for this conversation (OTP-minted / captured this turn);
    //  2. the integration's own stored service token (bearer / uaepass_test);
    //  3. the UAE PASS identity token — ONLY for uaepass_live, which is the one
    //     authType that documents the customer's UAE PASS session as its bearer.
    // Sending a UAE PASS identity token to an integration that holds its own service
    // token 401s the whole backend for signed-in customers.
    const stored = spec.authType === "bearer" || spec.authType === "uaepass_test" ? spec.authValue : null;
    const identity = spec.authType === "uaepass_live" ? opts.identityToken : undefined;
    const bearer = runtimeToken ?? stored ?? identity ?? null;
    /**
     * WHICH credential we sent — this decides what a 401 means. Rejecting the
     * customer's own UAE PASS session (which is short-lived) genuinely calls for
     * signing in again; rejecting a service token says nothing about the customer
     * and must never bounce them through sign-in.
     */
    const bearerSource: "session" | "service" | "identity" | "none" = runtimeToken
      ? "session"
      : stored
        ? "service"
        : identity
          ? "identity"
          : "none";

    // No session at all. A customer who IS already verified must never be told to
    // sign in again — that is a backend-availability problem, not an identity one.
    const signInMsg = opts.customerAuthenticated
      ? "This backend action could not be authorised: the customer is already signed in, so do NOT ask them to sign in again and do NOT start a passcode flow. Tell them this detail cannot be retrieved from the system right now, continue with whatever you can do without it, and offer a callback if it blocks them. Never invent a result."
      : "This action needs the customer to be signed in, but no active session is available yet. " +
        (spec.authType === "uaepass_live"
          ? "Ask them to sign in with UAE PASS on the website, "
          : "Start the sign-in (one-time passcode) flow to obtain a session, ") +
        "or offer a callback. Do not invent a result.";

    // A gateway/app API key is a credential in its own right: the Emirates Post
    // guest endpoints (Rental/FreeBoxes, Guest/Renewal/Details and /Pricing)
    // authorise on X-API-KEY alone even though the swagger marks them secured. So
    // an operation is only pre-blocked when we hold NO credential at all.
    // Without this, removing the UAE PASS identity token from the bearer chain
    // silently blocked those reads before they were even attempted — they had
    // been passing the pre-gate only because that token happened to fill the
    // bearer slot, never because the backend wanted it.
    const hasGatewayKey = Boolean(spec.apiKey);

    // Pre-gate ONLY operations the spec explicitly marks as secured (and only when
    // we have no credential at all and it isn't itself a login op). Guest/public
    // endpoints — and specs that declare no security at all — are NOT blocked here;
    // the backend decides via a 401/403, which we translate gracefully below.
    if (tokenAuth && !bearer && !hasGatewayKey && op.requiresAuth && !isAuthOperation(op)) {
      return { result: signInMsg, isError: true };
    }

    let path = op.path;
    const query = new URLSearchParams();
    const headers: Record<string, string> = { Accept: "application/json" };

    for (const p of op.params) {
      const v = input[p.name];
      if (v === undefined || v === null || v === "") continue;
      if (p.in === "path") path = path.replace(`{${p.name}}`, encodeURIComponent(String(v)));
      else if (p.in === "query") query.set(p.name, String(v));
      else if (p.in === "header") headers[p.name] = String(v);
    }

    // System-level OAuth2 client-credentials (e.g. Salesforce): mint/reuse a
    // cached app token. This is machine auth — never the customer's session.
    const oauthCC = spec.authType === "oauth2_cc";
    if (oauthCC) {
      try {
        headers["Authorization"] = `Bearer ${await getClientCredentialsToken(spec)}`;
      } catch (e) {
        return {
          result: `The backend integration could not authenticate: ${e instanceof Error ? e.message : "error"}. Tell the customer this service is temporarily unavailable and offer a callback — the operations team must verify the integration credentials.`,
          isError: true,
        };
      }
    } else if (bearer) headers["Authorization"] = `Bearer ${bearer}`;
    if (spec.authType === "apiKey" && spec.authValue) headers[spec.authHeader || "X-API-Key"] = spec.authValue;
    // Gateway/app API key sent on EVERY request when configured (e.g. NXN guest APIs).
    if (spec.apiKey) headers[spec.apiKeyHeader || "X-API-KEY"] = spec.apiKey;

    let body: string | undefined;
    if (op.hasBody && input.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(input.body);
    }

    const qs = query.toString();
    const url = `${spec.baseUrl}${path}${qs ? `?${qs}` : ""}`;
    calledUrl = url;
    sentBody = body;

    const doFetch = async () => {
      const ctrl = new AbortController();
      // 15s is right for a lookup and far too short for a write. Rental/Save
      // creates the order AND opens a payment on Emirates Post's gateway, which
      // takes longer than that — so the whole chain would come good and then be
      // cut off at the last call, after the customer had paid. A read that hangs
      // should still fail fast; a write gets the time it needs.
      const isWrite = op.method !== "GET" && op.method !== "HEAD";
      const timer = setTimeout(() => ctrl.abort(), isWrite ? 60000 : 15000);
      try {
        return await fetch(url, { method: op.method, headers, body, signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
    };
    let res = await doFetch();
    // Cached app token may have been revoked/expired server-side — re-mint once.
    if (oauthCC && res.status === 401) {
      try {
        headers["Authorization"] = `Bearer ${await getClientCredentialsToken(spec, true)}`;
        res = await doFetch();
      } catch {
        /* fall through to the generic 401 handling below */
      }
    }

    /**
     * READ ONCE, HERE.
     *
     * The 401/403 translations below return without touching the body, so the
     * log would have had nothing to show for exactly the calls someone opens
     * this page to look at. A response body can only be read once, so it is
     * read before the branching and reused.
     */
    let text = await res.text();
    // File bytes (an agent's ID photos inside Guest/Renewal/Details) go before
    // anything reads the body: 7 Dec 2026 they took a prompt to 2.1M tokens.
    {
      const stripped = withoutFileBytes(text);
      if (stripped.omitted) {
        log.info("response_files_omitted", { path: op.path, files: stripped.omitted, from: text.length, to: stripped.text.length });
        text = stripped.text;
      }
    }
    record({ status: res.status, ok: res.ok, responseBody: text });

    // Backend says auth is required/insufficient — translate to guidance instead
    // of a raw 401/403 (the backend is the source of truth for what needs a session).
    /**
     * A 403 THAT IS A WEB PAGE IS THEIR GATEWAY, NOT OUR SIGN-IN (28 Dec 2026).
     *
     * Emirates Post's API answers in JSON. Rental/Save came back 403 with an
     * HTML page three times — the request (two full-size phone photos inline)
     * stopped at the gateway in front of the API — and the customer, signed in
     * with a token the reservation had accepted thirteen seconds earlier, was
     * asked to sign in again. Nothing about the sign-in was wrong.
     */
    if (res.status === 403 && /^\s*<(?:!doctype|html)/i.test(text)) {
      log.warn("gateway_refused_html_403", { path: op.path });
      return {
        result:
          "EMIRATES POST'S GATEWAY REFUSED THIS REQUEST before it reached their system (an HTTP 403 web page, not an answer from the API). " +
          "This is NOT a sign-in problem: do NOT ask the customer to sign in again and do NOT say their sign-in could not be verified. " +
          "NO ORDER WAS CREATED AND NO MONEY HAS MOVED; their reservation is still held. Say plainly that the booking could not be completed right now and that nothing has been charged, " +
          "try once more, and if it fails again offer a callback with ONLY the reservation reference. Never invent a result.",
        isError: true,
      };
    }
    if ((res.status === 401 || res.status === 403) && tokenAuth && !isAuthOperation(op)) {
      if (!bearer) return { result: signInMsg, isError: true };
      // What was rejected decides the remedy (FB-1485).
      if (bearerSource === "identity" && /Rental\/(FreeBoxes|GetRejectedBoxDetails)/i.test(op.path)) {
        /**
         * BOX AVAILABILITY IS NOT PUBLISHED TO A UAE PASS SIGN-IN (13 October 2026).
         *
         * Reported from staging, signed in with UAE PASS, in three emirates:
         * "I'm unable to retrieve available box numbers ... temporary system
         * issue". It is not temporary and it is not an issue. Rental/FreeBoxes
         * answers 401 to the API key alone (verified again today) and to the UAE
         * PASS access token this chat holds; it answers only Emirates Post's OWN
         * session — the one its app and website carry and hand to this widget
         * as the host token, which is why the same step works inside them
         * (production, 8 September: box 2062 at office 201). Signing in again
         * yields another token of the same kind. So the model is told the
         * truth it can act on, instead of a cause we had not established.
         */
        return {
          result:
            "Emirates Post publishes available box numbers only to its OWN signed-in session (the one its app and website hold), and it has rejected the UAE PASS sign-in made in this chat. This is not temporary and signing in again will not change it, so do NOT ask them to sign in again, do NOT call it a system issue, and never start a passcode flow. Tell the customer plainly that the list of available box numbers cannot be shown in this channel; keep everything already collected; offer to continue the rental in the Emirates Post app or website, where the box list is available, or a callback. Never invent a box number.",
          isError: true,
        };
      }
      if (bearerSource === "identity") {
        // The customer's own UAE PASS token was refused. TWO different causes look
        // identical from here and we cannot tell them apart:
        //   (a) the session genuinely expired mid-conversation — re-signing in fixes it;
        //   (b) this backend does not accept a UAE PASS token as its bearer at all
        //       (Emirates Post mints its OWN session via Account/passwordLessToken),
        //       in which case re-signing in yields another token that fails the same
        //       way, and the customer loops forever.
        // So do not state a cause we have not established, and cap the retry at one.
        return {
          result:
            "The backend rejected the customer's UAE PASS token for this action. Do NOT tell them their session expired — we cannot tell whether it lapsed or whether this backend does not accept UAE PASS tokens at all, and stating a cause we do not know is a guess presented as fact. If you have NOT already asked them to sign in again in this conversation: say their sign-in could not be verified, ask them to sign in with UAE PASS once more, and keep everything already collected. If you HAVE already asked and it failed again, STOP asking — a second failure means re-authenticating is not the fix. Say this cannot be completed automatically right now and offer a callback. Never start a one-time-passcode flow and never invent a result.",
          isError: true,
        };
      }
      if (bearerSource === "session") {
        return {
          result:
            "The backend session obtained earlier in this conversation was rejected (expired or invalid). Re-run the sign-in (one-time passcode) flow to obtain a fresh session, or offer a callback. Do not invent a result.",
          isError: true,
        };
      }
      // A service/app credential was refused. The customer's sign-in is irrelevant,
      // so never bounce them through sign-in — that reads as being logged out.
      return {
        result:
          "This backend endpoint rejected the integration's own service credentials. The customer's sign-in is NOT the problem: do NOT ask them to sign in again, do NOT say their session expired, and do NOT start a passcode flow. Say plainly that this particular detail is not available from the system at the moment, carry on with everything you can complete without it, and offer a callback only if it genuinely blocks them.",
        isError: true,
      };
    }

    // Redact BEFORE truncation so a long payload can't smuggle PII past the cut.
    if (opts.redactPII) text = redactGuestPII(text);
    const trimmed = text.length > 4000 ? text.slice(0, 4000) + "…(truncated)" : text;
    // `raw` is for US, never for the model: the cut above lands mid-JSON on a long
    // response, and anything parsing the trimmed copy gets nothing. The rental save
    // is 4.3KB, so the order number and payment reference were being dropped on the
    // floor by a limit that exists to protect the prompt, not the code.
    return {
      result: res.ok ? `HTTP ${res.status} ${res.statusText}\n${trimmed}` : `${FAILURE_PREFACE}\nHTTP ${res.status} ${res.statusText}\n${trimmed}`,
      isError: !res.ok,
      raw: text,
    };
  } catch (e) {
    // A write that timed out is not a write that failed. The request reached them
    // and may well have been carried out; we simply stopped listening. Saying it
    // failed sends the customer to support for something that may already be done,
    // and a retry could book it twice.
    const aborted = e instanceof Error && /abort/i.test(e.message);
    record({ status: null, ok: false, error: aborted ? "timed out" : e instanceof Error ? e.message : "error" });
    if (aborted && op.method !== "GET" && op.method !== "HEAD") {
      return {
        result:
          `${TIMED_OUT_UNKNOWN} The request was sent and no reply came back in time, so it may have succeeded on their side — including a charge to their card. Do NOT say it failed, do NOT say the booking was not recorded, do NOT say they have or have not been charged, and do NOT send it again — a retry could create a second one, or charge them twice. Tell the customer it is taking longer than usual to confirm and that you cannot yet say whether it went through; then check the status with a READ operation if one exists, and if none can confirm it, offer a callback so the team can check before anything is retried.`,
        isError: true,
      };
    }
    // A DNS failure or a refused socket is ours, not theirs, and the message
    // naming the host is the last thing a customer should be handed.
    return {
      result: `${FAILURE_PREFACE}\nThe call did not complete: ${e instanceof Error ? e.message : "error"}`,
      isError: true,
    };
  }
}
