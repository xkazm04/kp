// The relay interviewer's brief, for a TURN (spark free-interview-link, WP1).
//
// /connect composes the private brief and the relay adapter remembers it
// (relay-brief-cache.ts). That memory is a cache: after a server restart the brief is
// REBUILT here from the DB the same way /connect built it — the directed build from the
// session's entry (or kit, for a rehearsal) against the agenda /connect STORED, else the
// stored instructions snapshot — so a turn never depends on in-memory state.
//
// Mirrors app/api/interview/connect/route.ts (the candidate branch, the rehearsal branch
// and `serverInstructions`), READ-ONLY: it never writes the agenda (the stored one is
// authoritative mid-call, so reconcileKitWithStoredAgenda is asked to KEEP it) and never
// triggers a paid prep build. Every step is enrichment and falls back, like /connect's.

import type { InterviewSession } from "../../db/interviews";
import {
  buildInterviewKit,
  buildKitOnlyInterviewKit,
  reconcileKitWithStoredAgenda,
  type InterviewKit,
} from "../../interview-agenda";
import { buildGroundedInterview, buildRehearsalBriefs } from "../../interview-run";
import { isKitRehearsal } from "../../interview-rehearsal";
import { buildResumeContext } from "../resume";
import { resumeAddendum } from "../director-brief";
import { defaultInterviewerInstructions } from "../index";
import type { ResumeContext } from "../director-types";
import { recallRelayBrief, rememberRelayBrief, type RelayBrief } from "./relay-brief-cache";

type BriefSession = Pick<
  InterviewSession,
  "id" | "token" | "workspaceId" | "mode" | "entryId" | "kitId" | "jobId" | "jobTitle" | "durationMin" | "agenda" | "instructions" | "language"
>;

/** Rebuild the brief from the DB (no cache). */
export async function rebuildRelayBrief(session: BriefSession): Promise<RelayBrief> {
  let kit: InterviewKit | null = null;
  let resume: ResumeContext | null = null;
  let directed: string | null = null;
  if (session.mode === "candidate" && session.entryId) {
    try {
      resume = buildResumeContext(session.id, session.workspaceId);
    } catch (err) {
      console.error(`[relay:brief] resume context unreadable for session ${session.id}:`, err);
    }
    try {
      const fresh = await buildInterviewKit(session.entryId, undefined, { bookedMin: session.durationMin, kitId: session.kitId });
      kit = reconcileKitWithStoredAgenda(fresh, session.agenda, true);
    } catch (err) {
      kit = null;
      console.error(`[relay:brief] agenda build failed for session ${session.id}:`, err);
    }
    try {
      const built = await buildGroundedInterview(session.entryId, undefined, { readOnly: true, kit, resume });
      directed = built.grounded ? built.instructions : null;
    } catch {
      /* grounding is enrichment — the stored snapshot below is the fallback */
    }
  }
  if (isKitRehearsal(session) && session.kitId) {
    try {
      resume = buildResumeContext(session.id, session.workspaceId);
    } catch (err) {
      console.error(`[relay:brief] resume context unreadable for rehearsal ${session.id}:`, err);
    }
    try {
      const fresh = await buildKitOnlyInterviewKit(session.kitId, session.workspaceId, {
        bookedMin: session.durationMin,
        locale: session.language,
      });
      const reconciled = reconcileKitWithStoredAgenda(fresh, session.agenda, true);
      if (reconciled && session.jobId) {
        kit = reconciled;
        directed = buildRehearsalBriefs(session.jobId, reconciled, { locale: session.language, resume }).instructions;
      }
    } catch (err) {
      kit = null;
      directed = null;
      console.error(`[relay:brief] kit rehearsal build failed for session ${session.id}:`, err);
    }
  }
  const stored = session.instructions || defaultInterviewerInstructions({ role: session.jobTitle });
  const withResume = resume ? `${stored} ${resumeAddendum(resume, kit?.agenda ?? null)}` : stored;
  return {
    instructions: directed ?? (session.mode === "candidate" ? withResume : stored),
    directed: Boolean(kit && directed),
  };
}

/** The brief for a turn: the one /connect handed the adapter, else a rebuild (which is
 *  then remembered for the rest of the attempt). */
export async function relayBriefFor(session: BriefSession): Promise<RelayBrief> {
  const cached = recallRelayBrief(session.token);
  if (cached) return cached;
  const rebuilt = await rebuildRelayBrief(session);
  rememberRelayBrief(session.token, rebuilt);
  return rebuilt;
}
