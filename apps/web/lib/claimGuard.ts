/**
 * TWO KINDS OF UNSOURCED CLAIM, TAKEN OUT OF THE REPLY (7 December 2026).
 *
 * The final staging audit left two claims no source supported, both of a kind
 * the prompt already forbids and the model still writes now and then:
 *  - a guess about why or how much: "pricing can depend on the emirate chosen",
 *    "this may be a temporary issue", "this sometimes happens";
 *  - a promised time for someone else's action: "the team will call you today"
 *    (the customer had asked for today; nothing guarantees it).
 * The guess goes with its sentence; the promised time goes, the promise of a
 * call stays ("the team will call you"). Fences are untouched.
 */

/** A whole sentence that is only a guess about why, or about how prices vary. */
const GUESS = new RegExp(
  [
    String.raw`[^.!?\n]*\b(?:pric(?:e|es|ing)|fees?|costs?)\b[^.!?\n]*\b(?:can|may|might|could|will)?\s*(?:vary|varies|depend|depends|differ|differs)\b[^.!?\n]*[.!?]?`,
    String.raw`[^.!?\n]*\b(?:this|it|that)\s+(?:may|might|could)\s+be\s+(?:a\s+)?temporary\b[^.!?\n]*[.!?]?`,
    String.raw`[^.!?\n]*\bthis\s+sometimes\s+happens\b[^.!?\n]*[.!?]?`,
    String.raw`[^.؟!\n]*(?:الأسعار|السعر|الرسوم)[^.؟!\n]*(?:تختلف|يختلف|تتفاوت|يتفاوت|تعتمد|يعتمد)[^.؟!\n]*[.؟!]?`,
    String.raw`[^.؟!\n]*(?:قد يكون|ربما يكون)\s+(?:هذا\s+)?(?:خلل|عطل|تأخير)\s+(?:مؤقت|مؤقتاً|تقني)[^.؟!\n]*[.؟!]?`,
  ].join("|"),
  "gi"
);

/** "will call you today" → "will call you": a time promised for someone else. */
const WHEN_EN = /\b(will\s+(?:call|contact|reach(?:\s+out\s+to)?|get\s+back\s+to|get\s+in\s+touch\s+with)\s+you(?:\s+back)?(?:\s+on\s+[^.!?\n]*?)?)\s+(today|tomorrow|shortly|soon|within\s+[^.,;!?\n]+|in\s+the\s+next\s+[^.,;!?\n]+|by\s+(?:the\s+end\s+of\s+)?(?:today|tomorrow))\b/gi;
const WHEN_AR = /((?:سيتصل|سيتواصل|سيعاود)[^.؟!\n]{0,40}?)\s+(?:اليوم|غداً|غدا|قريباً|قريبا|خلال\s+[^.،؟!\n]+)/g;

export function fixClaims(text: string): { text: string; removed: string[] } {
  const removed: string[] = [];
  const out = text
    .split(/(```[\s\S]*?```|```[\s\S]*$)/)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      let p = part.replace(GUESS, (m) => { removed.push(m.trim()); return ""; });
      // "on <number>" between the verb and the time is kept: "will call you on +971 … today" → "will call you on +971 …"
      p = p.replace(WHEN_EN, (_m, keep: string, when: string) => { removed.push(when.trim()); return keep; });
      p = p.replace(WHEN_AR, (m, keep: string) => { removed.push(m.slice(keep.length).trim()); return keep; });
      if (removed.length) p = p.split("\n").map((l) => l.replace(/^[ \t]+(?=\S)/, "")).join("\n");
      return p.replace(/[ \t]{2,}/g, " ").replace(/ +([.,،؟?!])/g, "$1").replace(/\n[ \t]+\n/g, "\n\n").replace(/\n{3,}/g, "\n\n");
    })
    .join("");
  return { text: out, removed };
}

/** Streaming: whole lines (a sentence never spans one), fence state carried. */
export function claimGuard() {
  let buf = "";
  let inFence = false;
  const removed: string[] = [];
  const emit = (segment: string): string => {
    if (!segment) return "";
    return segment.split("\n").map((line) => {
      const toggles = (line.match(/```/g) ?? []).length % 2 === 1;
      if (inFence || /```/.test(line)) { if (toggles) inFence = !inFence; return line; }
      const f = fixClaims(line); removed.push(...f.removed); return f.text.trimEnd();
    }).join("\n");
  };
  return {
    push(delta: string): string { buf += delta; const cut = buf.lastIndexOf("\n"); if (cut < 0) return ""; const seg = buf.slice(0, cut + 1); buf = buf.slice(cut + 1); return emit(seg); },
    flush(): string { const seg = buf; buf = ""; return emit(seg); },
    removed(): string[] { return [...new Set(removed)]; },
  };
}
