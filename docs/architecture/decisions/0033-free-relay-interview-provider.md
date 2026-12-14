---
id: "0033"
title: A free relay provider for the candidate interview, additive to ADR 0010
status: accepted
date: 2026-12-14
supersedes: []
superseded-by: null
tags: [voice, interview, cost, architecture, privacy]
sources:
  - app/_lib/voice/types.ts
  - app/_lib/voice/provider-traits.ts
  - app/_lib/voice/self-hosted.ts
  - app/_lib/voice/minute-prices.ts
  - app/_lib/voice/relay/relay-types.ts
  - app/_lib/voice/relay/adapter.ts
  - app/_lib/voice/relay/relay-llm.ts
  - app/_lib/voice/relay/cli-pool.ts
  - app/_lib/voice/relay/relay-engine.ts
  - app/_lib/voice/relay/relay-transcribe.ts
  - app/_lib/interview-turn/turn-loop.ts
  - app/api/interview/turn/route.ts
  - app/api/interview/speak/route.ts
  - pipeline/jobfit/claude_cli.py
  - docs/architecture/llm-provider-layer.md
  - docs/features/interviews/README.md
---

# A free relay provider for the candidate interview, additive to ADR 0010

## Context

[ADR 0010](0010-candidate-interview-keeps-provider-brain-plus-director.md) keeps a
realtime provider's own model as the voice for each turn (OpenAI Realtime or an
ElevenLabs agent) and puts our director around it. It turned down the relay design, in
which our server writes every reply, because of latency. The market bar is about
**700 ms p50** from the candidate's last word to the interviewer's first audio, and the
relay plane takes seconds.

Both of the providers ADR 0010 kept are paid. An owner who wants to send **one interview
link at zero cost** has no option today. The spark research of 2026-12-14 found no free
alternative that is legal or practical for an EU operator:

- **No free realtime provider is usable in the EU.** Gemini Live's free tier is barred
  for users in the EEA, the UK and Switzerland, and it trains on the data. OpenAI
  Realtime has no free tier. ElevenLabs' free plan gives 15 minutes and is
  non-commercial.
- **Meet and Teams have no free way for a bot to speak.** The Google Meet Media API only
  receives media, and it shuts down on 2027-01-15. A Teams media bot needs Azure and
  tenant admin consent. Recall.ai's Output Media can speak in Meet, Teams and Zoom, but
  it costs about $0.60 per hour.
- **The locally hosted ElevenLabs-compatible service (Gravitone) is free only on
  loopback** (`self-hosted.ts`), so a remote candidate cannot reach it.

KP already has everything else a relay needs: the director and its `interview_events`
ledger (ADR 0010), on-device speech-to-text (`packages/voice-stt`, whisper.cpp),
on-device Piper text-to-speech for Czech and English (`packages/voice-tts`), the
simulator's text turn loop, and a public tunnel launcher (`npm run up -- --public`).

## Decision

**Add a third interview provider, `relay`. It sits next to the provider brain and does
not replace it.** The ADR 0010 default does not change. The relay is the free tier, and
an operator turns it on explicitly.

1. **Transport: `http-turns`.** The candidate's browser sends one turn per
   `POST /api/interview/turn` (a 16 kHz WAV clip and/or text). The browser speaks the
   reply, using `speechSynthesis` or, through `POST /api/interview/speak`, Piper for
   `cs`/`en`. One turn is in flight per session. There is no barge-in. Wire contract:
   `relay/relay-types.ts`.
2. **KP writes the replies.** Each turn is rebuilt from `interview_events`
   (`relay/relay-engine.ts`). The same director as ADR 0010 runs on it (agenda, clock,
   coverage, the quote check), through the tools-first turn loop the simulator uses
   (`interview-turn/turn-loop.ts`). An **interviewer engine** behind one interface
   (`relay/relay-llm.ts`, `InterviewTurnLLM`) writes the reply. Today that engine is a
   **warm Claude CLI child in the generate stance** (`relay/cli-pool.ts`). It has no
   tools, no MCP and no slash commands. Its cwd is an empty settings directory. It keeps
   no session, and it runs with the API keys stripped. The child is only a cache: the DB
   is the record, and the child is rebuilt whenever it no longer matches the DB. Under
   ADR 0010 the provider's model wrote each reply. Here our server does.
3. **whisper.cpp writes the transcript of record.** KP transcribes each clip on its own
   machine (`relay/relay-transcribe.ts`, `getLocalStt()`, whisper.cpp only, whatever the
   operator's STT preference). If whisper is missing, fails, or runs past 20 s, the
   browser's own caption is stored instead and flagged **`fidelity: "browser"`**. Typed
   turns are flagged `"typed"`. The flag goes on the turn event.
4. **The clip is thrown away after transcription.** No clip is stored. Opt-in recording
   is a separate consent and has its own route.
5. **No failover in either direction.** The trait row says `failover: false`. A relay
   session is never moved to a paid provider, and no paid session falls back to the
   relay. The candidate was told something different for each provider (local
   transcription and a reply written by KP), and a silent switch would make that
   disclosure false.
6. **Free in all cases.** The trait row says `servedLocally: true`, and
   `isSelfHostedProvider("relay")` is true whatever the env says. So the call debits no
   `interview_minutes`, `/connect` uses the free-provider throttle, and the
   per-minute price is 0 (`minute-prices.ts`, price-book row).
7. **Enabled explicitly, last in order.** The provider is available only with
   `KP_VOICE_RELAY=1` set and an engine that is allowed to run. `relay` comes last in
   `VOICE_PROVIDER_ORDER`, so an existing install never picks it by default.
8. **The production veto is the Python lane's, mirrored in TypeScript.** In
   `relayEngineStatus()` the checks run in the same order as
   `pipeline/jobfit/claude_cli.py`. Under `KP_OFFLINE` the result is `offline_policy`.
   With `NODE_ENV=production` and no `KP_ALLOW_CLI_ENGINE` it is
   `consumer_terms_policy`. With no `claude` binary it is `not_installed`. `/connect`
   then refuses with `INTERVIEW_PROVIDER_UNCONFIGURED` and `/turn` with
   `INTERVIEW_ENGINE_UNAVAILABLE`. The reason goes to the operator's log and is never
   shown to the candidate.

**Setting `KP_ALLOW_CLI_ENGINE=1` makes the operator responsible for the
consequences.** The CLI runs on the operator's own **consumer** Claude seat. Business
use falls outside those terms. There is no DPA, so the operator has no GDPR Art. 28
processing contract for a candidate's words. Inputs may be used for training under that
plan's settings. The owner accepted this for the free tier. KP does not assert that this
is compliant. It refuses by default in production, and the unlock is a deliberate act
by the operator. This is the same rule as everywhere else the CLI engine runs
([llm-provider-layer.md](../llm-provider-layer.md), "The CLI engine is refused in
production"). Candidate disclosure must not claim otherwise.

## Measured latency, and why ADR 0010 stays closed

These are **warm typed turns** measured on the build machine on 2026-12-14 with the
Claude CLI default model. Each figure runs from the end of the POST to the response and
includes the director and the DB. Whisper and TTS are not included.

| Language | Opening | Answers | p50 |
| --- | --- | --- | --- |
| en | 1846 ms | 1601 / 1108 / 2028 ms | **≈ 1.6 s** |
| cs | 2449 ms | 1295 / 1390 / 1763 ms | **≈ 1.4 s** |

There were 4 turns per language, measured on the server. The figures are **above** ADR
0010's ~700 ms market bar and **above** its reopen bar of p50 ≤ ~1 s to first audio. A
voice turn also adds whisper.cpp and text-to-speech, which are **not measured**
(`whisper-cli` is not installed on the build machine). So ADR 0010 is **not reopened**:
the provider brain stays the default, and the relay is a slower, free tier that an
operator chooses knowingly.

## Consequences

- **The brief never leaves the server on this path.** The relay adapter does not send
  anything upstream. It remembers the private brief (`relay-brief-cache.ts`), and after
  a restart the brief is rebuilt from the DB (`relay-brief.ts`). For relay sessions this
  removes the client-sent-prompt seam ADR 0010 had to keep. The candidate's words still
  reach Anthropic through the CLI seat (above).
- **The browser caption can be cloud speech.** Chrome's Web Speech sends audio to its
  vendor unless on-device recognition is available. That caption is only the
  transcript of record when whisper did not produce one, and the `fidelity` flag says
  so. The relay's candidate disclosure has to say this.
- **Turns are slower, and nothing is spoken while the server works.** There is no
  barge-in and no filler, and the candidate waits for each reply. A candidate who stays
  silent gets no clock-driven nudge: the relay ignores the `/api/interview/director`
  heartbeat, and directives are decided on each turn.
- **One turn in flight is enforced twice.** An in-process lock and a DB claim (an
  IMMEDIATE transaction, then a compare-and-swap on the attempt's top turn seq when the
  reply is written) both hold it, and a turn is idempotent per `clientTurnId`. An
  unanswered turn left behind by a closed tab holds the session for up to 90 s
  (`RELAY_CLAIM_STALE_MS`).
- **There is no new table.** Turns are ordinary `interview_events` `turn` rows with a
  `relay` payload, so `/complete`, the transcript of record, scoring, resume and erasure
  all work unchanged.
- **New public surface:** two token routes (`/api/interview/turn`,
  `/api/interview/speak`), each with a per-token rate limit, a body cap and coded
  refusals, and each answering a projection.
- **The machine has to stay up.** The relay runs on the owner's computer behind a
  Cloudflare tunnel ([self-hosting.md](../self-hosting.md) §2a/§2b). When the computer
  is off, the link is dead.

## What would reopen this

- **Measured voice latency reaches the bar.** If a relay voice turn (whisper + engine,
  to first audio) measures **p50 ≤ ~1 s** in both a Czech and an English run, the latency
  objection in ADR 0010 is gone. Then consider making the relay the default, with the
  provider brain as the premium option.
- **Measured voice latency is far worse.** If a measured voice turn has a p50 above
  ~4 s, the free tier may not be usable for a live interview. Consider an asynchronous
  recorded format instead.
- **A DPA-backed engine adapter lands.** If an Anthropic API, Ollama or another engine
  with a processing contract arrives behind `InterviewTurnLLM`, make it the relay's
  default. The CLI then goes back to being dev-only, and the operator-owned consequence
  above goes away.
- **The CLI veto policy changes.** The relay follows any change to
  `KP_ALLOW_CLI_ENGINE` or the consumer-terms veto in
  [llm-provider-layer.md](../llm-provider-layer.md), and so should this record. A
  candidate complaint or a legal review about consumer-seat processing has the same
  effect.
- **The research facts change.** A free realtime provider that is legal in the EEA, or
  a free speaking path into Meet or Teams, would make a third-party transport the
  cheaper choice again.
