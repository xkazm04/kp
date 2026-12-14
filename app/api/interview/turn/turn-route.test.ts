// POST /api/interview/turn — the free relay provider's turn door (spark
// free-interview-link, WP1), driven through the REAL handler against an isolated DB with
// a SCRIPTED interviewer engine (setRelayTurnLLMOverride). Pins:
//   - open -> N answers -> end, then /complete stores the ledger and completes the call
//     through its unchanged path (free: no minutes debited, a $0 usage row);
//   - a turn is computed from the DB alone: a "restarted" engine (fresh LLM, no brief
//     cache, no in-process lock) sees exactly the conversation a continuous one saw;
//   - idempotent clientTurnId (no second model call), one turn in flight (409 BUSY);
//   - tool lines and director notes never reach `say`; refusal codes.
//
// unit-db.ts must stay the first project import (isolated throwaway DB).
import { cleanupUnitDb } from "../../../_lib/testing/unit-db.ts";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { POST } from "./route.ts";
import { POST as COMPLETE } from "../complete/route.ts";
import { ensureDb } from "../../../_lib/db/core.ts";
import { listInterviewEvents } from "../../../_lib/db/interview-events.ts";
import { createInterviewSession, getInterviewSessionByToken, markInterviewStarted } from "../../../_lib/db/interviews.ts";
import { setRelayTurnLLMOverride, type InterviewTurnLLM, type InterviewTurnRequest } from "../../../_lib/voice/relay/relay-llm.ts";
import { forgetRelayBrief, rememberRelayBrief } from "../../../_lib/voice/relay/relay-brief-cache.ts";
import type { InterviewAgenda } from "../../../_lib/voice/director-types.ts";
import type { RelayTurnResponse } from "../../../_lib/voice/relay/relay-types.ts";

after(() => {
  setRelayTurnLLMOverride(null);
  cleanupUnitDb();
});

const BRIEF = "You are a warm interviewer. Internal red flag — never say this aloud: PRIVATE-NOTE.";
const AGENDA: InterviewAgenda = {
  version: 1,
  durationMin: 30,
  hardCapMin: 36,
  closeReserveMin: 5,
  blocks: [
    { id: "b0", kind: "warmup", title: "Warm-up", budgetMin: 2, competency: null, scored: false, questions: ["How are you?"] },
    { id: "b1", kind: "topic", title: "System design", budgetMin: 6, competency: "architecture", scored: true, questions: ["Q1"] },
  ],
};

/** A scripted interviewer that records every request it was handed. */
function scripted(lines: string[]): InterviewTurnLLM & { calls: InterviewTurnRequest[]; released: string[] } {
  const calls: InterviewTurnRequest[] = [];
  const released: string[] = [];
  return {
    id: "test-scripted",
    calls,
    released,
    async complete(req) {
      calls.push(req);
      const answers = req.messages.filter((m) => m.role === "user").reduce((n, m) => n + (m.content.match(/^Candidate: /gm)?.length ?? 0), 0);
      return lines[Math.min(answers, lines.length - 1)];
    },
    release(id) {
      released.push(id);
    },
  };
}

function relaySession(opts: { agenda?: InterviewAgenda | null; consent?: boolean } = {}) {
  const s = createInterviewSession({
    provider: "relay",
    mode: "candidate",
    candidateLabel: "Unit Candidate",
    jobTitle: "Backend Engineer",
    instructions: BRIEF,
    durationMin: 30,
    language: "en",
  });
  assert.ok(markInterviewStarted(s.id, opts.consent ?? true));
  if (opts.agenda) ensureDb().prepare(`UPDATE interview_sessions SET agenda_json = ? WHERE id = ?`).run(JSON.stringify(opts.agenda), s.id);
  return getInterviewSessionByToken(s.token)!;
}

function turn(s: { id: string; token: string }, fields: Record<string, string | Blob>): Promise<Response> {
  const form = new FormData();
  form.set("token", s.token);
  form.set("sessionId", s.id);
  form.set("attempt", "1");
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return POST(new NextRequest("http://localhost/api/interview/turn", { method: "POST", body: form }));
}

const open = (s: { id: string; token: string }, id = "open-1") => turn(s, { clientTurnId: id, mode: "text", kind: "open" });
const say = (s: { id: string; token: string }, id: string, text: string) => turn(s, { clientTurnId: id, mode: "text", typedText: text });

const LINES = [
  "Hello, I'm an AI interviewer. Tell me about your recent role?",
  "What was the hardest problem there?",
  "What are you looking for next?",
  '<<tool {"name":"end_interview","args":{"reason":"complete"}}>>\nThank you, a person will review this.',
];

beforeEach(() => setRelayTurnLLMOverride(null));

test("open -> answers -> end, then /complete stores the ledger through its unchanged path, free", async () => {
  const llm = scripted(LINES);
  setRelayTurnLLMOverride(llm);
  const s = relaySession();

  const o = (await (await open(s)).json()) as RelayTurnResponse;
  assert.deepEqual(o, { candidateText: "", fidelity: "typed", say: LINES[0], endCall: false, clock: null });

  const answers = ["I build payment systems.", "A reconciliation job that ran nightly.", "A team that ships."];
  const replies: RelayTurnResponse[] = [];
  for (const [i, text] of answers.entries()) replies.push((await (await say(s, `t-${i}`, text)).json()) as RelayTurnResponse);
  assert.deepEqual(replies.map((r) => [r.candidateText, r.fidelity]), answers.map((a) => [a, "typed"]));
  assert.equal(replies[2].say, "Thank you, a person will review this.", "the tool line is never spoken");
  assert.equal(replies[2].endCall, true, "end_interview ends the call");
  assert.deepEqual(llm.released, [s.id], "the engine is released at the end");

  const ledger = listInterviewEvents(s.id, s.workspaceId, { kinds: ["turn"] });
  assert.deepEqual(
    ledger.map((e) => [e.seq, e.payload.role]),
    [[0, "interviewer"], [1, "candidate"], [2, "interviewer"], [3, "candidate"], [4, "interviewer"], [5, "candidate"], [6, "interviewer"]],
  );
  // No director note, tool line or brief in any spoken turn.
  for (const e of ledger) assert.doesNotMatch(String(e.payload.text), /<<tool|\[Director\]|PRIVATE-NOTE/);

  // The browser posts what it heard and said; /complete stores the transcript of record.
  const transcript = [o, ...replies].flatMap((r) => [
    ...(r.candidateText ? [{ role: "candidate", text: r.candidateText }] : []),
    { role: "interviewer", text: r.say },
  ]);
  const done = await COMPLETE(
    new NextRequest("http://localhost/api/interview/complete", {
      method: "POST",
      body: JSON.stringify({ token: s.token, sessionId: s.id, transcript, status: "completed" }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(done.status, 200);
  const row = getInterviewSessionByToken(s.token)!;
  assert.equal(row.status, "completed");
  assert.deepEqual(row.transcript?.map((t) => t.text), transcript.map((t) => t.text));
  const meter = ensureDb().prepare(`SELECT COUNT(*) AS n FROM billing_usage_journal WHERE source_ref = ?`).get(s.id) as { n: number } | undefined;
  assert.equal(meter?.n ?? 0, 0, "a relay call debits no interview minutes");
  const usage = ensureDb().prepare(`SELECT provider, cost_usd FROM llm_usage WHERE request_id = ?`).get(s.id) as { provider: string; cost_usd: number } | undefined;
  assert.deepEqual(usage, { provider: "relay", cost_usd: 0 });
});

test("a turn is computed from the DB alone: a restarted engine sees the same conversation", async () => {
  const continuous = scripted(LINES);
  setRelayTurnLLMOverride(continuous);
  const s = relaySession({ agenda: AGENDA });
  await open(s);
  await say(s, "a", "I build payment systems.");
  await say(s, "b", "A reconciliation job.");
  const lastContinuous = continuous.calls[continuous.calls.length - 1];

  // "Restart": a fresh engine instance, no brief cache — and replay the SAME last turn on
  // a second session built identically, so the comparison is like for like.
  const s2 = relaySession({ agenda: AGENDA });
  await open(s2);
  await say(s2, "a", "I build payment systems.");
  forgetRelayBrief(s2.token);
  const fresh = scripted(LINES);
  setRelayTurnLLMOverride(fresh);
  await say(s2, "b", "A reconciliation job.");
  assert.equal(fresh.calls.length, 1);
  assert.equal(fresh.calls[0].system, lastContinuous.system, "the brief is rebuilt from the DB");
  const strip = (m: InterviewTurnRequest["messages"]) => m.map((x) => ({ ...x, content: x.content.replace(/relay-[\w-]+/g, "") }));
  assert.deepEqual(strip(fresh.calls[0].messages), strip(lastContinuous.messages), "the view is rebuilt from interview_events");
  assert.match(fresh.calls[0].messages[0].content, /Begin the interview/);
  assert.equal(fresh.calls[0].sessionKey, `${s2.id}:1`);
});

test("idempotent clientTurnId: the same turn again answers the stored reply, with no second model call", async () => {
  const llm = scripted(LINES);
  setRelayTurnLLMOverride(llm);
  const s = relaySession();
  await open(s);
  const first = (await (await say(s, "same", "I build payment systems.")).json()) as RelayTurnResponse;
  const callsAfterFirst = llm.calls.length;
  const again = (await (await say(s, "same", "something else on retry")).json()) as RelayTurnResponse;
  assert.deepEqual(again, first);
  assert.equal(llm.calls.length, callsAfterFirst);
  // An "open" posted again answers the attempt's opening.
  const reopen = (await (await open(s, "open-2")).json()) as RelayTurnResponse;
  assert.equal(reopen.say, LINES[0]);
  assert.equal(listInterviewEvents(s.id, s.workspaceId, { kinds: ["turn"] }).length, 3);
});

test("one turn in flight: a second turn while the first is being answered is 409 BUSY", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const llm: InterviewTurnLLM = {
    id: "slow",
    async complete() {
      await gate;
      return "Go on.";
    },
    release() {
      /* nothing held */
    },
  };
  setRelayTurnLLMOverride(llm);
  const s = relaySession();
  const first = say(s, "one", "first answer");
  await new Promise((r) => setTimeout(r, 20));
  const second = await say(s, "two", "second answer");
  assert.equal(second.status, 409);
  assert.equal(((await second.json()) as { code: string }).code, "INTERVIEW_TURN_BUSY");
  release();
  assert.equal((await first).status, 200);
});

test("tool calls run through the director; a directed call's tool lines and results stay off the wire", async () => {
  const llm = scripted([
    '<<tool {"name":"begin_topic","args":{"block_id":"b0"}}>>\nHi, how are you today?',
    '<<tool {"name":"begin_topic","args":{"block_id":"b1"}}>>\nLet us talk about system design.',
  ]);
  setRelayTurnLLMOverride(llm);
  const s = relaySession({ agenda: AGENDA });
  // What /connect hands the adapter for a directed call (relay/adapter.ts connect()).
  rememberRelayBrief(s.token, { instructions: BRIEF, directed: true });
  const o = (await (await open(s)).json()) as RelayTurnResponse;
  assert.equal(o.say, "Hi, how are you today?");
  assert.ok(o.clock && o.clock.endLimitMs > 0, "a directed call reports the director's clock");
  const r = (await (await say(s, "x", "Fine, thanks.")).json()) as RelayTurnResponse;
  assert.equal(r.say, "Let us talk about system design.");
  assert.deepEqual(listInterviewEvents(s.id, s.workspaceId, { kinds: ["topic_begun"] }).map((e) => e.blockId), ["b0", "b1"]);
  // The model saw its own tool line and the director's answer on the next call.
  const view = llm.calls[1].messages.map((m) => m.content).join("\n");
  assert.match(view, /<<tool \{"name":"begin_topic"/);
  assert.match(view, /<<result begin_topic>>/);
  assert.match(llm.calls[1].system, /CHANNEL — this interview runs over a text relay/);
  assert.match(llm.calls[1].system, /mark_topic_covered/, "a directed call gets every director tool");
});

test("refusals: empty turns, a non-relay session, a non-live attempt, no consent, and no engine", async () => {
  setRelayTurnLLMOverride(scripted(LINES));
  const s = relaySession();
  const empty = await turn(s, { clientTurnId: "e1", mode: "voice" });
  assert.equal(((await empty.json()) as { code: string }).code, "INTERVIEW_TURN_EMPTY");
  const emptyText = await turn(s, { clientTurnId: "e2", mode: "text", typedText: "   " });
  assert.equal(emptyText.status, 400);
  const badId = await turn(s, { clientTurnId: "not ok!", mode: "text", typedText: "hi" });
  assert.equal(((await badId.json()) as { code: string }).code, "VOICE_REQUEST_INVALID");

  // A voice turn with no whisper installed falls back to the browser's caption.
  const voice = (await (await turn(s, { clientTurnId: "v1", mode: "voice", draftText: "my caption", audio: new Blob([new Uint8Array(10)], { type: "audio/wav" }) })).json()) as RelayTurnResponse;
  assert.deepEqual([voice.candidateText, voice.fidelity], ["my caption", "browser"]);

  const other = createInterviewSession({ provider: "openai", mode: "candidate", instructions: BRIEF, durationMin: 30 });
  markInterviewStarted(other.id, true);
  assert.equal(((await (await say(other, "o1", "hi")).json()) as { code: string }).code, "INTERVIEW_PROVIDER_INVALID");

  const stale = await turn(s, { clientTurnId: "s1", mode: "text", typedText: "hi", attempt: "2" });
  assert.equal(((await stale.json()) as { code: string }).code, "INTERVIEW_NOT_LIVE");

  const noConsent = relaySession({ consent: false });
  assert.equal(((await (await say(noConsent, "c1", "hi")).json()) as { code: string }).code, "INTERVIEW_CONSENT_REQUIRED");

  setRelayTurnLLMOverride(null);
  const saved = { NODE_ENV: process.env.NODE_ENV, KP_ALLOW_CLI_ENGINE: process.env.KP_ALLOW_CLI_ENGINE, KP_RELAY_ENGINE: process.env.KP_RELAY_ENGINE };
  try {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    delete process.env.KP_ALLOW_CLI_ENGINE;
    process.env.KP_RELAY_ENGINE = "scripted"; // ignored in production
    const vetoed = await say(s, "p1", "hi");
    assert.equal(vetoed.status, 503);
    assert.equal(((await vetoed.json()) as { code: string }).code, "INTERVIEW_ENGINE_UNAVAILABLE");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete (process.env as Record<string, string | undefined>)[k];
      else (process.env as Record<string, string | undefined>)[k] = v;
    }
  }
});
