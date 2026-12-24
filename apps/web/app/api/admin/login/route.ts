import { NextRequest, NextResponse } from "next/server";
import { getUserByEmail, verifyPassword, markLogin, ensureBootstrapOwner } from "@/lib/users";
import { signSession } from "@/lib/session";
import { ADMIN_LOGIN, clientAddress, hit, over, clear } from "@/lib/rateLimit";
import { log } from "@/lib/logger";

export const runtime = "nodejs";

/**
 * Exchange credentials for a signed RBAC session cookie. Two paths:
 *  - email + password → verified against the users table (scrypt), role from DB.
 *  - password only → bootstrap owner login via ADMIN_PASSWORD (first-run / e2e).
 * The cookie is a signed HS256 token carrying {uid, email, role, exp}.
 *
 * ATTEMPTS ARE CAPPED (pentest 2026-12). This route answered every guess, as
 * fast as they could be sent. Two limits now, both in lib/rateLimit:
 *  - per client address (the one the platform recorded, not a header the caller
 *    chose): every attempt counts;
 *  - per account being signed in to: failures count, a success clears them, so
 *    spreading the guesses over many addresses does not get more of them.
 * Both answer 429 with Retry-After, and a refused attempt is refused BEFORE the
 * password is looked at, so a locked-out guesser learns nothing from it.
 */
const tooMany = (retryAfter: number) =>
  NextResponse.json({ error: "too_many_attempts" }, { status: 429, headers: { "Retry-After": String(retryAfter) } });

export async function POST(req: NextRequest) {
  const address = clientAddress(req);
  const byAddress = hit(`admin-login:addr:${address}`, ADMIN_LOGIN.perAddress(), ADMIN_LOGIN.windowMs);
  if (!byAddress.ok) {
    log.warn("admin_login_rate_limited", { by: "address" });
    return tooMany(byAddress.retryAfter);
  }

  const { email, password } = await req.json().catch(() => ({ email: "", password: "" }));
  if (!password) return NextResponse.json({ error: "missing_password" }, { status: 400 });

  // The account this attempt is aimed at. The password-only path has exactly
  // one target, the bootstrap owner. Bounded so a long "email" cannot be used
  // to mint unlimited keys.
  const accountKey = `admin-login:acct:${email ? String(email).trim().toLowerCase().slice(0, 254) : "<bootstrap-owner>"}`;
  const byAccount = over(accountKey, ADMIN_LOGIN.failuresPerAccount());
  if (!byAccount.ok) {
    log.warn("admin_login_rate_limited", { by: "account" });
    return tooMany(byAccount.retryAfter);
  }

  let claims:
    | { uid: string; email: string; role: "owner" | "admin" | "editor" | "viewer"; scope?: string[] }
    | null = null;

  if (email) {
    const user = await getUserByEmail(String(email));
    if (user && user.active && verifyPassword(String(password), user.passwordHash)) {
      await markLogin(user.id);
      claims = { uid: user.id, email: user.email, role: user.role, scope: user.agentScope ?? [] };
    }
  } else if (process.env.ADMIN_PASSWORD && password === process.env.ADMIN_PASSWORD) {
    // Bootstrap: password-only login maps to the owner account (created on demand).
    const owner = await ensureBootstrapOwner();
    await markLogin(owner.id);
    claims = { uid: owner.id, email: owner.email, role: owner.role };
  }

  if (!claims) {
    hit(accountKey, ADMIN_LOGIN.failuresPerAccount(), ADMIN_LOGIN.windowMs);
    return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
  }
  clear(accountKey);

  const token = await signSession(claims);
  const res = NextResponse.json({ ok: true, role: claims.role, email: claims.email });
  res.cookies.set("dlg_admin", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 8,
  });
  return res;
}
