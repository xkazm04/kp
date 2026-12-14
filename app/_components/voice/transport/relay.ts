// The RELAY transport (spark free-interview-link, WP2): the free interview provider's
// browser half. No live media channel — the call is a sequence of turns, one POST
// /api/interview/turn each, and this controller is the turn loop:
//
//   open turn → interviewer's opening → speak it → listen (or wait for typing) →
//   send the answer (clip + caption, or typed text) → "thinking" → reply → speak → …
//   → a reply with endCall → speak it → the shell ends the call (POST /complete).
//
// The wire contract is app/_lib/voice/relay/relay-types.ts (field names, limits, codes);
// the pure decisions (turn ids, refusal meaning, response shape, WAV framing) are
// ../relay/relay-turn.ts; capture + VAD are ../relay/relay-audio.ts; caption and
// speaker are ../relay/relay-speech.ts. What the shell sees is the CallTransport
// contract (call-transport.ts) plus the few verbs a turn-based call adds (send typed,
// "Done", switch input mode, retry) and a view snapshot it renders.
//
// Turn-taking (operator decision): no barge-in. The mic is never captured while the
// interviewer speaks; a typed answer sent while it speaks cancels the speech first.
// Director heartbeats are not sent (v1): the server's director acts on each turn.

import {
  RELAY_MAX_TEXT_CHARS,
  RELAY_TURN_FIELDS as F,
  type RelayTtsLanguage,
  type RelayTurnMode,
  type RelayTurnResponse,
} from "@/app/_lib/voice/relay/relay-types";
import type { CallTransport } from "./call-transport";
import {
  RELAY_AUTO_RETRIES,
  classifyTurnFailure,
  newClientTurnId,
  parseTurnResponse,
  retryDelayMs,
} from "../relay/relay-turn";
import {
  openRelayMic,
  relayVoiceSupported,
  type RelayMic,
} from "../relay/relay-audio";
import {
  createRelayCaption,
  createRelaySpeaker,
  type RelayCaption,
  type RelaySpeaker,
} from "../relay/relay-speech";

export type RelayCallState =
  /** The opening line is being prepared. */
  | "opening"
  /** The candidate holds the floor by voice. */
  | "listening"
  /** The candidate holds the floor by keyboard. */
  | "typing"
  /** An answer was sent; the interviewer is preparing the reply. */
  | "thinking"
  /** The interviewer's reply is being spoken. */
  | "speaking"
  /** A transient failure; the same turn is being re-sent. */
  | "retrying"
  | "ended"
  | "error";

export type RelayInputMode = RelayTurnMode;

export type RelayNotice =
  /** The last turn had nothing usable in it. */
  | "notCaught"
  /** No microphone (denied, missing, busy): typing only. */
  | "micUnavailable"
  /** This browser cannot capture audio for a turn at all: typing only. */
  | "voiceUnsupported"
  /** Voice turns keep arriving empty and there is no caption to fall back on: typing. */
  | "voiceNotTranscribed";

export type RelayView = {
  state: RelayCallState;
  inputMode: RelayInputMode;
  /** Whether a voice turn is possible on this device right now. */
  voiceAvailable: boolean;
  /** Whether the browser can caption speech live. */
  captionAvailable: boolean;
  /** The live caption of the turn being spoken. */
  caption: string;
  /** The candidate's words as sent, shown until the stored record replaces them. */
  pending: string;
  /** The interviewer's current line (always shown, spoken or not). */
  say: string;
  notice: RelayNotice | null;
  /** The refusal code of a turn that stopped the loop (resolved via useErrorMessage). */
  errorCode: string | null;
  canRetry: boolean;
};

export type RelayCallOptions = {
  token: string;
  sessionId: string;
  attempt: number;
  /** The session language (connect.languages[0]). */
  language: string;
  ttsFallback: readonly RelayTtsLanguage[];
  /** connect.stt: whether the server can transcribe a spoken answer (whisper ready).
   *  Omitted = assumed yes (an older server), and the empty-turn fallback still applies. */
  stt?: boolean;
  onView: (view: RelayView) => void;
  /** A turn of record: the candidate's STORED words, or the interviewer's line. */
  onTurn: (role: "candidate" | "interviewer", text: string) => void;
  /** The opening line arrived: the call is live. */
  onOpened: () => void;
  /** The interviewer's closing line has been spoken: end the call. */
  onEndCall: () => void;
  /** The turn loop cannot go on (session no longer live, engine refused). */
  onStopped?: (code: string) => void;
  /** The call's microphone stream once open (the recording hook captures it). */
  onMicStream?: (stream: MediaStream | null) => void;
};

export type RelayCall = CallTransport & {
  /** Post the opening turn and open the microphone. */
  start(): void;
  /** Send a typed answer. False when it was empty or the floor is not the candidate's. */
  submitTyped(text: string): boolean;
  /** "Done": end the spoken turn now. */
  finishTurn(): void;
  setInputMode(mode: RelayInputMode): void;
  /** Re-send the turn that failed (same clientTurnId). */
  retry(): void;
};

/** The relay's capabilities. `immediate`: End finalizes at once — every turn the
 *  candidate finished is already in the server's ledger, which /complete merges, so
 *  there is no in-flight transcription for the shell to wait for. Levels are sampled. */
const RELAY_CAPABILITIES = {
  finalizeOn: "immediate",
  pendingTurnGraceMs: 0,
  levels: "sampled",
} as const;

type PendingTurn = {
  id: string;
  kind: "open" | "answer";
  mode: RelayInputMode;
  audio?: Blob;
  draftText?: string;
  typedText?: string;
};

/** WP3: a spoken answer would reach nobody — the server cannot transcribe it (connect
 *  said `stt: false`) AND this browser cannot caption it — so the call starts typed, with
 *  the `voiceNotTranscribed` notice on turn one, instead of after two empty turns. */
export function relayVoiceUntranscribable(stt: boolean | undefined, captionAvailable: boolean): boolean {
  return stt === false && !captionAvailable;
}

export function createRelayCall(opts: RelayCallOptions): RelayCall {
  const handle = {};
  const abort = new AbortController();
  let ended = false;
  let seq = 0;
  let inFlight = false;
  let pendingTurn: PendingTurn | null = null;
  let emptyStreak = 0;
  let mic: RelayMic | null = null;
  let caption: RelayCaption | null = null;
  let micReady: Promise<void> = Promise.resolve();
  const speaker: RelaySpeaker = createRelaySpeaker({
    token: opts.token,
    language: opts.language,
    ttsFallback: opts.ttsFallback,
  });

  const voiceSupported = relayVoiceSupported();
  let view: RelayView = {
    state: "opening",
    inputMode: voiceSupported ? "voice" : "text",
    voiceAvailable: voiceSupported,
    captionAvailable: false,
    caption: "",
    pending: "",
    say: "",
    notice: voiceSupported ? null : "voiceUnsupported",
    errorCode: null,
    canRetry: false,
  };
  const set = (patch: Partial<RelayView>) => {
    if (ended && patch.state !== "ended") return;
    view = { ...view, ...patch };
    opts.onView(view);
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const id = setTimeout(resolve, ms);
      abort.signal.addEventListener("abort", () => {
        clearTimeout(id);
        resolve();
      });
    });

  // ── the floor ────────────────────────────────────────────────────────────────

  const listen = () => {
    if (ended || !mic) return;
    set({ state: "listening", caption: "", pending: "" });
    caption?.start((text) => set({ caption: text }));
    mic.startCapture((decision) => {
      if (decision === "end" || decision === "max") finishTurn();
    });
  };

  const giveFloor = async () => {
    await micReady;
    if (ended) return;
    if (view.inputMode === "voice" && mic) listen();
    else set({ state: "typing", caption: "" });
  };

  const fallBackToTyping = (notice: RelayNotice) => {
    mic?.discardCapture();
    caption?.stop();
    set({
      inputMode: "text",
      voiceAvailable:
        notice === "voiceNotTranscribed" ? view.voiceAvailable : false,
      notice,
    });
  };

  // ── the reply ────────────────────────────────────────────────────────────────

  const handleReply = async (turn: PendingTurn, res: RelayTurnResponse) => {
    pendingTurn = null;
    if (turn.kind === "open") opts.onOpened();
    if (turn.kind === "answer" && res.candidateText.trim())
      opts.onTurn("candidate", res.candidateText);
    if (res.say.trim()) opts.onTurn("interviewer", res.say);
    emptyStreak = 0;
    set({
      state: "speaking",
      say: res.say,
      pending: "",
      caption: "",
      notice: keepNotice(view.notice),
      errorCode: null,
      canRetry: false,
    });
    await speaker.speak(res.say);
    if (ended) return;
    if (res.endCall) {
      opts.onEndCall();
      return;
    }
    // A typed answer sent while the reply was being spoken already took the floor.
    if (view.state !== "speaking") return;
    await giveFloor();
  };

  /** The device notices outlive a turn; "we didn't catch that" does not. */
  const keepNotice = (n: RelayNotice | null) => (n === "notCaught" ? null : n);

  const post = async (turn: PendingTurn) => {
    if (ended || inFlight) return;
    inFlight = true;
    let busyTries = 0;
    let retryTries = 0;
    // inFlight is released at every exit by hand, not in a `finally`: a reply's
    // speech is awaited inside this loop, and a typed answer sent DURING that speech
    // starts the next post — a finally would release ITS flag when this one unwinds.
    for (;;) {
      if (ended) {
        inFlight = false;
        return;
      }
      const form = new FormData();
      form.set(F.token, opts.token);
      form.set(F.sessionId, opts.sessionId);
      form.set(F.attempt, String(opts.attempt));
      form.set(F.clientTurnId, turn.id);
      form.set(F.mode, turn.mode);
      form.set(F.kind, turn.kind);
      if (turn.audio) form.set(F.audio, turn.audio, "turn.wav");
      if (turn.draftText) form.set(F.draftText, turn.draftText);
      if (turn.typedText) form.set(F.typedText, turn.typedText);
      let status: number | null = null;
      let code: string | null = null;
      let body: unknown = null;
      try {
        const r = await fetch("/api/interview/turn", {
          method: "POST",
          body: form,
          signal: abort.signal,
        });
        status = r.status;
        body = await r.json().catch(() => null);
        if (r.ok) {
          const parsed = parseTurnResponse(body);
          if (parsed) {
            inFlight = false;
            await handleReply(turn, parsed);
            return;
          }
          status = 502; // a 200 that is not the promised shape: transient
        } else {
          const c = (body as { code?: unknown } | null)?.code;
          code = typeof c === "string" ? c : null;
        }
      } catch {
        if (ended) {
          inFlight = false;
          return;
        }
        status = null; // network: no answer at all
      }
      const failure = classifyTurnFailure(status, code);
      if (failure === "busy" && busyTries < RELAY_AUTO_RETRIES.busy) {
        busyTries += 1;
        await sleep(retryDelayMs("busy", busyTries));
        continue;
      }
      if (failure === "retry" && retryTries < RELAY_AUTO_RETRIES.retry) {
        retryTries += 1;
        set({ state: "retrying" });
        await sleep(retryDelayMs("retry", retryTries));
        continue;
      }
      inFlight = false;
      if (failure === "empty") {
        pendingTurn = null;
        emptyStreak += 1;
        // Voice turns keep arriving empty and nothing on this page can caption them:
        // KP cannot transcribe here, so typing is the way on.
        if (turn.mode === "voice" && !caption && emptyStreak >= 2)
          fallBackToTyping("voiceNotTranscribed");
        else set({ notice: "notCaught" });
        set({ pending: "" });
        await giveFloor();
        return;
      }
      const errorCode = code ?? "INTERVIEW_TURN_FAILED";
      set({ state: "error", errorCode, canRetry: failure !== "fatal" });
      if (failure === "fatal" || failure === "engine")
        opts.onStopped?.(errorCode);
      return;
    }
  };

  const send = (turn: Omit<PendingTurn, "id">, shown: string) => {
    if (ended || inFlight) return;
    seq += 1;
    pendingTurn = { ...turn, id: newClientTurnId(seq) };
    // Thinking appears the moment the answer leaves, never after the network.
    set({
      state: "thinking",
      pending: shown,
      caption: "",
      notice: keepNotice(view.notice),
      errorCode: null,
      canRetry: false,
    });
    void post(pendingTurn);
  };

  // ── the verbs ────────────────────────────────────────────────────────────────

  function finishTurn() {
    if (ended || view.state !== "listening" || !mic) return;
    const clip = mic.stopCapture();
    const draft = (caption?.stop() ?? "").slice(0, RELAY_MAX_TEXT_CHARS);
    if (!clip && !draft.trim()) {
      set({ notice: "notCaught" });
      listen();
      return;
    }
    send(
      {
        kind: "answer",
        mode: "voice",
        audio: clip?.wav,
        draftText: draft.trim() || undefined,
      },
      draft.trim(),
    );
  }

  const call: RelayCall = {
    handle,
    capabilities: RELAY_CAPABILITIES,
    start() {
      if (ended) return;
      opts.onView(view);
      if (voiceSupported) {
        micReady = openRelayMic()
          .then(async (m) => {
            if (ended) {
              m.close();
              return;
            }
            mic = m;
            opts.onMicStream?.(m.stream);
            caption = await createRelayCaption(opts.language);
            set({ captionAvailable: caption !== null });
            // Decided before the first floor (giveFloor awaits micReady).
            if (relayVoiceUntranscribable(opts.stt, caption !== null)) fallBackToTyping("voiceNotTranscribed");
          })
          .catch((err: unknown) => {
            console.warn(
              "[relay] microphone unavailable, typing instead:",
              err,
            );
            fallBackToTyping("micUnavailable");
          });
      }
      seq += 1;
      pendingTurn = { id: newClientTurnId(seq), kind: "open", mode: "text" };
      void post(pendingTurn);
    },
    submitTyped(text) {
      const typed = text.trim().slice(0, RELAY_MAX_TEXT_CHARS);
      if (ended || !typed || inFlight) return false;
      if (!["typing", "speaking", "listening"].includes(view.state))
        return false;
      speaker.cancel();
      if (view.state === "listening") {
        mic?.discardCapture();
        caption?.stop();
      }
      send({ kind: "answer", mode: "text", typedText: typed }, typed);
      return true;
    },
    finishTurn,
    setInputMode(mode) {
      if (ended || mode === view.inputMode) return;
      if (mode === "voice" && !mic) return;
      if (mode === "text") {
        if (view.state === "listening") {
          mic?.discardCapture();
          caption?.stop();
          set({ inputMode: "text", state: "typing", caption: "" });
        } else set({ inputMode: "text" });
        return;
      }
      set({
        inputMode: "voice",
        notice: view.notice === "voiceNotTranscribed" ? null : view.notice,
      });
      if (view.state === "typing") listen();
    },
    retry() {
      if (ended || view.state !== "error" || !view.canRetry || !pendingTurn)
        return;
      set({
        state: pendingTurn.kind === "open" ? "opening" : "thinking",
        errorCode: null,
        canRetry: false,
      });
      void post(pendingTurn);
    },
    setMicMuted(muted) {
      if (!mic) return false;
      mic.setMuted(muted);
      return true;
    },
    setOutputMuted(muted) {
      speaker.setMuted(muted);
      return true;
    },
    stopCapture() {
      mic?.discardCapture();
      caption?.stop();
    },
    // No client-side channel to the interviewer: the director decides on the server,
    // on every turn. Answering false makes the shell log the undelivered direction.
    injectDirective: () => false,
    sampleLevels(box) {
      const input = view.state === "listening" && mic ? mic.level() : 0;
      // Speech synthesis exposes no level; a gentle pulse keeps the orb honest that a
      // voice is playing without pretending to measure it.
      const output = speaker.speaking()
        ? 0.3 + 0.2 * Math.abs(Math.sin(Date.now() / 180))
        : 0;
      box.current = { input, output };
    },
    end() {
      if (ended) return;
      set({ state: "ended" });
      ended = true;
      abort.abort();
      speaker.close();
      caption?.close();
      mic?.close();
      opts.onMicStream?.(null);
    },
  };
  return call;
}
