import type Database from "better-sqlite3";
import { ADVANCE_DECLINED_DETAIL, parsePolicyAdvance, type ApprovalKind } from "../approval-kinds";
// Type-only: calibration.ts is deliberately pure/import-free, so this is erased.
import type { CalibrationOutcomeAxis } from "../calibration";
import { isTerminalEntryStatus, TERMINAL_ENTRY_STATUSES } from "../pipeline-status";
import { normalizeApplicantName, normalizeContact } from "../apply-intake";
import { chunk, SQL_IN_CHUNK } from "../entries-param";
import { randomId, randomToken } from "../random-id";
import { CONSENT_EXPIRING_DAYS, CONSENT_TTL_DAYS, consentExpiresAt, consentNeedsExpiryNotice, consentWithholdsPii, maskCandidateName, scrubPiiFromPayload } from "../consent";
import { anonymizeProfile } from "./profiles";
import { coerceGithubEvidenceSummary, type GithubEvidenceSummary } from "../github-summary";
// Type-only: match-score.ts is pure, and the import is erased, so no cycle and no
// server code follows PipelineEntryView into the client bundle.
import type { MatchScoreProvenance } from "../match-score";
// ONE THREAD: devcase-identity.ts owns the legacy "ds-" prefix string. Importing the
// const rather than re-typing it is what keeps the contact join below and the
// resolvers there from ever disagreeing about what a synthetic candidate id looks
// like. That module is deliberately pure, so this is not a cycle.
import { LEGACY_SUBMISSION_CANDIDATE_PREFIX } from "../devcase-identity";
import { PIPELINE_OUTCOME_REF_PREFIX, hireOutcomeRef, recordPipelineOutcome } from "../dev-outcomes";
import { recordAudit } from "../dev-control";
import { coerceSlatePopulation, ensureDb, notAgentSql, recordEvent, type PipelineEntry, type SlatePopulation } from "./core";
import { getPipelineAxis } from "../pipeline-axis-server";
import { screenedLandingStage, screeningGateIndex, stageHasRole, stageIndex, stagesWithRole, stageWithRole, type StageDef } from "../pipeline-stages";
import { knownStageIds } from "../pipeline-axis";
import { agingTier, type AgingTier } from "../aging-policy";
import { DEFAULT_WORKSPACE_ID } from "./workspaces";
import { revokeOpenInterviewSessions } from "./interviews";
// The opt-in interview AUDIO's deletion, called AFTER anonymizeEntry's transaction
// commits (see its tail). interview-recording.ts reaches the compliance config and the
// interview stores, neither of which imports this module, so this is not a cycle.
import { deleteEntryRecordings } from "../interview-recording";
import { notifyStageEnteredHook } from "../stage-hook-registry";

/** POST-COMMIT seam: "this entry now STANDS on stage X".
 *
 *  The two writers below (`actOnPipelineEntry` and `setPipelineEntryStage`) are the
 *  only places in the app where a pipeline entry's stage changes — the per-entry
 *  route, the batch route, the drag move, the automation pass, the scheduler and
 *  the offer finalizer all go through one of them — so this is where an arrival
 *  hook belongs, and the smallest set that no move can dodge.
 *
 *  Called AFTER `tx.immediate()` has returned, never inside it: the hooks do LLM
 *  and comms work, and an `await` between BEGIN and COMMIT would silently destroy
 *  the transaction's atomicity. The scheduling itself (`afterResponse`, which keeps
 *  the work off the request's critical path and alive on serverless) lives in
 *  stage-hooks.ts, and the whole module is reached through a LATE BINDING for three
 *  reasons: it imports back into this store — and into the billing, comms and
 *  interview layers — so a static edge would make a cycle out of what is really a
 *  one-way notification; it pulls in `next/server`, which this store must stay
 *  free of so the node:test suite can load it outside a Next runtime; and it drags
 *  the whole voice layer (23 modules, ~295 KB) onto the graph of every route that
 *  reaches this store, which is nearly all of them.
 *
 *  The binding used to be a dynamic `import()`, which answers the first two reasons
 *  but not the third — the perf budget counts a dynamic import, because Next pays
 *  for the chunk either way. So the edge is a leaf registry instead
 *  (stage-hook-registry.ts) that instrumentation-node.ts fills at boot, the same
 *  seam and the same globalThis caveat as task-external-runners.ts.
 *
 *  Fire-and-forget by construction: `scheduleStageEnteredHook` never throws and
 *  `afterResponse` logs a throwing task rather than letting it become an unhandled
 *  rejection, so a failing hook can never fail a move that already committed.
 *
 *  A no-op when the stage did not actually change — an approval-clearing accept at
 *  the terminal column, or a `set_stage` to where the entry already stands, is not
 *  an arrival. */
function notifyStageEntered(entry: PipelineEntry | null, fromStage: string | null, actorRef?: string | null): void {
  if (!entry || fromStage === null || entry.stage === fromStage) return;
  const { id, stage, workspaceId } = entry;
  notifyStageEnteredHook({ entryId: id, stage, workspaceId, actorRef: actorRef ?? null });
}

// ---- Hiring pipeline (Phase 10) -------------------------------------------

// The canonical stage axis + the archetype-fairness predicate live in the pure,
// DB-free pipeline-stages module (so the metric is unit-testable). Re-exported here
// so existing `import { PIPELINE_STAGES } from "./db"` call sites keep working.
import {
  PIPELINE_STAGES,
  FUNNEL_STAGES,
  SCREENING_STAGES,
  hasAdvancedPastScreening,
  isScreeningStage,
  screenStageOutcome,
  type PipelineStage,
  type FunnelStage,
  type ScreeningStage,
} from "../pipeline-stages";

export { PIPELINE_STAGES, FUNNEL_STAGES, SCREENING_STAGES, hasAdvancedPastScreening, isScreeningStage, screenStageOutcome };
export type { PipelineStage, FunnelStage, ScreeningStage };

// Canonical shape of a /api/pipeline row — now an explicit ALLOWLIST rather than
// "whatever the store row happens to hold".
//
// board-poll-carries-only-what-it-draws: the endpoint used to return listPipeline()
// verbatim, and rowToEntry fills every PipelineEntry field whether or not the SELECT
// asked for the column. So each 30s board poll shipped `contact` (the candidate's
// email/phone), `locale`, the four consent columns, `anonymizedAt`, `workspaceId`,
// `devCaseId` and `devSubmissionId` to the browser — nine fields, and NOT ONE of them
// is read by any consumer of this payload. They were checked one at a time: the board
// (pipelineTypes.Entry), the drawer (PipelineCandidateDrawerTypes), the bulk bar, the
// off-axis strip, the Decisions queue, the Schedule grid, the Channels tab, the
// simulation engine, the jobs lifecycle strip and the interview attach dialog all
// declare their own row shape and none of them names one of the nine.
//
// `contact` is the one that matters beyond bytes: an operator-gated endpoint is not a
// licence to serialize a store row, and the drawer reaches candidate contact through
// its own bundle. It happens to be null today only because listPipeline's SELECT omits
// the column — an accident of the query, not a contract. This makes it a contract.
//
// Everything a consumer DOES read stays, `notes` / `githubEvidence` / `approvalDetail`
// included: the drawer hydrates its scratchpad and evidence card from the board-opened
// entry, and the Decisions queue and Schedule grid both parse `approvalDetail`. Pinned
// by app/features/hiring/pipeline/pipelineBoardProjection.test.ts.
export const BOARD_ENTRY_FIELDS = [
  "id",
  "candidateId",
  "candidateLabel",
  "archetype",
  "roleFamily",
  "jobId",
  "jobTitle",
  "stage",
  "matchScore",
  "status",
  "approvalKind",
  "approvalDetail",
  "createdAt",
  "stageChangedAt",
  "intakeDegraded",
  "intakeDegradedReason",
  "githubEvidence",
  "githubHandle",
  "notes",
  "sourceChannel",
  "sourceCampaign",
  "sourceVariant",
  // ADR-0012 — the board renders ONE list holding both populations, so the row
  // must be able to say which it is (a persona card offers different identity
  // affordances from a person's). `rubricVersion` rides beside it because the
  // drawer must be able to say WHICH standard a score was produced against
  // rather than implying it was the current one. Neither is PII.
  "population",
  "rubricVersion",
] as const satisfies readonly (keyof PipelineEntry)[];

/** The three scores GET /api/pipeline STAMPS onto each row before it goes out
 *  (match-score-resolve.ts + pipeline-transfer-score.ts). They are not store columns,
 *  so they ride beside the allowlist rather than inside it. */
export type BoardScoreStamps = {
  canonicalScore?: number | null;
  scoreProvenance?: MatchScoreProvenance | null;
  transferScore?: number | null;
};

/** The client-facing view contract. Client consumers import this with `import type`
 *  instead of re-declaring divergent, partial local row types — those drift silently
 *  from the server the moment a field is renamed. (`import type` is erased at compile
 *  time, so no server code enters the client bundle.) */
export type PipelineEntryView = Pick<PipelineEntry, (typeof BOARD_ENTRY_FIELDS)[number]> & BoardScoreStamps & BoardDemoStamp;

/** Whether a board row is a seeded demo record (the demo corpus) rather than the workspace's
 *  own: stamped by withDemoStamp (./pipeline-demo.ts), carried by {@link boardEntryView}. A view that mixes
 *  the two (One) must be able to say which is which, and must not claim either when it cannot. */
export type BoardDemoStamp = { demo?: boolean };

/** Project one stamped store row down to the board payload. Copies the allowlist by
 *  NAME, so a column added to `pipeline_entries` reaches the browser only when somebody
 *  adds it here on purpose — the previous shape leaked every new column by default. */
export function boardEntryView<T extends PipelineEntry & BoardScoreStamps & BoardDemoStamp>(entry: T): PipelineEntryView {
  const view = {} as Record<string, unknown>;
  for (const field of BOARD_ENTRY_FIELDS) view[field] = entry[field];
  view.canonicalScore = entry.canonicalScore ?? null;
  view.scoreProvenance = entry.scoreProvenance ?? null;
  view.transferScore = entry.transferScore ?? null;
  view.demo = entry.demo === true;
  return view as PipelineEntryView;
}

export type PipelineEvent = {
  id: number;
  entryId: string | null;
  candidateLabel: string | null;
  jobTitle: string | null;
  archetype: string | null;
  kind: string;
  fromStage: string | null;
  toStage: string | null;
  detail: string | null;
  createdAt: string;
  // UAT LUC-ANA-4 — WHO took the action, in the decision-chain actor vocabulary
  // ("human:Petra Nováková" / "human:recruiter" / "auto:screen-wave"). null on legacy
  // rows and on any writer that cannot name an actor; parse it with parseEventActor
  // (decision-attribution.ts), which reports that state as "not identified" rather than
  // defaulting it to a person or to the machine.
  //
  // OPTIONAL rather than required only so pre-existing test fixtures that build this
  // shape by hand keep compiling — every real producer (the three list functions below)
  // always sets it, and absent reads exactly like null at every consumer. NOT on the
  // public activity feed: toPublicPipelineEvent's allowlist deliberately omits it, so an
  // unauthenticated reader never learns which staff member decided what.
  actor?: string | null;
};

// ANA5 — optional kind narrowing for the decision log. The IN-list binds every
// value as a parameter (never interpolated) and is bounded so a hostile query
// string can't balloon the statement; the route resolves an `attribution`
// filter to its kind set through the shared decision-attribution map.
const EVENT_KIND_FILTER_MAX = 64;
function eventKindClause(kinds?: readonly string[]): { sql: string; params: string[] } {
  if (!kinds || kinds.length === 0) return { sql: "", params: [] };
  const bounded = kinds.slice(0, EVENT_KIND_FILTER_MAX);
  // AND-clause — the caller always prepends `WHERE workspace_id = ?` (P1 tenant scope).
  return { sql: ` AND kind IN (${bounded.map(() => "?").join(", ")})`, params: [...bounded] };
}

/** The columns the decision log may order by, mapped to real SQL.
 *
 *  An ALLOWLIST, not a passthrough: the sort column reaches this from a query
 *  param, and interpolating a caller-supplied string into ORDER BY is a SQL
 *  injection even though better-sqlite3 parameterizes everything else here —
 *  bindings cannot stand in for an identifier, so the safety has to come from
 *  the value never being caller-controlled in the first place.
 *
 *  `id DESC` is appended to every ordering as a stable tiebreak. Without it two
 *  events sharing a timestamp can swap places between two pages of the SAME
 *  query, so a row is shown twice and another never at all — the classic
 *  unstable-pagination bug, and worse here than usual because this is the audit
 *  trail. */
const EVENT_SORT_COLUMNS = {
  createdAt: "created_at",
  candidateLabel: "candidate_label",
  jobTitle: "job_title",
  kind: "kind",
} as const;

export type PipelineEventSortColumn = keyof typeof EVENT_SORT_COLUMNS;

export function isPipelineEventSortColumn(value: string | null | undefined): value is PipelineEventSortColumn {
  return value != null && Object.prototype.hasOwnProperty.call(EVENT_SORT_COLUMNS, value);
}

export function listPipelineEvents(
  limit = 40,
  offset = 0,
  kinds?: readonly string[],
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  sort?: { col: PipelineEventSortColumn; dir: "asc" | "desc" }
): PipelineEvent[] {
  const db = ensureDb();
  const filter = eventKindClause(kinds);
  // Resolved through the allowlist above, never interpolated from the caller.
  const col = EVENT_SORT_COLUMNS[sort?.col ?? "createdAt"];
  const dir = sort?.dir === "asc" ? "ASC" : "DESC";
  // NULLS: candidate_label / job_title are null on board-level events. SQLite
  // sorts NULL first ascending, which would open the table with a page of rows
  // that have nothing in the column being sorted. Push them last in BOTH
  // directions — the same rule the client-side useTableSort comparator keeps, so
  // the two halves of the table kit cannot disagree about what "missing" means.
  const orderBy = `(${col} IS NULL) ASC, ${col} ${dir}, id DESC`;
  const rows = db
    .prepare(
      `SELECT id, entry_id, candidate_label, job_title, archetype, kind, from_stage, to_stage, detail, created_at, actor
       FROM pipeline_events WHERE workspace_id = ?${filter.sql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`
    )
    .all(workspaceId, ...filter.params, limit, offset) as Array<{
    id: number;
    entry_id: string | null;
    candidate_label: string | null;
    job_title: string | null;
    archetype: string | null;
    kind: string;
    from_stage: string | null;
    to_stage: string | null;
    detail: string | null;
    created_at: string;
    actor: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    entryId: r.entry_id,
    candidateLabel: r.candidate_label,
    jobTitle: r.job_title,
    archetype: r.archetype,
    kind: r.kind,
    fromStage: r.from_stage,
    toStage: r.to_stage,
    detail: r.detail,
    createdAt: r.created_at,
    actor: r.actor,
  }));
}

/** Every event for ONE entry, OLDEST-FIRST — the candidate's story (applied →
 *  screened → advanced → scheduled → …) for the drawer's per-candidate history
 *  (PIPE3). Full detail (kind/from-to stage/detail), unlike the anonymized public
 *  activity feed: this is keyed by the internal entry id a recruiter surface
 *  already holds, so it's the same recruiter-data posture as /api/interview/by-entry. */
export function listPipelineEventsForEntry(entryId: string, limit = 50, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEvent[] {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT id, entry_id, candidate_label, job_title, archetype, kind, from_stage, to_stage, detail, created_at, actor
       FROM pipeline_events WHERE entry_id = ? AND workspace_id = ? ORDER BY created_at ASC, id ASC LIMIT ?`
    )
    .all(entryId, workspaceId, limit) as Array<{
    id: number;
    entry_id: string | null;
    candidate_label: string | null;
    job_title: string | null;
    archetype: string | null;
    kind: string;
    from_stage: string | null;
    to_stage: string | null;
    detail: string | null;
    created_at: string;
    actor: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    entryId: r.entry_id,
    candidateLabel: r.candidate_label,
    jobTitle: r.job_title,
    archetype: r.archetype,
    kind: r.kind,
    fromStage: r.from_stage,
    toStage: r.to_stage,
    detail: r.detail,
    createdAt: r.created_at,
    actor: r.actor,
  }));
}

/** Events strictly newer than `sinceId`, OLDEST-FIRST (idea-85f043ea). The
 *  AUTOINCREMENT primary key is the cursor — monotonic, gap-tolerant, immune to
 *  same-millisecond created_at ties. Oldest-first with a bounded LIMIT is the
 *  loss-free contract: when a burst outruns the limit, the caller still gets
 *  the OLDEST pending events and advances its cursor to the last id returned,
 *  catching up across polls — a newest-first LIMIT would silently drop the
 *  middle of the burst, which is exactly the bug this replaces. */
/** The board's activity feed: every event since `fromIso` (a time bound, so the
 *  feed is "this week" rather than "the newest N"), newest first, capped. Full
 *  labels — the caller is the operator-gated feed route, never the public one. */
export function listRecentPipelineEvents(fromIso: string, limit = 500, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEvent[] {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT id, entry_id, candidate_label, job_title, archetype, kind, from_stage, to_stage, detail, created_at, actor
       FROM pipeline_events WHERE workspace_id = ? AND created_at >= ? ORDER BY id DESC LIMIT ?`
    )
    .all(workspaceId, fromIso, limit) as Array<{
    id: number;
    entry_id: string | null;
    candidate_label: string | null;
    job_title: string | null;
    archetype: string | null;
    kind: string;
    from_stage: string | null;
    to_stage: string | null;
    detail: string | null;
    created_at: string;
    actor: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    entryId: r.entry_id,
    candidateLabel: r.candidate_label,
    jobTitle: r.job_title,
    archetype: r.archetype,
    kind: r.kind,
    fromStage: r.from_stage,
    toStage: r.to_stage,
    detail: r.detail,
    createdAt: r.created_at,
    actor: r.actor,
  }));
}

export function listPipelineEventsSince(sinceId: number, limit = 200, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEvent[] {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT id, entry_id, candidate_label, job_title, archetype, kind, from_stage, to_stage, detail, created_at, actor
       FROM pipeline_events WHERE id > ? AND workspace_id = ? ORDER BY id ASC LIMIT ?`
    )
    .all(sinceId, workspaceId, limit) as Array<{
    id: number;
    entry_id: string | null;
    candidate_label: string | null;
    job_title: string | null;
    archetype: string | null;
    kind: string;
    from_stage: string | null;
    to_stage: string | null;
    detail: string | null;
    created_at: string;
    actor: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    entryId: r.entry_id,
    candidateLabel: r.candidate_label,
    jobTitle: r.job_title,
    archetype: r.archetype,
    kind: r.kind,
    fromStage: r.from_stage,
    toStage: r.to_stage,
    detail: r.detail,
    createdAt: r.created_at,
    actor: r.actor,
  }));
}

// Total recorded events — lets the decision-log endpoint compute `hasMore`
// without over-fetching, so the UI can page through the full audit trail.
export function countPipelineEvents(kinds?: readonly string[], workspaceId: string = DEFAULT_WORKSPACE_ID): number {
  const db = ensureDb();
  const filter = eventKindClause(kinds);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM pipeline_events WHERE workspace_id = ?${filter.sql}`).get(workspaceId, ...filter.params) as {
    n: number;
  };
  return row.n;
}

type PipelineRow = {
  id: string;
  candidate_id: string | null;
  candidate_label: string;
  archetype: string | null;
  role_family: string | null;
  job_id: string | null;
  job_title: string | null;
  stage: string;
  match_score: number | null;
  status: string;
  approval_kind: string | null;
  approval_detail: string | null;
  created_at: string | null;
  stage_changed_at: string | null;
  intake_degraded: number | null;
  intake_degraded_reason: string | null;
  contact: string | null;
  locale?: string | null;
  github_json?: string | null;
  github_handle?: string | null;
  source_channel?: string | null;
  source_campaign?: string | null;
  source_variant?: string | null;
  // ONE THREAD — the assignment / submission this entry came out of (see PipelineEntry).
  dev_case_id?: string | null;
  dev_submission_id?: string | null;
  // Persistent recruiter note (drawer autosave); absent on SELECTs that omit it.
  notes?: string | null;
  // Lead enrichment hand-off columns. Deliberately NOT mapped onto PipelineEntry:
  // that type IS the /api/pipeline client view contract, and a capability token
  // must never ride a list payload into the browser. Read via findEntryByLeadToken.
  lead_token?: string | null;
  lead_passed_ko_json?: string | null;
  // Recorded unmet-checklist gaps for this entry's profile — read through
  // findEntryByLeadToken (candidate follow-up) and entryProfileGaps (server-side),
  // not mapped onto the PipelineEntry client view.
  profile_gaps_json?: string | null;
  // GDPR consent lifecycle (consent.ts). The 4 dated fields map onto PipelineEntry;
  // erasure_token and optout_token do NOT (capability tokens, internal-only, like
  // lead_token) — they leave this process only inside a link in the candidate's own mail.
  consent_given_at?: string | null;
  consent_expires_at?: string | null;
  consent_source?: string | null;
  anonymized_at?: string | null;
  erasure_token?: string | null;
  optout_token?: string | null;
  // Present on every row (all reads are SELECT *); mapped onto PipelineEntry so a
  // caller holding an entry never has to be told its tenant separately.
  workspace_id?: string | null;
  // ADR-0012 — slate columns. Optional here for the same reason as the others:
  // the explicit-column SELECTs in this file don't all name them yet, and an
  // absent column must read as the row's default rather than as undefined.
  population?: string | null;
  rubric_version?: number | null;
};

function rowToEntry(r: PipelineRow): PipelineEntry {
  return {
    id: r.id,
    candidateId: r.candidate_id,
    candidateLabel: r.candidate_label,
    archetype: r.archetype,
    roleFamily: r.role_family,
    jobId: r.job_id,
    jobTitle: r.job_title,
    stage: r.stage,
    matchScore: r.match_score,
    status: r.status,
    // DB column is free-form TEXT (also written by the Python seed); narrow to the
    // documented union at the read boundary.
    approvalKind: r.approval_kind as ApprovalKind | null,
    approvalDetail: r.approval_detail,
    createdAt: r.created_at,
    stageChangedAt: r.stage_changed_at,
    // Stored as 0/1 (and absent on a SELECT that omits the column) — coerce to bool.
    intakeDegraded: r.intake_degraded === 1,
    intakeDegradedReason: r.intake_degraded_reason ?? null,
    contact: r.contact ?? null,
    locale: r.locale ?? null,
    githubEvidence: parseGithubEvidence(r.github_json, r.id),
    githubHandle: r.github_handle ?? null,
    sourceChannel: r.source_channel ?? null,
    sourceCampaign: r.source_campaign ?? null,
    sourceVariant: r.source_variant ?? null,
    devCaseId: r.dev_case_id ?? null,
    devSubmissionId: r.dev_submission_id ?? null,
    notes: r.notes ?? null,
    consentGivenAt: r.consent_given_at ?? null,
    consentExpiresAt: r.consent_expires_at ?? null,
    consentSource: r.consent_source ?? null,
    anonymizedAt: r.anonymized_at ?? null,
    // CONTRACT: every query that feeds rowToEntry must SELECT workspace_id. Most
    // are `SELECT *` and get it free; the two explicit column lists in this file
    // (listPipeline, listReconsiderQueue) name it deliberately. Omitting it does
    // not fail — it silently reports the DEFAULT team for a row that belongs to
    // another, which is worse than the missing field this replaced, because the
    // value now looks authoritative. devcase-source-promote-tenancy.test.ts
    // catches it behaviourally; a source-level check would not.
    workspaceId: r.workspace_id ?? DEFAULT_WORKSPACE_ID,
    // ADR-0012 — narrowed at the read boundary (the column is free-form TEXT and
    // is also written by the Python seed), same discipline as approval_kind.
    population: coerceSlatePopulation(r.population),
    rubricVersion: typeof r.rubric_version === "number" ? r.rubric_version : null,
  };
}

// GH2 — revive the per-entry GitHub evidence at the read boundary. Re-coerced
// on every read (same validator the POST boundary uses) so a corrupt or
// legacy-shaped column degrades to null, never an unbounded blob on the board
// payload. NULL column (the overwhelmingly common case) costs nothing.
function parseGithubEvidence(githubJson: string | null | undefined, entryId: string): GithubEvidenceSummary | null {
  if (!githubJson) return null;
  try {
    return coerceGithubEvidenceSummary(JSON.parse(githubJson));
  } catch (error) {
    console.error(`[db] corrupt github_json on pipeline entry "${entryId}"`, error);
    return null;
  }
}

// SQL list literal of the terminal statuses, e.g. ('rejected', 'declined'),
// derived from the taxonomy const so the active-pipeline filters can't drift from
// it. The values are trusted compile-time literals (never user input), so inlining
// them into the statement is injection-safe.
const TERMINAL_STATUS_SQL_LIST = `(${TERMINAL_ENTRY_STATUSES.map((s) => `'${s}'`).join(", ")})`;

// ---- Coded event details --------------------------------------------------------
//
// The record-vs-screen split automation-run.ts already runs for its own events: the
// STORE writes a machine token, the SCREEN resolves it in the reader's language. Six
// of this file's `recordEvent` calls used to store an English SENTENCE as the detail
// ("Role closed — candidate withdrawn from the pipeline."), which the activity feed
// then painted verbatim — so a Czech or German recruiter read the localized verb
// followed by an English explanation of it.
//
// The vocabulary is a literal array + derived union + a Record-typed rendering pin,
// the closed-vocabulary idiom this repo uses for tabs.ts and EVENT_KINDS: a code with
// no catalog entry in all four locales fails pipeline-event-reasons.test.ts.
//
// LEGACY ROWS STILL RENDER. useEventVerb only takes the coded branch when the detail
// matches `reason:<letters>`; every row written before this change is English prose or
// a machine handle and falls through to the existing rendering untouched. Nothing is
// migrated, and nothing needs to be.
export const PIPELINE_REASON_CODES = [
  // closeEntriesByJobId / reopenEntriesByJobId — the JOB2 role-lifecycle pair.
  "roleClosedWithdrawn",
  "roleReopenedRestored",
  // reinstatePipelineEntry — a human overruling the machine's auto-reject.
  "autoRejectionReversed",
  // mergeReapplication — a degraded intake resolved by hand.
  "intakeCapturedManually",
  // setEntryGithubEvidence — the drawer's on-demand deep dive.
  "githubDeepDiveFromDrawer",
  // setPipelineEntryStage — a recruiter dragging a card, as opposed to the
  // automation pass's `auto_advanced`.
  "manualStageMove",
  // createPipelineEntry — the plain, non-degraded add. The degraded branch beside it
  // keeps its free-text reason: that one is a real diagnostic, not a fixed sentence.
  "addedToPipeline",
  // restoreCommandRejection (api/pipeline/command/reverse.ts) — a command-bar wave undone.
  "commandWaveReversed",
  // createPipelineEntry — a named human door re-added a rejected/declined candidate
  // and so reopened them (the `reopen` option; machine doors cannot).
  "readdedByRecruiter",
] as const;
export type PipelineReasonCode = (typeof PIPELINE_REASON_CODES)[number];

/** Wire prefix for a coded event detail. Duplicated from automation-run.ts rather
 *  than imported, for the reason stated there: the renderer that parses it
 *  (pipelineEventCatalog.ts `useEventVerb`) is a client component and cannot import
 *  a module that opens SQLite, so the prefix lives at each end and is pinned from
 *  both sides by a test. */
export const PIPELINE_REASON_PREFIX = "reason:";
/** The detail string to STORE for a coded reason. */
export function pipelineReasonDetail(code: PipelineReasonCode): string {
  return `${PIPELINE_REASON_PREFIX}${code}`;
}

// Calibration of the ACTING score (REC-02). The analytics reliability curve used
// to measure ONLY `analyses.score × recruiter disposition` — a pair nothing in
// the pipeline flow ever writes (live n=0 with a full pipeline on disk) — while
// the score that actually gates candidates (`pipeline_entries.match_score`: the
// screen-wave threshold, advance-top-N, the policy pass) was never calibrated.
// This produces (prediction, outcome) pairs from the pipeline itself:
//
//   prediction — the entry's stored match_score (the number the screen gate
//     thresholds; see the canonical producer map in app/_lib/match-score.ts).
//   outcome 1  — the entry stands or ever stood (per the ledger) past the screen
//     gate, whatever happened later: a candidate rejected AT interview
//     or declining an offer still validated "this score advances past screening".
//   outcome 0  — closed out as `rejected` while still at Accepted/Screened
//     (recruiter or auto-reject — the adverse decision the score fed).
//   excluded   — still pending at Accepted/Screened, and the non-merit terminal
//     statuses there (declined/role_closed/rematched): not a screen verdict.
//     Unscored entries never enter (no fabricated 0 — the REC-03 policy).
//
// Tenant scope (P1): the calibration curve is a per-team reliability metric.
// `at` carries the entry's created_at so the calibration engine can bucket pairs
// into drift cohorts (Direction 1). `entryId`/`label`/`live` ride the band-drill
// producer (Direction 2) so a mis-calibrated bin can be opened to the exact
// candidates behind it — never on the aggregate pair (it would bloat every curve).
export type PipelineCalibrationPair = { score: number; outcome: 0 | 1; roleFamily: string | null; at: string };

export type CalibrationBandCandidate = {
  entryId: string;
  label: string;
  score: number;
  outcome: 0 | 1;
  roleFamily: string | null;
  // Openable in the board when the entry is still active; a rejected (outcome 0)
  // entry is terminal, so it's listed but not linked (records outlive the board).
  live: boolean;
};

/** "Advanced" for calibration = at or past the evaluation gate. Derived per axis
 *  rather than a frozen name set, so a renamed or split interview column still
 *  counts the same candidates. */
const calibrationAdvancedStages = (axis: readonly StageDef[]) =>
  new Set(axis.slice(screeningGateIndex(axis)).map((s) => s.id));

// UAT KAT-L1-003 (recurrence 2) — the HIRE label. Kateřina's question is „did the
// 90 %-match candidates actually get HIRED, or just get an interview?", and with
// only `calibrationAdvancedStages` in existence Interview, Offer and Hired were
// one indistinguishable success. This is the second positive label, and it needs
// nothing the pipeline does not already record: a stage carrying the TERMINAL
// role. Role-derived, never the literal "Hired" (G8) — rename the column and the
// same people still count.
const calibrationHiredStages = (axis: readonly StageDef[]) => new Set(stagesWithRole("terminal", axis));

export function pipelineCalibrationPairs(
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  // CALIBRATION HOLDOUT (UAT KAT-L1-001). When present, restrict the pairs to this
  // set of entry ids — the calibration CLEAN ARM. The screening wave spares a small
  // random sample of would-be auto-rejects; their eventual advance/reject is a HUMAN
  // decision, not one the score mechanically produced, so a curve over just these
  // entries breaks the label leakage that makes the default (all-pairs) curve
  // circular. The inclusion rule is IDENTICAL to the contaminated curve's — the only
  // difference is which entries are eligible — so the two are directly comparable.
  //
  // `outcome` (UAT KAT-L1-003) picks WHICH question the pairs answer:
  //   "advance" (default, unchanged) — 1 = past the screen gate, 0 = rejected there.
  //   "hired"   — 1 = reached the terminal stage; 0 = rejected ANYWHERE without
  //     getting there (a reject at interview is a "not hired" the screen gate axis
  //     scores as a success). Still in the process = excluded, because the outcome
  //     genuinely is not known yet: they may still be hired. The non-merit terminal
  //     statuses stay excluded on BOTH axes for the same reason as before — a
  //     candidate who declined the offer or whose role closed is not evidence the
  //     score was wrong about them.
  opts?: { onlyEntryIds?: ReadonlySet<string>; outcome?: CalibrationOutcomeAxis }
): PipelineCalibrationPair[] {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT id, match_score AS score, stage, status, role_family, created_at FROM pipeline_entries
       WHERE match_score IS NOT NULL AND workspace_id = ?`
    )
    .all(workspaceId) as { id: string; score: number; stage: string; status: string; role_family: string | null; created_at: string }[];
  const only = opts?.onlyEntryIds;
  const stages = getPipelineAxis(workspaceId).stages;
  // One positive-label set per axis; everything else about the loop is identical,
  // so the two axes are computed by the same rule and stay directly comparable.
  const positive = opts?.outcome === "hired" ? calibrationHiredStages(stages) : calibrationAdvancedStages(stages);
  // Hire axis: current position only (an undone hire is not a hire).
  const reached = reachedPositiveStages(workspaceId, opts?.outcome === "hired" ? NO_STAGES : positive);
  const pairs: PipelineCalibrationPair[] = [];
  for (const r of rows) {
    if (!Number.isFinite(r.score)) continue; // bad migration/manual edit — never NaN into the math
    if (only && !only.has(r.id)) continue; // clean-arm filter (holdout source only)
    const outcome = calibrationOutcome({ status: r.status, currentStage: r.stage, reachedStages: reached.get(r.id) ?? NO_STAGES }, positive);
    if (outcome !== null) pairs.push({ score: r.score, outcome, roleFamily: r.role_family, at: r.created_at });
  }
  return pairs;
}

// The ONE calibration label rule (curve + band drill), pure. Kept in this file, not a
// leaf module: a new module is +1 on every task-hub route's import-graph budget.
export function calibrationOutcome(
  row: { status: string; currentStage: string; reachedStages: ReadonlySet<string> },
  positive: ReadonlySet<string>
): 0 | 1 | null {
  if (positive.has(row.currentStage)) return 1;
  for (const s of row.reachedStages) if (positive.has(s)) return 1;
  return row.status === "rejected" ? 0 : null;
}

const NO_STAGES: ReadonlySet<string> = new Set();

// Furthest stage reached: the positive columns each entry ever stood on, per the
// ledger. A board edit (`stage_migrated`) is not evidence the score advanced anyone.
function reachedPositiveStages(ws: string, positive: ReadonlySet<string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const ids = [...positive];
  if (ids.length === 0) return out;
  const rows = ensureDb()
    .prepare(`SELECT DISTINCT entry_id e, to_stage s FROM pipeline_events WHERE workspace_id = ? AND kind != 'stage_migrated' AND to_stage IN (${ids.map(() => "?")})`)
    .all(ws, ...ids) as { e: string; s: string }[];
  for (const r of rows) out.set(r.e, (out.get(r.e) ?? new Set<string>()).add(r.s));
  return out;
}

// Direction 2 — the candidates behind ONE calibration score band, workspace-scoped.
// Applies the SAME inclusion rule as pipelineCalibrationPairs ON ITS `advance`
// AXIS (advanced past the screen gate = 1, rejected there = 0;
// pending/unscored/non-merit-terminal excluded) so a bin's drilldown can never
// show a candidate the curve didn't count. Score band is [loPct, hiPct); the top
// bin includes 100 (inclusiveHi).
//
// UAT KAT-L1-003 — the drilldown is advance-axis ONLY, so the panel offers it only
// on that axis rather than listing advance outcomes under a hire curve.
export function pipelineCalibrationBandCandidates(
  loPct: number,
  hiPct: number,
  inclusiveHi: boolean,
  roleFamily: string | null,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): CalibrationBandCandidate[] {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT id, candidate_label, match_score AS score, stage, status, role_family FROM pipeline_entries
       WHERE match_score IS NOT NULL AND workspace_id = ?
         AND match_score >= ? AND (match_score < ? ${inclusiveHi ? "OR match_score = ?" : ""})
       ORDER BY match_score DESC, candidate_label ASC`
    )
    .all(...(inclusiveHi ? [workspaceId, loPct, hiPct, hiPct] : [workspaceId, loPct, hiPct])) as {
    id: string;
    candidate_label: string;
    score: number;
    stage: string;
    status: string;
    role_family: string | null;
  }[];
  const advanced = calibrationAdvancedStages(getPipelineAxis(workspaceId).stages);
  const reached = reachedPositiveStages(workspaceId, advanced);
  const out: CalibrationBandCandidate[] = [];
  for (const r of rows) {
    if (!Number.isFinite(r.score)) continue;
    if (roleFamily && r.role_family !== roleFamily) continue;
    const outcome = calibrationOutcome({ status: r.status, currentStage: r.stage, reachedStages: reached.get(r.id) ?? NO_STAGES }, advanced);
    if (outcome === null) continue;
    out.push({
      entryId: r.id,
      label: r.candidate_label,
      score: r.score,
      outcome,
      roleFamily: r.role_family,
      live: !isTerminalEntryStatus(r.status),
    });
  }
  return out;
}

/** How many active board rows `listPipeline` will hydrate.
 *
 *  Insights already caps its cohort at 20_000 with `truncated`; the automation
 *  pass caps at {@link AUTOMATION_PASS_ENTRY_CAP}. The board SELECT had no LIMIT
 *  and ran `rowToEntry` (github JSON, notes, source attribution) for every
 *  active row on every tab focus. 2000 matches the documented per-tick render
 *  budget and the automation ceiling. `rowCap` on {@link listPipelinePage} is
 *  tests only — a caller cannot raise this. */
export const PIPELINE_BOARD_CAP = 2000;

export type PipelineBoardPage = { entries: PipelineEntry[]; truncated: boolean };

function boardCap(override?: number): number {
  return Number.isInteger(override) && (override as number) > 0
    ? Math.min(override as number, PIPELINE_BOARD_CAP)
    : PIPELINE_BOARD_CAP;
}

export function listPipelinePage(
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  opts?: { rowCap?: number }
): PipelineBoardPage {
  const db = ensureDb();
  const cap = boardCap(opts?.rowCap);
  const rows = db
    .prepare(
      // Exclude BOTH terminal states (recruiter `rejected` and candidate
      // `declined`) from the active pipeline view — this used to be a bare
      // `status != 'rejected'`, which leaked declined entries back into the board.
      // github_json / github_handle ride the board payload so the drawer can
      // render attached evidence and offer the on-demand deep-dive for an
      // inbound applicant who shared a handle at apply (both bounded at the
      // rowToEntry read boundary). notes rides it too — the drawer's persistent
      // scratchpad hydrates from the entry it was opened with. source_channel /
      // source_campaign / source_variant ride it so the drawer's origin line renders
      // the channel AND its campaign/creative attribution (variant-reaches-the-drawer)
      // straight from the board-opened entry — the [id] GET already carried them via
      // SELECT *, so this closes the gap for the primary (board) open path.
      // dev_case_id / dev_submission_id ride it for the same reason: the case-grounded
      // interview brief and the eval kit are resolved FROM the board-opened entry
      // (devcase-identity.ts), and an omitted column reads as "not from an assignment".
      // LIMIT cap+1 is the listJobsPage / analytics cohort shape: the extra row is
      // how `truncated` is known without a COUNT round-trip.
      `SELECT id, candidate_id, candidate_label, archetype, role_family, job_id, job_title,
              stage, match_score, status, approval_kind, approval_detail, created_at, stage_changed_at,
              intake_degraded, intake_degraded_reason, github_json, github_handle, notes,
              source_channel, source_campaign, source_variant, dev_case_id, dev_submission_id, workspace_id,
              population, rubric_version
       FROM pipeline_entries WHERE status NOT IN ${TERMINAL_STATUS_SQL_LIST} AND workspace_id = ?
       ORDER BY job_title, match_score DESC
       LIMIT ?`
    )
    .all(workspaceId, cap + 1) as PipelineRow[];
  const truncated = rows.length > cap;
  const kept = truncated ? rows.slice(0, cap) : rows;
  return { entries: kept.map(rowToEntry), truncated };
}

/** Active board rows for this workspace, capped at {@link PIPELINE_BOARD_CAP}.
 *  Callers that need the honesty flag use {@link listPipelinePage}. */
export function listPipeline(workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEntry[] {
  return listPipelinePage(workspaceId).entries;
}

/** The active placements of ONE candidate, newest-scoring first, CAPPED.
 *
 *  Exists because the caller that wants this (the command palette's profile preview)
 *  was doing `listPipeline(ws).filter(e => e.candidateId === id).slice(0, 3)`: the
 *  whole board hydrated through `rowToEntry` — every entry's github JSON, notes and
 *  source attribution — to keep at most three rows, on a pane that opens on a
 *  keystroke. This asks SQLite the question instead, and the LIMIT is in the query
 *  rather than in the caller's `.slice`.
 *
 *  Projection, not entries: a preview needs a job title and a stage id, so this
 *  returns exactly those two columns rather than a PipelineEntry the caller would
 *  throw most of away. Same TERMINAL_STATUS exclusion as `listPipeline`, so "active"
 *  means the same thing on both reads. */
export function listCandidatePlacements(
  candidateId: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  limit = 3
): Array<{ jobTitle: string | null; stage: string }> {
  const db = ensureDb();
  return db
    .prepare(
      `SELECT job_title, stage
         FROM pipeline_entries
        WHERE candidate_id = ? AND status NOT IN ${TERMINAL_STATUS_SQL_LIST} AND workspace_id = ?
        ORDER BY match_score DESC, job_title
        LIMIT ?`
    )
    .all(candidateId, workspaceId, Math.max(0, Math.min(limit, 50)))
    .map((r) => {
      const row = r as { job_title: string | null; stage: string };
      return { jobTitle: row.job_title, stage: row.stage };
    });
}

/** JOB2 — when a recruiter closes a role, withdraw its still-IN-FLIGHT candidates so a
 *  filled role stops being chased and stops inflating the active funnel. Marks every
 *  `active`, non-Hired entry for the job `role_closed` (a DISTINCT terminal status — they
 *  cleared the bar but lost the role to timing, NOT a merit reject, so reject-rate stays
 *  honest and they resurface as rediscovery silver medalists), records a `role_closed`
 *  event per entry for the timeline, and returns how many were withdrawn. The Hired entry
 *  (the candidate the role was filled with) keeps status 'active' and is left untouched.
 *  Atomic: the select + per-row update + event all run in one synchronous IMMEDIATE
 *  transaction — the write lock is taken at BEGIN, so the rows the SELECT reads are
 *  the rows the loop writes (see the note inside the loop for why the UPDATE still
 *  re-asserts what it read). */
export function closeEntriesByJobId(jobId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): number {
  const db = ensureDb();
  const now = new Date().toISOString();
  // The placed candidate's column resolved by ROLE on THIS workspace's board (the
  // rematchSourceEntry idiom), never the literal 'Hired': on a board whose terminal
  // column carries another id, a name comparison spares nobody and the close
  // withdraws the very candidate the role was FILLED with — flipping a real hire to
  // `role_closed`. Bound as a parameter, resolved before the transaction opens.
  const hiredStage = stageWithRole("terminal", getPipelineAxis(workspaceId).stages) ?? PIPELINE_STAGES[PIPELINE_STAGES.length - 1];
  const tx = db.transaction((): number => {
    const rows = db
      .prepare(
        `SELECT id, candidate_label, job_title, archetype, stage
           FROM pipeline_entries WHERE job_id = ? AND status = 'active' AND stage != ? AND workspace_id = ?`
      )
      .all(jobId, hiredStage, workspaceId) as { id: string; candidate_label: string; job_title: string | null; archetype: string; stage: string }[];
    let withdrawn = 0;
    for (const r of rows) {
      // The UPDATE re-asserts BOTH predicates the SELECT filtered on — `status='active'`
      // AND `stage != <terminal>`. The transaction is IMMEDIATE (below), so on the
      // main handle nothing can move between the SELECT and this write; the re-assert
      // is the second layer, and it is what makes a lost race a silent no-op rather
      // than a wrong row — it also holds if a caller ever nests this inside an outer
      // transaction, where better-sqlite3 turns the inner call into a SAVEPOINT and
      // the `.immediate()` mode is ignored.
      //
      // Why IMMEDIATE and not just the guard: this function shipped DEFERRED, and a
      // DEFERRED read→write does NOT degrade to a no-op when another connection commits
      // between the SELECT and the UPDATE — SQLite refuses the lock upgrade with
      // SQLITE_BUSY_SNAPSHOT, which busy_timeout never retries, so the whole close
      // rolled back and the route answered withdrawalFailed. Several isolated stores
      // (offers, schedule, scheduler, sim, decision records) write pipeline_entries on
      // their own connections, so that was a live path, not a theory. With the lock
      // held from BEGIN the other writer waits its busy_timeout instead, and the count
      // this returns is exact. pipeline-close-guard.test.ts runs both shapes.
      //
      // The status half is the same guard reopenEntriesByJobId carries: without it a
      // human merit reject landing on another connection mid-window was overwritten back
      // to `role_closed` and given a withdrawal event it never earned.
      //
      // The STAGE half closes the other, worse half of the very incident this function's
      // CAS work was opened for. A hire is a STAGE move, not a status move — the placed
      // candidate keeps `status='active'` and moves into the terminal column. So a
      // recruiter dropping someone onto Hired between the SELECT and this row's write
      // satisfied `status='active'` and got withdrawn from the role they were hired
      // into: exactly the outcome resolving `hiredStage` by ROLE (above) exists to
      // prevent, undone one line later by a WHERE that re-checked only one of the two
      // things it had just read. Re-asserting the stage makes that flip a no-op.
      const res = db
        .prepare(
          `UPDATE pipeline_entries SET status='role_closed', approval_kind=NULL, updated_at=?
            WHERE id=? AND status='active' AND stage != ? AND workspace_id=?`
        )
        .run(now, r.id, hiredStage, workspaceId);
      if (res.changes === 0) continue; // lost the flip to a concurrent writer
      recordEvent(db, {
        entryId: r.id,
        candidateLabel: r.candidate_label,
        jobTitle: r.job_title,
        archetype: r.archetype,
        kind: "role_closed",
        fromStage: r.stage,
        toStage: r.stage,
        detail: pipelineReasonDetail("roleClosedWithdrawn"),
      });
      withdrawn += 1;
    }
    return withdrawn;
  });
  return tx.immediate();
}

/** Explicit inverse of closeEntriesByJobId (JOB2) — the reopen transition for a
 *  CLOSED role. Restores every entry THIS role's close withdrew (status
 *  `role_closed` → `active`) and records a `role_reopened` event per entry, ALL in
 *  one synchronous transaction. Returns how many were restored.
 *
 *  Why it's a first-class transition and not a side effect of re-sourcing
 *  (job-postings-lifecycle #1): reopen used to be "publish again and let sourcing
 *  incidentally un-terminal whatever the matcher re-selects". That left the
 *  pipeline half-resurrected — candidates the matcher no longer returned (or ALL of
 *  them when sourcing errored/matched nobody) stayed stranded in `role_closed` with
 *  a lying timeline, and there was NO audit event. Doing the restore here, up front
 *  and independent of sourcing, makes the reopen deterministic and complete.
 *
 *  Scoping is the safety property: `role_closed` is a DISTINCT terminal status
 *  written ONLY by closeEntriesByJobId, so `status='role_closed'` selects exactly
 *  the entries this close withdrew and NOTHING else — a candidate a recruiter
 *  `rejected`/`declined`/`rematched` on merit BEFORE the close carries a different
 *  terminal status and is deliberately left closed (a reopen must never un-do a
 *  human's merit reject). The close never touched `stage` (only `status`), so
 *  restoring `status` alone returns each candidate to their exact pre-close stage.
 *  The `AND status='role_closed'` guard on the UPDATE makes a lost race to a
 *  concurrent writer a no-op (no double-restore, no spurious event). The transaction
 *  is IMMEDIATE for the same reason close's is: DEFERRED, a concurrent commit on
 *  another connection between the SELECT and the first UPDATE is a
 *  SQLITE_BUSY_SNAPSHOT abort of the whole reopen — and publish had already flipped
 *  the role live, so the entries stayed stranded in `role_closed` on a live role.
 *  Holding the write lock from BEGIN turns that abort into a wait. */
export function reopenEntriesByJobId(jobId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): number {
  const db = ensureDb();
  const now = new Date().toISOString();
  const tx = db.transaction((): number => {
    const rows = db
      .prepare(
        `SELECT id, candidate_label, job_title, archetype, stage
           FROM pipeline_entries WHERE job_id = ? AND status = 'role_closed' AND workspace_id = ?`
      )
      .all(jobId, workspaceId) as { id: string; candidate_label: string; job_title: string | null; archetype: string; stage: string }[];
    let restored = 0;
    for (const r of rows) {
      const res = db
        .prepare(`UPDATE pipeline_entries SET status='active', updated_at=? WHERE id=? AND status='role_closed' AND workspace_id=?`)
        .run(now, r.id, workspaceId);
      if (res.changes === 0) continue; // lost the flip to a concurrent writer
      recordEvent(db, {
        entryId: r.id,
        candidateLabel: r.candidate_label,
        jobTitle: r.job_title,
        archetype: r.archetype,
        kind: "role_reopened",
        fromStage: r.stage,
        toStage: r.stage,
        detail: pipelineReasonDetail("roleReopenedRestored"),
      });
      restored += 1;
    }
    return restored;
  });
  return tx.immediate();
}

// Prior pipeline outcomes per candidate — used by talent rediscovery to spot
// "silver medalists" (rejected/closed elsewhere) who fit a different role.
export type CandidateOutcome = { jobId: string | null; jobTitle: string | null; stage: string; status: string };

export function candidateOutcomes(workspaceId: string = DEFAULT_WORKSPACE_ID): Map<string, CandidateOutcome[]> {
  const rows = ensureDb()
    .prepare(`SELECT candidate_id, job_id, job_title, stage, status FROM pipeline_entries WHERE candidate_id IS NOT NULL AND workspace_id = ?`)
    .all(workspaceId) as { candidate_id: string; job_id: string | null; job_title: string | null; stage: string; status: string }[];
  const m = new Map<string, CandidateOutcome[]>();
  for (const r of rows) {
    const arr = m.get(r.candidate_id) ?? [];
    arr.push({ jobId: r.job_id, jobTitle: r.job_title, stage: r.stage, status: r.status });
    m.set(r.candidate_id, arr);
  }
  return m;
}

/** The candidate's TERMINAL pipeline entries in OTHER roles — the qualifying priors
 *  a manual rediscovery reach-out links to the freshly-minted target entry (the
 *  `rematched` re-engagement case). Only merit/timing terminals qualify:
 *  rejected (company passed), declined (candidate passed), role_closed (role filled
 *  out from under them) — exactly the silver-medalist statuses pickPrior surfaces.
 *  DELIBERATELY excludes any ACTIVE entry (a Hired candidate stays status='active',
 *  so it's excluded here too) — a re-engagement must never close a live application —
 *  and 'rematched' (already redirected; re-linking would just accrete duplicate
 *  links). SCOPED to workspaceId (direction 1): priors are read in the same tenant
 *  the reach-out runs in. Returns id + jobId so the caller can drive rematchSourceEntry. */
export function terminalPriorEntriesForCandidate(
  candidateId: string,
  excludeJobId: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): { id: string; jobId: string | null }[] {
  const key = (candidateId ?? "").trim();
  if (!key) return [];
  const rows = ensureDb()
    .prepare(
      `SELECT id, job_id FROM pipeline_entries
        WHERE candidate_id = ? AND workspace_id = ? AND (job_id IS NULL OR job_id != ?)
          AND status IN ('rejected', 'declined', 'role_closed')`
    )
    .all(key, workspaceId, excludeJobId) as { id: string; job_id: string | null }[];
  return rows.map((r) => ({ id: r.id, jobId: r.job_id }));
}

/** Which of these entries carry an event of `kind` (W8-5 — e.g. the durable
 *  outreach_sent markers backing the sourcing ranking's persisted state).
 *  Chunked IN query under the SQLite variable limit. */
export function entryIdsWithEvent(entryIds: string[], kind: string, workspaceId: string = DEFAULT_WORKSPACE_ID): Set<string> {
  const out = new Set<string>();
  if (entryIds.length === 0) return out;
  const db = ensureDb();
  for (const ids of chunk(entryIds, SQL_IN_CHUNK)) {
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT DISTINCT entry_id FROM pipeline_events WHERE kind = ? AND entry_id IN (${placeholders}) AND workspace_id = ?`)
      .all(kind, ...ids, workspaceId) as { entry_id: string }[];
    for (const r of rows) out.add(r.entry_id);
  }
  return out;
}

/** All pipeline entries filed under a job (PREP1 — the compare grid unions the
 *  voice-interviewed cohort with human-scorecard-only entries from here). */
export function listEntriesForJob(jobId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEntry[] {
  const db = ensureDb();
  const rows = db
    .prepare(`SELECT * FROM pipeline_entries WHERE job_id = ? AND workspace_id = ? ORDER BY created_at ASC, id ASC`)
    .all(jobId, workspaceId) as PipelineRow[];
  return rows.map(rowToEntry);
}

/** How many ACTIVE candidates a single role currently holds, in this workspace.
 *
 *  The AI screener's strictness scales with this number (automation.py's
 *  `screening_volume_tier`): a near-miss in a 4-candidate pipeline is held for a
 *  human, while a role with hundreds of applicants may be screened strictly. A
 *  single COUNT — the screen task runs per entry, so it must not pull rows.
 *
 *  ACTIVE, off the status taxonomy (TERMINAL_STATUS_SQL_LIST), for the same reason
 *  `countPipelineByStage` uses it: a role that rejected 300 people last quarter and
 *  holds 3 today is a SPARSE pipeline, and counting the closed-out rows would make
 *  the screener strict on a role nobody is standing in. */
export function countActiveEntriesForJob(jobId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): number {
  const db = ensureDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM pipeline_entries
        WHERE job_id = ? AND workspace_id = ? AND status NOT IN ${TERMINAL_STATUS_SQL_LIST}`
    )
    .get(jobId, workspaceId) as { n: number } | undefined;
  return row?.n ?? 0;
}

/** Per-job pipeline rollup: how many candidates a role holds, how many cleared
 *  screening, and how many were hired. One GROUP BY for every job, so the JD
 *  library can show each role's pipeline state without N queries or pulling the
 *  whole analytics payload (the same "one query for all rows" shape as
 *  listJobStatuses / listJobRoleMeta / countAnalysesByJd, which the JD list route
 *  already composes).
 *
 *  Keyed by `job_id`, not by title: the library joins on jdJobId(slug), and two
 *  roles can legitimately share a title. The analytics `byJob` table groups by
 *  TITLE because it reports on roles as the recruiter names them; this reports on
 *  a specific JD's linked job, which is a different question with a different key.
 *
 *  The "reached interview" threshold is hasAdvancedPastScreening, the single
 *  source analytics uses for byJob — so the two surfaces cannot drift apart and
 *  report different numbers for the same role. */
export function listJobPipelineStats(
  workspaceId: string = DEFAULT_WORKSPACE_ID
): Record<string, { total: number; reachedInterview: number; hired: number }> {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT job_id, stage, COUNT(*) AS n, SUM(${notAgentSql()}) AS human_n
         FROM pipeline_entries
        WHERE job_id IS NOT NULL AND workspace_id = ?
        GROUP BY job_id, stage`
    )
    .all(workspaceId) as { job_id: string; stage: string; n: number; human_n: number }[];
  const out: Record<string, { total: number; reachedInterview: number; hired: number }> = {};
  // THIS WORKSPACE's axis, exactly like analytics' byJob (which resolves it and
  // passes it to the same predicate). Called without the axis, hasAdvancedPastScreening
  // falls back to the shipped five names, so on a board with an added or replaced
  // column every occupant indexes to -1 and the JD library reports "0 reached
  // interview" for candidates analytics counts correctly — the drift this rollup's
  // "the two surfaces cannot disagree" contract exists to prevent. `hired` reads the
  // terminal ROLE for the same reason (G8), never the literal stage name.
  const axis = getPipelineAxis(workspaceId).stages;
  for (const r of rows) {
    const m = (out[r.job_id] ??= { total: 0, reachedInterview: 0, hired: 0 });
    m.total += r.n;
    if (hasAdvancedPastScreening(r.stage, axis)) m.reachedInterview += r.n;
    if (stageHasRole(r.stage, "terminal", axis)) m.hired += r.human_n; // an agent is never a hire; total/reachedInterview still count it
  }
  return out;
}

/** How many ACTIVE candidates sit on each stage, keyed by the stored stage value.
 *
 *  The question Settings → Hiring asks before letting a column be removed:
 *  "who is standing here?". Deliberately over the raw `stage` column rather than
 *  the resolved axis, so it also reports occupants of stages the axis no longer
 *  declares — those are exactly the people a migration has to account for, and a
 *  count that quietly omitted them would make an unsafe edit look safe.
 *
 *  Terminal rows are excluded to match `listPipeline`: the board does not show
 *  them, so removing their column strands nobody. Derived from the status taxonomy
 *  (TERMINAL_STATUS_SQL_LIST — all FOUR terminal states), not a hand-written
 *  ('rejected','declined') pair: that literal counted `role_closed` and `rematched`
 *  candidates as occupants of a column nobody is standing on, so removing a step a
 *  closed role left behind was refused with a "these steps still hold candidates"
 *  409 naming people the board does not draw. */
export function countPipelineByStage(workspaceId: string = DEFAULT_WORKSPACE_ID): Record<string, number> {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT stage, COUNT(*) AS n
         FROM pipeline_entries
        WHERE workspace_id = ? AND status NOT IN ${TERMINAL_STATUS_SQL_LIST}
        GROUP BY stage`
    )
    .all(workspaceId) as { stage: string; n: number }[];
  const out: Record<string, number> = {};
  for (const r of rows) out[r.stage] = r.n;
  return out;
}

/** One leg of a stage migration: everyone on `fromStage` moves to `toStage`. */
export type StageMigration = { fromStage: string; toStage: string };

/**
 * Move every ACTIVE candidate off the stages a board edit is removing, in ONE
 * transaction, writing an audit event per candidate.
 *
 * This is the write behind Settings → Hiring's "where do these people go?"
 * prompt. Three properties matter and are all enforced here rather than by the
 * caller:
 *
 *  - **Atomic.** All legs commit or none do. A half-applied migration would
 *    leave some candidates moved and others stranded, with no way to tell which
 *    from the board.
 *  - **Audited per candidate.** Every move writes a `stage_migrated` event
 *    carrying from/to, so a recruiter opening a candidate three weeks later finds
 *    "the board changed" rather than an unexplained jump. A bulk "the axis
 *    changed" note on nothing in particular would not answer that.
 *  - **Terminal rows untouched.** Closed-out entries are excluded, matching
 *    `listPipeline` and `countPipelineByStage`: they are not on the board, so
 *    removing their column strands nobody and moving them would rewrite closed
 *    history. All FOUR terminal statuses, off the taxonomy — the old
 *    ('rejected','declined') literal let a `role_closed` candidate be re-staged
 *    by a board edit, which both wrote a `stage_migrated` event onto a closed
 *    record and broke `reopenEntriesByJobId`'s guarantee that a reopen returns
 *    each candidate to their exact PRE-CLOSE stage (they came back demoted).
 *
 * Returns the number of entries actually moved. Legs whose `fromStage` holds
 * nobody are no-ops, so a caller may pass a mapping it computed optimistically.
 */
export function migratePipelineStages(
  migrations: readonly StageMigration[],
  toAxis: readonly StageDef[],
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  detail = "pipeline step removed"
): number {
  const db = ensureDb();
  // TERMINAL IS OUTCOME-BEARING. Every request-driven writer refuses the terminal
  // stage by ROLE (set_stage, accept, add, batch); this one used to be the door that
  // did not, and moved a removed column's people onto Hired with no offer. `toAxis`
  // is REQUIRED and is the axis the migration moves INTO (the destination exists on
  // the new axis, not the stored one), so a future caller cannot skip the check. It
  // runs over every leg BEFORE the first write: nothing moves, no event is written,
  // even when an earlier leg was valid.
  for (const leg of migrations) {
    if (stageHasRole(leg.toStage, "terminal", toAxis)) {
      throw new TerminalMigrationTargetError(leg.fromStage, leg.toStage);
    }
  }
  const affected = db.prepare(
    `SELECT id, candidate_label, job_title, archetype FROM pipeline_entries
      WHERE workspace_id = ? AND stage = ? AND status NOT IN ${TERMINAL_STATUS_SQL_LIST}`
  );
  // Parity with setPipelineEntryStage: a pending approval belonged to the stage the
  // candidate stood on, so it is cleared with the move, and updated_at is stamped.
  const move = db.prepare(
    `UPDATE pipeline_entries SET stage = ?, approval_kind = NULL, approval_detail = NULL, stage_changed_at = ?, updated_at = ?
      WHERE workspace_id = ? AND stage = ? AND status NOT IN ${TERMINAL_STATUS_SQL_LIST}`
  );
  // entry id -> the stage it finally stands on, consumed after the commit.
  const arrivals = new Map<string, string>();
  // IMMEDIATE so the read→compute→write below cannot interleave with a concurrent
  // stage change (the repo's actOnPipelineEntry convention).
  const run = db.transaction((legs: readonly StageMigration[]) => {
    const now = new Date().toISOString();
    let moved = 0;
    for (const leg of legs) {
      if (leg.fromStage === leg.toStage) continue;
      const rows = affected.all(workspaceId, leg.fromStage) as {
        id: string;
        candidate_label: string | null;
        job_title: string | null;
        archetype: string | null;
      }[];
      if (rows.length === 0) continue;
      move.run(leg.toStage, now, now, workspaceId, leg.fromStage);
      for (const row of rows) {
        arrivals.set(row.id, leg.toStage);
        recordEvent(db, {
          entryId: row.id,
          candidateLabel: row.candidate_label,
          jobTitle: row.job_title,
          archetype: row.archetype,
          kind: "stage_migrated",
          fromStage: leg.fromStage,
          toStage: leg.toStage,
          detail,
          createdAt: now,
          workspaceId,
        });
      }
      moved += rows.length;
    }
    return moved;
  });
  // IMMEDIATE: the read→compute→write above must not interleave with a concurrent
  // stage change (the repo's actOnPipelineEntry convention).
  const moved = run.immediate(migrations);
  // POST-COMMIT arrival hook, once per moved entry (the choke point setPipelineEntryStage
  // also feeds). scheduleStageEnteredHook defers its work with afterResponse, so for the
  // stage-migration route it runs AFTER the route has written the new axis. The hook is
  // idempotent per (entry, stage) and honours the contact gates, as for a batch move.
  for (const [entryId, stage] of arrivals) notifyStageEnteredHook({ entryId, stage, workspaceId, actorRef: null });
  return moved;
}

/** A migration leg named the terminal stage as its destination. Nothing was written. */
export class TerminalMigrationTargetError extends Error {
  constructor(
    readonly fromStage: string,
    readonly toStage: string
  ) {
    super(`stage migration refused: ${toStage} is the terminal stage (reached only by an accepted offer)`);
    this.name = "TerminalMigrationTargetError";
  }
}

// --- Human re-review of auto-rejections (idea-e43fa801) ----------------------
//
// The screening wave auto-rejects the bottom cohort and the rejection is
// terminal — no undo path, and the candidate already got a (queued) rejection
// email. A recruiter who spots a borderline case (just under the threshold, a
// comms failure, a stale skip) needs a safety valve to put them back. These two
// functions back the "Reconsider" queue + one-click reinstate.

/** How many candidates each board LANE has rejected (recruiter or auto), keyed by
 *  the lane key the board uses (`entryLaneKey`: job id, else job title). The board
 *  payload excludes rejected rows, so the Subway's first column asks this instead. */
export function countRejectedByLane(workspaceId: string = DEFAULT_WORKSPACE_ID): Record<string, number> {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT COALESCE(job_id, job_title, '?') AS lane, COUNT(*) AS n
         FROM pipeline_entries
        WHERE status = 'rejected' AND workspace_id = ?
        GROUP BY lane`
    )
    .all(workspaceId) as { lane: string; n: number }[];
  const out: Record<string, number> = {};
  for (const r of rows) out[r.lane] = r.n;
  return out;
}

export type RejectedItem = {
  entry: PipelineEntry;
  /** The column the candidate stood on when rejected (the rejection event's `to_stage`). */
  rejectedStage: string | null;
  rejectedAt: string | null;
  /** True when the AI screener rejected them, false for a recruiter's decision. */
  auto: boolean;
};

/** Every rejected candidate on one board lane, newest rejection first, with the
 *  column they were rejected at. Both event kinds count — a recruiter's `rejected`
 *  and the screener's `auto_rejected` — because the board's rejected shelf is the
 *  lane's whole history, not the reconsider queue. Latest event per entry wins. */
export function listRejectedForLane(lane: string, workspaceId: string = DEFAULT_WORKSPACE_ID, limit = 200): RejectedItem[] {
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT e.id, e.candidate_id, e.candidate_label, e.archetype, e.role_family, e.job_id, e.job_title,
              e.stage, e.match_score, e.status, e.approval_kind, e.approval_detail, e.created_at, e.stage_changed_at,
              e.intake_degraded, e.intake_degraded_reason, e.workspace_id,
              ev.to_stage AS rejected_stage, ev.created_at AS rejected_at, ev.kind AS rejected_kind
         FROM pipeline_entries e
         LEFT JOIN pipeline_events ev
           ON ev.id = (SELECT id FROM pipeline_events
                        WHERE entry_id = e.id AND kind IN ('rejected', 'auto_rejected')
                        ORDER BY created_at DESC, id DESC LIMIT 1)
        WHERE e.status = 'rejected' AND e.workspace_id = ? AND COALESCE(e.job_id, e.job_title, '?') = ?
        ORDER BY ev.created_at DESC, e.updated_at DESC
        LIMIT ?`
    )
    .all(workspaceId, lane, Math.min(Math.max(limit, 1), 500)) as (PipelineRow & {
    rejected_stage: string | null;
    rejected_at: string | null;
    rejected_kind: string | null;
  })[];
  return rows.map((r) => ({
    entry: rowToEntry(r),
    rejectedStage: r.rejected_stage ?? r.stage ?? null,
    rejectedAt: r.rejected_at ?? null,
    auto: r.rejected_kind === "auto_rejected",
  }));
}

export type ReconsiderItem = { entry: PipelineEntry; rejectedAt: string | null };

// The ONE rule for "is this auto-rejection still reversible": the entry's NEWEST decision
// event (auto_rejected / rejected / reinstated — reinstated explicitly, so a reversed
// auto-rejection is spent) is the machine's auto_rejected. The reinstate door refuses
// on it and the Reconsider queue lists by it, so the queue never offers what the door
// refuses. Correlated on `e.id`, tenant bound as @ws; newest = created_at DESC, id DESC.
const NEWEST_DECISION_IS_AUTO_REJECTED = `(SELECT kind FROM pipeline_events
   WHERE entry_id = e.id AND workspace_id = @ws AND kind IN ('auto_rejected', 'rejected', 'reinstated')
   ORDER BY created_at DESC, id DESC LIMIT 1) = 'auto_rejected'`;

/** Is the entry's newest decision the machine's auto-rejection (the reinstate door's rule)? */
export function newestDecisionIsAutoRejection(id: string, workspaceId: string = DEFAULT_WORKSPACE_ID): boolean {
  return !!ensureDb()
    .prepare(`SELECT 1 FROM pipeline_entries e WHERE e.id = @id AND e.workspace_id = @ws AND ${NEWEST_DECISION_IS_AUTO_REJECTED}`)
    .get({ id, ws: workspaceId });
}

/** Rejected entries whose newest decision is an auto-rejection, newest rejection first:
 *  exactly the set the reinstate door accepts. A human reject — including one after a
 *  reinstate — is a deliberate decision, not a queue item. */
export function listReconsiderQueue(
  limit = 50,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): { items: ReconsiderItem[]; total: number } {
  const db = ensureDb();
  const cap = Math.min(Math.max(limit, 1), 200);
  // COUNT of the same set the page is cut from — LIMIT 50 must not pretend the
  // auto-reject wave ended there.
  const total = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM pipeline_entries e
          WHERE e.status = 'rejected' AND e.workspace_id = @ws AND ${NEWEST_DECISION_IS_AUTO_REJECTED}`
      )
      .get({ ws: workspaceId }) as { n: number }
  ).n;
  const rows = db
    .prepare(
      `SELECT e.id, e.candidate_id, e.candidate_label, e.archetype, e.role_family, e.job_id, e.job_title,
              e.stage, e.match_score, e.status, e.approval_kind, e.approval_detail, e.created_at, e.stage_changed_at,
              e.intake_degraded, e.intake_degraded_reason, e.workspace_id,
              (SELECT MAX(created_at) FROM pipeline_events
                WHERE entry_id = e.id AND workspace_id = @ws AND kind = 'auto_rejected') AS rejected_at
         FROM pipeline_entries e
        WHERE e.status = 'rejected' AND e.workspace_id = @ws AND ${NEWEST_DECISION_IS_AUTO_REJECTED}
        ORDER BY rejected_at DESC
        LIMIT @cap`
    )
    .all({ ws: workspaceId, cap }) as (PipelineRow & { rejected_at: string | null })[];
  return { items: rows.map((r) => ({ entry: rowToEntry(r), rejectedAt: r.rejected_at ?? null })), total };
}

/** Reverse an auto-rejection: put the entry back to active at the board's
 *  already-screened landing column for a fresh look ("Screened" on the default
 *  axis), clearing any approval and recording a `reinstated` reversal event
 *  for the audit trail. Guarded to entries that are actually `rejected` (never a
 *  candidate-side `declined`/`rematched`), so a double-click or stale view is a
 *  no-op. Returns the reinstated entry, or null if it wasn't reinstatable. NB: the
 *  candidate already received a rejection note — re-notifying them is a deliberate
 *  recruiter follow-up, not auto-sent here. */
export function reinstatePipelineEntry(
  id: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  // UAT LUC-ANA-4 — a reversal is the single most accountability-bearing act on this
  // surface (a person overruling the machine), so it takes the caller's server-derived
  // actor and seals it to THAT person. Omitted ⇒ "not identified"; never inherited from
  // the auto_rejected row it reverses, which was written by the machine.
  actorRef?: string | null
): PipelineEntry | null {
  const db = ensureDb();
  // Where an already-assessed candidate belongs on THIS workspace's board — the
  // same screenedLandingStage createPipelineEntry files a match fan-out onto, not
  // the literal 'Screened'. A workspace that removed that column got its reinstated
  // candidates parked on a RETIRED stage the board no longer draws: reversed on the
  // record, invisible in the queue that was supposed to re-review them.
  const landingStage = screenedLandingStage(getPipelineAxis(workspaceId).stages) || "Screened";
  // IMMEDIATE: this is a read -> compute -> write (the status SELECT decides
  // whether the reversal is legal, the UPDATE performs it). The UPDATE re-asserts
  // status='rejected' too, so the lost-update window was already closed — but a
  // deferred tx() takes its write lock only at the first write, which is where the
  // house rule says to pick a strategy deliberately rather than to rely on both
  // halves staying in place. Taking the lock at BEGIN makes the guard structural.
  const tx = db.transaction((): PipelineEntry | null => {
    const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined;
    if (!row || row.status !== "rejected") return null;
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `UPDATE pipeline_entries
            SET status='active', stage=?, approval_kind=NULL, approval_detail=NULL,
                stage_changed_at=?, updated_at=?
          WHERE id=? AND status='rejected' AND workspace_id=?`
      )
      .run(landingStage, now, now, id, workspaceId);
    if (res.changes === 0) return null; // lost a race to another writer
    recordEvent(db, {
      entryId: id,
      candidateLabel: row.candidate_label,
      jobTitle: row.job_title,
      archetype: row.archetype,
      kind: "reinstated",
      fromStage: row.stage,
      toStage: landingStage,
      detail: pipelineReasonDetail("autoRejectionReversed"),
      actor: actorRef ?? null,
    });
    return getPipelineEntry(id, workspaceId);
  });
  return tx.immediate();
}

export type CreatePipelineInput = {
  candidateId: string;
  candidateLabel: string;
  archetype?: string | null;
  roleFamily?: string | null;
  jobId: string;
  jobTitle: string;
  matchScore?: number | null;
  stage?: string;
  // Mark a label-only stub created because intake normalization failed, with a
  // short human-readable reason. Defaults to not-degraded for normal additions.
  intakeDegraded?: boolean;
  intakeDegradedReason?: string | null;
  // The filing core's hashed, erasable identity (applicant-key.ts). When present (even
  // "", which never dedupes) the id is an opaque surrogate and a non-empty key finds the
  // (workspace, job, key) row. Erasure NULLs it. Recruiter/Match adds omit it.
  applicantKey?: string | null;
  // Candidate contact (email/phone) from inbound apply; stored so downstream comms
  // are deliverable. Omitted by recruiter/Match adds (they carry no address).
  contact?: string | null;
  // E3 — inbound source attribution ('apply' | 'quick-apply' | webhook channel id).
  // Omitted by recruiter/Match adds.
  sourceChannel?: string | null;
  // E5 — campaign/creative attribution captured at intake (bounded by callers).
  sourceCampaign?: string | null;
  sourceVariant?: string | null;
  // ONE THREAD — the assignment this entry came out of, and (on promote) the
  // submission that was evaluated. Omitted by every non-devcase caller.
  //
  // FILL-ONLY on a re-add, the same additive discipline githubJson/githubHandle
  // carry: a promote that lands on an entry the JD's own opening already created
  // BACKFILLS the two links onto it, and a later re-add can never overwrite them
  // with a different case/submission. That backfill is the point — merging onto
  // the existing entry instead of minting a second one is what makes the candidate
  // ONE person on the board, and the links are how the interview brief and the eval
  // kit still find the assignment afterwards.
  devCaseId?: string | null;
  devSubmissionId?: string | null;
  // shortlist-to-group-eval — file the new entry as a pending KEY DECISION
  // (Decisions tab cohort, same gate the seeded rows carry). "decision" is the
  // only kind an add may request: the review kinds are minted by automation
  // after the fact, never at creation. Omitted (the default) leaves the entry
  // ungated — every non-Match add path is byte-identical to before.
  approvalKind?: "decision" | null;
  // The gate's payload, written only WITH `approvalKind` (ignored without it). A Match add
  // files none: its reasons used to ride here as prose and were cleared by the first
  // transition; the route now seals them as a `match_verdict` decision record before this
  // insert — ADR 0018. The knockout hold (knockout-hold.ts) is the one caller that files
  // one: the must-haves the applicant answered no to, so the reviewer can read them.
  approvalDetail?: string | null;
  // Applicant's locale from inbound apply (SIM3); drives downstream comm
  // language. Omitted by recruiter/Match adds ⇒ NULL ⇒ "en" at dispatch.
  locale?: string | null;
  // Compact GitHub evidence summary (GH2) as validated JSON — the caller (the
  // pipeline POST route) coerces the shape before stringifying. Backfilled onto
  // an existing entry only when the column is still empty (evidence is additive;
  // a re-add must never silently overwrite earlier evidence).
  githubJson?: string | null;
  // Self-reported GitHub handle from inbound apply (already normalized by the
  // coerceGithubHandle trust-boundary gate). Backfilled onto an existing entry
  // only when the column is still empty — same FILL-ONLY discipline as githubJson.
  githubHandle?: string | null;
  // Tenant (P2) the entry belongs to. Defaults to the single default workspace; the
  // analysis→board chip + disposition echo scope on it. Recruiter/Match/inbound adds
  // omit it today (single-tenant); a multi-tenant enable threads currentWorkspace() here.
  workspaceId?: string;
  // A re-add reopens a CLOSED entry only when a human door names itself (humanActor());
  // every machine door omits this, so no machine can undo a human's reject.
  reopen?: { actorRef: string } | null;
  // ADR-0012 — which population this candidate belongs to. Omitted by every
  // existing caller and defaulting to 'human', so the whole human intake path
  // is byte-identical to before; only the slate composer passes 'agent'.
  population?: SlatePopulation;
  // The frozen rubric version the candidate's evaluation was produced against,
  // when the caller has already evaluated it. Omitted ⇒ NULL ⇒ "unknown standard".
  rubricVersion?: number | null;
  // Who created the entry, in the pipeline_events.actor vocabulary ('auto:<engine>',
  // 'human:recruiter', 'human:candidate', 'human:<name>'). Stamped on the 'added' /
  // 'intake_degraded' event only. Omitted when the caller cannot honestly name the actor:
  // the kind is shared by recruiter, machine and candidate intakes, so an unstamped row
  // reads as UNKNOWN to the goal-1 meter (thread-autonomy.ts), never as human.
  actor?: string | null;
};

/** Why a re-add left a closed entry closed: no human asked; a role_closed/rematched
 *  entry (each has its own reversal door); or the person was erased (never reopens). */
export type ReaddReopenRefusal = "not_requested" | "terminal_status" | "anonymized";

export type CreatePipelineResult = {
  entry: PipelineEntry;
  created: boolean;
  reopened: boolean;
  reopenRefused?: ReaddReopenRefusal;
};

/** A reject or a decline is about this person, so a recruiter may reconsider it. */
const REOPENABLE_ON_READD: ReadonlySet<string> = new Set(["rejected", "declined"]);

function readdReopenDecision(
  row: Pick<PipelineRow, "status" | "anonymized_at">,
  reopen: CreatePipelineInput["reopen"]
): ReaddReopenRefusal | null {
  if (row.anonymized_at) return "anonymized";
  if (!REOPENABLE_ON_READD.has(row.status)) return "terminal_status";
  if (!reopen?.actorRef) return "not_requested";
  return null;
}

/** The entry id `createPipelineEntry` gives an UNKEYED (candidate, job) add: a GLOBAL PK
 *  (a non-default team prefixes its workspace), so a re-add regenerates the same id and
 *  lands on the same row. Exported for the door that must name the entry BEFORE the
 *  insert — a Match add seals its verdict against this id first (ADR 0018). A keyed
 *  filing (`applicantKey`) gets a random surrogate instead and has no id to predict. */
export function pipelineEntryIdFor(input: { candidateId: string; jobId: string; workspaceId?: string }): string {
  const workspaceId = input.workspaceId ?? DEFAULT_WORKSPACE_ID;
  return entryIdFrom(input.candidateId, input.jobId, workspaceId);
}

function entryIdFrom(keySource: string, jobId: string, workspaceId: string): string {
  const idPrefix = workspaceId === DEFAULT_WORKSPACE_ID ? "" : `${workspaceId}-`;
  return `m-${idPrefix}${keySource}-${jobId}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 90);
}

// Idempotent: a (candidate, job) pair maps to one entry, so re-adding from Match
// or the recruiter view returns the existing row rather than duplicating it; a filing
// (`applicantKey`) dedups on its key instead. Returns created:false when an
// entry already existed, letting the caller surface the repeat.
// One IMMEDIATE transaction (read → decide → write), so each outcome commits whole;
// nests as a savepoint under devcase-run.ts's own transaction.
export function createPipelineEntry(input: CreatePipelineInput): CreatePipelineResult {
  const db = ensureDb();
  // Tenant scope (P1): stamp + scope every by-id lookup to the owning team.
  const workspaceId = input.workspaceId ?? DEFAULT_WORKSPACE_ID;
  // The entry id is a GLOBAL PK. A re-add regenerates `m-<candidateId>-<job>`
  // (pipelineEntryIdFor); a filing gets a SURROGATE: the id is the ATS ref, the chain's
  // candidateRef and every log line's name, and survives erasure.
  const keyed = input.applicantKey != null;
  const applicantKey = input.applicantKey || null;
  const keySource = keyed ? randomId("appl") : input.candidateId;
  const id = entryIdFrom(keySource, input.jobId, workspaceId);
  // The row this add lands on ("" never matches: an anonymous applicant is always new).
  const findExisting = (): PipelineRow | undefined =>
    keyed
      ? applicantKey
        ? (db
            .prepare(`SELECT * FROM pipeline_entries WHERE workspace_id = ? AND job_id = ? AND applicant_key = ?`)
            .get(workspaceId, input.jobId, applicantKey) as PipelineRow | undefined)
        : undefined
      : (db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined);
  // A caller that names no stage is filing an already-assessed candidate (a
  // match fan-out, a recruiter add): they land where that means on THIS
  // workspace's axis, not on a column that happens to be called "Screened".
  // Resolved before the transaction (the axis reads another store).
  const stage = input.stage ?? screenedLandingStage(getPipelineAxis(workspaceId).stages);
  const tx = db.transaction((): CreatePipelineResult => {
    // A re-add onto a row that already exists: fill-only backfills, then the re-add transition.
    const landOnExisting = (existing: PipelineRow): CreatePipelineResult => {
      const id = existing.id;
      // An ERASED entry takes no backfill: that would re-attach scrubbed personal data.
      if (!existing.anonymized_at) {
        // A re-add carrying GitHub evidence backfills an entry that has none —
        // additive only, never an overwrite of evidence already attached.
        if (input.githubJson && !existing.github_json) {
          db.prepare(`UPDATE pipeline_entries SET github_json=?, updated_at=? WHERE id=? AND workspace_id=?`).run(
            input.githubJson,
            new Date().toISOString(),
            id,
            workspaceId
          );
        }
        // Same additive discipline for the self-reported handle: a repeat that
        // brings one fills an entry that has none, never overwrites one on file.
        if (input.githubHandle && !existing.github_handle) {
          db.prepare(`UPDATE pipeline_entries SET github_handle=?, updated_at=? WHERE id=? AND workspace_id=?`).run(
            input.githubHandle,
            new Date().toISOString(),
            id,
            workspaceId
          );
        }
        // ONE THREAD: same FILL-ONLY rule for the two assignment links. A promote whose
        // (candidate, job) pair already has an entry — the JD's own opening created it
        // when the same person applied there — attaches its case/submission to THAT row
        // rather than minting a parallel one. Never an overwrite: an entry already tied
        // to an assignment keeps the first one, so a second promote cannot silently
        // re-point the interview brief at different material.
        if (input.devCaseId && !existing.dev_case_id) {
          db.prepare(`UPDATE pipeline_entries SET dev_case_id=?, updated_at=? WHERE id=? AND workspace_id=?`).run(
            input.devCaseId,
            new Date().toISOString(),
            id,
            workspaceId
          );
        }
        if (input.devSubmissionId && !existing.dev_submission_id) {
          db.prepare(`UPDATE pipeline_entries SET dev_submission_id=?, updated_at=? WHERE id=? AND workspace_id=?`).run(
            input.devSubmissionId,
            new Date().toISOString(),
            id,
            workspaceId
          );
        }
      }
      // RE-ADD IS A TRANSITION (was a silent flip of ANY terminal): one rule decides,
      // a CAS on the read status performs it, a `reinstated` event names the human.
      let reopened = false;
      let reopenRefused: ReaddReopenRefusal | undefined;
      if (isTerminalEntryStatus(existing.status)) {
        const refusal = readdReopenDecision(existing, input.reopen);
        if (refusal) {
          reopenRefused = refusal;
        } else {
          const res = db
            .prepare(
              `UPDATE pipeline_entries SET status='active', updated_at=?
                WHERE id=? AND workspace_id=? AND status=? AND anonymized_at IS NULL`
            )
            .run(new Date().toISOString(), id, workspaceId, existing.status);
          if (res.changes > 0) {
            recordEvent(db, {
              entryId: id,
              candidateLabel: existing.candidate_label,
              jobTitle: existing.job_title,
              archetype: existing.archetype,
              kind: "reinstated",
              fromStage: existing.stage,
              toStage: existing.stage,
              detail: pipelineReasonDetail("readdedByRecruiter"),
              actor: input.reopen?.actorRef ?? null,
            });
            reopened = true;
          }
        }
      }
      const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow;
      return { entry: rowToEntry(row), created: false, reopened, ...(reopenRefused ? { reopenRefused } : {}) };
    };
    const existing = findExisting();
    if (existing) return landOnExisting(existing);
    const now = new Date().toISOString();
    const intakeDegraded = input.intakeDegraded ? 1 : 0;
    const intakeDegradedReason = input.intakeDegraded ? input.intakeDegradedReason ?? "intake normalization failed" : null;
    // The UNIQUE backstop (the db/tasks.ts shape): a key another writer committed first
    // is this applicant's entry. IMMEDIATE already closes the window; this keeps it closed.
    try {
      db.prepare(
        `INSERT INTO pipeline_entries
           (id, candidate_id, candidate_label, archetype, role_family, job_id, job_title,
            stage, match_score, status, approval_kind, approval_detail, created_at, stage_changed_at, updated_at,
            intake_degraded, intake_degraded_reason, contact, locale, github_json, github_handle, source_channel,
            source_campaign, source_variant, dev_case_id, dev_submission_id, workspace_id, applicant_key,
            population, rubric_version)
         VALUES (@id, @candidate_id, @candidate_label, @archetype, @role_family, @job_id, @job_title,
            @stage, @match_score, 'active', @approval_kind, @approval_detail, @now, @now, @now,
            @intake_degraded, @intake_degraded_reason, @contact, @locale, @github_json, @github_handle, @source_channel,
            @source_campaign, @source_variant, @dev_case_id, @dev_submission_id, @workspace_id, @applicant_key,
            @population, @rubric_version)`
      ).run({
        id,
        candidate_id: input.candidateId,
        candidate_label: input.candidateLabel,
        archetype: input.archetype ?? null,
        role_family: input.roleFamily ?? null,
        job_id: input.jobId,
        job_title: input.jobTitle,
        stage,
        match_score: input.matchScore ?? null,
        approval_kind: input.approvalKind ?? null,
        approval_detail: input.approvalKind ? input.approvalDetail ?? null : null,
        now,
        intake_degraded: intakeDegraded,
        intake_degraded_reason: intakeDegradedReason,
        contact: input.contact ?? null,
        locale: input.locale ?? null,
        github_json: input.githubJson ?? null,
        github_handle: input.githubHandle ?? null,
        source_channel: input.sourceChannel ?? null,
        source_campaign: input.sourceCampaign ?? null,
        source_variant: input.sourceVariant ?? null,
        dev_case_id: input.devCaseId ?? null,
        dev_submission_id: input.devSubmissionId ?? null,
        workspace_id: workspaceId,
        applicant_key: applicantKey,
        population: coerceSlatePopulation(input.population),
        rubric_version: input.rubricVersion ?? null,
      });
    } catch (err) {
      const winner =
        applicantKey && (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE" ? findExisting() : undefined;
      if (!winner) throw err;
      return landOnExisting(winner);
    }
    recordEvent(db, {
      entryId: id,
      candidateLabel: input.candidateLabel,
      jobTitle: input.jobTitle,
      archetype: input.archetype,
      kind: intakeDegraded ? "intake_degraded" : "added",
      toStage: stage,
      detail: intakeDegraded ? intakeDegradedReason : pipelineReasonDetail("addedToPipeline"),
      actor: input.actor ?? null,
    });
    const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow;
    return { entry: rowToEntry(row), created: true, reopened: false };
  });
  return tx.immediate();
}

// d95fed6d — the label join between the analysis store and the board. Analyses
// are keyed by candidate label (not entry id), so exact case-insensitive label
// match is the honest link: fuzzier matching would invent history for
// same-named strangers. Active entries only — closed candidates don't need
// disposition echoes. SCOPED to `workspaceId` (P2): the analysis row is already
// workspace-scoped, so the board it links to / writes onto must be too — without
// this, two tenants with a same-named candidate cross-link (chip leaks the other
// tenant's job/stage; the disposition echo writes onto a stranger's entry).
export function findActiveEntriesByCandidateLabel(candidateLabel: string, workspaceId: string): PipelineEntry[] {
  const key = candidateLabel.trim().toLowerCase();
  if (!key) return [];
  const db = ensureDb();
  const rows = db
    .prepare(`SELECT * FROM pipeline_entries WHERE workspace_id = ? AND status = 'active' AND LOWER(TRIM(candidate_label)) = ?`)
    .all(workspaceId, key) as PipelineRow[];
  return rows.map(rowToEntry);
}

/** ONE THREAD — the candidate id this team already knows the given contact by, or null.
 *
 *  The join that stops one person being two people on the board. An applicant who
 *  came in through a JD's own opening has an entry whose `contact` is their email
 *  and whose `candidate_id` is a real `profiles` row; when that same address arrives
 *  on a dev-case submission, promote must land on THAT identity rather than mint a
 *  synthetic one. Email is the stronger identity than a display name (normalizeContact's
 *  own reasoning: two real people share a name, an address is theirs).
 *
 *  Honest, not eager, on every axis:
 *   - UNIQUE or nothing. Two distinct candidate ids under one address is a state we
 *     cannot resolve without guessing, and the wrong guess writes an assignment's
 *     evidence onto a stranger's record. Ambiguity returns null and the caller mints.
 *   - Legacy synthetic ids are excluded. A "ds-<submissionId>" candidate_id is the
 *     very thing this replaces — resolving to one would re-enter the identity we are
 *     leaving, so a board that only holds those reads as "no profile yet".
 *   - Scoped. A contact is not an authority to read another team's board. */
export function candidateIdByContact(contact: string | null | undefined, workspaceId: string): string | null {
  const key = normalizeContact(contact);
  if (!key) return null;
  const db = ensureDb();
  const rows = db
    .prepare(
      `SELECT DISTINCT candidate_id FROM pipeline_entries
        WHERE workspace_id = ? AND candidate_id IS NOT NULL AND candidate_id <> ''
          AND LOWER(TRIM(contact)) = ?`
    )
    .all(workspaceId, key) as { candidate_id: string }[];
  const real = rows.map((r) => r.candidate_id).filter((id) => !id.startsWith(LEGACY_SUBMISSION_CANDIDATE_PREFIX));
  return real.length === 1 ? real[0] : null;
}

// d95fed6d — note a practice (simulator) interview transcript on a candidate's
// record. Recruiter-initiated and annotation-only by design: the sim's "demo
// sessions move nothing in the pipeline" contract holds — this records an event
// for the drawer history, it does NOT link the session or touch stage/approval.
export function recordSimTranscriptAttached(entryId: string, detail: string | null, workspaceId: string = DEFAULT_WORKSPACE_ID): boolean {
  const db = ensureDb();
  const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as PipelineRow | undefined;
  if (!row) return false;
  // bug-ui-scan-2026-07-09 (interview-simulation-comparison #5) — idempotency: a
  // retried/duplicated attach (a re-POST, or reopening the flow) must not spam the
  // drawer with identical "practice interview attached" entries. No-op when a
  // sim_attached annotation with the SAME detail already exists on this entry —
  // `detail` (jobTitle · completed) is exactly the drawer line, so two attaches a
  // recruiter couldn't tell apart collapse to one. (Keyed on detail, not the raw
  // session token, so an interview-portal credential never leaks into an
  // audit-event string a recruiter can read.) `detail IS ?` is SQLite's null-safe
  // equality. Returns true either way — the annotation IS present, so the route
  // still reports success on a duplicate.
  const dup = db
    .prepare(`SELECT 1 FROM pipeline_events WHERE workspace_id = ? AND entry_id = ? AND kind = 'sim_attached' AND detail IS ? LIMIT 1`)
    .get(workspaceId, row.id, detail);
  if (dup) return true;
  recordEvent(db, {
    entryId: row.id,
    candidateLabel: row.candidate_label,
    jobTitle: row.job_title,
    archetype: row.archetype,
    kind: "sim_attached",
    toStage: row.stage,
    detail,
  });
  return true;
}

// d95fed6d — echo a recruiter's analysis disposition (RES5 advance/hold/pass,
// recorded on /history/[slug]) onto the candidate's pipeline record. The
// disposition used to live ONLY on the analysis row — invisible from the board
// and the drawer. Returns how many entries were annotated (0 = no active entry
// matches the analyzed label; the disposition still saves on the analysis).
export function recordAnalysisDispositionEvents(
  candidateLabel: string,
  disposition: string,
  workspaceId: string,
  note?: string | null,
  acknowledgedFlags = 0
): number {
  const db = ensureDb();
  const entries = findActiveEntriesByCandidateLabel(candidateLabel, workspaceId);
  const trimmedNote = note?.trim();
  // The flags the recruiter acknowledged to decide (decisionBrief.ts) ride the event,
  // so a flagged advance reads differently from a clean one in the drawer history.
  const acks = acknowledgedFlags > 0 ? `${acknowledgedFlags} flag${acknowledgedFlags === 1 ? "" : "s"} acknowledged` : "";
  const detail = [disposition, acks, trimmedNote].filter(Boolean).join(" — ");
  for (const e of entries) {
    recordEvent(db, {
      entryId: e.id,
      candidateLabel: e.candidateLabel,
      jobTitle: e.jobTitle,
      archetype: e.archetype,
      kind: "disposition_set",
      toStage: e.stage,
      detail,
    });
  }
  return entries.length;
}

// Duplicate-application policy lookup for the conversational apply flow: returns
// the EXISTING pipeline entry if this applicant has already applied to this role,
// else null. The flow captures no contact field, so a repeat is identified by
// (jobId + normalized applicant name) — the only stable signal we have. Matching
// is intentionally name-based and status-agnostic (an already-rejected or
// already-hired applicant re-applying is still a repeat to surface, not a new
// row): two genuinely distinct people who share a name applying to one role is an
// accepted, documented limitation of having no contact field.
//
// The earliest matching entry is returned so a repeat attaches its `re_applied`
// event to the original application (the canonical row). A blank name yields null
// — anonymous applicants can't be told apart, so they aren't merged. This is the
// primary, pre-build check the POST handler runs to avoid both a duplicate
// pipeline row AND a wasted profile build; createPipelineEntry's `applicantKey`
// backstops the rare concurrent-submission race.
export function findApplicationByApplicant(jobId: string, name: string, email?: string | null, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEntry | null {
  const emailKey = normalizeContact(email);
  const nameKey = normalizeApplicantName(name);
  // Nothing to key on (anonymous, no email) — never merge.
  if (!emailKey && !nameKey) return null;
  const db = ensureDb();
  // An ERASED row is nobody (its label is only a mask a stranger could type): never an identity.
  const rows = db
    .prepare(
      `SELECT * FROM pipeline_entries WHERE job_id = ? AND workspace_id = ? AND anonymized_at IS NULL ORDER BY created_at ASC, id ASC`
    )
    .all(jobId, workspaceId) as PipelineRow[];
  // When the applicant gave an email, identity is the EMAIL: a repeat is an entry
  // sharing that contact. A row holding a DIFFERENT address is never matched —
  // two real people who share a name but gave different addresses are different
  // applicants (the exact merge the old name-only match got wrong). When no email
  // was captured, fall back to the legacy (jobId + normalized name) match.
  //
  // W8-6 (APP1) upgrade path: when the email lookup misses, a same-named entry
  // with NO contact on file is still this applicant — their first application
  // simply predates their address (no-email applies are name-keyed). Without
  // this fallback the re-apply-with-email minted a SECOND row for the person who
  // was trying to become reachable. Restricted to contactless rows only, so the
  // different-address doctrine above is untouched.
  const match = emailKey
    ? rows.find((r) => normalizeContact(r.contact) === emailKey) ??
      (nameKey
        ? rows.find((r) => !normalizeContact(r.contact) && normalizeApplicantName(r.candidate_label) === nameKey)
        : undefined)
    : rows.find((r) => normalizeApplicantName(r.candidate_label) === nameKey);
  return match ? rowToEntry(match) : null;
}

// W8-6 (APP1) — fold a re-application's fresh signals onto the applicant's
// ORIGINAL entry instead of discarding them. Two independent, guarded updates:
//   - contact is BACKFILL-ONLY (SQL-guarded, same FILL-ONLY discipline as
//     setEntryMatchScore): an entry that already has an address keeps it — a
//     repeat with a different address never reaches here anyway (it's a new
//     applicant per findApplicationByApplicant). The GitHub handle follows the
//     same fill-only rule — a repeat (or a lead's enrichment walk) that shares
//     one fills a handle-less entry and never overwrites one on file.
//   - candidateId re-points the entry at a rebuilt profile and clears the
//     intake-degraded flag (the rebuild succeeding IS the recovery); archetype
//     refreshes alongside when the rebuild produced one.
// Records NO event — the caller logs ONE `re_applied` event whose detail says
// what merged, so the feed shows a single line per repeat. Returns the updated
// entry, or null when the id is unknown.
export function mergeReapplication(
  id: string,
  updates: { contact?: string | null; candidateId?: string | null; archetype?: string | null; githubHandle?: string | null },
  workspaceId: string = DEFAULT_WORKSPACE_ID
): PipelineEntry | null {
  const db = ensureDb();
  const now = new Date().toISOString();
  if (updates.contact) {
    db.prepare(
      `UPDATE pipeline_entries SET contact = ?, updated_at = ? WHERE id = ? AND (contact IS NULL OR contact = '') AND workspace_id = ?`
    ).run(updates.contact, now, id, workspaceId);
  }
  if (updates.githubHandle) {
    db.prepare(
      `UPDATE pipeline_entries SET github_handle = ?, updated_at = ? WHERE id = ? AND (github_handle IS NULL OR github_handle = '') AND workspace_id = ?`
    ).run(updates.githubHandle, now, id, workspaceId);
  }
  if (updates.candidateId) {
    db.prepare(
      `UPDATE pipeline_entries
         SET candidate_id = ?, archetype = COALESCE(?, archetype),
             intake_degraded = 0, intake_degraded_reason = NULL, updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(updates.candidateId, updates.archetype ?? null, now, id, workspaceId);
  }
  const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined;
  return row ? rowToEntry(row) : null;
}

// Recruiter resolution of a degraded-intake stub: once the profile has been
// captured manually the flag is cleared and an event logged, so the audit trail
// shows the gap was recovered rather than the entry silently slipping through.
// Returns the updated entry, or null when the id is unknown or wasn't degraded.
export function clearIntakeDegraded(id: string, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEntry | null {
  const db = ensureDb();
  const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined;
  if (!row || row.intake_degraded !== 1) return null;
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE pipeline_entries SET intake_degraded=0, intake_degraded_reason=NULL, updated_at=? WHERE id=? AND workspace_id=?`
  ).run(now, id, workspaceId);
  recordEvent(db, {
    entryId: id,
    candidateLabel: row.candidate_label,
    jobTitle: row.job_title,
    archetype: row.archetype,
    kind: "intake_resolved",
    toStage: row.stage,
    detail: pipelineReasonDetail("intakeCapturedManually"),
  });
  const updated = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow;
  return rowToEntry(updated);
}

// Lead enrichment hand-off — bound the recorded pass-state at write AND read so
// a corrupt column can never balloon a payload or seed a fabricated gate.
const LEAD_PASSED_KO_MAX_IDS = 12;

// Mint (or return) the entry's opaque lead-enrichment token: the capability the
// ack email's "complete your profile" link carries so the conversational apply
// opens knowing WHO is enriching and the merge targets this exact entry — never
// the raw entry id (an internal IDOR handle, per the schedule/offer-token
// doctrine), so it comes from randomToken (CSPRNG), never randomId.
//   - the token is FILL-ONLY (SQL-COALESCE-guarded): the link already emailed to
//     the candidate must stay valid across repeat applications;
//   - `passedKoIds` REFRESHES whenever provided — the caller just re-verified
//     those gates, so the newest verdict is the truthful one.
// Returns the canonical token, or null when the entry id is unknown.
export function ensureLeadEnrichToken(entryId: string, passedKoIds?: readonly string[], workspaceId: string = DEFAULT_WORKSPACE_ID): string | null {
  const db = ensureDb();
  const row = db.prepare(`SELECT lead_token FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as
    | { lead_token: string | null }
    | undefined;
  if (!row) return null;
  const passedJson = passedKoIds ? JSON.stringify(passedKoIds.slice(0, LEAD_PASSED_KO_MAX_IDS)) : null;
  if (row.lead_token && !passedJson) return row.lead_token;
  db.prepare(
    `UPDATE pipeline_entries
        SET lead_token = COALESCE(lead_token, ?),
            lead_passed_ko_json = COALESCE(?, lead_passed_ko_json),
            updated_at = ?
      WHERE id = ? AND workspace_id = ?`
  ).run(row.lead_token ?? randomToken("ld"), passedJson, new Date().toISOString(), entryId, workspaceId);
  // Re-read so a concurrent mint race returns the COALESCE winner, not our loser.
  const after = db.prepare(`SELECT lead_token FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as
    | { lead_token: string | null }
    | undefined;
  return after?.lead_token ?? null;
}

export type LeadEnrichTarget = {
  entry: PipelineEntry;
  /** KO step ids the lead EXPLICITLY answered true at intake — recorded
   *  pass-state, never derived. Empty when nothing was verified. */
  passedKoIds: string[];
  /** The archetype checklist's still-unmet items for this entry's profile
   *  (profile_cli `missingGaps`) — what the candidate can still be asked. Empty
   *  when nothing was recorded, or when every recorded gap has been answered. */
  profileGaps: EntryProfileGap[];
};

/** One recorded, still-unmet checklist item. Structurally the pure module's
 *  CompletenessGap; re-declared here so the DB layer stays import-free of app
 *  logic (the two are asserted compatible at every call site by the compiler). */
export type EntryProfileGap = { check: string; label: string };

// Bounds on the recorded gap list, applied at write AND read — it rides a public
// candidate payload, so a corrupt column can never balloon a response.
const PROFILE_GAPS_MAX = 12;
const PROFILE_GAP_CHECK_MAX = 64;
const PROFILE_GAP_LABEL_MAX = 160;

// Record (REPLACE) the entry's still-unmet checklist gaps. Rewritten wholesale
// rather than merged: the list is always the authoritative output of the profile
// build (or of the re-normalization after a gap answer merged), so appending
// would resurrect gaps the candidate has already closed. An empty list clears the
// column — "nothing left to ask". Best-effort by contract: the caller's
// application/merge has already succeeded, so a failure here is logged upstream,
// never fatal. Returns true when a row was touched.
export function setEntryProfileGaps(
  entryId: string,
  gaps: readonly EntryProfileGap[],
  workspaceId: string = DEFAULT_WORKSPACE_ID
): boolean {
  const db = ensureDb();
  const bounded = gaps
    .filter((g) => typeof g?.check === "string" && g.check.length > 0 && g.check.length <= PROFILE_GAP_CHECK_MAX)
    .slice(0, PROFILE_GAPS_MAX)
    .map((g) => ({ check: g.check, label: String(g.label ?? "").slice(0, PROFILE_GAP_LABEL_MAX) }));
  const info = db
    .prepare(`UPDATE pipeline_entries SET profile_gaps_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`)
    .run(bounded.length ? JSON.stringify(bounded) : null, new Date().toISOString(), entryId, workspaceId);
  return Number(info.changes) > 0;
}

// Read the recorded gaps for an entry (server-side; the candidate path reads them
// through findEntryByLeadToken's capability lookup instead).
export function entryProfileGaps(entryId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): EntryProfileGap[] {
  const db = ensureDb();
  const row = db
    .prepare(`SELECT profile_gaps_json FROM pipeline_entries WHERE id = ? AND workspace_id = ?`)
    .get(entryId, workspaceId) as { profile_gaps_json: string | null } | undefined;
  return row ? parseProfileGaps(row.profile_gaps_json, entryId) : [];
}

// Revive the recorded gaps at the read boundary, same degrade-to-safe discipline
// as parseLeadPassedKo: corrupt or mis-shaped JSON yields [] — the candidate is
// simply asked nothing — never a fabricated question.
function parseProfileGaps(json: string | null | undefined, entryId: string): EntryProfileGap[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const out: EntryProfileGap[] = [];
    for (const item of parsed) {
      if (out.length >= PROFILE_GAPS_MAX) break;
      if (!item || typeof item !== "object") continue;
      const check = (item as { check?: unknown }).check;
      const label = (item as { label?: unknown }).label;
      if (typeof check !== "string" || !check || check.length > PROFILE_GAP_CHECK_MAX) continue;
      out.push({ check, label: typeof label === "string" ? label.slice(0, PROFILE_GAP_LABEL_MAX) : "" });
    }
    return out;
  } catch (error) {
    console.error(`[db] corrupt profile_gaps_json on pipeline entry "${entryId}"`, error);
    return [];
  }
}

// Resolve a lead-enrichment token back to its entry (+ recorded KO pass-state).
// The caller-facing contract is deliberately soft: unknown/blank tokens return
// null and the apply surface degrades to the first-time flow — the emailed link
// must never be worse than no token. Callers MUST still check entry.jobId
// against the page's job before trusting the match.
export function findEntryByLeadToken(token: string): LeadEnrichTarget | null {
  const key = token.trim();
  if (!key) return null;
  const db = ensureDb();
  const row = db.prepare(`SELECT * FROM pipeline_entries WHERE lead_token = ?`).get(key) as PipelineRow | undefined;
  if (!row) return null;
  return {
    entry: rowToEntry(row),
    passedKoIds: parseLeadPassedKo(row.lead_passed_ko_json, row.id),
    profileGaps: parseProfileGaps(row.profile_gaps_json, row.id),
  };
}

// Revive the recorded KO pass-state at the read boundary (same degrade-to-safe
// discipline as parseGithubEvidence): corrupt or mis-shaped JSON yields [] — the
// enrichment chat just asks every gate again — never a fabricated pass.
function parseLeadPassedKo(json: string | null | undefined, entryId: string): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 64)
      .slice(0, LEAD_PASSED_KO_MAX_IDS);
  } catch (error) {
    console.error(`[db] corrupt lead_passed_ko_json on pipeline entry "${entryId}"`, error);
    return [];
  }
}

// Attach a GitHub deep-dive summary to an entry AFTER creation — the drawer's
// on-demand run for an inbound applicant who shared a handle at apply (the
// add-to-pipeline POST is the only other writer). FILL-ONLY, same additive
// discipline as the createPipelineEntry backfill: evidence already attached is
// never silently overwritten, so a concurrent double-run keeps the first
// result. `githubJson` is the JSON of an ALREADY-COERCED GithubEvidenceSummary
// (the route validates via coerceGithubEvidenceSummary before stringifying);
// an event is logged on a real attach so the candidate's history shows where
// the evidence came from. Returns the fresh entry, or null for an unknown id.
export function setEntryGithubEvidence(id: string, githubJson: string, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEntry | null {
  const db = ensureDb();
  const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined;
  if (!row) return null;
  const res = db
    .prepare(
      `UPDATE pipeline_entries SET github_json = ?, updated_at = ? WHERE id = ? AND (github_json IS NULL OR github_json = '') AND workspace_id = ?`
    )
    .run(githubJson, new Date().toISOString(), id, workspaceId);
  if (res.changes > 0) {
    recordEvent(db, {
      entryId: id,
      candidateLabel: row.candidate_label,
      jobTitle: row.job_title,
      archetype: row.archetype,
      kind: "github_evidence_attached",
      toStage: row.stage,
      detail: pipelineReasonDetail("githubDeepDiveFromDrawer"),
    });
  }
  const updated = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow;
  return rowToEntry(updated);
}

// Persistent per-candidate recruiter note — the drawer's debounce-autosaved
// scratchpad, so call facts ("wants 80k, available August, hybrid") survive
// closing the drawer. OVERWRITE semantics (unlike the fill-only evidence
// above): the note is recruiter-owned free text and the latest autosave is the
// truth; null clears it. `notes` arrives trimmed and length-bounded by the
// route (set_notes). No event — a per-pause autosave would spam the candidate's
// history. Returns the fresh entry, or null for an unknown id.
export function setEntryNotes(id: string, notes: string | null, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEntry | null {
  const db = ensureDb();
  const res = db
    .prepare(`UPDATE pipeline_entries SET notes = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`)
    .run(notes, new Date().toISOString(), id, workspaceId);
  if (res.changes === 0) return null;
  const updated = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow;
  return rowToEntry(updated);
}

// ---- GDPR consent lifecycle (consent.ts) ----------------------------------
// Capture data-processing consent at apply, sweep it on expiry, and anonymize
// the candidate while RETAINING the non-identifying scoring artifacts so talent
// rediscovery can re-surface a re-consenting candidate (Recruitis pattern, see
// docs/_archive/GDPR_AND_HIRING_EXTENSIONS.md — read the DPO note before enabling in prod).

export type ConsentEventKind =
  | "granted"
  | "renewed"
  | "expiring_notified"
  | "expired"
  | "anonymized"
  | "erasure_requested"
  | "erased";

/** Append one row to the consent audit trail. Internal helper (takes the open
 *  db/transaction handle) so a transition + its audit row commit atomically. */
function logConsentEvent(
  db: Database.Database,
  entryId: string,
  kind: ConsentEventKind,
  detail?: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): void {
  db.prepare(`INSERT INTO consent_events (entry_id, kind, detail, created_at, workspace_id) VALUES (?, ?, ?, ?, ?)`).run(
    entryId,
    kind,
    detail ?? null,
    new Date().toISOString(),
    workspaceId
  );
}

export type ConsentEvent = { id: number; kind: string; detail: string | null; createdAt: string };

/** The audit trail for one entry, newest-first (drawer "Data & consent" panel). */
export function listConsentEvents(entryId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): ConsentEvent[] {
  return ensureDb()
    .prepare(`SELECT id, kind, detail, created_at FROM consent_events WHERE entry_id = ? AND workspace_id = ? ORDER BY id DESC`)
    .all(entryId, workspaceId)
    .map((r) => {
      const row = r as { id: number; kind: string; detail: string | null; created_at: string };
      return { id: row.id, kind: row.kind, detail: row.detail, createdAt: row.created_at };
    });
}

/** Record (or refresh, on re-apply) an entry's data-processing consent: stamps
 *  given_at = now, expires_at = now + ttl, source, and audits it. A re-apply
 *  RENEWS (the candidate re-agreed), so given_at moves forward — that's the
 *  truthful latest grant. Returns the fresh entry, or null for an unknown id. */
export function recordEntryConsent(
  entryId: string,
  source: string,
  ttlDays: number = CONSENT_TTL_DAYS,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): PipelineEntry | null {
  const db = ensureDb();
  const now = new Date();
  const tx = db.transaction((): PipelineEntry | null => {
    const existing = db.prepare(`SELECT consent_given_at FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as
      | { consent_given_at: string | null }
      | undefined;
    if (!existing) return null;
    db.prepare(
      `UPDATE pipeline_entries SET consent_given_at = ?, consent_expires_at = ?, consent_source = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`
    ).run(now.toISOString(), consentExpiresAt(now.getTime(), ttlDays), source, now.toISOString(), entryId, workspaceId);
    logConsentEvent(db, entryId, existing.consent_given_at ? "renewed" : "granted", `via ${source}`, workspaceId);
    const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as PipelineRow;
    return rowToEntry(row);
  });
  return tx.immediate(); // write lock at BEGIN: the consent_given_at read below must not go stale before the UPDATE
}

/** Mint (or return) the entry's opaque self-service erasure token — the
 *  capability the "manage your data" email footer carries to the public
 *  /data/[token] page. FILL-ONLY (COALESCE-guarded) so the link already emailed
 *  stays valid; CSPRNG (randomToken), never the raw entry id. Null for unknown id. */
export function ensureErasureToken(entryId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): string | null {
  const db = ensureDb();
  const row = db.prepare(`SELECT erasure_token FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as
    | { erasure_token: string | null }
    | undefined;
  if (!row) return null;
  if (row.erasure_token) return row.erasure_token;
  db.prepare(
    `UPDATE pipeline_entries SET erasure_token = COALESCE(erasure_token, ?), updated_at = ? WHERE id = ? AND workspace_id = ?`
  ).run(randomToken("er"), new Date().toISOString(), entryId, workspaceId);
  const after = db.prepare(`SELECT erasure_token FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as
    | { erasure_token: string | null }
    | undefined;
  return after?.erasure_token ?? null;
}

/** Resolve an erasure token to its entry (public /data/[token] page). Soft
 *  contract: blank/unknown tokens return null (the page shows "link expired"),
 *  never throws. */
export function findEntryByErasureToken(token: string): PipelineEntry | null {
  const key = token.trim();
  if (!key) return null;
  const row = ensureDb().prepare(`SELECT * FROM pipeline_entries WHERE erasure_token = ?`).get(key) as
    | PipelineRow
    | undefined;
  return row ? rowToEntry(row) : null;
}

/** Mint (or return) the entry's opaque OPT-OUT token — the capability the
 *  unsubscribe footer carries to the public /stop/[token] page. Deliberately a
 *  SEPARATE column and a separate prefix from the erasure token: this one may do
 *  exactly one thing, record a candidate-side halt on further outreach, and must never
 *  become a second door onto the held-data projection or the erasure write. That is the
 *  whole point of the split — the law forbids making "stop mailing me" cost a candidate
 *  their entire application, so the two capabilities must not be interchangeable.
 *
 *  Same mechanics as ensureErasureToken otherwise: FILL-ONLY (COALESCE-guarded) so a
 *  link already sitting in someone's inbox never stops working, CSPRNG (randomToken),
 *  never the raw entry id. Null for an unknown id. */
export function ensureOptOutToken(entryId: string, workspaceId: string = DEFAULT_WORKSPACE_ID): string | null {
  const db = ensureDb();
  const row = db.prepare(`SELECT optout_token FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as
    | { optout_token: string | null }
    | undefined;
  if (!row) return null;
  if (row.optout_token) return row.optout_token;
  db.prepare(
    `UPDATE pipeline_entries SET optout_token = COALESCE(optout_token, ?), updated_at = ? WHERE id = ? AND workspace_id = ?`
  ).run(randomToken("ob"), new Date().toISOString(), entryId, workspaceId);
  const after = db.prepare(`SELECT optout_token FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as
    | { optout_token: string | null }
    | undefined;
  return after?.optout_token ?? null;
}

/** Resolve an opt-out token to its entry (public /stop/[token] page). Same soft
 *  contract as findEntryByErasureToken — blank/unknown returns null and the page shows
 *  one indistinguishable refusal — and, critically, it matches ONLY `optout_token`: an
 *  erasure token presented here resolves to nothing, and vice versa, so neither door
 *  can be walked with the other's key. */
export function findEntryByOptOutToken(token: string): PipelineEntry | null {
  const key = token.trim();
  if (!key) return null;
  const row = ensureDb().prepare(`SELECT * FROM pipeline_entries WHERE optout_token = ?`).get(key) as
    | PipelineRow
    | undefined;
  return row ? rowToEntry(row) : null;
}

/** THE ERASURE RECORD — the counterpart of `TENANCY_SCOPED_TABLES` (tenancy.ts).
 *
 *  The tenancy manifest answers "which tables hold per-tenant data"; it says nothing
 *  about whether an Art. 17 erasure REACHES them, and nothing was checking. A table
 *  could (and did) join the manifest while staying invisible to the scrub: the
 *  candidate survey comment, the whole dev-case family and the signed skill credential
 *  all held a named person's words after the product had told them their data was gone.
 *
 *  So the two lists are now pinned to each other: erasure-full-scrub.test.ts reads the
 *  manifest and asserts every scoped table is either WRITTEN by the erasure path (it
 *  parses the SQL out of this file's erasure region — a claim here cannot outrun the
 *  code), DELEGATED below, or listed here with the reason it is lawfully retained.
 *  Adding a table to the manifest without doing one of the three turns the suite red.
 *
 *  A reason is a LEGAL basis or a factual "holds no personal data", not a shrug. */
export const ERASURE_EXEMPT: ReadonlyMap<string, string> = new Map([
  // --- Holds no candidate personal data at all (company/role content). ---
  ["jds", "Company-authored job descriptions and their AI builds — role content, no candidate data."],
  ["jd_revisions", "The edit history of the above: recruiter-authored JD text, no candidate data."],
  ["jd_templates", "The shared JD template library — reusable role copy, no candidate data."],
  ["campaign_packs", "Generated job-posting copy for an opening — marketing text, no candidate data."],
  ["jobs", "The openings corpus (seeded reference rows + a team's own openings), no candidate data."],
  ["job_postings", "Imported job ADVERTISEMENTS — the two bundled corpora, an ad pasted by the operator, or a fetched careers page. Company-authored role copy about an opening, the same class as `jobs` and `campaign_packs`: it is written before any candidate exists and is not keyed to an entry, so a candidate's Art. 17 request has nothing in it to reach. Deleting it on a per-candidate scrub would destroy the whole workspace's corpus for a request that names one person."],
  ["job_ingests", "Content-hash dedup keys for job ingest — hashes of JD text, no candidate data."],
  ["job_translations", "A role's advertisement rendered into another language — company-authored role copy, the same class as `jobs` / `job_postings`; written for an opening, never keyed to a candidate."],
  ["role_pattern_priorities", "A team's weighting of a ROLE's requirement patterns (critical / important / minor) — operator judgement about the opening, no candidate data."],
  ["interview_kits", "A ROLE's versioned interview kit — the competencies, questions and FAQ every candidate for one job is asked from, authored by the team or generated from the posting before any candidate exists. Job-keyed and never keyed to an entry, so this scrub has no path to it; that is exactly why it may hold no candidate data, which db/interview-kits-shape.test.ts pins (per-candidate material lives in interview_preps, which scrubEntryLinkedPii below does blank)."],
  ["job_golive_receipts", "The go-live bookkeeping of ONE opening (job_id, workspace_id) — attempt number, state, COUNTS of how many candidates sourcing pulled in, skipped or flagged as silver medalists, and a failure_code. Job-keyed, never keyed to an entry or a person, so this scrub has no path to it and the counts identify no one; golive-receipt-tenancy.test.ts pins that no column names a person. failure_code is a CLOSED code vocabulary (GOLIVE_FAILURE_CODES, golive-receipt-store.ts) and NEVER the thrown error's text: it used to hold sourcingError.message, which for a sourcing child fed every candidate profile in the workspace can be a stderr traceback or an output tail carrying names, ids or profile text — free text in a table this scrub cannot reach, served to the browser by GET /api/jobs/[id]/publish. golive-failure-code.test.ts pins the vocabulary, the write-side coercion and the normalisation of legacy rows; golive-run.test.ts pins that a failed run stores a code and not the message."],
  ["dev_cases", "The work-sample assignment itself (scenario, seed tree), authored before any candidate exists."],
  ["dev_lifecycle", "The per-ROLE case lifecycle (draft/approve/close) — role state, no candidate data."],
  ["dev_postings", "The public assignment posting (role title, share token) — no candidate data."],
  // Job-seeker module (/me): the SEEKER's own record, held for the seeker as the person
  // running the install - a different controller relationship from a recruiter-side
  // candidate, so a candidate's Art. 17 request routed through pipeline_entries has
  // nothing in these tables to reach. The seeker's OWN erasure is a separate door:
  // eraseJobseekerData (db/jobseeker-profiles.ts), behind DELETE /api/jobseeker/profile,
  // which deletes the profile row and cascades to its CVs, dialogs and UI state (and to
  // the gathered postings when no other seeker remains in the workspace).
  ["jobseeker_profiles", "The seeker's OWN profile, CV text and preferences - the operator's data about themselves, never reached by a candidate scrub; erased by the seeker's own door eraseJobseekerData (DELETE /api/jobseeker/profile)."],
  ["jobseeker_dialogs", "The seeker's own CV-polish and fit conversations; same controller relationship as jobseeker_profiles, erased with the profile row by eraseJobseekerData (DELETE /api/jobseeker/profile), not by candidate erasure."],
  ["jobseeker_cvs", "Every CV the seeker had read (its text and the profile draft it produced) - the operator's data about themselves, never reached by a candidate scrub; erased by the seeker's own door eraseJobseekerData (DELETE /api/jobseeker/profile)."],
  ["jobseeker_ui_state", "The seeker's own designed-CV choices, cover-note drafts, web research of their target titles and their own GitHub read, keyed to their profile row; erased with that row by eraseJobseekerData (DELETE /api/jobseeker/profile), not by candidate erasure."],
  ["jobseeker_postings", "Harvested job ADVERTISEMENTS - company-authored copy about an opening, the same class as job_postings, not keyed to any candidate. The seeker's triage and match columns on them go with the whole dataset when the workspace's last seeker uses eraseJobseekerData (DELETE /api/jobseeker/profile)."],
  ["jobseeker_sources", "Acquisition configuration (which boards/feeds, rules, acknowledgements) - operator config, no personal data."],
  // Gigs module (db/gigs-*.ts): the OPERATOR's own freelance/bounty work - paid work the
  // operator takes on, not hiring. No table is keyed to a pipeline entry or holds a
  // candidate, so a candidate's Art. 17 request routed through pipeline_entries has
  // nothing in any of them to reach.
  ["gig_sources", "Acquisition configuration for the operator's own paid-work search (which official APIs, terms acknowledgements, pause state) - operator config, no personal data."],
  ["gigs", "Public work LISTINGS (security programs, freelance briefs, competitions, bounties) as their publishers posted them - the same class as job_postings; never keyed to a candidate."],
  ["gig_specialists", "The operator's AI specialist agents (a hired_agents row + recipe spec). Art. 17 protects natural persons; an agent is software."],
  ["gig_attempts", "An AI specialist's run on a listing: its draft, the operator's review and the metered cost - the operator's own work product, no candidate data."],
  ["gig_outcomes", "Append-only verdicts on work the operator sent (accepted/rejected, money awarded, the client's feedback) - the operator's own business record, never keyed to a candidate."],
  ["gig_lessons", "Generalized lesson bullets for a registry recipe, distilled from an outcome with no account, client name or path - no personal data."],
  ["gig_plans", "Plans three models wrote for a public gig listing (steps, decisions, risks), the operator's acceptance note and their metered cost - the operator's own work record, never keyed to a candidate."],
  ["role_intakes", "The recruiter's role-definition dialogue with the studio — operator text about a ROLE."],
  ["intake_events", "The append-only history of that same role-definition dialogue (db/intake-events.ts): one row per round, holding the requestor's words about a ROLE. Same class as `role_intakes` above and inherits its basis — it is written before any candidate exists and is keyed to an intake, never to a pipeline entry, so this entry-keyed scrub has no path to it and a candidate's Art. 17 request has nothing in it to reach. The requestor is an operator-side employee, not a candidate: their own erasure runs through `eraseIntakeEvents(intakeId, workspaceId)`, the table's only DELETE."],
  ["role_rubrics", "A role's frozen, versioned scoring axes derived from its brief (ADR-0012) — criteria about the ROLE, written before any candidate is scored and never keyed to an entry."],
  ["decision_config", "The workspace's screening policy + compliance jurisdiction — configuration, no candidate data."],
  ["role_runs", "One row per (job, cycle) role run: a job id, a cycle label and a status. It is keyed to an OPENING, not to a person, and holds nothing about any candidate — the same class as `dev_lifecycle`."],
  [
    "role_run_stages",
    "The role run's append-only stage-artifact log (ADR-0011). It holds NO candidate personal data by construction, not by convention: a payload may carry ids, scores, reason codes and hashes and may not carry a name, contact, CV text or transcript, and that rule is enforced at the single write door (assertStagePayloadPiiFree in appendStageArtifact) and asserted in both directions by role-run-stages.test.ts. What it references is an entry id, whose own erasure nulls everything the reference resolves to — the same reasoning as `application_status_links`. It is also the Art. 22 accountability record of WHICH human approved a rejection, an interview invite or an offer, and at WHAT moment, over WHICH set; editing or deleting a row would destroy the proof that the person-affecting decision was not solely automated, the same Art. 17(3)(b)/(e) ground as `decision_records`. The approver is stored as a hash for the same reason.",
  ],
  ["analytics_targets", "Per-team funnel/time-to-hire goals — numbers about the team, no candidate data."],
  ["channel_webhooks", "Inbound lead-channel bindings (token + destination), no candidate data."],
  ["channel_spend", "Per-channel spend totals — money, no candidate data."],
  ["calendar_connections", "The RECRUITER's Google OAuth refresh token; the candidate never appears in it."],
  ["repo_scans", "A machine read of the OPERATOR's own codebase (App-master), no candidate data."],
  ["agent_fit_specs", "A job's AgentFitSpec — a specification of a ROLE for an AI worker, no natural person."],
  ["hired_agents", "The hired AI-agent roster (spec, budget, report token). Art. 17 protects natural persons; an agent is software."],
  ["agent_activity", "The AI-agent cost/activity ledger — machine telemetry, no natural person."],
  ["group_evals", "Role-level group evaluation rubrics keyed by role_key, not by candidate."],
  ["application_status_links", "A CSPRNG token ↔ entry id mapping. Carries no personal data itself, and the entry's own erasure nulls the data the link resolves to."],
  ["apply_sessions", "Funnel telemetry for an apply attempt (job, flow, campaign, timestamps) — no name, contact or CV."],
  ["outreach_state", "Send counters and replied/halted timestamps per entry. No content, no identifiers; and it is the record that STOPS further mail to an erased person, so deleting it would re-arm the contact it prevents."],
  ["consent_events", "The consent/erasure audit trail itself (entry id, kind, timestamp). GDPR Art. 5(2) accountability: the proof that the erasure happened cannot be the thing the erasure deletes. It carries no name — the label was never snapshotted onto it."],
  ["dev_session_events", "The observed-process log (keystroke/paste/run kinds, repo-relative paths, timings) under a server-computed SHA-256 hash chain. Free of personal identifiers by construction, and editing a row would break the tamper-evidence the assessment's integrity verdict rests on — the same Art. 17(3)(b)/(e) reasoning as decision_records."],
  ["decision_records", "The tamper-evident decision hash chain, retained for adverse-action defensibility (Art. 17(3)(b)/(e) legal claims + compliance). Editing a row breaks the chain it exists to prove; the retention is DISCLOSED on /data instead of over-promised as deleted."],
  ["companion_threads", "The operator's own assistant conversation. Operator personal data under their employer's controller relationship, not the candidate's — out of scope for a candidate erasure request."],
  ["companion_turns", "As companion_threads: the operator's own conversation turns."],
  ["companion_proposals", "As companion_threads: proposals the companion offered the operator."],
  ["companion_brain_index", "As companion_threads: the read mirror of the operator's private notes."],
  ["feedback", "In-product \"send feedback\" messages written BY an operator about the product. Not keyed to a candidate and not reachable from an entry; the submitter's own email is erased through their account, not through a candidate request."],
  ["tasks", "The background-job queue. Rows are transient by design and are deleted wholesale by the retention prune (pruneFinishedTasks), not held. NOT keyed to an entry, so a per-candidate scrub cannot address them — see the residual note in docs/features/compliance/README.md."],
  ["ats_links", "The vendor-id ↔ entry mapping for ATS sync. Holds no personal data (provider, external id, stage), and it must OUTLIVE the scrub: without it the next nightly sync re-imports the same person as a new candidate. Lot AA lands the delete (deleteAtsLinksForEntry) for the harder case where the operator disconnects the integration."],
  // Not workspace-scoped (so not reached by the manifest pin), but recorded here because
  // an erasure request WILL be asked about it: the LLM metering ledger.
  ["llm_usage", "Deployment-level LLM metering (model, token counts, latency, cost), written off-request from the Python side. It records that a machine call happened, never who it was about — no candidate identifier or prompt text is stored — so there is nothing in it to erase. That holds for the `reason` column too (tiger X14): it is bounded to a closed-vocabulary snake_case CODE on BOTH sides of the sidecar (monitor._reason_code, parseLedgerLine), precisely so a provider message — which can echo the prompt — can never land here and falsify this sentence."],
  ["job_workspace_state", "One team's lifecycle of a shared corpus ROLE (closed or open, target hires, posting languages), keyed (workspace_id, job_id). Operator state about the opening, never keyed to an entry and holding no candidate data, the same class as role_pattern_priorities."],
]);

/** Tables the erasure path scrubs through a NAMED function rather than inline SQL.
 *  The test asserts the named function is actually called in the erasure region, so
 *  this cannot become a claim about a call that was removed. */
export const ERASURE_DELEGATED_SCRUBS: ReadonlyMap<string, string> = new Map([
  ["profiles", "anonymizeProfile"],
]);

/** Erase this candidate's PII from every OTHER table that holds it keyed to the entry
 *  — the surfaces the entry/profile/analyses scrub in anonymizeEntry does NOT reach:
 *  the voice-interview transcript + scorecard, the outbound comms outbox, and the
 *  downstream recruitment artifacts (offer, interview prep, schedule invite, onboarding,
 *  rediscovery alert). Runs on the SAME `db` connection inside anonymizeEntry's
 *  transaction (every isolated store opens the same kp.sqlite file — see db-path.ts — so
 *  a raw UPDATE here reaches its rows and rolls back with the rest on failure) and stays
 *  SYNCHRONOUS: a stray await would silently break the transaction's atomicity. Tables a
 *  fresh DB file never materialized are skipped. erasure-full-scrub.test.ts fails if any
 *  of these survives, so a newly-added PII table can't quietly opt out.
 *
 *  DELIBERATELY NOT scrubbed — `decision_records`: a tamper-evident hash chain kept for
 *  adverse-action defensibility (the GDPR Art.17(3)(b)/(e) legal-claims / compliance
 *  exemption). Editing a row would BREAK the very chain it exists to prove, so we retain
 *  it and disclose the retention on /data rather than over-promising its deletion. */
function scrubEntryLinkedPii(
  db: Database.Database,
  entryId: string,
  candidateId: string | null,
  masked: string,
  label: string | null
): void {
  const tables = new Set(
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name)
  );
  // The authored note THREAD (db/entry-notes.ts): free text a recruiter wrote about this
  // person, routinely naming them and quoting their contact. DELETED rather than masked —
  // a thread of notes has no retained half. Keyed by entry (a globally-unique PK; the
  // caller already proved the entry belongs to its workspace).
  if (tables.has("pipeline_entry_notes")) {
    db.prepare(`DELETE FROM pipeline_entry_notes WHERE entry_id = ?`).run(entryId);
  }
  // The role shortlist (db/role-shortlist.ts): who was shortlisted or chosen, and by whom,
  // is a record about this person; DELETED with them, nothing of it is retained.
  if (tables.has("role_shortlist")) {
    db.prepare(`DELETE FROM role_shortlist WHERE entry_id = ?`).run(entryId);
  }
  // Voice interview: transcript_json is the candidate's verbatim spoken answers (raw
  // PII → dropped to []) and scorecard_json is a free-text synthesis quoting them (→
  // NULL). The assessment DECISION survives on the entry/events, not on this row.
  if (tables.has("interview_sessions")) {
    db.prepare(
      `UPDATE interview_sessions SET candidate_label = ?, transcript_json = '[]', scorecard_json = NULL WHERE entry_id = ?`
    ).run(masked, entryId);
  }
  // The interview director's record (db/interview-events.ts): every live turn verbatim,
  // the evidence quotes, the guardrail quotes and the forwarded questions — the same
  // raw-PII class as transcript_json above, and append-only by design, so it is DELETED
  // rather than masked. Keyed by session, reached through the entry's sessions.
  if (tables.has("interview_events")) {
    db.prepare(
      `DELETE FROM interview_events WHERE session_id IN (SELECT id FROM interview_sessions WHERE entry_id = ?)`
    ).run(entryId);
  }
  // Outbound comms outbox (ref = entry id): recipient is the candidate's email when it
  // was captured; subject/body are personalized (name + details). Blank all three; the
  // kind/status/created_at columns stay as the "a message was sent" delivery audit.
  if (tables.has("dev_outbox")) {
    db.prepare(`UPDATE dev_outbox SET recipient = NULL, subject = NULL, body = NULL WHERE ref = ?`).run(entryId);
  }
  // Self-scheduling invite: the label + the timezone captured at confirm. The capability
  // TOKEN is revoked too: it is a live door onto the erased person's interview (GET
  // answered 200, POST could book, withdraw or propose, and a booking would write the
  // interviewer's calendar and mail a candidate who asked to be forgotten). The column
  // stays a non-null string because the recruiter Schedule UI and the calendar sync key
  // on it, so it is overwritten with a random value that is never sent or shown as a
  // link: the old link resolves to nothing. The row keeps its status as the retained
  // record (the candidate declined nothing, so no 'declined'; 'expired' is derived, not
  // stored); the reminder sweep skips an anonymized entry instead (dueReminders). The
  // join link is dropped with the token. The interviewer's calendar event is NOT
  // touched here — erasure stays synchronous, with no outbound call. It is removed after
  // the commit by calendar/erasure-events.ts (ADR 0021 amendment).
  if (tables.has("schedule_invites")) {
    db.prepare(
      `UPDATE schedule_invites
          SET candidate_label = ?, candidate_tz = NULL, meeting_url = NULL,
              token = 'erased-' || lower(hex(randomblob(16)))
        WHERE entry_id = ?`
    ).run(masked, entryId);
  }
  // Offer: the label + the offer-letter payload (may embed name/free-text terms). The
  // salary/currency columns are non-identifying numbers and stay as the retained record.
  // The capability TOKEN goes too: it is a live door onto the erased person's offer, and
  // a POST accept through it would move the entry to Hired, debit the hire meter and
  // send candidate.hired to the ATS for someone who asked to be forgotten. NULL makes the
  // old link answer not-found. A still-open row ('extended') closes to 'expired' — the
  // terminal state the deadline sweep reaches anyway, so no reminder, resend, nudge or
  // open-offer reader picks it up again — and its deadline is pulled back to the erasure
  // moment so nothing shows a future-dated expiry. Accepted/declined rows keep their
  // status as the retained record; they only lose the token.
  if (tables.has("offers")) {
    const erasedAt = new Date().toISOString();
    db.prepare(
      `UPDATE offers SET candidate_label = ?, payload_json = NULL, token = NULL,
         status = CASE WHEN status = 'extended' THEN 'expired' ELSE status END,
         expires_at = CASE WHEN status = 'extended' AND (expires_at IS NULL OR expires_at > ?) THEN ? ELSE expires_at END
       WHERE entry_id = ?`
    ).run(masked, erasedAt, erasedAt, entryId);
  }
  // Interview-prep dossier: the label + the free-text prep payload that quotes the CV.
  if (tables.has("interview_preps")) {
    db.prepare(`UPDATE interview_preps SET candidate_label = ?, payload_json = '{}' WHERE entry_id = ?`).run(masked, entryId);
  }
  // Onboarding (post-hire): the run label, the pre-boarding questionnaire answers, and
  // the e-signature signer identity. Child rows key off the run id.
  //
  // The onboarding MODULE is gone (see TENANCY_RETIRED_TABLES in tenancy.ts) — no code
  // writes these tables any more. This scrub deliberately stays: the removal shipped
  // WITHOUT a drop migration, so every database created before it still holds the rows,
  // and that includes a hire's questionnaire answers and signer identity. An erasure
  // request against such a database must still reach them. The `tables.has` guards make
  // it a silent no-op on a database created after the removal. Delete this block only
  // together with a migration that actually drops the tables.
  if (tables.has("onboarding_runs")) {
    const runs = db.prepare(`SELECT id FROM onboarding_runs WHERE entry_id = ?`).all(entryId) as { id: string }[];
    db.prepare(`UPDATE onboarding_runs SET candidate_label = ? WHERE entry_id = ?`).run(masked, entryId);
    for (const { id: runId } of runs) {
      if (tables.has("onboarding_intake")) db.prepare(`UPDATE onboarding_intake SET answers_json = '{}' WHERE run_id = ?`).run(runId);
      if (tables.has("onboarding_signatures")) db.prepare(`UPDATE onboarding_signatures SET signer = NULL WHERE run_id = ?`).run(runId);
    }
  }
  // The candidate's own free-text survey answer (candidate_nps, keyed by entry_id). The
  // 0-10 SCORE stays — it is the de-identified candidate-experience measurement the
  // metric pack is computed from and it names nobody; the comment is their own words.
  if (tables.has("candidate_nps")) {
    db.prepare(`UPDATE candidate_nps SET comment = NULL WHERE entry_id = ?`).run(entryId);
  }
  // The interview feedback letter (db/interview-letters.ts): the machine's draft and the
  // recruiter's approved text are both written ABOUT this person, so both are blanked.
  // The row itself stays — state, outcome, language, dates and the reviewer's actor token
  // are the record that a letter was asked for and what became of it, and they name
  // nobody. `erased_at` closes the row to every later write, so a draft still being
  // generated when the erasure lands cannot write the text back.
  if (tables.has("interview_letters")) {
    db.prepare(
      `UPDATE interview_letters SET draft_text = NULL, final_text = NULL, erased_at = COALESCE(erased_at, ?) WHERE entry_id = ?`
    ).run(new Date().toISOString(), entryId);
  }
  // The held first-contact outreach (db/outreach-letters.ts, comms scope C2): subject and
  // body are written TO this person by name, so both are blanked, the same way the
  // dev_outbox block above blanks a letter that already left, and so is the approval digest
  // (a hash of their address + text confirms a guess). The row stays — state, revision,
  // message id, language, dates and the approver's actor token name nobody. `erased_at`
  // closes the row to every later write: a draft still being generated cannot write the
  // text back, an approval cannot land, and the release refuses a letter with no body.
  if (tables.has("outreach_letters")) {
    db.prepare(
      `UPDATE outreach_letters SET subject = NULL, body = NULL, approved_digest = NULL, erased_at = COALESCE(erased_at, ?) WHERE entry_id = ?`
    ).run(new Date().toISOString(), entryId);
  }
  // --- The DEV-CASE family, reached through the entry's work-sample link. ---
  //
  // These rows are keyed by SUBMISSION, never by entry id, which is exactly why the
  // scrub never saw them: `dev_submissions.candidate_ref` is a free-text name the
  // candidate typed, `contact` their email, `notes` a recruiter sentence about them;
  // `dev_sessions.files_json` is the code they authored (a README or file header
  // routinely carries their name and email); `dev_session_chat.text` is their verbatim
  // dialogue with the assistant; and `skill_profiles.profile_json` is a SIGNED,
  // publicly-presentable credential naming them.
  //
  // THE JOIN: the entry's own `dev_submission_id`, written at promote
  // (devcase-run.promoteSubmission), plus the LEGACY reading of an entry written before
  // that column existed, whose candidate id was `ds-<submissionId>`. Both are consulted,
  // in that order — the same rule as dev-outcomes.hireOutcomeRef, because the two
  // disagreeing is precisely how a row gets missed. Read from the row HERE rather than
  // passed in as a parameter, so anonymizeEntry's call site (and every other caller)
  // stays untouched. The masking UPDATE above does not clear this column.
  // getEntryWorkspace is the tenant-DERIVATION point read the pipeline_entries guard
  // declares exempt (a by-id read of a globally-unique PK, whose whole job is to discover
  // the tenant); the link read itself is then SCOPED to what it returns, so this stays a
  // scoped read rather than a new tenant-blind one.
  const linkWorkspaceId = getEntryWorkspace(entryId);
  const submissionLink = db
    .prepare(`SELECT dev_submission_id FROM pipeline_entries WHERE id = ? AND workspace_id = ?`)
    .get(entryId, linkWorkspaceId) as { dev_submission_id?: string | null } | undefined;
  const legacySubmissionId = (candidateId ?? "").startsWith(LEGACY_SUBMISSION_CANDIDATE_PREFIX)
    ? (candidateId ?? "").slice(LEGACY_SUBMISSION_CANDIDATE_PREFIX.length)
    : "";
  const submissionIds = [...new Set([(submissionLink?.dev_submission_id ?? "").trim(), legacySubmissionId].filter(Boolean))];
  if (submissionIds.length > 0) {
    const slots = submissionIds.map(() => "?").join(", ");
    // The assignment's own record. status/eval_json/transfer_score stay: they are the
    // de-identified assessment the retained recruitment record rests on.
    if (tables.has("dev_submissions")) {
      db.prepare(`UPDATE dev_submissions SET candidate_ref = ?, contact = NULL, notes = NULL WHERE id IN (${slots})`).run(masked, ...submissionIds);
    }
    // The live work session behind it. The observed EVENT log is deliberately left
    // alone — it carries no identifiers and is under a server-computed hash chain whose
    // integrity verdict an assessment rests on (ERASURE_EXEMPT["dev_session_events"]).
    if (tables.has("dev_sessions")) {
      const sessionIds = (
        db.prepare(`SELECT id FROM dev_sessions WHERE submission_id IN (${slots})`).all(...submissionIds) as { id: string }[]
      ).map((s) => s.id);
      db.prepare(`UPDATE dev_sessions SET candidate_ref = ?, files_json = '[]' WHERE submission_id IN (${slots})`).run(masked, ...submissionIds);
      if (sessionIds.length > 0 && tables.has("dev_session_chat")) {
        const chatSlots = sessionIds.map(() => "?").join(", ");
        // Blanked in place, like the outbox: the seq/role/channel columns stay as the
        // "a captured dialogue happened" evidence trail, without any of its content.
        db.prepare(`UPDATE dev_session_chat SET text = '' WHERE session_id IN (${chatSlots})`).run(...sessionIds);
      }
    }
    // The signed skill credential. REVOKED as well as emptied, and deliberately so: an
    // erased credential that still verified would be a public page vouching for a person
    // whose data we just told them we deleted. verifySkillProfileToken already reports a
    // revoked / non-substantive profile as a muted state rather than a confident verdict.
    if (tables.has("skill_profiles")) {
      db.prepare(
        `UPDATE skill_profiles SET candidate_ref = ?, profile_json = '{}', revoked_at = COALESCE(revoked_at, ?) WHERE submission_id IN (${slots})`
      ).run(masked, new Date().toISOString(), ...submissionIds);
    }
  }
  // The calibration corpus. What makes it worth keeping is the PAIRING — the score we
  // predicted against the outcome and the on-the-job rating — and that pairing names
  // nobody once the label and the free-text note are gone, so this is a de-identification
  // rather than a deletion. Keyed by `ref`: the submission id for a dev-case hire,
  // `pe:<entryId>` for an ordinary board hire (dev-outcomes.hireOutcomeRef).
  if (tables.has("dev_outcomes")) {
    const outcomeRefs = [...submissionIds, `${PIPELINE_OUTCOME_REF_PREFIX}${entryId}`];
    const refSlots = outcomeRefs.map(() => "?").join(", ");
    db.prepare(`UPDATE dev_outcomes SET candidate_ref = ?, note = NULL WHERE ref IN (${refSlots})`).run(masked, ...outcomeRefs);
  }
  // The control room's audit trail. DE-IDENTIFIED, never deleted: who decided what and
  // when, and the outcome/performance/prediction in `reason`, are the decision record; a
  // name is not part of it. Two shapes carry the label: a row keyed by one of the outcome
  // refs above (what the writers produce now), and a LEGACY row with no ref whose reason
  // opens `<label>: …`. The legacy match is NOT workspace-scoped: the unattributed writers
  // (pipeline store, offer-finalize) stamp the default workspace whatever tenant the hire
  // was in, so a tenant filter would miss them; masking a same-named candidate's reason
  // as well is the safe direction.
  if (tables.has("dev_audit")) {
    const auditRefs = [...submissionIds, `${PIPELINE_OUTCOME_REF_PREFIX}${entryId}`];
    const auditSlots = auditRefs.map(() => "?").join(", ");
    const name = (label ?? "").trim();
    if (name) {
      db.prepare(`UPDATE dev_audit SET reason = REPLACE(reason, ?, ?) WHERE reason IS NOT NULL AND ref IN (${auditSlots})`).run(
        name,
        masked,
        ...auditRefs
      );
      db.prepare(
        `UPDATE dev_audit SET reason = ? || substr(reason, length(?) + 1)
          WHERE ref IS NULL AND reason IS NOT NULL AND substr(reason, 1, length(?) + 1) = ? || ':'`
      ).run(masked, name, name, name);
    }
  }
  // Rediscovery alerts are keyed by candidate_id (a rejected candidate resurfaced for a
  // new role), not entry_id — mask BOTH the candidate_label and the prior-decision label
  // snapshot (prior_label also carries the full name).
  if (candidateId && tables.has("rediscovery_alerts")) {
    db.prepare(`UPDATE rediscovery_alerts SET candidate_label = ?, prior_label = ? WHERE candidate_id = ?`).run(masked, masked, candidateId);
  }
  // The Match results the server holds to check a Match add against (db/match-runs.ts):
  // per-job verdict facts (skill names, tier, dimensions) keyed by the candidate's profile
  // id / analysis slug. DELETED rather than masked — they are short-lived scratch with no
  // retained half — and scoped to the entry's own workspace, so a same-id candidate in
  // another tenant keeps theirs.
  if (candidateId && tables.has("match_run_results")) {
    db.prepare(
      `DELETE FROM match_run_results WHERE candidate_id = ? AND workspace_id = (SELECT workspace_id FROM pipeline_entries WHERE id = ?)`
    ).run(candidateId, entryId);
  }
  // Cohort Studio (db/analysis-cohorts.ts): mask this person's member label and their
  // name in the stored comments (JSON-escaped form); the numbers stay.
  if (tables.has("analysis_cohorts")) {
    const name = (label ?? "").trim();
    const ids = candidateId ? [candidateId, `profile:${candidateId}`] : [], bareName = name.split(/\s+(?:→|->)\s+/)[0].trim();
    const cohorts = db
      .prepare(`SELECT id, members_json, comments_json FROM analysis_cohorts WHERE workspace_id = ?`)
      .all(linkWorkspaceId) as { id: string; members_json: string; comments_json: string | null }[];
    const esc = (s: string) => JSON.stringify(s).slice(1, -1);
    for (const cohort of cohorts) {
      let members: Array<{ memberId?: unknown; label?: unknown; rowLabel?: unknown; shownNames?: unknown }>;
      try {
        members = JSON.parse(cohort.members_json);
      } catch {
        continue; // corrupt run sheet: no readable label to mask
      }
      if (!Array.isArray(members)) continue;
      // Every name shown for this person (display, row label, shownNames) is masked.
      const replace = new Map<string, string>(name ? [[name, masked], ...(bareName && bareName !== name ? [[bareName, masked] as [string, string]] : [])] : []);
      let changed = false;
      for (const m of members) {
        const names = [m.label, m.rowLabel, ...(Array.isArray(m.shownNames) ? m.shownNames : [])]
          .filter((n): n is string => typeof n === "string" && n.trim() !== "")
          .map((n) => n.trim());
        const own = typeof m?.memberId === "string" && ids.includes(m.memberId);
        const named = Boolean(name) && names.some((n) => n === name || n === bareName);
        if (!own && !named) continue;
        for (const n of names) if (!replace.has(n)) replace.set(n, maskCandidateName(n));
        const shown = typeof m.label === "string" ? maskCandidateName(m.label) : masked;
        changed = true;
        m.label = shown;
        m.rowLabel = masked;
        m.shownNames = [shown];
      }
      let comments = cohort.comments_json;
      for (const [from, to] of [...replace].sort((a, b) => b[0].length - a[0].length)) {
        if (comments && from && comments.includes(esc(from))) {
          comments = comments.split(esc(from)).join(esc(to));
          changed = true;
        }
      }
      if (changed) {
        db.prepare(`UPDATE analysis_cohorts SET members_json = ?, comments_json = ? WHERE id = ? AND workspace_id = ?`).run(
          JSON.stringify(members),
          comments,
          cohort.id,
          linkWorkspaceId
        );
      }
    }
  }
}

/** Anonymize one entry in place: mask the candidate label to "First L.", null the
 *  directly-identifying columns (contact, github handle/evidence, recruiter notes),
 *  mask the label snapshot on every audit event, deep-scrub the linked profile's CV
 *  payload AND the saved analyses, and — via scrubEntryLinkedPii — erase the interview
 *  transcript/scorecard, the comms outbox, and the offer/prep/schedule/onboarding/
 *  rediscovery artifacts, all inside ONE transaction. KEEPS match_score, stage, events
 *  and the tamper-evident decision_records chain (retained for adverse-action defense).
 *  Stamps anonymized_at and audits it. Idempotent (a second run is a no-op via the
 *  anonymized_at guard). `reason` distinguishes the consent-expiry sweep from a
 *  candidate erasure request in the audit trail. Returns the entry, or null. */
export function anonymizeEntry(entryId: string, reason: "expiry" | "erasure" = "expiry", workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEntry | null {
  const db = ensureDb();
  const tx = db.transaction((): PipelineEntry | null => {
    const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as PipelineRow | undefined;
    if (!row) return null;
    if (row.anonymized_at) return rowToEntry(row); // already scrubbed — no-op
    const now = new Date().toISOString();
    const masked = maskCandidateName(row.candidate_label);
    // `AND anonymized_at IS NULL` re-asserts the guard the SELECT above just checked,
    // and `changes === 0` turns a lost race into a clean no-op.
    //
    // The read on its own was never idempotence: TWO doors reach this function — the
    // consent-expiry sweep (anonymizeExpiredConsents, on the instrumentation heartbeat)
    // and the candidate's own /data/[token] erasure — and this transaction was DEFERRED,
    // so both could pass the guard before either wrote. The second pass then masked an
    // ALREADY-MASKED label (maskCandidateName of "First L." — a mask on a mask), re-ran
    // the whole linked-PII scrub, and logged a SECOND consent event, so the audit trail
    // showed a candidate erased twice and the sweep counted a row it did not scrub.
    //
    // .immediate() below takes the write lock at BEGIN, which closes the window for two
    // writers on THIS process's connection; the re-assert closes it for a second
    // connection on the same file (the sweep and a request handler are not the same
    // process in every deployment). Both, deliberately — the house rule says pick a
    // strategy, and an erasure is the one operation where a double-write is visible in a
    // compliance record.
    const claimed = db.prepare(
      `UPDATE pipeline_entries
          SET candidate_label = ?, contact = NULL, github_handle = NULL, github_json = NULL,
              notes = NULL, erasure_token = NULL, optout_token = NULL, applicant_key = NULL,
              -- A candidate's request for a person carries THEIR OWN WORDS in the detail
              -- (approval-kinds.ts humanInterviewDetail): scrubbed with the rest of their
              -- PII. The gate itself stays — someone still owes them an answer.
              approval_detail = CASE WHEN approval_kind = 'human_interview' THEN NULL ELSE approval_detail END,
              anonymized_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND anonymized_at IS NULL`
    ).run(masked, now, now, entryId, workspaceId);
    if (claimed.changes === 0) {
      // Another erasure won the row between our SELECT and this write. It has done — or
      // is inside the same transaction as — every scrub below, so re-running them would
      // only stack a mask on a mask and log a duplicate consent event. Return the row as
      // it now stands: the caller asked for "this entry is erased", which is true.
      const won = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as
        | PipelineRow
        | undefined;
      return won ? rowToEntry(won) : null;
    }
    // The label is snapshotted onto every audit event — mask those too so the
    // activity feed can't reconstruct the name after the row is scrubbed.
    db.prepare(`UPDATE pipeline_events SET candidate_label = ? WHERE entry_id = ? AND workspace_id = ?`).run(masked, entryId, workspaceId);
    // Scrub the linked CV profile (PII out, scores kept). Best-effort: a missing
    // profile (recruiter stub) just means there was no CV blob to scrub.
    //
    // SCOPED — every other statement in this transaction already is, and this one
    // being bare is why erasure was only half-done outside the default team:
    // anonymizeProfile starts with getProfileRecord(id, workspaceId) and returns
    // false on a miss, so the entry was masked and stamped anonymized_at while the
    // candidate's CV payload — the largest PII blob in the system — survived intact
    // and the caller was told the erasure succeeded. `profiles` is workspace-scoped
    // with no by-id exemption, so the id alone was never enough.
    if (row.candidate_id) anonymizeProfile(row.candidate_id, workspaceId);
    // GDPR Art. 17: the saved `analyses` rows hold the FULL CV payload (rawText,
    // name, email, phone, verbatim evidence) + a github_json dossier. They have no
    // FK back to the entry, so match on the NORMALIZED candidate_label — LOWER(TRIM(...))
    // on BOTH sides, mirroring findActiveEntriesByCandidateLabel (the app's canonical
    // candidate↔entry link), so a padded/differently-cased label saved at another intake
    // (e.g. "jan novák " vs "Jan Novák") is still caught. The old raw `= candidate_label`
    // silently MISSED those, leaving the CV readable in History and via /api/analyses/[slug]
    // (finding #2). SCOPED to the entry's workspace so a same-named candidate in ANOTHER
    // tenant is never over-scrubbed. analyses carries no entry_id/candidate_id FK, so within
    // ONE workspace an exact-label namesake still collides — over-scrubbing the SAME tenant's
    // row is the documented safe direction; a real per-candidate FK is the durable fix.
    // Runs inside this transaction (same db connection), so a failure rolls the whole
    // erasure back rather than half-scrubbing.
    const labelKey = (row.candidate_label ?? "").trim().toLowerCase();
    const linkedAnalyses = labelKey
      ? (db
          .prepare(`SELECT slug, payload_json FROM analyses WHERE LOWER(TRIM(candidate_label)) = ? AND workspace_id = ?`)
          .all(labelKey, workspaceId) as { slug: string; payload_json: string }[])
      : [];
    if (linkedAnalyses.length > 0) {
      // cv_hash goes too: SHA-256 of the CV bytes is a pseudonymous identifier, and a
      // scrubbed row that kept it joined straight back to the same file uploaded again
      // after the erasure (footprint, population fold). anonymize-cv-identity.test.ts.
      const scrubAnalysis = db.prepare(
        `UPDATE analyses SET candidate_label = ?, payload_json = ?, github_json = NULL, cv_hash = NULL WHERE slug = ?`
      );
      for (const a of linkedAnalyses) {
        let scrubbedPayload: string;
        try {
          scrubbedPayload = JSON.stringify(scrubPiiFromPayload(JSON.parse(a.payload_json)));
        } catch {
          // A corrupt payload can't be selectively scrubbed — drop it wholesale to
          // an empty object rather than leave un-scrubbed PII or abort the erasure.
          scrubbedPayload = "{}";
        }
        scrubAnalysis.run(masked, scrubbedPayload, a.slug);
      }
    }
    // Erase the candidate's PII from every OTHER entry-linked table (interview
    // transcript/scorecard, comms outbox, offer/prep/schedule/onboarding/rediscovery),
    // in this same transaction — the class of PII surfaces the block above never reached.
    scrubEntryLinkedPii(db, entryId, row.candidate_id, masked, row.candidate_label);
    // The entry-less KO-decline letters this address received BEFORE it ever became an
    // entry (ADR 0019): ref-less, so the ref-keyed scrub above cannot reach them. Same
    // workspace only, address compared trimmed and case-insensitive.
    const address = (row.contact ?? "").trim().toLowerCase();
    if (address) {
      db.prepare(
        `UPDATE dev_outbox SET recipient = NULL, subject = NULL, body = NULL
          WHERE kind = 'ko_decline' AND ref IS NULL AND workspace_id = ? AND LOWER(TRIM(recipient)) = ?`
      ).run(workspaceId, address);
    }
    logConsentEvent(db, entryId, reason === "erasure" ? "erased" : "anonymized", `reason: ${reason}`, workspaceId);
    const updated = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as PipelineRow;
    return rowToEntry(updated);
  });
  // IMMEDIATE: read (is it already anonymized?) → compute (the mask, the linked
  // analyses) → write, the shape the house rule says takes the write lock at BEGIN
  // rather than at the first write. The claim UPDATE's `anonymized_at IS NULL`
  // re-assert above is the second half of the same decision, for a writer on another
  // connection. See actOnPipelineEntry for the canonical pairing.
  const erased = tx.immediate();
  // POST-COMMIT, and it has to be: the candidate's opt-in interview AUDIO lives in
  // FILES under the data dir, and unlinking a file is irreversible — a rollback cannot
  // put it back, so deleting inside the transaction above would destroy audio for an
  // erasure that then failed. Running it here, at the ONE chokepoint both erasure doors
  // pass through (the candidate's /data/[token] request and the consent-expiry sweep),
  // is also what stops the two call sites from drifting.
  //
  // Best-effort by classification, never by shrug: the entry is already scrubbed and
  // stamped, so throwing here would report a failed erasure that in fact succeeded. The
  // audio that was not deleted is still reached by the retention sweep and refused by
  // the playback door's read-time gate, and the log names the entry so an operator can
  // finish it by hand.
  if (erased) {
    try {
      deleteEntryRecordings(entryId, workspaceId, "erasure");
    } catch (recErr) {
      console.error(`[consent] interview audio not deleted for erased entry ${entryId}`, recErr);
    }
  }
  return erased;
}

/** Sweep: anonymize every entry whose consent has lapsed (expires_at in the past)
 *  and isn't already scrubbed. Runs from the instrumentation heartbeat. Best-
 *  effort per row so one failure never stalls the sweep; returns the count
 *  anonymized. Terminal-status rows are NOT exempt — an expired consent on a
 *  rejected candidate must still be honored. */
export function anonymizeExpiredConsents(nowIso: string = new Date().toISOString()): number {
  const db = ensureDb();
  // GLOBAL GDPR sweep — process EVERY tenant's expired consents (deliberately not
  // filtered by workspace); thread each entry's workspace_id to the scoped anonymizeEntry.
  const due = db
    .prepare(
      `SELECT id, workspace_id FROM pipeline_entries
        WHERE consent_expires_at IS NOT NULL AND consent_expires_at <= ? AND anonymized_at IS NULL -- tenancy:global`
    )
    .all(nowIso) as { id: string; workspace_id: string }[];
  let count = 0;
  for (const { id, workspace_id } of due) {
    try {
      if (anonymizeEntry(id, "expiry", workspace_id)) count += 1;
    } catch (error) {
      console.error(`[consent] anonymize sweep failed for entry ${id}`, error);
    }
  }
  return count;
}

/** Sweep: blank the personal data an entry-less KO decline left behind once it is older than
 *  KO_DECLINE_CONTACT_RETENTION_DAYS — the ref-less `ko_decline` outbox row's recipient/subject/body
 *  (as anonymizeEntry blanks a ref'd row) and the `ko_declined` event's candidate_label. Kind,
 *  status, channel, job title, detail, created_at and workspace stay, so the delivery audit and the
 *  "turned away at the gate" counts do not move. GLOBAL like anonymizeExpiredConsents (every tenant,
 *  statutory duty); idempotent. Returns the number of rows blanked. */
export function sweepKoDeclineContacts(nowIso: string = new Date().toISOString()): number {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return 0;
  const cutoff = new Date(nowMs - KO_DECLINE_CONTACT_RETENTION_DAYS * 86_400_000).toISOString();
  const db = ensureDb();
  const tx = db.transaction(() => {
    const outbox = db
      .prepare(
        `UPDATE dev_outbox SET recipient = NULL, subject = NULL, body = NULL
          WHERE kind = 'ko_decline' AND ref IS NULL AND created_at <= ?
            AND (recipient IS NOT NULL OR subject IS NOT NULL OR body IS NOT NULL) -- tenancy:global`
      )
      .run(cutoff).changes;
    const events = db
      .prepare(
        `UPDATE pipeline_events SET candidate_label = NULL
          WHERE kind = 'ko_declined' AND entry_id IS NULL AND created_at <= ? AND candidate_label IS NOT NULL -- tenancy:global`
      )
      .run(cutoff).changes;
    return outbox + events;
  });
  return tx.immediate();
}

/** Entries whose consent is in the 30-day pre-expiry window and that have not
 *  yet been written an `expiring_notified` event. GLOBAL like the anonymize sweep:
 *  process every tenant, thread each row's workspace_id to the scoped claim. */
export function listConsentExpiryNoticeDue(nowIso: string = new Date().toISOString()): { id: string; workspace_id: string }[] {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return [];
  const windowEnd = new Date(nowMs + CONSENT_EXPIRING_DAYS * 86_400_000).toISOString();
  return ensureDb()
    .prepare(
      `SELECT pe.id, pe.workspace_id FROM pipeline_entries pe
        WHERE pe.consent_expires_at IS NOT NULL
          AND pe.consent_expires_at > ?
          AND pe.consent_expires_at <= ?
          AND pe.anonymized_at IS NULL
          AND pe.consent_given_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM consent_events ce
             WHERE ce.entry_id = pe.id AND ce.kind = 'expiring_notified'
          ) -- tenancy:global`
    )
    .all(nowIso, windowEnd) as { id: string; workspace_id: string }[];
}

/** CAS-claim the pre-expiry notice: insert `expiring_notified` iff the row is still
 *  in the expiring window and has no such event. IMMEDIATE so two clock ticks cannot
 *  both pass the read. Returns the entry on a won claim, null otherwise. */
export function claimConsentExpiryNotice(
  entryId: string,
  nowIso: string = new Date().toISOString(),
  workspaceId: string = DEFAULT_WORKSPACE_ID,
): PipelineEntry | null {
  const db = ensureDb();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return null;
  const tx = db.transaction((): PipelineEntry | null => {
    const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(entryId, workspaceId) as PipelineRow | undefined;
    if (!row) return null;
    const already = db
      .prepare(`SELECT 1 AS ok FROM consent_events WHERE entry_id = ? AND workspace_id = ? AND kind = 'expiring_notified' LIMIT 1`)
      .get(entryId, workspaceId) as { ok: number } | undefined;
    const snap = {
      givenAt: row.consent_given_at ?? null,
      expiresAt: row.consent_expires_at ?? null,
      anonymizedAt: row.anonymized_at ?? null,
    };
    if (!consentNeedsExpiryNotice(snap, nowMs, Boolean(already))) return null;
    logConsentEvent(db, entryId, "expiring_notified", "pre-expiry reminder", workspaceId);
    return rowToEntry(row);
  });
  return tx.immediate();
}

// ---- Automation helpers (Phase 15) ----------------------------------------

// SINGLE SOURCE for the "don't stomp a fresh screening decision" window. Task 7
// (the policy pass) must never override a screening decision made within this many
// hours; `recentScreening` below flags entries with a `screening_*` event newer than
// the cutoff so the pass skips them. The Python boundary (automation.evaluate_entry)
// only receives the opaque `recentScreening` boolean and documents this contract —
// it cannot see the number — so this constant is the one place the window is defined.
export const SCREENING_OVERRIDE_GUARD_HOURS = 24;

/** How many active entries ONE automation pass may hydrate — the stated bound on
 *  `listActiveEntriesForAutomation`, which is the engine's whole input.
 *
 *  It read every tenant's every active entry with no LIMIT, on a heartbeat. That is the
 *  unbounded-fan-in shape: the array, the enriching `screening%` event scan, and the
 *  per-entry Python evaluation downstream all grow with the largest install on the box,
 *  and the failure mode is a heartbeat that gets slower until it overlaps itself.
 *
 *  2000 is chosen to be far above a real single-tenant board (the demo corpus is dozens;
 *  a busy team runs hundreds) and far below the point where one pass is a memory event —
 *  i.e. it should never bind in practice, and when it does, the `console.warn` at the
 *  call site is the signal that this install needs a paginated or per-tenant pass rather
 *  than a bigger number here.
 *
 *  The cost of it binding, stated plainly: the pass is GLOBAL and the cap is shared, so a
 *  tenant with a very large board can crowd a small one out of a single pass. The
 *  oldest-waiting-first ordering bounds that to one pass — a crowded-out entry ages and
 *  sorts ahead next time — but it does not eliminate it. A genuinely multi-tenant
 *  deployment wants a per-tenant pass, which is a scheduler change, not a constant. */
export const AUTOMATION_PASS_ENTRY_CAP = 2000;

// `workspaceId` used to be widened in here because PipelineEntry didn't carry it —
// that local workaround is what proved the base type should. It now comes from
// PipelineEntry itself; this type only adds the two automation-pass derivations.
/** `agingTier` is resolved in TS from the board's stage-role SLA on the entry's OWN
 *  workspace axis (aging-policy.ts) — the policy pass writes its feed alerts from it
 *  instead of re-deriving a flat, stage-blind cut in Python. */
/** `advanceDeclined`: a person declined a queued policy advance during this stage stint
 *  (approval-kinds.ts ADVANCE_DECLINED_DETAIL). The policy then holds instead of proposing
 *  the same move again; a stage move starts a new stint and clears it. */
export type AutomationEntry = PipelineEntry & { daysInStage: number; recentScreening: boolean; agingTier: AgingTier; advanceDeclined?: boolean };

export function getPipelineEntry(id: string, workspaceId: string = DEFAULT_WORKSPACE_ID): PipelineEntry | null {
  const db = ensureDb();
  const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined;
  return row ? rowToEntry(row) : null;
}

/** Batch getPipelineEntry: one chunked IN-query (same pattern as entryIdsWithEvent)
 *  instead of a point SELECT per id. Returns a keyed map so a missing/foreign-tenant
 *  id is explicit per key — callers holding many ids (bulk invite) must not loop the
 *  singular read. */
export function getPipelineEntriesByIds(ids: readonly string[], workspaceId: string = DEFAULT_WORKSPACE_ID): Map<string, PipelineEntry> {
  const out = new Map<string, PipelineEntry>();
  if (ids.length === 0) return out;
  const db = ensureDb();
  for (const part of chunk([...ids], SQL_IN_CHUNK)) {
    const placeholders = part.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT * FROM pipeline_entries WHERE id IN (${placeholders}) AND workspace_id = ?`)
      .all(...part, workspaceId) as PipelineRow[];
    for (const row of rows) out.set(row.id, rowToEntry(row));
  }
  return out;
}

/** The pipeline entry a dev-case SUBMISSION was promoted into, or null when it has not
 *  been promoted yet — the REVERSE of the link `promoteSubmission` writes.
 *
 *  ONE THREAD (gap 4). The voice screen can only be minted for a pipeline entry, so
 *  "does this assignment candidate already have a screen?" and "which entry do I mint
 *  one for?" both reduce to this one read. It deliberately adds NO column: the forward
 *  link `pipeline_entries.dev_submission_id` already exists (written at promote,
 *  backfilled onto an entry the candidate already had), so the reverse direction is an
 *  index lookup, not new state that could disagree with the forward one.
 *
 *  Same column-first / legacy-prefix-second contract as `submissionIdForEntry`
 *  (devcase-identity.ts), expressed in SQL because the alternative is loading the whole
 *  board to filter it in JS: match the column, or the pre-milestone `ds-<submissionId>`
 *  candidate id those rows still carry. The ORDER BY prefers a real column match, so a
 *  legacy row can never outrank the entry that actually names this submission.
 *
 *  Workspace-scoped even though submission ids are globally unique: the caller resolves
 *  the tenant from the SUBMISSION row and must not be handed another team's entry. */
export function findEntryByDevSubmission(
  submissionId: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): PipelineEntry | null {
  const id = (submissionId ?? "").trim();
  if (!id) return null;
  const row = ensureDb()
    .prepare(
      `SELECT * FROM pipeline_entries
        WHERE workspace_id = ? AND (dev_submission_id = ? OR candidate_id = ?)
        ORDER BY (dev_submission_id = ?) DESC, created_at DESC
        LIMIT 1`
    )
    .get(workspaceId, id, `${LEGACY_SUBMISSION_CANDIDATE_PREFIX}${id}`, id) as PipelineRow | undefined;
  return row ? rowToEntry(row) : null;
}

/** Read-time consent gate for a candidate's saved-analysis PII (bug-ui-scan-2026-07-09
 *  privacy-consent-provenance #3): does the pipeline entry linked to this candidate_label
 *  currently WITHHOLD PII (consent expired, or already anonymized)? Matched on the
 *  NORMALIZED label (LOWER(TRIM(...)), workspace-scoped) — the exact canonical linkage
 *  anonymizeEntry uses to scrub analyses — so /api/analyses/[slug] can scrub the CV
 *  payload SYNCHRONOUSLY in the window between consent-expiry and the deferred sweep,
 *  rather than serving the full CV until the sweep happens to run. Withholds if ANY
 *  linked entry withholds: the same GDPR-safe over-scrub direction finding #2 documents
 *  for the exact-label same-tenant namesake collision (read-time hiding is non-destructive
 *  and reversible, unlike an over-scrub write). No linked entry ⇒ false (a recruiter-
 *  uploaded analysis carries no pipeline consent lifecycle to enforce). */
export function candidateLabelWithholdsPii(
  candidateLabel: string | null,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  nowMs: number = Date.now(),
): boolean {
  const labelKey = (candidateLabel ?? "").trim().toLowerCase();
  if (!labelKey) return false;
  const rows = ensureDb()
    .prepare(
      `SELECT consent_given_at, consent_expires_at, anonymized_at
         FROM pipeline_entries WHERE LOWER(TRIM(candidate_label)) = ? AND workspace_id = ?`
    )
    .all(labelKey, workspaceId) as { consent_given_at: string | null; consent_expires_at: string | null; anonymized_at: string | null }[];
  if (rows.length === 0) return false;
  return rows.some((r) =>
    consentWithholdsPii({ givenAt: r.consent_given_at, expiresAt: r.consent_expires_at, anonymizedAt: r.anonymized_at }, nowMs)
  );
}

/** The owning team of an entry — a by-id point read on a globally-unique PK. Lets a
 *  token-driven flow with no session workspace (the interview-complete scorecard, resolved
 *  by the session's CSPRNG token) derive the entry's tenant to scope its own writes. */
export function getEntryWorkspace(id: string): string {
  const row = ensureDb().prepare(`SELECT workspace_id FROM pipeline_entries WHERE id = ?`).get(id) as { workspace_id?: string } | undefined;
  return row?.workspace_id ?? DEFAULT_WORKSPACE_ID;
}

/** Active entries enriched with daysInStage + whether a screening decision is newer than
 *  SCREENING_OVERRIDE_GUARD_HOURS (the recentScreening guard, Task 7 input). */
// GLOBAL sweep: the ONE automation engine processes EVERY team's active entries in a
// single pass (like the tasks runner + reminder/GDPR sweeps). Each entry carries its
// workspace_id so the caller's per-entry writes (actOnPipelineEntry/setApproval/… taking
// entry.workspaceId) stay tenant-scoped; the enumeration itself must span teams, so both
// reads are tagged `-- tenancy:global` (exempted in pipeline-{tenancy,events-tenancy}.test).
export function listActiveEntriesForAutomation(limit: number = AUTOMATION_PASS_ENTRY_CAP): AutomationEntry[] {
  const db = ensureDb();
  const cap = Math.max(1, Math.min(Math.floor(limit), AUTOMATION_PASS_ENTRY_CAP));
  const rows = db
    .prepare(
      // BOUNDED, and the ORDER BY is what makes the bound defensible. Unbounded, this
      // hydrated EVERY tenant's every active entry into one array on a heartbeat tick;
      // with a LIMIT and no ORDER BY it would have returned an arbitrary slice, so a
      // candidate could sit outside the window forever while a newer one was processed
      // on every pass. Oldest-waiting-first (stage_changed_at, then created_at, then the
      // PK as the tiebreak that makes the order TOTAL) means the truncated tail is
      // always the entries that have waited least, and an entry that misses one pass has
      // aged and is nearer the front on the next — starvation-free by construction.
      //
      // Cross-tenant by design (`-- tenancy:global`, like the GDPR and tasks sweeps): the
      // ONE automation engine serves every team, and the ordering column is neutral, so
      // the cap is shared on waiting time rather than on tenant identity. Callers that
      // want their own team's slice filter AFTER (tasks.ts) — see the cap constant for
      // what that costs and why the number is set where it is.
      `SELECT id, candidate_id, candidate_label, archetype, role_family, job_id, job_title,
              stage, match_score, status, approval_kind, approval_detail, created_at, stage_changed_at,
              intake_degraded, intake_degraded_reason, workspace_id, population
       FROM pipeline_entries WHERE status = 'active' -- tenancy:global
       ORDER BY stage_changed_at ASC, created_at ASC, id ASC
       LIMIT ?`
    )
    .all(cap) as (PipelineRow & { workspace_id: string })[];
  if (rows.length === cap) {
    // Truncation is an OPERATOR fact, not a silent degradation: at the cap the pass is
    // no longer seeing the whole board, and the install has outgrown a single-pass
    // sweep. Logged rather than thrown — a partial pass is still the right behaviour,
    // and a heartbeat that refused to run would be strictly worse.
    console.warn(
      `[pipeline:automation] active-entry read hit its ${cap}-row cap — this pass is processing the ${cap} longest-waiting entries and the rest roll to the next pass.`
    );
  }
  const cutoff = new Date(Date.now() - SCREENING_OVERRIDE_GUARD_HOURS * 3600 * 1000).toISOString();
  const recent = new Set(
    (
      db
        .prepare(`SELECT DISTINCT entry_id FROM pipeline_events WHERE kind LIKE 'screening%' AND created_at > ? -- tenancy:global`)
        .all(cutoff) as { entry_id: string }[]
    ).map((r) => r.entry_id)
  );
  // Entries whose last event of this kind is a person's decline of a queued advance; the
  // per-row comparison against stage_changed_at below scopes it to the CURRENT stint.
  const declinedAt = new Map(
    (
      db
        .prepare(
          `SELECT entry_id, MAX(created_at) AS at FROM pipeline_events WHERE kind = 'screening_hold' AND detail LIKE ? AND entry_id IS NOT NULL GROUP BY entry_id -- tenancy:global`
        )
        .all(`${ADVANCE_DECLINED_DETAIL}%`) as { entry_id: string; at: string }[]
    ).map((r) => [r.entry_id, r.at] as const)
  );
  // One aging clock: each entry's tier is resolved on ITS OWN workspace's axis (the
  // sweep is cross-tenant, so a composed "Tech round" column in one team must age at
  // the interview SLA there and nowhere else). One axis read per workspace per pass.
  const axisByWorkspace = new Map<string, readonly StageDef[]>();
  const axisFor = (ws: string): readonly StageDef[] => {
    let axis = axisByWorkspace.get(ws);
    if (!axis) {
      axis = getPipelineAxis(ws).stages;
      axisByWorkspace.set(ws, axis);
    }
    return axis;
  };
  return rows.map((r) => {
    const days = r.stage_changed_at ? Math.floor((Date.now() - Date.parse(r.stage_changed_at)) / 86_400_000) : 0;
    // workspaceId comes from rowToEntry now — it used to be re-read here because
    // PipelineEntry didn't carry it.
    const tier = agingTier(r.stage, r.stage_changed_at ? days : null, axisFor(r.workspace_id));
    const declined = declinedAt.get(r.id);
    const advanceDeclined = declined !== undefined && (!r.stage_changed_at || declined >= r.stage_changed_at);
    return { ...rowToEntry(r), daysInStage: days, recentScreening: recent.has(r.id), agingTier: tier, advanceDeclined };
  });
}

/** Fill an entry's missing match score (AUTO1 — the auto-score sweep). FILL-ONLY:
 *  the WHERE clause refuses to clobber a score already present (entry creation,
 *  a recruiter's re-file), so the sweep can never overwrite a human-era value. */
export function setEntryMatchScore(entryId: string, score: number, workspaceId: string = DEFAULT_WORKSPACE_ID): boolean {
  const db = ensureDb();
  const res = db
    .prepare(`UPDATE pipeline_entries SET match_score=?, updated_at=? WHERE id=? AND match_score IS NULL AND workspace_id=?`)
    .run(score, new Date().toISOString(), entryId, workspaceId);
  return res.changes > 0;
}

/** The score-provenance lookup's SQL for `n` entry ids (exported so the index test
 *  plans the real statement, not a copy). `+workspace_id` keeps the planner off the
 *  workspace index (it would walk every event the tenant wrote) and on
 *  idx_pipeline_events_entry; the tenant filter still applies, row by row. */
export function scoredAtSql(n: number): string {
  return `SELECT entry_id, MIN(created_at) AS at FROM pipeline_events
          WHERE kind = 'scored' AND +workspace_id = ? AND entry_id IN (${new Array(n).fill("?").join(",")})
          GROUP BY entry_id`;
}

/** When each named entry's stored match score was filled AFTER the add: the
 *  earliest `scored` event per entry (entry-scoring.ts logs one beside every
 *  setEntryMatchScore write that wins; nothing else writes match_score after the
 *  insert). An entry absent from the map had its score stamped at add time, or has
 *  none. One chunked read per call, workspace-scoped. */
export function scoredAtByEntryIds(ids: readonly string[], workspaceId: string = DEFAULT_WORKSPACE_ID): Map<string, string> {
  const out = new Map<string, string>();
  const unique = [...new Set(ids.filter((id) => typeof id === "string" && id !== ""))];
  if (unique.length === 0) return out;
  const db = ensureDb();
  for (const part of chunk(unique, SQL_IN_CHUNK)) {
    const rows = db
      .prepare(scoredAtSql(part.length))
      .all(workspaceId, ...part) as Array<{ entry_id: string; at: string | null }>;
    for (const r of rows) if (r.at) out.set(r.entry_id, r.at);
  }
  return out;
}

/** Set/clear a pending approval without a stage change (Task 1 hold, Task 5 scorecard gate). */
/** Set (or clear) the pending approval on an entry.
 *
 *  `opts.expectedApprovalKind` is the same compare-and-swap `actOnPipelineEntry`
 *  offers, for the callers that DECIDE from a snapshot and then write after a
 *  slow hop. Two of them do: extendDraftedOffer clears the approval only after
 *  `await dispatchOffer(...)` (a comms round trip), and the hybrid-handoff path
 *  arms the calendar gate after `await humanActor()` + the plan read. Both used a
 *  bare UPDATE, so a human who resolved the approval during that gap had their
 *  decision silently overwritten by a stale one. `undefined` = the caller did not
 *  snapshot it (the automation writers that RAISE an approval) → not checked;
 *  `null` is a real expectation ("no pending approval when I decided").
 *
 *  Returns whether the write applied — false means the precondition failed and
 *  the caller must answer the conflict rather than claim success.
 *
 *  SILENT MUTATION, CLOSED. Raising an approval parks a candidate behind a human
 *  click on the path to a hire, and until now it wrote NOTHING to `pipeline_events`
 *  — so the one state change that says "this person is waiting on a person" was
 *  invisible to the activity feed, to the decision log and to any audit of how long
 *  anybody waited. It now records an `approval_set` row in the SAME transaction as
 *  the UPDATE, so the entry and its event can never disagree about whether the gate
 *  was raised.
 *
 *  CLEARING writes no row, deliberately: every path that clears an approval is a
 *  decision that already logs its own event (`actOnPipelineEntry`'s accept/reject,
 *  `setPipelineEntryStage`'s `moved`, the offer dispatch's own marker), so a second
 *  row would double-count one moment in the audit trail.
 *
 *  The event carries NO actor: this store has no request identity and inventing one
 *  — defaulting to the operator, to "human" — would manufacture exactly the
 *  accountability the actor column exists to make real (guardrail G3, core.ts:601).
 *  A caller that knows who clicked records that through its own marker. */
export function setApproval(
  entryId: string,
  approvalKind: ApprovalKind | null,
  approvalDetail: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  // `expectedStage` is the stage half of the same compare-and-swap, for a caller whose
  // decision is older than the write (the policy pass queuing an advance it decided
  // against a snapshot): a moved entry gets no approval claiming a move from a stage it left.
  opts?: { expectedApprovalKind?: ApprovalKind | null; expectedStage?: string }
): boolean {
  const db = ensureDb();
  // `IS` rather than `=`: the expectation is legitimately NULL ("no approval was
  // pending"), and `approval_kind = NULL` is never true in SQL.
  const guarded = opts?.expectedApprovalKind !== undefined;
  const stageGuarded = opts?.expectedStage !== undefined;
  // read → write in ONE transaction, taken with `.immediate()` (the write lock at
  // BEGIN) exactly as setPipelineEntryStage does: the SELECT below feeds the event
  // row, and a deferred tx would let another connection move the entry between the
  // two statements. Synchronous throughout — an await here would silently destroy
  // the atomicity (eslint `no-restricted-syntax` bans one).
  const tx = db.transaction((): boolean => {
    const row = db
      .prepare(`SELECT candidate_label, job_title, archetype, stage FROM pipeline_entries WHERE id = ? AND workspace_id = ?`)
      .get(entryId, workspaceId) as
      | { candidate_label: string; job_title: string | null; archetype: string | null; stage: string }
      | undefined;
    const res = db
      .prepare(
        `UPDATE pipeline_entries SET approval_kind=?, approval_detail=?, updated_at=? WHERE id=? AND workspace_id=?${
          guarded ? ` AND approval_kind IS ?` : ``
        }${stageGuarded ? ` AND stage = ?` : ``}`
      )
      .run(
        approvalKind,
        approvalDetail,
        new Date().toISOString(),
        entryId,
        workspaceId,
        ...(guarded ? [opts?.expectedApprovalKind ?? null] : []),
        ...(stageGuarded ? [opts?.expectedStage] : [])
      );
    if (res.changes === 0) {
      if (guarded || stageGuarded) {
        console.warn(
          `[pipeline:approval] skipped approval write for entry ${entryId}: approval changed under a stale decision (decided at '${opts?.expectedApprovalKind ?? "none"}').`
        );
      }
      return false;
    }
    if (approvalKind !== null) {
      // ⚠ A NEW EVENT KIND OWES THREE REGISTRATIONS, and they are NOT in this file's
      // change scope — they are listed here so the next reader does not have to
      // rediscover them from a red build:
      //   1. `DECISION_META.approval_set` in app/_lib/decision-attribution.ts —
      //      derived-from-source guard: decision-attribution.test.ts scans every
      //      `recordEvent(db, { … kind: "…" })` literal and fails on an unmapped one
      //      (an unmapped kind badges UNKNOWN, is in neither log filter, and counts in
      //      no rollup). It is a HUMAN decision: a person raising a gate.
      //   2. `EVENT_KINDS` + its `EVENT_CATALOG` glyph in
      //      app/features/hiring/pipeline/pipelineEventCatalog.ts — the same test pins
      //      the two maps set-equal in both directions.
      //   3. `pipeline.events.approval_set` in ALL FOUR messages/*.json — the catalog
      //      test asserts set-equality PER LOCALE, so a verb in three of them is red.
      // `journey.events.approvalSet` already exists, so the journey board renders this
      // row today; it is the activity feed and the decision log that still owe a verb.
      recordEvent(db, {
        entryId,
        candidateLabel: row?.candidate_label ?? null,
        jobTitle: row?.job_title ?? null,
        archetype: row?.archetype ?? null,
        kind: "approval_set",
        toStage: row?.stage ?? null,
        // WHICH gate was raised. `pipeline_events` has no structured payload column,
        // so the kind is encoded in `detail` behind a stable prefix and decoded by
        // app/_lib/journey/project.ts (APPROVAL_SET_DETAIL_PREFIX), whose test reads
        // THIS file's source so the two literals cannot drift. The approval's own
        // payload (`approvalDetail`) stays on the entry row — it can be a whole
        // recommendation blob and the event log is not where it belongs.
        detail: `approval:${approvalKind}`,
        workspaceId,
      });
    }
    return true;
  });
  return tx.immediate();
}

export function recordAutomationEvent(
  entryId: string,
  kind: string,
  detail?: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
  // UAT LUC-ANA-4 — the acting engine ("auto:screen-wave") or the person whose click
  // produced this marker ("human:<Name>"). Optional: most automation markers are written
  // by the scheduler with no request identity, and NULL says so honestly.
  actorRef?: string | null
): void {
  const db = ensureDb();
  const row = db
    .prepare(`SELECT candidate_label, job_title, archetype, stage FROM pipeline_entries WHERE id = ? AND workspace_id = ?`)
    .get(entryId, workspaceId) as { candidate_label: string; job_title: string | null; archetype: string | null; stage: string } | undefined;
  recordEvent(db, {
    entryId,
    candidateLabel: row?.candidate_label ?? null,
    jobTitle: row?.job_title ?? null,
    archetype: row?.archetype ?? null,
    kind,
    toStage: row?.stage ?? null,
    detail: detail ?? null,
    actor: actorRef ?? null,
  });
}

// LEGACY WRITER, no door calls it since the Q1 ruling (2026-11-09): a failed must-have now
// files a HELD entry behind the `decision` approval (knockout-hold.ts, application-filing.ts
// `hold`) and a person confirms or clears it. Kept because the `ko_declined` rows it wrote
// before that stay readable (analytics, the activity feed, the 30-day contact sweep below),
// and its pins (ko-decline-tenancy, ko-decline-retention) still exercise those readers.
// The text below describes the pre-Q1 design these rows came from.
//
// E2 (Erika gap) — auditable knockout discards. A KO-failed application creates
// NO pipeline entry (deliberate: a mis-tapped eligibility toggle must not mint a
// terminal row the candidate can never retry past), so without this the discard
// vanished without a trace — the exact silent auto-discard the fairness story
// forbids. Logged as an entry-less `ko_declined` pipeline event carrying the
// applicant's display name, the role, and WHICH gates failed, so the decision log
// and per-channel funnel analytics can count and inspect every discard. The
// contact address is deliberately NOT recorded — no entry was created, so no
// deliverable identity should be retained for a declined applicant.
//
// Tenant (P1): `workspaceId` is REQUIRED, deliberately un-defaulted. This event is
// entry-less, so recordEvent's usual "derive the tenant from the linked entry"
// fallback cannot fire and an omitted tenant would silently land in the DEFAULT
// workspace — which both zeroes every other team's "turned away at the gate"
// metric (the analytics read IS workspace-scoped) and bleeds their applicants'
// names + role titles into the default team's activity feed. Callers hold the
// opening's workspace already; make them pass it.
/** How long the address, name and letter of an entry-less KO decline are kept (ADR 0019).
 *  Storage limitation, not a tunable: deliberately no env override. The letter quotes this
 *  number to the applicant, so it is passed from here, never re-typed. */
export const KO_DECLINE_CONTACT_RETENTION_DAYS = 30;
const KO_DECLINE_DETAIL_MAX = 200;
export function recordKnockoutDecline(input: {
  candidateLabel: string | null;
  jobTitle: string | null;
  channel: string;
  failedKoIds: readonly string[];
  workspaceId: string;
}): void {
  const db = ensureDb();
  const detail = `knockout declined via ${input.channel} — failed: ${input.failedKoIds.join(", ")}`;
  recordEvent(db, {
    entryId: null,
    candidateLabel: (input.candidateLabel ?? "").trim() || null,
    jobTitle: input.jobTitle,
    kind: "ko_declined",
    detail: detail.length > KO_DECLINE_DETAIL_MAX ? `${detail.slice(0, KO_DECLINE_DETAIL_MAX - 1)}…` : detail,
    workspaceId: input.workspaceId,
  });
}

/** True if an event of this kind was EVER logged for the entry (unbounded). Used
 *  to make a real-world side effect idempotent across a multi-day window — e.g. a
 *  cached outreach draft (7-day prompt-cache TTL) must not re-deliver, where the
 *  per-day hasEventToday would let a resend slip through after midnight. */
export function hasEvent(entryId: string, kind: string, workspaceId: string = DEFAULT_WORKSPACE_ID): boolean {
  const db = ensureDb();
  return !!db
    .prepare(`SELECT 1 FROM pipeline_events WHERE entry_id=? AND kind=? AND workspace_id=? LIMIT 1`)
    .get(entryId, kind, workspaceId);
}

// Per-day alert dedup is bucketed by the BUSINESS timezone, not UTC: kp serves the
// Czech market (CET/CEST), and bucketing by UTC midnight reset "once per day" at
// ~01:00–02:00 local, so an aging/stale/fairness alert could fire twice in a single
// local evening. Intl handles DST. Override the zone with BUSINESS_TZ.
const BUSINESS_TZ = process.env.BUSINESS_TZ || "Europe/Prague";
function businessDay(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BUSINESS_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

/** True if an event of this kind for the entry was already logged today (in the
 *  business timezone, BUSINESS_TZ) — alert dedup. Compares the local-date of the
 *  most recent matching event to today's local-date, so the once-per-day window
 *  aligns with the operator's day rather than UTC midnight. */
export function hasEventToday(entryId: string, kind: string, workspaceId: string = DEFAULT_WORKSPACE_ID): boolean {
  const db = ensureDb();
  const row = db
    .prepare(`SELECT created_at FROM pipeline_events WHERE entry_id=? AND kind=? AND workspace_id=? ORDER BY created_at DESC LIMIT 1`)
    .get(entryId, kind, workspaceId) as { created_at: string } | undefined;
  return !!row && businessDay(row.created_at) === businessDay(new Date().toISOString());
}

/** True if an event of this kind was logged for the entry during its CURRENT stage
 *  stint — at or after `stageChangedAt`. The aging-alert dedupe (once per stint per
 *  tier): a stalled candidate used to get a fresh alert row every business day under
 *  hasEventToday, burying the feed. An entry with no recorded stage change is one
 *  stint for its whole life. ISO-8601 UTC strings compare in time order as text, and
 *  every writer here stamps with `toISOString()`. */
export function hasEventSinceStageChange(
  entryId: string,
  kind: string,
  stageChangedAt: string | null,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): boolean {
  const row = ensureDb()
    .prepare(`SELECT 1 FROM pipeline_events WHERE entry_id=? AND kind=? AND workspace_id=? AND created_at >= ? LIMIT 1`)
    .get(entryId, kind, workspaceId, stageChangedAt ?? "");
  return !!row;
}

export type PipelineAction = "accept" | "reject" | "approve_event";

/** The column an advance lands on: the NEXT one along THIS workspace's board.
 *
 *  Every advance used to walk the compile-time PIPELINE_STAGES, which answers a
 *  different question the moment a workspace composes its own axis (Settings →
 *  Hiring): a candidate standing on a column that list does not contain indexed to
 *  -1, and `PIPELINE_STAGES[min(-1 + 1, 4)]` is the FIRST canonical stage — so
 *  "advance" walked them BACKWARD to the front of the funnel and wrote an
 *  `advanced` event naming a column their board may not even draw.
 *
 *  An off-axis stage (a retired column, a legacy row) has no "next" to resolve, so
 *  the entry stays put and the caller's no-move branch handles it: we never guess a
 *  destination for somebody nobody has re-classified yet (the roleOf doctrine). */
function nextStageOnAxis(stage: string, axis: readonly StageDef[]): string {
  const i = stageIndex(stage, axis);
  if (i < 0) return stage;
  return axis[Math.min(i + 1, axis.length - 1)]?.id ?? stage;
}

/** Apply a pipeline action. The read→compute→write runs inside an IMMEDIATE
 *  transaction (idea-b6310b92): the write lock is taken at BEGIN, so a write
 *  from another connection (offers-store, schedule-store, a second process)
 *  cannot land between the SELECT and the UPDATE — the classic lost-update
 *  where a stale automated 'advance' clobbers a human correction.
 *
 *  `opts.expectedStage` is the optimistic-CAS half for callers whose DECISION
 *  is older than the write (the automation pass snapshots entries, spawns
 *  Python for seconds, then applies): when the row's stage no longer matches
 *  what the decision was computed from, the action is SKIPPED and null is
 *  returned — a policy verdict about a stage the entry is no longer in must
 *  not be applied to whatever stage it is in now.
 *
 *  `opts.outcome` is the only way onto the terminal column: the terminal stage is
 *  outcome-bearing (an accepted offer), so an accept / screening_review whose one-column
 *  advance would LAND on the column with the terminal role is refused (null, nothing
 *  written) unless the caller declares the outcome. approve_event never lands there. */
export function actOnPipelineEntry(
  id: string,
  action: PipelineAction,
  detail?: string,
  // `actor` drives audit attribution: a policy/automation caller passes "system"
  // so the event kind records auto_advanced/auto_rejected; the human routes
  // default to "human" and keep advanced/rejected. Before this split every
  // advance — recruiter click included — landed as one kind the analytics
  // attributed to automation, and policy rejects wrote BOTH rejected (human)
  // and auto_rejected (auto), double-counting in momentum and the rollup.
  // UAT LUC-ANA-4 — `actorRef` is the IDENTITY behind that class, in the decision-chain
  // vocabulary ("human:Petra Nováková" / "auto:sim"), written to pipeline_events.actor so
  // the log row and the seal emitted beside it name the same actor. Server-derived by the
  // caller (humanActor() in operator-approver.ts); omitted ⇒ NULL ⇒ "not identified",
  // never a defaulted person (guardrail G3).
  opts?: { expectedStage?: string; expectedApprovalKind?: ApprovalKind | null; actor?: "human" | "system"; actorRef?: string | null; outcome?: "offer_accepted"; inputs?: Record<string, number> },
  workspaceId: string = DEFAULT_WORKSPACE_ID
): PipelineEntry | null {
  const db = ensureDb();
  // THIS workspace's board, resolved once BEFORE the transaction opens (the
  // decision-config store is a separate connection — rematchSourceEntry does the
  // same). Every stage move below walks it instead of the compile-time list.
  const axis = getPipelineAxis(workspaceId).stages;
  // The stage this entry stood on when the transaction opened, captured from
  // INSIDE the tx (the only place that read is authoritative) and consumed by
  // notifyStageEntered after the commit. Stays null when nothing was written.
  let fromStage: string | null = null;
  const tx = db.transaction((): PipelineEntry | null => {
  const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined;
  if (!row) return null;
  if (opts?.expectedStage !== undefined && row.stage !== opts.expectedStage) {
    console.warn(
      `[pipeline:act] skipped stale ${action} for entry ${id}: decided at stage '${opts.expectedStage}', row is now '${row.stage}'.`
    );
    return null;
  }
  // CAS half #2 (idea-b6310b92 / bug-ui-scan §hiring-automation #1): the automation
  // snapshot also captured approval_kind, but the stage-only guard above misses a
  // human who QUEUES a review DURING the seconds-long Python hop — that changes
  // approval_kind WITHOUT changing stage, so a stale system decision waves through
  // and either clears the fresh gate to NULL or (screening_review) auto-consumes it
  // into the calendar. Fail closed: if the approval state moved under a stale
  // decision, skip and yield to the human. `undefined` = the caller didn't snapshot
  // it (human routes) → not checked; `null` is a real expectation ("no pending
  // approval when I decided") that a mid-hop approval must not be allowed to violate.
  if (opts?.expectedApprovalKind !== undefined && (row.approval_kind ?? null) !== opts.expectedApprovalKind) {
    console.warn(
      `[pipeline:act] skipped ${action} for entry ${id}: approval changed under a stale decision (decided at '${opts.expectedApprovalKind ?? "none"}', row is now '${row.approval_kind ?? "none"}').`
    );
    return null;
  }
  // An accept must never RESURRECT a terminal candidate (rejected/declined/rematched)
  // by advancing their stage (a stale offer/schedule link, a decision on a closed entry
  // would flip them to Hired and fire onboarding). A reject is NOT idempotent either: a
  // repeat wrote another 'rejected' event (and was lettered/mirrored again), and on a
  // 'declined' entry it overwrote the candidate's own decision. A reject ratifying a
  // queued rejection_review is on an ACTIVE row, so it is unaffected. (Hired keeps
  // status 'active', so a re-accept of a Hired entry still reaches the no-op below.)
  if ((action === "accept" || action === "reject") && isTerminalEntryStatus(row.status)) {
    console.warn(`[pipeline:act] skipped ${action} for terminal entry ${id} (status '${row.status}').`);
    return null;
  }
  // A HIRED entry is the exception to "an active row is unaffected": it keeps status
  // 'active' on the terminal-role stage, so the status guard above never sees it and a
  // reject ran the full path (seal, rejection letter, ATS candidate.rejected). Refused
  // here — operator decision on ask 68bb3639: "refuse reject on Hired (409 at both
  // doors)". Rescinding a hire becomes its own explicit action later. Only `reject` is
  // refused; a re-accept still reaches the no-op below. The terminal stage is resolved
  // from this workspace's axis by role, never by the name "Hired".
  if (action === "reject" && stageHasRole(row.stage, "terminal", axis)) {
    console.warn(`[pipeline:act] refused reject for entry ${id}: it stands on the terminal stage '${row.stage}' (hired).`);
    return null;
  }
  const now = new Date().toISOString();
  fromStage = row.stage;
  const meta = {
    entryId: id,
    candidateLabel: row.candidate_label,
    jobTitle: row.job_title,
    archetype: row.archetype,
    fromStage: row.stage,
    // Rides every event this action writes, so a decision and its stage move are
    // attributed to one actor rather than to two different levels of detail.
    actor: opts?.actorRef ?? null,
  };

  // A human decision may carry a free-text reason (DEC4). The detail/display
  // plumbing already existed end-to-end (route forwards body.detail; DecisionLog
  // renders d.detail) — accept/reject just never recorded it, so every human
  // advance/reject landed in the auditable log with a blank reason. Now the
  // optional reason rides the event. (approve_event keeps using detail as the slot.)
  const decisionNote = detail && detail.trim() ? detail.trim() : null;
  const auto = opts?.actor === "system";
  const guardTerminal = (next: string): boolean => {
    if (next === row.stage || opts?.outcome === "offer_accepted" || !stageHasRole(next, "terminal", axis)) return false;
    console.warn(
      `[pipeline:act] refused ${action} for entry ${id}: '${row.stage}' -> '${next}' would land on the terminal stage without an offer outcome.`
    );
    return true;
  };
  if (action === "reject") {
    db.prepare(`UPDATE pipeline_entries SET status='rejected', approval_kind=NULL, updated_at=? WHERE id=? AND workspace_id=?`).run(now, id, workspaceId);
    recordEvent(db, { ...meta, kind: auto ? "auto_rejected" : "rejected", toStage: row.stage, detail: decisionNote });
  } else if (action === "approve_event") {
    // A rejected/declined entry is terminal — a stale/reused schedule token must not
    // re-activate its approval or write a 'scheduled' event for a closed-out
    // candidate. (Hired keeps status 'active', so a legitimate reschedule still works.)
    if (isTerminalEntryStatus(row.status)) return null;
    // Honor a slot override (the shared calendar lets you move a candidate's
    // proposed time); fall back to the originally-proposed slot.
    const slot = detail && detail.trim() ? detail.trim() : row.approval_detail;
    // Scheduling advances the candidate onto the evaluation column, but must never
    // move backward: a stale or reused schedule link confirmed after the candidate
    // already reached Offer/Hired records the slot without regressing their stage.
    // The destination is THIS board's screening gate (the first stage where a real
    // look happens, by ROLE) — on the default axis that IS "Interview", but a
    // workspace that replaced that column would otherwise have every confirmed slot
    // park its candidate on a stage the board does not draw.
    const gateIdx = screeningGateIndex(axis);
    const curIdx = stageIndex(row.stage, axis);
    let toStage = curIdx > gateIdx ? row.stage : axis[gateIdx]?.id ?? row.stage;
    // On an axis with neither an interview nor an offer column the gate IS the terminal
    // column; a confirmed slot is not an outcome, so the candidate keeps their stage (the
    // reschedule path below) and the slot is still recorded.
    if (toStage !== row.stage && stageHasRole(toStage, "terminal", axis)) toStage = row.stage;
    if (toStage !== row.stage) {
      db.prepare(
        `UPDATE pipeline_entries SET stage=?, approval_kind=NULL, approval_detail=NULL, stage_changed_at=?, updated_at=? WHERE id=? AND workspace_id=?`
      ).run(toStage, now, now, id, workspaceId);
    } else {
      // Reschedule / already past Interview: clear the approval but leave
      // stage_changed_at untouched so time-in-stage and time-to-hire stay honest.
      db.prepare(
        `UPDATE pipeline_entries SET approval_kind=NULL, approval_detail=NULL, updated_at=? WHERE id=? AND workspace_id=?`
      ).run(now, id, workspaceId);
    }
    recordEvent(db, { ...meta, kind: "scheduled", toStage, detail: slot });
  } else if (row.approval_kind === "screening_review" && !stageHasRole(row.stage, "entry", axis)) {
    // Accepting an AI screening flows the candidate into interview scheduling:
    // advance a stage AND queue them on the calendar (Schedule tab) with a
    // default proposed slot, so the interviewer can pick a time + open the prep.
    const next = nextStageOnAxis(row.stage, axis);
    if (guardTerminal(next)) return null;
    db.prepare(
      `UPDATE pipeline_entries SET stage=?, approval_kind='calendar', approval_detail=?, stage_changed_at=?, updated_at=? WHERE id=? AND workspace_id=?`
    ).run(next, "Tue 14:00", now, now, id, workspaceId);
    recordEvent(db, { ...meta, kind: auto ? "auto_advanced" : "advanced", toStage: next, detail: decisionNote, inputs: opts?.inputs });
  } else {
    // accept: advance one stage, clear any pending approval. A screening_review queued
    // on an ENTRY-role stage (a policy advance out of the entry column, Q2) lands here:
    // the person is moving a candidate into screening, which is not an interview, so it
    // must not raise the calendar gate the branch above raises for a screened one.
    const next = nextStageOnAxis(row.stage, axis);
    if (guardTerminal(next)) return null;
    if (next !== row.stage) {
      db.prepare(
        `UPDATE pipeline_entries SET stage=?, approval_kind=NULL, approval_detail=NULL, stage_changed_at=?, updated_at=? WHERE id=? AND workspace_id=?`
      ).run(next, now, now, id, workspaceId);
      recordEvent(db, { ...meta, kind: auto ? "auto_advanced" : "advanced", toStage: next, detail: decisionNote, inputs: opts?.inputs });
    } else {
      // Already at the terminal stage (Hired): clear the approval but don't bump
      // stage_changed_at — that timestamp anchors time-to-hire and must not move.
      db.prepare(
        `UPDATE pipeline_entries SET approval_kind=NULL, approval_detail=NULL, updated_at=? WHERE id=? AND workspace_id=?`
      ).run(now, id, workspaceId);
    }
  }
  const updated = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow;
  return rowToEntry(updated);
  });
  // IMMEDIATE: take the write lock at BEGIN (not at first write), so the SELECT
  // above can never read a row another connection is about to change under us.
  const result = tx.immediate();
  // W5-2 (DEVO2) — a rejected "ds-" (promoted-submission) entry auto-feeds the
  // dev-case calibration loop with the ground truth the control room asked a
  // human to re-type. AFTER the transaction (dev_outcomes lives on its own
  // connection) and best-effort: calibration must never fail a reject.
  if (action === "reject" && result && result.status === "rejected") {
    try {
      if (recordPipelineOutcome(result, "rejected")) {
        recordAudit({
          actor: "system",
          action: "outcome_auto_recorded",
          // No candidate label: the audit trail is not an erasure target's home. The
          // outcome key (dev_outcomes' own) is what lets erasure find this row.
          reason: `rejected (predicted ${result.matchScore ?? "—"})`,
          ref: hireOutcomeRef(result),
        });
      }
    } catch (error) {
      console.error("[pipeline:act] outcome auto-record failed", error);
    }
    // W6-4 (VOX1) — a rejected candidate must not keep a live AI-interview
    // credential in their inbox. Best-effort; /connect's terminal-entry guard
    // is the backstop for paths that don't run through here (e.g. decline).
    try {
      revokeOpenInterviewSessions(result.id, result.workspaceId);
    } catch (error) {
      console.error("[pipeline:act] interview-link revoke failed", error);
    }
  }
  // POST-COMMIT arrival hook (see notifyStageEntered). A reject never "arrives"
  // anywhere — it closes the candidate out at the stage they were already on — and
  // the helper's own from/to comparison covers the approval-clearing no-ops.
  if (action !== "reject") notifyStageEntered(result, fromStage, opts?.actorRef ?? null);
  return result;
}

/** A person declines a queued policy advance (Q2): the approval is cleared, the entry
 *  STAYS where it is, and the decline is recorded as a `screening_hold` marker so the
 *  policy does not propose the same move again while the entry stays in this stage
 *  (listActiveEntriesForAutomation reads it as `advanceDeclined`). A reject of the
 *  candidate is a different act and still goes through actOnPipelineEntry.
 *
 *  Compare-and-swap: only a `screening_review` that carries the policy-advance mark, on
 *  the stage the caller read, is cleared; anything else returns null and writes nothing.
 *  IMMEDIATE like every read->write here. */
export function declineQueuedAdvance(
  id: string,
  opts?: { expectedStage?: string; actorRef?: string | null },
  workspaceId: string = DEFAULT_WORKSPACE_ID
): PipelineEntry | null {
  const db = ensureDb();
  const tx = db.transaction((): PipelineEntry | null => {
    const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined;
    if (!row || isTerminalEntryStatus(row.status)) return null;
    if (opts?.expectedStage !== undefined && row.stage !== opts.expectedStage) return null;
    const mark = parsePolicyAdvance(row.approval_kind, row.approval_detail);
    if (!mark) return null;
    const now = new Date().toISOString();
    db.prepare(`UPDATE pipeline_entries SET approval_kind=NULL, approval_detail=NULL, updated_at=? WHERE id=? AND workspace_id=?`).run(now, id, workspaceId);
    recordEvent(db, {
      entryId: id,
      candidateLabel: row.candidate_label,
      jobTitle: row.job_title,
      archetype: row.archetype,
      kind: "screening_hold",
      fromStage: row.stage,
      toStage: row.stage,
      detail: ADVANCE_DECLINED_DETAIL,
      actor: opts?.actorRef ?? null,
      createdAt: now,
    });
    return rowToEntry(db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow);
  });
  return tx.immediate();
}

/** Manually set a pipeline entry's stage — the recruiter override the AI-driven
 *  accept/reject can't express: move BACKWARD (Interview → Screened after a
 *  no-show), skip a stage, or fix a miscategorized entry. Same IMMEDIATE-tx +
 *  optional expectedStage CAS as actOnPipelineEntry, so a hand move can't clobber
 *  (or be clobbered by) a concurrent automated write. Clears any pending approval
 *  (the context it was drafted for is gone) and stamps stage_changed_at on a real
 *  move so time-in-stage stays honest; a no-op (toStage === current) returns the
 *  entry unchanged. Records a `moved` event so the override is auditable in the
 *  activity feed and the candidate's history. Returns null on a missing row, a CAS
 *  miss, a terminal entry (a closed-out candidate isn't reopened by a stage nudge),
 *  or an unknown toStage. */
export function setPipelineEntryStage(
  id: string,
  toStage: string,
  // `actorRef` (UAT LUC-ANA-4): who performed the manual override, server-derived by the
  // caller. Omitted ⇒ the event reads "not identified".
  opts?: { expectedStage?: string; actorRef?: string | null },
  workspaceId: string = DEFAULT_WORKSPACE_ID
): PipelineEntry | null {
  // Validated against THIS WORKSPACE's board, not the compile-time list. Reading
  // PIPELINE_STAGES here made the store the last thing that could refuse a stage
  // the board itself renders: a team that renamed a column got a silent `null`
  // from every move onto it, which surfaced as a 409 "they were just changed"
  // rather than anything resembling the truth. Retired stages count as known so a
  // migration can still move somebody OFF one.
  if (!knownStageIds(getPipelineAxis(workspaceId)).has(toStage)) return null;
  const db = ensureDb();
  // See actOnPipelineEntry: captured inside the tx, consumed after the commit.
  let fromStage: string | null = null;
  const tx = db.transaction((): PipelineEntry | null => {
    const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow | undefined;
    if (!row) return null;
    if (opts?.expectedStage !== undefined && row.stage !== opts.expectedStage) {
      console.warn(
        `[pipeline:set_stage] skipped stale move for entry ${id}: expected '${opts.expectedStage}', row is now '${row.stage}'.`
      );
      return null;
    }
    // A rejected / declined / rematched entry is terminal — moving its stage would
    // imply a reopen this surface doesn't model (status, not stage, closes a
    // candidate). The board only lists active entries, so this is belt-and-braces.
    if (isTerminalEntryStatus(row.status)) return null;
    if (row.stage === toStage) return rowToEntry(row); // no-op: already there
    fromStage = row.stage;
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE pipeline_entries SET stage=?, approval_kind=NULL, approval_detail=NULL, stage_changed_at=?, updated_at=? WHERE id=? AND workspace_id=?`
    ).run(toStage, now, now, id, workspaceId);
    recordEvent(db, {
      entryId: id,
      candidateLabel: row.candidate_label,
      jobTitle: row.job_title,
      archetype: row.archetype,
      fromStage: row.stage,
      kind: "moved",
      toStage,
      detail: pipelineReasonDetail("manualStageMove"),
      actor: opts?.actorRef ?? null,
    });
    const updated = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as PipelineRow;
    return rowToEntry(updated);
  });
  const result = tx.immediate();
  // POST-COMMIT arrival hook — the manual/drag half of the choke point.
  notifyStageEntered(result, fromStage, opts?.actorRef ?? null);
  return result;
}

// What `rematchSourceEntry` did to the source entry, so the caller can label the
// AutomationResult and tests can pin each branch. `closed` is true ONLY when this
// call flipped a live source to the terminal `rematched` status.
export type RematchSourceResult = {
  closed: boolean;
  outcome: "closed" | "already_terminal" | "hired" | "missing";
};

/** Resolve the SOURCE entry of a rematch (idea-9ad8a777). Rematch REDIRECTS a
 *  candidate to a better-fit open role by opening a TARGET entry for another job;
 *  this closes out the source so the same person is never live + automatable in two
 *  funnels at once (which would let the policy pass advance / reject / email them
 *  twice and double-count them in the active funnel).
 *
 *  Atomic + CAS-guarded: the rematch decision came from a seconds-long LLM/Python
 *  hop, so the source may have moved or closed meanwhile — we re-read it inside the
 *  tx and branch on its CURRENT state, never the stale snapshot:
 *    - active & not Hired → close to the dedicated terminal `rematched` status
 *      (distinct from a company `reject` / candidate `decline` so the funnel counts
 *      stay honest), clearing any pending approval. closed=true.
 *    - already terminal (rejected / declined) → the documented rejected/idle
 *      re-engagement case: leave the status, just stamp the link. closed=false.
 *    - Hired (placed; status stays 'active', stage 'Hired') → never redirected,
 *      and crucially never linked, so a placed candidate can't be pulled into a
 *      second funnel. closed=false. (runAutomationTask also guards Hired up front.)
 *    - missing → no-op.
 *  In every reachable non-Hired case the `rematched` source→target link event is
 *  recorded, so the redirect is traceable from the source side (Activity log,
 *  candidateOutcomes). The symmetric `rematched_from` back-link on the target is
 *  recorded by the caller, which owns the target row. */
export function rematchSourceEntry(
  sourceId: string,
  targetEntryId: string,
  targetJobId: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID
): RematchSourceResult {
  const db = ensureDb();
  // The terminal column of THIS workspace's board, resolved by role.
  const hiredStage = stageWithRole("terminal", getPipelineAxis(workspaceId).stages) ?? PIPELINE_STAGES[PIPELINE_STAGES.length - 1];
  const tx = db.transaction((): RematchSourceResult => {
    const row = db.prepare(`SELECT * FROM pipeline_entries WHERE id = ? AND workspace_id = ?`).get(sourceId, workspaceId) as PipelineRow | undefined;
    if (!row) return { closed: false, outcome: "missing" };
    // A placed candidate (Hired keeps status='active') is never redirected — and
    // is left entirely untouched so no rematch link attaches to a hire.
    if (row.status === "active" && row.stage === hiredStage) return { closed: false, outcome: "hired" };
    const meta = {
      entryId: sourceId,
      candidateLabel: row.candidate_label,
      jobTitle: row.job_title,
      archetype: row.archetype,
    };
    // Stamp the concrete source→target link (job ids + target entry id) regardless
    // of whether we also flip the status, so the redirect is always auditable.
    const linkDetail = `${row.job_id ?? "?"} -> ${targetJobId} (${targetEntryId})`;
    if (isTerminalEntryStatus(row.status)) {
      recordEvent(db, { ...meta, kind: "rematched", toStage: row.stage, detail: linkDetail });
      return { closed: false, outcome: "already_terminal" };
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE pipeline_entries SET status='rematched', approval_kind=NULL, approval_detail=NULL, updated_at=? WHERE id=?  AND workspace_id=?`
    ).run(now, sourceId, workspaceId);
    recordEvent(db, { ...meta, kind: "rematched", toStage: row.stage, detail: linkDetail });
    return { closed: true, outcome: "closed" };
  });
  // IMMEDIATE: lock at BEGIN so the re-read can't race a concurrent move/close.
  return tx.immediate();
}
