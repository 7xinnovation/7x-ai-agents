/**
 * EPGL 2.0: what their New Regulation org already knows, read rather than asked.
 *
 * Two things the applicant was being asked for that EPGL's own org can answer
 * (tester round, 18 and 24 November 2026):
 *
 * FB-2386 — THE REGION. EPG_Region__c is a RESTRICTED picklist that depends on
 * EPG_Emirates__c. "Deira" is not on Dubai's list (Al Khabaisi, Muteena, Port
 * Said and sixty-six more are), and the composite runs allOrNone, so one wrong
 * region rolled back the whole application — three times in one conversation,
 * each followed by "what area is your office in?" while the model guessed
 * ("Deira", "Al Muteena", "Deira" again) until "Muteena" happened to fit. The
 * list is read from their describe here, and the value is matched to it before
 * anything is sent.
 *
 * FB-2388 — THE CEP LICENCE HOLDER. A company applying for a permit said it
 * already holds a CEP licence, typed the number, and was then asked for its
 * trade licence, partners' passports and Emirates IDs and the rest as if it were
 * new. EPGL's org holds the licence (EPG_License__c, numbered) and the company
 * it was issued to, with its owners. Looked up by the number they typed.
 *
 * Reads only. The token is the New Regulation integration's own
 * (lib/epgl20Payment).
 */
import type { EnvKey } from "./integrations";
import { epgl20Get } from "./epgl20Payment";
import { EPGL_REGIONS_SNAPSHOT } from "./epglRegionsSnapshot";

const API = "/services/data/v60.0";

// ---------------------------------------------------------------------------
// Regions (FB-2386)
// ---------------------------------------------------------------------------

export type RegionTable = Record<string, string[]>;

const regionCache = new Map<string, { at: number; table: RegionTable }>();
const REGION_TTL_MS = 6 * 60 * 60_000;

/** Salesforce's dependent-picklist bitmap: is controlling value `i` set? */
function validFor(bitmap: string, i: number): boolean {
  const b = Buffer.from(bitmap, "base64");
  return ((b[i >> 3] ?? 0) & (0x80 >> (i % 8))) !== 0;
}

/** Their emirate → regions table, live from the describe; the snapshot if that fails. */
/**
 * `via` names the org: "newlaw" is EPGL 2.0's New Regulation integration;
 * "1x" is EPGL 1.0's own (production's epro.my.salesforce.com), whose
 * submissions met the same restricted picklist on 7 December (FB-2506) —
 * "Deira" and "Port Saeed" rolled back twelve of the testers' applications.
 */
export async function regionTable(agentId: string, env: EnvKey, via: "newlaw" | "1x" = "newlaw"): Promise<RegionTable> {
  const key = `${agentId}:${env}:${via}`;
  const hit = regionCache.get(key);
  if (hit && Date.now() - hit.at < REGION_TTL_MS) return hit.table;
  try {
    const r =
      via === "1x"
        ? await (await import("./epglRead")).epglGet(agentId, env, "/sobjects/Account/describe", "epgl_account_describe")
        : await epgl20Get(agentId, env, `${API}/sobjects/Account/describe`, "epgl_newlaw_account_describe");
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const d = JSON.parse(r.text) as { fields?: { name: string; picklistValues?: { value: string; active: boolean; validFor?: string | null }[] }[] };
    const emirates = (d.fields ?? []).find((f) => f.name === "EPG_Emirates__c")?.picklistValues ?? [];
    const regions = (d.fields ?? []).find((f) => f.name === "EPG_Region__c")?.picklistValues ?? [];
    const table: RegionTable = {};
    for (const v of regions) {
      if (!v.active || !v.validFor) continue;
      emirates.forEach((e, i) => {
        if (validFor(v.validFor!, i)) (table[e.value] ??= []).push(v.value);
      });
    }
    if (!Object.keys(table).length) throw new Error("no regions in the describe");
    regionCache.set(key, { at: Date.now(), table });
    return table;
  } catch {
    return EPGL_REGIONS_SNAPSHOT;
  }
}

/** Lower-case letters and digits, "al-"/"al " and punctuation folded away. */
const fold = (s: string) =>
  s
    .toLowerCase()
    .replace(/['\u2019`]/g, "")
    .replace(/\b(al|el)[\s-]+/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Their spelling of an emirate: "Abu Dhabi" is "Abudhabi", "Fujairah" is
 * "Al Fujairah", "Ras Al Khaimah" is "Ras Al-Khaimah". Undefined when nothing fits.
 */
export function matchEmirate(raw: unknown, table: RegionTable): string | undefined {
  const v = fold(String(raw ?? ""));
  if (!v) return undefined;
  const names = Object.keys(table);
  return names.find((n) => fold(n) === v) ?? names.find((n) => fold(n).replace(/ /g, "") === v.replace(/ /g, ""));
}

export interface RegionMatch {
  /** The value to send, exactly as their picklist spells it. */
  value?: string;
  /** Where it came from: the region given, or a region named in the address. */
  from?: "region" | "address";
  /** The emirate's full list, for asking when nothing matched. */
  options: string[];
  emirate?: string;
}

/**
 * The region to send, matched to their list for that emirate.
 *
 * The region as given first, case and "Al" aside ("Al Muteena" is their
 * "Muteena"). Then any of their regions named in the address — a Dubai trade
 * licence prints "Deira - Al Khabaisi", and Deira is not on the list but Al
 * Khabaisi is. The longest name wins, so "Industrial Area 18" beats "Industrial
 * Area". Nothing is guessed beyond that: no match means the applicant is asked,
 * once, with the list.
 */
export function matchRegion(emirateRaw: unknown, regionRaw: unknown, hints: unknown[], table: RegionTable): RegionMatch {
  const emirate = matchEmirate(emirateRaw, table);
  const options = emirate ? table[emirate] ?? [] : [];
  if (!options.length) return { options, emirate };
  const region = fold(String(regionRaw ?? ""));
  if (region) {
    const exact = options.find((o) => fold(o) === region);
    if (exact) return { value: exact, from: "region", options, emirate };
  }
  const text = ` ${hints.map((h) => fold(String(h ?? ""))).filter(Boolean).join(" | ")} ${region} `;
  const named = options
    .filter((o) => fold(o).length >= 3 && text.includes(` ${fold(o)} `))
    .sort((a, b) => fold(b).length - fold(a).length);
  if (named.length) return { value: named[0], from: "address", options, emirate };
  return { options, emirate };
}

// ---------------------------------------------------------------------------
// The CEP licence holder (FB-2388)
// ---------------------------------------------------------------------------

export interface LicenceHolder {
  accountId: string;
  licenceNumber: string;
  status: string | null;
  active: boolean;
  expiry: string | null;
  product: string | null;
  companyName: string | null;
  companyNameAr: string | null;
  tradeLicenceNumber: string | null;
  tradeLicenceExpiry: string | null;
  emirate: string | null;
  region: string | null;
  regulator: string | null;
  owners: { name: string; idType: string | null; id: string | null; nationality: string | null }[];
}

/** A licence number as their org stores it: a whole number ("15"), whatever they typed around it. */
export function licenceNumberOf(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "").replace(/^0+(?=\d)/, "");
  return digits && digits.length <= 12 ? digits : null;
}

/**
 * The company holding CEP licence `number` in EPGL's register, or null when
 * there is none. Throws only when the register cannot be read, so a caller can
 * tell "not found" from "could not look".
 */
export async function licenceHolder(agentId: string, env: EnvKey, number: unknown): Promise<LicenceHolder | null> {
  const n = licenceNumberOf(number);
  if (!n) return null;
  const soql =
    "SELECT Id, Name, EPG_Company_Name_Arabic__c, EPG_Trade_license_no__c, EPG_Trade_license_Expiry_date__c, EPG_Emirates__c, " +
    "EPG_Region__c, EPG_Regulator__c, EPG_License__r.EPG_License_Number__c, EPG_License__r.License_status__c, " +
    "EPG_License__r.EPG_License_Expiry_date__c, EPG_License__r.License_Product__r.Name, " +
    "(SELECT Owner_Name_EN__c, Identifier_Type__c, Identifier__c, Nationality__c FROM Beneficial_Owners__r) " +
    `FROM Account WHERE EPG_License__r.EPG_License_Number__c = ${n} LIMIT 2`;
  const r = await epgl20Get(agentId, env, `${API}/query?q=${encodeURIComponent(soql)}`, "epgl_newlaw_licence_holder");
  if (r.status !== 200) throw new Error(`EPGL register lookup failed (HTTP ${r.status})`);
  const rec = (JSON.parse(r.text) as { records?: Record<string, any>[] }).records?.[0];
  if (!rec) return null;
  const lic = rec.EPG_License__r ?? {};
  const status = lic.License_status__c ?? null;
  return {
    accountId: rec.Id,
    licenceNumber: n,
    status,
    active: /^active$/i.test(String(status ?? "")),
    expiry: lic.EPG_License_Expiry_date__c ?? null,
    product: lic.License_Product__r?.Name ?? null,
    companyName: rec.Name ?? null,
    companyNameAr: rec.EPG_Company_Name_Arabic__c ?? null,
    tradeLicenceNumber: rec.EPG_Trade_license_no__c ?? null,
    tradeLicenceExpiry: rec.EPG_Trade_license_Expiry_date__c ?? null,
    emirate: rec.EPG_Emirates__c ?? null,
    region: rec.EPG_Region__c ?? null,
    regulator: rec.EPG_Regulator__c ?? null,
    owners: ((rec.Beneficial_Owners__r?.records ?? []) as Record<string, any>[]).map((o) => ({
      name: String(o.Owner_Name_EN__c ?? "").trim(),
      idType: o.Identifier_Type__c ?? null,
      id: o.Identifier__c ?? null,
      nationality: o.Nationality__c ?? null,
    })).filter((o) => o.name),
  };
}

/** Case keys the holder fills. Recorded by the server; the model never writes them. */
export const HOLDER_ACCOUNT_KEY = "__cep_holder_account_id";
export const HOLDER_VERIFIED_KEY = "cep_holder_verified";

/**
 * The case values a found holder supplies. Company facts and owners only —
 * the CEP licence number is already on the case, and nothing here overwrites
 * a value the applicant's own documents gave.
 */
export function holderCaseValues(h: LicenceHolder, data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { [HOLDER_ACCOUNT_KEY]: h.accountId, [HOLDER_VERIFIED_KEY]: true };
  const fill = (k: string, v: unknown) => {
    const cur = data[k];
    if (v !== null && v !== undefined && String(v).trim() !== "" && (cur === undefined || cur === null || String(cur).trim() === "")) out[k] = v;
  };
  fill("company_name", h.companyName);
  fill("company_name_ar", h.companyNameAr);
  fill("trade_license_number", h.tradeLicenceNumber);
  fill("license_expiry_date", h.tradeLicenceExpiry);
  fill("emirate", h.emirate);
  fill("region", h.region);
  fill("regulator", h.regulator);
  const owner = h.owners[0];
  if (owner) {
    fill("owner_name", owner.name);
    fill("owner_nationality", owner.nationality);
    if (/emirates/i.test(String(owner.idType ?? ""))) fill("owner_emirates_id", owner.id);
    else if (/passport/i.test(String(owner.idType ?? ""))) fill("owner_passport_no", owner.id);
  }
  return out;
}

/** Case fields whose text may name the region: the address as read off the trade licence. */
const ADDRESS_HINTS = ["address_street", "address_geo", "region", "po_box", "billing_street", "billing_area"];

/**
 * The create's Account item(s), their emirate and region matched to the list.
 *
 * `refusal` is set when a region is present (or required) and nothing fits —
 * the call is then not made, and the model is handed the list to ask from ONCE.
 */
export async function withEpglRegion(
  input: Record<string, unknown> | undefined,
  agentId: string,
  env: EnvKey,
  data: Record<string, unknown>,
  via: "newlaw" | "1x" = "newlaw"
): Promise<{ input: Record<string, unknown> | undefined; changed: string[]; refusal?: string }> {
  const body = (input?.body ?? null) as Record<string, unknown> | null;
  const items = Array.isArray(body?.compositeRequest) ? (body!.compositeRequest as Record<string, unknown>[]) : [];
  const accounts = items.filter((i) => /\/sobjects\/Account$/i.test(String(i?.url ?? "")) && i.body && typeof i.body === "object");
  if (!accounts.length) return { input, changed: [] };
  const table = await regionTable(agentId, env, via);
  const changed: string[] = [];
  const next = accounts.map((item) => {
    const row = { ...(item.body as Record<string, unknown>) };
    const em = matchEmirate(row.EPG_Emirates__c ?? data.emirate, table);
    if (em && row.EPG_Emirates__c !== em) {
      changed.push(`emirate ${JSON.stringify(row.EPG_Emirates__c ?? null)} → ${em}`);
      row.EPG_Emirates__c = em;
    }
    const hints = [row.BillingStreet, row.HQ_Address__c, ...ADDRESS_HINTS.map((k) => data[k])];
    const m = matchRegion(row.EPG_Emirates__c, row.EPG_Region__c ?? data.region, hints, table);
    return { item, row, m };
  });
  const unmatched = next.find((n) => n.m.options.length && !n.m.value);
  if (unmatched) {
    const given = String(unmatched.row.EPG_Region__c ?? data.region ?? "").trim();
    return {
      input,
      changed,
      refusal:
        `NOTHING WAS SENT, AND NOTHING IS WRONG WITH THE APPLICATION. EPGL only accept a region from their own list for ${unmatched.m.emirate}, ` +
        `and ${given ? `"${given}" is not on it` : "no region was given"}, nor does the address name one. ` +
        `Their list for ${unmatched.m.emirate}: ${unmatched.m.options.join(", ")}. ` +
        `Ask the applicant ONCE, in one short sentence, which of these their registered office is in — offer as buttons the few that fit what ` +
        `their trade licence address says (never more than six), and tell them they can type another from the list. Record their answer with ` +
        `collect_field(region, <the name exactly as listed>) and submit again. Do NOT call it an error, do NOT say EPGL refused anything, and do ` +
        `NOT ask again once they have chosen from this list.`,
    };
  }
  for (const n of next) {
    if (n.m.value && n.row.EPG_Region__c !== n.m.value) {
      changed.push(`region ${JSON.stringify(n.row.EPG_Region__c ?? null)} → ${n.m.value} (from the ${n.m.from})`);
      n.row.EPG_Region__c = n.m.value;
    }
  }
  if (!changed.length) return { input, changed };
  const replaced = new Map(next.map((n) => [n.item, { ...n.item, body: n.row }]));
  return {
    input: { ...input, body: { ...body, compositeRequest: items.map((i) => replaced.get(i) ?? i) } },
    changed,
  };
}
