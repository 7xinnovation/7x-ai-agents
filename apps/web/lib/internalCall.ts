import { serverSecretMaterial } from "./serverSecret";

/**
 * A request this server makes to ITSELF over HTTP, and can prove it did.
 *
 * The edge middleware needs each agent's allowed origins to write the embed's
 * frame-ancestors, and it has no database: it asks GET /api/agents/<slug>. That
 * list used to be in the public response for its sake (pentest 2026-12,
 * 7X-F42). It is now returned only to a caller presenting this proof, which is
 * an HMAC over the purpose and the slug with the deployment's own secret, so
 * nobody outside can produce it and one for one agent is no use for another.
 *
 * Web Crypto only: this runs in the edge runtime as well as in Node.
 */
export const INTERNAL_HEADER = "x-dialog-internal";

const enc = new TextEncoder();

async function mac(purpose: string, subject: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(`dialog:internal-call:v1:${serverSecretMaterial()}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${purpose}\n${subject}`)));
  let hex = "";
  for (const b of sig) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export async function internalProof(purpose: string, subject: string): Promise<string> {
  return mac(purpose, subject);
}

export async function isInternalCall(req: Request, purpose: string, subject: string): Promise<boolean> {
  const got = req.headers.get(INTERNAL_HEADER);
  if (!got) return false;
  let want: string;
  try {
    want = await mac(purpose, subject);
  } catch {
    return false;
  }
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}
