/**
 * OAuth 2.0 token endpoint, client-credentials grant (RFC 6749 §4.4).
 *
 *   POST /a2a/oauth/token
 *   Authorization: Basic base64(client_id:client_secret)      — or the two in the body
 *   Content-Type: application/x-www-form-urlencoded            — or application/json
 *   grant_type=client_credentials&scope=tasks
 *
 * Answers { access_token, token_type: "Bearer", expires_in, scope } or an
 * RFC 6749 §5.2 error. The token is what the Agent Card's oauth2 scheme asks for.
 *
 * AGSP (the government caller). When the request carries a `client_assertion`
 * (private_key_jwt) and a `DPoP` header, and AGSP is configured, the client is
 * Mira: we verify the assertion against Mira's client JWKS and the DPoP proof,
 * then issue a DPoP-BOUND token (token_type "DPoP", bound to the proof's key).
 * No client secret is involved, and this path is inert until AGSP is configured.
 */
import { issueAccessToken } from "@/lib/a2a/auth";
import { recordRequest } from "@/lib/a2a/http";
import { agspConfig, verifyClientAssertion, verifyDpopProof, mintAgspAccessToken, CLIENT_ASSERTION_TYPE } from "@/lib/a2a/agsp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const json = (body: unknown, status: number, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", pragma: "no-cache", ...extra } });

export async function POST(req: Request) {
  const start = Date.now();
  let clientId = "";
  let clientSecret = "";
  let grantType = "";
  let scope: string | undefined;
  let clientAssertion = "";
  let clientAssertionType = "";

  const basic = /^basic\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (basic) {
    try {
      const [id, ...rest] = Buffer.from(basic, "base64").toString("utf8").split(":");
      clientId = decodeURIComponent(id ?? "");
      clientSecret = decodeURIComponent(rest.join(":"));
    } catch {
      /* fall through to the body */
    }
  }
  const type = req.headers.get("content-type") ?? "";
  try {
    if (/application\/json/i.test(type)) {
      const body = (await req.json()) as Record<string, unknown>;
      grantType = String(body.grant_type ?? "");
      clientId ||= String(body.client_id ?? "");
      clientSecret ||= String(body.client_secret ?? "");
      if (typeof body.scope === "string") scope = body.scope;
      clientAssertion = String(body.client_assertion ?? "");
      clientAssertionType = String(body.client_assertion_type ?? "");
    } else {
      const form = new URLSearchParams(await req.text());
      grantType = form.get("grant_type") ?? "";
      clientId ||= form.get("client_id") ?? "";
      clientSecret ||= form.get("client_secret") ?? "";
      scope = form.get("scope") ?? undefined;
      clientAssertion = form.get("client_assertion") ?? "";
      clientAssertionType = form.get("client_assertion_type") ?? "";
    }
  } catch {
    recordRequest(start, { method: "token", binding: "oauth", ok: false, httpStatus: 400 });
    return json({ error: "invalid_request", error_description: "The body could not be read." }, 400);
  }

  if (grantType !== "client_credentials") {
    recordRequest(start, { method: "token", binding: "oauth", ok: false, httpStatus: 400 });
    return json({ error: "unsupported_grant_type", error_description: "Only client_credentials is supported." }, 400);
  }

  // --- AGSP: private_key_jwt + DPoP -> a DPoP-bound token --------------------
  const cfg = agspConfig();
  if (clientAssertion && cfg) {
    if (clientAssertionType && clientAssertionType !== CLIENT_ASSERTION_TYPE) {
      recordRequest(start, { method: "token", binding: "agsp", ok: false, httpStatus: 400 });
      return json({ error: "invalid_request", error_description: "Unsupported client_assertion_type." }, 400);
    }
    const proof = req.headers.get("dpop")?.trim();
    if (!proof) {
      recordRequest(start, { method: "token", binding: "agsp", ok: false, httpStatus: 400 });
      return json({ error: "invalid_dpop_proof", error_description: "A DPoP header is required." }, 400);
    }
    const dpop = verifyDpopProof(proof, { htm: "POST", htu: cfg.tokenUrl });
    if (!dpop.ok) {
      recordRequest(start, { method: "token", binding: "agsp", ok: false, httpStatus: 400 });
      return json({ error: "invalid_dpop_proof", error_description: "The DPoP proof is invalid." }, 400);
    }
    const assertion = await verifyClientAssertion(clientAssertion, { config: cfg });
    if (!assertion.ok) {
      recordRequest(start, { method: "token", binding: "agsp", ok: false, httpStatus: 401 });
      return json({ error: "invalid_client", error_description: "The client assertion is invalid." }, 401);
    }
    const granted = await mintAgspAccessToken(assertion.clientId, dpop.jkt, scope ?? "a2a.invoke");
    recordRequest(start, { method: "token", binding: "agsp", ok: true, httpStatus: 200 });
    return json({ ...granted, scope: scope ?? "a2a.invoke" }, 200);
  }
  const result = await issueAccessToken(clientId.trim(), clientSecret.trim(), scope);
  if ("error" in result) {
    const status = result.error === "invalid_client" ? 401 : 400;
    recordRequest(start, { method: "token", binding: "oauth", ok: false, httpStatus: status });
    return json(result, status, status === 401 ? { "www-authenticate": 'Basic realm="a2a"' } : {});
  }
  const { appId, ...tokenResponse } = result;
  recordRequest(start, { appId, method: "token", binding: "oauth", ok: true, httpStatus: 200 });
  return json(tokenResponse, 200);
}
