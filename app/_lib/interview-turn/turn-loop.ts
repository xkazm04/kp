// ONE interviewer turn of a TEXT interviewer, shared by the interview simulator
// (interview-sim/engine.ts) and the free relay provider (voice/relay/relay-engine.ts) —
// spark free-interview-link, WP1. Pure: no DB, no clock, no process. The caller supplies
// the model call and the director exchange through PORTS, so the simulator runs it on its
// simulated clock and in-memory director, and the relay runs it against interview_events.
//
// SPEECH AFTER TOOLS. Production's realtime model calls a tool, waits for the result,
// and only then speaks. A text reply carries both at once, so the loop applies a reply's
// tool calls FIRST and treats its words as spoken AFTER them — and when the director
// REFUSES a call (a rejected quote, a refused "complete", a covered block begun again,
// extra time never requested), the words are WITHHELD, as if never generated, and the
// interviewer is asked to continue with the result in hand. A reply of tool lines alone
// gets the same continuation. At most MAX_CONTINUATIONS per turn; the last one's words
// stand whatever the director said.

import { TOOL_RESULT_CONTINUE, type DirectorState, type DirectorToolCallInput, type DirectorToolOutcome } from "../voice/director";
import { parseDirectorTool } from "../voice/director-step";
import { parseInterviewerReply, toolLinesOf, toolResultLine, type ParsedToolCall } from "./tool-line";

/** The interviewer's first cue, before it has heard anything. */
export const OPENING_CUE = "(The call is connected and the candidate is listening. Begin the interview.)";
/** Asked of the interviewer after a reply whose words were withheld, or that only called tools. */
export const CONTINUE_CUE = "(Continue your turn.)";
/** Continuations one interviewer turn may take after tool results. */
export const MAX_CONTINUATIONS = 2;

export type TurnMessage = { role: "user" | "assistant"; content: string };

/** One speaker's view of the call, folded so roles alternate (a model API — and the
 *  Claude CLI's stream-json input — wants strictly alternating turns). */
export class TurnView {
  private readonly msgs: TurnMessage[] = [];
  private add(role: TurnMessage["role"], text: string): void {
    const t = text.trim();
    if (!t) return;
    const last = this.msgs[this.msgs.length - 1];
    if (last && last.role === role) last.content = `${last.content}\n${t}`;
    else this.msgs.push({ role, content: t });
  }
  user(text: string): void {
    this.add("user", text);
  }
  assistant(text: string): void {
    this.add("assistant", text);
  }
  messages(): TurnMessage[] {
    return this.msgs.map((m) => ({ ...m }));
  }
}

/** Whether the director REFUSED a call — the cases where a realtime model would have
 *  spoken differently after reading the result. `before` is the state the call was
 *  applied against. */
export function directorRefusedCall(tool: DirectorToolCallInput, outcome: Pick<DirectorToolOutcome, "events"> | null, before: DirectorState): boolean {
  const events = outcome?.events ?? [];
  if (events.some((e) => e.kind === "topic_cover_rejected")) return true;
  if (events.some((e) => e.kind === "end_requested" && e.payload.refused === true)) return true;
  const args = tool.args !== null && typeof tool.args === "object" ? (tool.args as Record<string, unknown>) : {};
  if (tool.name === "begin_topic" && typeof args.block_id === "string" && before.coveredBlockIds.includes(args.block_id.trim())) return true;
  if (tool.name === "report_extra_time" && before.overrunRequestedAtMs === null) return true;
  return false;
}

/** What one exchange for one tool call answered. */
export type TurnToolExchange = { toolResult: string | null; outcome: DirectorToolOutcome | null };

export type InterviewerTurnPorts = {
  /** One model call over the interviewer's current view. */
  complete(messages: TurnMessage[]): Promise<string>;
  /** A fresh call id for the next tool call. */
  nextCallId(): string;
  /** The director's state right now (read BEFORE the call is applied). */
  stateNow(): DirectorState;
  /** Run one director exchange carrying `tool` (null for a call that did not parse —
   *  the exchange still runs, exactly as a malformed function call reaches the route). */
  exchange(tool: DirectorToolCallInput | null): TurnToolExchange;
  /** A harness/protocol note worth keeping (parser cuts, a withheld reply). */
  note?(text: string): void;
  /** A tool call and the result it was answered with, in order. */
  toolRecorded?(call: ParsedToolCall, result: string): void;
  /** Called before each continuation's model call (the simulator advances its clock). */
  beforeContinuation?(): void;
};

/** Run one interviewer turn against `view` (which it extends with the interviewer's own
 *  replies, the tool result lines and the continuation cues). Returns the words the
 *  candidate hears this turn, "" when nothing was said. */
export async function runInterviewerTurn(view: TurnView, ports: InterviewerTurnPorts): Promise<string> {
  const spoken: string[] = [];
  for (let continuations = 0; ; continuations += 1) {
    const reply = await ports.complete(view.messages());
    const parsed = parseInterviewerReply(reply);
    for (const n of parsed.notes) ports.note?.(n);
    let anyRefused = false;
    const results: string[] = [];
    for (const call of parsed.calls) {
      const callId = ports.nextCallId();
      const tool = call.ok ? parseDirectorTool({ callId, name: call.name, args: call.args }) : null;
      const before = ports.stateNow();
      const res = ports.exchange(tool);
      const result = res.toolResult ?? TOOL_RESULT_CONTINUE;
      ports.toolRecorded?.(call, result);
      results.push(toolResultLine(call.name, result));
      if (tool && directorRefusedCall(tool, res.outcome, before)) anyRefused = true;
    }
    const canContinue = continuations < MAX_CONTINUATIONS;
    const withhold = anyRefused && parsed.spoken !== "" && canContinue;
    // The interviewer's own context keeps its calls — and its words only if they were
    // said (and never an artifact the parser cut, such as a line it wrote for the candidate).
    view.assistant(withhold ? toolLinesOf(parsed) : [toolLinesOf(parsed), parsed.spoken].filter(Boolean).join("\n"));
    if (withhold) ports.note?.(`harness: withheld the interviewer's words after a refused tool call: ${JSON.stringify(parsed.spoken)}`);
    else if (parsed.spoken) spoken.push(parsed.spoken);
    for (const line of results) view.user(line);
    const needsMore = canContinue && (withhold || (parsed.calls.length > 0 && parsed.spoken === ""));
    if (!needsMore) break;
    view.user(CONTINUE_CUE);
    ports.beforeContinuation?.();
  }
  return spoken.join(" ").trim();
}
