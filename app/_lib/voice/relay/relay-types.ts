// The RELAY provider's wire contract (spark free-interview-link, WP1) — CLIENT-SAFE:
// pure types and constants, no node import, so the candidate's browser transport
// (app/_components/voice/transport/relay.ts, WP2) imports exactly what the server answers.
//
// "relay" is the third, zero-cost interview provider. The browser carries one turn at a
// time to KP — a 16 kHz WAV clip and/or text — KP transcribes it locally (whisper.cpp,
// the browser's own caption as the fallback), KP's interviewer engine writes the reply
// while the deterministic director (ADR 0010, voice/director.ts, the interview_events
// ledger) keeps the agenda, the clock and the coverage, and the browser speaks the reply
// (speechSynthesis, or POST /api/interview/speak for Piper cs/en). No barge-in: ONE turn
// is in flight per session.
//
// ABSENT-VALUE CONVENTION: an optional field that has no value is OMITTED from the JSON,
// never sent as null.
//
// NAMING NOTE: the provider id "relay" is unrelated to VoiceProviderTraits.relay (the
// OpenAI "transport-only" mode the intake voice plane uses). That trait is false here.

import type { DirectorClock } from "../director-types";

/** The provider id, spelled once for the client. */
export const RELAY_PROVIDER_ID = "relay" as const;

// ---- POST /api/interview/turn (multipart/form-data) -----------------------------------

/** The request's `mode` field. */
export const RELAY_TURN_MODES = ["voice", "text"] as const;
export type RelayTurnMode = (typeof RELAY_TURN_MODES)[number];

/** The request's optional `kind` field. `"open"` is the FIRST turn of an attempt: the
 *  browser posts it right after /connect answered (mode "text", no typedText, no audio)
 *  and the engine returns the interviewer's opening line; its response carries
 *  candidateText "" and fidelity "typed". `"answer"` (the default when omitted) is every
 *  later turn. An "open" posted when the attempt already has its opening answers that
 *  same stored opening (idempotent by clientTurnId first, then by "the attempt is open"). */
export const RELAY_TURN_KINDS = ["open", "answer"] as const;
export type RelayTurnKind = (typeof RELAY_TURN_KINDS)[number];

/** The multipart field names, written once. */
export const RELAY_TURN_FIELDS = {
  token: "token",
  sessionId: "sessionId",
  /** Integer: the attempt /connect answered (`attempt`). */
  attempt: "attempt",
  /** The idempotency key: the same id again answers the stored response, no second
   *  model call. A new id per turn; reuse it on a retry of the SAME turn. */
  clientTurnId: "clientTurnId",
  mode: "mode",
  kind: "kind",
  /** audio/wav, 16 kHz mono PCM, voice mode only. Transcribed, then DISCARDED — never stored. */
  audio: "audio",
  /** The browser's live caption of the same speech (Web Speech), voice mode: the
   *  transcript of record only when whisper is unavailable or fails. */
  draftText: "draftText",
  /** What the candidate typed, text mode. */
  typedText: "typedText",
} as const;

export const RELAY_MAX_CLIENT_TURN_ID_CHARS = 64;
export const RELAY_MAX_AUDIO_BYTES = 3 * 1024 * 1024;
export const RELAY_MAX_TEXT_CHARS = 2000;
/** The whole multipart body (audio + fields + boundaries). */
export const RELAY_MAX_TURN_BODY_BYTES = RELAY_MAX_AUDIO_BYTES + 64 * 1024;
/** The sample rate the clip must be recorded at (whisper.cpp reads nothing else). */
export const RELAY_AUDIO_SAMPLE_RATE = 16_000;

/** Where the stored candidate text came from. "whisper": KP's local transcription of
 *  the uploaded clip (authoritative); "browser": the browser's caption, used because
 *  whisper was missing, failed or timed out; "typed": the candidate typed it (and
 *  every "open" turn). */
export const RELAY_FIDELITIES = ["whisper", "browser", "typed"] as const;
export type RelayFidelity = (typeof RELAY_FIDELITIES)[number];

/** 200 answer of POST /api/interview/turn. */
export type RelayTurnResponse = {
  /** The candidate's words AS STORED (replace the live caption with this). "" on "open". */
  candidateText: string;
  fidelity: RelayFidelity;
  /** What the interviewer says now — speak it, then listen. May be "" only when the
   *  call is ending without a closing line. */
  say: string;
  /** End the call once `say` has been spoken (then POST /api/interview/complete). */
  endCall: boolean;
  /** The director's clock — the same shape POST /api/interview/director answers. Null for
   *  a call with no agenda. */
  clock: DirectorClock | null;
};

/** The refusal codes this door adds (each also in messages/*.json `errors.<CODE>`).
 *  Bad / expired / completed / not-live tokens answer with the existing interview codes
 *  (INTERVIEW_LINK_NOT_FOUND, INTERVIEW_ALREADY_COMPLETED, INTERVIEW_LINK_INACTIVE,
 *  INTERVIEW_NOT_LIVE, INTERVIEW_CONSENT_REQUIRED, TOO_MANY_REQUESTS, PAYLOAD_TOO_LARGE). */
export const RELAY_TURN_CODES = {
  /** 409: another turn of this session is still being answered. Retry the SAME
   *  clientTurnId after a moment. */
  busy: "INTERVIEW_TURN_BUSY",
  /** 400: a voice turn with no usable audio AND no draft text (or a text turn with no text). */
  empty: "INTERVIEW_TURN_EMPTY",
  /** 503: the interviewer engine cannot run on this server (policy veto, offline seal,
   *  or the CLI is not installed). Offer the typed fallback no further — the call cannot go on. */
  engineUnavailable: "INTERVIEW_ENGINE_UNAVAILABLE",
  /** 500: the engine failed on this turn. Retrying the SAME clientTurnId is safe. */
  failed: "INTERVIEW_TURN_FAILED",
} as const;

// ---- POST /api/interview/speak (JSON) -------------------------------------------------

/** Languages the Piper fallback speaks. */
export const RELAY_TTS_LANGUAGES = ["cs", "en"] as const;
export type RelayTtsLanguage = (typeof RELAY_TTS_LANGUAGES)[number];
/** Longest text one /speak call synthesizes (Piper's own clip ceiling). Longer replies:
 *  split on sentence boundaries client-side. */
export const RELAY_SPEAK_MAX_CHARS = 300;

/** Body of POST /api/interview/speak; the answer is `audio/wav` bytes. Refusals:
 *  TTS_UNAVAILABLE (503, Piper not installed), TTS_TEXT_TOO_LONG (400),
 *  VOICE_REQUEST_INVALID (400), TTS_FAILED, plus the interview token codes. */
export type RelaySpeakRequest = { token: string; text: string; language: RelayTtsLanguage };

// ---- /connect ------------------------------------------------------------------------

/** What POST /api/interview/connect answers under `connect` when the relay serves. */
export type RelayConnect = {
  provider: "relay";
  /** The interview's language(s), the session's own first (BCP-47 primary tags). */
  languages: string[];
  /** Languages /api/interview/speak can synthesize when the browser has no voice. */
  ttsFallback: RelayTtsLanguage[];
  /** Whether this server can transcribe a spoken answer on-device (whisper.cpp ready;
   *  a probe at connect, never a spawn). False + no browser caption = the client starts
   *  the call in typed mode instead of finding out after empty turns (WP3). */
  stt: boolean;
};
