// The RELAY call's speech, both directions (spark free-interview-link, WP2). Browser-only.
//
// IN — a live CAPTION from the browser's own SpeechRecognition. It is what the
// candidate watches while speaking and the `draftText` sent with the clip: the
// transcript of record only when KP's whisper.cpp is missing or fails (the server
// decides; relay-transcribe.ts). Registry voice-io/on-device-vs-cloud: the on-device
// recogniser (`processLocally`, Chrome/Edge ~139+) is asked for whenever the browser
// says it can serve the language; otherwise the browser's cloud recogniser is used,
// which the relay disclosure names. It is never started before the candidate has
// consented — the controller only creates a caption once /connect accepted consent.
// A browser without SpeechRecognition (Firefox) still runs voice turns: the clip is
// uploaded and transcribed by KP; there is just no live caption.
//
// OUT — the interviewer's reply through speechSynthesis with a voice for the session
// language, else KP's Piper route (/api/interview/speak, cs/en), else nothing: the
// text is on screen either way. Speech-ready text and sentence chunking come from
// relay-speech-text.ts. Every piece is bounded by a timeout, because a browser whose
// `onend` never fires (headless, a stuck audio device) must not freeze the call.

import {
  RELAY_SPEAK_MAX_CHARS,
  type RelayTtsLanguage,
} from "@/app/_lib/voice/relay/relay-types";
import {
  BROWSER_UTTERANCE_MAX_CHARS,
  chunkForSpeech,
  speechPlan,
  speechReadyText,
  utteranceTimeoutMs,
} from "./relay-speech-text";

// ── caption ──────────────────────────────────────────────────────────────────────

type RecognitionResultLike = { isFinal: boolean; 0: { transcript: string } };
type RecognitionEventLike = { resultIndex: number; results: ArrayLike<RecognitionResultLike> };
type RecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  processLocally?: boolean;
  onresult: ((ev: RecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type RecognitionCtor = {
  new (): RecognitionLike;
  available?: (opts: { langs: string[]; processLocally: boolean }) => Promise<string>;
};

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function relayCaptionSupported(): boolean {
  return recognitionCtor() !== null;
}

export type RelayCaption = {
  /** Begin captioning a turn; `onText` gets the whole caption so far on every change. */
  start(onText: (text: string) => void): void;
  /** End the turn's caption and return its final text. */
  stop(): string;
  close(): void;
};

/** A caption for `language`, or null when the browser has no recogniser. */
export async function createRelayCaption(language: string): Promise<RelayCaption | null> {
  const Ctor = recognitionCtor();
  if (!Ctor) return null;
  let local = false;
  try {
    // On-device first, when this browser can say so for this language.
    if (typeof Ctor.available === "function") local = (await Ctor.available({ langs: [language], processLocally: true })) === "available";
  } catch {
    // An API that exists but throws is a browser that cannot answer: use the default recogniser.
    local = false;
  }

  let rec: RecognitionLike | null = null;
  let finals = "";
  let interim = "";
  let active = false;
  let onText: ((text: string) => void) | null = null;
  const text = () => `${finals} ${interim}`.replace(/\s+/g, " ").trim();

  const boot = () => {
    const r = new Ctor();
    r.lang = language;
    r.continuous = true;
    r.interimResults = true;
    if (local && "processLocally" in r) r.processLocally = true;
    r.onresult = (ev) => {
      interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const piece = res?.[0]?.transcript ?? "";
        if (res?.isFinal) finals = `${finals} ${piece}`;
        else interim = `${interim} ${piece}`;
      }
      onText?.(text());
    };
    // Chrome ends a "continuous" session on its own after a pause; while the turn is
    // open, start a new one so the caption keeps up.
    r.onend = () => {
      if (!active || rec !== r) return;
      finals = text();
      interim = "";
      try {
        r.start();
      } catch {
        // a recogniser that will not restart leaves the turn without a caption — the clip still goes
        active = false;
      }
    };
    r.onerror = (ev) => {
      // "no-speech" and "aborted" are ordinary; anything else ends captioning for this turn.
      if (ev?.error && ev.error !== "no-speech" && ev.error !== "aborted") {
        console.warn(`[relay] caption stopped: ${ev.error}`);
        active = false;
      }
    };
    return r;
  };

  return {
    start(cb) {
      finals = "";
      interim = "";
      onText = cb;
      active = true;
      rec = boot();
      try {
        rec.start();
      } catch (err) {
        active = false;
        console.warn("[relay] caption could not start:", err);
      }
    },
    stop() {
      const out = text();
      active = false;
      onText = null;
      try {
        rec?.stop();
      } catch {
        // already stopped
      }
      rec = null;
      return out;
    },
    close() {
      active = false;
      onText = null;
      try {
        rec?.abort();
      } catch {
        // already gone
      }
      rec = null;
    },
  };
}

// ── speaker ──────────────────────────────────────────────────────────────────────

export type RelaySpeaker = {
  /** Speak a reply; resolves when it finished, was cancelled, or could not be voiced. */
  speak(text: string): Promise<void>;
  /** Stop whatever is being said now (the pending speak() resolves). */
  cancel(): void;
  setMuted(muted: boolean): void;
  /** Whether audio is playing right now. */
  speaking(): boolean;
  close(): void;
};

/** Voices load asynchronously in Chrome: wait (bounded) for `voiceschanged`. */
async function loadVoices(timeoutMs = 1200): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return [];
  const synth = window.speechSynthesis;
  const now = synth.getVoices();
  if (now.length > 0) return now;
  return new Promise((resolve) => {
    const done = () => {
      synth.removeEventListener("voiceschanged", done);
      clearTimeout(timer);
      resolve(synth.getVoices());
    };
    const timer = setTimeout(done, timeoutMs);
    synth.addEventListener("voiceschanged", done);
  });
}

export function createRelaySpeaker(args: {
  token: string;
  language: string;
  ttsFallback: readonly RelayTtsLanguage[];
}): RelaySpeaker {
  let muted = false;
  let playing = false;
  let generation = 0;
  let audio: HTMLAudioElement | null = null;
  let audioUrl: string | null = null;
  let settle: (() => void) | null = null;
  // The Piper route refused once (not installed): do not ask again this call.
  let serverDead = false;

  const releaseAudio = () => {
    if (audio) {
      audio.pause();
      audio.src = "";
    }
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audio = null;
    audioUrl = null;
  };

  const cancel = () => {
    generation += 1;
    playing = false;
    try {
      if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
    } catch {
      // nothing to cancel
    }
    releaseAudio();
    settle?.();
    settle = null;
  };

  /** One piece, bounded by its timeout; resolves on end, error, cancel or timeout. */
  const onePiece = (run: (finish: () => void) => void, piece: string) =>
    new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (settle === finish) settle = null;
        resolve();
      };
      const timer = setTimeout(finish, utteranceTimeoutMs(piece));
      settle = finish;
      run(finish);
    });

  const speakBrowser = async (voice: SpeechSynthesisVoice, pieces: string[], gen: number) => {
    for (const piece of pieces) {
      if (gen !== generation || muted) return;
      await onePiece((finish) => {
        const u = new SpeechSynthesisUtterance(piece);
        u.voice = voice;
        u.lang = voice.lang;
        u.onend = finish;
        u.onerror = finish;
        window.speechSynthesis.speak(u);
      }, piece);
    }
  };

  const speakServer = async (language: RelayTtsLanguage, pieces: string[], gen: number) => {
    for (const piece of pieces) {
      if (gen !== generation || muted || serverDead) return;
      let res: Response;
      try {
        res = await fetch("/api/interview/speak", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: args.token, text: piece, language }),
        });
      } catch {
        return; // offline: the text is on screen
      }
      if (!res.ok) {
        if (res.status === 503) serverDead = true;
        return;
      }
      const blob = await res.blob();
      if (gen !== generation || muted) return;
      await onePiece((finish) => {
        releaseAudio();
        audioUrl = URL.createObjectURL(blob);
        audio = new Audio(audioUrl);
        audio.onended = finish;
        audio.onerror = finish;
        void audio.play().catch(finish);
      }, piece);
      releaseAudio();
    }
  };

  return {
    async speak(text) {
      cancel();
      const gen = generation;
      const spoken = speechReadyText(text);
      if (!spoken || muted) return;
      const voices = await loadVoices();
      if (gen !== generation) return;
      const plan = speechPlan(voices, args.language, serverDead ? [] : args.ttsFallback);
      if (plan.kind === "none") return;
      playing = true;
      try {
        if (plan.kind === "browser") await speakBrowser(plan.voice, chunkForSpeech(spoken, BROWSER_UTTERANCE_MAX_CHARS), gen);
        else await speakServer(plan.language, chunkForSpeech(spoken, RELAY_SPEAK_MAX_CHARS), gen);
      } finally {
        if (gen === generation) playing = false;
      }
    },
    cancel,
    setMuted(next) {
      muted = next;
      if (next) cancel();
    },
    speaking: () => playing,
    close: cancel,
  };
}
