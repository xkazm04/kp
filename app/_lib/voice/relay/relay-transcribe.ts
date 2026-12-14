// The relay's speech-to-text HYBRID (spark free-interview-link, WP1).
//
// whisper.cpp's transcript of the uploaded clip is AUTHORITATIVE (fidelity "whisper"):
// it runs on this machine and is the same engine for every candidate. When whisper is
// missing, fails or runs past RELAY_WHISPER_TIMEOUT_MS, the browser's own live caption
// (draftText) is used and flagged fidelity "browser" — the recruiter can see the stored
// words came from the candidate's browser recognizer. The clip is never stored: it lives
// in this request's memory and whisper's scratch dir (removed by the package) only.
//
// ON-DEVICE ONLY: getLocalStt() is whisper.cpp and nothing else, whatever the operator's
// own STT preference says — a public door never routes a candidate's voice to a cloud
// engine or spends a metered one.

import { getLocalStt, SttError } from "../../stt";
import type { RelayCandidateInput } from "./relay-engine";

export const RELAY_WHISPER_TIMEOUT_MS = 20_000;

/** Whether the on-device engine could transcribe a clip RIGHT NOW (WP3 free-interview-link:
 *  the relay /connect answer's `stt`). A probe only — the binary lookup, the model folder
 *  read and a stat, cached by the package — never a transcription and never a spawn. Any
 *  failure reads as "no": the browser then starts in typed mode when it has no caption
 *  either, rather than discovering it after two empty turns. */
export async function relayWhisperReady(stt?: Pick<ReturnType<typeof getLocalStt>, "status">): Promise<boolean> {
  try {
    const statuses = await (stt ?? getLocalStt()).status();
    return statuses.some((s) => s.allowed && s.probe.state === "ready");
  } catch (err) {
    console.warn(`[relay:stt] whisper probe failed (${err instanceof SttError ? err.code : "error"}); reporting no local transcription.`);
    return false;
  }
}

/** The candidate's words for a voice turn, or null when neither the clip nor the
 *  draft yields any. Never throws. */
export async function transcribeRelayClip(opts: {
  audio: Uint8Array | null;
  language: string | null;
  draftText: string | null;
  /** Test seam: the on-device engine (defaults to whisper.cpp only). */
  stt?: Pick<ReturnType<typeof getLocalStt>, "transcribe">;
}): Promise<RelayCandidateInput | null> {
  if (opts.audio && opts.audio.byteLength > 44) {
    try {
      const t = await (opts.stt ?? getLocalStt()).transcribe(
        { audio: opts.audio, mimeType: "audio/wav", language: opts.language },
        { timeoutMs: RELAY_WHISPER_TIMEOUT_MS },
      );
      if (t.text.trim()) return { text: t.text.trim(), fidelity: "whisper" };
    } catch (err) {
      // The code only — the message can name paths, never the words (there are none yet).
      const code = err instanceof SttError ? err.code : "error";
      console.warn(`[relay:stt] whisper unavailable for this turn (${code}); using the browser caption.`);
    }
  }
  const draft = opts.draftText?.trim();
  return draft ? { text: draft, fidelity: "browser" } : null;
}
