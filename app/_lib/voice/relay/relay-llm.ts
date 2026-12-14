// The relay's INTERVIEWER ENGINE seam (spark free-interview-link, WP1): what writes the
// interviewer's next words, behind one interface so an API or Ollama adapter is one
// file later (deliberately NOT built here).
//
// THE VETO, mirrored from the Python lane (pipeline/jobfit/claude_cli.py,
// docs/architecture/llm-provider-layer.md "The CLI engine is refused in production"):
// the default engine is the Claude CLI on the operator's own CONSUMER Claude seat —
// business use is outside those terms, there is no DPA (so no GDPR Art. 28 processing
// contract for candidate data), and inputs may be used for training. So, in the same
// priority order as the Python side:
//   1. KP_OFFLINE              -> `offline_policy`        (the CLI reaches Anthropic's cloud)
//   2. NODE_ENV=production
//      without KP_ALLOW_CLI_ENGINE -> `consumer_terms_policy`
//   3. no `claude` on PATH     -> `not_installed`
// An unavailable engine makes the relay ADAPTER unavailable, so /connect refuses with
// INTERVIEW_PROVIDER_UNCONFIGURED (reason logged) and /turn with
// INTERVIEW_ENGINE_UNAVAILABLE — it degrades, it never crashes.
//
// A SCRIPTED engine (KP_RELAY_ENGINE=scripted) exists for keyless e2e and demos: canned
// lines, no network, no model. It is honoured only OUTSIDE production — an operator who
// mis-set it on a real install would otherwise hand real candidates a canned interviewer
// whose answers are then scored.

import { isOffline } from "../../offline";
import { claudeCliLlm, resolveClaudeCli } from "../../interview-sim/providers";
import type { TurnMessage } from "../../interview-turn/turn-loop";
import { releaseWarmSessions, warmCliComplete } from "./cli-pool";

/** One request to the engine: the interviewer's whole view so far (system brief + the
 *  alternating conversation), keyed by the live session so a warm process can be reused. */
export type InterviewTurnRequest = {
  /** Stable per live call (session id + attempt). */
  sessionKey: string;
  system: string;
  messages: TurnMessage[];
  timeoutMs: number;
};

export interface InterviewTurnLLM {
  readonly id: string;
  /** The interviewer's next reply, raw (tool lines included). */
  complete(req: InterviewTurnRequest): Promise<string>;
  /** Free whatever the engine holds for this session (a warm process). Idempotent. */
  release(sessionId: string): void;
}

export const RELAY_ENGINE_REASONS = ["offline_policy", "consumer_terms_policy", "not_installed"] as const;
export type RelayEngineReason = (typeof RELAY_ENGINE_REASONS)[number];

export type RelayEngineStatus =
  | { ok: true; engine: "claude-cli" | "scripted" | "override" }
  | { ok: false; reason: RelayEngineReason };

/** Same tokens as KP_OFFLINE and the Python unlock (`_TRUTHY`). */
const TRUTHY = new Set(["1", "true", "yes", "on"]);
export const CLI_ENGINE_UNLOCK_ENV = "KP_ALLOW_CLI_ENGINE";

function isProduction(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.NODE_ENV ?? "").trim() === "production";
}

/** True when the scripted engine is asked for AND allowed (never in production). */
export function scriptedEngineRequested(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (env.KP_RELAY_ENGINE ?? "").trim().toLowerCase() === "scripted" && !isProduction(env);
}

// The CLI lookup spawns `where`/`which`, and available() runs on every GET /connect —
// so the answer is remembered for a minute (on globalThis: Next evaluates a module once
// per bundle, and the route bundles must share one answer).
type CliProbe = { at: number; command: string; exe: string | null };
const PROBE_TTL_MS = 60_000;
const G = globalThis as typeof globalThis & { __kpRelayCliProbe?: CliProbe; __kpRelayLlmOverride?: InterviewTurnLLM | null };

function cliCommand(env: Readonly<Record<string, string | undefined>>): string {
  return env.KP_CLAUDE_CLI?.trim() || "claude";
}

function resolvedCli(env: Readonly<Record<string, string | undefined>>): string | null {
  const command = cliCommand(env);
  const cached = G.__kpRelayCliProbe;
  if (cached && cached.command === command && Date.now() - cached.at < PROBE_TTL_MS) return cached.exe;
  const exe = resolveClaudeCli(command);
  G.__kpRelayCliProbe = { at: Date.now(), command, exe };
  return exe;
}

/** Can the interviewer engine run here, and if not, why. Pure over `env` except the
 *  cached CLI lookup. */
export function relayEngineStatus(env: Readonly<Record<string, string | undefined>> = process.env): RelayEngineStatus {
  if (G.__kpRelayLlmOverride) return { ok: true, engine: "override" };
  if (scriptedEngineRequested(env)) return { ok: true, engine: "scripted" };
  if (isOffline(env)) return { ok: false, reason: "offline_policy" };
  if (isProduction(env) && !TRUTHY.has((env[CLI_ENGINE_UNLOCK_ENV] ?? "").trim().toLowerCase())) {
    return { ok: false, reason: "consumer_terms_policy" };
  }
  if (!resolvedCli(env)) return { ok: false, reason: "not_installed" };
  return { ok: true, engine: "claude-cli" };
}

/** Test seam: replace the engine for this process (a scripted fake). Null restores. */
export function setRelayTurnLLMOverride(llm: InterviewTurnLLM | null): void {
  G.__kpRelayLlmOverride = llm;
}

// ---- the engines ------------------------------------------------------------------

/** The Claude CLI: a WARM stream-json process per live call (cli-pool.ts), falling back
 *  to a cold `claude -p` per turn when the warm path fails. */
function claudeCliTurnLLM(env: Readonly<Record<string, string | undefined>>): InterviewTurnLLM {
  const model = env.KP_RELAY_MODEL?.trim() || null;
  const command = resolvedCli(env) ?? cliCommand(env);
  return {
    id: `claude-cli${model ? `:${model}` : ""}`,
    async complete(req) {
      try {
        return await warmCliComplete({ ...req, command, model });
      } catch (warmErr) {
        // The warm path is an optimisation; a turn must not die with it. One cold call,
        // same prompt, same guards (KP_OFFLINE re-checked inside).
        console.warn(`[relay] warm CLI failed for ${req.sessionKey}; one cold call instead:`, (warmErr as Error)?.message ?? warmErr);
        releaseWarmSessions(req.sessionKey.split(":")[0]);
        return claudeCliLlm({ command, model, timeoutMs: req.timeoutMs, role: "interviewer" }).complete({
          system: req.system,
          messages: req.messages,
        });
      }
    },
    release(sessionId) {
      releaseWarmSessions(sessionId);
    },
  };
}

/** Lines of the scripted engine, in order. The last one closes the call. */
const SCRIPTED_LINES = [
  "Hello, I'm an AI interviewer running a short first-round screen, and this conversation is transcribed. Could you tell me a little about your most recent role?",
  "Thank you. What was the hardest problem you worked on there, and how did you approach it?",
  "Understood. What are you looking for in your next role?",
];
const SCRIPTED_CLOSE = 'Thank you for your time today. A person on the hiring team will review this conversation.';

/** The keyless scripted engine (KP_RELAY_ENGINE=scripted, outside production; and the
 *  unit tests' fake). Stateless: the line is chosen by how many candidate answers the
 *  view already holds, so a restarted server picks up exactly where it was. */
export function scriptedTurnLLM(lines: readonly string[] = SCRIPTED_LINES, close: string = SCRIPTED_CLOSE): InterviewTurnLLM {
  return {
    id: "scripted",
    async complete({ messages }) {
      const answers = messages.filter((m) => m.role === "user").reduce((n, m) => n + (m.content.match(/^Candidate: /gm)?.length ?? 0), 0);
      if (answers < lines.length) return lines[answers];
      return `<<tool {"name":"end_interview","args":{"reason":"complete"}}>>\n${close}`;
    },
    release() {
      /* nothing is held */
    },
  };
}

export type RelayEngineResolution = { ok: true; llm: InterviewTurnLLM } | { ok: false; reason: RelayEngineReason };

/** The engine to answer a turn with, or why there is none. */
export function resolveRelayTurnLLM(env: Readonly<Record<string, string | undefined>> = process.env): RelayEngineResolution {
  const status = relayEngineStatus(env);
  if (!status.ok) return status;
  if (status.engine === "override" && G.__kpRelayLlmOverride) return { ok: true, llm: G.__kpRelayLlmOverride };
  if (status.engine === "scripted") return { ok: true, llm: scriptedTurnLLM() };
  return { ok: true, llm: claudeCliTurnLLM(env) };
}

/** Free a session's engine state (warm process) — on endCall and on /complete. */
export function releaseRelayEngine(sessionId: string): void {
  G.__kpRelayLlmOverride?.release(sessionId);
  releaseWarmSessions(sessionId);
}
