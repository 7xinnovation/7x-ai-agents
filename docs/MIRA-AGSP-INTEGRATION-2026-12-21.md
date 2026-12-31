# Mira AGSP — entity-side authentication, as built

**Date:** 21 December 2026
**Spec:** AGSP v2.2, published 15 December 2026 at developers.miraai.ae
**Status:** verification implemented and tested; **off until configured** (fail closed)

This is the answer to the question both teams keep asking: *is proper token
verification happening on the entity side for Mira's shared token?* Yes. This
note says exactly what 7X verifies, what is still needed from Mira to switch it
on, and the few points to settle in the certification workshop.

---

## What Mira sends, and what we check

AGSP carries two independent proofs on every call. 7X verifies both.

### 1. The caller is Mira — a DPoP-bound client token

- Mira authenticates to our token endpoint (`POST /a2a/oauth/token`) with a
  signed `client_assertion` (`private_key_jwt`, EdDSA) and a `DPoP` header.
- We verify the assertion against **Mira's client JWKS** (fetched from Mira's
  issuer, never our own keys), check `iss == sub ==` the client id issued to
  Mira, `aud ==` our token endpoint, a lifetime of 120 seconds or less, and a
  fresh `jti`.
- We issue a **DPoP-bound** access token: `token_type: "DPoP"`, bound to the
  thumbprint of Mira's proof key (`cnf.jkt`).
- Every later agent call carries that token as `Authorization: DPoP <token>`
  plus a **fresh DPoP proof**. We check the proof's method, URL, age, replay,
  the `ath` hash of the token, and that the proof key matches the thumbprint the
  token is bound to. A stolen token is useless without Mira's key.

### 2. Which citizen — a Mira-issued identity token

- The identity token rides in the message metadata as `agsp.identityToken`: a
  compact EdDSA JWS, `typ: agsp-identity+jws`.
- We verify it against **Mira's identity JWKS**, in the order the spec fixes:
  key, signature, `iss`/`aud`, `exp`/`iat` (lifetime ≤ 90s, ≤ 30s skew), then
  the binding to this exact message (`nonce == messageId`, `cid == contextId`),
  then `jti` replay, then `userType` (`SOP2`/`SOP3`).
- On success the citizen's subject becomes the session identity. When Mira
  discloses the Emirates ID (`idn`), it is written to the case and the renewal
  reads the citizen's own PO boxes and opens their own UAE Pay payment.
- On any failure the token grants **nothing**; the task answers
  `TASK_STATE_AUTH_REQUIRED` (the citizen is asked to sign in again), and the
  reason is logged for us, never returned to the caller.

The JWKS are cached (≤ 300s) and refetched once on an unknown `kid`. Accepted
`jti` values are held until they expire, to refuse replays.

---

## Where it lives

| Piece | File |
|---|---|
| All AGSP crypto and verification | `apps/web/lib/a2a/agsp.ts` |
| Identity token → session | `apps/web/lib/a2a/identity.ts` |
| DPoP client auth at the agent endpoint | `apps/web/lib/a2a/auth.ts` |
| DPoP-bound token issuance | `apps/web/app/a2a/oauth/token/route.ts` |
| Offline unit tests (Ed25519, every branch) | `apps/web/scripts/test-a2a-agsp-2026-12-21.ts` |
| HTTP-seam integration test | `apps/web/scripts/test-a2a-agsp-http-2026-12-21.ts` |

Tests: 51 offline checks + 11 HTTP-seam checks, all green on 21 December. The
existing doorway suite (OAuth2 + API key) is unchanged and still green, because
the AGSP paths are entered only when AGSP is configured and the request uses the
DPoP scheme / a client assertion.

---

## To switch it on (environment)

Fail closed: with these unset, none of the above runs and the doorway keeps its
OAuth2 + API-key schemes for the developer sandbox.

| Variable | Meaning | Example |
|---|---|---|
| `AGSP_ENV` or `AGSP_ISSUER` | Mira issuer: a known name or a URL | `fednet-uat` / `https://api.miraai.ae` |
| `AGSP_AUDIENCE` | Our agent's audience, as agreed with Mira | `https://agent.7x.ae` |
| `AGSP_CLIENT_ID` | The client id Mira presents (`iss`/`sub` of its assertion) | *(from Mira)* |
| `AGSP_TOKEN_URL` | Our token endpoint's public URL | `https://agent.7x.ae/a2a/oauth/token` |
| `AGSP_AGENT_KEYS` | The A2A agent key(s) Mira may address | `po-box-sandbox` |
| `AGSP_REQUIRED_USERTYPE` | Minimum assurance level, or unset for any | `SOP2` |
| `AGSP_IDENTITY_JWKS_URL` | Override; defaults to `{issuer}/.well-known/agsp/jwks.json` | |
| `AGSP_CLIENT_JWKS_URL` | Override; defaults to `{issuer}/.well-known/agsp/client-jwks.json` | |

Known issuers: AWS UAT `https://api.dev.1ae.dev`, FedNET UAT `https://api.miraai.ae`.

---

## What we need from Mira

1. **Environment** to certify on: AWS UAT or FedNET UAT.
2. The **client id** issued to 7X's agent, and the **audience** value Mira will
   put in the identity token's `aud`.
3. Confirmation of the **JWKS URLs** (we assume `{issuer}/.well-known/agsp/jwks.json`
   and `.../client-jwks.json`).
4. Whether the **Emirates ID (`idn`) claim is released** in the identity token.
   One-click UAE Pay reaching the citizen's **own** app depends on it: the
   identity `sub` is a per-agency UUID that by design cannot resolve to an
   Emirates ID. Without `idn` (or an equivalent agreed link), we can identify
   the session but not open a payment against the citizen's own UAE Pay identity.

## Open points for the workshop

- **contextId on the first message.** The doorway today expects a client to omit
  the A2A `contextId` on the first message and adopt the one we return; AGSP has
  Mira carry `cid`/`contextId`. We need to confirm whether Mira supplies a
  `contextId` on the first message. If it does, we adopt it as the conversation
  id — a small, scoped change we will make once confirmed.
- **`jkt` thumbprint algorithm.** Implemented as RFC 7638 (the only standard).
  To confirm against Mira's conformance kit / a live token.
- **DPoP nonce challenge.** Optional in the spec; not yet enforced. We accept a
  nonce if sent and can require one if Mira wants it.
- **Terms acceptance for A2A.** The spec says a data change needs a tap on a
  Mira card and that Mira cannot yet show that card for A2A agents. Our agent
  surfaces a single approval (the "Before payment" card) and the payment
  approval as the required action; we agree with Mira how this is represented.
