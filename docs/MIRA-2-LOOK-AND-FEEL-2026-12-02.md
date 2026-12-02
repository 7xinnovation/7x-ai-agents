# Mira 2.0 — the look and feel the PMO ordered (2 December 2026)

The PMO sent a branding package (`mira-branding-update`: the logo files, a
service example template and a walkthrough video) and ordered the assistant's
look, feel and experience changed to match it. This note records what the
package says, what changed in the product, and the decisions taken where the
package and the product differ.

## What the package says

**The mark.** A falcon of fine lines, in one colour, `#596d84`. It comes as an
icon on its own, a horizontal lockup (Latin "mira" · falcon · Arabic "ميره") and
a vertical one. The reference app's header wears a two-line lockup — the Arabic
over the Latin, no falcon — which is what the template ships and what the chat
now wears (`/mira-lockup.svg`). The icon sits inside the pearl.

**The palette** (read from the template's CSS, not guessed):

| Role | Value | Where the template uses it |
|---|---|---|
| Ink | `#071e2c` | body text; `#031621` for the darkest |
| Quiet ink | `#505b71`, `#6b747d` | captions, placeholders, timestamps |
| Slate | `#344456` | pressed buttons, the chosen option, "Add to calendar" |
| Mist | `#dde6ed` | Mira's bubble; the hover on a white row |
| Pearl | `#f9f8f5`, `#f7f6f2` | the page |
| Warm fill | `#f4f3f0` | the block under a row of fees |
| Sand | `#e5c8a1`, `#d4b483` | the status line's dot, the warm bloom on the page |
| Sage | `#728a7b` | paid, done, added |
| Hairline | `rgba(3,22,33,.08)` | every edge |

The page is a pearl with a cool mist in one top corner
(`linear-gradient(208deg, #9db0c0, #f9f8f5 48%)`) and a warm sand bloom low on
the other side. The journey card's head is the "brand" gradient
`linear-gradient(135deg, #4a5d6e, #a2b4a8, #d8c7a5)`.

**Type.** IBM Plex Sans (400–700) and IBM Plex Sans Arabic. 13–15px body,
17–22px titles, 28–30px for an amount or a calendar day.

**Shape.** 18px bubbles, 16px rows, 24–28px cards, 100px pills, 50% discs.
Shadows are slate-tinted and soft: `0 1px 3px rgba(52,68,86,.08)` on a chip,
`0 6px 16px rgba(2,0,29,.06)` on a row, `0 2px 6px rgba(2,0,29,.06), 0 14px
28px -10px rgba(20,40,60,.3)` on a card.

**The parts.** A centred title with the entity's logo under it, a white disc for
each control; Mira in mist with the time inside the bubble, the person in white
on a soft shadow; a status line ("● Found in Mira services") centred under a
message; choices as white rows with a chevron, the chosen one turned slate; a
yes/no as a slate pill over a white one; "Here's what you're paying" with the
amount large and the fees in a warm block; a composer that is a white pill
reading "Ask Mira" and ending in the pearl.

## What changed

- `apps/web/lib/miraBrand.ts` — the palette and the `--c-*` variables the
  widget's CSS is written against, in Mira's values.
- `apps/web/app/mira.css` — the look, loaded after `globals.css`. It restyles
  every part listed above on top of the existing layout, breakpoints and
  motion, so those did not have to be rewritten.
- `apps/web/app/globals.css` — IBM Plex Sans and IBM Plex Sans Arabic are
  self-hosted (`public/fonts/plex-*.woff2`, the Google Fonts subsets) and are
  the default faces. PP Valve and Tajawal stay declared for anything that still
  names them.
- `apps/web/app/embed/[agent]/Experience.tsx` — the chat reads Mira's variables
  instead of the tenant's colours and fonts; the header carries the lockup
  centred with the tenant's logo under it; the avatar beside each message is
  gone (the reference has none); the voice control is the pearl; the composer
  says "Ask Mira" / "اسأل ميره".
- `apps/web/app/m/[agent]/[cid]/page.tsx` — the mobile upload page wears the
  same palette.
- `packages/embed/src/index.ts` (and the built `public/dialog.js`) — the
  launcher is slate on every host; the tenant's primary is no longer applied.
- `apps/web/app/icon.svg` — the falcon is the favicon. The root title is "Mira".
- The payment return pages, the mock checkout, the UAE PASS and sign-in finish
  pages, the EPGL declaration page, the error page, the receipt's and the
  transactional email's fallback colours — recoloured to the palette.
- Assets added under `public/`: `mira-icon.svg`, `mira-lockup.svg`,
  `mira-logo-hori.svg`, `mira-logo-vert.svg`.

## Second pass, the same evening: the experience, not only the colours

The first pass kept the old layout (a split view with the application docked
beside the chat, product cards in a grid, a row of chips in the header) in the
new palette. It did not read as the reference. The second pass rebuilt the
parts the reference is made of:

- **The journey card.** Every block that presents a choice or takes a payment
  (option cards, the review summary, the switches, the payment) is wrapped in
  the reference's card: the journey's name on the brand gradient, a white card
  under it, a dot per step along the bottom. A step's blocks fold into ONE card
  (`RailItem` + `foldRails` in `Markdown.tsx`; the name and dots come from
  `RailContext`, set by the Experience). Before a journey is chosen the card
  has no head.
- **Choices as rows.** Option cards are rows: title, a line under it, the price
  at the end, a chevron; the chosen one turns slate. One per line.
- **Slide to pay.** `SlideToPay` replaces the pay button in both payment cards
  (the gateway's own page and the backend's hosted page). The knob is a button,
  so Enter or Space pays as well; a slide that stops short springs back.
- **The header.** One disc on the left opens a menu (the application, the
  language, start over, expand, withdraw permission); the service's name sits
  in the middle with the entity's logo under it (the Mira lockup until a
  service is chosen); the person's control on the right. The steps strip above
  the conversation is gone — the card's dots carry it.
- **The application is a sheet**, opened from the menu or the composer's plus,
  at every width. The conversation is one centred column (640px) on a desktop,
  as a phone app would be shown there.
- **The composer** begins with a plus (opens the application) and ends in the
  pearl; the person's bubble carries the two ticks after its time.

## Decisions

**One look for every service.** Inside the chat the tenant's `theme.colors`,
`fontFamily`, `bodyFont` and `headingFont` are no longer read. The tenant keeps
its logo, shown small under the lockup, the way the template sets the entity's
mark under the service title. The admin console's Branding tab still edits
these fields; they still drive the receipt and the transactional email (an
entity's documents carry the entity's colour) and the admin lists, and nothing
else. No database change was needed for this.

**The header on a phone.** The reference centres its title between one control
on each side. The widget can carry five. Up to three share the row with the
lockup; four or more move to a second row under it (`:has()`), so the lockup is
always centred and every control keeps its 36px target.

**The card does not slide.** The template's journey card slides between steps
inside one card; here each step's card arrives as its own message, with the
dots showing where the step sits in the journey. Sliding back to an earlier
step would need the conversation to rewind, which it does not do.

**Not touched.** The admin console and the developer portal keep 7X's own look;
the order was about the customer's experience. The older Mira PNGs
(`mira-onlight.png`, `mira-lockup.png` and the `aisha-*` files) are no longer
referenced by `apps/web` and can be deleted once nothing outside it needs them.

## Verifying

Local: `npm run dev`, then `/_phone-preview.html` (390px EN, 390px AR, 900px
EPGL) and `/embed/nxn-dialog`. The template itself opens from the package
folder over a local HTTP server (`python3 -m http.server`); Chrome will not
load it from `file://`. Its hidden "Prototype" tab (unhide `.jpanel>.fttabs`)
is the full reference app the video was recorded from.
