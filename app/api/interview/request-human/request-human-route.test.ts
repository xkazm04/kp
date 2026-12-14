// POST /api/interview/request-human — the candidate's "I'd rather talk to a person"
// (spark free-interview-link, WP3), driven through the REAL handler against an isolated
// DB. Pins:
//   - a candidate interview's first request raises the `human_interview` approval (note
//     in its detail) + a `human_interview_requested` event, and the Decisions count sees it;
//   - the second request is idempotent ({ already: true }, nothing new written);
//   - another pending gate is NEVER overwritten (the event still records the request);
//   - a rehearsal / entry-less session records nothing on any pipeline;
//   - bad / completed / revoked tokens are refused with the existing codes; rate-limited;
//   - the answer is the two-field projection — no internal id on the wire;
//   - erasure clears the candidate's note; the owner's resolve door clears the gate.
//
// unit-db.ts must stay the first project import (isolated throwaway DB).
import { cleanupUnitDb } from "../../../_lib/testing/unit-db.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { POST } from "./route.ts";
import { POST as ENTRY_POST } from "../../pipeline/[id]/route.ts";
import {
  createInterviewSession,
  getInterviewSessionByToken,
  revokeInterviewSession,
} from "../../../_lib/db/interviews.ts";
import { ensureDb } from "../../../_lib/db/core.ts";
import { anonymizeEntry, createPipelineEntry, getPipelineEntry, listPipelineEventsForEntry, setApproval } from "../../../_lib/db/pipeline.ts";
import { DEFAULT_WORKSPACE_ID } from "../../../_lib/db/workspaces.ts";
import { attentionCounts } from "../../../_lib/attention.ts";
import { parseHumanInterviewRequest } from "../../../_lib/approval-kinds.ts";

after(() => cleanupUnitDb());

const WS = DEFAULT_WORKSPACE_ID;

function req(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/interview/request-human", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function ask(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await POST(req(body));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function candidateSession(candidateId: string) {
  const { entry } = createPipelineEntry({ candidateId, candidateLabel: `Cand ${candidateId}`, jobId: "job-rh", jobTitle: "QA Engineer", locale: "en" });
  // A clean slate: whatever the add raised, this candidate is waiting on nobody.
  setApproval(entry.id, null, "", WS);
  const session = createInterviewSession({ provider: "relay", mode: "candidate", entryId: entry.id, candidateLabel: entry.candidateLabel, jobId: "job-rh", jobTitle: "QA Engineer", durationMin: 20 });
  return { entry, session };
}

const requests = (entryId: string) => listPipelineEventsForEntry(entryId, 50, WS).filter((e) => e.kind === "human_interview_requested");

test("first request raises the human_interview gate + event; the Decisions count sees it; the second is idempotent", async () => {
  const { entry, session } = candidateSession("cand-rh-1");
  const before = attentionCounts(WS).decisions;

  const first = await ask({ token: session.token, note: "  I'd prefer to speak with a person, mornings work best.  " });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { requested: true, already: false }, "the projection: two fields, no id");
  assert.doesNotMatch(JSON.stringify(first.body), new RegExp(`${entry.id}|${session.id}`), "no internal id on the wire");

  const live = getPipelineEntry(entry.id, WS)!;
  assert.equal(live.approvalKind, "human_interview");
  const parsed = parseHumanInterviewRequest(live.approvalKind, live.approvalDetail);
  assert.equal(parsed?.note, "I'd prefer to speak with a person, mornings work best.");
  assert.ok(parsed?.requestedAt, "the request time rides the detail");
  assert.equal(requests(entry.id).length, 1);
  assert.equal(requests(entry.id)[0].detail, "candidate", "the note never rides the event");
  assert.ok(getInterviewSessionByToken(session.token)?.humanRequestedAt, "the session carries the stamp");
  assert.equal(attentionCounts(WS).decisions, before + 1, "the Decisions badge counts the request");
  assert.equal(getInterviewSessionByToken(session.token)?.status, "created", "the AI link stays open");

  const second = await ask({ token: session.token, note: "again" });
  assert.deepEqual(second.body, { requested: true, already: true });
  assert.equal(requests(entry.id).length, 1, "a repeat writes nothing");
  assert.equal(parseHumanInterviewRequest("human_interview", getPipelineEntry(entry.id, WS)!.approvalDetail)?.note, "I'd prefer to speak with a person, mornings work best.");
});

test("another pending gate is never overwritten — the request is still on the timeline", async () => {
  const { entry, session } = candidateSession("cand-rh-2");
  setApproval(entry.id, "scorecard_review", JSON.stringify({ recommendation: "advance" }), WS);
  const res = await ask({ token: session.token });
  assert.deepEqual(res.body, { requested: true, already: false });
  assert.equal(getPipelineEntry(entry.id, WS)!.approvalKind, "scorecard_review", "the scorecard review stands");
  assert.equal(requests(entry.id).length, 1);
});

test("a rehearsal / entry-less session records nothing on any pipeline", async () => {
  const demo = createInterviewSession({ provider: "openai", mode: "candidate", candidateLabel: "Demo", jobTitle: "Demo role", durationMin: 10 });
  const res = await ask({ token: demo.token });
  assert.deepEqual(res.body, { requested: true, already: false });
  assert.deepEqual((await ask({ token: demo.token })).body, { requested: true, already: true }, "idempotent without an entry too");
  const { entry } = candidateSession("cand-rh-3");
  const rehearsal = createInterviewSession({ provider: "relay", mode: "test", entryId: entry.id, candidateLabel: "Recruiter", jobTitle: "QA Engineer", durationMin: 10 });
  await ask({ token: rehearsal.token });
  assert.equal(getPipelineEntry(entry.id, WS)!.approvalKind, null, "a test call never raises a gate on a real candidate");
  assert.equal(requests(entry.id).length, 0);
});

test("bad, completed and revoked links are refused with the existing codes; malformed bodies too", async () => {
  assert.deepEqual([(await ask({ token: "nope" })).status, (await ask({ token: "nope" })).body.code], [404, "INTERVIEW_LINK_NOT_FOUND"]);
  assert.equal((await ask({})).body.code, "INTERVIEW_LINK_NOT_FOUND");
  assert.equal((await ask("not json")).body.code, "VOICE_REQUEST_INVALID");
  const { session } = candidateSession("cand-rh-4");
  assert.equal((await ask({ token: session.token, note: 42 })).body.code, "VOICE_REQUEST_INVALID");
  assert.equal((await ask({ token: session.token, note: "x".repeat(20_000) })).status, 413, "the body is capped");

  const { session: done } = candidateSession("cand-rh-5");
  ensureDb().prepare(`UPDATE interview_sessions SET status='completed' WHERE id=?`).run(done.id);
  assert.deepEqual([(await ask({ token: done.token })).status, (await ask({ token: done.token })).body.code], [409, "INTERVIEW_ALREADY_COMPLETED"]);

  const { session: pulled } = candidateSession("cand-rh-6");
  revokeInterviewSession(pulled.id);
  assert.equal((await ask({ token: pulled.token })).body.code, "INTERVIEW_LINK_INACTIVE");
});

test("rate-limited per token", async () => {
  const { session } = candidateSession("cand-rh-7");
  const codes: number[] = [];
  for (let i = 0; i < 11; i++) codes.push((await ask({ token: session.token })).status);
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(200));
  assert.equal(codes[10], 429);
});

test("erasure clears the candidate's note; the owner's resolve door clears the gate", async () => {
  const { entry, session } = candidateSession("cand-rh-8");
  await ask({ token: session.token, note: "My name is Private Person" });
  const resolve = (id: string) =>
    ENTRY_POST(
      new NextRequest(`http://localhost/api/pipeline/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "resolve_human_interview" }) }),
      { params: Promise.resolve({ id }) }
    );

  const { entry: other, session: otherSession } = candidateSession("cand-rh-9");
  await ask({ token: otherSession.token });
  const ok = await resolve(other.id);
  assert.equal(ok.status, 200);
  assert.equal(getPipelineEntry(other.id, WS)!.approvalKind, null, "the gate is cleared");
  assert.equal(getPipelineEntry(other.id, WS)!.stage, other.stage, "nothing moved");
  assert.equal(listPipelineEventsForEntry(other.id, 50, WS).filter((e) => e.kind === "human_interview_resolved").length, 1);
  const again = await resolve(other.id);
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { code?: string }).code, "PIPELINE_NO_HUMAN_INTERVIEW_REQUEST");

  anonymizeEntry(entry.id, "erasure", WS);
  const erased = getPipelineEntry(entry.id, WS)!;
  assert.equal(erased.approvalKind, "human_interview", "someone still owes them an answer");
  assert.ok(!String(erased.approvalDetail ?? "").includes("Private Person"), "the note is gone");
});
