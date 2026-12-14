// The relay client's pure decisions (spark free-interview-link, WP2): end-of-turn VAD,
// the uploaded clip, speech-ready text, the chunker, the voice choice (incl. the
// no-voice → KP speech route fallback) and what each turn refusal means.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RELAY_VAD_DEFAULTS, initialVadState, rmsOf, vadStep, type VadDecision, type VadState } from "./relay-vad.ts";
import { BROWSER_UTTERANCE_MAX_CHARS, chunkForSpeech, pickVoice, speechPlan, speechReadyText, utteranceTimeoutMs } from "./relay-speech-text.ts";
import { classifyTurnFailure, encodeTurnWav, newClientTurnId, parseTurnResponse, retryDelayMs } from "./relay-turn.ts";
import { RELAY_AUDIO_SAMPLE_RATE, RELAY_MAX_AUDIO_BYTES, RELAY_SPEAK_MAX_CHARS } from "../../../_lib/voice/relay/relay-types.ts";

// ── VAD ──────────────────────────────────────────────────────────────────────────

/** Drive the VAD with 100 ms frames: `pattern` lists [rms, durationMs] runs. */
function drive(pattern: Array<[number, number]>, frameMs = 100): { decisions: VadDecision[]; endAt: number | null; state: VadState } {
  let state = initialVadState();
  let t = 0;
  const decisions: VadDecision[] = [];
  let endAt: number | null = null;
  for (const [rms, dur] of pattern) {
    for (let elapsed = 0; elapsed < dur; elapsed += frameMs) {
      t += frameMs;
      const step = vadStep(state, { rms, atMs: t, durMs: frameMs });
      state = step.state;
      decisions.push(step.decision);
      if ((step.decision === "end" || step.decision === "max") && endAt === null) endAt = t;
    }
  }
  return { decisions, endAt, state };
}

test("VAD: speech then 1.5 s of silence ends the turn — not before", () => {
  const { endAt } = drive([
    [0.002, 500], // room
    [0.1, 2000], // answer
    [0.002, 3000], // silence
  ]);
  // Speech ends at 2500 ms; the turn ends 1500 ms later.
  assert.equal(endAt, 4000);
});

test("VAD: silence alone never ends a turn (the candidate is still thinking)", () => {
  const { decisions } = drive([[0.002, 10_000]]);
  assert.ok(decisions.every((d) => d === "waiting"));
});

test("VAD: the first 400 ms are ignored — a loud click at the start is not speech", () => {
  const { decisions } = drive([
    [0.5, 300],
    [0.002, 5000],
  ]);
  assert.ok(decisions.every((d) => d === "waiting"));
});

test("VAD: a blip shorter than the minimum speech does not end the turn", () => {
  const { decisions } = drive([
    [0.002, 500],
    [0.1, 200], // a cough
    [0.002, 4000],
  ]);
  assert.ok(!decisions.includes("end"));
});

test("VAD: a pause shorter than 1.5 s inside an answer keeps the turn open", () => {
  const { endAt } = drive([
    [0.002, 500],
    [0.1, 1000],
    [0.002, 1000], // thinking mid-answer
    [0.1, 1000],
    [0.002, 2000],
  ]);
  assert.equal(endAt, 3500 + 1500);
});

test("VAD: the threshold follows a noisy room's floor", () => {
  // Noise at 0.03 would count as speech against the fixed threshold; measured in the
  // ignore window it lifts the bar to the 0.05 cap, so it never opens a turn.
  const { decisions, state } = drive([[0.03, 6000]]);
  assert.ok(decisions.every((d) => d === "waiting"));
  assert.ok(state.noiseFloor > 0.02);
});

test("VAD: an answer that starts inside the ignore window is still heard", () => {
  // The candidate talks from the first frame: the "noise floor" is their own voice,
  // and the capped threshold keeps it from silencing them.
  const { endAt } = drive([
    [0.2, 2000],
    [0.002, 2000],
  ]);
  assert.equal(endAt, 3500);
});

test("VAD: a turn that never stops is cut at the clip ceiling", () => {
  const { endAt, decisions } = drive([[0.1, RELAY_VAD_DEFAULTS.maxTurnMs + 1000]], 1000);
  assert.equal(endAt, RELAY_VAD_DEFAULTS.maxTurnMs);
  assert.ok(decisions.includes("max"));
  // …and the ceiling fits the upload limit with margin (16 kHz PCM16 = 32 000 B/s).
  assert.ok((RELAY_VAD_DEFAULTS.maxTurnMs / 1000) * 32_000 + 44 < RELAY_MAX_AUDIO_BYTES);
});

test("rmsOf: silence is 0, a full-scale square wave is 1", () => {
  assert.equal(rmsOf(new Float32Array(0)), 0);
  assert.equal(rmsOf(new Float32Array(64)), 0);
  assert.equal(rmsOf(Float32Array.from({ length: 64 }, (_, i) => (i % 2 ? 1 : -1))), 1);
});

// ── the clip ─────────────────────────────────────────────────────────────────────

test("encodeTurnWav: 48 kHz blocks become a 16 kHz mono PCM16 WAV of the same duration", () => {
  const blocks = [new Float32Array(48_000), new Float32Array(24_000)]; // 1.5 s at 48 kHz
  const wav = encodeTurnWav(blocks, 48_000);
  const dv = new DataView(wav.buffer);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...wav.slice(8, 12)), "WAVE");
  assert.equal(dv.getUint16(22, true), 1, "mono");
  assert.equal(dv.getUint32(24, true), RELAY_AUDIO_SAMPLE_RATE);
  assert.equal(dv.getUint16(34, true), 16, "16-bit");
  assert.equal(wav.byteLength, 44 + 24_000 * 2, "1.5 s at 16 kHz = 24 000 samples");
});

test("encodeTurnWav: a clip past the upload ceiling is clipped, never refused", () => {
  const long = new Float32Array(16_000 * 120); // 120 s already at 16 kHz
  const wav = encodeTurnWav([long], 16_000);
  assert.ok(wav.byteLength <= RELAY_MAX_AUDIO_BYTES);
});

// ── speech-ready text and chunking ───────────────────────────────────────────────

test("speechReadyText strips markdown, links, URLs and emoji", () => {
  assert.equal(
    speechReadyText("**Great** answer 👍 — see [the docs](https://x.test/a) or https://kp.test/b.\n- _next_: `tell me` more"),
    "Great answer — see the docs or next: tell me more",
  );
  assert.equal(speechReadyText("## Heading\n> quoted 🇨🇿 text"), "Heading quoted text");
  assert.equal(speechReadyText("   "), "");
});

test("chunkForSpeech keeps sentences whole and every piece under the cap", () => {
  const text = "First sentence here. Second one is a question? Third! " + "A long clause, ".repeat(30) + "end.";
  const pieces = chunkForSpeech(text, BROWSER_UTTERANCE_MAX_CHARS);
  assert.ok(pieces.length > 1);
  for (const p of pieces) assert.ok(p.length <= BROWSER_UTTERANCE_MAX_CHARS, `${p.length}: ${p}`);
  assert.equal(pieces[0], "First sentence here. Second one is a question? Third!");
  assert.equal(pieces.join(" ").replace(/\s+/g, " "), text.replace(/\s+/g, " ").trim());
});

test("chunkForSpeech never exceeds the speak route's cap and splits a giant word run", () => {
  const pieces = chunkForSpeech("x".repeat(700), 10_000);
  for (const p of pieces) assert.ok(p.length <= RELAY_SPEAK_MAX_CHARS);
  assert.equal(pieces.join(""), "x".repeat(700));
  assert.deepEqual(chunkForSpeech(""), []);
});

test("utteranceTimeoutMs grows with the text and has a floor", () => {
  assert.ok(utteranceTimeoutMs("") >= 4000);
  assert.ok(utteranceTimeoutMs("x".repeat(180)) > utteranceTimeoutMs("x"));
});

// ── voice choice ─────────────────────────────────────────────────────────────────

const v = (lang: string, name: string, localService = true, isDefault = false) => ({ lang, name, localService, default: isDefault });

test("pickVoice matches the primary language tag and prefers an on-device voice", () => {
  const voices = [v("en-US", "Cloud", false, true), v("cs-CZ", "Zuzana"), v("en-GB", "Local")];
  assert.equal(pickVoice(voices, "en")?.name, "Local");
  assert.equal(pickVoice(voices, "cs")?.name, "Zuzana");
  assert.equal(pickVoice(voices, "CS-cz")?.name, "Zuzana");
  assert.equal(pickVoice(voices, "de"), null);
  assert.equal(pickVoice([], "en"), null);
});

test("speechPlan: browser voice → KP speech route (cs/en) → text only", () => {
  const voices = [v("en-US", "Local")];
  assert.deepEqual(speechPlan(voices, "en", ["cs", "en"]), { kind: "browser", voice: voices[0] });
  // No Czech voice installed: KP's Piper route speaks it.
  assert.deepEqual(speechPlan(voices, "cs", ["cs", "en"]), { kind: "server", language: "cs" });
  // German has no browser voice and no server fallback: the text is all there is.
  assert.deepEqual(speechPlan(voices, "de", ["cs", "en"]), { kind: "none" });
  // The route refused (not installed): the caller passes no fallback.
  assert.deepEqual(speechPlan([], "en", []), { kind: "none" });
});

// ── the wire ─────────────────────────────────────────────────────────────────────

test("newClientTurnId fits the server's pattern and differs per turn", () => {
  const a = newClientTurnId(1);
  const b = newClientTurnId(2);
  assert.match(a, /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(a, b);
  assert.equal(newClientTurnId(3, () => 0), "t3-aaaaaaaaaaaa");
});

test("classifyTurnFailure maps each refusal to what the call does next", () => {
  assert.equal(classifyTurnFailure(409, "INTERVIEW_TURN_BUSY"), "busy");
  assert.equal(classifyTurnFailure(400, "INTERVIEW_TURN_EMPTY"), "empty");
  assert.equal(classifyTurnFailure(503, "INTERVIEW_ENGINE_UNAVAILABLE"), "engine");
  assert.equal(classifyTurnFailure(500, "INTERVIEW_TURN_FAILED"), "retry");
  assert.equal(classifyTurnFailure(null, null), "retry");
  assert.equal(classifyTurnFailure(429, "TOO_MANY_REQUESTS"), "retry");
  assert.equal(classifyTurnFailure(409, "INTERVIEW_NOT_LIVE"), "fatal");
  assert.equal(classifyTurnFailure(409, "INTERVIEW_ALREADY_COMPLETED"), "fatal");
  assert.equal(classifyTurnFailure(403, "INTERVIEW_CONSENT_REQUIRED"), "fatal");
});

test("parseTurnResponse accepts the promised shape and refuses anything else", () => {
  const ok = { candidateText: "hi", fidelity: "whisper", say: "Thanks.", endCall: false, clock: { elapsedMs: 1, endLimitMs: 2 } };
  assert.deepEqual(parseTurnResponse(ok), ok);
  assert.deepEqual(parseTurnResponse({ ...ok, clock: null })?.clock, null);
  assert.equal(parseTurnResponse({ ...ok, fidelity: "nope" })?.fidelity, "typed");
  assert.equal(parseTurnResponse({ say: "x" }), null);
  assert.equal(parseTurnResponse(null), null);
});

test("retry back-off grows and is bounded", () => {
  assert.ok(retryDelayMs("retry", 2) > retryDelayMs("retry", 1));
  assert.ok(retryDelayMs("retry", 10) <= 8000);
  assert.ok(retryDelayMs("busy", 50) <= 4000);
});
