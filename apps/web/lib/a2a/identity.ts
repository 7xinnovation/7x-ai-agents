/**
 * The citizen's identity, arriving inside the task.
 *
 * A2A authenticates the CALLING AGENT (the application's credentials). The
 * citizen the task is about is a separate identity, carried in the message
 * under the citizen-identity extension. In production that is an assertion
 * from the agent that signed them in; in the sandbox it is a test persona,
 * applied to the conversation the way the UAE PASS callback applies a real one:
 * the conversation is marked signed in, the verified Emirates ID is written on
 * the case, and the profile's name and contact details are seeded so the agent
 * never asks for what it was handed.
 */
import { A2AError } from "@dialog/core";
import { markAuthenticated, rememberVerifiedEmiratesId, mutateCase } from "@/lib/conversation";
import { contactSeed } from "@/lib/knownContact";
import { log } from "@/lib/logger";
import { MOCK_PERSONA_SUB, MOCK_PERSONA_NAME, MOCK_PERSONA_EID, MOCK_PERSONA_CONTACT } from "@/lib/mockPersona";
import { CITIZEN_IDENTITY_EXTENSION, type A2AAgentEntry } from "./catalogue";
import { agspConfig, verifyIdentityToken } from "./agsp";

export interface CitizenIdentity {
  persona?: string;
  /** An Emirates Post host session token, as their app passes it to the widget. */
  hostToken?: string;
  /**
   * A Mira-issued AGSP identity token (metadata `agsp.identityToken`). The real
   * government path: verified here against Mira's JWKS before it grants a session.
   */
  agspIdentityToken?: string;
}

/**
 * The identity carried in a message's metadata. Three shapes, in the order the
 * production path prefers: the AGSP identity token Mira issues (top-level
 * `agsp.identityToken`), then the citizen-identity extension's `{ persona }` /
 * `{ hostToken }` for the sandbox and the embedded widget.
 */
export function citizenIdentityIn(metadata: Record<string, unknown> | undefined): CitizenIdentity | null {
  if (!metadata) return null;
  const out: CitizenIdentity = {};
  const agsp = metadata["agsp.identityToken"];
  if (typeof agsp === "string" && agsp.trim()) out.agspIdentityToken = agsp.trim();
  const raw = (metadata[CITIZEN_IDENTITY_EXTENSION] ?? metadata.citizen) as unknown;
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (typeof o.persona === "string" && o.persona.trim()) out.persona = o.persona.trim().toLowerCase();
    if (typeof o.hostToken === "string" && o.hostToken.trim()) out.hostToken = o.hostToken.trim();
  }
  return out.persona || out.hostToken || out.agspIdentityToken ? out : null;
}

export interface AppliedIdentity {
  kind: "persona" | "host_token" | "agsp" | "none";
  persona?: string;
  /** Passed to the engine, which verifies it the way it verifies the widget's. */
  uaePassToken?: string;
  /** The verified Emirates ID, when the AGSP token disclosed one (claim `idn`). */
  emiratesId?: string;
  /** True when a sign-in happened on this message. */
  signedIn: boolean;
}

export async function applyCitizenIdentity(input: {
  entry: A2AAgentEntry;
  conversationId: string;
  caseId: string;
  alreadyAuthenticated: boolean;
  identity: CitizenIdentity | null;
  /** The A2A messageId the AGSP identity token must be bound to (its `nonce`). */
  messageId?: string;
  /** The A2A contextId the AGSP identity token must be bound to (its `cid`). */
  contextId?: string;
}): Promise<AppliedIdentity> {
  const { entry, identity } = input;
  if (!identity) return { kind: "none", signedIn: false };

  // THE GOVERNMENT PATH. A Mira identity token, verified from the entity side
  // against Mira's JWKS and bound to this exact message, before any session is
  // granted. A token that fails any check grants nothing and is logged for us,
  // not answered to the caller: the engine then yields TASK_STATE_AUTH_REQUIRED,
  // which is the citizen being asked to sign in again.
  if (identity.agspIdentityToken) {
    const cfg = agspConfig();
    if (!cfg) {
      log.warn("agsp_token_present_but_unconfigured", { conversationId: input.conversationId });
      return { kind: "none", signedIn: false };
    }
    const v = await verifyIdentityToken(identity.agspIdentityToken, { messageId: input.messageId, contextId: input.contextId, config: cfg });
    if (!v.ok) {
      log.warn("agsp_identity_refused", { conversationId: input.conversationId, reason: v.reason });
      return { kind: "none", signedIn: false };
    }
    const claims = v.claims;
    if (input.alreadyAuthenticated) return { kind: "agsp", signedIn: false, emiratesId: claims.idn };
    await markAuthenticated(input.conversationId, claims.sub);
    if (claims.idn) await rememberVerifiedEmiratesId(input.caseId, claims.idn);
    try {
      await mutateCase(input.caseId, (st) => {
        const seed = contactSeed(st, { name: claims.fullnameEN ?? claims.fullnameAR });
        return Object.keys(seed).length ? { ...st, data: { ...st.data, ...seed } } : st;
      });
    } catch {
      /* the sign-in has happened; the seed is a convenience */
    }
    return { kind: "agsp", signedIn: true, emiratesId: claims.idn };
  }

  if (identity.hostToken) return { kind: "host_token", uaePassToken: identity.hostToken, signedIn: false };

  const persona = entry.personas.find((p) => p.id === identity.persona);
  if (!persona) {
    throw new A2AError("InvalidParamsError", `unknown persona "${identity.persona}"; the Agent Card lists the personas this agent accepts`, {
      personas: entry.personas.map((p) => p.id),
    });
  }
  if (!entry.sandbox) throw new A2AError("InvalidParamsError", "personas are accepted by sandbox agents only");
  if (!persona.signedIn) return { kind: "persona", persona: persona.id, signedIn: false };
  if (input.alreadyAuthenticated) return { kind: "persona", persona: persona.id, signedIn: false };

  // The same three writes the mock UAE PASS callback makes.
  await markAuthenticated(input.conversationId, MOCK_PERSONA_SUB);
  await rememberVerifiedEmiratesId(input.caseId, MOCK_PERSONA_EID);
  try {
    await mutateCase(input.caseId, (st) => {
      const seed = contactSeed(st, { mobile: MOCK_PERSONA_CONTACT.mobile, email: MOCK_PERSONA_CONTACT.email, name: MOCK_PERSONA_NAME });
      return Object.keys(seed).length ? { ...st, data: { ...st.data, ...seed } } : st;
    });
  } catch {
    /* the sign-in has happened; the seed is a convenience */
  }
  return { kind: "persona", persona: persona.id, signedIn: true };
}
