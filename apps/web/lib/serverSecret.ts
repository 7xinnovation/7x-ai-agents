/**
 * The material every server-issued, signed value on the PUBLIC side is keyed on:
 * conversation tokens (lib/conversationToken) and the middleware's internal
 * read of an agent's embedding policy (lib/internalCall).
 *
 * No Node imports, so the edge middleware can use it as well as the routes.
 *
 * In order: a key of its own, then the keys this deployment already has. The
 * database URL is last on purpose. It is not a signing key, but it is a secret
 * every running deployment holds, and deriving from it means a deployment that
 * never set any of the others still issues tokens nobody outside can forge,
 * instead of signing with a constant printed in this repository. Outside
 * production a fixed development value keeps local runs and the tests working
 * with no environment at all.
 */
export function serverSecretMaterial(): string {
  const material =
    process.env.CONVERSATION_TOKEN_SECRET ||
    process.env.SECRETS_KEY ||
    process.env.ADMIN_SESSION_SECRET ||
    process.env.DATABASE_URL;
  if (material) return material;
  if (process.env.NODE_ENV !== "production") return "dialog-dev-insecure-conversation-secret";
  throw new Error("No secret to sign with: set CONVERSATION_TOKEN_SECRET (or SECRETS_KEY / ADMIN_SESSION_SECRET).");
}
