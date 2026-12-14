// "I'd rather talk to a person" (spark free-interview-link, WP3).
//   POST /api/interview/request-human  { token, note? (<= 500 chars) } -> { requested: true, already }
// On /interview/[token], for EVERY provider, the candidate can ask for an interview with a
// person instead of the AI (EU AI Act Art. 50 disclosure + the human option candidates ask
// for). The owner sees it in the Decisions queue; the link STAYS VALID — the candidate may
// still take the AI interview, and nothing here advances, rejects or revokes anything.
//
// PUBLIC TOKEN ROUTE: the session token is the credential (no session cookie, not wrapped
// in withWorkspace — public-routes.ts lists it EXACT). Per-token rate-limited; body capped;
// coded refusals; the answer is a two-field projection, never a row.
//
// What it writes:
//   1. interview_sessions.human_requested_at, set ONCE (IS NULL precondition) — the
//      idempotence for every session, entry-backed or not. A second request answers
//      { requested: true, already: true } and writes nothing.
//   2. On a CANDIDATE interview (interview-rehearsal.ts isCandidateInterview) whose entry
//      is active: the `human_interview` approval, with the candidate's note in its detail
//      — raised ONLY when no other gate is pending (CAS on `approval_kind IS NULL`), so
//      it never overwrites a decision someone else is waiting on — plus the
//      `human_interview_requested` event on the candidate's timeline, ALWAYS (so a request
//      that met another pending gate is still on record where the owner reads the entry).
//      The note never rides the event: it stays in approval_detail, which erasure clears.
//   3. A rehearsal / lab / demo session (no candidate entry) records nothing on any
//      pipeline: nobody owes a test caller a person. It still answers { requested: true }.

import { NextRequest, NextResponse } from "next/server";
import { getInterviewSessionByToken, isInterviewLinkExpired, markInterviewHumanRequested } from "@/app/_lib/db/interviews";
import { getPipelineEntry, recordAutomationEvent, setApproval } from "@/app/_lib/db/pipeline";
import { humanInterviewDetail, HUMAN_INTERVIEW_NOTE_MAX } from "@/app/_lib/approval-kinds";
import { isCandidateInterview } from "@/app/_lib/interview-rehearsal";
import { jsonRefusal, safeJsonError } from "@/app/_lib/api-response";
import { rateLimit } from "@/app/_lib/rate-limit";
import { BODY_TOO_LARGE, readJsonWithLimit } from "@/app/_lib/request-body";

/** A token and up to 500 characters of the candidate's own words (UTF-8 worst case). */
const MAX_REQUEST_HUMAN_BODY_BYTES = 8 * 1024;
// Per-TOKEN. A person asks once; the slack is for a retry after a network blip. The
// second ask is idempotent anyway — the budget only stops a loop hammering the store.
const REQUEST_HUMAN_RATE_LIMIT = { limit: 10, windowMs: 10 * 60_000 };

export type RequestHumanResponse = { requested: true; already: boolean };

export async function POST(request: NextRequest) {
  try {
    const body = await readJsonWithLimit<Record<string, unknown> | null>(request, MAX_REQUEST_HUMAN_BODY_BYTES, null);
    if (body === BODY_TOO_LARGE) return jsonRefusal("PAYLOAD_TOO_LARGE", 413, { maxBytes: MAX_REQUEST_HUMAN_BODY_BYTES });
    if (!body) return jsonRefusal("VOICE_REQUEST_INVALID", 400);

    const token = typeof body.token === "string" && body.token.length > 0 && body.token.length <= 200 ? body.token : null;
    if (!token) return jsonRefusal("INTERVIEW_LINK_NOT_FOUND", 400);
    const session = getInterviewSessionByToken(token);
    if (!session) return jsonRefusal("INTERVIEW_LINK_NOT_FOUND", 404);
    // The same lifecycle /connect holds: a finished, pulled or lapsed link asks nobody.
    if (session.status === "completed") return jsonRefusal("INTERVIEW_ALREADY_COMPLETED", 409);
    if (session.status === "revoked") return jsonRefusal("INTERVIEW_LINK_INACTIVE", 409);
    if (isInterviewLinkExpired(session)) return jsonRefusal("INTERVIEW_LINK_EXPIRED", 409);

    const rawNote = body.note;
    if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") return jsonRefusal("VOICE_REQUEST_INVALID", 400);
    // Over-long is trimmed, not refused: the request matters more than the tail of a note.
    const note = typeof rawNote === "string" ? rawNote.trim().slice(0, HUMAN_INTERVIEW_NOTE_MAX) : "";

    if (!rateLimit(`interview-request-human:${token}`, REQUEST_HUMAN_RATE_LIMIT)) {
      return jsonRefusal("TOO_MANY_REQUESTS", 429);
    }

    const at = new Date().toISOString();
    if (!markInterviewHumanRequested(session.id, at)) {
      return NextResponse.json({ requested: true, already: true } satisfies RequestHumanResponse);
    }

    if (isCandidateInterview(session)) {
      const entry = getPipelineEntry(session.entryId, session.workspaceId);
      if (entry && entry.status === "active") {
        // Never over another gate: `expectedApprovalKind: null` is the CAS. A lost CAS is
        // not an error — the event below still puts the request on the record.
        setApproval(session.entryId, "human_interview", humanInterviewDetail({ note, requestedAt: at }), session.workspaceId, {
          expectedApprovalKind: null,
        });
        try {
          recordAutomationEvent(session.entryId, "human_interview_requested", "candidate", session.workspaceId, null);
        } catch (eventErr) {
          // The approval above is the owner's signal; the timeline marker is the audit
          // trail beside it. Logged, never the candidate's problem.
          console.error(`[interview:request-human] event write failed for session ${session.id}:`, eventErr);
        }
      }
    }
    return NextResponse.json({ requested: true, already: false } satisfies RequestHumanResponse);
  } catch (error) {
    return safeJsonError(error, "api:interview:request-human", "INTERVIEW_REQUEST_HUMAN_FAILED");
  }
}
