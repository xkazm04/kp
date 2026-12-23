/*
 * What one person's reads answer (frame/reads.ts, acts/doors.ts), folded into the shapes the lenses
 * draw. Every parser answers null for a body it does not recognise, which the reader sees as "could
 * not be read", never as a calm "nothing here". A field the route did not return stays null.
 *
 * Pure (the score scale and the verdict rule are pure modules), so node:test reads it directly.
 */
import { resolveVerdict } from "@/app/_components/results/verdict";
import type { Analysis } from "@/app/_lib/schemas";

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);

/* ── letters ─────────────────────────────────────────────────────────────── */

export const LETTER_STATES = ["drafted", "approved", "released", "delivery_failed", "suppressed", "discarded"] as const;
export type LetterState = (typeof LETTER_STATES)[number];
const isLetterState = (v: unknown): v is LetterState => (LETTER_STATES as readonly unknown[]).includes(v);

/** Where a release would deliver the letter (letter-view.ts `forecast`). */
export const LETTER_FORECASTS = ["refused", "simulation", "suppressed", "relay", "local"] as const;
export type LetterForecast = (typeof LETTER_FORECASTS)[number];

export type HeldLetter = {
  id: string;
  entryId: string;
  state: LetterState;
  revision: number;
  subject: string | null;
  /** The stored draft (the model's or a person's text). */
  body: string | null;
  lang: string | null;
  approvedAt: string | null;
  releasedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
export type LetterPreview = {
  subject: string;
  /** The exact letter a release would send: the draft plus the legal footers. */
  body: string;
  recipient: string | null;
  /** The language the letter is sent in (the comms locale it resolves to). */
  locale: string | null;
  forecast: LetterForecast | null;
  forecastReason: string | null;
};
/** GET /api/outreach-letters/by-entry/[entryId]: `letter: null` = none is held for them. */
export type LetterRead = { letter: HeldLetter | null; preview: LetterPreview | null };

export function parseLetter(body: unknown): LetterRead | null {
  const b = obj(body);
  if (!b || !("letter" in b)) return null;
  if (b.letter === null) return { letter: null, preview: null };
  const l = obj(b.letter);
  if (!l) return null;
  const id = str(l.id);
  const entryId = str(l.entryId);
  const revision = num(l.revision);
  if (!id || !entryId || revision === null || !isLetterState(l.state)) return null;
  const letter: HeldLetter = {
    id,
    entryId,
    state: l.state,
    revision,
    subject: str(l.subject),
    body: str(l.body),
    lang: str(l.lang),
    approvedAt: str(l.approvedAt),
    releasedAt: str(l.releasedAt),
    createdAt: str(l.createdAt) ?? "",
    updatedAt: str(l.updatedAt) ?? "",
  };
  const p = obj(b.preview);
  const forecast = p && (LETTER_FORECASTS as readonly unknown[]).includes(p.forecast) ? (p.forecast as LetterForecast) : null;
  const preview: LetterPreview | null = p
    ? { subject: str(p.subject) ?? "", body: str(p.body) ?? "", recipient: str(p.recipient), locale: str(p.locale), forecast, forecastReason: str(p.forecastReason) }
    : null;
  return { letter, preview };
}

/* ── profile ─────────────────────────────────────────────────────────────── */

/** The analysis the timeline links to an entry: `slug` + whether it was matched by the
 *  candidate's NAME alone (it may belong to a same-named stranger). `none` = no link. */
export type TimelineLink = { slug: string; labelOnly: boolean } | { slug: null };

export function parseTimelineAnalysis(body: unknown): TimelineLink | null {
  const b = obj(body);
  if (!b || !Array.isArray(b.items)) return null;
  const found = (b.items as unknown[])
    .map(obj)
    .filter((i): i is Record<string, unknown> => i !== null && i.kind === "analysis" && typeof i.slug === "string")
    // The confirmed link first, then the newest.
    .sort((a, b) => Number(a.labelOnly === true) - Number(b.labelOnly === true) || String(b.at ?? "").localeCompare(String(a.at ?? "")));
  const top = found[0];
  return top ? { slug: top.slug as string, labelOnly: top.labelOnly === true } : { slug: null };
}

/** The analysis' five score parts and their maxima (pipeline/jobfit/pipeline.py
 *  `_score_from_payload` clamps — they sum to 100). */
export const SCORE_PARTS = [
  { key: "experience", max: 25 },
  { key: "skills", max: 30 },
  { key: "roleSeniority", max: 23 },
  { key: "education", max: 12 },
  { key: "traits", max: 10 },
] as const;
export type ScorePartKey = (typeof SCORE_PARTS)[number]["key"];

export type SoftSignal = { key: string; side: "strength" | "watch"; label: string; detail: string | null };

export type ProfileSummary = {
  slug: string;
  candidateLabel: string | null;
  /** The CV as the analysis read it — there is no CV file store; this IS the preview. */
  cvText: string | null;
  verdict: { overall: number | null; jobFit: number | null };
  total: number | null;
  parts: { key: ScorePartKey; value: number; max: number }[];
  jobFit: { score: number | null; summary: string | null; matching: string[]; missing: string[]; unproven: string[] } | null;
  strengths: string[];
  gaps: string[];
  softSignals: SoftSignal[];
  skills: string[];
  roleFamily: string | null;
  seniority: string | null;
  /** Which producer made it: "llm" | "deterministic" | null (unknown — never shown as either). */
  engine: string | null;
  createdAt: string | null;
};

export function parseProfile(body: unknown): ProfileSummary | null {
  const b = obj(body);
  const slug = b ? str(b.slug) : null;
  const a = b ? obj(b.analysis) : null;
  if (!b || !slug || !a) return null;
  const cand = obj(a.candidate);
  const score = obj(a.score);
  const jf = obj(a.jobFit);
  const parts = SCORE_PARTS.flatMap((p) => {
    const v = score ? num(score[p.key]) : null;
    return v === null ? [] : [{ key: p.key, value: v, max: p.max }];
  });
  let verdict: ProfileSummary["verdict"] = { overall: null, jobFit: null };
  try {
    // The ONE verdict rule the report's banner uses (reconciled component sum, a blocked
    // score is unscored, a comparison's winner). A payload it cannot read is unscored.
    const v = resolveVerdict((a as object) as Analysis);
    verdict = { overall: v.overall, jobFit: v.jobFit ?? null };
  } catch {
    /* an unreadable payload is unscored, never a fabricated band */
  }
  const soft = obj(a.softSignals);
  const signal = (side: SoftSignal["side"]) => (raw: unknown): SoftSignal[] => {
    const s = obj(raw);
    const label = s ? str(s.label) : null;
    return s && label ? [{ key: `${side}-${str(s.key) ?? label}`, side, label, detail: str(s.detail) }] : [];
  };
  return {
    slug,
    candidateLabel: str(b.candidateLabel),
    cvText: cand ? str(cand.rawText) : null,
    verdict,
    total: verdict.overall,
    parts,
    jobFit: jf
      ? {
          score: num(jf.score),
          summary: str(jf.summary),
          matching: strings(jf.matchingSkills),
          missing: strings(jf.missingSkills),
          unproven: strings(jf.unprovenSkills),
        }
      : null,
    strengths: strings(a.strengths),
    gaps: strings(a.gaps),
    softSignals: soft
      ? [...(Array.isArray(soft.strengths) ? soft.strengths.flatMap(signal("strength")) : []), ...(Array.isArray(soft.antipatterns) ? soft.antipatterns.flatMap(signal("watch")) : [])]
      : [],
    skills: cand ? strings(cand.skills) : [],
    roleFamily: str(b.roleFamily),
    seniority: str(b.seniority),
    engine: str(b.engine),
    createdAt: str(b.createdAt),
  };
}

/** The analysis to read for an entry: the timeline's link, else the seeded analysis keyed by
 *  the candidate's own id (`seed-<candidateId>`, the demo corpus), else none. */
export function profileSlug(link: TimelineLink, candidateId: string | null): { slug: string; labelOnly: boolean; source: "timeline" | "seed" } | null {
  if (link.slug) return { slug: link.slug, labelOnly: link.labelOnly, source: "timeline" };
  return candidateId ? { slug: `seed-${candidateId}`, labelOnly: false, source: "seed" } : null;
}

/* ── a booking's confirmation (schedule-booking-confirmation.ts) ────────── */

export const WITHHELD_REASONS = ["suppressed", "agent", "unaddressable"] as const;
export type WithheldReason = (typeof WITHHELD_REASONS)[number];
const withheld = (v: unknown): WithheldReason | null => (WITHHELD_REASONS as readonly unknown[]).includes(v) ? (v as WithheldReason) : null;

/** Where a booking's confirmation would go, read before the press. */
export type BookingForecast =
  | { forecast: "relay" | "local"; recipient: string | null; reason: null }
  | { forecast: "withheld"; recipient: string | null; reason: WithheldReason };

/** GET /api/schedule?confirmTo=<entryId>. */
export function parseBookingForecast(body: unknown): BookingForecast | null {
  const c = obj(obj(body)?.confirmation);
  if (!c) return null;
  const recipient = str(c.recipient);
  if (c.forecast === "relay" || c.forecast === "local") return { forecast: c.forecast, recipient, reason: null };
  const reason = withheld(c.reason);
  return c.forecast === "withheld" && reason ? { forecast: "withheld", recipient, reason } : null;
}

/** What the confirmation did: the delivery claim, or withheld with its reason. */
export type BookingConfirmation =
  | { delivery: "sent" | "queued" | "failed"; reason: null }
  | { delivery: "withheld"; reason: WithheldReason };

/** The `confirmation` field of POST /api/schedule {action:"book"}; null when absent. */
export function parseBookingConfirmation(v: unknown): BookingConfirmation | null {
  const c = obj(v);
  if (!c) return null;
  if (c.delivery === "sent" || c.delivery === "queued" || c.delivery === "failed") return { delivery: c.delivery, reason: null };
  const reason = withheld(c.reason);
  return c.delivery === "withheld" && reason ? { delivery: "withheld", reason } : null;
}
