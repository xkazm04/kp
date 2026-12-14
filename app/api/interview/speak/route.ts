// The RELAY provider's speech fallback (spark free-interview-link, WP1).
//   POST /api/interview/speak  { token, text (<= 300), language: "cs" | "en" } -> audio/wav
// For a candidate whose browser has no usable speechSynthesis voice in the interview's
// language: KP speaks the interviewer's line with PIPER, on this machine. Contract in
// app/_lib/voice/relay/relay-types.ts (RelaySpeakRequest).
//
// PUBLIC TOKEN ROUTE: the session token is the credential; only a LIVE relay session's
// link may synthesize. PIPER ONLY (tts.ts getPiperTts): a token holder can never reach a
// metered cloud voice through this door, whatever the operator's own TTS preference is.
// Cached (tts-cache.ts — a replay costs nothing and is served before the budget is
// charged, like /api/tts) and per-token rate-limited for synthesis.

import { NextRequest, NextResponse } from "next/server";
import { getInterviewSessionByToken } from "@/app/_lib/db/interviews";
import { jsonRefusal, safeJsonError } from "@/app/_lib/api-response";
import { rateLimit } from "@/app/_lib/rate-limit";
import { BODY_TOO_LARGE, readJsonWithLimit } from "@/app/_lib/request-body";
import { getPiperTts, TtsError } from "@/app/_lib/tts";
import { speakCached, ttsCacheLookup } from "@/app/_lib/tts-cache";
import { RELAY_SPEAK_MAX_CHARS, RELAY_TTS_LANGUAGES, type RelayTtsLanguage } from "@/app/_lib/voice/relay/relay-types";

/** 300 chars of text, a token and a language tag. */
const MAX_SPEAK_BODY_BYTES = 8 * 1024;
// Per-TOKEN. 90/10min: a relay call speaks one or two sentences per turn, and a replay
// of a clip this process already holds is not charged.
const SPEAK_RATE_LIMIT = { limit: 90, windowMs: 10 * 60_000 };
const PIPER = "piper";

export async function POST(request: NextRequest) {
  try {
    const body = await readJsonWithLimit<Record<string, unknown> | null>(request, MAX_SPEAK_BODY_BYTES, null);
    if (body === BODY_TOO_LARGE) return jsonRefusal("PAYLOAD_TOO_LARGE", 413, { maxBytes: MAX_SPEAK_BODY_BYTES });
    if (!body) return jsonRefusal("VOICE_REQUEST_INVALID", 400);

    const token = typeof body.token === "string" && body.token.length <= 200 ? body.token : null;
    if (!token) return jsonRefusal("INTERVIEW_LINK_NOT_FOUND", 400);
    const session = getInterviewSessionByToken(token);
    if (!session) return jsonRefusal("INTERVIEW_LINK_NOT_FOUND", 404);
    if (session.status === "completed") return jsonRefusal("INTERVIEW_ALREADY_COMPLETED", 409);
    if (session.status === "revoked") return jsonRefusal("INTERVIEW_LINK_INACTIVE", 409);
    if (session.status !== "in_progress") return jsonRefusal("INTERVIEW_NOT_LIVE", 409);
    if (session.provider !== "relay") return jsonRefusal("INTERVIEW_PROVIDER_INVALID", 400);

    const text = typeof body.text === "string" ? body.text.trim() : "";
    const language = RELAY_TTS_LANGUAGES.includes(body.language as RelayTtsLanguage) ? (body.language as RelayTtsLanguage) : null;
    if (!text || !language) return jsonRefusal("VOICE_REQUEST_INVALID", 400);
    if (text.length > RELAY_SPEAK_MAX_CHARS) return jsonRefusal("TTS_TEXT_TOO_LONG", 400, { maxChars: RELAY_SPEAK_MAX_CHARS });

    const req = { text, language };
    // A REPLAY IS NOT A SYNTHESIS: a clip this process already holds is served uncharged.
    const replay = ttsCacheLookup(req, { provider: PIPER });
    if (!replay && !rateLimit(`interview-speak:${token}`, SPEAK_RATE_LIMIT)) {
      return jsonRefusal("TOO_MANY_REQUESTS", 429);
    }
    try {
      const { audio, cached } = replay ?? (await speakCached(getPiperTts(), req, { provider: PIPER, signal: request.signal }));
      return new NextResponse(audio.bytes as BodyInit, {
        status: 200,
        headers: {
          "content-type": audio.mimeType,
          // The clip can carry the candidate's name: the browser keeps nothing.
          "cache-control": "no-store",
          "x-tts-cache": cached ? "hit" : "miss",
        },
      });
    } catch (err) {
      if (err instanceof TtsError && err.code === "unavailable") return jsonRefusal("TTS_UNAVAILABLE", 503);
      return safeJsonError(err, "api:interview:speak:engine", "TTS_FAILED", 502);
    }
  } catch (error) {
    return safeJsonError(error, "api:interview:speak", "TTS_FAILED");
  }
}
