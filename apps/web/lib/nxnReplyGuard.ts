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

export function keyDeliveryWording(line: string): string {
  return line
    .replace(/\bkey courier delivery\b/gi, "Key Delivery")
    .replace(/\bkey delivery by courier\b/gi, "Key Delivery")
    .replace(/\bcourier delivery\b/gi, "Key Delivery")
    .replace(/\bcourier fee\b/gi, "Key Delivery fee")
    .replace(/\bcourier charge\b/gi, "Key Delivery fee")
    .replace(/رسوم بريد سريع/g, "رسوم توصيل المفتاح");
}

export function nxnReplyGuard(enabled: () => boolean) {
  let line = "";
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
      if (CLOSE.test(bare)) mode = "prose";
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
