/**
 * AGSP verification, proven offline with locally generated Ed25519 keys.
 *
 * No network and no Mira endpoint: a test key resolver stands in for the JWKS,
 * and we sign tokens with the matching private key, so every accept/reject
 * branch of lib/a2a/agsp.ts is exercised deterministically.
 *
 *   npx tsx scripts/test-a2a-agsp-2026-12-21.ts
 */
import { createHash, generateKeyPairSync, sign as edSign, type KeyObject } from "node:crypto";
import {
  verifyIdentityToken,
  verifyDpopProof,
  verifyClientAssertion,
  mintAgspAccessToken,
  verifyAgspAccessToken,
  jwkThumbprint,
  agspConfig,
  __resetAgspCaches,
  type AgspConfig,
  type Jwk,
  type KeyResolver,
} from "../lib/a2a/agsp";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`);
  }
}

const b64url = (b: Buffer | Uint8Array | string): string => Buffer.from(b as Buffer).toString("base64url");

function signJws(header: Record<string, unknown>, payload: Record<string, unknown>, priv: KeyObject): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = edSign(null, Buffer.from(`${h}.${p}`, "utf8"), priv);
  return `${h}.${p}.${b64url(sig)}`;
}

function newKey(kid: string): { priv: KeyObject; jwk: Jwk } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as Jwk;
  jwk.kid = kid;
  return { priv: privateKey, jwk };
}

// The issuer's identity key and client key, and a resolver that serves them.
const idKey = newKey("id-1");
const clientKey = newKey("client-1");
const resolver: KeyResolver = async (url, kid) => {
  const set = url.includes("client-jwks") ? [clientKey.jwk] : [idKey.jwk];
  return kid ? set.find((k) => k.kid === kid) ?? null : set[0] ?? null;
};

const CFG: AgspConfig = {
  issuer: "https://api.miraai.ae",
  audience: "https://agent.7x.ae",
  identityJwksUrl: "https://api.miraai.ae/.well-known/agsp/jwks.json",
  clientJwksUrl: "https://api.miraai.ae/.well-known/agsp/client-jwks.json",
  clientId: "mira-uat",
  tokenUrl: "https://agent.7x.ae/a2a/oauth/token",
  requiredUserType: null,
  agentKeys: ["nxn-dialog"],
};

const NOW = 1_800_000_000_000; // fixed ms clock
const nowS = Math.floor(NOW / 1000);

function identityPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: CFG.issuer,
    aud: CFG.audience,
    sub: "agency-uuid-abc",
    iat: nowS,
    exp: nowS + 60,
    jti: `id-${Math.random().toString(36).slice(2)}`,
    userType: "SOP2",
    nonce: "msg-1",
    cid: "ctx-1",
    consent: "consent-ref",
    disclosed: ["idn"],
    idn: "784199912345671",
    ...over,
  };
}
const idHeader = { alg: "EdDSA", typ: "agsp-identity+jws", kid: "id-1" };
const vId = (jws: string, over: Record<string, unknown> = {}) =>
  verifyIdentityToken(jws, { messageId: "msg-1", contextId: "ctx-1", config: CFG, now: NOW, getKey: resolver, ...over });

async function identityTests(): Promise<void> {
  console.log("Identity token");
  __resetAgspCaches();

  const good = await vId(signJws(idHeader, identityPayload(), idKey.priv));
  check("valid token accepted", good.ok === true);
  check("idn surfaced", good.ok === true && good.claims.idn === "784199912345671");
  check("userType surfaced", good.ok === true && good.claims.userType === "SOP2");

  check("wrong alg refused", !(await vId(signJws({ ...idHeader, alg: "RS256" }, identityPayload(), idKey.priv))).ok);
  check("wrong typ refused", !(await vId(signJws({ ...idHeader, typ: "JWT" }, identityPayload(), idKey.priv))).ok);
  check("unknown kid refused", !(await vId(signJws({ ...idHeader, kid: "nope" }, identityPayload(), idKey.priv))).ok);

  // Signature forged by a different key.
  const wrongKey = newKey("id-1");
  check("bad signature refused", !(await vId(signJws(idHeader, identityPayload(), wrongKey.priv))).ok);

  check("wrong iss refused", !(await vId(signJws(idHeader, identityPayload({ iss: "https://evil.example" }), idKey.priv))).ok);
  check("wrong aud refused", !(await vId(signJws(idHeader, identityPayload({ aud: "https://someone.else" }), idKey.priv))).ok);
  check("expired refused", !(await vId(signJws(idHeader, identityPayload({ iat: nowS - 200, exp: nowS - 140 }), idKey.priv))).ok);
  check("future-issued refused", !(await vId(signJws(idHeader, identityPayload({ iat: nowS + 120, exp: nowS + 180 }), idKey.priv))).ok);
  check("over-90s lifetime refused", !(await vId(signJws(idHeader, identityPayload({ exp: nowS + 600 }), idKey.priv))).ok);

  check("nonce != messageId refused", !(await vId(signJws(idHeader, identityPayload({ nonce: "other" }), idKey.priv))).ok);
  check("cid != contextId refused", !(await vId(signJws(idHeader, identityPayload({ cid: "other" }), idKey.priv))).ok);
  check("missing nonce refused", !(await vId(signJws(idHeader, identityPayload({ nonce: undefined }), idKey.priv))).ok);

  check("unknown userType refused", !(await vId(signJws(idHeader, identityPayload({ userType: "SOP1" }), idKey.priv))).ok);

  // SOP3 required, SOP2 presented.
  const strict: AgspConfig = { ...CFG, requiredUserType: "SOP3" };
  check(
    "SOP2 refused when SOP3 required",
    !(await verifyIdentityToken(signJws(idHeader, identityPayload({ userType: "SOP2" }), idKey.priv), { messageId: "msg-1", contextId: "ctx-1", config: strict, now: NOW, getKey: resolver })).ok
  );
  check(
    "SOP3 accepted when SOP3 required",
    (await verifyIdentityToken(signJws(idHeader, identityPayload({ userType: "SOP3" }), idKey.priv), { messageId: "msg-1", contextId: "ctx-1", config: strict, now: NOW, getKey: resolver })).ok
  );

  // Replay: same jti twice.
  __resetAgspCaches();
  const replayToken = signJws(idHeader, identityPayload({ jti: "fixed-jti" }), idKey.priv);
  check("first use accepted", (await vId(replayToken)).ok === true);
  check("replay refused", !(await vId(replayToken)).ok);

  // Within clock skew: expired 10s ago, 30s skew.
  __resetAgspCaches();
  check("within 30s skew accepted", (await vId(signJws(idHeader, identityPayload({ iat: nowS - 70, exp: nowS - 10 }), idKey.priv))).ok === true);

  // Binding optional when the message field is absent.
  check(
    "no messageId given still verifies",
    (await verifyIdentityToken(signJws(idHeader, identityPayload(), idKey.priv), { config: CFG, now: NOW, getKey: resolver })).ok === true
  );

  // Not configured → closed.
  check("unconfigured refuses", !(await verifyIdentityToken(signJws(idHeader, identityPayload(), idKey.priv), { config: null, now: NOW, getKey: resolver })).ok);
}

function dpopHeader(jwk: Jwk): Record<string, unknown> {
  const { kid, ...rest } = jwk;
  return { typ: "dpop+jwt", alg: "EdDSA", jwk: rest };
}

async function dpopTests(): Promise<void> {
  console.log("DPoP proof");
  __resetAgspCaches();
  const k = newKey("dpop-1");
  const htu = "https://agent.7x.ae/a2a/oauth/token";
  const base = { htm: "POST", htu, iat: nowS };

  const good = verifyDpopProof(signJws(dpopHeader(k.jwk), { ...base, jti: "d1" }, k.priv), { htm: "POST", htu, now: NOW });
  check("valid token-request proof", good.ok === true);
  check("jkt matches thumbprint", good.ok === true && good.jkt === jwkThumbprint(k.jwk));

  // Agent call with ath.
  const accessToken = "some.access.token";
  const ath = b64url(createHash("sha256").update(accessToken).digest());
  const agentOk = verifyDpopProof(signJws(dpopHeader(k.jwk), { htm: "POST", htu: "https://agent.7x.ae/a2a/nxn-dialog", iat: nowS, jti: "d2", ath }, k.priv), {
    htm: "POST",
    htu: "https://agent.7x.ae/a2a/nxn-dialog",
    accessToken,
    now: NOW,
  });
  check("valid agent-call proof with ath", agentOk.ok === true);

  check(
    "ath mismatch refused",
    !verifyDpopProof(signJws(dpopHeader(k.jwk), { htm: "POST", htu: "https://agent.7x.ae/a2a/nxn-dialog", iat: nowS, jti: "d3", ath: "wrong" }, k.priv), {
      htm: "POST",
      htu: "https://agent.7x.ae/a2a/nxn-dialog",
      accessToken,
      now: NOW,
    }).ok
  );
  check("htm mismatch refused", !verifyDpopProof(signJws(dpopHeader(k.jwk), { ...base, jti: "d4" }, k.priv), { htm: "GET", htu, now: NOW }).ok);
  check("htu path mismatch refused", !verifyDpopProof(signJws(dpopHeader(k.jwk), { ...base, jti: "d5" }, k.priv), { htm: "POST", htu: "https://agent.7x.ae/a2a/other", now: NOW }).ok);
  check(
    "htu query ignored",
    verifyDpopProof(signJws(dpopHeader(k.jwk), { htm: "POST", htu, iat: nowS, jti: "d6" }, k.priv), { htm: "POST", htu: `${htu}?x=1`, now: NOW }).ok === true
  );
  check("too old refused", !verifyDpopProof(signJws(dpopHeader(k.jwk), { ...base, iat: nowS - 1000, jti: "d7" }, k.priv), { htm: "POST", htu, now: NOW }).ok);
  check("wrong typ refused", !verifyDpopProof(signJws({ typ: "jwt", alg: "EdDSA", jwk: k.jwk }, { ...base, jti: "d8" }, k.priv), { htm: "POST", htu, now: NOW }).ok);

  // Replay.
  const rp = signJws(dpopHeader(k.jwk), { ...base, jti: "drep" }, k.priv);
  check("first proof accepted", verifyDpopProof(rp, { htm: "POST", htu, now: NOW }).ok === true);
  check("replay proof refused", !verifyDpopProof(rp, { htm: "POST", htu, now: NOW }).ok);
}

async function clientAssertionTests(): Promise<void> {
  console.log("Client assertion");
  __resetAgspCaches();
  const header = { alg: "EdDSA", kid: "client-1" };
  const payload = (over: Record<string, unknown> = {}) => ({ iss: CFG.clientId, sub: CFG.clientId, aud: CFG.tokenUrl, iat: nowS, exp: nowS + 120, jti: `c-${Math.random().toString(36).slice(2)}`, ...over });
  const v = (jws: string) => verifyClientAssertion(jws, { config: CFG, now: NOW, getKey: resolver });

  check("valid assertion accepted", (await v(signJws(header, payload(), clientKey.priv))).ok === true);
  check("wrong aud refused", !(await v(signJws(header, payload({ aud: "https://agent.7x.ae/else" }), clientKey.priv))).ok);
  check("iss not client id refused", !(await v(signJws(header, payload({ iss: "someone" }), clientKey.priv))).ok);
  check("signed by identity key refused", !(await v(signJws(header, payload(), idKey.priv))).ok);
  check("expired refused", !(await v(signJws(header, payload({ iat: nowS - 300, exp: nowS - 180 }), clientKey.priv))).ok);
  check("over-120s lifetime refused", !(await v(signJws(header, payload({ exp: nowS + 600 }), clientKey.priv))).ok);

  const rp = signJws(header, payload({ jti: "crep" }), clientKey.priv);
  check("first assertion accepted", (await v(rp)).ok === true);
  check("replay assertion refused", !(await v(rp)).ok);
}

async function accessTokenTests(): Promise<void> {
  console.log("DPoP-bound access token");
  const jkt = "thumb-xyz";
  const minted = await mintAgspAccessToken(CFG.clientId, jkt, "a2a.invoke");
  check("token_type is DPoP", minted.token_type === "DPoP");
  check("expires_in positive", minted.expires_in > 0);
  const claims = await verifyAgspAccessToken(minted.access_token);
  check("round-trips", claims?.sub === CFG.clientId && claims?.cnf.jkt === jkt);
  check("tampered token rejected", (await verifyAgspAccessToken(minted.access_token.slice(0, -3) + "zzz")) === null);
}

function configTests(): void {
  console.log("Config");
  check("off without env", agspConfig({} as NodeJS.ProcessEnv) === null);
  const c = agspConfig({ AGSP_ENV: "fednet-uat", AGSP_AUDIENCE: "https://agent.7x.ae", AGSP_CLIENT_ID: "mira-uat" } as unknown as NodeJS.ProcessEnv);
  check("on with env", !!c && c.issuer === "https://api.miraai.ae");
  check("jwks url derived", !!c && c.identityJwksUrl === "https://api.miraai.ae/.well-known/agsp/jwks.json");
  check("client jwks url derived", !!c && c.clientJwksUrl === "https://api.miraai.ae/.well-known/agsp/client-jwks.json");
  const aws = agspConfig({ AGSP_ISSUER: "https://api.dev.1ae.dev", AGSP_AUDIENCE: "https://agent.7x.ae", AGSP_CLIENT_ID: "mira-uat", AGSP_REQUIRED_USERTYPE: "SOP3" } as unknown as NodeJS.ProcessEnv);
  check("explicit issuer + SOP3", !!aws && aws.issuer === "https://api.dev.1ae.dev" && aws.requiredUserType === "SOP3");
}

async function main(): Promise<void> {
  await identityTests();
  await dpopTests();
  await clientAssertionTests();
  await accessTokenTests();
  configTests();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

void main();
