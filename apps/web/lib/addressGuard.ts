/**
 * NO WEB ADDRESS FROM MEMORY (7 December 2026).
 *
 * The final staging audit caught it: tracking was unavailable, and Mira wrote
 * "emiratespost.ae/all-services/track-a-package", a page no tool result and no
 * reference passage gave her, the turn after the prompt had been told never
 * to. A prompt rule alone did not hold, so the reply is checked here.
 *
 * Allowed: the pages the system itself links (Emirates Post's terms and FAQ
 * and its home page), UAE PASS, the payment pages (Emirates Post's gateway
 * and the payment provider), and relative links the widget resolves. Any
 * other address is taken out: a line that was only that address (a bullet "Tracking page: …") goes
 * entirely, and in a sentence the address alone is removed. Fenced blocks are
 * left to their parsers; the pay block carries the gateway URL.
 */

const URL_RE = /\[([^\]]*)\]\(((?:https?:\/\/)[^)\s]+)\)|(?:https?:\/\/[^\s)\]<>"']+|\b(?:www\.)?emiratespost\.ae\/[^\s)\]<>"']*)/gi;

export function addressAllowed(raw: string): boolean {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return false; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "").toLowerCase();
  if (host === "emiratespost.ae") return path === "" || /^\/(?:ar|en)?$/.test(path) || /^(?:\/(?:ar|en))?\/(?:faq|terms[-\w]*)$/.test(path);
  if (/(^|\.)uaepass\.ae$/.test(host)) return true;
  if (/(^|\.)ngenius-payments\.com$/.test(host) || /(^|\.)noqodi\.com$/.test(host) || /(^|\.)uaepay\.ae$/.test(host)) return true;
  if (/^box(-stg)?\.emiratespost\.ae$/.test(host)) return true; // Emirates Post's own portal and payment return
  if (/(^|\.)7x\.ae$/.test(host) || /(^|\.)7x-lab\.com$/.test(host) || /azurewebsites\.net$/.test(host) || host === "localhost" || host === "127.0.0.1") return true; // this deployment (receipts, mock checkout)
  return false;
}

/** The text with every address the system did not give taken out; fences untouched. */
export function fixAddresses(text: string): { text: string; removed: string[] } {
  const removed: string[] = [];
  const out = text
    .split(/(```[\s\S]*?```|```[\s\S]*$)/)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part
        .split("\n")
        .map((line) => {
          let bad = false;
          const replaced = line.replace(URL_RE, (m, label: string | undefined, href: string | undefined) => {
            const url = href ?? m;
            if (addressAllowed(url)) return m;
            bad = true;
            removed.push(url);
            return label && label.trim() && !/https?:|\.ae\b|\.com\b/i.test(label) ? label : "";
          });
          if (!bad) return line;
          // A line that was the address with a label ("- **Tracking page:** …") goes entirely.
          const rest = replaced.replace(/[*_`>\-–:·•\s]+/g, " ").trim();
          if (!rest || /^[\p{L}\s]{0,40}$/u.test(rest) && /[:：]\s*\**\s*$/.test(replaced.replace(/\s+$/, ""))) return null;
          return replaced.replace(/\s+([.,،;:])/g, "$1").replace(/[ \t]{2,}/g, " ").replace(/(?:on|at|via|here|في|على)\s*[:.]?\s*$/i, (m) => m).trimEnd();
        })
        .filter((l): l is string => l !== null)
        .join("\n");
    })
    .join("");
  return { text: out, removed };
}

/** Streaming: whole lines only (an address never spans a line), fence state carried across. */
export function addressGuard() {
  let buf = "";
  let inFence = false;
  const removed: string[] = [];
  const emit = (segment: string): string => {
    if (!segment) return "";
    const lines = segment.split("\n");
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const isLast = i === lines.length - 1;
      const fenceToggles = (line.match(/```/g) ?? []).length % 2 === 1;
      if (inFence || /```/.test(line)) { out.push(line); if (fenceToggles) inFence = !inFence; continue; }
      const fixed = fixAddresses(line);
      removed.push(...fixed.removed);
      if (fixed.removed.length && fixed.text === "" && !isLast) continue; // the whole line went: drop its newline too
      out.push(fixed.text);
    }
    return out.join("\n");
  };
  return {
    push(delta: string): string {
      buf += delta;
      const cut = buf.lastIndexOf("\n");
      if (cut < 0) return "";
      const segment = buf.slice(0, cut + 1);
      buf = buf.slice(cut + 1);
      return emit(segment);
    },
    flush(): string { const segment = buf; buf = ""; return emit(segment); },
    removed(): string[] { return [...new Set(removed)]; },
  };
}
