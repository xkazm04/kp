/*
 * What the One lenses read (docs/design/one-interface.md, "Structure"). One plain object, in the
 * shapes kp's own reads return: the contest fixture (`.contest/promote/one-next-r3/reference/data`)
 * was cut from those same reads, so the harness and the live tab feed the model one shape.
 *
 * Absence is null, never 0 or "": a score nobody recorded, a letter whose text is not in the read,
 * an analysis never run. The model says so in words; it never invents the missing value.
 */

export type StageId = string;

/** The bulk reads besides the pipeline's, by the part of the page they feed. */
export const UNREAD_PARTS = ["schedule", "slots", "comms", "letters", "analytics"] as const;
export type UnreadPart = (typeof UNREAD_PARTS)[number];

export type SnapshotStage = { id: StageId; label: string; role: string | null };

export type SnapshotEntry = {
  id: string;
  candidateId: string | null;
  candidateLabel: string;
  jobId: string | null;
  jobTitle: string;
  stage: StageId;
  status: string;
  canonicalScore: number | null;
  matchScore: number | null;
  approvalKind: string | null;
  approvalDetail: string | null;
  createdAt: string;
  stageChangedAt: string;
  archetype: string | null;
  roleFamily: string | null;
  sourceChannel: string | null;
  /** Seeded demo record (the demo corpus), as opposed to the workspace's own. */
  demo: boolean;
};

export type SnapshotInvite = {
  id: string;
  entryId: string;
  candidateLabel: string;
  status: string;
  slotAt: string | null;
  demo: boolean;
};

export type SnapshotMessage = {
  id: string;
  /** The pipeline entry the message is about. */
  ref: string;
  recipient: string | null;
  subject: string;
  status: "sent" | "queued" | "failed" | string;
  bounced: boolean;
  createdAt: string;
  demo: boolean;
};

export type SnapshotHeldLetter = {
  id: string;
  entryId: string;
  subject: string;
  state: string;
  revision: number;
  createdAt: string;
  demo: boolean;
};

/** The text of a held letter, present only when the read carried it. */
export type SnapshotLetterText = {
  body: string;
  recipient: string | null;
  forecastReason: string | null;
};

export type SnapshotScoreParts = {
  total: number;
  skills: number;
  experience: number;
  roleSeniority: number;
  education: number;
  traits: number;
};

export type SnapshotAnalysis = {
  score: number | null;
  engine: string;
  explanation: string;
  parts: SnapshotScoreParts | null;
  strengths: string[];
  gaps: string[];
  salary: { minimum: number; maximum: number; currency: string; period: string; confidence: string; rationale: string | null } | null;
  questions: { question: string; evidenceGap: string | null }[];
  /** Matched to this person by NAME alone: it may be a same-named stranger's, and the pane says so. */
  labelOnly?: boolean;
  /** The fit against the job, and the soft signals: present only when the read carried them. */
  fit?: { score: number | null; matching: string[]; missing: string[]; unproven: string[] } | null;
  signals?: { label: string; detail: string | null; watch: boolean }[];
  /** The CV as the analysis read it. No CV file is stored: this text IS the preview. */
  cvText?: string | null;
};

export type SnapshotEvent = { kind: string; toStage: string | null; createdAt: string; actor: string | null };

export type SnapshotSlot = { value: string; label: string };

export type SnapshotFunnelStep = { stage: StageId; reached: number; current: number; pct: number | null };

export type SnapshotAnalytics = {
  /** Window the funnel covers, in days. */
  windowDays: number;
  funnel: SnapshotFunnelStep[];
  bottleneck: { stage: StageId; avgDaysInStage: number } | null;
  medianTimeToHireDays: number | null;
  timeToHireSamples: number;
  rejected: number;
  offersExtended: number;
};

export type OneSnapshot = {
  /** The read's clock (ISO). The live tab passes the moment the reads landed. */
  asOf: string;
  /** IANA zone interviews are told in. */
  tz: string;
  stages: SnapshotStage[];
  /** Days a person may stand in each stage before they are past its limit; null = no limit. */
  cadence: Record<StageId, number | null>;
  entries: SnapshotEntry[];
  /** The pipeline read stopped before the end (`/api/pipeline` `truncated`). */
  truncated: boolean;
  /** Reads that failed: what they count is missing, and the lens says so instead of drawing zero. */
  unread: UnreadPart[];
  invites: SnapshotInvite[];
  messages: SnapshotMessage[];
  /** Older mail exists past the outbox read (`/api/comms` `hasMore`/`truncated`): its counts are floors. */
  outboxMore: boolean;
  relayConfigured: boolean;
  letters: SnapshotHeldLetter[];
  letterText: Record<string, SnapshotLetterText>;
  /** By entry id; absent = not read yet, null = read and none on record, "unread" = the read failed. */
  analyses: Record<string, SnapshotAnalysis | null | "unread">;
  timelines: Record<string, SnapshotEvent[] | null | "unread">;
  slots: SnapshotSlot[];
  calendarConnected: boolean;
  analytics: SnapshotAnalytics | null;
  draftRoles: number | null;
};
