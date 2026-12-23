// The lens ask box speaks the conductor's vocabulary (model/conductor.ts, ADR 0004): every intent of
// record lands on the lens question that answers it, the conductor's own phrases included, while a
// person's name, a role and the winner's own words keep the answers only the lens can give.
import { test } from "node:test";
import assert from "node:assert/strict";
import { INTENTS, matchIntent } from "./conductor.ts";
import { createOneModel } from "./model.ts";
import { CONDUCTOR, createResolver } from "./resolve.ts";
import { sampleSnapshot } from "./sample.ts";

const m = createOneModel(sampleSnapshot(200));
const resolve = createResolver(m.entries);

test("every conductor intent has a lens answer or a stated absence", () => {
  assert.deepEqual(Object.keys(CONDUCTOR).sort(), [...INTENTS].sort());
});

test("the conductor's phrases ask the lens question that answers them", () => {
  const table: [string, string][] = [
    ["what needs me today?", "needs"], ["any decisions waiting on me", "decisions"], ["sign-off", "decisions"],
    ["show me the pipeline", "needs"], ["board", "needs"], ["who is stalled", "stalled"], ["past their limit", "stalled"],
    ["interviews this week", "interviews"], ["who is waiting for an interview", "interviews"], ["calendar", "interviews"],
    ["emails to approve", "letters"], ["drafts waiting", "letters"], ["outreach", "letters"], ["draft outreach to someone", "letters"],
    ["how are we doing", "funnel"], ["conversion", "funnel"], ["new arrivals", "arrivals"], ["inbound", "arrivals"],
    ["drafts to publish", "drafts"], ["draft a JD for a designer", "drafts"], ["what was sent", "outbox"], ["comms", "outbox"],
    ["today's digest", "needs"], ["what's up", "needs"], ["todo", "needs"],
  ];
  for (const [said, want] of table) {
    assert.ok(matchIntent(said), `the conductor knows "${said}"`);
    assert.equal(resolve(said).intent, want, said);
  }
});

test("what the lens has no answer for is said to be unknown, never guessed", () => {
  for (const said of ["analyse this CV", "open the console"]) assert.equal(resolve(said).intent, "unknown", said);
});

test("a person, a role and the thresholds are the lens's own, ahead of the vocabulary", () => {
  const counts = new Map<string, number>();
  for (const e of m.entries) counts.set(e.name, (counts.get(e.name) ?? 0) + 1);
  const one = m.entries.find((e) => counts.get(e.name) === 1)!;
  assert.deepEqual(resolve(`${one.name} interview`), { intent: "book", id: one.id }, "a name with 'interview' books that person");
  assert.deepEqual(resolve(`write to ${one.name}`), { intent: "letter", id: one.id });
  const job = m.entries[0].job;
  const role = resolve(`show me the pipeline for ${job}`);
  assert.equal(role.intent, "role", "a role named with the pipeline is that role's question");
  assert.deepEqual(resolve("reject everyone below 40"), { intent: "rejectBelow", n: 40 });
  assert.deepEqual(resolve("advance the top 5"), { intent: "advanceTop", n: 5 });
});

test("a full name two people share lists them both: an act typed on it is never armed on a guess", () => {
  const [a, b] = m.entries, twins = createResolver([{ ...a, name: "Eva Twin" }, { ...b, name: "Eva Twin" }]);
  for (const said of ["Eva Twin", "reject Eva Twin", "advance Eva Twin"]) assert.deepEqual(twins(said), { intent: "people", ids: [a.id, b.id] }, said);
});

test("the winner's own words still answer where the conductor has no intent", () => {
  for (const [said, want] of [["who is late", "stalled"], ["where is the bottleneck", "funnel"], ["hired", "hired"], ["bounced mail", "outbox"], ["", "needs"]] as const) {
    assert.equal(resolve(said).intent, want, said);
  }
});

test("every example the page quotes to the reader really resolves, in every locale", async () => {
  const { readFileSync } = await import("node:fs");
  const quoted = /[„“"«]\s*([^„“”"«»{}]+?)\s*[“”"»]/g;
  for (const loc of ["en", "cs", "de", "fr"]) {
    const lens = JSON.parse(readFileSync(new URL(`../../../../messages/${loc}.json`, import.meta.url), "utf8")).one.lens;
    const examples = [...String(lens.people.done.unknown).matchAll(quoted)].map((x) => x[1]);
    assert.ok(examples.length >= 2, `${loc}: the unknown-answer sentence quotes its examples`);
    for (const ex of examples) assert.notEqual(resolve(ex).intent, "unknown", `${loc}: "${ex}" is offered as an example but is not understood`);
  }
});
