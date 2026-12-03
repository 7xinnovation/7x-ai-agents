/**
 * EchoNova text-to-speech, as the speak route uses it (3 December 2026).
 *
 * Replaces gpt-realtime as the LLM-free voice for Arabic: EchoNova has native
 * Emirati voices, so the accent no longer depends on a conversational model
 * obeying an instruction. Protocol (docs: echonova.ai/docs/developers/tts-streaming):
 *
 *   wss://api.echonova.ai/v1/text-to-speech/stream, `Authorization: Bearer <key>`
 *   client: {"type":"synthesize","text","voiceId","requestId"} — 1..500 chars,
 *           ONE at a time per socket; the next only after the previous `done`
 *           (a second synthesize cancels the running one).
 *   server: {"type":"start","sampleRate":24000,"encoding":"pcm_s16le","channels":1},
 *           binary PCM frames, then {"type":"done"} | {"type":"error","code","message"}.
 *
 * The output is the same PCM16 / 24 kHz / mono the client already plays, so the
 * player does not know which engine spoke. The key is server-side only
 * (ECHONOVA_API_KEY); EchoNova forbids it in browser code.
 */

export const ECHONOVA_TTS_URL = "wss://api.echonova.ai/v1/text-to-speech/stream";

/** EchoNova rejects a text longer than this. */
export const ECHONOVA_MAX_CHARS = 500;

/**
 * The default voices, by id (GET /v1/text-to-speech/voices, 3 Dec 2026).
 * Mira is a woman: an Emirati woman in Arabic. ECHONOVA_VOICE_AR /
 * ECHONOVA_VOICE_EN override them with any voice id from that list.
 */
export const ECHONOVA_DEFAULT_VOICES = {
  ar: { id: "6b0da5d3ffc24c6917b33060", name: "ae_rajaa" },
  en: { id: "6abb03f1fae74b8a39fabe8c", name: "en_clara" },
} as const;

export function echonovaVoiceFor(locale: "en" | "ar", env: Record<string, string | undefined> = process.env): string {
  const set = (locale === "ar" ? env.ECHONOVA_VOICE_AR : env.ECHONOVA_VOICE_EN)?.trim();
  return set || ECHONOVA_DEFAULT_VOICES[locale].id;
}

/**
 * Text EchoNova will say, not refuse.
 *
 * Square and angle brackets are its emotion and sound tags ("[laugh]",
 * "<sad>"), and a tag it does not know is REFUSED, not ignored — so a
 * "[number]" left in a reply would fail the whole utterance. The brackets go,
 * their words stay. A text with no letter or digit is refused too, so it
 * comes back empty and is not sent.
 */
export function forEchoNova(text: string): string {
  const t = text
    .replace(/[[\]<>{}]/g, " ")
    .replace(/[*_`#|~]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ ([.,?!؟،:;])/g, "$1")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
  return /[\p{L}\p{N}]/u.test(t) ? t : "";
}

/**
 * Cut a text into pieces of at most `max` characters, at sentence ends first
 * (. ? ! ؟ and line breaks — EchoNova's own sentence marks), then at commas,
 * then at spaces. The route speaks them one after another on one socket.
 */
export function echonovaChunks(text: string, max = ECHONOVA_MAX_CHARS): string[] {
  const out: string[] = [];
  const sentences = text.match(/[^.?!؟\n]+(?:[.?!؟]+|\n|$)/g) ?? [text];
  let cur = "";
  const flush = () => { const c = cur.trim(); if (c) out.push(c); cur = ""; };
  for (const s of sentences) {
    if ((cur + s).length <= max) { cur += s; continue; }
    flush();
    if (s.length <= max) { cur = s; continue; }
    // One sentence longer than the limit: commas, then words.
    let piece = "";
    for (const part of s.split(/(?<=[,،;؛])|(?<=\s)/)) {
      if ((piece + part).length > max) {
        if (piece.trim()) out.push(piece.trim());
        piece = part.length > max ? "" : part;
        if (part.length > max) for (let i = 0; i < part.length; i += max) out.push(part.slice(i, i + max));
      } else piece += part;
    }
    cur = piece;
  }
  flush();
  return out;
}

/**
 * Which voice a sentence needs: Arabic when most of its letters are Arabic,
 * English when it has letters and none of them are, else the page's language.
 * "صندوقك MyBox جاهز" is Arabic; "AED 695" with nothing else is the page's.
 */
export function spokenLocale(text: string, fallback: "en" | "ar"): "en" | "ar" {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const arabic = text.match(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g)?.length ?? 0;
  if (!letters) return fallback;
  if (arabic / letters >= 0.4) return "ar";
  const latinWords = text.match(/[A-Za-z]{2,}/g) ?? [];
  if (!arabic && latinWords.length >= 2) return "en";
  if (!arabic && latinWords.some((w) => w.length >= 4 && !/^(AED|PASS|MyBox|MyHome|Mira|EPGL)$/i.test(w))) return "en";
  return fallback;
}
