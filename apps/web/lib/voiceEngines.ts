/**
 * Which engine speaks which language.
 *
 * 2 November 2026, after listening: every Azure Speech Arabic voice — the
 * Emirati ones included — reads formal Arabic like a news bulletin, and Emirates
 * Post's customers do not talk like a news bulletin. So Arabic went through an
 * LLM voice (gpt-realtime) with an accent instruction, and English stayed on
 * Azure Speech, which is faster, deterministic and natural in English.
 *
 * 3 December 2026: gpt-realtime is replaced by EchoNova (lib/echonovaVoice),
 * which has native Emirati voices; at Emirates Post's request English moved to
 * EchoNova too, so both languages speak through it by default with Azure Speech
 * as the fallback. "realtime" in a setting or a request still means the
 * non-Azure engine, so an old setting keeps working.
 */
export type Engine = "azure-speech" | "echonova";
export type VoiceLocale = "en" | "ar";

export function parseEngine(v: unknown): Engine | null {
  if (v === "echonova" || v === "realtime") return "echonova";
  return v === "azure-speech" ? v : null;
}

/** The engine for a language: VOICE_TTS_ENGINE_AR / VOICE_TTS_ENGINE, else the defaults above. */
export function engineFor(locale: VoiceLocale, env: Record<string, string | undefined> = process.env): Engine {
  if (locale === "ar") return parseEngine(env.VOICE_TTS_ENGINE_AR) ?? "echonova";
  return parseEngine(env.VOICE_TTS_ENGINE) ?? "echonova";
}

/** The order to try: the one asked for (a request may name one), else the language's, then the other. */
export function engineOrder(locale: VoiceLocale, asked: Engine | null, env: Record<string, string | undefined> = process.env): Engine[] {
  const first = asked ?? engineFor(locale, env);
  return first === "echonova" ? ["echonova", "azure-speech"] : ["azure-speech", "echonova"];
}

/** Whether Arabic is rewritten into Emirati dialect before it is spoken. VOICE_TTS_DIALECT_AR=off turns it off. */
export function emiratiDialectOn(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.VOICE_TTS_DIALECT_AR ?? "emirati").trim().toLowerCase();
  return v !== "off" && v !== "0" && v !== "false" && v !== "none";
}
