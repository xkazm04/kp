// What the RELAY call speaks, and with which voice (spark free-interview-link, WP2). PURE.
//
// Registry voice-io/speech-ready-text: a line written for the screen is not a line
// for a voice. Markdown marks are read out as "asterisk", a URL is spelled letter by
// letter, an emoji is either skipped or named ("smiling face"). The interviewer's
// `say` is shown verbatim and SPOKEN through speechReadyText.
//
// Chunking: Chrome silently stops a speechSynthesis utterance after ~15 s, and the
// Piper fallback (/api/interview/speak) refuses more than RELAY_SPEAK_MAX_CHARS. So a
// reply is split at sentence boundaries into pieces that fit both, and a single
// sentence longer than the cap is split at the last comma or space before it.

import { RELAY_SPEAK_MAX_CHARS, type RelayTtsLanguage } from "../../../_lib/voice/relay/relay-types.ts";

/** Longest piece one browser utterance carries. ~180 chars is ~12 s of speech at a
 *  calm interviewer pace, under Chrome's ~15 s cut-off. */
export const BROWSER_UTTERANCE_MAX_CHARS = 180;

const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
// Pictographs, dingbats, flags, variation selectors and joiners — everything a TTS
// engine either drops or names aloud.
const EMOJI_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u{FE0F}\u{200D}\u{20E3}]/gu;

/** The line as a voice should say it: no markdown, no URLs, no emoji, one line. */
export function speechReadyText(text: string): string {
  return (
    text
      // [label](url) → label
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(URL_RE, " ")
      // fenced and inline code marks, emphasis, headings, list bullets, quotes
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?;:]|$)/g, "$1$2")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, "")
      .replace(/^\s*>\s?/gm, "")
      .replace(EMOJI_RE, "")
      .replace(/[*#_~|<>]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** Split into pieces of at most `maxChars`, at sentence boundaries where possible. */
export function chunkForSpeech(text: string, maxChars: number = BROWSER_UTTERANCE_MAX_CHARS): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const cap = Math.max(20, Math.min(maxChars, RELAY_SPEAK_MAX_CHARS));
  // Sentences: up to and including the terminal mark(s) and any closing quote.
  const sentences = clean.match(/[^.!?…]+(?:[.!?…]+["'”’)]*|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [clean];
  const out: string[] = [];
  let cur = "";
  const flush = () => {
    if (cur) out.push(cur);
    cur = "";
  };
  for (const sentence of sentences) {
    for (const piece of splitLong(sentence, cap)) {
      if (!cur) cur = piece;
      else if (cur.length + 1 + piece.length <= cap) cur = `${cur} ${piece}`;
      else {
        flush();
        cur = piece;
      }
    }
  }
  flush();
  return out;
}

function splitLong(sentence: string, cap: number): string[] {
  const out: string[] = [];
  let rest = sentence;
  while (rest.length > cap) {
    const window = rest.slice(0, cap + 1);
    let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(": "));
    if (cut < cap / 3) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = cap;
    else cut += 1; // keep the comma with the first half
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** The slice of SpeechSynthesisVoice the choice reads. */
export type VoiceLike = { lang: string; name: string; localService: boolean; default: boolean };

function primaryTag(lang: string): string {
  return lang.trim().toLowerCase().split(/[-_]/)[0] ?? "";
}

/** The best installed voice for `language` (a BCP-47 tag; matched by primary subtag),
 *  or null when none speaks it. On-device voices first (nothing leaves the machine,
 *  and Chrome's network voices are the ones that stop mid-sentence), then the
 *  platform default, then the first. */
export function pickVoice<V extends VoiceLike>(voices: readonly V[], language: string): V | null {
  const want = primaryTag(language);
  if (!want) return null;
  const matching = voices.filter((v) => primaryTag(v.lang) === want);
  if (matching.length === 0) return null;
  const rank = (v: V) => (v.localService ? 0 : 2) + (v.default ? 0 : 1);
  return [...matching].sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

export type SpeechPlan<V> =
  | { kind: "browser"; voice: V }
  | { kind: "server"; language: RelayTtsLanguage }
  | { kind: "none" };

/** How to voice a reply: a browser voice for the language, else KP's own speech route
 *  when it covers the language, else nothing (the text is always shown anyway). */
export function speechPlan<V extends VoiceLike>(
  voices: readonly V[],
  language: string,
  ttsFallback: readonly RelayTtsLanguage[],
): SpeechPlan<V> {
  const voice = pickVoice(voices, language);
  if (voice) return { kind: "browser", voice };
  const want = primaryTag(language);
  const server = ttsFallback.find((l) => l === want);
  if (server) return { kind: "server", language: server };
  return { kind: "none" };
}

/** How long one piece may take before the speaker gives up on it (a browser whose
 *  `onend` never fires must not freeze the call): ~90 ms a character plus headroom. */
export function utteranceTimeoutMs(text: string): number {
  return 4000 + text.length * 90;
}
