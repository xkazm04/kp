// The per-person parsers: each folds what its route returns and refuses what it does not (an unknown
// body is "could not be read", never "nothing here").
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBookingConfirmation, parseBookingForecast, parseLetter, parseProfile, parseTimelineAnalysis, profileSlug } from "./parse.ts";

test("a held letter reads with its preview; none held is a real answer", () => {
  assert.deepEqual(parseLetter({ letter: null, preview: null }), { letter: null, preview: null });
  assert.equal(parseLetter({ messages: [] }), null);
  const r = parseLetter({
    letter: { id: "ol-1", entryId: "pe-1", state: "drafted", revision: 3, subject: "A role", body: "Dear Ana", lang: "en", createdAt: "a", updatedAt: "b" },
    preview: { subject: "A role", body: "Dear Ana\n--\nfooter", recipient: "ana@example.cz", forecast: "local", forecastReason: null },
  });
  assert.ok(r?.letter && r.preview);
  assert.equal(r.letter.revision, 3);
  assert.equal(r.preview.forecast, "local");
});

test("the profile link prefers the confirmed analysis, then falls back to the seeded one", () => {
  const link = parseTimelineAnalysis({
    items: [
      { kind: "invite", at: "2026-10-01" },
      { kind: "analysis", slug: "by-name", labelOnly: true, at: "2026-10-05" },
      { kind: "analysis", slug: "by-job", labelOnly: false, at: "2026-09-01" },
    ],
  });
  assert.deepEqual(link, { slug: "by-job", labelOnly: false });
  assert.deepEqual(parseTimelineAnalysis({ items: [] }), { slug: null });
  assert.equal(parseTimelineAnalysis({}), null);
  assert.deepEqual(profileSlug({ slug: null }, "cand-7"), { slug: "seed-cand-7", labelOnly: false, source: "seed" });
  assert.equal(profileSlug({ slug: null }, null), null);
});

test("the profile summary reads the CV text, the verdict and the five parts with their maxima", () => {
  assert.equal(parseProfile({ slug: "x" }), null, "no analysis payload is not a profile");
  const p = parseProfile({
    slug: "seed-cand-1",
    candidateLabel: "Ana",
    engine: "deterministic",
    createdAt: "2024-01-01T00:00:00Z",
    analysis: {
      candidate: { rawText: "Ana\nBackend", skills: ["Go", ""] },
      score: { total: 70, experience: 20, skills: 22, roleSeniority: 15, education: 8, traits: 5 },
      jobFit: { score: 64, summary: "Solid", matchingSkills: ["Go"], missingSkills: ["K8s"], unprovenSkills: null },
      strengths: ["Ships"],
      gaps: ["No cloud"],
      softSignals: { strengths: [{ key: "k", label: "Owner", detail: "d" }], antipatterns: [{ key: "j", label: "Hops", detail: "d" }], summary: "" },
    },
  });
  assert.ok(p);
  assert.equal(p.cvText, "Ana\nBackend");
  assert.equal(p.verdict.overall, 70, "the reconciled component sum");
  assert.deepEqual(p.parts.map((x) => [x.key, x.value, x.max]), [["experience", 20, 25], ["skills", 22, 30], ["roleSeniority", 15, 23], ["education", 8, 12], ["traits", 5, 10]]);
  assert.deepEqual(p.jobFit?.missing, ["K8s"]);
  assert.deepEqual(p.jobFit?.unproven, []);
  assert.deepEqual(p.softSignals.map((s) => s.side), ["strength", "watch"]);
  assert.deepEqual(p.skills, ["Go"]);
});

test("a booking's confirmation: the forecast and the claim keep the closed vocabulary", () => {
  assert.deepEqual(parseBookingForecast({ confirmation: { recipient: "ana@example.com", forecast: "local", reason: null } }), {
    forecast: "local",
    recipient: "ana@example.com",
    reason: null,
  });
  assert.deepEqual(parseBookingForecast({ confirmation: { recipient: null, forecast: "withheld", reason: "suppressed" } }), {
    forecast: "withheld",
    recipient: null,
    reason: "suppressed",
  });
  // A withheld forecast with no known reason, or an unknown forecast, is not a reading.
  assert.equal(parseBookingForecast({ confirmation: { forecast: "withheld", reason: "maybe" } }), null);
  assert.equal(parseBookingForecast({ confirmation: { forecast: "delivered" } }), null);
  assert.equal(parseBookingForecast({}), null);

  assert.deepEqual(parseBookingConfirmation({ delivery: "queued", reason: null }), { delivery: "queued", reason: null });
  assert.deepEqual(parseBookingConfirmation({ delivery: "withheld", reason: "unaddressable" }), { delivery: "withheld", reason: "unaddressable" });
  // An older server says nothing: no line, never a guessed "sent".
  assert.equal(parseBookingConfirmation(undefined), null);
  assert.equal(parseBookingConfirmation({ delivery: "delivered" }), null);
});
