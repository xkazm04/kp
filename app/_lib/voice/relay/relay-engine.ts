// The relay's TURN ENGINE (spark free-interview-link, WP1): one candidate turn in, the
// interviewer's next words out — computed STATELESSLY from the DB on every request.
//
// THE RECORD. Every turn lands in interview_events as an ordinary `turn` row — exactly
// where /api/interview/director writes them and where /complete (transcript-of-record.ts)
// and the resume path already read them — so /complete and scoring run unchanged on a
// relay session. The relay adds one field to the payload, `relay`:
//   candidate turn:   { id: clientTurnId, fidelity }
//   interviewer turn: { id: clientTurnId, open?, endCall, ctx, dirIds }
// where `ctx` is what the interviewer's VIEW gained during that turn beyond the
// candidate's words — the opening cue, the director notes it was handed, its own replies
// with their tool lines, the tool result lines and continuation cues — and `dirIds` the
// directive events that ctx already carries. Replaying every turn's ctx in (attempt, seq)
// order, plus any directive recorded OUTSIDE a turn, rebuilds the interviewer's exact
// conversation, so a restarted server (or an evicted warm process) loses nothing: the
// warm CLI child (cli-pool.ts) is a cache of this view, never the record.
//
// ONE TURN IN FLIGHT per session, held twice:
//   - in this process, a per-session lock (a second request is answered BUSY at once);
//   - in the DB, a CLAIM: the candidate turn is appended inside an IMMEDIATE transaction
//     that first refuses when another clientTurnId's candidate turn still has no reply
//     (younger than RELAY_CLAIM_STALE_MS), and the reply is written with a
//     compare-and-swap on the attempt's highest turn seq. Nothing awaits inside a
//     transaction: the model call and the transcription run between them.
// IDEMPOTENT per clientTurnId: a repeat finds its stored reply and answers it — no
// second model call. An "open" also answers an attempt's existing opening.
//
// The TURN itself is the shared interview-turn/turn-loop.ts — the same tools-first,
// withhold-on-refusal loop the simulator runs — with each tool call one director
// exchange (voice/director-exchange.ts) over interview_events.

import {
  appendInterviewEvents,
  listInterviewEvents,
  maxInterviewTurnSeq,
  withInterviewEventsLock,
  type InterviewEvent,
} from "../../db/interview-events";
import { touchInterviewActivity, type InterviewSession } from "../../db/interviews";
import { clampTurn } from "../../interview-transcript";
import { deriveDirectorState, endCeilingMin, type DirectorState, type DirectorToolCallInput } from "../director";
import { directorExchange, type DirectorEventRow, type DirectorEventStore } from "../director-exchange";
import { MAX_INTERVIEW_EVENTS_PER_SESSION } from "../director-step";
import { DIRECTOR_TOOL_DEFS, type DirectorClock, type InterviewAgenda } from "../director-types";
import { CONTINUE_CUE, OPENING_CUE, runInterviewerTurn, TurnView } from "../../interview-turn/turn-loop";
import type { InterviewTurnLLM } from "./relay-llm";
import type { RelayBrief } from "./relay-brief-cache";
import type { RelayFidelity, RelayTurnKind, RelayTurnResponse } from "./relay-types";

/** A candidate turn with no reply younger than this still holds the session. Past it the
 *  claim is abandoned (the request that made it died with its process). */
export const RELAY_CLAIM_STALE_MS = 90_000;
/** One model call's ceiling. */
export const RELAY_MODEL_TIMEOUT_MS = 60_000;
/** Candidate turns one attempt may take before the engine ends the call (a call with
 *  no agenda has no director clock to end it). */
export const RELAY_MAX_CANDIDATE_TURNS = 80;
/** The cue for the opening of a later attempt when the director has no agenda to say it. */
export const RECONNECT_CUE = "(The call reconnected after a drop. Do not start over: welcome the candidate back in one sentence and continue.)";

// ---- the channel preamble (the production twin of the simulator's harness preamble) ----

const TOOL_LINE_EXAMPLE = '<<tool {"name":"begin_topic","args":{"block_id":"b1"}}>>';

/** What the interviewer is told about this TEXT channel, after its brief. Directed calls
 *  get every director tool; an undirected one only end_interview (a tool the brief never
 *  describes is a tool a model calls at random). */
export function relayChannelPreamble(directed: boolean): string {
  const tools = directed ? DIRECTOR_TOOL_DEFS : DIRECTOR_TOOL_DEFS.filter((t) => t.name === "end_interview");
  return [
    "CHANNEL — this interview runs over a text relay. Nothing in this section changes your interviewing instructions; it only describes the channel.",
    'The candidate\'s speech is transcribed (or typed by them) and reaches you on lines starting "Candidate:". Everything else you write is spoken aloud to the candidate by a speech synthesizer, except tool lines: write only the words you would say — no stage directions, no speaker labels, no markdown, no lists — and keep each reply short.',
    "Lines starting [Director] are the producer notes your instructions describe; follow them and never read them aloud.",
    `To call a tool, write it on a line of its own, before the words that go with it, as one JSON object with "name" and "args": ${directed ? TOOL_LINE_EXAMPLE : '<<tool {"name":"end_interview","args":{"reason":"complete"}}>>'}`,
    "The candidate never hears tool lines. Each answer comes back to you on a line starting <<result NAME>>; when an answer refuses a call, your words after that call are not spoken and you are asked to continue.",
    `The tools (name, description, JSON-schema parameters): ${JSON.stringify(tools)}`,
  ].join("\n");
}

export function relaySystemPrompt(brief: RelayBrief): string {
  return `${brief.instructions}\n\n---\n\n${relayChannelPreamble(brief.directed)}`;
}

// ---- reading the record ----------------------------------------------------------------

type ViewOp = ["u" | "a", string];

type RelayMeta = {
  id?: unknown;
  fidelity?: unknown;
  open?: unknown;
  endCall?: unknown;
  ctx?: unknown;
  dirIds?: unknown;
};

function metaOf(e: Pick<InterviewEvent, "payload">): RelayMeta | null {
  const m = e.payload.relay;
  return m !== null && typeof m === "object" && !Array.isArray(m) ? (m as RelayMeta) : null;
}

function roleOf(e: Pick<InterviewEvent, "payload">): string {
  return typeof e.payload.role === "string" ? e.payload.role : "";
}

function textOf(e: Pick<InterviewEvent, "payload">): string {
  return typeof e.payload.text === "string" ? e.payload.text : "";
}

function isTurn(e: InterviewEvent, attempt: number, role: "candidate" | "interviewer"): boolean {
  return e.kind === "turn" && e.attempt === attempt && roleOf(e) === role;
}

function fidelityOf(e: InterviewEvent | undefined): RelayFidelity {
  const f = e ? metaOf(e)?.fidelity : undefined;
  return f === "whisper" || f === "browser" || f === "typed" ? f : "typed";
}

/** Clock + end flag as the director stands now — step 4 of the exchange kernel
 *  (director-exchange.ts), restated for a read with no exchange. */
function clockOf(agenda: InterviewAgenda | null, state: DirectorState): { clock: DirectorClock | null; overOrEnded: boolean } {
  const overTime = agenda !== null && state.elapsedMs >= endCeilingMin(agenda, state) * 60_000;
  return {
    clock: agenda !== null ? { elapsedMs: state.elapsedMs, endLimitMs: endCeilingMin(agenda, state) * 60_000 } : null,
    overOrEnded: state.endRequested || overTime,
  };
}

/** The replies already stored for this clientTurnId (or, for an "open", this attempt's
 *  opening), rebuilt into the wire response. */
function storedResponse(
  events: readonly InterviewEvent[],
  session: RelaySession,
  clientTurnId: string,
  kind: RelayTurnKind,
  nowMs: number,
): RelayTurnResponse | null {
  const attempt = session.attempts;
  const reply = events.find(
    (e) => isTurn(e, attempt, "interviewer") && (metaOf(e)?.id === clientTurnId || (kind === "open" && metaOf(e)?.open === true)),
  );
  if (!reply) return null;
  const replyId = metaOf(reply)?.id;
  const candidate = events.find((e) => isTurn(e, attempt, "candidate") && metaOf(e)?.id === replyId);
  const state = stateAt(session, events, nowMs);
  const { clock, overOrEnded } = clockOf(session.agenda, state);
  return {
    candidateText: candidate ? textOf(candidate) : "",
    fidelity: candidate ? fidelityOf(candidate) : "typed",
    say: textOf(reply),
    endCall: metaOf(reply)?.endCall === true || overOrEnded,
    clock,
  };
}

/** The candidate turn of this attempt still waiting for its reply, if any. */
function pendingClaim(events: readonly InterviewEvent[], attempt: number): InterviewEvent | null {
  const replied = new Set(events.filter((e) => isTurn(e, attempt, "interviewer")).map((e) => metaOf(e)?.id));
  const claims = events.filter((e) => isTurn(e, attempt, "candidate") && typeof metaOf(e)?.id === "string" && !replied.has(metaOf(e)?.id));
  return claims[claims.length - 1] ?? null;
}

/** The interviewer's conversation as the record holds it, oldest first, every attempt. */
export function replayInterviewerView(events: readonly InterviewEvent[], view: TurnView = new TurnView()): TurnView {
  const carried = new Set<string>();
  for (const e of events) {
    const ids = metaOf(e)?.dirIds;
    if (e.kind === "turn" && Array.isArray(ids)) for (const id of ids) if (typeof id === "string") carried.add(id);
  }
  for (const e of events) {
    if (e.kind === "directive") {
      const id = typeof e.payload.directiveId === "string" ? e.payload.directiveId : "";
      // A directive a turn's ctx already holds is replayed THERE, in its place.
      if (!carried.has(`${e.attempt}:${id}`) && typeof e.payload.text === "string") view.user(e.payload.text);
      continue;
    }
    if (e.kind !== "turn") continue;
    const role = roleOf(e);
    if (role === "candidate") view.user(`Candidate: ${textOf(e)}`);
    else if (role === "interviewer") {
      const ctx = metaOf(e)?.ctx;
      if (Array.isArray(ctx)) {
        for (const op of ctx) {
          if (!Array.isArray(op) || typeof op[1] !== "string") continue;
          if (op[0] === "u") view.user(op[1]);
          else if (op[0] === "a") view.assistant(op[1]);
        }
      } else view.assistant(textOf(e)); // a turn another plane wrote (a /director call)
    }
  }
  return view;
}

/** A TurnView that, once seeded with the replayed record, also records what it gains —
 *  the turn's `ctx`. */
class RecordingView extends TurnView {
  readonly ops: ViewOp[] = [];
  private recording = false;
  constructor(seed: TurnView) {
    super();
    for (const m of seed.messages()) {
      if (m.role === "user") super.user(m.content);
      else super.assistant(m.content);
    }
    this.recording = true;
  }
  override user(text: string): void {
    if (this.recording && text.trim()) this.ops.push(["u", text.trim()]);
    super.user(text);
  }
  override assistant(text: string): void {
    if (this.recording && text.trim()) this.ops.push(["a", text.trim()]);
    super.assistant(text);
  }
}

// ---- the store + the director, over interview_events --------------------------------

/** The slice of the session this engine reads. */
export type RelaySession = Pick<
  InterviewSession,
  "id" | "token" | "workspaceId" | "agenda" | "attempts" | "startedAt" | "updatedAt" | "language" | "mode"
>;

function attemptStartedAtMs(session: RelaySession): number | null {
  const t = Date.parse(session.updatedAt ?? session.startedAt ?? "");
  return Number.isFinite(t) ? t : null;
}

function listAll(session: RelaySession): InterviewEvent[] {
  return listInterviewEvents(session.id, session.workspaceId, { limit: MAX_INTERVIEW_EVENTS_PER_SESSION + 100 });
}

function stateAt(session: RelaySession, events: readonly InterviewEvent[], nowMs: number): DirectorState {
  return deriveDirectorState({
    agenda: session.agenda,
    events,
    currentAttempt: session.attempts,
    attemptStartedAtMs: attemptStartedAtMs(session),
    nowMs,
  });
}

function storeFor(session: RelaySession, listed: readonly InterviewEvent[], nowIso: string): DirectorEventStore {
  const attempt = session.attempts;
  return {
    events: () => listed,
    canStore: () => listed.length < MAX_INTERVIEW_EVENTS_PER_SESSION,
    append: (rows: readonly DirectorEventRow[]) =>
      appendInterviewEvents(
        rows.map((r) => ({ sessionId: session.id, attempt, seq: r.seq, kind: r.kind, blockId: r.blockId, payload: r.payload, at: r.at })),
        session.workspaceId,
        nowIso,
      ),
    maxTurnSeq: () => maxInterviewTurnSeq(session.id, attempt, session.workspaceId),
  };
}

type ExchangeOut = {
  toolResult: string | null;
  outcome: ReturnType<typeof directorExchange>["outcome"];
  directive: { id: string; text: string } | null;
  endCall: boolean;
  clock: DirectorClock | null;
};

/** One director exchange (no browser turns) inside its own IMMEDIATE transaction. */
function exchangeNow(session: RelaySession, tool: DirectorToolCallInput | null, nowMs: number): ExchangeOut {
  const nowIso = new Date(nowMs).toISOString();
  return withInterviewEventsLock(() => {
    touchInterviewActivity(session.id, nowIso);
    const listed = listAll(session);
    const res = directorExchange({
      agenda: session.agenda,
      attempt: session.attempts,
      attemptStartedAtMs: attemptStartedAtMs(session),
      nowMs,
      turns: [],
      clientEvents: [],
      tool,
      store: storeFor(session, listed, nowIso),
    });
    return {
      toolResult: res.response.toolResult,
      outcome: res.outcome,
      directive: res.response.directive ? { id: res.response.directive.id, text: res.response.directive.text } : null,
      endCall: res.response.endCall,
      clock: res.response.clock,
    };
  });
}

// ---- the in-process lock --------------------------------------------------------------

const G = globalThis as typeof globalThis & { __kpRelayInFlight?: Map<string, string> };
function inFlight(): Map<string, string> {
  if (!G.__kpRelayInFlight) G.__kpRelayInFlight = new Map();
  return G.__kpRelayInFlight;
}

// ---- the turn ----------------------------------------------------------------------------

export type RelayCandidateInput = { text: string; fidelity: RelayFidelity };

export type RelayTurnInput = {
  session: RelaySession;
  clientTurnId: string;
  kind: RelayTurnKind;
  /** Resolves the candidate's words (transcription runs HERE — after the cheap
   *  idempotency/busy checks, before the claim). Null = nothing usable (EMPTY). Never
   *  called for an "open". */
  candidate?: () => Promise<RelayCandidateInput | null>;
};

export type RelayTurnDeps = {
  llm: InterviewTurnLLM;
  /** The interviewer brief for this session (relay-brief.ts: the /connect cache, else a
   *  rebuild from the DB). */
  brief: (session: RelaySession) => Promise<RelayBrief>;
  now?: () => number;
};

export type RelayTurnResult =
  | { ok: true; response: RelayTurnResponse; stored: boolean }
  | { ok: false; code: "busy" | "empty" | "failed"; error?: unknown };

/** Run (or replay) one relay turn. Never throws for an engine failure: answers
 *  `{ ok: false, code: "failed" }` with the error for the route's log. */
export async function computeRelayTurn(input: RelayTurnInput, deps: RelayTurnDeps): Promise<RelayTurnResult> {
  const now = deps.now ?? Date.now;
  const { session, clientTurnId, kind } = input;
  const attempt = session.attempts;

  // 0. Idempotency first, outside every lock: a stored reply costs one read.
  const stored0 = storedResponse(listAll(session), session, clientTurnId, kind, now());
  if (stored0) return { ok: true, response: stored0, stored: true };

  // 1. One turn in flight in this process.
  const locks = inFlight();
  if (locks.has(session.id)) return { ok: false, code: "busy" };
  locks.set(session.id, clientTurnId);
  try {
    // 2. The candidate's words (transcription) — awaited OUTSIDE any transaction.
    let candidate: RelayCandidateInput | null = null;
    if (kind === "answer") {
      const pre = pendingClaim(listAll(session), attempt);
      if (pre && metaOf(pre)?.id === clientTurnId) {
        // A retry of a claimed turn whose reply never landed: its words are on record.
        candidate = { text: textOf(pre), fidelity: fidelityOf(pre) };
      } else {
        candidate = input.candidate ? await input.candidate() : null;
        if (!candidate || !candidate.text.trim()) return { ok: false, code: "empty" };
        candidate = { text: clampTurn({ role: "candidate", text: candidate.text }).turn.text, fidelity: candidate.fidelity };
      }
    }

    // 3. THE CLAIM — one IMMEDIATE transaction, synchronous.
    const claimAtMs = now();
    const claimIso = new Date(claimAtMs).toISOString();
    const claim = withInterviewEventsLock(() => {
      const listed = listAll(session);
      const replay = storedResponse(listed, session, clientTurnId, kind, claimAtMs);
      if (replay) return { kind: "stored" as const, response: replay };
      const pending = pendingClaim(listed, attempt);
      const pendingAge = pending ? claimAtMs - Date.parse(pending.createdAt) : Infinity;
      if (pending && metaOf(pending)?.id !== clientTurnId && pendingAge < RELAY_CLAIM_STALE_MS) return { kind: "busy" as const };
      touchInterviewActivity(session.id, claimIso);
      if (kind === "answer" && candidate && !(pending && metaOf(pending)?.id === clientTurnId)) {
        const before = stateAt(session, listed, claimAtMs);
        appendInterviewEvents(
          [
            {
              sessionId: session.id,
              attempt,
              seq: maxInterviewTurnSeq(session.id, attempt, session.workspaceId) + 1,
              kind: "turn",
              blockId: before.activeBlockId,
              payload: { role: "candidate", text: candidate.text, relay: { id: clientTurnId, fidelity: candidate.fidelity } },
              at: claimIso,
            },
          ],
          session.workspaceId,
          claimIso,
        );
      }
      return { kind: "claimed" as const, baseSeq: maxInterviewTurnSeq(session.id, attempt, session.workspaceId) };
    });
    if (claim.kind === "stored") return { ok: true, response: claim.response, stored: true };
    if (claim.kind === "busy") return { ok: false, code: "busy" };

    // 4. The interviewer's view: the record, then this turn's own cue and director notes.
    const brief = await deps.brief(session);
    const system = relaySystemPrompt(brief);
    const events = listAll(session);
    const rec = new RecordingView(replayInterviewerView(events));
    const dirIds: string[] = [];
    let endCall = false;
    let clock: DirectorClock | null = null;

    if (kind === "open") {
      const earlierTurns = events.some((e) => e.kind === "turn" && e.attempt < attempt);
      rec.user(earlierTurns && !session.agenda ? RECONNECT_CUE : OPENING_CUE);
    }
    // The exchange that follows the candidate's words: a stage direction the director
    // decides now is read before the reply (the simulator posts the turn the same way).
    const first = exchangeNow(session, null, now());
    if (first.directive) {
      rec.user(first.directive.text);
      dirIds.push(`${attempt}:${first.directive.id}`);
    }
    endCall = endCall || first.endCall;
    clock = first.clock;

    const sessionKey = `${session.id}:${attempt}`;
    let callSeq = 0;
    const ports = {
      complete: (messages: ReturnType<TurnView["messages"]>) => deps.llm.complete({ sessionKey, system, messages, timeoutMs: RELAY_MODEL_TIMEOUT_MS }),
      nextCallId: () => `relay-${clientTurnId}-${++callSeq}`,
      stateNow: () => stateAt(session, listAll(session), now()),
      exchange: (tool: DirectorToolCallInput | null) => {
        const res = exchangeNow(session, tool, now());
        if (res.directive) {
          rec.user(res.directive.text);
          dirIds.push(`${attempt}:${res.directive.id}`);
        }
        endCall = endCall || res.endCall;
        clock = res.clock;
        return { toolResult: res.toolResult, outcome: res.outcome };
      },
    };
    let say: string;
    try {
      say = await runInterviewerTurn(rec, ports);
      if (!say) {
        // A reply of only refused or bare tool calls: one more nudge before giving up.
        rec.user(CONTINUE_CUE);
        say = await runInterviewerTurn(rec, ports);
      }
    } catch (err) {
      return { ok: false, code: "failed", error: err };
    }
    if (!say && !endCall) return { ok: false, code: "failed", error: new Error("the interviewer said nothing") };
    say = clampTurn({ role: "interviewer", text: say }).turn.text;

    // 5. The reply — a compare-and-swap on the attempt's highest turn seq.
    const replyAtMs = now();
    const replyIso = new Date(replyAtMs).toISOString();
    const ctx = rec.ops;
    const written = withInterviewEventsLock(() => {
      const listed = listAll(session);
      const replay = storedResponse(listed, session, clientTurnId, kind, replyAtMs);
      if (replay) return { kind: "stored" as const, response: replay };
      if (maxInterviewTurnSeq(session.id, attempt, session.workspaceId) !== claim.baseSeq) return { kind: "moved" as const };
      const candidateTurns = listed.filter((e) => isTurn(e, attempt, "candidate")).length;
      const capped = candidateTurns >= RELAY_MAX_CANDIDATE_TURNS;
      if (say) {
        const before = stateAt(session, listed, replyAtMs);
        appendInterviewEvents(
          [
            {
              sessionId: session.id,
              attempt,
              seq: claim.baseSeq + 1,
              kind: "turn",
              blockId: before.activeBlockId,
              payload: {
                role: "interviewer",
                text: say,
                relay: { id: clientTurnId, ...(kind === "open" ? { open: true } : {}), endCall: endCall || capped, ctx, dirIds },
              },
              at: replyIso,
            },
          ],
          session.workspaceId,
          replyIso,
        );
      }
      // The exchange after the reply (end limits, a directive for the next turn).
      const after = directorExchange({
        agenda: session.agenda,
        attempt,
        attemptStartedAtMs: attemptStartedAtMs(session),
        nowMs: replyAtMs,
        turns: [],
        clientEvents: [],
        tool: null,
        store: storeFor(session, listAll(session), replyIso),
      });
      return { kind: "written" as const, endCall: endCall || capped || after.response.endCall, clock: after.response.clock };
    });
    if (written.kind === "stored") return { ok: true, response: written.response, stored: true };
    if (written.kind === "moved") return { ok: false, code: "busy" };
    if (written.endCall) deps.llm.release(session.id);
    return {
      ok: true,
      stored: false,
      response: {
        candidateText: candidate?.text ?? "",
        fidelity: candidate?.fidelity ?? "typed",
        say,
        endCall: written.endCall,
        clock: written.clock ?? clock,
      },
    };
  } finally {
    if (locks.get(session.id) === clientTurnId) locks.delete(session.id);
  }
}
