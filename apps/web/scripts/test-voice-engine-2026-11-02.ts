/**
 * Voice, 2 November 2026: "the voice mode is poor — not consistent — it stops
 * midway of speaking."
 *
 * What changed, and what this checks without a microphone:
 *  - the reply is spoken one sentence at a time as it streams (speechUnits);
 *  - the speak route's default engine is Azure Speech on the same resource,
 *    with EchoNova as fallback (lib/azureSpeech, lib/echonovaVoice, the route);
 *  - the desktop barge-in detector no longer takes a misheard name for the
 *    customer (isEcho, heardTheCustomer), and needs to hear them twice;
 *  - the microphone meter hears a soft speaker and ignores a click;
 *  - the audio context is asked back when iOS interrupts it.
 *
 *   npx tsx scripts/test-voice-engine-2026-11-02.ts
 */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  speechUnits, heardTheCustomer, isEcho, consonants, forSpeech,
  newMeterState, meterStep, type MeterEnd, type MeterState,
} from "../app/embed/[agent]/useVoiceChat";
import { speechUrl, ssmlFor, voiceFor, speechTimeoutMs, DEFAULT_VOICES, escapeXml } from "../lib/azureSpeech";
import { engineFor, engineOrder, emiratiDialectOn } from "../lib/voiceEngines";
import { fixDialect, notEmirati, keepsTheFacts, DIALECT_INSTRUCTION } from "../lib/emiratiDialect";
import { echonovaChunks, echonovaVoiceFor, forEchoNova, ECHONOVA_DEFAULT_VOICES, spokenLocale } from "../lib/echonovaVoice";
import { ECHONOVA_STT_TERMS } from "../lib/echonovaStt";
import { encodeWav16 } from "../app/embed/[agent]/useVoiceChat";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p: string) => readFileSync(resolve(here, p), "utf8");
let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : " — " + JSON.stringify(detail)}`);
}

console.log("\nThe reply, one sentence at a time, while it streams");
{
  const r = speechUnits("Thank you, Ahmed. I have found your account and here", false);
  check("a complete sentence is spoken as soon as the next word begins", r.units.join("|") === "Thank you, Ahmed." && r.consumed === 17, r);
  check("a sentence that may still be going on is held", speechUnits("Hello there.", false).units.length === 0);
  check("…and spoken when the reply is final", speechUnits("Hello there.", true).units.join("|") === "Hello there.");
  check("a decimal is not a sentence end", speechUnits("The fee is AED 695.00 per year. Next", false).units.join("|") === "The fee is AED 695.00 per year.");
  check("a web address is not a sentence end", speechUnits("See www.emiratespost.ae for more. Then", false).units.join("|") === "See the link below for more.");
  const open = speechUnits("Here are your options.\n\n```buttons\n- Renew for one year\n- Renew for two", false);
  check("an open card is held back whole — none of it is voiced", open.units.join("|") === "Here are your options." && open.consumed <= "Here are your options.\n\n".length, open);
  const closed = speechUnits("Here are your options.\n\n```buttons\n- Renew for one year\n```\nWhich one would you like?", true);
  check("a closed card is silent, and a boundary", closed.units.join("|") === "Here are your options.|Which one would you like?", closed);
  const list = speechUnits("You have two choices:\n\n1. Renew for one year.\n2. Renew for two years.", true);
  check("a list number waits for its words", list.units.join("|") === "You have two choices:|1. Renew for one year.|2. Renew for two years.", list);
  check("Arabic sentence ends count", speechUnits("أهلاً بك. كيف أساعدك؟ ", false, "ar").units.length === 2);
  check("a reply that is only a card has nothing to say", speechUnits("```summary\nbox: 12345\n```", true).units.length === 0);
  // Fed in pieces, as a stream is, the units must come out the same.
  const text = "Thank you, Ahmed. Your box expired on 30 September. To renew for one year the fee is AED 695.00 including VAT.\n\n```buttons\n- One year\n- Two years\n```\nWhich would you like?";
  const whole = speechUnits(text, true).units;
  const streamed: string[] = [];
  let consumed = 0;
  for (let n = 7; n < text.length; n += 7) {
    const r = speechUnits(text.slice(consumed, n), false);
    consumed += r.consumed;
    streamed.push(...r.units);
  }
  streamed.push(...speechUnits(text.slice(consumed), true).units);
  check("streamed in pieces, the same sentences come out in the same order", streamed.join("|") === whole.join("|"), { whole, streamed });
  check("and none of them is the inside of the card", !streamed.some((u) => /One year|Two years/.test(u)));
}

console.log("\nBarge-in: a misheard name is not the customer");
{
  const spoken = forSpeech("Your PO Box number 12345 at the Deira Main branch in Dubai expired on the thirtieth of September. I can also add the MyHome delivery service to your home address in Al Barsha. You can pay with Noqodi through UAE Pay. The registered representative on this box is still Fatima Al Mansoori. Your box at the Ajman and Fujairah branches. Shall I include the MyHome delivery service?");
  check("consonants: what a mishearing keeps", consonants("Mansoori") === "mnsr" && consonants("man") === "mn" && consonants("Fujairah") === "fjr");
  check("Mansoori heard as 'man surrey' is the voice", !heardTheCustomer("is still Fatima al man surrey", spoken));
  check("Ajman and Fujairah heard as 'adge man and fuji ira' is the voice", !heardTheCustomer("your box at the adge man and fuji ira branches", spoken));
  check("Deira heard as 'there a' is the voice", !heardTheCustomer("at the there a main branch in Dubai", spoken));
  check("Al Barsha heard as 'albert shah' is the voice", !heardTheCustomer("your home address in albert shah", spoken));
  check("Noqodi heard as 'no body' is the voice", !heardTheCustomer("you can pay with no body through you a pay", spoken));
  check("the customer asking to repeat is still the customer", heardTheCustomer("sorry can you repeat that please", spoken));
  check("the customer interrupting with something else is still the customer", heardTheCustomer("wait actually can you stop please I want two years", spoken));
  check("side talk in the room still counts", heardTheCustomer("turn the volume down I am working now", spoken));
  const spokenAr = forSpeech("صندوقك MyBox يكلّف 300 درهم في السنة. أي فرع تفضّل؟", "ar");
  check("Arabic is compared whole: the echo is ignored and the customer is heard", !heardTheCustomer("صندوقك يكلف 300 درهم في السنة أي فرع تفضل", spokenAr) && heardTheCustomer("لحظة من فضلك أريد تغيير الإمارة", spokenAr));
  check("isEcho: an Arabic word is never dismissed by its consonants", !isEcho("تغيير", ["mnsr"]));
}

console.log("\nThe meter: a soft speaker is heard, a click is not");
{
  const TICK = 50;
  const run = (script: [number, number][]): { endedAt: number | null; reason: MeterEnd } => {
    let state: MeterState = newMeterState(0);
    let now = 0;
    for (const [level, ms] of script) {
      for (let t = 0; t < ms; t += TICK) {
        now += TICK;
        const r = meterStep(state, level, now);
        state = r.state;
        if (r.end) return { endedAt: now, reason: r.end };
      }
    }
    return { endedAt: null, reason: null };
  };
  const soft = run([[0.004, 300], [0.018, 3000], [0.004, 3000]]);
  check("a soft speaker in a quiet room is speech", soft.reason === "silence", soft);
  check("and the turn ends 2s after they stop", soft.endedAt !== null && Math.abs(soft.endedAt - 5300) <= 100, soft);
  const noisy = run([[0.012, 20000]]);
  check("the same level with no quiet under it is a noisy room, not speech", noisy.reason === "no-speech", noisy);
  const click = run([[0.004, 300], [0.09, 100], [0.004, 20000]]);
  check("a 100 ms click is not speech", click.reason === "no-speech" && click.endedAt === 15000, click);
  const word = run([[0.004, 300], [0.09, 300], [0.004, 5000]]);
  check("300 ms of voice is", word.reason === "silence", word);
}

console.log("\nAzure Speech: the protocol");
{
  check("the Speech URL follows the realtime resource — nothing to configure", speechUrl("https://aif-7xil-core-stg.services.ai.azure.com") === "https://aif-7xil-core-stg.cognitiveservices.azure.com/tts/cognitiveservices/v1");
  check("a trailing slash is fine", speechUrl("https://aif-7xil-core-stg.services.ai.azure.com/") === "https://aif-7xil-core-stg.cognitiveservices.azure.com/tts/cognitiveservices/v1");
  check("a region name goes to the regional host", speechUrl("https://x.services.ai.azure.com", "swedencentral") === "https://swedencentral.tts.speech.microsoft.com/cognitiveservices/v1");
  check("a full URL is used as given", speechUrl(undefined, "https://my.speech.example/cognitiveservices/v1") === "https://my.speech.example/cognitiveservices/v1");
  check("no endpoint, no URL", speechUrl(undefined) === null && speechUrl("not a url") === null);
  check("the default voices are British English and Emirati Arabic", /^en-GB-/.test(DEFAULT_VOICES.en) && /^ar-AE-/.test(DEFAULT_VOICES.ar));
  check("the environment may choose the voice", voiceFor("ar", { VOICE_TTS_VOICE_AR: "ar-AE-Rashid:DragonHDLatestNeural" }) === "ar-AE-Rashid:DragonHDLatestNeural" && voiceFor("en", {}) === DEFAULT_VOICES.en);
  const ssml = ssmlFor("Fees & charges <apply> for \"MyBox\"", "ar", "ar-AE-FatimaNeural");
  check("the SSML declares Arabic, names the voice, and escapes the text", /xml:lang="ar-AE"/.test(ssml) && /<voice name="ar-AE-FatimaNeural">/.test(ssml) && /Fees &amp; charges &lt;apply&gt; for &quot;MyBox&quot;/.test(ssml));
  check("escapeXml handles every reserved character", escapeXml("&<>\"'") === "&amp;&lt;&gt;&quot;&apos;");
  check("a longer sentence is given longer", speechTimeoutMs("a".repeat(300)) > speechTimeoutMs("a") && speechTimeoutMs("") >= 10000);
}

console.log("\nArabic is Emirati, spoken by EchoNova");
{
  check("both languages go to EchoNova by default", engineFor("ar", {}) === "echonova" && engineFor("en", {}) === "echonova");
  check("the environment may change either", engineFor("ar", { VOICE_TTS_ENGINE_AR: "azure-speech" }) === "azure-speech" && engineFor("en", { VOICE_TTS_ENGINE: "azure-speech" }) === "azure-speech");
  check("an old 'realtime' setting now means EchoNova", engineFor("ar", { VOICE_TTS_ENGINE_AR: "realtime" }) === "echonova");
  check("each engine is the other's fallback, and a request may name one", engineOrder("ar", null, {}).join(">") === "echonova>azure-speech" && engineOrder("en", null, {}).join(">") === "echonova>azure-speech" && engineOrder("en", null, { VOICE_TTS_ENGINE: "azure-speech" }).join(">") === "azure-speech>echonova" && engineOrder("ar", "azure-speech", {}).join(">") === "azure-speech>echonova");
  check("the Emirati rewrite is on unless switched off", emiratiDialectOn({}) && !emiratiDialectOn({ VOICE_TTS_DIALECT_AR: "off" }));
  check("تبي is Saudi; an Emirati says تبا — and the clitic is kept", fixDialect("وتبي تجدده الحين؟") === "وتبا تجدده الحين؟");
  check("وش / أبغى / كذا / علشان are corrected", fixDialect("وش رايك، أبغى كذا علشان") === "شو رايك، أبا جذي عشان");
  check("a Saudi form is flagged, an Emirati sentence is not", notEmirati("تبي تجدده؟").join() === "تبي" && notEmirati("تبا تجدده الحين؟ هلا وغلا").length === 0);
  check("a word inside another word is left alone", fixDialect("هكذا") === "هكذا" && notEmirati("مرة ثانية").length === 0);
  check("the facts must survive: numbers and Latin names", keepsTheFacts("رسوم MyBox هي 695 درهم", "رسوم MyBox ستمية وخمسة وتسعين درهم") === false && keepsTheFacts("رسوم MyBox هي 695 درهم", "رسوم MyBox 695 درهم الحين") === true);
  check("a rewrite that drops words is refused: 'أي خدمة تحتاج؟' is not 'شو تبا؟' (heard as the voice cutting out, 3 Dec)", keepsTheFacts("أي خدمة تحتاج؟", "شو تبا؟") === false && keepsTheFacts("أي خدمة تحتاج؟", "أي خدمة تبا؟") === true && keepsTheFacts("هل ترغب بتجديده الآن؟", "تبا تجدده الحين؟") === true);
  check("the rewrite is shown that sentence as an example", /أي خدمة تحتاج؟ → أي خدمة تبا؟/.test(DIALECT_INSTRUCTION));
  check("a rewrite that is not Arabic any more, or has grown into a speech, is refused", keepsTheFacts("رسوم التجديد 695 درهم", "renewal fee 695") === false && keepsTheFacts("زين", "زين ".repeat(40)) === false);
  check("the prompt names the dialect, the blocklist and the name ميره", /EMIRATI, NOT SAUDI/.test(DIALECT_INSTRUCTION) && /NEVER use: تبي/.test(DIALECT_INSTRUCTION) && /ميره — never ميرا/.test(DIALECT_INSTRUCTION));
  check("the default Arabic voice is an Emirati woman, English a woman too", ECHONOVA_DEFAULT_VOICES.ar.name.startsWith("ae_") && echonovaVoiceFor("ar", {}) === ECHONOVA_DEFAULT_VOICES.ar.id && echonovaVoiceFor("en", {}) === ECHONOVA_DEFAULT_VOICES.en.id);
  check("a voice setting overrides the default", echonovaVoiceFor("ar", { ECHONOVA_VOICE_AR: "abc" }) === "abc" && echonovaVoiceFor("en", { ECHONOVA_VOICE_EN: " xyz " }) === "xyz");
  check("brackets are tags to EchoNova, so they go and their words stay", forEchoNova("Your box [number] is <ready>.") === "Your box number is ready.");
  check("a text with nothing to say is not sent", forEchoNova("... — !") === "" && forEchoNova("[ ]") === "");
  const long = Array.from({ length: 30 }, (_, i) => `هذه الجملة رقم ${i + 1} من الرد الطويل.`).join(" ");
  const parts = echonovaChunks(long);
  check("a long reply is cut under 500 characters, at sentence ends, losing nothing", parts.length > 1 && parts.every((p) => p.length <= 500 && /[.]$/.test(p)) && parts.join(" ").replace(/\s+/g, " ") === long, parts.map((p) => p.length));
  const word = "a".repeat(1200);
  check("even one unbroken run longer than the limit is cut", echonovaChunks(word).every((p) => p.length <= 500) && echonovaChunks(word).join("") === word);
  check("a short text is one piece", echonovaChunks("Hello there. How are you?").join("|") === "Hello there. How are you?");
}

console.log("\nSwitching language mid-conversation (3 Dec 2026)");
{
  check("an Arabic sentence on an English page gets the Arabic voice", spokenLocale("تم تجديد صندوقك لمدة سنة.", "en") === "ar");
  check("an English sentence on an Arabic page gets the English voice", spokenLocale("Your PO Box is renewed for one year.", "ar") === "en");
  check("Arabic with a brand name in it is still Arabic", spokenLocale("صندوقك MyBox جاهز", "en") === "ar");
  check("nothing to go by: the page decides", spokenLocale("695", "ar") === "ar" && spokenLocale("AED 695", "ar") === "ar" && spokenLocale("— !", "en") === "en");
  check("one real English word is English", spokenLocale("Thanks!", "ar") === "en");
  const route = src("../app/api/nxn/voice/speak/route.ts");
  check("the speak route picks the voice from the text", /locale = spokenLocale\(text, locale\);/.test(route));
}

console.log("\nListening on EchoNova (3 Dec 2026)");
{
  const tr = src("../app/api/nxn/voice/transcribe/route.ts");
  const stt = src("../lib/echonovaStt.ts");
  check("EchoNova listens first, Azure is the fallback, VOICE_STT_ENGINE=azure keeps Azure first", /if \(ECHONOVA_KEY && \(process\.env\.VOICE_STT_ENGINE \?\? "echonova"\)/.test(tr) && /"X-Transcribe-Engine": "echonova"/.test(tr) && /"X-Transcribe-Engine": "azure"/.test(tr));
  check("language is detected, never taken from the page", /form\.append\("language", "auto"\)/.test(stt));
  check("the corrected text is used, not the raw one", /terminology\?\.corrected \?\? j\.data\.transcription/.test(stt));
  const terms = JSON.stringify(ECHONOVA_STT_TERMS);
  check("the mishearings measured on 3 Dec are forced back", /Poe boxes/.test(terms) && /Sandoog/.test(terms) && /Sunduk/.test(terms));
  check("within EchoNova's limits: at most 500 terms, 10 variants each, 100 characters", ECHONOVA_STT_TERMS.length <= 500 && ECHONOVA_STT_TERMS.every((k) => typeof k === "string" ? k.length <= 100 : k.term.length <= 100 && (k.variants ?? []).length <= 10 && (k.variants ?? []).every((v) => v.length <= 100)));
  const wav = new DataView(encodeWav16(new Float32Array([0, 1, -1, 0.5]), 16000));
  const tag = (o: number) => String.fromCharCode(wav.getUint8(o), wav.getUint8(o + 1), wav.getUint8(o + 2), wav.getUint8(o + 3));
  check("the page's WAV is RIFF/WAVE, PCM16 mono 16 kHz, samples clipped", tag(0) === "RIFF" && tag(8) === "WAVE" && wav.getUint16(22, true) === 1 && wav.getUint32(24, true) === 16000 && wav.getUint16(34, true) === 16 && wav.getInt16(46, true) === 32767 && wav.getInt16(48, true) === -32768 && wav.byteLength === 44 + 8);
  const hook = src("../app/embed/[agent]/useVoiceChat.ts");
  check("the page sends WAV, or the original if it cannot convert", /const upload = \(await toWav16k\(blob\)\) \?\? blob;/.test(hook));
}

console.log("\nThe echo check knows the Emirati words actually spoken (3 Dec 2026)");
{
  const onScreen = forSpeech("يسعدني مساعدتك. أي خدمة تحتاج؟", "ar");
  // The rewrite varies by call; a few words longer than "شو تبا؟" is enough.
  const rewrite = "شو الخدمة اللي تباها؟";
  check("before: Mira's own rewritten sentence, heard back, was taken for the customer (the cut-off)", heardTheCustomer("شو الخدمة اللي تباها", onScreen));
  const withSaid = `${onScreen} ${forSpeech(rewrite, "ar")}`;
  check("after: with the words actually spoken added, it is her own voice", !heardTheCustomer("شو الخدمة اللي تباها", withSaid));
  check("…and a real interruption is still the customer", heardTheCustomer("لحظة من فضلك أبا أغير الإمارة", withSaid));
  const hook = src("../app/embed/[agent]/useVoiceChat.ts");
  check("the hook adds X-Voice-Spoken to what she is saying", /resp\.headers\.get\("X-Voice-Spoken"\)[\s\S]{0,500}spokenTextRef\.current = `\$\{spokenTextRef\.current\} \$\{forSpeech\(decoded, "ar"\)\}`/.test(hook));
}

console.log("\nThe speak route");
{
  const route = src("../app/api/nxn/voice/speak/route.ts");
  check("the engine is chosen per language, and the engines fall back to each other", /engineOrder\(locale, asked\)/.test(route) && /for \(const engine of order\)/.test(route));
  check("Arabic is rewritten into Emirati before it is spoken, and the response says what was said", /locale === "ar" && emiratiDialectOn\(\)/.test(route) && /dialect \? toEmirati\(text\)/.test(route) && /X-Voice-Dialect/.test(route) && /X-Voice-Spoken/.test(route));
  check("EchoNova is given the per-language voice and the key in the Authorization header", /echonovaVoiceFor\(locale\)/.test(route) && /Authorization: `Bearer \$\{ECHONOVA_KEY\}`/.test(route) && /process\.env\.ECHONOVA_API_KEY/.test(route));
  check("EchoNova is tried twice before the voice is allowed to change mid-reply", /const attempts = engine === "echonova" \? 2 : 1;/.test(route) && /for \(let attempt = 1; attempt <= attempts; attempt\+\+\)/.test(route));
  check("the EchoNova handshake overlaps the Emirati rewrite", /speakEchoNova\(spokenP\.then\(\(d\) => d\.text\), locale\)/.test(route) && /void textReady\.then\(/.test(route));
  check("pieces go one at a time, the next only after done", /case "done":\s*\n\s*sendNext\(\);/.test(route) && /echonovaChunks\(forEchoNova\(raw\)\)/.test(route));
  check("audio in any other format than PCM16 mono 24 kHz is refused, not played at the wrong speed", /m\.sampleRate !== 24000/.test(route) && /pcm_s16le/.test(route));
  check("gpt-realtime is gone from the route", !/gpt-realtime-1\.5|sessionUpdate|response\.output_audio\.delta|speakRealtime/.test(route));
  check("the first-sound deadline starts when the text is sent, and a recovery is reported in a header", /setTimeout\(\(\) => settleFirst\(bytes > 0\), FIRST_AUDIO_MS\)/.test(route) && /X-Voice-Recovered/.test(route));
  check("the request says which language is being spoken", /body\?\.locale === "ar"/.test(route));
  check("the response says which engine spoke", /"X-Voice-Engine": "azure-speech"/.test(route) && /"X-Voice-Engine": "echonova"/.test(route));
  check("short utterances are cached, so acknowledgements cost nothing the second time", /CACHE_MAX_CHARS/.test(route) && /"X-Voice-Cache": "hit"/.test(route));
  check("an EchoNova error or a dropped socket is logged with its reason", /case "error":/.test(route) && /ws\.on\("close"/.test(route) && /engine: "echonova"/.test(route));
  check("nothing configured is a 501, a failure is a 502", /501\)/.test(route) && /status: 502|\? 501 : 502/.test(route));
  check("the route exports only route fields", !/^export (function|const) (?!runtime)/m.test(route));
}

console.log("\nThe hook");
{
  const hook = src("../app/embed/[agent]/useVoiceChat.ts");
  check("the stream is cut into units as it arrives, and flushed when it ends", /speechUnits\(last\.content\.slice\(seg\.consumed\), false, lang\)/.test(hook) && /speechUnits\(last\.content\.slice\(seg\.consumed\), true, lang\)/.test(hook));
  check("the tool status is spoken once per reply, before any of it is written", /if \(toolStatus && !seg\.acked\)/.test(hook) && /enqueue\(forSpeech\(toolStatus, lang\)\)/.test(hook));
  check("an interrupted reply stays silent to its end", /segRef\.current\.muted = true/.test(hook) && /if \(seg\.muted \|\| last\.pulse\) return;/.test(hook));
  check("the customer must be heard twice, or in a final result", /BARGE_CONFIRMATIONS = 2/.test(hook) && /isFinal \|\| bargeHitsRef\.current >= BARGE_CONFIRMATIONS/.test(hook));
  check("the speak request carries the language", /locale: localeRef\.current === "ar" \? "ar" : "en"/.test(hook));
  check("one gain node for the context's life — never disconnected per sentence", /gainRef\.current = ctx\.createGain\(\)/.test(hook) && !/gain\.disconnect\(\)/.test(hook));
  check("the audio context is asked back when iOS interrupts it, and when the page returns", /onstatechange/.test(hook) && /visibilitychange/.test(hook));
  check("the public API is unchanged", /return \{ supported, active, connecting: false, listening, speaking, error, toggle, interrupt, talk, parked, hint \}/.test(hook));
  // Found verifying production: a second of silence transcribed as "How can I get a PO Box?".
  check("a turn the meter closed for no-speech, with no words from the recogniser either, is not transcribed or sent", /end === "no-speech" && !fallback\.trim\(\) && !interim\.trim\(\)/.test(hook) && /if \(heardNothing\) \{\s*busyRef\.current = false;/.test(hook));
  check("the meter says why the turn ended", /onEnd\(r\.end\)/.test(hook) && /startMeter\(\(end\) => \{ void finish\(end\); \}\)/.test(hook));
  const exp = src("../app/embed/[agent]/Experience.tsx");
  check("the page hands the tool status to the voice", /useVoiceChat\(\{[^}]*toolStatus \}\)/.test(exp));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
