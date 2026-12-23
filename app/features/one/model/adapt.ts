/*
 * The app's own reads, folded into the one OneSnapshot both lenses are built from. The contest
 * fixture was cut from these same routes, so the harness and the live tab hand the model one shape.
 *
 *   GET /api/pipeline                      entries (+ the `demo` stamp), the stage axis, `truncated`
 *   GET /api/schedule?limit=200            invites and the interview zone
 *   GET /api/schedule?slots=1              the free pool and the calendar's status
 *   GET /api/comms?limit=500               the outbox, its relay, and whether older mail exists
 *   GET /api/outreach-letters?state=drafted the held letters
 *   GET /api/analytics?days=30             the funnel
 *
 * Pure: bodies in, a snapshot out. A body that is not what its route answers is null, and a read
 * that failed is null: the lens then says that part was not read, never that it is empty.
 * The per-person reads (analysis, record, letter text) are folded by the adapters at the bottom.
 */
import { slaForStage } from "../../../_lib/aging-policy.ts";
import type { StageDef, StageRole } from "../../../_lib/pipeline-stages.ts";

/** The roles a board column may carry (pipeline-stages.ts StageRole); an unknown one is "custom". */
const ROLES: readonly StageRole[] = ["entry", "screening", "homework", "interview", "scoring", "offer", "terminal", "custom"];
import type { LetterRead, ProfileSummary } from "./parse.ts";
import { UNREAD_PARTS, type OneSnapshot, type SnapshotAnalysis, type SnapshotEvent, type SnapshotLetterText } from "./snapshot.ts";

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v != null && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? (v as unknown[]).map(obj).filter((x): x is Raw => x !== null) : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export type OneBodies = {
  pipeline: unknown;
  schedule: unknown;
  slots: unknown;
  comms: unknown;
  letters: unknown;
  analytics: unknown;
};

/** The pipeline read is the one the lenses cannot do without: null when it is not a board. */
export function adaptSnapshot(b: OneBodies, asOf: string): OneSnapshot | null {
  const pipe = obj(b.pipeline);
  if (!pipe || !Array.isArray(pipe.entries) || !Array.isArray(pipe.stages)) return null;
  const axis = arr(pipe.stages).flatMap((s): StageDef[] => {
    if (typeof s.id !== "string") return [];
    const role = ROLES.find((r) => r === s.role) ?? "custom";
    return [{ id: s.id, label: typeof s.label === "string" ? s.label : s.id, role, ...(typeof s.slaDays === "number" ? { slaDays: s.slaDays } : {}) }];
  });
  const stages = axis.map((s) => ({ id: s.id, label: s.label, role: s.role }));
  // The product's one clock (aging-policy.ts): the board, the badge and the automation age on it.
  const cadence: Record<string, number | null> = {};
  axis.forEach((s) => { cadence[s.id] = s.role === "terminal" ? null : slaForStage(s.id, null, axis); });
  const entries = arr(pipe.entries).flatMap((e) => {
    const id = str(e.id), stage = str(e.stage), status = str(e.status);
    if (!id || !stage || status !== "active") return [];
    return [{
      id, candidateId: str(e.candidateId), candidateLabel: str(e.candidateLabel) ?? id, jobId: str(e.jobId), jobTitle: str(e.jobTitle) ?? "—",
      stage, status, canonicalScore: num(e.canonicalScore), matchScore: num(e.matchScore),
      approvalKind: str(e.approvalKind), approvalDetail: str(e.approvalDetail),
      createdAt: str(e.createdAt) ?? "", stageChangedAt: str(e.stageChangedAt) ?? "",
      archetype: str(e.archetype), roleFamily: str(e.roleFamily), sourceChannel: str(e.sourceChannel), demo: e.demo === true,
    }];
  });
  // Invites, mail and letters are demo records when the person they are about is one.
  const demo = new Set(entries.filter((e) => e.demo).map((e) => e.id));
  const sched = obj(b.schedule), sl = obj(b.slots), out = obj(b.comms), lt = obj(b.letters), an = obj(b.analytics);
  return {
    asOf, tz: str(sched?.interviewTz) ?? "Europe/Prague", stages, cadence, entries, truncated: pipe.truncated === true,
    unread: UNREAD_PARTS.filter((k) => obj(b[k]) == null),
    invites: arr(sched?.invites).flatMap((i) => {
      const id = str(i.id), entryId = str(i.entryId);
      return id && entryId ? [{ id, entryId, candidateLabel: str(i.candidateLabel) ?? "", status: str(i.status) ?? "", slotAt: str(i.slotAt), demo: demo.has(entryId) }] : [];
    }),
    messages: arr(out?.messages).flatMap((m) => {
      const id = str(m.id), ref = str(m.ref), createdAt = str(m.createdAt);
      return id && ref && createdAt
        ? [{ id, ref, recipient: str(m.recipient), subject: str(m.subject) ?? "", status: str(m.status) ?? "", bounced: m.bounced === true, createdAt, demo: demo.has(ref) }]
        : [];
    }),
    outboxMore: out?.hasMore === true || out?.truncated === true,
    relayConfigured: out?.relayConfigured === true,
    letters: arr(lt?.letters).flatMap((l) => {
      const id = str(l.id), entryId = str(l.entryId);
      return id && entryId
        ? [{ id, entryId, subject: str(l.subject) ?? "", state: str(l.state) ?? "drafted", revision: num(l.revision) ?? 1, createdAt: str(l.createdAt) ?? "", demo: demo.has(entryId) }]
        : [];
    }),
    letterText: {}, analyses: {}, timelines: {},
    slots: arr(sl?.slots).flatMap((s) => { const value = str(s.value), label = str(s.label); return value && label ? [{ value, label }] : []; }),
    // "checked" is the pool's word for "a connected calendar answered" (calendar/available-slots.ts);
    // "not_connected" and "unavailable" both mean no diary was checked.
    calendarConnected: sl?.calendarStatus === "checked",
    analytics: an ? adaptAnalytics(an) : null,
    // Job drafts left One for their own tab (decision 4): not read here.
    draftRoles: null,
  };
}

function adaptAnalytics(an: Raw): OneSnapshot["analytics"] {
  const offers = obj(an.offers), bott = obj(an.bottleneck);
  return {
    windowDays: num(an.windowDays) ?? 30,
    funnel: arr(an.funnel).flatMap((f) => (typeof f.stage === "string" ? [{ stage: f.stage, reached: num(f.reached) ?? 0, current: num(f.current) ?? 0, pct: num(f.conversionPct) }] : [])),
    bottleneck: bott && typeof bott.stage === "string" ? { stage: bott.stage, avgDaysInStage: num(bott.avgDaysInStage) ?? 0 } : null,
    medianTimeToHireDays: num(an.medianTimeToHireDays), timeToHireSamples: num(an.timeToHireSamples) ?? 0,
    rejected: num(an.rejected) ?? 0, offersExtended: num(offers?.extended) ?? 0,
  };
}

/* ── one person, read when their pane opens ──────────────────────────────── */

/** The analysis the profile read answers (model/parse.ts parseProfile). Salary and the interview
 *  questions are not in that read: they are absent, not empty. */
export function adaptAnalysis(p: ProfileSummary, labelOnly = false): SnapshotAnalysis {
  const part = (k: string) => p.parts.find((x) => x.key === k)?.value ?? 0;
  const total = p.total ?? p.verdict.overall;
  return {
    score: p.verdict.overall ?? p.total,
    engine: p.engine ?? "—",
    explanation: p.jobFit?.summary ?? "",
    parts: total == null || p.parts.length === 0 ? null : { total, skills: part("skills"), experience: part("experience"), roleSeniority: part("roleSeniority"), education: part("education"), traits: part("traits") },
    strengths: p.strengths, gaps: p.gaps, salary: null, questions: [], labelOnly,
    fit: p.jobFit ? { score: p.verdict.jobFit ?? p.jobFit.score, matching: p.jobFit.matching, missing: p.jobFit.missing, unproven: p.jobFit.unproven } : null,
    signals: p.softSignals.map((s) => ({ label: s.label, detail: s.detail, watch: s.side === "watch" })),
    cvText: p.cvText,
  };
}

/** The record (the timeline bundle's `events`), newest first as the route answers it. */
export function adaptEvents(body: unknown): SnapshotEvent[] | null {
  const b = obj(body);
  if (!b || !Array.isArray(b.events)) return null;
  return arr(b.events).flatMap((v) => (typeof v.kind === "string" ? [{ kind: v.kind, toStage: str(v.toStage), createdAt: str(v.createdAt) ?? "", actor: str(v.actor) }] : []));
}

/** The exact letter a release would send (the by-entry read's preview); null = none is held. */
export function adaptLetter(r: LetterRead): SnapshotLetterText | null {
  return r.preview ? { body: r.preview.body, recipient: r.preview.recipient, forecastReason: r.preview.forecastReason } : null;
}
