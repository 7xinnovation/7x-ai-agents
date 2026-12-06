/**
 * NO DASHES IN PROSE (7 December 2026).
 *
 * The prompt has forbidden the em-dash and the en-dash since the summer ("keeps
 * replies clean and human, not machine-generated"), and the model still writes
 * one in roughly a quarter of its English replies: "Payment received — thank
 * you", "the box number and emirate — one more year is the default". The rule
 * is now enforced here, on the stream: in prose, a dash with the clause it
 * joins becomes a comma (an Arabic comma in Arabic), and a dash between two
 * numbers becomes a hyphen ("1–2 years" → "1-2 years"). Fenced blocks are left
 * alone: the saved-details switch is written "Use my saved details — <…>" by
 * the server and parsed back by the dash (lib/billingForm useSavedAnswer).
 */

const DASH = /[—–]/;

/** The text with its prose dashes rewritten; fences untouched. */
export function fixDashes(text: string): string {
  return text
    .split(/(```[\s\S]*?```|```[\s\S]*$)/)
    .map((part, i) => (i % 2 === 1 ? part : part
      // No emoji either (the same prompt rule): the symbol goes, with the space before it.
      .replace(/[ \t]*(?:[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F900}-\u{1F9FF}]\u{FE0F}?)+/gu, "")
      .replace(/(\d)\s*[\u2014\u2013]\s*(\d)/g, "$1-$2")
      // A dash that opens a line stands for a bullet; the line keeps its shape.
      .replace(/(^|\n)[ \t]*[\u2014\u2013]+[ \t]*/g, "$1- ")
      .replace(/[ \t]*[\u2014\u2013]+[ \t]*/g, (m, offset: number, s: string) => {
        const before = s.slice(Math.max(0, offset - 40), offset);
        const arabic = /[\u0620-\u064A]/.test(before) && !/[A-Za-z]/.test(before.slice(-12));
        return arabic ? "\u060C " : ", ";
      })))
    .join("");
}

/** How much is held back so a dash and its spaces, or a fence's backticks, are never cut in two. */
const HOLD = 8;

/** The same, streaming: text goes out HOLD characters behind, never in the middle of a run of backticks. */
export function dashGuard() {
  let buf = "";
  let inFence = false;
  /** The last characters emitted: the context a dash at a segment start is judged in (line start? Arabic?). */
  let prev = "";
  const emit = (segment: string): string => {
    if (!segment) return "";
    // Fence state carries across segments: only the prose parts are rewritten.
    const parts = segment.split("```");
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      // The context is for line starts and script only: its backticks would read as a fence.
      const ctx = (i === 0 ? prev : "```").replace(/`/g, " ");
      out.push(inFence ? parts[i]! : fixDashes(ctx + parts[i]!).slice(ctx.length));
      if (i < parts.length - 1) inFence = !inFence;
    }
    const text = out.join("```");
    prev = (prev + text).slice(-40);
    return text;
  };
  return {
    push(delta: string): string {
      buf += delta;
      if (buf.length <= HOLD) return "";
      let cut = buf.length - HOLD;
      while (cut > 0 && (buf[cut] === "`" || buf[cut - 1] === "`" || DASH.test(buf[cut - 1]!) || buf[cut - 1] === " " || /[\uD800-\uDBFF]/.test(buf[cut - 1]!) || /[\uDC00-\uDFFF\uFE0F]/.test(buf[cut]!))) cut--;
      if (cut <= 0) return "";
      const segment = buf.slice(0, cut);
      buf = buf.slice(cut);
      return emit(segment);
    },
    flush(): string {
      const segment = buf;
      buf = "";
      return emit(segment);
    },
  };
}
