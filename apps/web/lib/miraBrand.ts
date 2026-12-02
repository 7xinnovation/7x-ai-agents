/**
 * MIRA 2.0 — the look and feel the PMO ordered on 2 December 2026.
 *
 * One palette for every service the assistant fronts. The reference is the
 * PMO's "MIRA · Flow Template" (the service example in the branding package)
 * and the walkthrough video: pearl ground, slate for anything pressed, mist for
 * what Mira says, sand for a status line, sage for a thing that is done. The
 * tenant keeps its LOGO (it sits under the Mira lockup, as the entity's mark
 * sits under the service title in the template) and nothing else of its theme
 * inside the chat.
 *
 * The CSS that reads these variables is app/mira.css. Keep the two in step.
 */
export const MIRA = {
  /** Ink — body text. */
  text: "#071e2c",
  /** The quieter ink — captions, timestamps, labels. */
  textMuted: "#505b71",
  /** Slate — the primary: pressed buttons, the chosen option, links. */
  primary: "#344456",
  primaryFg: "#ffffff",
  /** Pearl — the page. */
  surface: "#f9f8f5",
  /** The warm neutral under a row of fees or a detail block. */
  surfaceMuted: "#f4f3f0",
  /** Mist — Mira's bubble, and the hover on a white row. */
  mist: "#dde6ed",
  /** Hairline edges. */
  border: "rgba(3, 22, 33, 0.08)",
  /** Sage — paid, done, added. */
  success: "#728a7b",
  /** Sand — the status line's dot, a note worth a glance. */
  warning: "#c9a56a",
  danger: "#b4433a",
  /** The mark's own colour (every file in MIRA LOGO FILES is cut in it). */
  logo: "#596d84",
} as const;

/**
 * THE ENTITY'S MARK UNDER THE TITLE.
 *
 * The template keeps a list of entities with the logo each one shows under
 * the service title; "Emirates Post Group (7X)" shows the 7X mark, cut from
 * the template itself (public/entity-epg.svg). Every service here belongs to
 * that entity. An entity the template does not list falls back to the
 * tenant's own logo from its theme.
 */
const MIRA_ENTITIES: Record<string, { logo: string; name: string }> = {
  nxn: { logo: "/entity-epg.svg", name: "Emirates Post Group (7X)" },
  epgl: { logo: "/entity-epg.svg", name: "Emirates Post Group (7X)" },
  ep: { logo: "/entity-epg.svg", name: "Emirates Post Group (7X)" },
};
export function entityMark(tenantSlug: string | undefined, fallback: { logo?: string; name: string }): { src: string; alt: string } | null {
  const e = tenantSlug ? MIRA_ENTITIES[tenantSlug] : undefined;
  if (e) return { src: e.logo, alt: e.name };
  return fallback.logo ? { src: fallback.logo, alt: fallback.name } : null;
}

export const MIRA_FONT = "'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
export const MIRA_FONT_AR = "'IBM Plex Sans Arabic', 'IBM Plex Sans', 'SF Arabic', 'Geeza Pro', 'Noto Naskh Arabic', system-ui, sans-serif";

/** The --c-* variables the widget's CSS is written against, in Mira's values. */
export function miraRootVars(): Record<string, string> {
  return {
    "--c-primary": MIRA.primary,
    "--c-primary-fg": MIRA.primaryFg,
    "--c-surface": MIRA.surface,
    "--c-surface-muted": MIRA.surfaceMuted,
    "--c-text": MIRA.text,
    "--c-text-muted": MIRA.textMuted,
    "--c-border": MIRA.border,
    "--c-success": MIRA.success,
    "--c-warning": MIRA.warning,
    "--c-danger": MIRA.danger,
    "--c-mist": MIRA.mist,
    "--c-font-body": MIRA_FONT,
    "--c-font-heading": MIRA_FONT,
  };
}
