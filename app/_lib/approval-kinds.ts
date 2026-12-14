// Single documented taxonomy for a pipeline entry's `approvalKind` — the flag
// that marks an entry as waiting on a human and routes it to the right surface.
// The values used to be free-form strings scattered across seed_pipeline.py,
// db.ts and the pipeline routes with no central definition of the full set,
// which surface raises each, or how acting on it resolves. PipelineTab treats
// ANY non-null kind as "needs a human", but only specific kinds have real
// advance logic in actOnPipelineEntry — this registry makes that explicit.

export const APPROVAL_KINDS = [
  "decision",
  "screening_review",
  "scorecard_review",
  "rejection_review",
  "offer_review",
  "calendar",
  // The CANDIDATE asked, from their interview link, for an interview with a person
  // instead of the AI (spark free-interview-link WP3; EU AI Act Art. 50 + the human
  // option candidates ask for). Raised by /api/interview/request-human ONLY when no other
  // gate is pending (it never overwrites one); resolved by the entry action
  // `resolve_human_interview` (a person has arranged it, or answered it) — it never
  // advances or rejects the candidate, and the AI link stays valid meanwhile.
  "human_interview",
] as const;

export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export function isApprovalKind(value: string | null | undefined): value is ApprovalKind {
  return value != null && (APPROVAL_KINDS as readonly string[]).includes(value);
}

// A POLICY ADVANCE queued for a person (Q2, owner ruling 2026-11-09). The score-threshold
// advances of the policy pass (entry column, and screening column after its settling days)
// are no longer applied by the pass: it files a `screening_review` approval whose payload
// carries `policyAdvance` and the policy's own reason as `rationale`. No new kind and no
// new queue: a person's accept resolves it through the ordinary accept (one stage, sealed
// as a human decision with the machine's verdict beside it). The kind is reused rather than
// added because every surface that renders or resolves a screening review already handles
// it; the marker is what lets a card say "advance" instead of "review".
export type PolicyAdvanceMark = { toStage: string | null };

/** The `approval_detail` of a queued policy advance. `confidence` is the match score the
 *  policy read, the same number a queued reject carries. */
export function policyAdvanceDetail(input: { rationale: string; toStage: string | null; matchScore: number | null }): string {
  return JSON.stringify({
    recommendation: "advance",
    confidence: input.matchScore,
    rationale: input.rationale,
    policyAdvance: { toStage: input.toStage } satisfies PolicyAdvanceMark,
  });
}

/** The queued policy advance an approval carries, or null (any other approval, or an
 *  unparseable payload). Pure and client-safe. */
export function parsePolicyAdvance(approvalKind: string | null | undefined, approvalDetail: string | null | undefined): PolicyAdvanceMark | null {
  if (approvalKind !== "screening_review" || !approvalDetail) return null;
  try {
    const mark = (JSON.parse(approvalDetail) as { policyAdvance?: { toStage?: unknown } } | null)?.policyAdvance;
    if (!mark || typeof mark !== "object") return null;
    return { toStage: typeof mark.toStage === "string" ? mark.toStage : null };
  } catch {
    return null;
  }
}

/** Event detail of a person's decline of a queued policy advance. The policy reads it
 *  (since the entry's last stage move) so the same entry is not proposed again. */
export const ADVANCE_DECLINED_DETAIL = "advance_declined";

/** Whether an entry is waiting on a human (any recognized approval kind is set).
 *  Mirrors PipelineTab's "non-null kind = needs a human" rule, but rejects an
 *  unrecognized kind so a typo can't masquerade as a real gate. */
export function needsHumanDecision(kind: string | null | undefined): boolean {
  return isApprovalKind(kind);
}

// The candidate's request for a person (kind `human_interview`). The payload rides
// `approval_detail` like the knockout hold's: the candidate's own words (optional, capped)
// and when they asked. It carries NO recommendation: nothing is proposed, a person is asked.
// The note is the candidate's personal data — anonymizeEntry (db/pipeline.ts) clears the
// detail of this kind on erasure.
export const HUMAN_INTERVIEW_NOTE_MAX = 500;

export type HumanInterviewRequest = { note: string | null; requestedAt: string };

export function humanInterviewDetail(input: { note?: string | null; requestedAt: string }): string {
  const note = typeof input.note === "string" ? input.note.trim().slice(0, HUMAN_INTERVIEW_NOTE_MAX) : "";
  return JSON.stringify({ humanInterview: { note: note || null, requestedAt: input.requestedAt } });
}

/** The request an approval carries, or null (any other approval, or an unparseable
 *  payload — an erased entry's detail reads as a request with no note). Pure, client-safe. */
export function parseHumanInterviewRequest(approvalKind: string | null | undefined, approvalDetail: string | null | undefined): HumanInterviewRequest | null {
  if (approvalKind !== "human_interview") return null;
  try {
    const mark = approvalDetail ? (JSON.parse(approvalDetail) as { humanInterview?: { note?: unknown; requestedAt?: unknown } } | null)?.humanInterview : null;
    return {
      note: typeof mark?.note === "string" && mark.note.trim() ? mark.note.slice(0, HUMAN_INTERVIEW_NOTE_MAX) : null,
      requestedAt: typeof mark?.requestedAt === "string" ? mark.requestedAt : "",
    };
  } catch {
    return { note: null, requestedAt: "" };
  }
}
