import { NextRequest, NextResponse } from "next/server";
import { modelCallAllowed, tooManyRequests } from "@/lib/rateLimit";
import { getAnthropic, classifierModel, withModelFallback } from "@dialog/core";
import { log } from "@/lib/logger";

export const runtime = "nodejs";

/**
 * Display-only translation of the on-screen transcript when the customer switches
 * language mid-conversation. The team's design keeps forward turns in the new
 * language (see the LANGUAGE CHANGED directive in api/chat); this lets the
 * messages ALREADY on screen follow too, so a switch translates everything.
 *
 * Best-effort: on any failure the caller keeps the original text, so a translation
 * problem can never blank a message or break the card/button flow. The structure
 * is preserved verbatim — fenced ```cards / ```buttons / ```summary / ```toggles
 * blocks keep their fence lines and key names; only human-readable text is
 * translated, and numbers, dates, references, box/licence numbers, emails, URLs
 * and masked values (with asterisks) are left exactly as they are.
 */
const arabicLetters = (s: string) => (s.match(/[\u0600-\u06FF]/g) ?? []).length;
const latinLetters = (s: string) => (s.match(/[A-Za-z]/g) ?? []).length;
/**
 * A translation that came back in the wrong script is dropped and the original
 * shown instead. Seen once on 12 October 2026, in the browser: an Arabic reply
 * carrying a few Latin brand names (UAE PASS, MyHome) was sent here "to Arabic"
 * and came back entirely in English, which the Arabic customer then read. The
 * model does this rarely and the prompt already forbids it; this makes it
 * impossible to show. Into Arabic the result must keep at least half the
 * source's Arabic letters; into English, at least half its Latin letters and no
 * more Arabic than it started with.
 */
function rightScript(src: string, out: string, to: string): boolean {
  if (to === "ar") return arabicLetters(out) >= arabicLetters(src) / 2;
  return latinLetters(out) >= latinLetters(src) / 2 && arabicLetters(out) <= arabicLetters(src);
}

export async function POST(req: NextRequest) {
  // Anonymous and paid per call: metered per client address (lib/rateLimit, 7X-F50's root cause).
  const allowed = modelCallAllowed(req, "translate");
  if (!allowed.ok) return tooManyRequests(allowed);
  let texts: string[] = [];
  let to = "en";
  try {
    const body = (await req.json()) as { texts?: unknown; to?: unknown };
    if (Array.isArray(body.texts)) texts = body.texts.filter((t): t is string => typeof t === "string");
    if (body.to === "ar" || body.to === "en") to = body.to;
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  if (!texts.length) return NextResponse.json({ texts: [] });
  // Cap the batch so one switch can't fan out into a huge request.
  if (texts.length > 40) texts = texts.slice(0, 40);

  const target = to === "ar" ? "Arabic" : "English";
  const instruction =
    `Translate each message in the JSON array into ${target}, for a UAE postal/government-service chat. ` +
    "Return ONLY a JSON array of the translated strings, same length and order.\n" +
    "Translate EVERYTHING a person reads into " + target + ", in natural, correct phrasing: prose, and inside fenced ```blocks the card/summary/button/toggle titles, labels AND values — including a detail card's row labels like \"Box Number\", \"Emirate\", \"Bundle\", \"Status\", \"Expires\".\n" +
    "Rules:\n" +
    "- KEEP THE FENCE LINES exactly: the opening line (```cards, ```buttons, ```summary, ```toggles, ```form, ```upload, ```map, ```locate) and the closing ```.\n" +
    "- Inside a ```toggles or ```form block, keep each item's snake_case key before the colon (e.g. auto_renew_consent, full_name) and the lines `on:`, `checkboxes:`, `default:`, `style:`, `select:` byte-for-byte; in a ```form item (`- key: Label | type | value`) translate only the Label and keep `| text`, `| email`, `| tel` and the value unchanged.\n" +
    "- KEEP ONLY THESE EXACT KEY WORDS before a colon unchanged — the app parses them: `title`, `price`, `desc`, `badge`, `confirm`, `key`, `total`. Translate their VALUE after the colon (except values covered below). EVERY OTHER label before a colon is human-readable — translate the label too.\n" +
    "- Inside a ```upload block, keep the whole `key: <value>` line byte-for-byte (it is a document id, not text).\n" +
    "- Keep every placeholder like \u27E6A0\u27E7 exactly as it is, once, where it stands: it holds a value that must not change.\n" +
    "- Never translate or transliterate a company name, a trade name or a person's name, and never put an English name in place of an Arabic one: a row labelled Arabic keeps its Arabic value.\n" +
    "- Keep markdown intact (**, ###, -, >, tables, links).\n" +
    "- DO NOT translate or alter these values: numbers, prices, dates, reference numbers, box numbers, licence numbers, emails, phone numbers, URLs, product/bundle names (e.g. MyHome, MyBox), and masked values containing asterisks (leave the stars and spacing exactly as-is).\n" +
    "- If a message is already fully in " + target + ", return it unchanged.\n" +
    "- Never add, remove, summarise, or comment — translate 1:1. Add no heading, bullet or other markdown the source does not have.\n" +
    "- The assistant's name is Mira, in Arabic ميره (never ميرا or ميرة).";

  try {
    const client = getAnthropic();
    const res = await withModelFallback(classifierModel(), (model) => client.messages.create({
      model,
      max_tokens: 4000,
      messages: [{ role: "user", content: `${instruction}\n\nMESSAGES:\n${JSON.stringify(texts)}` }],
    }, { timeout: 15000, maxRetries: 1 }));
    const raw = res.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("");
    const start = raw.indexOf("[");
    const end = raw.lastIndexOf("]");
    if (start < 0 || end < start) return NextResponse.json({ texts });
    const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== texts.length) return NextResponse.json({ texts });
    const out = parsed.map((v, i) => (typeof v === "string" && v.trim() && rightScript(texts[i]!, v, to) ? v : texts[i]));
    return NextResponse.json({ texts: out });
  } catch (e) {
    log.warn?.("translate_failed", { to, count: texts.length, reason: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ texts }); // best-effort: originals on failure
  }
}
