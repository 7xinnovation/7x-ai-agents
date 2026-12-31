# Third-party PO Box renewal — requirements

**Date:** 21 December 2026
**Status:** not a launch blocker; first release is the authenticated user's own
boxes only. This lists what is needed to renew a box on **another** person's
behalf in a later release.

The first release renews boxes that belong to the signed-in citizen. The AGSP
identity token answers "who is signed in", and that citizen's own boxes and own
UAE Pay identity drive the journey. Acting for someone else needs more than the
signed-in identity, because none of the citizen's own proofs say anything about
the other person or the authority to act for them.

## What we need to add this

1. **Who is the beneficiary.** A verified identifier for the person whose box is
   being renewed — their PO Box number is not enough, because reading and
   writing their subscription needs their identity. Either their Emirates ID, or
   an opaque beneficiary reference Mira resolves, agreed with Mira.

2. **Proof of authority.** Something that proves the signed-in citizen may act
   for the beneficiary: a delegation or consent record. In AGSP terms this is a
   claim or token Mira issues in addition to the citizen's identity token —
   today's identity token speaks only for the signed-in person. We need its
   shape, its issuer, and how it is bound to the request (so it cannot be
   replayed for a different beneficiary).

3. **Whose details are used.** The first release uses only the signed-in user's
   own saved details. For third-party renewal we need to know, per field:
   - **Contact** (name, email, mobile): the beneficiary's, or the agent's?
     Receipts and any OTP must reach the right person.
   - **Payment**: who pays — the signed-in agent's UAE Pay, or the beneficiary's?
     One-click UAE Pay opens the payment against an Emirates ID; which one.
   - **Address / auto-renewal**: these belong to the beneficiary's box and only
     its holder can change auto-renewal, so a third party may be read-only there.

4. **Assurance level.** Whether acting for another person requires `SOP3`, and
   whether the beneficiary must themselves have consented at a given level.

5. **Emirates Post support.** Confirm Emirates Post's own renewal/save API
   accepts a renewal where the payer and the subscriber differ, and how it wants
   the two identities passed. The platform can only pass through what their API
   accepts.

## What is already in place

- The agent already refuses to reuse details that are not the signed-in user's,
  and asks for explicit approval before terms or payment. That guard is the
  right default and stays; third-party renewal relaxes it only along the
  dimensions above, and only with proof of authority.
- The AGSP verification layer (see `MIRA-AGSP-INTEGRATION-2026-12-21.md`) already
  binds every identity token to one message and one citizen, so adding a
  delegation claim is an extension of a verified path, not a new trust model.

## Proposed next step

A short design note once Mira shares the delegation/consent model, then an
estimate. No code is needed before that; building against an unknown delegation
shape would be guesswork.
