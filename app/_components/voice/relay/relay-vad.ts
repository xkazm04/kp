// End-of-turn detection for the RELAY call (spark free-interview-link, WP2). PURE.
//
// The relay has no live media channel and no server VAD: the browser decides when the
// candidate has finished an answer and only then uploads one clip. The rule, as the
// operator decided it: the turn ends after ~1.5 s of silence that FOLLOWS real speech,
// the first 400 ms of a turn are ignored (the mic click, the tail of the interviewer's
// own voice in the room), a cough is not an answer (minimum speech duration), and a
// turn that never stops is cut at the clip ceiling rather than refused by the server.
// The candidate's "Done" button ends a turn at once; that is the shell's, not this rule's.
//
// The threshold adapts: the frames inside the ignore window estimate the room's noise
// floor, and speech must clear max(threshold, floor x noiseFactor). A fixed threshold
// either misses a quiet speaker on a good mic or never hears silence in a noisy room.

export type VadConfig = {
  /** RMS (0..1) a frame must exceed to count as speech, before the floor adapts it. */
  threshold: number;
  /** Speech must also clear the measured noise floor times this… */
  noiseFactor: number;
  /** …but never more than this: a candidate who starts talking inside the ignore
   *  window would otherwise measure their own voice as the "room" and never be heard. */
  maxThreshold: number;
  /** Silence after speech that ends the turn. */
  silenceMs: number;
  /** Frames this early in the turn are ignored (they only feed the noise floor). */
  ignoreMs: number;
  /** Total speech below this is not an answer: the turn keeps listening. */
  minSpeechMs: number;
  /** A turn this long is ended regardless (the upload ceiling, RELAY_MAX_AUDIO_BYTES). */
  maxTurnMs: number;
};

export const RELAY_VAD_DEFAULTS: VadConfig = {
  threshold: 0.015,
  noiseFactor: 2.5,
  maxThreshold: 0.05,
  silenceMs: 1500,
  ignoreMs: 400,
  minSpeechMs: 300,
  // 16 kHz mono PCM16 is 32 000 B/s; 3 MiB holds ~98 s. 90 s leaves header and margin.
  maxTurnMs: 90_000,
};

export type VadState = {
  /** Time of the turn's first frame (ms, the caller's clock). */
  startedAt: number | null;
  /** Running mean of the ignore-window frames' RMS. */
  noiseFloor: number;
  noiseFrames: number;
  /** Total milliseconds of frames judged speech. */
  speechMs: number;
  /** End time of the last speech frame. */
  lastSpeechAt: number | null;
};

export type VadDecision =
  /** Nothing that counts as speech yet. */
  | "waiting"
  /** Speech heard; the turn is open. */
  | "speaking"
  /** Speech followed by enough silence: end the turn now. */
  | "end"
  /** The turn reached the length ceiling: end it now. */
  | "max";

export function initialVadState(): VadState {
  return { startedAt: null, noiseFloor: 0, noiseFrames: 0, speechMs: 0, lastSpeechAt: null };
}

/** The level a frame must clear to count as speech, given what the room sounded like. */
export function speechThreshold(state: VadState, cfg: VadConfig = RELAY_VAD_DEFAULTS): number {
  return Math.min(cfg.maxThreshold, Math.max(cfg.threshold, state.noiseFloor * cfg.noiseFactor));
}

/** Advance the detector by one frame. `rms` 0..1, `atMs` the frame's END time,
 *  `durMs` its length. Returns the next state and what the shell should do. */
export function vadStep(
  state: VadState,
  frame: { rms: number; atMs: number; durMs: number },
  cfg: VadConfig = RELAY_VAD_DEFAULTS,
): { state: VadState; decision: VadDecision } {
  const rms = Number.isFinite(frame.rms) ? Math.max(0, frame.rms) : 0;
  const startedAt = state.startedAt ?? frame.atMs - frame.durMs;
  const sinceStart = frame.atMs - startedAt;
  let next: VadState = { ...state, startedAt };

  if (sinceStart >= cfg.maxTurnMs) return { state: next, decision: "max" };

  if (sinceStart <= cfg.ignoreMs) {
    const n = next.noiseFrames + 1;
    next = { ...next, noiseFrames: n, noiseFloor: next.noiseFloor + (rms - next.noiseFloor) / n };
    return { state: next, decision: "waiting" };
  }

  if (rms >= speechThreshold(next, cfg)) {
    next = { ...next, speechMs: next.speechMs + frame.durMs, lastSpeechAt: frame.atMs };
  }
  if (next.lastSpeechAt === null) return { state: next, decision: "waiting" };
  if (next.speechMs < cfg.minSpeechMs) {
    // A short blip: keep listening, and do not let its silence end the turn.
    return { state: next, decision: "waiting" };
  }
  if (frame.atMs - next.lastSpeechAt >= cfg.silenceMs) return { state: next, decision: "end" };
  return { state: next, decision: "speaking" };
}

/** Root-mean-square of one block of samples (0..1 for -1..1 input). */
export function rmsOf(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}
