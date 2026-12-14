// The RELAY call's wire decisions, as pure functions (spark free-interview-link, WP2).
//
// Everything here is what the browser decides about ONE POST /api/interview/turn: the
// idempotency key, what a refusal means for the call, whether a 200 body is the shape
// the server promises, and the clip it uploads. The contract itself is
// app/_lib/voice/relay/relay-types.ts — field names and codes are imported, never retyped.

import {
  RELAY_AUDIO_SAMPLE_RATE,
  RELAY_FIDELITIES,
  RELAY_MAX_AUDIO_BYTES,
  RELAY_MAX_CLIENT_TURN_ID_CHARS,
  RELAY_TURN_CODES,
  type RelayTurnResponse,
} from "../../../_lib/voice/relay/relay-types.ts";
import { encodeWav16, resampleLinear } from "../../../../packages/voice-stt/src/browser/wav-encode.ts";

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** A fresh clientTurnId: `t<seq>-<random>`, inside [A-Za-z0-9_-]{1,64}. One per turn;
 *  a retry of the SAME turn reuses it (the server answers the stored reply). */
export function newClientTurnId(seq: number, random: () => number = Math.random): string {
  let r = "";
  for (let i = 0; i < 12; i++) r += ID_ALPHABET[Math.floor(random() * ID_ALPHABET.length) % ID_ALPHABET.length];
  return `t${Math.max(0, Math.floor(seq))}-${r}`.slice(0, RELAY_MAX_CLIENT_TURN_ID_CHARS);
}

/** What the call does with a refused or failed turn.
 *  - `busy`: another turn is still being answered — wait, then retry the SAME id.
 *  - `empty`: nothing usable was heard — tell the candidate, listen again (new turn).
 *  - `retry`: a transient failure (network, 5xx, rate limit) — retrying the SAME id is safe.
 *  - `engine`: the interviewer cannot run on this server — say so; a retry may be offered.
 *  - `fatal`: the session is no longer live (completed, revoked, consent…) — stop. */
export type TurnFailure = "busy" | "empty" | "retry" | "engine" | "fatal";

export function classifyTurnFailure(status: number | null, code: string | null): TurnFailure {
  if (status === null) return "retry"; // the request never got an answer
  if (code === RELAY_TURN_CODES.busy) return "busy";
  if (code === RELAY_TURN_CODES.empty) return "empty";
  if (code === RELAY_TURN_CODES.engineUnavailable) return "engine";
  if (code === RELAY_TURN_CODES.failed) return "retry";
  if (status === 429 || status >= 500) return "retry";
  return "fatal";
}

/** The 200 body, checked: a body that is not the promised shape is treated as a
 *  transient failure rather than half-read into the transcript. */
export function parseTurnResponse(body: unknown): RelayTurnResponse | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.candidateText !== "string" || typeof b.say !== "string" || typeof b.endCall !== "boolean") return null;
  const fidelity = (RELAY_FIDELITIES as readonly string[]).includes(b.fidelity as string)
    ? (b.fidelity as RelayTurnResponse["fidelity"])
    : "typed";
  const c = b.clock as Record<string, unknown> | null | undefined;
  const clock =
    c && typeof c === "object" && typeof c.elapsedMs === "number" && typeof c.endLimitMs === "number"
      ? { elapsedMs: c.elapsedMs, endLimitMs: c.endLimitMs }
      : null;
  return { candidateText: b.candidateText, fidelity, say: b.say, endCall: b.endCall, clock };
}

/** Join captured blocks, resample to the rate whisper.cpp reads, and frame as WAV.
 *  Clipped to the upload ceiling: a turn that ran long loses its tail, never the turn. */
export function encodeTurnWav(blocks: readonly Float32Array[], inputRate: number): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const b of blocks) total += b.length;
  const joined = new Float32Array(total);
  let at = 0;
  for (const b of blocks) {
    joined.set(b, at);
    at += b.length;
  }
  let mono = resampleLinear(joined, inputRate, RELAY_AUDIO_SAMPLE_RATE);
  const maxSamples = Math.floor((RELAY_MAX_AUDIO_BYTES - 44) / 2);
  if (mono.length > maxSamples) mono = mono.subarray(0, maxSamples);
  return encodeWav16(mono, RELAY_AUDIO_SAMPLE_RATE);
}

/** Back-off before retry `n` (1-based) of a transient failure or a busy session. */
export function retryDelayMs(kind: "busy" | "retry", n: number): number {
  if (kind === "busy") return Math.min(4000, 600 * n);
  return Math.min(8000, 1000 * 2 ** (n - 1));
}

/** How many automatic retries before the candidate is asked. */
export const RELAY_AUTO_RETRIES = { busy: 10, retry: 2 } as const;
