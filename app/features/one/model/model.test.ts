// The One model's invariants, on a seeded pipeline of 1,000 and of 10,000 people: every person is in
// exactly one state, the four state questions partition the pipeline, an act is a plan before it is
// a write, and a person lands only where the door's answer puts them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { askPeople } from "./asks.ts";
import { createOneModel, stateOf } from "./model.ts";
import { sampleSnapshot } from "./sample.ts";
import { memoryDoors } from "../acts/memory.ts";
import { done, truthOf } from "../acts/truth.ts";

for (const n of [1000, 10000]) {
  test(`${n} people: the four state questions partition the pipeline`, () => {
    const m = createOneModel(sampleSnapshot(n));
    assert.equal(m.entries.length, n);
    const parts = (["needs", "late", "clock", "hired"] as const).map((id) => askPeople(m, id) ?? []);
    assert.equal(parts.reduce((s, xs) => s + xs.length, 0), n, "every person answers exactly one of them");
    const seen = new Set(parts.flat().map((e) => e.id));
    assert.equal(seen.size, n, "nobody answers two");
    for (const e of m.entries) {
      const s = stateOf(e);
      assert.ok(["wait", "book", "late", "clock", "hired"].includes(s));
      assert.equal(e.waiting, e.gate != null, `${e.id}: waiting means an approval is open`);
      if (e.stage === "Hired") assert.equal(e.limit, null, "the last stage runs no clock");
    }
    assert.equal(m.demoCount, m.entries.filter((e) => e.demo).length);
  });
}

test("an advance moves the person only where the door's answer puts them", async () => {
  const m = createOneModel(sampleSnapshot(1000));
  const e = m.entries.find((x) => x.waiting && x.next && x.gate === "decision");
  assert.ok(e, "the sample has someone to decide on");
  const before = { ...e };
  const plan = m.plan("advance", [e.id]);
  assert.equal(m.history.length, 0, "a plan writes nothing");
  const r = await memoryDoors.run(plan, m);
  assert.ok(r.ok);
  assert.equal(e.stage, before.stage, "nothing moves until the answer is applied");
  m.apply(plan, r);
  assert.equal(e.stage, before.next);
  assert.equal(e.waiting, false);
  assert.equal(e.limit, m.CAD[before.next ?? ""] ?? null);
  assert.equal(m.history.length, 1);
});

test("the server's row wins over the plan: an accept that keeps them on their stage keeps them there", () => {
  const m = createOneModel(sampleSnapshot(1000));
  const e = m.entries.find((x) => x.waiting && x.next && x.gate === "decision")!;
  const plan = m.plan("advance", [e.id]);
  // the hybrid handoff: the scorecard is accepted, the stage stays, the calendar gate re-arms
  m.apply(plan, done([{ ...truthOf(e), approvalKind: "calendar", approvalDetail: "Tue 14:00" }], { routed: 1 }));
  assert.equal(e.stage, plan.people[0].stage);
  assert.equal(e.gate, "calendar");
  assert.equal(stateOf(e), "book");
});

test("a refused person is not touched, and a closed row leaves the live pipeline", () => {
  const m = createOneModel(sampleSnapshot(1000));
  const [a, b] = m.entries.filter((x) => x.next).slice(0, 2);
  const stageB = b.stage;
  const plan = m.plan("reject", [a.id, b.id]);
  m.apply(plan, done([{ ...truthOf(a), status: "rejected" }], { refused: [{ id: b.id, code: "PIPELINE_STAGE_CHANGED" }] }));
  assert.equal(a.rejected, true);
  assert.equal(m.entries.includes(a), false);
  assert.equal(askPeople(m, "needs")?.some((x) => x.id === a.id), false);
  assert.equal(b.rejected, false);
  assert.equal(b.stage, stageB);
});

test("the sample is deterministic: the same n is the same people", () => {
  assert.deepEqual(sampleSnapshot(50).entries, sampleSnapshot(50).entries);
  assert.notDeepEqual(sampleSnapshot(50, { seed: 8 }).entries, sampleSnapshot(50).entries);
});
