/**
 * WRITTEN ARABIC IS MODERN STANDARD ARABIC, WHATEVER THE CUSTOMER WRITES.
 *
 * 6 December 2026, on emiratespost.ae, in a voice session: the customer said
 * "هلا ميرا، بدي أجدد صندوق البريد" and Mira's next reply opened with
 * "بالله عليك!" ("I beg you!"), then "تأكيد سريع: … صح؟". The phrase was in the
 * stored reply, so the agent model wrote it: it mirrored the customer's
 * colloquial register and reached for a Gulf-sounding interjection as a warm
 * opener. Driven through the real route with the mock persona, three of six
 * conversations drifted the same way ("أيهما تبي تجدد؟", "تبغى تجدد").
 *
 * The prompt now says it (packages/core prompt: the register rule), and this
 * guard makes a slip impossible to show: the interjections a government
 * service never says are removed when they stand as a sentence or an opener,
 * and the commonest dialect forms are written in their standard form. Numbers,
 * Latin words, card keys and fences are never touched — only Arabic words, and
 * only whole ones — so a correction can never change a fact or break a block.
 * The voice has its own, opposite, rewrite (lib/emiratiDialect): the customer
 * HEARS Emirati and READS the formal Arabic, as the 2 November decision set.
 */

/** An Arabic LETTER (with its diacritics): the punctuation of the block (،؟) is a boundary, not part of a word. */
const AR = "[\\u0620-\\u0652\\u0670-\\u06D3\\u06D5\\u06FA-\\u06FF]";
/** A whole Arabic word, with a clitic prefix (و، ف، ب، ل) kept in front of its replacement. */
function word(w: string): RegExp {
  return new RegExp(`(?<!${AR})([وف]?)(?:${w})(?!${AR})`, "g");
}

/** Dialect forms → the standard word. Only forms with one clear standard reading. */
const DIALECT: Array<[RegExp, string, string]> = [
  [word("تبي|تبغى|تبغي|تبا|بدك|ودك"), "تريد", "تبي"],
  [word("تبين|تبغين"), "تريدين", "تبين"],
  [word("بدي|أبغى|ابغى|أبغي|ابغي|ودي"), "أريد", "بدي"],
  [word("بدكم|تبون|تبغون"), "تريدون", "بدكم"],
  [word("يبغى|يبي"), "يريد", "يبغى"],
  [word("وش|ايش|إيش|شو|شنو"), "ماذا", "شو"],
  [word("ليش"), "لماذا", "ليش"],
  [word("وين"), "أين", "وين"],
  [word("كيفك|شلونك|شحالك|شخبارك"), "كيف حالك", "كيفك"],
  [word("هلأ|دلوقتي|الحين|هسه|هسا"), "الآن", "الحين"],
  [word("كتير|وايد"), "كثيراً", "وايد"],
  [word("زين|ماشي|أوكي|اوكي|أوكيه|اوكيه|أوك|اوك"), "حسناً", "زين"],
  [word("ايوه|أيوه|ايوا|أيوا"), "نعم", "أيوه"],
  [word("جذي|كذا|هيك|كده|كدا"), "هكذا", "كذا"],
  [word("أكيد|اكيد"), "بالتأكيد", "أكيد"],
  [word("تمام"), "حسناً", "تمام"],
  // Not dialect, but the reviewer's rule of 21 September: showing options is عرض, not fetching (جلب).
  [word("سأجلب|سوف أجلب"), "سأعرض", "سأجلب"], [word("أجلب|اجلب"), "أعرض", "أجلب"], [word("نجلب|سنجلب"), "سنعرض", "نجلب"],
];
/** "…، صح؟" → "…، أليس كذلك؟" (only as a question tag: "صح" alone is also "correct"). */
const TAG_QUESTION = new RegExp(`(?<!${AR})صح[ \\t]*[؟?]`, "g");

/**
 * Interjections a government service does not write. Removed when they stand
 * on their own — the whole of a sentence, or an opener before the first one —
 * with the punctuation that followed them. A "- " button line never matches.
 */
const INTERJECTIONS = [
  "بالله عليك", "بالله عليكم", "بالله عليج", "والله العظيم", "والله", "يا رجل", "يا زلمة", "يا خوي", "يا أخوي", "يا اخوي",
  "يا طويل العمر", "أبشر", "ابشر", "أبشري", "ابشري", "حياك الله", "حياكم الله", "حياك", "حياج", "هلا والله", "هلا بك", "هلا بيك",
  "يا هلا وسهلا", "يا هلا", "يسلمو", "تسلم", "تسلمين", "تسلملي", "الله يسلمك", "ما عليك", "ولا يهمك", "على راسي", "على عيني",
  "من عيوني", "يا غالي", "آمر", "أمرك", "تم يا طويل العمر", "يا باشا", "يا بيه", "يا حبيبي", "يا حبي", "حبيبي",
];
const INTERJECTION = new RegExp(
  `(^|[\\n.!؟?])([ \\t]*)(?:${INTERJECTIONS.map((p) => p.replace(/ /g, "[ \\t]+")).join("|")})(?!${AR})[ \\t]*[!؟?.،,]*[ \\t]*`,
  "g"
);

export interface RegisterFix { text: string; changes: string[] }

/** The text in standard written Arabic; `changes` names what was corrected, for the log and the test. */
export function fixArabicRegister(text: string): RegisterFix {
  const changes: string[] = [];
  let out = text.replace(INTERJECTION, (m, lead: string, pad: string) => {
    changes.push(m.slice(lead.length + pad.length).trim().replace(/[!؟?.،,]+$/, "").trim());
    return lead + pad;
  });
  for (const [re, to, name] of DIALECT) {
    re.lastIndex = 0;
    if (!re.test(out)) continue;
    changes.push(name);
    re.lastIndex = 0;
    out = out.replace(re, `$1${to}`);
  }
  TAG_QUESTION.lastIndex = 0;
  if (TAG_QUESTION.test(out)) { changes.push("صح؟"); TAG_QUESTION.lastIndex = 0; out = out.replace(TAG_QUESTION, "أليس كذلك؟"); }
  return { text: out, changes };
}

/** The dialect and interjection forms present in a text, for the test and the probe. */
export function notStandard(text: string): string[] {
  return fixArabicRegister(text).changes;
}

/** A runaway sentence (no boundary at all) is released at a word boundary past this many characters. */
const RUNAWAY = 400;
/** A sentence boundary: a newline, or end punctuation followed by whitespace. */
const BOUNDARY = /[\n]|[.!؟?](?=\s)/g;

/**
 * The same correction, streaming. A segment goes out only at a sentence
 * boundary (a newline, or end punctuation with the whitespace after it already
 * seen), so an interjection, which is only ever removed at a sentence start,
 * and a dialect word can never be split across two deltas. The last two
 * characters emitted are kept as context, so the boundary before a segment is
 * seen across the cut. The guard is an identity on English and on fences:
 * only Arabic words change.
 */
export function arabicRegisterGuard() {
  let buf = "";
  let prev = ""; // the last characters emitted, as context for the next segment
  let emitted = false;
  const changes: string[] = [];
  const emit = (segment: string): string => {
    if (!segment) return "";
    const fixed = fixArabicRegister(prev + segment);
    changes.push(...fixed.changes);
    let out = fixed.text.slice(prev.length);
    // A removed opener leaves its blank lines in front of the reply.
    if (!emitted) out = out.replace(/^\s+/, "");
    if (out) { emitted = true; prev = out.slice(-2); }
    return out;
  };
  return {
    push(delta: string): string {
      buf += delta;
      let cut = -1;
      BOUNDARY.lastIndex = 0;
      for (let m = BOUNDARY.exec(buf); m; m = BOUNDARY.exec(buf)) cut = m.index;
      if (cut < 0) {
        if (buf.length < RUNAWAY) return "";
        cut = Math.max(buf.lastIndexOf(" ", buf.length - 32), buf.lastIndexOf("\t", buf.length - 32));
        if (cut <= 0) return "";
      }
      const segment = buf.slice(0, cut + 1);
      buf = buf.slice(cut + 1);
      return emit(segment);
    },
    flush(): string {
      const segment = buf;
      buf = "";
      return emit(segment);
    },
    /** What was corrected this turn, for the log. */
    changed(): string[] { return [...new Set(changes)]; },
  };
}
