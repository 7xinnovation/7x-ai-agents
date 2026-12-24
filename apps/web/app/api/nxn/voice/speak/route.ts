import { NextRequest } from "next/server";
import { modelCallAllowed, tooManyRequests } from "@/lib/rateLimit";
import WebSocket from "ws";
import { log } from "@/lib/logger";
import { ECHONOVA_TTS_URL, echonovaChunks, echonovaVoiceFor, forEchoNova } from "@/lib/echonovaVoice";
import { speechRequest, speechUrl, voiceFor, type SpeechLocale } from "@/lib/azureSpeech";
import { engineOrder, emiratiDialectOn, parseEngine, type Engine } from "@/lib/voiceEngines";
import { toEmirati } from "@/lib/emiratiDialect";
import { spokenLocale } from "@/lib/echonovaVoice";

export const runtime = "nodejs";

/**
 * Speaks the agent's reply. The client POSTs text (one sentence at a time, as
 * the reply streams — see useVoiceChat) and gets raw PCM16 at 24 kHz back,
 * which it plays through the Web Audio API. The real key stays server-side.
 *
 * TWO ENGINES, ONE FORMAT (2 November 2026).
 *
 * Reported: "the voice mode is poor — not consistent — it stops midway." The
 * voice was gpt-realtime, a conversational model, told to read the text aloud.
 * It read the same reply four different ways on four runs and took 1.5 to 2.5
 * seconds of WebSocket handshake before its first word. So the default engine
 * is now Azure Speech — a text-to-speech engine, deterministic, on the same AI
 * Services resource with the same key and nothing to deploy, measured at
 * 0.55 s to first byte — and the realtime engine is kept as the fallback for a
 * resource that does not carry Speech. Both emit the same bytes, so the client
 * does not know which one spoke. VOICE_TTS_ENGINE chooses ("azure-speech",
 * the default, or "echonova"); a request may also name one, which the probe
 * script uses to compare them.
 *
 * ARABIC IS EMIRATI, AND SPOKEN BY THE LLM VOICE (later the same day). Every
 * Azure Speech Arabic voice reads formal Arabic like a bulletin — "all of them
 * are robotic" — so Arabic goes through the realtime engine with an Emirati
 * accent instruction, and each sentence is first rewritten into Emirati
 * dialect (lib/emiratiDialect; VOICE_TTS_DIALECT_AR=off to stop that). The
 * customer reads the formal reply and hears an Emirati one. English stays on
 * Azure Speech. lib/voiceEngines holds the per-language choice.
 *
 * Short utterances are cached in memory: the spoken acknowledgements ("Checking
 * pricing.") recur every turn and should cost nothing the second time.
 *
 * GPT-REALTIME REPLACED BY ECHONOVA (3 December 2026). The Arabic voice is
 * now EchoNova's text-to-speech stream with a native Emirati voice
 * (lib/echonovaVoice), so the accent no longer rests on a conversational model
 * obeying an instruction, and the same text reads the same way every time. It
 * speaks the same PCM16 / 24 kHz the client plays; "realtime" in a setting or
 * a request now means EchoNova. English followed the same day, so EchoNova
 * speaks both languages and Azure Speech is the fallback for each.
 * ECHONOVA_API_KEY turns it on; ECHONOVA_VOICE_AR
 * and ECHONOVA_VOICE_EN choose the voices.
 *
 * If neither engine is configured, 501, and the client falls back to on-device
 * SpeechSynthesis so voice still works.
 */
const ENDPOINT = process.env.AZURE_REALTIME_ENDPOINT;
const KEY = process.env.AZURE_REALTIME_KEY;
/** EchoNova (Arabic by default, English fallback); see lib/echonovaVoice. */
const ECHONOVA_KEY = process.env.ECHONOVA_API_KEY;
const SPEECH_URL = speechUrl(ENDPOINT, process.env.AZURE_SPEECH_ENDPOINT);
const SPEECH_KEY = process.env.AZURE_SPEECH_KEY || KEY;
/**
 * How long the first audio may take after the text is sent, and how long the
 * whole handshake may take, before the attempt is given up. Short, because an
 * attempt that fails is retried once and then handed to the other engine, and
 * a customer waiting fifteen seconds for the first word has stopped waiting.
 */
const FIRST_AUDIO_MS = 8000;
const HANDSHAKE_MS = 12000;
/** How long a whole EchoNova utterance may take. */
const TOTAL_MS = 45000;
const AUDIO_HEADERS = {
  "Content-Type": "application/octet-stream",
  "Cache-Control": "no-store",
  "X-Audio-Format": "pcm16;rate=24000;channels=1",
};

/** Utterances short enough to recur, kept whole. */
const CACHE_MAX_CHARS = 160;
const CACHE_MAX_ENTRIES = 64;
const cache = new Map<string, Uint8Array>();
function remember(k: string, bytes: Uint8Array) {
  if (cache.size >= CACHE_MAX_ENTRIES) { const first = cache.keys().next().value; if (first !== undefined) cache.delete(first); }
  cache.set(k, bytes);
}

function unavailable(detail: string, status = 502) {
  return new Response(JSON.stringify({ error: status === 501 ? "not_configured" : "voice_unavailable", detail: detail.slice(0, 200) }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * Azure Speech: one REST call, the audio streamed straight through. The
 * status is known before a byte is sent, so a failure here is reported as a
 * reason rather than a stream that ends early.
 */
async function speakAzure(text: string, locale: SpeechLocale): Promise<Response | string> {
  if (!SPEECH_URL || !SPEECH_KEY) return "speech not configured";
  const voice = voiceFor(locale);
  const key = `${voice}\u0000${text}`;
  const hit = text.length <= CACHE_MAX_CHARS ? cache.get(key) : undefined;
  if (hit) {
    return new Response(hit.slice(), { headers: { ...AUDIO_HEADERS, "X-Voice-Engine": "azure-speech", "X-Voice-Name": voice, "X-Voice-Cache": "hit" } });
  }
  let res: Response;
  try {
    res = await fetch(SPEECH_URL, speechRequest(text, locale, voice, SPEECH_KEY));
  } catch (e) {
    return `speech: ${e instanceof Error ? e.message : "fetch failed"}`;
  }
  if (!res.ok || !res.body) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    return `speech HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
  }
  const headers = { ...AUDIO_HEADERS, "X-Voice-Engine": "azure-speech", "X-Voice-Name": voice };
  if (text.length <= CACHE_MAX_CHARS) {
    // Short enough to keep: buffer it, remember it, and send it whole.
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length) remember(key, bytes);
    return new Response(bytes, { headers });
  }
  return new Response(res.body, { headers });
}

/**
 * EchoNova as a speaker (3 December 2026; replaces gpt-realtime). `textReady`
 * may still be being written — the Emirati rewrite takes a second or two — so
 * the socket is opened meanwhile and the text sent the moment both are ready.
 * A text over EchoNova's 500-character limit is cut at sentence ends and the
 * pieces are spoken one after another on the same socket, each after the
 * previous one's `done` (a second synthesize would cancel the first).
 *
 * Honest like the rest of the route: the first audio is awaited before any
 * status is sent, so a failure is a reason (and the next engine), never a 200
 * with nothing in it.
 */
async function speakEchoNova(textReady: Promise<string>, locale: SpeechLocale): Promise<Response | string> {
  if (!ECHONOVA_KEY) return "echonova not configured";
  const voiceId = echonovaVoiceFor(locale);
  const ws = new WebSocket(ECHONOVA_TTS_URL, { headers: { Authorization: `Bearer ${ECHONOVA_KEY}` } });
  /** Audio that arrived before the response stream existed to carry it. */
  const pending: Uint8Array[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let failure: string | null = null;
  let bytes = 0;
  let pieces: string[] = [];
  let next = 0;
  let settleFirst: (ok: boolean) => void = () => {};
  const first = new Promise<boolean>((r) => { settleFirst = r; });

  let timeout: ReturnType<typeof setTimeout> | null = null;
  const finish = (err?: string) => {
    if (closed) return;
    closed = true;
    if (timeout) clearTimeout(timeout);
    if (err) {
      failure = err;
      log.error("voice_speak_failed", new Error(err), { engine: "echonova", voiceId, bytes });
    }
    try { ws.close(); } catch { /* ignore */ }
    try { controller?.close(); } catch { /* already closed */ }
    settleFirst(bytes > 0);
  };
  const push = (chunk: Uint8Array) => {
    if (closed || !chunk.length) return;
    bytes += chunk.length;
    if (controller) {
      try { controller.enqueue(chunk); } catch { /* stream closed by client */ }
    } else {
      pending.push(chunk);
    }
    settleFirst(true);
  };
  const sendNext = () => {
    if (closed) return;
    if (next >= pieces.length) { finish(); return; }
    const text = pieces[next]!;
    try {
      ws.send(JSON.stringify({ type: "synthesize", text, voiceId, requestId: String(next) }));
    } catch (e) {
      finish(e instanceof Error ? e.message : "send failed");
    }
    next++;
  };

  timeout = setTimeout(() => finish("timeout"), TOTAL_MS);
  ws.on("open", () => {
    void textReady.then(
      (raw) => {
        if (closed) return;
        pieces = echonovaChunks(forEchoNova(raw));
        if (!pieces.length) { finish("nothing to say"); return; }
        sendNext();
        // The deadline for the first sound starts now, not at connect time.
        setTimeout(() => settleFirst(bytes > 0), FIRST_AUDIO_MS);
      },
      () => finish("text never arrived")
    );
  });
  ws.on("message", (raw: Buffer, isBinary: boolean) => {
    if (isBinary) { push(new Uint8Array(raw)); return; }
    let m: { type?: string; sampleRate?: number; encoding?: string; channels?: number; code?: string; message?: string };
    try { m = JSON.parse(raw.toString()); } catch { return; }
    switch (m.type) {
      case "start":
        // The client plays PCM16 mono at 24 kHz; anything else would play at the wrong speed.
        if ((m.sampleRate && m.sampleRate !== 24000) || (m.encoding && m.encoding !== "pcm_s16le") || (m.channels && m.channels !== 1)) {
          finish(`unexpected audio format ${m.encoding}/${m.sampleRate}/${m.channels}`);
        }
        break;
      case "done":
        sendNext();
        break;
      case "cancelled":
        finish(bytes ? undefined : "cancelled");
        break;
      case "error":
        finish(`${m.code ?? "error"}: ${(m.message ?? "").slice(0, 200)}`);
        break;
    }
  });
  ws.on("unexpected-response", (_r, res) => finish(`HTTP ${res.statusCode ?? "?"} at handshake`));
  ws.on("error", (e: Error) => finish(e.message));
  ws.on("close", (code: number, reason: Buffer) => finish(next < pieces.length || !bytes ? `closed ${code} ${reason.toString().slice(0, 100)}` : undefined));

  const ok = await Promise.race([
    first,
    new Promise<boolean>((r) => setTimeout(() => r(bytes > 0), HANDSHAKE_MS + FIRST_AUDIO_MS)),
  ]);
  if (!ok) {
    finish(failure ?? "no audio before the deadline");
    return `echonova: ${failure ?? "no audio before the deadline"}`;
  }

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      for (const chunk of pending) {
        try { c.enqueue(chunk); } catch { /* closed */ }
      }
      pending.length = 0;
      if (closed) { try { c.close(); } catch { /* already closed */ } }
    },
    cancel() {
      // Client aborted playback (toggled voice off / interrupted) — stop generating.
      try { ws.send(JSON.stringify({ type: "cancel" })); } catch { /* gone */ }
      finish();
    },
  });

  return new Response(stream, { headers: { ...AUDIO_HEADERS, "X-Voice-Engine": "echonova", "X-Voice-Name": voiceId } });
}

export async function POST(req: NextRequest) {
  // Anonymous and paid per call: metered per client address (lib/rateLimit, 7X-F50's root cause).
  const allowed = modelCallAllowed(req, "voice-speak");
  if (!allowed.ok) return tooManyRequests(allowed);
  if (!(SPEECH_URL && SPEECH_KEY) && !ECHONOVA_KEY) return unavailable("no voice engine configured", 501);
  let text = "";
  let locale: SpeechLocale = "en";
  let asked: Engine | null = null;
  try {
    const body = (await req.json()) as { text?: unknown; locale?: unknown; engine?: unknown };
    text = typeof body?.text === "string" ? body.text : "";
    if (body?.locale === "ar") locale = "ar";
    asked = parseEngine(body?.engine);
  } catch {
    /* invalid body */
  }
  text = text.trim();
  if (!text) return new Response(JSON.stringify({ error: "empty" }), { status: 400 });
  /**
   * THE VOICE FOLLOWS THE WORDS, NOT THE PAGE (3 December 2026).
   *
   * Emirates Post: "if I'm speaking English and then say something in Arabic,
   * it uses its English accent to speak Arabic and doesn't switch to Safia; if
   * I'm speaking Arabic and switch to English, it gives me Clara but speaking in
   * an Arabic accent." The page sends its own language with each sentence, and
   * after a switch the reply arrives before the page has caught up. So the
   * language of the sentence itself decides the voice; the page's is only the
   * tie-break for text with no letters to go by.
   */
  locale = spokenLocale(text, locale);
  if (text.length > 4000) text = text.slice(0, 4000);

  // The customer reads the formal reply; in Arabic they hear an Emirati one.
  // The rewrite is started here and awaited only where it is needed, so the
  // EchoNova handshake can run alongside it. It never rejects.
  const dialect = locale === "ar" && emiratiDialectOn();
  const spokenP = dialect ? toEmirati(text) : Promise.resolve({ text, rewritten: false });

  const order = engineOrder(locale, asked);
  const reasons: string[] = [];
  for (const engine of order) {
    // A dropped socket is worth one more try before the voice changes mid-reply.
    const attempts = engine === "echonova" ? 2 : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const r = engine === "azure-speech"
        ? await speakAzure((await spokenP).text, locale)
        : await speakEchoNova(spokenP.then((d) => d.text), locale);
      if (typeof r !== "string") {
        const spoken = await spokenP;
        if (dialect) {
          r.headers.set("X-Voice-Dialect", spoken.rewritten ? "emirati" : "none");
          // What was actually said, for the probe and for anyone debugging by ear.
          r.headers.set("X-Voice-Spoken", encodeURIComponent(spoken.text).slice(0, 1800));
        }
        if (reasons.length) {
          log.warn("voice_speak_recovered", { engine, attempt, after: reasons.join("; ").slice(0, 200) });
          // Said in the response too, so a probe can see a recovery without the server log.
          r.headers.set("X-Voice-Recovered", encodeURIComponent(reasons.join("; ")).slice(0, 400));
        }
        return r;
      }
      reasons.push(`${engine}#${attempt}: ${r}`);
      if (/not configured/.test(r)) break;
      log.error("voice_speak_failed", new Error(r), { engine, attempt, locale, chars: text.length });
    }
  }
  const detail = reasons.join("; ");
  return unavailable(detail, reasons.every((r) => /not configured/.test(r)) ? 501 : 502);
}
