/**
 * EchoNova speech-to-text, as the transcribe route uses it (3 December 2026).
 *
 * Replaces gpt-4o-transcribe as the first listener (Azure stays as the
 * fallback). `language=auto` hears Arabic and English alike, so a customer who
 * switches language mid-conversation is transcribed in the language they used,
 * whatever the page is set to.
 *
 *   POST https://api.echonova.ai/v1/speech-to-text/sync  (multipart, part `file`)
 *   Authorization: Bearer <ECHONOVA_API_KEY>
 *   fields: language=auto, terminology={"keywords":[...]}
 *   -> { data: { transcription, language, terminology: { corrected, edits, ... } } }
 *
 * The TERMS are how our words are spelled, and how EchoNova has been heard to
 * mishear them (an exact `variants` match is the only way to force one — it
 * keeps nothing between requests). Measured 3 Dec: "PO boxes" came back "Poe
 * boxes", and a lone صندوق came back in Latin letters as "Sandoog"/"Sunduk".
 * The corrected text is in terminology.corrected; `transcription` is the raw one.
 */

export const ECHONOVA_STT_URL = "https://api.echonova.ai/v1/speech-to-text/sync";

type Keyword = string | { term: string; variants?: string[] };

export const ECHONOVA_STT_TERMS: Keyword[] = [
  { term: "PO Boxes", variants: ["Poe boxes", "Po boxes", "P.O. boxes", "pee oh boxes", "pay boxes"] },
  { term: "PO Box", variants: ["Poe box", "Po box", "P.O. box", "pee oh box", "pay box"] },
  { term: "صندوق", variants: ["Sandoog", "Sunduk", "Sanduq", "Sandooq", "Sundooq", "Sandouk"] },
  { term: "صناديق", variants: ["Sanadeeg", "Sanadiq", "Sanadeeq"] },
  { term: "صندوق بريد", variants: ["Sandoog bareed", "Sanduq barid"] },
  "MyBox",
  "MyHome",
  "Emirates Post",
  "EPGL",
  "UAE PASS",
  "Mira",
  "ميره",
  "بريد الإمارات",
  "ماي بوكس",
  "ماي هوم",
  "رخصة",
  "ترخيص",
  "تصريح",
];

export interface EchoNovaHeard {
  text: string;
  language: string | null;
}

/** Transcribe one recording. Returns the reason as a string on any failure, so the route can fall back. */
export async function echonovaTranscribe(
  audio: ArrayBuffer,
  contentType: string,
  key: string,
  timeoutMs = 15000
): Promise<EchoNovaHeard | string> {
  const ext = contentType.includes("wav") ? "wav" : contentType.includes("ogg") ? "ogg" : contentType.includes("mp4") || contentType.includes("m4a") ? "m4a" : contentType.includes("mpeg") ? "mp3" : "webm";
  const form = new FormData();
  form.append("file", new Blob([audio], { type: contentType }), `audio.${ext}`);
  form.append("language", "auto");
  form.append("terminology", JSON.stringify({ keywords: ECHONOVA_STT_TERMS }));
  let res: Response;
  try {
    res = await fetch(ECHONOVA_STT_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return `echonova: ${e instanceof Error ? e.message : "fetch failed"}`;
  }
  let j: { success?: boolean; errorMessage?: string; data?: { transcription?: string; language?: string; terminology?: { corrected?: string } } };
  try {
    j = await res.json();
  } catch {
    return `echonova HTTP ${res.status}: not JSON`;
  }
  if (!res.ok || j.success === false || !j.data) return `echonova HTTP ${res.status}: ${(j.errorMessage ?? "").slice(0, 200)}`;
  const text = (j.data.terminology?.corrected ?? j.data.transcription ?? "").trim();
  return { text, language: j.data.language ?? null };
}
