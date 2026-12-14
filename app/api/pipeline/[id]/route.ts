import { NextRequest, NextResponse } from "next/server";
import { appendEntryNoteFromBody, MAX_NOTES_LENGTH } from "@/app/_lib/db/entry-notes";
import {
  clearIntakeDegraded,
  getPipelineEntry,
  newestDecisionIsAutoRejection,
  recordAutomationEvent,
  reinstatePipelineEntry,
  setApproval,
  setEntryGithubEvidence,
  setEntryNotes,
} from "@/app/_lib/db/pipeline";
import { coerceGithubEvidenceSummary } from "@/app/_lib/github-summary";
import { listDecisionRecordsForRefs, sealDecisionSafe } from "@/app/_lib/decision-record-store";
import { sealedMatchVerdictOf, type SealedMatchVerdict } from "@/app/_lib/decision-attribution";
import { jsonRefusal, requireCapabilityCoded, safeJsonError, type RefusalErrorCode } from "@/app/_lib/api-response";
import { BODY_TOO_LARGE, readJsonWithLimit } from "@/app/_lib/request-body";
import { currentUser, requireCapability } from "@/app/_lib/auth/current-user";
import { withWorkspace } from "@/app/_lib/auth/workspace-context";
import { humanActor } from "@/app/_lib/auth/operator-approver";
import { requireOperator } from "@/app/_lib/auth/require-operator";
import { clientIpFrom, rateLimit } from "@/app/_lib/rate-limit";
import { withCanonicalScores } from "@/app/_lib/match-score-resolve";
import { getPipelineAxis } from "@/app/_lib/pipeline-axis-server";
import { screenedLandingStage } from "@/app/_lib/pipeline-stages";
import { runPipelineEntryAction } from "@/app/_lib/pipeline-entry-action";
import { draftManualOffer } from "@/app/_lib/offer-manual-draft";
import { isSimTitle } from "@/app/_lib/sim-marker";
import { ENTRY_ACTIONS, engineClaimOf, entryActionOf } from "./entry-actions";


// AUTH (single-entry-authz-parity): the per-card single-entry surface is gated in
// lock-step with the workspace-wide bulk surfaces (/api/pipeline/batch,
// /api/pipeline/command), closing the last ungated adverse-action path — POST
// accept/reject extends candidate-facing rejection comms and reinstate reverses a
// sealed decision, exactly the class the batch/command bars operator-gate, and a
// demo session could otherwise drive them one card at a time. The GET (one
// canonical-scored entry: full label + score + provenance) and the sibling
// /timeline GET (full labels, comms letters, scorecard) expose the same recruiter
// PII, so all three are gated the SAME way. Semantics match requireOperator exactly:
// open mode (no KP_OPERATOR_PASSWORD) is a no-op, so local dev and the guided sim
// (already gated at its own /api/decisions/screen-wave step — it runs open-mode or
// under a real operator) are unaffected; a valid operator session passes; the
// anonymous demo-workspace session the proxy waves through is refused (401).

// The board move/decide actions (set_stage / accept / reject / approve_event) can each
// queue candidate email — a rejection letter, an extended offer, the AI-interview invite
// or work-sample assignment a stage arrival sets off — and this door had no throttle
// while the bulk doors beside it (batch, command) did. One card per call, but open mode
// leaves the operator gate a no-op, and paired with the add door's reopen a loop of
// reject → re-add → reject could mail one candidate without bound (2026-10-07 pipeline
// write-doors scan). 300/10min per IP is far above a recruiter dragging cards and the
// guided sim's walk; the note, evidence, reinstate and intake branches send nothing
// and stay unthrottled (the drawer's notes autosave through them).
const MOVE_RATE_LIMIT = { limit: 300, windowMs: 10 * 60_000 };

// MAX_NOTES_LENGTH (db/entry-notes.ts) bounds the persistent recruiter note (set_notes)
// and every thread note (add_note) from one number. The drawer's textarea enforces the
// same cap client-side (maxLength).

// One canonical-scored pipeline entry by id (drawer-flow-friction / rematch-story-
// navigable). The board opens the drawer from a full Entry it already holds; this
// answers the two cases the board list can't: a COUNTERPART entry reached from a
// rematch link (which may be terminal, off the active board) and an IN-PLACE refresh
// after a stage move (the drawer stays open on the same candidate). Canonical score +
// provenance stamped so the reopened header matches the board and decisions surfaces.
// Workspace-scoped (getPipelineEntry) — a deleted or other-tenant id answers 404,
// which the caller treats as "no navigation", never a broken drawer.
//
// `matchVerdict` (ADR 0018): the entry's newest SEALED Match verdict — its facts, read
// through listDecisionRecordsForRefs on this workspace's chain and re-validated by
// sealedMatchVerdictOf — or null (not a Match add, or filed before the seal). The
// Decisions cohort's analysis modal renders it in the reader's language; codes and
// numbers only, so nothing here is locale-bound.
export const GET = withWorkspace(async (ws: string, _request: NextRequest, context: { params: Promise<{ id: string }> }) => {
  const denied = await requireOperator();
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const entry = getPipelineEntry(id, ws);
    if (!entry) return jsonRefusal("PIPELINE_ENTRY_NOT_FOUND", 404);
    return NextResponse.json({ entry: withCanonicalScores([entry], ws)[0], matchVerdict: matchVerdictFor(id, ws) });
  } catch (error) {
    return safeJsonError(error, "api:pipeline:entry", "PIPELINE_LIST_FAILED");
  }
});

/** The entry's sealed Match verdict, or null. The chain is a separate store: a read that
 *  fails there must not take the entry (and the drawer that refreshes through this GET)
 *  down with it, so it degrades to null — logged, because an unreadable chain is
 *  something an operator would act on. */
function matchVerdictFor(id: string, ws: string): SealedMatchVerdict | null {
  try {
    return sealedMatchVerdictOf(listDecisionRecordsForRefs([id], { workspaceId: ws }).get(id) ?? []);
  } catch (error) {
    console.error(`[api:pipeline:entry] sealed match verdict unavailable for entry ${id}`, error);
    return null;
  }
}

// A card action carries an action name and a few short fields: 64 KB is generous.
const MAX_ACTION_BODY_BYTES = 64 * 1024;

export const POST = withWorkspace(async (ws: string, request: NextRequest, context: { params: Promise<{ id: string }> }) => {
  const denied = await requireOperator();
  if (denied) return denied;
  const { id } = await context.params;
  try {
    const parsedBody = await readJsonWithLimit<Record<string, unknown>>(request, MAX_ACTION_BODY_BYTES, {});
    if (parsedBody === BODY_TOO_LARGE) return jsonRefusal("PAYLOAD_TOO_LARGE", 413, { maxBytes: MAX_ACTION_BODY_BYTES });
    const body = parsedBody as { action?: string; detail?: string; expectedStage?: string; toStage?: string; github?: unknown; notes?: unknown; note?: unknown; ttlDays?: unknown; actor?: unknown; salary?: unknown };

    // The door's DECLARED actions (entry-actions.ts). An action the table does not name
    // is refused here, before any branch runs, and the seat each action requires is read
    // from its row — so every action this door dispatches asks the seat, not only the
    // board moves. The bulk doors (batch, command, reverse, stage-migration, stage-sla)
    // have asked pipeline:write since they landed; this per-card door, written to be in
    // lock-step with them, asked only requireOperator (identity, not authority), so a
    // viewer seat could reject, advance, extend an offer or reverse a rejection one card
    // at a time (challenge-r07 pipeline-api/A).
    const action = entryActionOf(body.action);
    if (!action) {
      return jsonRefusal("PIPELINE_ACTION_UNKNOWN", 400, typeof body.action === "string" ? { action: body.action } : undefined);
    }
    const under = await requireCapabilityCoded(ENTRY_ACTIONS[action].capability, requireCapability);
    if (under) return under;

    // Attach a GitHub deep-dive summary to this entry — the drawer's on-demand
    // run for an inbound applicant who shared a handle at apply. Validated by
    // the shared coercer at the boundary (same contract as the add-to-pipeline
    // POST: the only producer is our own client, so a shape mismatch is drift,
    // not input) and FILL-ONLY in the db layer, so evidence already attached is
    // never silently overwritten.
    if (action === "set_github") {
      const summary = coerceGithubEvidenceSummary(body.github);
      if (!summary) {
        return jsonRefusal("PIPELINE_GITHUB_EVIDENCE_INVALID", 400);
      }
      const updated = setEntryGithubEvidence(id, JSON.stringify(summary), ws);
      if (!updated) return jsonRefusal("PIPELINE_ENTRY_NOT_FOUND", 404);
      return NextResponse.json({ entry: updated });
    }

    // Persistent per-candidate recruiter note: the drawer's always-visible
    // scratchpad autosaves through here. Field-validated and bounded — free
    // text, trimmed, capped at MAX_NOTES_LENGTH, stored as NULL when emptied so
    // a cleared note reads as "no note" everywhere. Last write wins (a note is
    // recruiter-owned prose, not AI-attached evidence — no fill-only guard).
    if (action === "set_notes") {
      if (typeof body.notes !== "string") {
        return jsonRefusal("PIPELINE_NOTES_INVALID", 400);
      }
      const trimmed = body.notes.trim();
      if (trimmed.length > MAX_NOTES_LENGTH) {
        // The cap rides as DATA beside the code — a number the reader's own
        // sentence can carry, instead of an English sentence with a number in it.
        return jsonRefusal("PIPELINE_NOTES_TOO_LONG", 400, { max: MAX_NOTES_LENGTH, length: trimmed.length });
      }
      const updated = setEntryNotes(id, trimmed === "" ? null : trimmed, ws);
      if (!updated) return jsonRefusal("PIPELINE_ENTRY_NOT_FOUND", 404);
      return NextResponse.json({ entry: updated });
    }

    // Append one authored note to the entry's thread (beside the scratchpad above, which
    // stays as it is). The AUTHOR is the session's user, read here and passed in — the body
    // carries the text and nothing else, so no field of it can name an author. A null user
    // (open / local mode) is stored NULL. Validation, the tenant derivation from the entry
    // and the refusal codes live in the store slice (entry-notes.ts).
    if (action === "add_note") {
      const author = (await currentUser()).userId;
      const res = appendEntryNoteFromBody(id, ws, body.note, author);
      if (!res.ok) return jsonRefusal(res.code as RefusalErrorCode, res.status, res.data);
      return NextResponse.json({ note: res.note }, { status: 201 });
    }

    // Reinstate an auto-rejected candidate for re-review (idea-e43fa801): put them
    // back to active at Screened, audited. Guarded server-side to a still-rejected
    // entry, so a double-click / stale "Reconsider" view 409s instead of churning.
    if (action === "reinstate") {
      // What this door may reverse is DECLARED (ENTRY_ACTIONS.reinstate.reverses): an
      // auto-rejection, and only while it is the entry's newest decision. The store's
      // guard reads status alone, which a recruiter's hand reject satisfies too — and
      // the record sealed below says "Auto-rejection reversed", so writing it over a
      // human decision would put a false sentence into the tamper-evident chain. A
      // hand reject is reopened through the human re-add door (POST /api/pipeline),
      // which records it as that. The rule lives in the store beside
      // listReconsiderQueue, which lists by the same SQL, so Reconsider never offers
      // a reinstate this door refuses.
      if (!newestDecisionIsAutoRejection(id, ws)) {
        return jsonRefusal("PIPELINE_NOT_REINSTATABLE", 409);
      }
      // UAT LUC-ANA-4 — a reversal is the most accountability-bearing act on this
      // surface (a person overruling the machine), so it must name that person in
      // BOTH halves of the record. Resolved ONCE, from the SESSION (never the body),
      // exactly as runPipelineEntryAction does for accept/reject/set_stage: this
      // route was the last human write that left `pipeline_events.actor` NULL while
      // sealing the class token beside it, so on an identified deployment the
      // decision log's "who" column read "not identified" for the one act that most
      // needs a name. Identity-less deployments resolve to the same
      // "human:recruiter" role token as before.
      const actor = await humanActor();
      // SEAL FIRST. The store commits the reinstate and only then could this door
      // seal: a seal failure after that point answered 503 while the entry was no
      // longer rejected, so the retry got 409 PIPELINE_NOT_REINSTATABLE and the
      // reversal was never sealed (council robustness-1). Sealing before the commit
      // keeps a failed seal retryable: nothing has moved, the entry stays rejected.
      // The reinstatable check is repeated here (status 'rejected', as the store
      // reads it) so a record is not sealed over an entry the store will refuse.
      const current = getPipelineEntry(id, ws);
      if (!current || current.status !== "rejected") {
        return jsonRefusal("PIPELINE_NOT_REINSTATABLE", 409);
      }
      // The stage the store will land the candidate on: the same expression
      // reinstatePipelineEntry evaluates (db/pipeline.ts), built from the same
      // exports, so the record names the stage the candidate will stand on.
      const restoredStage = screenedLandingStage(getPipelineAxis(ws).stages) || "Screened";
      const sealed = sealDecisionSafe({
        kind: "reinstated",
        actor,
        policyVersion: "manual",
        candidateRef: id,
        rationale: "Auto-rejection reversed for re-review.",
        reasonCode: "reinstate",
        inputs: { previousStatus: "rejected", restoredStage },
      });
      if (!sealed) return jsonRefusal("PIPELINE_DECISION_NOT_SEALED", 503);
      const restored = reinstatePipelineEntry(id, ws, actor);
      if (!restored) {
        // Lost a race between the check above and the commit: the record is sealed
        // for a reversal that did not happen. Rare, and the 409 tells the caller so.
        return jsonRefusal("PIPELINE_NOT_REINSTATABLE", 409);
      }
      return NextResponse.json({ entry: restored });
    }

    // Resolving a degraded-intake stub: the recruiter has manually captured the
    // candidate's profile, so clear the flag (not a stage move) and keep the entry.
    if (action === "resolve_intake") {
      const cleared = clearIntakeDegraded(id, ws);
      if (!cleared) {
        return jsonRefusal("PIPELINE_INTAKE_NOT_DEGRADED", 404);
      }
      return NextResponse.json({ entry: cleared });
    }

    // The candidate asked, from their interview link, for an interview with a PERSON
    // (WP3 free-interview-link; /api/interview/request-human). A person has arranged it or
    // answered it: the `human_interview` gate clears (CAS on that kind, so a gate someone
    // raised since is never cleared by a stale card), the entry stays where it is, and
    // the answer goes on the timeline under the session's human. Not a decision about the
    // candidate, so nothing is sealed and no letter goes.
    if (action === "resolve_human_interview") {
      const live = getPipelineEntry(id, ws);
      if (!live) return jsonRefusal("PIPELINE_ENTRY_NOT_FOUND", 404);
      if (live.approvalKind !== "human_interview") return jsonRefusal("PIPELINE_NO_HUMAN_INTERVIEW_REQUEST", 409);
      if (!setApproval(id, null, "", ws, { expectedApprovalKind: "human_interview" })) {
        return jsonRefusal("PIPELINE_NO_HUMAN_INTERVIEW_REQUEST", 409);
      }
      recordAutomationEvent(id, "human_interview_resolved", undefined, ws, await humanActor());
      return NextResponse.json({ entry: getPipelineEntry(id, ws) });
    }

    if (!rateLimit(`pipeline-entry-move:${clientIpFrom(request.headers)}`, MOVE_RATE_LIMIT)) {
      return jsonRefusal("TOO_MANY_REQUESTS", 429);
    }
    // A recruiter's own offer draft: no model, no profile needed. It stops at the same
    // offer_review approval as the AI draft, so extendDraftedOffer still decides.
    if (action === "draft_offer") {
      const drafted = await draftManualOffer({ id, workspaceId: ws, salary: body.salary });
      return NextResponse.json(drafted.body, { status: drafted.status });
    }

    // The three board move/decide actions (set_stage / accept / reject / approve_event)
    // run through the shared runPipelineEntryAction so the single route and the batch
    // route (/api/pipeline/batch) can never diverge on the expectedStage CAS, the
    // Hired-is-outcome-bearing 422, the offer_review → EXTEND branch, or the seal.
    const result = await runPipelineEntryAction({
      id,
      action,
      toStage: body.toStage,
      expectedStage: typeof body.expectedStage === "string" ? body.expectedStage : undefined,
      detail: typeof body.detail === "string" ? body.detail : undefined,
      ttlDays: body.ttlDays,
      // The engine claim survives only where the action declares one (accept — the
      // guided sim's only use). Forwarded on every action, a body `actor: "sim"` let
      // any operator file a human reject as a machine auto-rejection. And only on the
      // simulation's own (SIM) entry: on a real candidate it would seal the caller's
      // advance or extended offer as "auto:sim", with no name on it.
      actor: engineClaimOf(action, body.actor, isSimTitle(getPipelineEntry(id, ws)?.jobTitle)),
      origin: new URL(request.url).origin,
      workspaceId: ws,
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    return safeJsonError(error, "api:pipeline:action", "PIPELINE_ACTION_FAILED");
  }
});
