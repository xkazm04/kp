// The relay turn loop, driven against a fake /api/interview/turn (spark
// free-interview-link, WP2). Under node there is no microphone, no AudioContext and no
// speechSynthesis — exactly the "typing only" browser — so this pins the typed path
// end to end: the open turn, the reply, a typed answer, the BUSY retry that REUSES the
// clientTurnId, the empty refusal, the coded stop, and endCall.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRelayCall, relayVoiceUntranscribable, type RelayView } from "./relay.ts";

type Sent = { url: string; fields: Record<string, string> };

function fakeFetch(answers: Array<(f: Record<string, string>) => { status: number; body: unknown }>) {
  const sent: Sent[] = [];
  const impl = async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/api/interview/speak")) {
      sent.push({ url: u, fields: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ code: "TTS_UNAVAILABLE" }), { status: 503 });
    }
    const fields: Record<string, string> = {};
    (init?.body as FormData).forEach((v, k) => (fields[k] = typeof v === "string" ? v : "<blob>"));
    sent.push({ url: u, fields });
    const next = answers.shift();
    if (!next) throw new Error("unexpected turn POST");
    const { status, body } = next(fields);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { sent, impl };
}

const reply = (say: string, candidateText = "", endCall = false) => () => ({
  status: 200,
  body: { candidateText, fidelity: "typed", say, endCall, clock: null },
});

async function until(cond: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function harness(answers: Parameters<typeof fakeFetch>[0]) {
  const { sent, impl } = fakeFetch(answers);
  const original = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  const views: RelayView[] = [];
  const turns: Array<[string, string]> = [];
  const events: string[] = [];
  const call = createRelayCall({
    token: "tk_1",
    sessionId: "iv_1",
    attempt: 2,
    language: "en",
    ttsFallback: ["cs", "en"],
    onView: (v) => views.push(v),
    onTurn: (role, text) => turns.push([role, text]),
    onOpened: () => events.push("opened"),
    onEndCall: () => events.push("endCall"),
    onStopped: (code) => events.push(`stopped:${code}`),
  });
  const last = () => views[views.length - 1];
  const restore = () => {
    call.end();
    globalThis.fetch = original;
  };
  return { call, sent, views, turns, events, last, restore };
}

test("typed relay call: open, answer, endCall — turns are what the server stored", async () => {
  const h = harness([reply("Hello, tell me about you."), reply("Thanks. Anything else?", "I build things."), reply("Goodbye.", "No.", true)]);
  try {
    h.call.start();
    assert.equal(h.last().state, "opening");
    assert.equal(h.last().inputMode, "text", "no microphone under node: typing");
    assert.equal(h.last().notice, "voiceUnsupported");
    await until(() => h.last().state === "typing");
    assert.deepEqual(h.events, ["opened"]);
    const open = h.sent.find((s) => s.url.endsWith("/turn"))!.fields;
    assert.equal(open.kind, "open");
    assert.equal(open.mode, "text");
    assert.equal(open.attempt, "2");
    assert.equal(open.token, "tk_1");
    assert.equal(open.sessionId, "iv_1");
    // The opening was offered to KP's speech route (no browser voice), which refused.
    assert.ok(h.sent.some((s) => s.url.endsWith("/speak") && s.fields.language === "en"));

    assert.equal(h.call.submitTyped("  I build things.  "), true);
    assert.equal(h.last().state, "thinking", "thinking shows the moment the answer leaves");
    assert.equal(h.last().pending, "I build things.");
    await until(() => h.last().state === "typing");
    const answer = h.sent.filter((s) => s.url.endsWith("/turn"))[1].fields;
    assert.equal(answer.kind, "answer");
    assert.equal(answer.mode, "text");
    assert.equal(answer.typedText, "I build things.");
    assert.notEqual(answer.clientTurnId, open.clientTurnId);

    h.call.submitTyped("No.");
    await until(() => h.events.includes("endCall"));
    assert.deepEqual(h.turns, [
      ["interviewer", "Hello, tell me about you."],
      ["candidate", "I build things."],
      ["interviewer", "Thanks. Anything else?"],
      ["candidate", "No."],
      ["interviewer", "Goodbye."],
    ]);
  } finally {
    h.restore();
  }
});

test("a BUSY session is retried with the SAME clientTurnId", async () => {
  const h = harness([
    reply("Hi."),
    () => ({ status: 409, body: { code: "INTERVIEW_TURN_BUSY" } }),
    reply("Next.", "answer"),
  ]);
  try {
    h.call.start();
    await until(() => h.last().state === "typing");
    h.call.submitTyped("answer");
    await until(() => h.turns.length === 3);
    const posts = h.sent.filter((s) => s.url.endsWith("/turn")).map((s) => s.fields);
    assert.equal(posts.length, 3);
    assert.equal(posts[1].clientTurnId, posts[2].clientTurnId);
  } finally {
    h.restore();
  }
});

test("an EMPTY turn says so and gives the floor back; nothing enters the transcript", async () => {
  const h = harness([reply("Hi."), () => ({ status: 400, body: { code: "INTERVIEW_TURN_EMPTY" } })]);
  try {
    h.call.start();
    await until(() => h.last().state === "typing");
    h.call.submitTyped("…");
    await until(() => h.last().notice === "notCaught" && h.last().state === "typing");
    assert.deepEqual(h.turns, [["interviewer", "Hi."]]);
  } finally {
    h.restore();
  }
});

test("an engine refusal stops with its code; retry re-sends the same turn", async () => {
  const h = harness([
    reply("Hi."),
    () => ({ status: 503, body: { code: "INTERVIEW_ENGINE_UNAVAILABLE" } }),
    reply("Back.", "answer"),
  ]);
  try {
    h.call.start();
    await until(() => h.last().state === "typing");
    h.call.submitTyped("answer");
    await until(() => h.last().state === "error");
    assert.equal(h.last().errorCode, "INTERVIEW_ENGINE_UNAVAILABLE");
    assert.equal(h.last().canRetry, true);
    assert.ok(h.events.includes("stopped:INTERVIEW_ENGINE_UNAVAILABLE"));
    h.call.retry();
    await until(() => h.turns.length === 3);
    const posts = h.sent.filter((s) => s.url.endsWith("/turn")).map((s) => s.fields);
    assert.equal(posts[1].clientTurnId, posts[2].clientTurnId);
  } finally {
    h.restore();
  }
});

test("a session that is no longer live is fatal: no retry offered", async () => {
  const h = harness([() => ({ status: 409, body: { code: "INTERVIEW_NOT_LIVE" } })]);
  try {
    h.call.start();
    await until(() => h.last().state === "error");
    assert.equal(h.last().canRetry, false);
    assert.deepEqual(h.events, ["stopped:INTERVIEW_NOT_LIVE"]);
  } finally {
    h.restore();
  }
});

test("the transport contract: immediate finalize, sampled levels, no client directives, idempotent end", () => {
  const h = harness([]);
  try {
    assert.deepEqual(h.call.capabilities, { finalizeOn: "immediate", pendingTurnGraceMs: 0, levels: "sampled" });
    assert.equal(h.call.injectDirective("[Director] wrap up"), false);
    const box = { current: { input: 1, output: 1 } };
    h.call.sampleLevels(box);
    assert.deepEqual(box.current, { input: 0, output: 0 });
    assert.equal(h.call.setMicMuted(true), false, "no microphone to mute");
    h.call.end();
    h.call.end();
    assert.equal(h.last().state, "ended");
    assert.equal(h.call.submitTyped("late"), false);
  } finally {
    h.restore();
  }
});

// WP3: connect.stt. A server with no local whisper and a browser with no caption means a
// spoken answer reaches nobody — the call must start typed (voiceNotTranscribed on turn
// one), not discover it after two empty turns. Any other combination keeps voice.
test("stt:false with no caption starts typed; whisper OR a caption keeps voice; an older server is assumed able", () => {
  assert.equal(relayVoiceUntranscribable(false, false), true);
  assert.equal(relayVoiceUntranscribable(false, true), false, "the browser caption is stored (fidelity browser)");
  assert.equal(relayVoiceUntranscribable(true, false), false, "whisper transcribes the clip");
  assert.equal(relayVoiceUntranscribable(undefined, false), false, "no stt field = an older server: assume it can");
});
