// The app's reads folded into one snapshot (adapt.ts): the board's own demo stamp reaches every
// record about that person, the stage limits are the product's clock, a failed read is named rather
// than drawn as zero, and a body that is not a board is no snapshot at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { slaForStage } from "../../../_lib/aging-policy.ts";
import { adaptAnalysis, adaptEvents, adaptSnapshot, type OneBodies } from "./adapt.ts";
import { createOneModel } from "./model.ts";

const AS_OF = "2026-12-23T10:00:00.000Z";
const stages = [
  { id: "Accepted", label: "Accepted", role: "entry" },
  { id: "Screened", label: "Screened", role: "screening", slaDays: 9 },
  { id: "Hired", label: "Hired", role: "terminal" },
];
const entry = (id: string, over: Record<string, unknown> = {}) => ({
  id, candidateId: "c-" + id, candidateLabel: "Person " + id, jobId: "j1", jobTitle: "Role", stage: "Accepted", status: "active",
  canonicalScore: 70, matchScore: 60, approvalKind: null, approvalDetail: null,
  createdAt: "2026-12-20T00:00:00.000Z", stageChangedAt: "2026-12-20T00:00:00.000Z", demo: false, ...over,
});
const bodies = (over: Partial<OneBodies> = {}): OneBodies => ({
  pipeline: { entries: [entry("a", { demo: true }), entry("b"), entry("gone", { status: "rejected" })], stages, truncated: false },
  schedule: { invites: [{ id: "i1", entryId: "a", candidateLabel: "Person a", status: "confirmed", slotAt: "2026-12-24T09:00:00.000Z" }], interviewTz: "Europe/Berlin" },
  slots: { slots: [{ value: "2026-12-24 10:00", label: "Thu 24 Dec · 10:00" }], calendarStatus: "checked" },
  comms: { messages: [{ id: "m1", ref: "b", recipient: "b@example.com", subject: "Hi", status: "queued", bounced: false, createdAt: AS_OF }], relayConfigured: false, hasMore: true },
  letters: { letters: [{ id: "l1", entryId: "a", subject: "Hello", state: "drafted", revision: 3, createdAt: AS_OF }] },
  analytics: { windowDays: 30, funnel: [{ stage: "Accepted", reached: 2, current: 1, conversionPct: 50 }], offers: { extended: 4 } },
  ...over,
});

test("the board read is the snapshot's spine: active rows only, the axis, the cut, the zone", () => {
  const s = adaptSnapshot(bodies(), AS_OF);
  assert.ok(s);
  assert.deepEqual(s.entries.map((e) => e.id), ["a", "b"], "a closed row is not drawn");
  assert.deepEqual(s.stages.map((x) => x.id), ["Accepted", "Screened", "Hired"]);
  assert.equal(s.truncated, false);
  assert.equal(s.tz, "Europe/Berlin");
  assert.equal(s.calendarConnected, true);
  assert.equal(s.analytics?.offersExtended, 4);
  assert.equal(adaptSnapshot(bodies({ pipeline: { truncated: true, entries: [], stages } }), AS_OF)?.truncated, true);
});

test("stage limits are the product's one clock: a workspace's own slaDays, the role default, none at the end", () => {
  const s = adaptSnapshot(bodies(), AS_OF)!;
  assert.equal(s.cadence.Screened, 9, "the team's own cadence for the column");
  assert.equal(s.cadence.Accepted, slaForStage("Accepted", null, [{ id: "Accepted", label: "Accepted", role: "entry" }]));
  assert.equal(s.cadence.Hired, null, "a hire has no clock");
});

test("the board's demo stamp reaches the person's invites, mail and letters, and only theirs", () => {
  const s = adaptSnapshot(bodies(), AS_OF)!;
  assert.deepEqual(s.entries.map((e) => [e.id, e.demo]), [["a", true], ["b", false]]);
  assert.equal(s.invites[0].demo, true);
  assert.equal(s.letters[0].demo, true);
  assert.equal(s.messages[0].demo, false);
  assert.equal(createOneModel(s).demoCount, 1, "the demo marking is shown because one seeded record exists");
});

test("a failed read is named, never drawn as zero; older mail makes the outbox a floor", () => {
  const s = adaptSnapshot(bodies({ schedule: null, analytics: null }), AS_OF)!;
  assert.deepEqual(s.unread, ["schedule", "analytics"]);
  assert.equal(s.analytics, null);
  assert.deepEqual(adaptSnapshot(bodies(), AS_OF)!.unread, []);
  assert.equal(adaptSnapshot(bodies(), AS_OF)!.outboxMore, true);
});

test("a body that is not a board is no snapshot: the page says the read failed", () => {
  assert.equal(adaptSnapshot(bodies({ pipeline: { error: "x", code: "PIPELINE_LIST_FAILED" } }), AS_OF), null);
  assert.equal(adaptSnapshot(bodies({ pipeline: null }), AS_OF), null);
});

test("the profile read has no salary or interview questions: they are absent, not invented", () => {
  const a = adaptAnalysis({
    slug: "s", candidateLabel: null, cvText: null, verdict: { overall: 72, jobFit: null }, total: 72,
    parts: [{ key: "skills", value: 20, max: 30 }], jobFit: { score: 70, summary: "Fits.", matching: [], missing: [], unproven: [] },
    strengths: ["x"], gaps: ["y"], softSignals: [], skills: [], roleFamily: null, seniority: null, engine: null, createdAt: null,
  });
  assert.equal(a.salary, null);
  assert.deepEqual(a.questions, []);
  assert.equal(a.engine, "—", "an unknown producer is never claimed as either");
  assert.equal(a.parts?.skills, 20);
  assert.deepEqual(adaptEvents({ events: [{ kind: "advanced", toStage: "Screened", createdAt: AS_OF, actor: null }] }), [{ kind: "advanced", toStage: "Screened", createdAt: AS_OF, actor: null }]);
  assert.equal(adaptEvents({ nope: 1 }), null);
});
