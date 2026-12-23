// The lenses' acts through the app's own write doors (acts/app.ts), against a stubbed fetch: every
// person lands where the server's row says, a stale row is reported as moved (not "failed"), a
// partly refused batch moves only who it moved, and a letter is never released past a refused
// approval (the I11 contract: a named approver, the 403/409 refusals each with their own code).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createOneModel, letterMoved } from "../model/model.ts";
import { sampleSnapshot } from "../model/sample.ts";
import { appDoors } from "./app.ts";

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; calls = []; });

function stub(answer: (c: Call) => { status: number; body: unknown }) {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const c = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(c);
    const a = answer(c);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
const row = (id: string, stage: string, over: Record<string, unknown> = {}) => ({ id, stage, status: "active", approvalKind: null, approvalDetail: null, stageChangedAt: "2026-12-23T10:00:00.000Z", ...over });

test("one advance: the door gets the person's stage as expectedStage, and they land on the stage it answered", async () => {
  const m = createOneModel(sampleSnapshot(200));
  const e = m.entries.find((x) => x.next && x.waiting)!;
  // the hybrid handoff: accepted, but the plan keeps them in the stage on the calendar gate
  stub(() => ({ status: 200, body: { entry: row(e.id, e.stage, { approvalKind: "calendar" }), routedToHumanRound: true } }));
  const r = await appDoors.run(m.plan("advance", [e.id]), m);
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [["POST", `/api/pipeline/${e.id}`]]);
  assert.deepEqual(calls[0].body, { action: "accept", expectedStage: e.stage });
  assert.ok(r.ok);
  assert.equal(r.truths[0].stage, e.stage, "not the plan's next stage: the server's");
  assert.equal(r.routed, 1);
});

test("a stale advance is reported as moved, with the fresh row to place them by", async () => {
  const m = createOneModel(sampleSnapshot(200));
  const e = m.entries.find((x) => x.next)!;
  stub(() => ({ status: 409, body: { error: "x", code: "PIPELINE_STAGE_CHANGED", entry: row(e.id, "Interview") } }));
  const r = await appDoors.run(m.plan("advance", [e.id]), m);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.stale && r.code === "PIPELINE_STAGE_CHANGED");
  assert.ok(!r.ok && r.truths[0].stage === "Interview");
});

test("many people: one batch call with each person's own expectedStage; the refused are not moved", async () => {
  const m = createOneModel(sampleSnapshot(200));
  const [a, b, c] = m.entries.filter((x) => x.next).slice(0, 3);
  stub((call) => {
    if (call.url === "/api/pipeline/batch") return { status: 200, body: { ok: true, results: [{ id: a.id, ok: true }, { id: b.id, ok: false, code: "PIPELINE_MOVE_CONFLICT" }, { id: c.id, ok: true }] } };
    // the board read after the batch: c has left the active board
    return { status: 200, body: { entries: [row(a.id, "Interview"), row(b.id, b.stage)] } };
  });
  const r = await appDoors.run(m.plan("reject", [a.id, b.id, c.id]), m);
  assert.deepEqual(calls.map((x) => x.url), ["/api/pipeline/batch", "/api/pipeline"]);
  assert.deepEqual((calls[0].body as { items: unknown[] }).items, [a, b, c].map((x) => ({ id: x.id, action: "reject", expectedStage: x.stage })));
  assert.ok(r.ok);
  assert.deepEqual(r.truths.map((t) => [t.id, t.status]), [[a.id, "active"], [c.id, "closed"]]);
  assert.deepEqual(r.refused, [{ id: b.id, code: "PIPELINE_MOVE_CONFLICT" }]);
});

function withHeld() {
  const snap = sampleSnapshot(200);
  const e = snap.entries[0];
  snap.letters = [{ id: "L1", entryId: e.id, subject: "Hello", state: "drafted", revision: 4, createdAt: snap.asOf, demo: false }];
  snap.letterText = { [e.id]: { body: "Dear…", recipient: "a@example.com", forecastReason: null } };
  const m = createOneModel(snap);
  return { m, e: m.get(e.id)! };
}

test("a release approves the revision that was read, as the session, then sends; its delivery is the door's", async () => {
  const { m, e } = withHeld();
  stub((c) => (c.url.endsWith("/approve") ? { status: 200, body: { letter: { revision: 4, approvedBy: "Lab Reviewer" } } } : { status: 200, body: { delivery: "queued" } }));
  const r = await appDoors.run(m.plan("approve", [e.id]), m);
  assert.deepEqual(calls.map((c) => c.url), ["/api/outreach-letters/L1/approve", "/api/outreach-letters/L1/release"]);
  assert.deepEqual(calls[0].body, { revision: 4 });
  assert.ok(r.ok && r.delivery === "queued" && r.letterState === "released");
});

test("an unnamed approver is refused 403 and nothing is released", async () => {
  const { m, e } = withHeld();
  stub(() => ({ status: 403, body: { error: "x", code: "OUTREACH_APPROVER_UNNAMED" } }));
  const r = await appDoors.run(m.plan("approve", [e.id]), m);
  assert.deepEqual(calls.map((c) => c.url), ["/api/outreach-letters/L1/approve"], "the release door is never reached");
  assert.ok(!r.ok && r.code === "OUTREACH_APPROVER_UNNAMED" && !r.stale && r.letterState === null);
});

test("a stale release is refused 409, nothing is sent, and the letter is back in draft", async () => {
  const { m, e } = withHeld();
  stub((c) => (c.url.endsWith("/approve") ? { status: 200, body: { letter: { revision: 4 } } } : { status: 409, body: { error: "x", code: "OUTREACH_APPROVAL_STALE" } }));
  const r = await appDoors.run(m.plan("approve", [e.id]), m);
  assert.ok(!r.ok && r.code === "OUTREACH_APPROVAL_STALE" && r.letterState === "drafted");
});

test("a letter already approved is only released: the approve door takes drafts and nothing else", async () => {
  const { m, e } = withHeld();
  for (const state of ["approved", "delivery_failed", "suppressed"]) {
    calls = []; e.held!.state = state;
    stub(() => ({ status: 200, body: { delivery: "sent" } }));
    const r = await appDoors.run(m.plan("approve", [e.id]), m);
    assert.deepEqual(calls.map((c) => c.url), ["/api/outreach-letters/L1/release"], state);
    assert.ok(r.ok && r.delivery === "sent");
  }
});

test("a letter re-read after its door refused must be the one the person read, or the act cannot go on", () => {
  const { m, e } = withHeld();
  const p = m.plan("approve", [e.id]);
  assert.equal(letterMoved(p), false);
  e.letter = { ...e.letter! };
  assert.equal(letterMoved(p), false, "the same text read again is the same letter");
  e.letter = { ...e.letter!, recipient: "someone.else@example.com" };
  assert.equal(letterMoved(p), true, "another recipient");
  e.letter = p.letter; e.held!.revision = 5;
  assert.equal(letterMoved(p), true, "another revision");
});

test("a scheduling link goes through the invite door, and its delivery is the door's", async () => {
  const m = createOneModel(sampleSnapshot(200));
  const e = m.entries.find((x) => x.next)!;
  stub((c) => (c.method === "POST" ? { status: 200, body: { delivery: "failed" } } : { status: 200, body: { entry: row(e.id, e.stage, { approvalKind: "calendar" }) } }));
  const plan = m.plan("link", [e.id]);
  const r = await appDoors.run(plan, m);
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [["POST", "/api/schedule/invite"], ["GET", `/api/pipeline/${e.id}`]]);
  assert.deepEqual(calls[0].body, { entryId: e.id });
  assert.ok(r.ok && r.delivery === "failed", "a link whose email did not go out is not called sent");
  m.apply(plan, r);
  assert.equal(m.get(e.id)!.invite?.status, "pending", "no time is picked yet");
});

test("a booking sends the dated grid cell in the interview zone, not the slots read's instant", async () => {
  const snap = sampleSnapshot(200);
  snap.tz = "Europe/Prague";
  const m = createOneModel(snap);
  const e = m.entries.find((x) => x.next)!;
  // 09:00Z on a Thursday in winter is 10:00 in Prague: the cell the recruiter would click
  const slot = { value: "2026-12-24T09:00:00.000Z", label: "Thu 24 Dec · 10:00" };
  stub((c) => (c.method === "POST" ? { status: 200, body: { slot: slot.value, confirmation: { delivery: "queued" } } } : { status: 200, body: { entry: row(e.id, e.stage) } }));
  const r = await appDoors.run(m.plan("book", [e.id], { slot }), m);
  assert.deepEqual(calls[0].body, { action: "book", entryId: e.id, dateSlot: "2026-12-24 10:00" });
  assert.deepEqual(calls.map((c) => c.url), ["/api/schedule", `/api/pipeline/${e.id}`]);
  assert.ok(r.ok && r.delivery === "queued");
});

test("no answer at all is a failure with no code, never a success", async () => {
  const m = createOneModel(sampleSnapshot(200));
  const e = m.entries.find((x) => x.next)!;
  globalThis.fetch = (async () => { throw new TypeError("network"); }) as typeof fetch;
  const r = await appDoors.run(m.plan("advance", [e.id]), m);
  assert.ok(!r.ok && r.code === null && !r.stale);
});
