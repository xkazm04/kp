// Provider-agnostic voice-interview adapter, mirroring comms.ts's CommsChannel
// pattern. The server mints SHORT-LIVED client credentials per provider so the
// real API key never reaches the browser; the browser then connects directly to
// the provider over WebRTC (OpenAI) or the provider SDK (ElevenLabs).

import type { IntakeChoiceSet } from "../intake-choices";
import type { RelayConnect } from "./relay/relay-types";

// The provider vocabulary, written ONCE: the id union, the preference order, the id
// guard and the availability map all derive from this literal array, and each
// provider's behaviour lives in its row of VOICE_PROVIDER_TRAITS
// (./provider-traits.ts). Adding a realtime provider is one id here, one trait row
// and one adapter.
// "relay" (spark free-interview-link) is LAST on purpose: it is the zero-cost provider an
// install enables explicitly (KP_VOICE_RELAY=1), and being last keeps the default order of
// every existing install exactly as it was.
const VOICE_PROVIDER_IDS = ["openai", "elevenlabs", "relay"] as const;

export type VoiceProviderId = (typeof VOICE_PROVIDER_IDS)[number];

/** Narrow an untrusted value to a VoiceProviderId — the single source of
 *  provider-id validation shared by the create/connect routes and the DB row
 *  mapper, derived from VOICE_PROVIDER_IDS so it can never re-list the names.
 *  With no fallback, returns null when the value isn't a known provider (lets a
 *  caller fall through to a stored/default choice); with a fallback, always
 *  returns a VoiceProviderId. */
export function coerceProviderId(value: unknown): VoiceProviderId | null;
export function coerceProviderId(value: unknown, fallback: VoiceProviderId): VoiceProviderId;
export function coerceProviderId(value: unknown, fallback: VoiceProviderId | null = null): VoiceProviderId | null {
  return typeof value === "string" && (VOICE_PROVIDER_IDS as readonly string[]).includes(value)
    ? (value as VoiceProviderId)
    : fallback;
}

/** The house preference order when no provider is explicitly requested — the
 *  SINGLE source for both the server default-provider policy (pickDefaultProvider)
 *  and the browser picker's initial + availability-fallback choice, so the two
 *  can't default to different providers (they previously kept inverted copies:
 *  the server preferred OpenAI, the picker preferred ElevenLabs). Browser-safe
 *  (pure data) so VoiceInterview can import it without pulling in the server
 *  adapters. OpenAI-first, matching what created/simulated interview links use. */
export const VOICE_PROVIDER_ORDER: readonly VoiceProviderId[] = VOICE_PROVIDER_IDS;
export const DEFAULT_VOICE_PROVIDER: VoiceProviderId = VOICE_PROVIDER_ORDER[0];

/** Narrow an untrusted value to a plausible BCP-47-ish language hint, or null.
 *  The interview routes used to store `body.language` verbatim — an unbounded
 *  attacker-controlled string persisted to the session row and echoed into
 *  provider connect calls (idea-c7df6b55). The UI only ever sends "cs"/"en",
 *  but the boundary shouldn't rely on that. */
export function coerceLanguage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.length <= 16 && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value) ? value : null;
}

/** What the browser needs to open an OpenAI Realtime WebRTC session. */
export type OpenAiConnect = {
  provider: "openai";
  model: string;
  /** Ephemeral client secret (expires in ~1 min) — safe to send to the browser. */
  clientSecret: string;
  /** Endpoint the browser POSTs its SDP offer to. */
  callsUrl: string;
};

/** What the browser needs to open an ElevenLabs Agents session. */
export type ElevenLabsConnect = {
  provider: "elevenlabs";
  /** Short-lived signed WebSocket URL for the configured agent. */
  signedUrl: string;
};

export type { RelayConnect };

export type VoiceConnect = OpenAiConnect | ElevenLabsConnect | RelayConnect;

export type VoiceAvailability = Record<VoiceProviderId, boolean>;

/** A provider-neutral function-tool definition (`{ name, description, parameters }`,
 *  JSON-schema parameters) — the shape DIRECTOR_TOOL_DEFS carries. Each adapter wraps
 *  it in its own envelope: OpenAI mints it into the session config; ElevenLabs
 *  declares its tools on the agent (scripts/setup-eleven-agent.mjs) and ignores it here. */
export type VoiceToolDef = {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

/** One line of an interview transcript — the single canonical shape shared by
 *  the browser (which appends turns live and POSTs them on hang-up), the
 *  interview_sessions DB row mapper, and the scorecard/notes builders. `at`
 *  (ISO timestamp) is optional: the live client always stamps it, but persisted
 *  or externally-generated transcripts may omit it, so the superset keeps the
 *  compiler honest across every layer without forcing a timestamp that isn't
 *  guaranteed to exist. */
// The cross-plane transcript turn. `choices` is the intake agent's DECISION
// CARDS for that turn (app/_lib/intake-choices.ts): it rides the stored turn
// rather than a session column so a reload re-offers exactly the set the agent
// made, attached to the turn that made it. Always absent on the voice plane —
// a spoken turn has no cards — and on most typed turns too.
export type VoiceTurn = {
  role: "candidate" | "interviewer" | "system";
  text: string;
  at?: string;
  choices?: IntakeChoiceSet;
};

export interface VoiceAdapter {
  readonly id: VoiceProviderId;
  /** The env vars this provider needs before it can mint credentials. This is
   *  the single source of truth for which keys a provider requires: available()
   *  derives from it, and the connect route builds its "not configured" message
   *  from it (see missingVoiceEnv), so adding a provider or renaming a var is a
   *  one-file change here instead of three disconnected edits. */
  readonly requiredEnv: readonly string[];
  /** True when the required API keys/agent are configured. */
  available(): boolean;
  /** Why available() is false when the answer is NOT a missing env var — a policy veto
   *  such as `consumer_terms_policy` or `offline_policy` (relay). Operator-facing, for
   *  the log line; never sent to a candidate. Optional: env-only adapters omit it. */
  unavailableReason?(): string | null;
  /** Mint browser-safe, short-lived credentials for one session. */
  // `relay` (optional; OpenAI honors it, others may ignore): transport-only
  // mode — VAD + transcription stay on, the provider NEVER speaks on its own;
  // utterances are injected by the caller (voice-conversation-plane.md).
  // `sessionToken` (optional): the interview session's capability token. Only a
  // FINGERPRINT of it is ever sent to a provider (voice/openai.ts), so a minted
  // credential is bound to one session without handing a third party the
  // credential that opens the whole interview.
  // `tools` (optional; OpenAI honors it, ElevenLabs declares tools on the agent
  // instead): the interview director's function tools, for a candidate session that
  // has an agenda (spark ai-interview-parity).
  connect(opts: {
    instructions: string;
    language?: string | null;
    relay?: boolean;
    sessionToken?: string | null;
    tools?: readonly VoiceToolDef[] | null;
  }): Promise<VoiceConnect>;
}

/** Which of an adapter's requiredEnv vars are currently unset — empty when the
 *  provider is fully configured. Both available() and the connect route's
 *  not-configured message run through this, so the message can never drift from
 *  the actual check and the route never re-encodes provider-specific var names. */
export function missingVoiceEnv(adapter: VoiceAdapter): string[] {
  return adapter.requiredEnv.filter((name) => !process.env[name]);
}
