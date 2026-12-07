import { listIntegrations, type EnvKey, type EnvSpec } from "./integrations";
import { decryptSecret, isEncrypted } from "./crypto";
import { trackedFetch } from "./apiCallLog";

/**
 * Read-only company + Form 9 lookups for EPGL (FB-1268 / FB-1269).
 *
 * Salesforce serves these over the STANDARD query endpoint — `GET /query?q=<SOQL>`
 * — so the caller writes the SOQL. Our agent turns API operations into tools the
 * model calls, and letting a model compose SOQL would mean a prompt injection
 * (via, say, an uploaded document) could read anything the integration user can
 * see. So the statements live HERE as fixed templates and the model only supplies
 * a value, which is validated before it is substituted. The `q` parameter is
 * never exposed as a tool input.
 *
 * Credentials are the EPGL Salesforce integration's own OAuth client-credentials
 * grant — the same org and app as the write contract, so nothing new to provision.
 */

const INTEGRATION_NAME = /epgl.*salesforce/i;
const API_VERSION = "v62.0";

/** Salesforce ids are alphanumeric, 15 or 18 chars. Anything else is not an id. */
const SF_ID = /^[a-zA-Z0-9]{15,18}$/;
/** Licence numbers seen in the org are digits, sometimes with -/ separators. */
const LICENCE_NO = /^[A-Za-z0-9][A-Za-z0-9\-/ ]{0,38}$/;

export interface EpglCompany {
  accountId: string;
  name?: string;
  nameArabic?: string;
  tradeNameEn?: string;
  tradeNameAr?: string;
  tradeLicenseNumber?: string;
  tradeLicenseExpiry?: string;
  emirate?: string;
  regulator?: string;
  postalLicenseNumber?: string;
  /**
   * The licence RECORD id (Account.EPG_License__c) — NOT the printed licence
   * number. A renewal's finance rows need this in EPG_License_No__c, which is an
   * id-type lookup: sending the number is rejected with "id value of incorrect
   * type", which is what blocked renewal submissions.
   */
  licenseRecordId?: string;
  /** Plain text, derived from the org's HTML-formula status field. */
  licenseStatus?: string;
  licenseExpiry?: string;
  /**
   * WHAT A RENEWAL WILL COST, READ RATHER THAN CALCULATED.
   *
   * EPGL's renewal process map has a step reading "System calculates renewal
   * fees and penalties if any". We do not calculate any of it — Salesforce
   * already holds every figure as a rollup, and computing a penalty ourselves
   * would be inventing a number the regulator is the authority on. These are
   * read straight off the Account and its licence record:
   *
   *   licenceAmount       Account.EPG_License_Amount__c        the licence fee on file
   *   advanceBalance      Account.EPG_Balance_License_Amount__c what an advance payment still covers
   *   pendingPenalties    Account.EPG_Pending_Penalties__c     "Due Amount (Penalties/Fines)"
   *   pendingFines        Account.EPG_Pending_Fines__c
   *   totalPenalties      EPG_License__r.Total_Penalty_Amount__c
   *   form9Penalties      EPG_License__r.EPG_Form_9_penalty_charges__c   non-submission
   *   renewalPenalty      EPG_License__r.Total_License_Renewal_Penalty__c  late renewal
   *   nonCompliance       EPG_License__r.Total_Non_Compliance_Penalties__c
   *   totalDue            EPG_License__r.EPG_Pending_Amount_Including_Penalties__c
   *   totalLevy           EPG_License__r.EPG_Total_Levy_Amount__c
   *
   * All of them are currency rollups and all of them are populated in their org
   * — measured on 15 September, e.g. CIAO DELIVERY SERVICES carrying 18,000 in
   * Form 9 non-submission penalties against a 100,000 licence amount.
   *
   * These are for the AGENT to state, never to add up. The payable figure is the
   * one EPGL put in the payment request after the document review.
   */
  fees?: {
    licenceAmount?: number;
    advanceBalance?: number;
    pendingPenalties?: number;
    pendingFines?: number;
    totalPenalties?: number;
    form9Penalties?: number;
    renewalPenalty?: number;
    nonCompliance?: number;
    totalDue?: number;
    totalLevy?: number;
  };
  contacts: {
    firstName?: string;
    lastName?: string;
    email?: string;
    phone?: string;
    emiratesId?: string;
    /** Multi-select picklist — ';'-separated in Salesforce, split here. */
    designations: string[];
  }[];
}

/**
 * What EPGL's records say is OUTSTANDING against a licence, in words.
 *
 * The figures arrive as ten currency rollups with names only Salesforce loves,
 * and handing a model ten numbers and hoping is how "your total is 121,700"
 * gets said to somebody. So the numbers are turned into a statement of fact
 * here, with the arithmetic deliberately NOT done: the agent may say what is
 * outstanding and what each amount is for, and may not total it or present it
 * as the amount to pay.
 *
 * That restraint is EPGL's, not caution for its own sake. A penalty in their org
 * carries an approval state — EPG_Penalty_Status__c, EPG_Is_CEO_Approved__c, a
 * legal-action flag — and some sit in Draft. The payable figure is the one
 * Licensing put in the payment request they issue after the document review, and
 * it is the only one that has been through that.
 *
 * Returns null when nothing is outstanding, so a clean licence produces no
 * paragraph at all rather than a row of zeroes.
 */
export function outstandingSummary(fees: EpglCompany["fees"]): string | null {
  if (!fees) return null;
  const lines: string[] = [];
  const add = (label: string, v: number | undefined) => {
    if (typeof v === "number" && v > 0) lines.push(`${label}: AED ${v.toLocaleString("en-AE")}`);
  };
  add("Form 9 non-submission penalties", fees.form9Penalties);
  add("Late renewal penalty", fees.renewalPenalty);
  add("Non-compliance penalties", fees.nonCompliance);
  add("Pending fines", fees.pendingFines);
  // The rollups overlap — the account-level total is only worth saying when the
  // itemised lines did not already account for it.
  if (!lines.length) add("Penalties and fines outstanding", fees.pendingPenalties);
  add("Total due on the licence, EPGL's figure", fees.totalDue);
  if (!lines.length) return null;
  return (
    "OUTSTANDING ON THIS LICENCE, from EPGL's own records:\n" +
    lines.map((l) => `  - ${l}`).join("\n") +
    "\nTELL THE CUSTOMER THIS BEFORE THEY PAY, plainly, as EPGL's record rather than as your own calculation, and say what each amount is for. " +
    "Do NOT add these together, do NOT add them to the licence fee, and do NOT present any figure as the amount they must pay: penalties carry an approval state in EPGL's system and some are not yet approved. " +
    "The payable total is the one EPGL state in the payment request they issue after the document review — say so. " +
    "If the customer asks you to work out a total, explain that EPGL confirm the exact amount and you do not want to quote them a figure that turns out to be wrong."
  );
}

export interface EpglForm9Quarter {
  name?: string;
  year?: string;
  quarter?: string;
  status?: string;
  approvalStatus?: string;
  submittedDate?: string;
  /** The licence RECORD id. Renewal finance rows require it and no other
   *  operation returns it (the vendor's own example selects the licence NAME). */
  licenseRecordId?: string;
  licenseName?: string;
  licenseStartDate?: string;
  licenseEndDate?: string;
  postalLicenseNumber?: string;
  totalRevenue?: number;
  leviableRevenue?: number;
  nonLeviableRevenue?: number;
  calculatedLevy?: number;
  dueFees?: number;
  amountPaid?: number;
  payableBalance?: number;
}

/**
 * The licence status, as a word.
 *
 * TWO FIELDS, ONE SOURCE. Account.License_Status__c and
 * Account.EPG_License_Status__c are both formulas over
 * EPG_License__r.License_status__c; the second is built for the Salesforce UI
 * and returns markup. EPGL named the right one in contract 2.0.0 on
 * 15 September, and a look at their org says it matters more than "returns
 * HTML" suggests — a CANCELLED licence comes back as
 *
 *   <img src="/resource/InactiveLicense" alt="Inactive" .../> Cancelled
 *
 * so reading the alt text, which is what this did, reported a cancelled licence
 * as merely inactive. We now select License_Status__c, which says "Cancelled".
 *
 * The HTML path stays as the fallback: it is the older field, it is what four
 * weeks of this agent read, and stripping it is still better than showing
 * someone an <img> tag.
 */
export function plainLicenseStatus(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  if (!/<[a-z]/i.test(raw)) return raw.trim() || undefined;
  // The word is the text BESIDE the icon, not the icon's alt: the alt says
  // "Inactive" on a cancelled licence, which is how this used to lose the
  // difference between the two.
  const text = raw.replace(/<[^>]*>/g, " ").replace(/&nbsp;?/gi, " ").replace(/\s+/g, " ").trim();
  if (text) return text;
  const alt = /alt="([^"]+)"/i.exec(raw);
  return alt ? alt[1] : undefined;
}

/** Escape a literal for a SOQL string, after it has been shape-validated. */
function soqlLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function assertShape(value: string, pattern: RegExp, what: string): string {
  const v = value.trim();
  if (!pattern.test(v)) throw new Error(`${what} is not in an accepted format`);
  return v;
}

// agentId/env ride along so the API Logs page can attribute these calls.
interface Creds { baseUrl: string; tokenUrl: string; clientId: string; clientSecret: string; agentId: string; env: EnvKey }

let cached: { token: string; at: number } | null = null;
const TOKEN_TTL_MS = 20 * 60_000;

async function creds(agentId: string, env: EnvKey): Promise<Creds> {
  const rows = await listIntegrations(agentId);
  const row = rows.find((r) => INTEGRATION_NAME.test(r.name) && r.environments[env]);
  const spec = row?.environments[env] as EnvSpec | undefined;
  if (!spec) throw new Error("EPGL Salesforce integration is not configured for this environment");
  const clientSecret = isEncrypted(spec.authValue) ? decryptSecret(spec.authValue) : spec.authValue;
  if (!spec.oauthClientId || !clientSecret || !spec.oauthTokenUrl) {
    throw new Error("EPGL Salesforce OAuth credentials are incomplete");
  }
  return {
    baseUrl: spec.baseUrl.replace(/\/$/, ""),
    tokenUrl: spec.oauthTokenUrl,
    clientId: spec.oauthClientId,
    clientSecret: clientSecret as string,
    agentId,
    env,
  };
}

async function token(c: Creds): Promise<string> {
  if (cached && Date.now() - cached.at < TOKEN_TTL_MS) return cached.token;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: c.clientId,
    client_secret: c.clientSecret,
  });
  // Salesforce rejects a `scope` parameter on this grant — do not add one.
  const res = await trackedFetch(
    c.tokenUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
    },
    { agentId: c.agentId, environment: c.env, integration: "EPGL Salesforce", tool: "epgl_oauth_token" }
  );
  if (!res.ok) throw new Error(`Salesforce token request failed (HTTP ${res.status})`);
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new Error("Salesforce token response had no access_token");
  cached = { token: json.access_token, at: Date.now() };
  return json.access_token;
}

/**
 * A bearer for the EPGL org, and the instance to spend it against.
 *
 * Exported because the CALLBACK case is a write and does not belong in a module
 * whose whole point is that the model never composes SOQL — but it is the same
 * org, the same connected app and the same run-as user, so it must be the same
 * token and the same cache. Nothing new is provisioned for it; see
 * lib/epglCallback.
 *
 * `retry` is given to the caller rather than done here, because a write cannot
 * be replayed blindly on a 401 the way a read can.
 */
export async function epglAuth(agentId: string, env: EnvKey): Promise<{ baseUrl: string; bearer: string; retry: () => Promise<string> }> {
  const c = await creds(agentId, env);
  return {
    baseUrl: c.baseUrl,
    bearer: await token(c),
    retry: async () => {
      cached = null;
      return token(c);
    },
  };
}

/**
 * A FIELD ONE ORG HAS AND ANOTHER HAS NOT (7 December 2026).
 *
 * EPG_Form_9_penalty_charges__c was added to the company read on 15 September
 * after measuring it on their sandbox. Production Salesforce has no such field,
 * and SOQL refuses the whole query over one unknown column — so every company
 * lookup on production failed, 217 times on 7 December alone, and signed-in
 * applicants were told "the automatic company lookup is unavailable".
 *
 * A column Salesforce names as missing is dropped and the query run again, and
 * remembered per org so the next query does not pay for the same 400. Only
 * SELECTed columns are dropped; a missing column anywhere else is a real fault
 * and still throws.
 */
const missingColumns = new Map<string, Set<string>>();

/** `soql` without the SELECTed column `field` (bare or through a relationship). */
export function withoutColumn(soql: string, field: string): string {
  const f = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const col = `(?:\\w+__r\\.)?${f}`;
  return soql
    .replace(new RegExp(`,\\s*${col}(?=\\s*(?:,|FROM\\b))`, "i"), "")
    .replace(new RegExp(`(SELECT\\s+)${col}\\s*,\\s*`, "i"), "$1");
}

/**
 * A GET against the 1.x org with its own token — for a describe, where SOQL
 * cannot reach (the region picklist, lib/epglRegister).
 */
export async function epglGet(agentId: string, env: EnvKey, path: string, tool: string): Promise<{ status: number; text: string }> {
  const c = await creds(agentId, env);
  const run = async (bearer: string) =>
    trackedFetch(
      `${c.baseUrl}/services/data/${API_VERSION}${path}`,
      { headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" } },
      { agentId, environment: env, integration: "EPGL Salesforce", tool }
    );
  let res = await run(await token(c));
  if (res.status === 401) {
    cached = null;
    res = await run(await token(c));
  }
  return { status: res.status, text: await res.text() };
}

async function query<T>(agentId: string, env: EnvKey, soql: string): Promise<T[]> {
  const c = await creds(agentId, env);
  const gone = missingColumns.get(c.baseUrl) ?? new Set<string>();
  missingColumns.set(c.baseUrl, gone);
  const shaped = () => [...gone].reduce((q, f) => withoutColumn(q, f), soql);
  const run = async (bearer: string) =>
    trackedFetch(
      `${c.baseUrl}/services/data/${API_VERSION}/query?q=${encodeURIComponent(shaped())}`,
      { headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" } },
      { agentId, environment: env, integration: "EPGL Salesforce", tool: "epgl_soql_query" }
    );
  for (let attempt = 0; ; attempt++) {
    let res = await run(await token(c));
    if (res.status === 401) {
      cached = null; // token revoked or expired early — mint once more
      res = await run(await token(c));
    }
    if (res.ok) {
      const json = (await res.json()) as { records?: T[] };
      return json.records ?? [];
    }
    const text = await res.text();
    const miss = /No such column '([A-Za-z0-9_]+)'/.exec(text)?.[1];
    if (res.status === 400 && miss && attempt < 5 && !gone.has(miss)) {
      const before = shaped();
      gone.add(miss);
      if (shaped() !== before) {
        console.warn(`[epgl] ${c.baseUrl} has no column ${miss} — dropped from its reads`);
        continue;
      }
    }
    throw new Error(`Salesforce query failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
}

const COMPANY_FIELDS =
  "Id, Name, EPG_Company_Name_Arabic__c, EPG_Trade_Name_in_English__c, EPG_Trade_Name_in_Arabic__c, " +
  "EPG_Trade_license_no__c, EPG_Trade_license_Expiry_date__c, EPG_Emirates__c, EPG_Regulator__c, " +
  "EPG_License_Number__c, EPG_License__c, License_Status__c, EPG_License_Expiry_Date__c, " +
  // What a renewal costs and what is outstanding — read, never calculated.
  "EPG_License_Amount__c, EPG_Balance_License_Amount__c, EPG_Pending_Penalties__c, EPG_Pending_Fines__c, " +
  "EPG_License__r.Total_Penalty_Amount__c, EPG_License__r.EPG_Form_9_penalty_charges__c, " +
  "EPG_License__r.Total_License_Renewal_Penalty__c, EPG_License__r.Total_Non_Compliance_Penalties__c, " +
  "EPG_License__r.EPG_Pending_Amount_Including_Penalties__c, EPG_License__r.EPG_Total_Levy_Amount__c, " +
  "(SELECT FirstName, LastName, Email, Phone, EPG_Emirates_Id__c, LegalEntity_Profile_Person_EmiratesID__c, EPG_Designation__c FROM Contacts)";

/**
 * Keep the figures that are actually figures.
 *
 * A null rollup and a zero rollup mean different things — "no penalty record"
 * against "nothing outstanding" — and only the second is worth saying out loud.
 * Nulls are dropped; an all-null set becomes undefined, so a company with no
 * financial record carries no `fees` at all rather than a shape full of blanks.
 */
function money(raw: Record<string, unknown>): EpglCompany["fees"] {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    if (Number.isFinite(n)) out[k] = n;
  }
  return Object.keys(out).length ? (out as EpglCompany["fees"]) : undefined;
}

function toCompany(r: Record<string, any>): EpglCompany {
  return {
    accountId: r.Id,
    name: r.Name ?? undefined,
    nameArabic: r.EPG_Company_Name_Arabic__c ?? undefined,
    tradeNameEn: r.EPG_Trade_Name_in_English__c ?? undefined,
    tradeNameAr: r.EPG_Trade_Name_in_Arabic__c ?? undefined,
    tradeLicenseNumber: r.EPG_Trade_license_no__c ?? undefined,
    tradeLicenseExpiry: r.EPG_Trade_license_Expiry_date__c ?? undefined,
    emirate: r.EPG_Emirates__c ?? undefined,
    regulator: r.EPG_Regulator__c ?? undefined,
    postalLicenseNumber: r.EPG_License_Number__c ?? undefined,
    licenseRecordId: r.EPG_License__c ?? undefined,
    licenseStatus: plainLicenseStatus(r.License_Status__c ?? r.EPG_License_Status__c),
    licenseExpiry: r.EPG_License_Expiry_Date__c ?? undefined,
    fees: money({
      licenceAmount: r.EPG_License_Amount__c,
      advanceBalance: r.EPG_Balance_License_Amount__c,
      pendingPenalties: r.EPG_Pending_Penalties__c,
      pendingFines: r.EPG_Pending_Fines__c,
      totalPenalties: r.EPG_License__r?.Total_Penalty_Amount__c,
      form9Penalties: r.EPG_License__r?.EPG_Form_9_penalty_charges__c,
      renewalPenalty: r.EPG_License__r?.Total_License_Renewal_Penalty__c,
      nonCompliance: r.EPG_License__r?.Total_Non_Compliance_Penalties__c,
      totalDue: r.EPG_License__r?.EPG_Pending_Amount_Including_Penalties__c,
      totalLevy: r.EPG_License__r?.EPG_Total_Levy_Amount__c,
    }),
    contacts: ((r.Contacts?.records ?? []) as Record<string, any>[]).map((c) => ({
      firstName: c.FirstName ?? undefined,
      lastName: c.LastName ?? undefined,
      email: c.Email ?? undefined,
      phone: c.Phone ?? undefined,
      emiratesId: c.EPG_Emirates_Id__c ?? c.LegalEntity_Profile_Person_EmiratesID__c ?? undefined,
      designations: String(c.EPG_Designation__c ?? "").split(";").map((s) => s.trim()).filter(Boolean),
    })),
  };
}

/**
 * Company profile by trade licence number.
 *
 * NOTE: a licence number can match MORE THAN ONE Account — branches carry the
 * same number as their parent (the vendor's own Form 9 notes say a filing is
 * always against the main licensed company, never a branch). Their
 * AccountByLicense Apex resource applies that rule, but our integration user is
 * not granted that class yet (403), so every match is returned and the caller
 * must not silently assume the first one.
 */
export async function companyByTradeLicense(
  agentId: string,
  env: EnvKey,
  tradeLicenseNumber: string
): Promise<EpglCompany[]> {
  const v = soqlLiteral(assertShape(tradeLicenseNumber, LICENCE_NO, "trade licence number"));
  const rows = await query<Record<string, any>>(
    agentId, env,
    `SELECT ${COMPANY_FIELDS} FROM Account WHERE EPG_Trade_license_no__c = '${v}'`
  );
  return rows.map(toCompany);
}

/**
 * Company profile for the person signed in, found by their Emirates ID.
 *
 * Salesforce confirmed the gap and the field: "sign-in gives us the customer's
 * Emirates ID rather than a trade license number, so we can't yet identify the
 * company from the signed-in user. Contacts already carry EPG_Emirates_ID__c."
 * That last sentence is what makes this buildable without waiting — the field is
 * already there, so the join is ours to write.
 *
 * Matched through Contact rather than Account, because the Emirates ID belongs to
 * a PERSON: the same individual can appear on several companies, so this returns
 * every Account they are a contact on and the caller must let them choose rather
 * than assume the first.
 *
 * Both spellings are queried. An Emirates ID is written 784-YYYY-NNNNNNN-C by
 * people and often stored as 15 bare digits, and matching only the form the
 * customer happened to sign in with would report "no company" for a customer
 * whose record is perfectly good.
 */
export async function companyByEmiratesId(
  agentId: string,
  env: EnvKey,
  emiratesId: string
): Promise<EpglCompany[]> {
  const digits = String(emiratesId ?? "").replace(/\D/g, "");
  if (!/^\d{15}$/.test(digits)) throw new Error("Emirates ID is not in an accepted format");
  const dashed = `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7, 14)}-${digits.slice(14)}`;
  const rows = await query<Record<string, any>>(
    agentId, env,
    `SELECT ${COMPANY_FIELDS} FROM Account WHERE Id IN ` +
      `(SELECT AccountId FROM Contact WHERE EPG_Emirates_Id__c IN ('${soqlLiteral(digits)}', '${soqlLiteral(dashed)}'))`
  );
  return rows.map(toCompany);
}

/** Company profile by Salesforce Account id. */
export async function companyByAccountId(
  agentId: string,
  env: EnvKey,
  accountId: string
): Promise<EpglCompany | null> {
  const v = soqlLiteral(assertShape(accountId, SF_ID, "account id"));
  const rows = await query<Record<string, any>>(
    agentId, env,
    `SELECT ${COMPANY_FIELDS} FROM Account WHERE Id = '${v}'`
  );
  return rows.length ? toCompany(rows[0]!) : null;
}

/**
 * Quarterly Form 9 submissions for a company, newest first.
 *
 * Form 9 is what IDEP files into Salesforce each quarter, so these ARE the
 * quarterly figures FB-1269 asked for. `EPG_License__c` is selected deliberately:
 * it is the licence record id the renewal finance rows require, and the vendor's
 * example query omits it in favour of the licence name.
 */
export async function form9ByAccountId(
  agentId: string,
  env: EnvKey,
  accountId: string,
  limit = 12
): Promise<EpglForm9Quarter[]> {
  const v = soqlLiteral(assertShape(accountId, SF_ID, "account id"));
  const n = Math.min(Math.max(Math.trunc(limit), 1), 50);
  const rows = await query<Record<string, any>>(
    agentId, env,
    "SELECT Id, Name, EPG_Year__c, Quarter__c, EPG_Status__c, EPG_Approval_Status__c, EPG_Submitted_Date__c, " +
    "EPG_License__c, EPG_License__r.Name, EPG_License_Start_Date__c, EPG_License_End_Date__c, " +
    "EPG_Postal_License_Number__c, EPG_Total_Revenue__c, EPG_Total_Revenue_for_Leviable_Services__c, " +
    "Total_Revenue_for_Non_Leviable_Services__c, EPG_Calculated_Levy_Amount__c, " +
    "EPG_Due_Fees_for_the_period__c, EPG_Amount_Paid__c, Payable_Balance_For_Customer__c " +
    `FROM EPG_Form_9__c WHERE EPG_Company_Name__c = '${v}' ` +
    `ORDER BY EPG_Year__c DESC, Quarter__c DESC LIMIT ${n}`
  );
  return rows.map((r) => ({
    name: r.Name ?? undefined,
    year: r.EPG_Year__c ?? undefined,
    quarter: r.Quarter__c ?? undefined,
    status: r.EPG_Status__c ?? undefined,
    approvalStatus: r.EPG_Approval_Status__c ?? undefined,
    submittedDate: r.EPG_Submitted_Date__c ?? undefined,
    licenseRecordId: r.EPG_License__c ?? undefined,
    licenseName: r.EPG_License__r?.Name ?? undefined,
    licenseStartDate: r.EPG_License_Start_Date__c ?? undefined,
    licenseEndDate: r.EPG_License_End_Date__c ?? undefined,
    postalLicenseNumber: r.EPG_Postal_License_Number__c ?? undefined,
    totalRevenue: r.EPG_Total_Revenue__c ?? undefined,
    leviableRevenue: r.EPG_Total_Revenue_for_Leviable_Services__c ?? undefined,
    nonLeviableRevenue: r.Total_Revenue_for_Non_Leviable_Services__c ?? undefined,
    calculatedLevy: r.EPG_Calculated_Levy_Amount__c ?? undefined,
    dueFees: r.EPG_Due_Fees_for_the_period__c ?? undefined,
    amountPaid: r.EPG_Amount_Paid__c ?? undefined,
    payableBalance: r.Payable_Balance_For_Customer__c ?? undefined,
  }));
}

/* ------------------------------------------------------------------------- *
 * Penalties, itemised — and which of them a renewal may actually charge.
 * ------------------------------------------------------------------------- */

export interface EpglPenalty {
  id: string;
  name?: string;
  /** "Form-9 Non Submission" | "Missing transaction" | "Non Compliance" | "Renewal" */
  type?: string;
  quarter?: string;
  year?: string;
  amount: number;
  /** Draft | Approved | Cancelled | On Hold | Rejected | Paid | Submitted For Approval */
  status?: string;
  /** Draft | Open | Paid | Under verification | Cancelled | Rejected */
  paymentStatus?: string;
  licenseNumber?: string;
}

/**
 * The penalties recorded against a company, newest first.
 *
 * Read per company rather than taken from the rollups, because the rollups
 * cannot say WHICH penalties they are made of and the charge depends on exactly
 * that — one approved and one still in Draft roll up into the same number.
 */
export async function penaltiesForAccount(
  agentId: string,
  env: EnvKey,
  accountId: string,
  limit = 50
): Promise<EpglPenalty[]> {
  const v = soqlLiteral(assertShape(accountId, SF_ID, "account id"));
  const n = Math.min(Math.max(Math.trunc(limit), 1), 200);
  const rows = await query<Record<string, any>>(
    agentId, env,
    "SELECT Id, Name, EPG_Penalty_type__c, EPG_Quarter__c, EPG_Year__c, EPG_Penalty_amount__c, " +
    "EPG_Penalty_Status__c, EPG_Payment_Status__c, EPG_LicenseNumber__c " +
    `FROM EPG_Penalty__c WHERE EPG_Company__c = '${v}' ORDER BY CreatedDate DESC LIMIT ${n}`
  );
  return rows.map((r) => ({
    id: String(r.Id),
    name: r.Name ?? undefined,
    type: r.EPG_Penalty_type__c ?? undefined,
    quarter: r.EPG_Quarter__c ?? undefined,
    year: r.EPG_Year__c ?? undefined,
    amount: typeof r.EPG_Penalty_amount__c === "number" ? r.EPG_Penalty_amount__c : 0,
    status: r.EPG_Penalty_Status__c ?? undefined,
    paymentStatus: r.EPG_Payment_Status__c ?? undefined,
    licenseNumber: r.EPG_LicenseNumber__c ?? undefined,
  }));
}

/**
 * WHICH PENALTIES A RENEWAL MAY CHARGE FOR.
 *
 * Emre's decision, 15 September: charge the approved ones, state the rest.
 *
 * `EPG_Penalty_Status__c` must be exactly "Approved". The picklist also holds
 * Draft, On Hold, Submitted For Approval, Rejected, Cancelled and Paid; only
 * one of those is a penalty EPGL have decided is owed, and charging a customer
 * for a figure their own regulator has not approved is not a thing to do by
 * inference.
 *
 * `EPG_Is_CEO_Approved__c` is deliberately NOT part of the gate. It reads false
 * on all 223 approved penalties in their org — measured, not assumed — so
 * requiring it would collect nothing, ever, while looking like it worked.
 *
 * The PAYMENT status then decides whether it is still owed. Paid is done.
 * Cancelled and Rejected are not owed. "Under verification" means money is
 * already in flight against it, and charging that again is a double charge —
 * the one outcome here worse than under-collecting. Draft, Open and an empty
 * value are outstanding.
 */
const CHARGEABLE_PAYMENT_STATE = new Set(["draft", "open", ""]);

export interface PenaltySplit {
  /** Approved and still owed — added to the renewal charge. */
  chargeable: EpglPenalty[];
  chargeableTotal: number;
  /** Real, outstanding, and NOT approved yet — stated, never charged. */
  pending: EpglPenalty[];
  pendingTotal: number;
}

export function splitPenalties(list: EpglPenalty[]): PenaltySplit {
  const chargeable: EpglPenalty[] = [];
  const pending: EpglPenalty[] = [];
  for (const p of list) {
    if (!(p.amount > 0)) continue;
    const pay = String(p.paymentStatus ?? "").trim().toLowerCase();
    if (!CHARGEABLE_PAYMENT_STATE.has(pay)) continue; // paid, cancelled, rejected, in flight
    const status = String(p.status ?? "").trim().toLowerCase();
    if (status === "approved") chargeable.push(p);
    else if (status === "draft" || status === "on hold" || status === "submitted for approval") pending.push(p);
    // Cancelled, Rejected and Paid are neither owed nor pending.
  }
  const sum = (xs: EpglPenalty[]) => Math.round(xs.reduce((t, x) => t + x.amount, 0) * 100) / 100;
  return { chargeable, chargeableTotal: sum(chargeable), pending, pendingTotal: sum(pending) };
}

/** "Form 9 non-submission, Q1 2026" — what a line on the summary should read. */
export function penaltyLabel(p: EpglPenalty): string {
  const kind = p.type ?? p.name ?? "Penalty";
  const period = [p.quarter, p.year].filter(Boolean).join(" ");
  return period ? `${kind} (${period})` : kind;
}

/**
 * What to tell the agent about the penalties, given the split.
 *
 * Two lists, and the difference between them is the whole point: one is added
 * to what the customer pays, the other is stated and not charged. Saying so in
 * the same breath is what stops "you owe 23,000" appearing beside a card for
 * 118,700.
 *
 * The chargeable total is named but NOT added to the licence fee here — the
 * server does that arithmetic when the payment is opened, and a model that has
 * been handed a grand total will quote it in the summary whether or not it
 * matches what the gateway was given.
 */
export function penaltyNotice(split: PenaltySplit | null, opts: { collecting?: boolean } = {}): string | null {
  if (!split || (!split.chargeable.length && !split.pending.length)) return null;
  const collecting = opts.collecting !== false;
  const out: string[] = [];
  if (split.chargeable.length) {
    out.push(
      `PENALTIES EPGL HAVE APPROVED AND ARE STILL OWED — AED ${split.chargeableTotal.toLocaleString("en-AE")} in total:`
    );
    for (const p of split.chargeable) out.push(`  - ${penaltyLabel(p)}: AED ${p.amount.toLocaleString("en-AE")}`);
    out.push(
      collecting
        ? "THESE ARE ADDED TO THE RENEWAL PAYMENT. Tell the customer BEFORE they pay: give the licence fee, then these as separate lines with what each is for, then the total. " +
            "The payment card is built server-side and already includes them, so quote the same figures — do NOT work out your own total from other numbers, and do NOT open the payment without having said what is in it."
        : "THESE ARE NOT BEING COLLECTED IN THIS PAYMENT. Say what is outstanding and what each amount is for, then say plainly that the payment here covers the licence fee and that EPGL will confirm the penalties separately. " +
            "Do NOT add them to the figure on the payment card, and do NOT tell the customer the renewal settles them."
    );
  }
  if (split.pending.length) {
    out.push(
      `PENALTIES NOT YET APPROVED — AED ${split.pendingTotal.toLocaleString("en-AE")}, NOT charged and NOT part of the total:`
    );
    for (const p of split.pending) out.push(`  - ${penaltyLabel(p)}: AED ${p.amount.toLocaleString("en-AE")}`);
    out.push(
      "Say these are on their record but still going through EPGL's approval, so they are not being collected now and EPGL will be in touch about them. Never add them to the total and never imply the renewal settles them."
    );
  }
  return out.join("\n");
}
