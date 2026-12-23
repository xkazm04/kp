/*
 * A deterministic pipeline of any size, in OneSnapshot's shape: the unit tests' fixture, and the
 * harness's 10,000-person check ("all 1000 in one view" must still hold ten times over). Seeded,
 * so the same n always gives the same people; nothing here is read from a workspace.
 */
import type { OneSnapshot, SnapshotEntry } from "./snapshot.ts";

const FIRST = ["Jana", "Petr", "Eva", "Tomáš", "Lucie", "Martin", "Tereza", "Jakub", "Klára", "Ondřej", "Adéla", "Vojtěch"];
const LAST = ["Novák", "Svoboda", "Dvořák", "Černý", "Procházka", "Kučera", "Veselý", "Horák", "Němec", "Marek", "Pokorný", "Král"];
const JOBS = ["Junior Data Analyst", "Android Engineer", "Product Designer", "IT Project Manager", "Risk Analyst", "Backend Engineer", "QA Engineer"];
const STAGES = ["Accepted", "Screened", "Interview", "Offer", "Hired"] as const;
const WEIGHT = [0.3, 0.33, 0.2, 0.08, 0.09];
const DAY = 864e5;

/** mulberry32: a small seeded generator, so a fixture is the same on every machine. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function sampleSnapshot(n: number, o: { seed?: number; demoShare?: number; asOf?: string } = {}): OneSnapshot {
  const r = rng(o.seed ?? 7), asOf = o.asOf ?? "2026-12-14T09:30:00Z", now = Date.parse(asOf), demoShare = o.demoShare ?? 0.9;
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const entries: SnapshotEntry[] = [];
  for (let i = 0; i < n; i++) {
    let u = r(), s = 0; while (s < WEIGHT.length - 1 && u > WEIGHT[s]) { u -= WEIGHT[s]; s++; }
    const stage = STAGES[s], inStage = r() * (s === 4 ? 30 : 34), before = r() * 12;
    const kind = s === 4 ? null : r() < 0.14 ? "decision" : r() < 0.05 ? "calendar" : null;
    const changed = new Date(now - inStage * DAY).toISOString(), created = new Date(now - (inStage + before) * DAY).toISOString();
    const score = r() < 0.04 ? null : Math.round(30 + r() * 66);
    entries.push({
      id: "pe-" + String(i + 1).padStart(5, "0"), candidateId: "cand-" + (i + 1), candidateLabel: pick(FIRST) + " " + pick(LAST),
      jobId: "job-" + (i % JOBS.length), jobTitle: JOBS[i % JOBS.length], stage, status: "active", canonicalScore: score, matchScore: score,
      approvalKind: kind, approvalDetail: null, createdAt: created, stageChangedAt: changed, archetype: pick(["bau", "student", "career_switcher"]),
      roleFamily: null, sourceChannel: null, demo: r() < demoShare,
    });
  }
  return {
    asOf, tz: "Europe/Prague",
    stages: STAGES.map((id, i) => ({ id, label: id, role: i === 4 ? "terminal" : null })),
    cadence: { Accepted: 14, Screened: 7, Interview: 5, Offer: 3, Hired: null },
    entries, truncated: false, unread: [], invites: [], messages: [], outboxMore: false, relayConfigured: false, letters: [], letterText: {}, analyses: {}, timelines: {},
    slots: [{ value: new Date(now + DAY).toISOString(), label: "Tue 15 Dec · 10:00" }], calendarConnected: false, analytics: null, draftRoles: 0,
  };
}
