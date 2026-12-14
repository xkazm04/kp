// The RELAY voice adapter (spark free-interview-link, WP1): the third, zero-cost
// interview provider. Nothing is minted upstream — connect() remembers the interviewer
// brief for the turn engine and tells the browser how to run the call (one POST
// /api/interview/turn per turn; relay-types.ts is the wire contract).
//
// Enabled EXPLICITLY: available() needs KP_VOICE_RELAY=1 AND an interviewer engine that
// may run here (relay-llm.ts relayEngineStatus — the production veto, the offline seal,
// an installed CLI). When the veto is what blocks it, unavailableReason() names it for
// /connect's log line, and requiredEnv grows KP_ALLOW_CLI_ENGINE so the `need` list an
// operator reads says what would unlock it.

import type { VoiceAdapter, VoiceConnect, VoiceToolDef } from "../types";
import { rememberRelayBrief } from "./relay-brief-cache";
import { relayEngineStatus, CLI_ENGINE_UNLOCK_ENV } from "./relay-llm";
import { RELAY_TTS_LANGUAGES } from "./relay-types";
import { relayWhisperReady } from "./relay-transcribe";

export const RELAY_ENABLE_ENV = "KP_VOICE_RELAY";

/** BCP-47 primary tag of a language hint, lower-case, or null. */
function primary(language: string | null | undefined): string | null {
  const tag = (language ?? "").trim().toLowerCase().split("-")[0];
  return /^[a-z]{2,3}$/.test(tag) ? tag : null;
}

export class RelayVoiceAdapter implements VoiceAdapter {
  readonly id = "relay" as const;

  /** Test seam: whether on-device transcription is ready (defaults to the whisper probe). */
  constructor(private readonly sttReady: () => Promise<boolean> = () => relayWhisperReady()) {}

  get requiredEnv(): readonly string[] {
    const status = relayEngineStatus();
    return !status.ok && status.reason === "consumer_terms_policy" ? [RELAY_ENABLE_ENV, CLI_ENGINE_UNLOCK_ENV] : [RELAY_ENABLE_ENV];
  }

  available(): boolean {
    return process.env[RELAY_ENABLE_ENV]?.trim() === "1" && relayEngineStatus().ok;
  }

  unavailableReason(): string | null {
    if (process.env[RELAY_ENABLE_ENV]?.trim() !== "1") return "relay_disabled";
    const status = relayEngineStatus();
    return status.ok ? null : status.reason;
  }

  async connect(opts: {
    instructions: string;
    language?: string | null;
    relay?: boolean;
    sessionToken?: string | null;
    tools?: readonly VoiceToolDef[] | null;
  }): Promise<VoiceConnect> {
    // The brief stays on this server: the engine reads it on the next /turn.
    if (opts.sessionToken) {
      rememberRelayBrief(opts.sessionToken, { instructions: opts.instructions, directed: Boolean(opts.tools && opts.tools.length > 0) });
    }
    const lang = primary(opts.language) ?? "en";
    // `stt`: can THIS server transcribe a spoken answer (WP3)? A probe, never a spawn.
    return { provider: "relay", languages: [lang], ttsFallback: [...RELAY_TTS_LANGUAGES], stt: await this.sttReady() };
  }
}
