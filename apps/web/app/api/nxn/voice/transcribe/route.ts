import { NextRequest, NextResponse } from "next/server";
import { log } from "@/lib/logger";
import { modelCallAllowed, tooManyRequests } from "@/lib/rateLimit";
import { judge, looping, vocabularyPrompt } from "@/lib/transcribeGate";
import { echonovaTranscribe } from "@/lib/echonovaStt";

export const runtime = "nodejs";

/**
 * Accurate speech-to-text for in-chat voice mode. The browser records each
 * utterance and POSTs the audio here; we forward it to Azure OpenAI's
 * gpt-4o-transcribe deployment (/audio/transcriptions) with a vocabulary hint
 * and return the text. The real key stays server-side. If the transcribe
 * deployment isn't configured/available, we return 501/502 and the client
 * falls back to its on-device recognition.
 *
 * NOISE IS NOT A MESSAGE (2 November 2026). Silence and room noise came back
 * as confident-looking sentences — the hint's own phrases, in fact — and were
 * sent to the agent as the customer's words. Token confidences are asked for
 * now and judged (lib/transcribeGate): a guess is returned as empty text with
 * the reason in `X-Transcribe-Rejected`, and the scores ride along in
 * `X-Transcribe-Confidence` either way, so the bar can be tuned from real
 * customers. `?lang=ar|en` picks the hint's language; the language itself is
 * not forced, so a customer who switches language mid-conversation is still
 * heard in the one they used.
 *
 * Requires a `gpt-4o-transcribe` (or whisper) deployment on the resource; set
 * AZURE_TRANSCRIBE_DEPLOYMENT if it's named differently.
 *
 * ECHONOVA LISTENS FIRST (3 December 2026). With ECHONOVA_API_KEY set, each
 * recording goes to EchoNova first (lib/echonovaStt: language=auto, our terms
 * and their known mishearings), and to Azure only if EchoNova fails.
 * VOICE_STT_ENGINE=azure keeps Azure first. EchoNova gives no token
 * confidences, so its transcript is not judged; it is given no hint to echo,
 * and the page never sends a recording the meter heard nobody in.
 * `X-Transcribe-Engine` says which one heard it.
 */
const ECHONOVA_KEY = process.env.ECHONOVA_API_KEY;
const DEPLOYMENT = process.env.AZURE_TRANSCRIBE_DEPLOYMENT || "gpt-4o-transcribe";
const API_VERSION = process.env.AZURE_TRANSCRIBE_API_VERSION || "2025-01-01-preview";

export async function POST(req: NextRequest) {
  // Anonymous and paid per call: metered per client address (lib/rateLimit, 7X-F50's root cause).
  const allowed = modelCallAllowed(req, "voice-transcribe");
  if (!allowed.ok) return tooManyRequests(allowed);
  const endpoint = process.env.AZURE_REALTIME_ENDPOINT; // same AI Foundry resource
  const key = process.env.AZURE_REALTIME_KEY;
  if ((!endpoint || !key) && !ECHONOVA_KEY) return NextResponse.json({ error: "not_configured" }, { status: 501 });

  const locale: "en" | "ar" = req.nextUrl.searchParams.get("lang") === "ar" ? "ar" : "en";
  const buf = await req.arrayBuffer();
  if (!buf.byteLength) return NextResponse.json({ error: "empty_audio" }, { status: 400 });
  const contentType = req.headers.get("content-type") || "audio/webm";

  if (ECHONOVA_KEY && (process.env.VOICE_STT_ENGINE ?? "echonova").trim().toLowerCase() !== "azure") {
    const heard = await echonovaTranscribe(buf, contentType, ECHONOVA_KEY);
    if (typeof heard !== "string") {
      if (looping(heard.text)) {
        log.info("voice_transcribe_rejected", { reason: "repetition", locale, bytes: buf.byteLength, engine: "echonova", text: heard.text.slice(0, 80) });
        return NextResponse.json({ text: "", rejected: "repetition" }, { headers: { "X-Transcribe-Engine": "echonova", "X-Transcribe-Rejected": "repetition" } });
      }
      return NextResponse.json({ text: heard.text }, { headers: { "X-Transcribe-Engine": "echonova", ...(heard.language ? { "X-Transcribe-Language": heard.language } : {}) } });
    }
    log.error("voice_transcribe_failed", new Error(heard), { engine: "echonova", bytes: buf.byteLength, contentType });
  }
  const ext = contentType.includes("wav") ? "wav" : contentType.includes("ogg") ? "ogg" : contentType.includes("mp4") || contentType.includes("mp4a") ? "mp4" : "webm";

  if (!endpoint || !key) return NextResponse.json({ error: "transcribe_failed", detail: "echonova failed and azure is not configured" }, { status: 502 });
  try {
    const form = new FormData();
    form.append("file", new Blob([buf], { type: contentType }), `audio.${ext}`);
    form.append("prompt", vocabularyPrompt(locale));
    form.append("response_format", "json");
    form.append("include[]", "logprobs");
    const res = await fetch(`${endpoint}/openai/deployments/${DEPLOYMENT}/audio/transcriptions?api-version=${API_VERSION}`, {
      method: "POST",
      headers: { "api-key": key },
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      log.error("voice_transcribe_failed", new Error(detail), { status: res.status });
      return NextResponse.json({ error: "transcribe_failed", status: res.status, detail }, { status: 502 });
    }
    const j = (await res.json()) as { text?: string; logprobs?: Array<{ token?: string; logprob?: number }> };
    const text = (j.text ?? "").trim();
    if (looping(text)) {
      log.info("voice_transcribe_rejected", { reason: "repetition", locale, bytes: buf.byteLength, engine: "azure", text: text.slice(0, 80) });
      return NextResponse.json({ text: "", rejected: "repetition" }, { headers: { "X-Transcribe-Engine": "azure", "X-Transcribe-Rejected": "repetition" } });
    }
    const v = judge(text, j.logprobs, locale);
    const headers: Record<string, string> = {};
    if (v.confidence) headers["X-Transcribe-Confidence"] = `avg=${v.confidence.avg.toFixed(3)};min=${v.confidence.min.toFixed(3)};tokens=${v.confidence.tokens}`;
    if (!v.accept && v.reason !== "empty") {
      headers["X-Transcribe-Rejected"] = v.reason ?? "rejected";
      log.info("voice_transcribe_rejected", { reason: v.reason, locale, bytes: buf.byteLength, text: text.slice(0, 80), ...(v.confidence ?? {}) });
      // What was heard goes back too (3 Dec 2026). The page used to fall back to
      // the browser's own recogniser on a rejection, which is English-only and
      // far worse: a clear "PO boxes" was rejected here as low-confidence and
      // shown as "fear boxes", and short Arabic came out as English words. The
      // page now prefers this tentative text whenever the customer did speak.
      return NextResponse.json({ text: "", rejected: v.reason, tentative: text }, { headers });
    }
    return NextResponse.json({ text }, { headers: { ...headers, "X-Transcribe-Engine": "azure" } });
  } catch (e) {
    return NextResponse.json({ error: "transcribe_error", detail: e instanceof Error ? e.message : "error" }, { status: 502 });
  }
}
