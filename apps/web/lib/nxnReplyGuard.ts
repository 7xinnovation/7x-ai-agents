/**
 * Two Emirates Post reply fixes, applied line by line to the stream (23 Dec 2026).
 *
 * 1. IT IS "KEY DELIVERY". The portal and the website call the AED 30 service
 *    Key Delivery; the agent said "courier fee", copied from older config and
 *    tool text. Whatever the source, the customer reads the portal's name.
 *
 * 2. ONE MENU PER MESSAGE. A tester was shown the box-number picker AND the
 *    rental-duration cards in the same reply — "Which number would you like?
 *    ... And how long would you like to rent for?" — and could only answer one.
 *    Once a choice block has gone out, a later ```cards block in the same reply
 *    is dropped together with the line that introduces it; the next turn asks
 *    it on its own. A later ```buttons block is kept: under a menu those are
 *    navigation ("Show more numbers", "Different branch"), part of the menu.
 *
 * The prose after the first menu is HELD until we know whether a second menu
 * follows, and that has to survive the mid-turn flushes (every tool round
 * flushes the guards, and the second question is usually written before the
 * tool call that prices it). Only endTurn() releases it.
 */

const CHOICE_OPEN = /^[ \t]*```[ \t]*(cards|buttons|select)\b/i;
const CARDS_OPEN = /^[ \t]*```[ \t]*cards\b/i;
const ANY_OPEN = /^[ \t]*```[ \t]*[a-z]+/i;
const CLOSE = /^[ \t]*```[ \t]*$/;

/** Keep a capital where the replaced word had one (sentence starts). */
const cap = (orig: string, next: string) => (/^[A-Z]/.test(orig) ? next[0]!.toUpperCase() + next.slice(1) : next);

export function keyDeliveryWording(line: string): string {
  return line
    .replace(/\bkey courier delivery\b/gi, "Key Delivery")
    .replace(/\bkey delivery by courier\b/gi, "Key Delivery")
    .replace(/\bcourier delivery\b/gi, "Key Delivery")
    .replace(/\bcourier fee\b/gi, "Key Delivery fee")
    .replace(/\bcourier charge\b/gi, "Key Delivery fee")
    // The verb too (retest 24 Dec: "We'll courier the key to your address").
    .replace(/\bcourier(s|ed|ing)?(?=\s+(?:the|your|a|it|them|keys?)\b)/gi, (m, sfx: string | undefined) =>
      cap(m, ({ s: "delivers", ed: "delivered", ing: "delivering" } as Record<string, string>)[(sfx ?? "").toLowerCase()] ?? "deliver"))
    .replace(/\bcouriered\b/gi, (m) => cap(m, "delivered"))
    // "by courier" says HOW, so it becomes WHERE (prod 28 Dec: "delivers your PO
    // Box key by Key Delivery"). Already followed by a destination, it just goes.
    .replace(/\s*\b(?:by|via) courier\b(?=\s+to\b)/gi, "")
    .replace(/\b(?:by|via) courier\b/gi, "to your address")
    .replace(/\bthe courier\b/gi, (m) => cap(m, "the delivery team"))
    .replace(/\ba courier\b/gi, "Key Delivery")
    .replace(/\bcourier\b/gi, (m) => cap(m, "delivery"))
    .replace(/رسوم بريد سريع/g, "رسوم توصيل المفتاح");
}

/**
 * THE OFFER SAYS WHAT A SECOND ONE COSTS (24 Dec 2026). The "Add a
 * representative — Included" card said the first is included and nothing about
 * the rest; the tester asked for both. The figure is not known before the box is
 * reserved, so the card says that it is charged and that the amount comes
 * before payment.
 */
const REP_ADD_TITLE = /^\s*-\s*(?:title:\s*)?add (?:a |an )?(?:representative|authori[sz]ed agent)\b/i;
const REP_ADD_TITLE_AR = /^\s*-\s*(?:title:\s*)?إضافة (?:ممثل|مندوب)/;
const REP_NOTE_EN = "Each additional representative is charged; the amount is shown before payment.";
const REP_NOTE_AR = "كل ممثل إضافي برسوم تظهر قبل الدفع.";
const ITEM_START = /^\s*-\s/;
const DESC = /^(\s*)desc:\s*(.*)$/i;

export function nxnReplyGuard(enabled: () => boolean) {
  let line = "";
  let repCard: "en" | "ar" | null = null; // inside a cards fence, in the add-representative item
  let seenChoice = false; // a choice block has gone out this turn
  let mode: "prose" | "fence" | "dropping" = "prose";
  let pending = ""; // prose after the first menu, held
  let dropped = 0;
  let ended = false;

  const onLine = (l: string): string => {
    const bare = l.replace(/\r?\n$/, "");
    const text = keyDeliveryWording(l);
    if (mode === "dropping") {
      if (CLOSE.test(bare)) mode = "prose";
      return "";
    }
    if (mode === "fence") {
      const nl = l.endsWith("\n") ? "\n" : "";
      if (repCard) {
        const d = DESC.exec(bare);
        if (d) {
          const lang = repCard;
          repCard = null;
          if (/additional|إضاف/i.test(d[2]!)) return text;
          const extra = lang === "ar" ? REP_NOTE_AR : REP_NOTE_EN;
          return `${d[1]}desc: ${d[2]!.replace(/[.\s]*$/, "")}${d[2]!.trim() ? ". " : ""}${extra}${nl}`;
        }
        if (ITEM_START.test(bare) || CLOSE.test(bare)) {
          // The item had no description: give it one.
          const lang = repCard;
          repCard = null;
          const add = `  desc: ${lang === "ar" ? REP_NOTE_AR : REP_NOTE_EN}\n`;
          if (CLOSE.test(bare)) mode = "prose";
          if (REP_ADD_TITLE.test(bare)) repCard = "en";
          else if (REP_ADD_TITLE_AR.test(bare)) repCard = "ar";
          return add + text;
        }
        return text;
      }
      if (CLOSE.test(bare)) { mode = "prose"; return text; }
      if (REP_ADD_TITLE.test(bare)) repCard = "en";
      else if (REP_ADD_TITLE_AR.test(bare)) repCard = "ar";
      return text;
    }
    // prose
    if (CHOICE_OPEN.test(bare)) {
      if (seenChoice && CARDS_OPEN.test(bare)) {
        // The line introducing the second menu goes with it; the rest of the
        // held prose (usually the FIRST menu's question) is kept.
        dropped++;
        const lines = pending.split(/(?<=\n)/);
        let i = lines.length - 1;
        while (i >= 0 && !lines[i]!.trim()) i--;
        const out = i >= 0 ? lines.slice(0, i).join("") : "";
        pending = "";
        mode = "dropping";
        return out;
      }
      seenChoice = true;
      mode = "fence";
      const out = pending + text;
      pending = "";
      return out;
    }
    if (ANY_OPEN.test(bare)) {
      mode = "fence";
      const out = pending + text;
      pending = "";
      return out;
    }
    if (seenChoice) {
      pending += text;
      return "";
    }
    return text;
  };

  return {
    push(d: string): string {
      if (!enabled()) return d;
      line += d;
      let out = "";
      for (let i = line.indexOf("\n"); i !== -1; i = line.indexOf("\n")) {
        out += onLine(line.slice(0, i + 1));
        line = line.slice(i + 1);
      }
      return out;
    },
    flush(): string {
      if (!enabled()) return "";
      // A partial line is only released at the end of the turn or when it
      // cannot be a fence opener; a fence opener is never split by a flush in
      // practice, but holding it keeps the classification correct.
      if (!ended) {
        if (line && !line.trimStart().startsWith("`")) {
          const l = line;
          line = "";
          return onLine(l);
        }
        return "";
      }
      const l = line;
      line = "";
      let out = l ? onLine(l) : "";
      if (mode !== "dropping") out += pending;
      pending = "";
      return out;
    },
    /** Called once, before the final flush of the turn. */
    endTurn() {
      ended = true;
    },
    dropped: () => dropped,
  };
}
