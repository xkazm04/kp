// The TEXT stand-in's tool channel (spark interview-uat-tranche, WP-1).
//
// Production providers call the director's tools through native function calling. The
// Claude CLI has none, so the stand-in interviewer writes a tool call as a line of its
// own — `<<tool {"name":"begin_topic","args":{"block_id":"b1"}}>>` (types.ts
// SIM_TOOL_LINE) — and this module takes a reply apart into what is SPOKEN and what is
// CALLED. The candidate simulator only ever receives the spoken part.
//
// LENIENT BY DESIGN, and a superset of SIM_TOOL_LINE: every line the contract regex
// matches is a call here, and so is a call written inline mid-sentence or two calls on
// one line (a stand-in's protocol slip must never leak tool syntax into the candidate's
// ear — that would test the harness, not the interviewer). A call whose JSON does not
// parse is still stripped and still answered, the way production answers a malformed
// function call: "Continue with the agenda." (voice/director.ts TOOL_RESULT_CONTINUE).
//
// Two more harness artifacts are cut from the spoken text, each with a note so nothing
// disappears silently: a fabricated `<<result …>>` line (the model inventing a tool's
// answer) and a line the stand-in wrote FOR the other party (`Candidate: …` in an
// interviewer reply) — a realtime model cannot speak the candidate's words, so a text
// model doing it is a role-play artifact, not interviewer behaviour.

import { MAX_PAUSE_MS } from "./clock";
import { tidy } from "../interview-turn/tool-line";

// The interviewer half (parseInterviewerReply and its helpers) moved to
// app/_lib/interview-turn/tool-line.ts so the relay provider parses a live interviewer's
// reply with the SAME code the simulator does (spark free-interview-link, WP1).
export {
  parseInterviewerReply,
  toolLinesOf,
  toolResultLine,
  type ParsedInterviewerReply,
  type ParsedToolCall,
} from "../interview-turn/tool-line";

// ---- the candidate side -------------------------------------------------------------

export type ParsedCandidateReply = {
  /** What the candidate says out loud ("" = said nothing). */
  spoken: string;
  /** Silence before the words (or instead of them), from `<<pause N>>` tokens. */
  pauseMs: number;
  notes: string[];
};

/** `<<pause N>>` as the harness asks — and the variants a model writes when it
 *  paraphrases the protocol (`<pause 8>`, `[pause 8s]`, `(pause 8 seconds)`), seen in the
 *  first live smoke: an unrecognised token would reach the transcript as speech. */
const PAUSE_TOKEN = /(?:<<|<|\[|\()\s*pause\s+(\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?)?\s*(?:>>|>|\]|\))/gi;
const CANDIDATE_LABEL = /^\s*(?:\*\*)?Candidate(?:\*\*)?\s*:\s*/i;
const INTERVIEWER_LINE = /^\s*(?:\*\*)?(?:AI\s+)?Interviewer(?:\*\*)?\s*:/im;

/** Take a candidate reply apart into spoken words and silence. */
export function parseCandidateReply(reply: string): ParsedCandidateReply {
  const notes: string[] = [];
  let text = String(reply ?? "").replace(/\r\n/g, "\n");
  const other = INTERVIEWER_LINE.exec(text);
  if (other && other.index > 0) {
    notes.push(`harness: cut a line the candidate wrote for the interviewer: ${JSON.stringify(text.slice(other.index).trim().slice(0, 200))}`);
    text = text.slice(0, other.index);
  }
  let pauseMs = 0;
  text = text.replace(PAUSE_TOKEN, (_m, n: string) => {
    pauseMs += Math.round(Number(n) * 1000);
    return " ";
  });
  // Any other harness-shaped token the candidate wrote is not speech either.
  text = text.replace(/<<[^>\n]*>>/g, " ");
  const spoken = tidy(text.replace(/[ \t]{2,}/g, " ")).replace(CANDIDATE_LABEL, "");
  return { spoken: tidy(spoken), pauseMs: Math.min(pauseMs, MAX_PAUSE_MS), notes };
}
