// The RELAY provider's turn door (spark free-interview-link, WP1).
//   POST /api/interview/turn   multipart/form-data
//        token, sessionId, attempt, clientTurnId, mode: voice|text, kind?: open|answer,
//        audio? (16 kHz mono WAV <= 3 MB), draftText? (<= 2000), typedText? (<= 2000)
//     -> RelayTurnResponse { candidateText, fidelity, say, endCall, clock }
// The whole contract — field names, limits, codes, the "open" turn — is
// app/_lib/voice/relay/relay-types.ts, which the browser transport imports.
//
// PUBLIC TOKEN ROUTE (public-routes.ts lists it beside /director): the session token is
// the credential, the tenant is the SESSION's own workspace, every refusal carries a
// code, and the answer is a projection (the candidate's stored words, the interviewer's
// spoken words, the end flag and the clock — never the brief, a tool line or a director
// note). Only a LIVE relay session's current attempt is served.
//
// What it costs: a whisper.cpp process and an interviewer-engine call per turn, so it is
// budgeted per TOKEN after the free refusals, and the engine is refused outright where
// it may not run (relay-llm.ts: the production veto, the offline seal).

import { NextRequest, NextResponse } from "next/server";
import { getInterviewSessionByToken } from "@/app/_lib/db/interviews";
import { jsonRefusal, safeJsonError } from "@/app/_lib/api-response";
import { rateLimit } from "@/app/_lib/rate-limit";
import { isPersistConsentSatisfied } from "@/app/_lib/interview-consent";
import { readBytesWithLimit } from "@/app/_lib/request-body";
import { computeRelayTurn } from "@/app/_lib/voice/relay/relay-engine";
import { relayBriefFor } from "@/app/_lib/voice/relay/relay-brief";
import { resolveRelayTurnLLM } from "@/app/_lib/voice/relay/relay-llm";
import { transcribeRelayClip } from "@/app/_lib/voice/relay/relay-transcribe";
import {
  RELAY_MAX_AUDIO_BYTES,
  RELAY_MAX_CLIENT_TURN_ID_CHARS,
  RELAY_MAX_TEXT_CHARS,
  RELAY_MAX_TURN_BODY_BYTES,
  RELAY_TURN_FIELDS as F,
} from "@/app/_lib/voice/relay/relay-types";

// Per-TOKEN (the link is the credential). 120/10min = a turn every 5 s sustained — above
// a spoken conversation's pace (a reply is spoken, then listened to), and a retry of the
// same clientTurnId is answered from the record before it can spend anything twice.
const TURN_RATE_LIMIT = { limit: 120, windowMs: 10 * 60_000 };

/** Hard cap on this public door's body: one clip (RELAY_MAX_AUDIO_BYTES) plus the text
 *  fields. Enforced on the BYTES READ, not on the caller's content-length. */
const MAX_TURN_BODY_BYTES = RELAY_MAX_TURN_BODY_BYTES;

const CLIENT_TURN_ID = new RegExp(`^[A-Za-z0-9_-]{1,${RELAY_MAX_CLIENT_TURN_ID_CHARS}}$`);

function field(form: FormData, name: string): string | null {
  const v = form.get(name);
  return typeof v === "string" ? v : null;
}

export async function POST(request: NextRequest) {
  try {
    // Bounded on the BYTES READ, then parsed: formData() on the live request would
    // buffer whatever the caller streams.
    const bytes = await readBytesWithLimit(request, MAX_TURN_BODY_BYTES);
    if (bytes === null) return jsonRefusal("PAYLOAD_TOO_LARGE", 413, { maxBytes: MAX_TURN_BODY_BYTES });
    let form: FormData;
    try {
      form = await new Response(bytes as BodyInit, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
    } catch {
      return jsonRefusal("VOICE_REQUEST_INVALID", 400);
    }

    const token = field(form, F.token);
    if (!token || token.length > 200) return jsonRefusal("INTERVIEW_LINK_NOT_FOUND", 400);
    const session = getInterviewSessionByToken(token);
    if (!session || field(form, F.sessionId) !== session.id) return jsonRefusal("INTERVIEW_LINK_NOT_FOUND", 404);
    if (session.status === "completed") return jsonRefusal("INTERVIEW_ALREADY_COMPLETED", 409);
    if (session.status === "revoked") return jsonRefusal("INTERVIEW_LINK_INACTIVE", 409);
    if (session.status !== "in_progress") return jsonRefusal("INTERVIEW_NOT_LIVE", 409);
    if (Number(field(form, F.attempt)) !== session.attempts) return jsonRefusal("INTERVIEW_NOT_LIVE", 409);
    // Only a session the relay SERVES is turned here; the realtime providers have their own channel.
    if (session.provider !== "relay") return jsonRefusal("INTERVIEW_PROVIDER_INVALID", 400);
    // The storage invariant /complete and /director hold: words are persisted only when
    // consent is a fact in the row.
    if (!isPersistConsentSatisfied(session.mode, session.consentAt)) return jsonRefusal("INTERVIEW_CONSENT_REQUIRED", 403);

    const clientTurnId = field(form, F.clientTurnId);
    const mode = field(form, F.mode);
    const kind = field(form, F.kind) === "open" ? "open" : "answer";
    if (!clientTurnId || !CLIENT_TURN_ID.test(clientTurnId) || (mode !== "voice" && mode !== "text")) {
      return jsonRefusal("VOICE_REQUEST_INVALID", 400);
    }
    const draftText = field(form, F.draftText);
    const typedText = field(form, F.typedText);
    if ((draftText?.length ?? 0) > RELAY_MAX_TEXT_CHARS || (typedText?.length ?? 0) > RELAY_MAX_TEXT_CHARS) {
      return jsonRefusal("PAYLOAD_TOO_LARGE", 413, { maxChars: RELAY_MAX_TEXT_CHARS });
    }
    const audioPart = form.get(F.audio);
    const audio = audioPart instanceof Blob && audioPart.size > 0 ? audioPart : null;
    if (audio && audio.size > RELAY_MAX_AUDIO_BYTES) return jsonRefusal("PAYLOAD_TOO_LARGE", 413, { maxBytes: RELAY_MAX_AUDIO_BYTES });
    if (kind === "answer" && mode === "voice" && !audio && !draftText?.trim()) return jsonRefusal("INTERVIEW_TURN_EMPTY", 400);
    if (kind === "answer" && mode === "text" && !typedText?.trim()) return jsonRefusal("INTERVIEW_TURN_EMPTY", 400);

    // AFTER the free refusals above, BEFORE anything is transcribed, asked or written.
    if (!rateLimit(`interview-turn:${token}`, TURN_RATE_LIMIT)) {
      return jsonRefusal("TOO_MANY_REQUESTS", 429);
    }

    const engine = resolveRelayTurnLLM();
    if (!engine.ok) {
      console.warn(`[interview:turn] relay engine unavailable for session ${session.id}: ${engine.reason}`);
      return jsonRefusal("INTERVIEW_ENGINE_UNAVAILABLE", 503);
    }

    const audioBytes = audio ? new Uint8Array(await audio.arrayBuffer()) : null;
    const result = await computeRelayTurn(
      {
        session,
        clientTurnId,
        kind,
        candidate: async () =>
          mode === "text"
            ? { text: typedText ?? "", fidelity: "typed" }
            : transcribeRelayClip({ audio: audioBytes, language: session.language, draftText }),
      },
      { llm: engine.llm, brief: () => relayBriefFor(session) },
    );
    if (result.ok) return NextResponse.json(result.response);
    if (result.code === "busy") return jsonRefusal("INTERVIEW_TURN_BUSY", 409);
    if (result.code === "empty") return jsonRefusal("INTERVIEW_TURN_EMPTY", 400);
    return safeJsonError(result.error ?? new Error("relay turn failed"), "api:interview:turn", "INTERVIEW_TURN_FAILED");
  } catch (error) {
    // Store errors carry the db path; engine errors can carry a model's words.
    return safeJsonError(error, "api:interview:turn", "INTERVIEW_TURN_FAILED");
  }
}
