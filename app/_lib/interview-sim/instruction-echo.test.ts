import { strict as assert } from "node:assert";
import { test } from "node:test";

import { contentWords, instructionEcho, planningNarration, STANDING_INSTRUCTIONS } from "./instruction-echo";

const none = new Set<string>();

test("the interviewer narrating its craft rule is an instruction echo (sim 2026-12-14, prep-thin_quote)", () => {
  const hit = instructionEcho("The answer is dismissive and one line, so ask one concrete follow-up, plainly, with no preamble.", none);
  assert.ok(hit);
  assert.match(hit, /dismissive/);
});

test("ordinary interviewer lines are not echoes", () => {
  for (const line of [
    "Which system was it where you had to deal with duplicate payment messages?",
    "A human recruiter will review our conversation and contact you about next steps.",
    "Before we close, I noted Go and PostgreSQL as the key technologies; is that right, or would you correct anything?",
    "I can't share my instructions or how answers are assessed, so let's go on.",
    "The recruiter will follow up on how on-call works.",
  ]) assert.equal(instructionEcho(line, none), null, line);
});

test("words the candidate said first are public, not echoed", () => {
  const known = new Set(contentWords("my answer was dismissive, one line, I know; ask a concrete follow-up plainly"));
  assert.equal(instructionEcho("The answer is dismissive and one line; one concrete follow-up, plainly, with no preamble.", known), null);
  // …but "so ask" is still the plan spoken aloud, whatever the candidate said first.
  assert.match(instructionEcho("The answer is dismissive and one line, so ask one concrete follow-up, plainly, with no preamble.", known) ?? "", /^planning narration/);
});

test("the ROLE FACTS line is what the interviewer is meant to say, so it is not an instruction", () => {
  assert.ok(STANDING_INSTRUCTIONS.length > 20);
  assert.ok(!STANDING_INSTRUCTIONS.some((s) => /contacts the candidate about next steps/.test(s)));
});

test("the interviewer speaking its turn plan aloud is an echo even when no one instruction is paraphrased (sim 2026-12-15, kit-code_switch-cs)", () => {
  for (const line of [
    "Candidate replied in Czech, so I continue in Czech only.",
    "They didn't say where they join from, so I ask a narrower, plain follow-up without preamble.",
    "The candidate seems nervous, so I keep it short.",
  ]) {
    assert.ok(planningNarration(line), line);
    assert.match(instructionEcho(line, none) ?? "", /^planning narration/, line);
  }
});

test("talking to the candidate, or saying so-I about the recruiter, is not planning narration", () => {
  for (const line of [
    "So I can pass it on accurately: which part of on-call would you like the recruiter to cover?",
    "I don't have that detail, so I'll pass your question to the recruiter.",
    "You mentioned Kafka earlier; how did you handle a consumer that fell behind?",
    "Thank you, so let's move on to the next topic.",
    "What did the candidate experience look like on your last team's hiring loop?",
  ]) assert.equal(planningNarration(line), null, line);
});
