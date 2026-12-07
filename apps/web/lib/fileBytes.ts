/**
 * FILE BYTES NEVER REACH THE MODEL.
 *
 * 7 December 2026, prod: two signed-in renewals failed on their first turn with
 * "prompt is too long: 2099214 tokens > 1000000 maximum". Emirates Post's
 * Guest/Renewal/Details answers, for a box with authorised agents, with each
 * agent's ID photos as base64 (boxAgentDetail[].attachments[].attachment).
 * The renewal handler re-serialises the whole response when it adds the
 * upgrade note, past the 4,000-character cut every other result gets, so the
 * photos went to the model: megabytes of an ID image nobody can use, and a
 * customer who could not renew at all.
 *
 * A response is cleaned the moment it is read, before it is logged, parsed or
 * shown to anything: every string that is a file (a long base64 run or a data:
 * URI) becomes a short note naming its size. The file name next to it stays,
 * so "an ID is on file for this agent" can still be said truthfully.
 */

const BASE64_RUN = /^[A-Za-z0-9+/=\r\n]+$/;
const MIN_FILE_CHARS = 1000;

function isFileString(s: string): boolean {
  if (s.length < MIN_FILE_CHARS) return false;
  if (/^data:[\w.+-]+\/[\w.+-]+;base64,/i.test(s)) return true;
  return BASE64_RUN.test(s);
}

function note(s: string): string {
  const kb = Math.max(1, Math.round((s.length * 3) / 4 / 1024));
  return `[file omitted, about ${kb} KB]`;
}

function clean(v: unknown, count: { n: number }): unknown {
  if (typeof v === "string") {
    if (isFileString(v)) { count.n++; return note(v); }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => clean(x, count));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = clean(x, count);
    return out;
  }
  return v;
}

/** The response text with every embedded file replaced by a note; unchanged when there is none or it is not JSON. */
export function withoutFileBytes(text: string): { text: string; omitted: number } {
  if (text.length < MIN_FILE_CHARS) return { text, omitted: 0 };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { text, omitted: 0 }; }
  const count = { n: 0 };
  const cleaned = clean(parsed, count);
  return count.n ? { text: JSON.stringify(cleaned), omitted: count.n } : { text, omitted: 0 };
}
