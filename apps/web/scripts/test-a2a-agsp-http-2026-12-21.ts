/**
 * AGSP end to end across the real HTTP seams, with no dev server and no DB.
 *
 * A tiny localhost server stands in for Mira's JWKS. We then drive:
 *   - the real token route (app/a2a/oauth/token): a private_key_jwt client
 *     assertion + a DPoP proof -> a DPoP-bound access token;
 *   - the real authenticateRequest: Authorization: DPoP <token> + a fresh proof
 *     -> the Mira caller, and the rejections when the proof is missing or from
 *     the wrong key;
 *   - verifyIdentityToken through its NETWORK resolver (fetching the JWKS we
 *     serve), which the offline unit test bypasses.
 *
 *   npx tsx scripts/test-a2a-agsp-http-2026-12-21.ts
 */
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { createHash, generateKeyPairSync, sign as edSign, type KeyObject } from "node:crypto";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
  if (cond) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}`); }
};

const b64url = (b: Buffer | Uint8Array | string): string => Buffer.from(b as Buffer).toString("base64url");
function signJws(header: Record<string, unknown>, payload: Record<string, unknown>, priv: KeyObject): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  return `${h}.${p}.${b64url(edSign(null, Buffer.from(`${h}.${p}`, "utf8"), priv))}`;
}
function newKey(kid: string): { priv: KeyObject; jwk: Record<string, unknown> } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  jwk.kid = kid;
  return { priv: privateKey, jwk };
}

const idKey = newKey("id-1");
const clientKey = newKey("client-1");
const dpopKey = newKey("dpop-1");

async function main(): Promise<void> {
  // 1. Serve the two JWKS the way Mira's issuer would.
  const server: Server = createServer((req, res) => {
    const keys = req.url?.includes("client-jwks") ? [clientKey.jwk] : [idKey.jwk];
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=300" });
    res.end(JSON.stringify({ keys }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  // 2. Configure AGSP against that localhost issuer.
  process.env.AGSP_ISSUER = origin;
  process.env.AGSP_AUDIENCE = origin;
  process.env.AGSP_CLIENT_ID = "mira-uat";
  process.env.AGSP_TOKEN_URL = `${origin}/a2a/oauth/token`;
  process.env.AGSP_AGENT_KEYS = "po-box-sandbox";
  process.env.PUBLIC_APP_URL = origin;
  process.env.ADMIN_SESSION_SECRET = "test-session-secret-for-agsp-http";

  // Import AFTER env is set (config is read at call time, but keep it tidy).
  const { POST: tokenPost } = await import("../app/a2a/oauth/token/route");
  const { authenticateRequest } = await import("../lib/a2a/auth");
  const { verifyIdentityToken, __resetAgspCaches } = await import("../lib/a2a/agsp");
  __resetAgspCaches();

  const nowS = Math.floor(Date.now() / 1000);
  const dpopHeader = () => { const { kid, ...rest } = dpopKey.jwk; return { typ: "dpop+jwt", alg: "EdDSA", jwk: rest }; };

  // 3. Token route: client assertion + DPoP -> DPoP-bound token.
  console.log("Token endpoint (real route)");
  const clientAssertion = signJws(
    { alg: "EdDSA", kid: "client-1" },
    { iss: "mira-uat", sub: "mira-uat", aud: `${origin}/a2a/oauth/token`, iat: nowS, exp: nowS + 120, jti: `ca-${Date.now()}` },
    clientKey.priv
  );
  const tokenProof = signJws(dpopHeader(), { htm: "POST", htu: `${origin}/a2a/oauth/token`, iat: nowS, jti: `tp-${Date.now()}` }, dpopKey.priv);
  const tokenReq = new Request(`${origin}/a2a/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", dpop: tokenProof },
    body: new URLSearchParams({ grant_type: "client_credentials", client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: clientAssertion, scope: "a2a.invoke" }).toString(),
  });
  const tokenRes = await tokenPost(tokenReq);
  const tokenBody = (await tokenRes.json()) as { access_token?: string; token_type?: string; expires_in?: number };
  check("200 from token route", tokenRes.status === 200);
  check("token_type is DPoP", tokenBody.token_type === "DPoP");
  check("access_token present", !!tokenBody.access_token);

  // A token request with no DPoP header is refused.
  const noDpop = await tokenPost(new Request(`${origin}/a2a/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: clientAssertion }).toString(),
  }));
  check("no-DPoP token request refused", noDpop.status === 400);

  const accessToken = tokenBody.access_token!;

  // 4. Agent endpoint auth: Authorization: DPoP <token> + fresh proof with ath.
  console.log("authenticateRequest (real)");
  const ath = b64url(createHash("sha256").update(accessToken).digest());
  const agentUrl = `${origin}/a2a/po-box-sandbox`;
  const callProof = signJws(dpopHeader(), { htm: "POST", htu: agentUrl, iat: nowS, jti: `cp-${Date.now()}`, ath }, dpopKey.priv);
  const agentReq = new Request(agentUrl, { method: "POST", headers: { authorization: `DPoP ${accessToken}`, dpop: callProof } });
  const app = await authenticateRequest(agentReq);
  check("Mira caller authenticated", app.via === "dpop" && app.id === "agsp-mira");
  check("scoped to the configured agent", app.agentSlugs.includes("po-box-sandbox"));

  // Missing proof -> refused.
  let refusedNoProof = false;
  try { await authenticateRequest(new Request(agentUrl, { method: "POST", headers: { authorization: `DPoP ${accessToken}` } })); }
  catch { refusedNoProof = true; }
  check("DPoP call without a proof refused", refusedNoProof);

  // Proof from a different key (not the token's bound key) -> refused.
  const wrongKey = newKey("dpop-1");
  const wrongHeader = () => { const { kid, ...rest } = wrongKey.jwk; return { typ: "dpop+jwt", alg: "EdDSA", jwk: rest }; };
  const wrongProof = signJws(wrongHeader(), { htm: "POST", htu: agentUrl, iat: nowS, jti: `wp-${Date.now()}`, ath }, wrongKey.priv);
  let refusedWrongKey = false;
  try { await authenticateRequest(new Request(agentUrl, { method: "POST", headers: { authorization: `DPoP ${accessToken}`, dpop: wrongProof } })); }
  catch { refusedWrongKey = true; }
  check("DPoP proof from the wrong key refused", refusedWrongKey);

  // 5. Identity token via the NETWORK resolver (fetches the JWKS we serve).
  console.log("Identity token (network JWKS)");
  const idTok = signJws(
    { alg: "EdDSA", typ: "agsp-identity+jws", kid: "id-1" },
    { iss: origin, aud: origin, sub: "agency-uuid", iat: nowS, exp: nowS + 60, jti: `it-${Date.now()}`, userType: "SOP2", nonce: "msg-9", cid: "ctx-9", idn: "784199912345671" },
    idKey.priv
  );
  const v = await verifyIdentityToken(idTok, { messageId: "msg-9", contextId: "ctx-9" });
  check("identity token verified over the network", v.ok === true);
  check("idn disclosed", v.ok === true && v.claims.idn === "784199912345671");

  // A token signed by the client key (wrong key set) must not verify as identity.
  const forged = signJws({ alg: "EdDSA", typ: "agsp-identity+jws", kid: "client-1" }, { iss: origin, aud: origin, sub: "x", iat: nowS, exp: nowS + 60, jti: `f-${Date.now()}`, userType: "SOP2", nonce: "msg-9", cid: "ctx-9" }, clientKey.priv);
  const vf = await verifyIdentityToken(forged, { messageId: "msg-9", contextId: "ctx-9" });
  check("identity token under a client-set kid refused", vf.ok === false);

  server.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

void main();
