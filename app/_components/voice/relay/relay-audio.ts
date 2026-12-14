// The RELAY call's microphone (spark free-interview-link, WP2). Browser-only.
//
// One getUserMedia stream for the whole call (a permission prompt per turn would be
// unusable), but audio is CAPTURED only while the candidate holds the floor: between
// turns the blocks are dropped on arrival, so the interviewer's own voice coming out
// of the speakers is never uploaded as the candidate's answer (there is no barge-in).
//
// Capture is raw PCM off a ScriptProcessorNode, not MediaRecorder: the server wants
// 16 kHz mono WAV (whisper.cpp reads nothing else), and recording Opus only to decode
// it again (wav-encode.ts encodeWavFromBlob) costs a decode per turn for nothing. The
// node is deprecated in favour of AudioWorklet, but it is in every shipping browser,
// needs no separate module URL, and a 4096-frame block (~85 ms) is plenty for a VAD.

import { encodeTurnWav } from "./relay-turn";
import { initialVadState, rmsOf, vadStep, type VadDecision, type VadState } from "./relay-vad";

export type RelayMicCapture = {
  /** The WAV clip, 16 kHz mono PCM16. */
  wav: Blob;
  durationMs: number;
  /** Whether the VAD heard anything that counts as speech. */
  heardSpeech: boolean;
};

export type RelayMic = {
  readonly stream: MediaStream;
  /** Start a turn. `onDecision` fires for every block with the VAD's verdict. */
  startCapture(onDecision: (d: VadDecision) => void): void;
  /** End the turn and hand back its clip (null when nothing was captured). */
  stopCapture(): RelayMicCapture | null;
  /** Drop the turn in progress without producing a clip. */
  discardCapture(): void;
  /** The last block's level, 0..1, while capturing (0 otherwise). */
  level(): number;
  setMuted(muted: boolean): void;
  close(): void;
};

type AudioCtor = typeof AudioContext;

/** Whether this browser can run a voice turn at all. */
export function relayVoiceSupported(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const scope = window as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
  return Boolean(window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === "function" && (scope.AudioContext ?? scope.webkitAudioContext));
}

/** Open the microphone. Rejects with the getUserMedia error (micErrorText maps it). */
export async function openRelayMic(): Promise<RelayMic> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  const scope = window as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
  const Ctor = (scope.AudioContext ?? scope.webkitAudioContext) as AudioCtor;
  const ctx = new Ctor();
  if (ctx.state === "suspended") void ctx.resume().catch(() => {
    /* resumes on the next user gesture; capture simply hears silence until then */
  });
  const source = ctx.createMediaStreamSource(stream);
  const node = ctx.createScriptProcessor(4096, 1, 1);
  // The node only runs while connected to the destination; a zero gain keeps it silent.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  source.connect(node);
  node.connect(sink);
  sink.connect(ctx.destination);

  let capturing = false;
  let blocks: Float32Array[] = [];
  let vad: VadState = initialVadState();
  let heard = false;
  let lastLevel = 0;
  let onDecision: ((d: VadDecision) => void) | null = null;
  let closed = false;

  node.onaudioprocess = (ev) => {
    if (!capturing) return;
    const data = ev.inputBuffer.getChannelData(0);
    const copy = new Float32Array(data);
    blocks.push(copy);
    const rms = rmsOf(copy);
    lastLevel = Math.min(1, rms * 6);
    const durMs = (copy.length / ctx.sampleRate) * 1000;
    const step = vadStep(vad, { rms, atMs: performance.now(), durMs });
    vad = step.state;
    if (step.decision === "speaking" || step.decision === "end") heard = true;
    onDecision?.(step.decision);
  };

  const reset = () => {
    capturing = false;
    blocks = [];
    vad = initialVadState();
    heard = false;
    lastLevel = 0;
    onDecision = null;
  };

  return {
    stream,
    startCapture(cb) {
      if (closed) return;
      reset();
      onDecision = cb;
      capturing = true;
      if (ctx.state === "suspended") void ctx.resume().catch(() => {
        /* see above: capture hears silence until the context resumes */
      });
    },
    stopCapture() {
      if (!capturing) return null;
      const taken = blocks;
      const heardSpeech = heard;
      reset();
      if (taken.length === 0) return null;
      const bytes = encodeTurnWav(taken, ctx.sampleRate);
      return {
        wav: new Blob([bytes], { type: "audio/wav" }),
        durationMs: Math.round(((bytes.byteLength - 44) / 2 / 16_000) * 1000),
        heardSpeech,
      };
    },
    discardCapture() {
      reset();
    },
    level: () => (capturing ? lastLevel : 0),
    setMuted(muted) {
      stream.getAudioTracks().forEach((tr) => (tr.enabled = !muted));
    },
    close() {
      if (closed) return;
      closed = true;
      reset();
      node.onaudioprocess = null;
      try {
        source.disconnect();
        node.disconnect();
        sink.disconnect();
      } catch {
        // best-effort: a graph already torn down has nothing left to disconnect
      }
      stream.getTracks().forEach((tr) => tr.stop());
      void ctx.close().catch(() => {
        /* best-effort: the context dies with the page anyway */
      });
    },
  };
}
