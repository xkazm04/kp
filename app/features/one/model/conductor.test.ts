// The conductor's phrasing of record: the specific beats the general, a view word is not a name, and
// unknown words are null, never a guess. (What the lens does with each intent: resolve-conductor.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchIntent } from "./conductor.ts";

test("typed words land on their intent", () => {
  const cases: [string, string][] = [
    ["what needs me today?", "needs"], ["any decisions waiting on me", "decisions"], ["show me the pipeline", "pipeline"],
    ["who is stalled", "stalled"], ["interviews this week", "calendar"], ["upcoming interviews", "interviews"],
    ["who is waiting for an interview", "calendar"], ["emails to approve", "letters"], ["drafts waiting", "letters"],
    ["outreach", "letters"], ["how are we doing", "funnel"], ["new arrivals", "arrivals"], ["drafts to publish", "drafts"],
    ["what was sent", "outbox"], ["reject everyone below 40% on backend", "rejectBelow"], ["advance the top 3", "advanceTop"],
    ["open the console", "console"],
  ];
  for (const [text, intent] of cases) assert.equal(matchIntent(text)?.intent, intent, text);
});

test("the specific beats the general: 'draft a JD' is not 'drafts'", () => {
  assert.equal(matchIntent("draft a JD for a designer")?.intent, "companionJd");
  assert.equal(matchIntent("analyse this CV")?.intent, "companionAnalyse");
  assert.equal(matchIntent("draft outreach to Jana")?.intent, "companionOutreach");
  assert.equal(matchIntent("today's digest")?.intent, "companionDigest");
});

test("open <name> is a person; open <view> is the view", () => {
  assert.deepEqual(matchIntent("open petr dvorak"), { intent: "openProfile", text: "petr dvorak" });
  assert.equal(matchIntent("open the pipeline")?.intent, "pipeline");
  assert.equal(matchIntent("open the calendar")?.intent, "calendar");
});

test("unknown words are null, never a guess", () => {
  for (const text of ["", "   ", "sing me a song", "xyzzy"]) assert.equal(matchIntent(text), null, text);
});
