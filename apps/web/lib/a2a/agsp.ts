/**
 * AGSP — verifying the government platform's calls, from the ENTITY side.
 *
 * Mira (the master agent) calls this service over A2A on behalf of a citizen.
 * Two separate proofs arrive, and this module is where the entity checks both,
 * which is the whole of the question the programme keeps asking: "is proper
 * token verification happening on your side?". It is, here.
 *
 *   1. CLIENT PROOF — "is the caller really Mira?". Mira authenticates to our
 *      OAuth token endpoint with a signed `client_assertion` (private_key_jwt,
 *      EdDSA) and a DPoP header, and we issue a DPoP-BOUND access token. Every
 *      later agent call carries that token plus a fresh DPoP proof, so a stolen
 *      token is useless without Mira's key.
 *   2. IDENTITY PROOF — "which citizen, at which UAE PASS level, and did they
 *      consent?". A Mira-issued identity token (a compact EdDSA JWS,
 *      `typ: agsp-identity+jws`) rides in the message metadata. We verify it
 *      against Mira's published JWKS and bind it to THIS message (nonce =
 *      messageId, cid = contextId) so it cannot be replayed into another turn.
 *
 * FAIL CLOSED. With no AGSP issuer/audience/client configured, `agspConfig()`
 * returns null and none of this runs — the doorway keeps its own OAuth2 and
 * API-key schemes for the developer sandbox, untouched. When it IS configured,
 * a token that fails any check grants no session; the task then answers
 * TASK_STATE_AUTH_REQUIRED, which is the citizen being asked to sign in again,
 * never an error that leaks which check failed.
 *
 * The protocol is published at https://developers.miraai.ae (AGSP v2.2,
 * 15 December 2026). A few wire details are confirmed only against that spec and
 * are marked PENDING CONFIRMATION until the conformance kit / a live Mira
 * endpoint settles them: the `jkt` thumbprint algorithm (implemented as RFC 7638,
 * the universal default) and the DPoP nonce-challenge error strings (not yet
 * enforced — the challenge is optional in the spec).
 *
 * The verify functions take an injectable key resolver so the test suite proves
 * every branch with locally generated Ed25519 keys and no network.
 */
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { trackedFetch } from "@/lib/apiCallLog";
import { log } from "@/lib/logger";
import { derivedSecret, signJwt, verifyJwt, type JwtClaims } from "@/lib/developer/jwt";

// --------------------------------------------------------------------------
// Configuration — fail closed when absent.
// --------------------------------------------------------------------------

export interface AgspConfig {
  /** The Mira issuer this deployment trusts, pinned. Also the JWKS origin. */
  issuer: string;
  /** Our agent's audience value, as agreed with Mira (the agent's public origin). */
  audience: string;
  /** Mira's identity-signing keys: {issuer}/.well-known/agsp/jwks.json. */
  identityJwksUrl: string;
  /** Mira's client-signing keys: {issuer}/.well-known/agsp/client-jwks.json. */
  clientJwksUrl: string;
  /** The client id the entity issued to Mira (iss == sub of the client assertion). */
  clientId: string;
  /** Our token endpoint's public URL — the `aud` of the client assertion, and its DPoP htu. */
  tokenUrl: string;
  /** The minimum UAE PASS assurance level a protected step needs, or null to accept any. */
  requiredUserType: "SOP2" | "SOP3" | null;
  /** The A2A agent keys the Mira caller is allowed to address. */
  agentKeys: string[];
}

/** The known UAT issuers, by name, so AGSP_ENV can select one without a full URL. */
const KNOWN_ISSUERS: Record<string, string> = {
  "aws-uat": "https://api.dev.1ae.dev",
  "fednet-uat": "https://api.miraai.ae",
};

const trimEnd = (s: string) => s.replace(/\/+$/, "");

/**
 * The AGSP configuration from the environment, or null when AGSP is off.
 *
 * Minimum to switch it on: an issuer (a known name or a URL), the audience Mira
 * was given for this agent, and the client id issued to Mira.
 */
export function agspConfig(env: NodeJS.ProcessEnv = process.env): AgspConfig | null {
  const issuerRaw = env.AGSP_ISSUER?.trim() || (env.AGSP_ENV ? KNOWN_ISSUERS[env.AGSP_ENV.trim().toLowerCase()] : undefined);
  const audience = env.AGSP_AUDIENCE?.trim();
  const clientId = env.AGSP_CLIENT_ID?.trim();
  if (!issuerRaw || !audience || !clientId) return null;
  const issuer = trimEnd(issuerRaw);
  const userType = env.AGSP_REQUIRED_USERTYPE?.trim().toUpperCase();
  return {
    issuer,
    audience: trimEnd(audience),
    identityJwksUrl: env.AGSP_IDENTITY_JWKS_URL?.trim() || `${issuer}/.well-known/agsp/jwks.json`,
    clientJwksUrl: env.AGSP_CLIENT_JWKS_URL?.trim() || `${issuer}/.well-known/agsp/client-jwks.json`,
    clientId,
    tokenUrl: trimEnd(env.AGSP_TOKEN_URL?.trim() || `${env.PUBLIC_APP_URL ?? env.NEXT_PUBLIC_DIALOG_HOST ?? ""}/a2a/oauth/token`),
    requiredUserType: userType === "SOP2" || userType === "SOP3" ? userType : null,
    agentKeys: (env.AGSP_AGENT_KEYS?.trim() || "nxn-dialog")
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

// --------------------------------------------------------------------------
// base64url, JWS parsing, Ed25519.
// --------------------------------------------------------------------------

const b64urlToBuf = (s: string): Buffer => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
const b64url = (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url");

export interface Jwk {
  kty?: string;
  crv?: string;
  x?: string;
  kid?: string;
  alg?: string;
  use?: string;
  [k: string]: unknown;
}

interface ParsedJws {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: Buffer;
  signature: Buffer;
}

/** Split and decode a compact JWS. Never throws: a malformed token is a failed parse. */
function parseJws(token: string): ParsedJws | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  try {
    const header = JSON.parse(b64urlToBuf(h).toString("utf8")) as Record<string, unknown>;
    const payload = JSON.parse(b64urlToBuf(p).toString("utf8")) as Record<string, unknown>;
    return { header, payload, signingInput: Buffer.from(`${h}.${p}`, "utf8"), signature: b64urlToBuf(s) };
  } catch {
    return null;
  }
}

/** An Ed25519 public key from its JWK, or null if the JWK is not a usable OKP key. */
function okpKey(jwk: Jwk): KeyObject | null {
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") return null;
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  } catch {
    return null;
  }
}

/** Verify an Ed25519 signature over the signing input. */
function edOk(signingInput: Buffer, signature: Buffer, key: KeyObject): boolean {
  try {
    return cryptoVerify(null, signingInput, key, signature);
  } catch {
    return false;
  }
}

/**
 * RFC 7638 thumbprint of an Ed25519 JWK, base64url(SHA-256). The member set and
 * order are fixed by the RFC: for OKP, exactly crv, kty, x, sorted.
 *
 * PENDING CONFIRMATION that Mira computes `jkt`/`cnf.jkt` this way (the spec names
 * the thumbprint but not the algorithm; RFC 7638 is the only standard one).
 */
export function jwkThumbprint(jwk: Jwk): string | null {
  if (jwk.kty !== "OKP" || typeof jwk.crv !== "string" || typeof jwk.x !== "string") return null;
  const canonical = `{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}"}`;
  return b64url(createHash("sha256").update(canonical).digest());
}

// --------------------------------------------------------------------------
// JWKS fetch + cache (<= 300s, refetch once on an unknown kid).
// --------------------------------------------------------------------------

const JWKS_TTL_MS = 300_000;
const jwksCache = new Map<string, { at: number; keys: Jwk[] }>();

async function fetchJwks(url: string): Promise<Jwk[]> {
  const res = await trackedFetch(url, { headers: { Accept: "application/json" } }, { integration: "Mira AGSP", tool: "agsp_jwks" });
  if (!res.ok) throw new Error(`JWKS ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  if (!Array.isArray(body.keys)) throw new Error("JWKS has no keys array");
  return body.keys;
}

export type KeyResolver = (url: string, kid: string | undefined) => Promise<Jwk | null>;

/** The production resolver: cached JWKS, one forced refetch on an unknown kid. */
export const defaultKeyResolver: KeyResolver = async (url, kid) => {
  const pick = (keys: Jwk[]): Jwk | null => (kid ? keys.find((k) => k.kid === kid) ?? null : keys[0] ?? null);
  const hit = jwksCache.get(url);
  if (hit && Date.now() - hit.at < JWKS_TTL_MS) {
    const found = pick(hit.keys);
    if (found) return found;
    // Unknown kid on a warm cache: refetch once in case the key set rotated.
  }
  try {
    const keys = await fetchJwks(url);
    jwksCache.set(url, { at: Date.now(), keys });
    return pick(keys);
  } catch (e) {
    log.warn("agsp_jwks_fetch_failed", { url, error: (e as Error).message });
    return hit ? pick(hit.keys) : null;
  }
};

// --------------------------------------------------------------------------
// Replay caches (keep each accepted jti until it expires).
// --------------------------------------------------------------------------

const seenJti = new Map<string, number>();
/** Record a jti until `expEpochS`; returns false if it was already seen (replay). */
function freshJti(namespace: string, jti: string, expEpochS: number): boolean {
  const now = Date.now();
  if (seenJti.size > 10_000) for (const [k, exp] of seenJti) if (exp < now) seenJti.delete(k);
  const key = `${namespace}:${jti}`;
  if ((seenJti.get(key) ?? 0) > now) return false;
  seenJti.set(key, expEpochS * 1000);
  return true;
}

// --------------------------------------------------------------------------
// 1. Identity token.
// --------------------------------------------------------------------------

export interface IdentityClaims {
  iss: string;
  aud: string;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
  userType: "SOP2" | "SOP3";
  nonce: string;
  cid: string;
  consent?: string;
  disclosed?: string[];
  /** Emirates ID (15 digits, no dashes) — only when disclosed by agreement with Mira. */
  idn?: string;
  fullnameEN?: string;
  fullnameAR?: string;
  [k: string]: unknown;
}

const IDENTITY_MAX_LIFETIME_S = 90;
const SKEW_S = 30;

export interface VerifyIdentityOptions {
  /** The messageId the token must be bound to (identity.nonce). */
  messageId?: string;
  /** The A2A contextId the token must be bound to (identity.cid). */
  contextId?: string;
  config?: AgspConfig | null;
  now?: number;
  getKey?: KeyResolver;
}

/**
 * Verify a Mira identity token in the order the spec fixes: key, signature,
 * iss/aud, exp/iat, nonce/cid, jti replay, userType. Returns the claims or a
 * reason. The reason is for OUR log, never for the caller.
 */
export async function verifyIdentityToken(
  jws: string,
  opts: VerifyIdentityOptions = {}
): Promise<{ ok: true; claims: IdentityClaims } | { ok: false; reason: string }> {
  const cfg = opts.config ?? agspConfig();
  if (!cfg) return { ok: false, reason: "AGSP not configured" };
  const getKey = opts.getKey ?? defaultKeyResolver;
  const nowS = Math.floor((opts.now ?? Date.now()) / 1000);

  const parsed = parseJws(jws);
  if (!parsed) return { ok: false, reason: "not a compact JWS" };
  const { header, payload } = parsed;

  if (header.alg !== "EdDSA") return { ok: false, reason: `alg ${String(header.alg)} not EdDSA` };
  if (header.typ !== "agsp-identity+jws") return { ok: false, reason: `typ ${String(header.typ)} not agsp-identity+jws` };

  const jwk = await getKey(cfg.identityJwksUrl, typeof header.kid === "string" ? header.kid : undefined);
  if (!jwk) return { ok: false, reason: "no signing key for kid" };
  const key = okpKey(jwk);
  if (!key) return { ok: false, reason: "signing key is not Ed25519" };
  if (!edOk(parsed.signingInput, parsed.signature, key)) return { ok: false, reason: "bad signature" };

  const c = payload as Partial<IdentityClaims>;
  if (c.iss !== cfg.issuer) return { ok: false, reason: `iss ${String(c.iss)} not pinned issuer` };
  const audOk = Array.isArray(c.aud) ? (c.aud as string[]).includes(cfg.audience) : c.aud === cfg.audience;
  if (!audOk) return { ok: false, reason: `aud ${String(c.aud)} not our audience` };

  if (typeof c.iat !== "number" || typeof c.exp !== "number") return { ok: false, reason: "iat/exp missing" };
  if (c.iat - SKEW_S > nowS) return { ok: false, reason: "issued in the future" };
  if (c.exp + SKEW_S < nowS) return { ok: false, reason: "expired" };
  if (c.exp - c.iat > IDENTITY_MAX_LIFETIME_S + SKEW_S) return { ok: false, reason: "lifetime over 90s" };

  if (typeof c.nonce !== "string" || !c.nonce) return { ok: false, reason: "no nonce" };
  if (opts.messageId !== undefined && c.nonce !== opts.messageId) return { ok: false, reason: "nonce != messageId" };
  if (typeof c.cid !== "string" || !c.cid) return { ok: false, reason: "no cid" };
  if (opts.contextId !== undefined && c.cid !== opts.contextId) return { ok: false, reason: "cid != contextId" };

  if (typeof c.jti !== "string" || !c.jti) return { ok: false, reason: "no jti" };
  if (!freshJti("identity", c.jti, c.exp)) return { ok: false, reason: "jti replay" };

  if (c.userType !== "SOP2" && c.userType !== "SOP3") return { ok: false, reason: `userType ${String(c.userType)} unknown` };
  if (cfg.requiredUserType === "SOP3" && c.userType !== "SOP3") return { ok: false, reason: "userType below SOP3" };

  if (typeof c.sub !== "string" || !c.sub) return { ok: false, reason: "no sub" };

  return { ok: true, claims: payload as unknown as IdentityClaims };
}

/** Does a verified token meet the assurance level a step needs, without re-reading config? */
export function meetsUserType(claims: IdentityClaims, need: "SOP2" | "SOP3"): boolean {
  if (need === "SOP2") return claims.userType === "SOP2" || claims.userType === "SOP3";
  return claims.userType === "SOP3";
}

// --------------------------------------------------------------------------
// 2. DPoP proof.
// --------------------------------------------------------------------------

const DPOP_MAX_AGE_S = 300;

export interface VerifyDpopOptions {
  /** The HTTP method of the request the proof is for. */
  htm: string;
  /** The PUBLIC request URL (no query, no fragment) the proof is for. */
  htu: string;
  /** The access token the proof must hash into `ath` — on agent calls, not on the token request. */
  accessToken?: string;
  now?: number;
}

/** Normalise an htu for comparison: drop query and fragment, trim a trailing slash. */
function normalizeHtu(url: string): string {
  try {
    const u = new URL(url);
    return trimEnd(`${u.origin}${u.pathname}`);
  } catch {
    return trimEnd(url.split("?")[0]!.split("#")[0]!);
  }
}

/**
 * Verify a DPoP proof and return the thumbprint of its key (the `jkt` a token is
 * bound to). The key travels in the header `jwk`; the proof proves possession by
 * signing with it.
 */
export function verifyDpopProof(proof: string, opts: VerifyDpopOptions): { ok: true; jkt: string } | { ok: false; reason: string } {
  const nowS = Math.floor((opts.now ?? Date.now()) / 1000);
  const parsed = parseJws(proof);
  if (!parsed) return { ok: false, reason: "not a compact JWS" };
  const { header, payload } = parsed;

  if (header.typ !== "dpop+jwt") return { ok: false, reason: `typ ${String(header.typ)} not dpop+jwt` };
  if (header.alg !== "EdDSA") return { ok: false, reason: `alg ${String(header.alg)} not EdDSA` };
  const jwk = header.jwk as Jwk | undefined;
  if (!jwk || typeof jwk !== "object") return { ok: false, reason: "no jwk in header" };
  const key = okpKey(jwk);
  if (!key) return { ok: false, reason: "jwk is not Ed25519" };
  if (!edOk(parsed.signingInput, parsed.signature, key)) return { ok: false, reason: "bad signature" };

  const p = payload as Record<string, unknown>;
  if (String(p.htm ?? "").toUpperCase() !== opts.htm.toUpperCase()) return { ok: false, reason: "htm mismatch" };
  if (normalizeHtu(String(p.htu ?? "")) !== normalizeHtu(opts.htu)) return { ok: false, reason: "htu mismatch" };
  if (typeof p.iat !== "number") return { ok: false, reason: "no iat" };
  if (Math.abs(nowS - p.iat) > DPOP_MAX_AGE_S) return { ok: false, reason: "proof too old or in the future" };
  if (typeof p.jti !== "string" || !p.jti) return { ok: false, reason: "no jti" };
  if (!freshJti("dpop", p.jti, nowS + DPOP_MAX_AGE_S)) return { ok: false, reason: "jti replay" };

  if (opts.accessToken !== undefined) {
    const want = b64url(createHash("sha256").update(opts.accessToken).digest());
    if (p.ath !== want) return { ok: false, reason: "ath mismatch" };
  }

  const jkt = jwkThumbprint(jwk);
  if (!jkt) return { ok: false, reason: "cannot thumbprint jwk" };
  return { ok: true, jkt };
}

// --------------------------------------------------------------------------
// 3. Client assertion (private_key_jwt), at the token endpoint.
// --------------------------------------------------------------------------

export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const CLIENT_ASSERTION_MAX_LIFETIME_S = 120;

export interface VerifyClientAssertionOptions {
  config?: AgspConfig | null;
  now?: number;
  getKey?: KeyResolver;
}

/**
 * Verify Mira's `client_assertion`: signed with Mira's client key (from the
 * client JWKS, never the identity JWKS), iss == sub == the configured client id,
 * aud == our token endpoint, short-lived, jti fresh.
 */
export async function verifyClientAssertion(
  assertion: string,
  opts: VerifyClientAssertionOptions = {}
): Promise<{ ok: true; clientId: string } | { ok: false; reason: string }> {
  const cfg = opts.config ?? agspConfig();
  if (!cfg) return { ok: false, reason: "AGSP not configured" };
  const getKey = opts.getKey ?? defaultKeyResolver;
  const nowS = Math.floor((opts.now ?? Date.now()) / 1000);

  const parsed = parseJws(assertion);
  if (!parsed) return { ok: false, reason: "not a compact JWS" };
  const { header, payload } = parsed;
  if (header.alg !== "EdDSA") return { ok: false, reason: `alg ${String(header.alg)} not EdDSA` };

  const jwk = await getKey(cfg.clientJwksUrl, typeof header.kid === "string" ? header.kid : undefined);
  if (!jwk) return { ok: false, reason: "no client key for kid" };
  const key = okpKey(jwk);
  if (!key) return { ok: false, reason: "client key is not Ed25519" };
  if (!edOk(parsed.signingInput, parsed.signature, key)) return { ok: false, reason: "bad signature" };

  const c = payload as Record<string, unknown>;
  if (c.iss !== cfg.clientId || c.sub !== cfg.clientId) return { ok: false, reason: "iss/sub not the client id" };
  const audOk = Array.isArray(c.aud) ? (c.aud as string[]).includes(cfg.tokenUrl) : c.aud === cfg.tokenUrl;
  if (!audOk) return { ok: false, reason: `aud ${String(c.aud)} not the token endpoint` };
  if (typeof c.iat !== "number" || typeof c.exp !== "number") return { ok: false, reason: "iat/exp missing" };
  if (c.iat - SKEW_S > nowS) return { ok: false, reason: "issued in the future" };
  if (c.exp + SKEW_S < nowS) return { ok: false, reason: "expired" };
  if (c.exp - c.iat > CLIENT_ASSERTION_MAX_LIFETIME_S + SKEW_S) return { ok: false, reason: "lifetime over 120s" };
  if (typeof c.jti !== "string" || !c.jti) return { ok: false, reason: "no jti" };
  if (!freshJti("client", c.jti, c.exp)) return { ok: false, reason: "jti replay" };

  return { ok: true, clientId: cfg.clientId };
}

// --------------------------------------------------------------------------
// 4. The DPoP-bound access token this entity issues to Mira.
// --------------------------------------------------------------------------

const AGSP_TOKEN_LABEL = "agsp-access-token";
/** 15 minutes, the top of the lifetime the spec suggests. */
export const AGSP_ACCESS_TOKEN_TTL_S = 15 * 60;

interface AgspAccessClaims extends JwtClaims {
  iss: string;
  sub: string;
  scope: string;
  /** Confirmation — binds the token to the DPoP key's thumbprint. */
  cnf: { jkt: string };
}

/** Issue a DPoP-bound access token for Mira, keyed to the proof's thumbprint. */
export async function mintAgspAccessToken(clientId: string, jkt: string, scope: string): Promise<{ access_token: string; token_type: "DPoP"; expires_in: number }> {
  const access_token = await signJwt({ iss: "dialog-agsp", sub: clientId, scope, cnf: { jkt } }, derivedSecret(AGSP_TOKEN_LABEL), AGSP_ACCESS_TOKEN_TTL_S);
  return { access_token, token_type: "DPoP", expires_in: AGSP_ACCESS_TOKEN_TTL_S };
}

/** Verify an access token this entity issued, returning its claims (incl. the bound jkt). */
export async function verifyAgspAccessToken(token: string): Promise<AgspAccessClaims | null> {
  const claims = await verifyJwt<AgspAccessClaims>(token, derivedSecret(AGSP_TOKEN_LABEL));
  if (!claims || claims.iss !== "dialog-agsp" || !claims.sub || !claims.cnf?.jkt) return null;
  return claims;
}

/** Clear the in-process caches. Tests only. */
export function __resetAgspCaches(): void {
  jwksCache.clear();
  seenJti.clear();
}
