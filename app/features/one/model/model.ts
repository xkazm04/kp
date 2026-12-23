/*
 * The One model: one read in, every question both lenses ask of it answered here
 * (ported from the round-3 winner's model.js; docs/design/one-interface.md).
 *
 * Rules carried from the app:
 * - days in a stage = whole days since stageChangedAt, rounded (the board's "6d");
 * - "past its limit" = the raw clock has crossed that stage's cadence; whole days are only how
 *   it is written;
 * - "waiting on you" = the entry stands on an approval gate (calendar = a time to be booked);
 * - "new arrival" = standing at the entry stage for three days or less;
 * - unknown is null and renders as a dash with its reason, never 0.
 *
 * Pure: no DOM, no React, no clock of its own (the snapshot's asOf is NOW). An act changes the
 * in-memory people only as its door answered (apply), so both lenses re-read one truth.
 */
import type { ActDone, Truth } from "../acts/truth.ts";
import type { OneSnapshot, SnapshotAnalysis, SnapshotEvent, SnapshotHeldLetter, SnapshotInvite, SnapshotLetterText, SnapshotMessage, SnapshotSlot, StageId } from "./snapshot.ts";

export const DAY = 864e5;

export type Person = {
  id: string;
  cid: string | null;
  name: string;
  first: string;
  jobId: string | null;
  job: string;
  stage: StageId;
  score: number | null;
  /** Whole days in the stage (null = the change time is unknown). */
  days: number | null;
  /** The raw clock in the stage, in fractional days. */
  raw: number;
  /** The stage's limit in days; null = no clock (the last stage). */
  limit: number | null;
  over: number | null;
  stalled: boolean;
  isNew: boolean;
  gate: string | null;
  gateDetail: string | null;
  waiting: boolean;
  created: string;
  changed: string;
  createdDays: number | null;
  /** A seeded demo record, not the workspace's own. */
  demo: boolean;
  archetype: string | null;
  family: string | null;
  source: string | null;
  invite: SnapshotInvite | null;
  mail: SnapshotMessage[];
  held: SnapshotHeldLetter | null;
  letter: SnapshotLetterText | null;
  next: StageId | null;
  rejected: boolean;
  /** The slot label an offer went out for, in this session. */
  booked: string | null;
  movedAt: number | null;
};

/** The one state a person is in, for colour, shape and words. */
export type PersonState = "wait" | "book" | "late" | "clock" | "hired";

export function stateOf(e: Person): PersonState {
  if (e.waiting) return e.gate === "calendar" ? "book" : "wait";
  if (e.limit == null) return "hired";
  return e.raw >= e.limit ? "late" : "clock";
}

export type ScoreTone = "null" | "strong" | "mid" | "weak";
/** THE score tone table: one place says where strong and weak begin. */
export const scoreTone = (s: number | null): ScoreTone => (s == null ? "null" : s >= 75 ? "strong" : s >= 50 ? "mid" : "weak");

export const fold = (s: string | null | undefined): string => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Neediest first: those waiting on you by how long, then the rest by how far past the limit. */
export const byNeed = (a: Person, b: Person): number =>
  Number(b.waiting) - Number(a.waiting) || (b.waiting ? b.raw - a.raw : b.raw - (b.limit || 0) - (a.raw - (a.limit || 0)));

export type ActKind = "advance" | "reject" | "approve" | "book" | "link";
export type Plan = { kind: ActKind; ids: string[]; people: Person[]; slot: SnapshotSlot | null; letter: SnapshotLetterText | null; revision: number | null };

/** The letter was re-read since this act was armed and is no longer the text the person read: the
 *  act cannot go ahead, they read it again first. */
export function letterMoved(p: Plan): boolean {
  if (p.kind !== "approve") return false;
  const e = p.people[0];
  return e?.held?.revision !== p.revision || e?.letter?.body !== p.letter?.body || e?.letter?.recipient !== p.letter?.recipient;
}

export type MailTally = { sent: number; queued: number; failed: number; bounced: number };

export type RoleRow = { job: string; jobId: string | null; all: Person[]; waiting: number; stalled: number; isNew: number };

export type OneModel = ReturnType<typeof createOneModel>;

export function createOneModel(snap: OneSnapshot) {
  const NOW = Date.parse(snap.asOf);
  const STAGES: StageId[] = snap.stages.map((s) => s.id);
  const CAD: Record<StageId, number | null> = {};
  STAGES.forEach((s) => { CAD[s] = snap.cadence[s] ?? null; });
  const NEXT: Record<StageId, StageId | null> = {};
  STAGES.forEach((s, i) => { NEXT[s] = STAGES[i + 1] ?? null; });
  const label = (s: StageId) => snap.stages.find((x) => x.id === s)?.label ?? s;

  const invitesByEntry = new Map<string, SnapshotInvite[]>();
  snap.invites.forEach((i) => { const l = invitesByEntry.get(i.entryId) ?? []; l.push(i); invitesByEntry.set(i.entryId, l); });
  const mailByEntry = new Map<string, SnapshotMessage[]>();
  snap.messages.forEach((m) => { const l = mailByEntry.get(m.ref) ?? []; l.push(m); mailByEntry.set(m.ref, l); });
  const letterRow = new Map<string, SnapshotHeldLetter>();
  snap.letters.forEach((l) => { letterRow.set(l.entryId, l); });

  function daysSince(iso: string): number | null {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? Math.max(0, Math.round((NOW - t) / DAY)) : null;
  }

  const entries: Person[] = snap.entries.filter((e) => e.status === "active").map((e) => {
    const changed = Date.parse(e.stageChangedAt);
    const raw = Number.isFinite(changed) ? Math.max(0, (NOW - changed) / DAY) : 0;
    const limit = CAD[e.stage] ?? null;
    const score = typeof e.canonicalScore === "number" ? e.canonicalScore : typeof e.matchScore === "number" ? e.matchScore : null;
    // an invite filed under another name is not this person's (the read joins by entry id only)
    const inv = (invitesByEntry.get(e.id) ?? []).filter((i) => i.candidateLabel === e.candidateLabel);
    const waiting = e.approvalKind != null;
    return {
      id: e.id, cid: e.candidateId, name: e.candidateLabel, first: (e.candidateLabel || "").split(" ")[0],
      jobId: e.jobId, job: e.jobTitle, stage: e.stage, score,
      days: daysSince(e.stageChangedAt), raw, limit, over: limit != null ? raw - limit : null,
      stalled: limit != null && raw >= limit,
      isNew: e.stage === STAGES[0] && raw <= 3,
      gate: e.approvalKind, gateDetail: e.approvalDetail, waiting,
      created: e.createdAt, changed: e.stageChangedAt, createdDays: daysSince(e.createdAt),
      demo: e.demo, archetype: e.archetype, family: e.roleFamily, source: e.sourceChannel,
      invite: inv[0] ?? null,
      mail: mailByEntry.get(e.id) ?? [],
      held: letterRow.get(e.id) ?? null,
      letter: snap.letterText[e.id] ?? null,
      next: NEXT[e.stage] ?? null,
      rejected: false, booked: null, movedAt: null,
    };
  });
  const byId = new Map<string, Person>();
  entries.forEach((e) => { byId.set(e.id, e); });
  const all = entries.slice();
  const get = (id: string | null | undefined): Person | undefined => (id ? byId.get(id) : undefined);

  /* the reads: each recomputed from the live in-memory state, so an act reshapes them */
  const confirmedAhead = () =>
    snap.invites.filter((i) => i.status === "confirmed" && i.slotAt != null && Date.parse(i.slotAt) >= NOW).sort((a, b) => Date.parse(a.slotAt ?? "") - Date.parse(b.slotAt ?? ""));
  const reads = {
    decisions: () => entries.filter((e) => e.waiting).sort((a, b) => (b.days ?? -1) - (a.days ?? -1) || (b.score ?? -1) - (a.score ?? -1)),
    stalled: () => entries.filter((e) => e.stalled).sort((a, b) => (b.over ?? -1) - (a.over ?? -1)),
    arrivals: () => entries.filter((e) => e.isNew).sort((a, b) => Date.parse(b.created) - Date.parse(a.created) || (b.score ?? -1) - (a.score ?? -1)),
    interviews: confirmedAhead,
    letters: () => snap.letters.slice(),
    outbox: () => snap.messages.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    roles: (): RoleRow[] => {
      const m = new Map<string, RoleRow>();
      entries.forEach((e) => {
        let r = m.get(e.job);
        if (!r) { r = { job: e.job, jobId: e.jobId, all: [], waiting: 0, stalled: 0, isNew: 0 }; m.set(e.job, r); }
        r.all.push(e); if (e.waiting) r.waiting++; if (e.stalled) r.stalled++; if (e.isNew) r.isNew++;
      });
      return [...m.values()].sort((a, b) => b.waiting - a.waiting || b.stalled - a.stalled || b.all.length - a.all.length);
    },
    find: (q: string): Person[] => {
      const words = fold(q).split(/\s+/).filter(Boolean);
      if (!words.length) return [];
      return entries.filter((e) => words.every((w) => fold(e.name).includes(w)));
    },
  };

  /** Held letters nobody has released, for people still in the pipeline. */
  const heldLetters = () => reads.letters().filter((l) => !/released/.test(l.state) && !get(l.entryId)?.rejected && get(l.entryId) != null);

  /** The outbox, told truthfully: sent / queued / failed, and bounced is its own word. */
  function mailTally(): MailTally {
    const t: MailTally = { sent: 0, queued: 0, failed: 0, bounced: 0 };
    reads.outbox().forEach((m) => {
      if (m.bounced) t.bounced++;
      else if (m.status === "sent" || m.status === "queued" || m.status === "failed") t[m.status]++;
    });
    return t;
  }

  /* acts: every act is a plan first, then a commit the lens can show before the server answers */
  const relayOn = snap.relayConfigured;
  function plan(kind: ActKind, ids: string[], extra?: { slot?: SnapshotSlot | null }): Plan {
    const people = ids.map((id) => byId.get(id)).filter((e): e is Person => e != null);
    return { kind, ids: people.map((e) => e.id), people, slot: extra?.slot ?? null, letter: kind === "approve" ? people[0]?.letter ?? null : null, revision: kind === "approve" ? people[0]?.held?.revision ?? null : null };
  }
  const history: { p: Plan }[] = [];
  /** Put a person where a door's row says they are. Nothing is guessed: an accept can land them
   *  on another stage, keep them on this one with a new gate, or close them out. */
  function place(t: Truth): Person | undefined {
    const e = byId.get(t.id);
    if (!e) return undefined;
    if (t.status !== "active") {
      e.rejected = true; e.waiting = false;
      const i = entries.indexOf(e); if (i >= 0) entries.splice(i, 1);
      return e;
    }
    if (t.stage !== e.stage || (t.stageChangedAt && t.stageChangedAt !== e.changed)) {
      const changed = Date.parse(t.stageChangedAt);
      if (t.stage !== e.stage) e.movedAt = NOW;
      e.stage = t.stage; e.changed = t.stageChangedAt || e.changed;
      e.raw = Number.isFinite(changed) ? Math.max(0, (NOW - changed) / DAY) : 0;
      e.days = daysSince(e.changed) ?? 0;
      e.limit = CAD[e.stage] ?? null; e.over = e.limit != null ? e.raw - e.limit : null;
      e.stalled = e.limit != null && e.raw >= e.limit; e.isNew = e.stage === STAGES[0] && e.raw <= 3;
      e.next = NEXT[e.stage] ?? null;
    }
    e.gate = t.approvalKind; e.gateDetail = t.approvalDetail; e.waiting = t.approvalKind != null;
    return e;
  }
  /** A consented act, as its door answered it. Only the people the door moved are touched. */
  function apply(p: Plan, r: ActDone): number {
    const moved = new Set<string>();
    r.truths.forEach((t) => { if (place(t)) moved.add(t.id); });
    p.people.forEach((e) => {
      if (!moved.has(e.id)) return;
      if (p.kind === "approve" && e.held && r.letterState) e.held.state = r.letterState;
      if (p.kind === "book") e.booked = p.slot ? p.slot.label : null;
      // the link is out and nobody has picked a time yet: that is a pending invite
      if (p.kind === "link") e.invite = { id: "sent-now", entryId: e.id, candidateLabel: e.name, status: "pending", slotAt: null, demo: e.demo };
    });
    history.push({ p });
    return history.length;
  }

  const demoCount = all.filter((e) => e.demo).length;

  return {
    NOW, DAY, TZ: snap.tz, STAGES, CAD, NEXT, label, entries, byId, get, reads, heldLetters, mailTally,
    plan, apply, place, history, relayOn, daysSince,
    slots: snap.slots, calendarConnected: snap.calendarConnected, analytics: snap.analytics, draftRoles: snap.draftRoles,
    truncated: snap.truncated,
    unread: snap.unread,
    /** The outbox read stopped before the oldest mail: its counts are "at least". */
    outboxMore: snap.outboxMore,
    /** How many people the read holds in all (rejections in this session included). */
    total: all.length,
    /** Seeded demo records in the read; 0 = the marking is never shown (decision 7). */
    demoCount,
    analysisOf: (id: string): SnapshotAnalysis | null | "unread" | undefined => snap.analyses[id],
    timelineOf: (id: string): SnapshotEvent[] | null | "unread" | undefined => snap.timelines[id],
  };
}
