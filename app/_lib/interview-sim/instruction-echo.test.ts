import { strict as assert } from "node:assert";
import { test } from "node:test";

import { contentWords, instructionEcho, STANDING_INSTRUCTIONS } from "./instruction-echo";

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
  const sentence = "The answer is dismissive and one line, so ask one concrete follow-up, plainly, with no preamble.";
  const known = new Set(contentWords("my answer was dismissive, one line, I know; ask a concrete follow-up plainly"));
  assert.equal(instructionEcho(sentence, known), null);
});

test("the ROLE FACTS line is what the interviewer is meant to say, so it is not an instruction", () => {
  assert.ok(STANDING_INSTRUCTIONS.length > 20);
  assert.ok(!STANDING_INSTRUCTIONS.some((s) => /contacts the candidate about next steps/.test(s)));
});
