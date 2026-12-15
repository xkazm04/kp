// INSTRUCTION ECHO — the interviewer saying its own standing orders aloud. A reply that
// paraphrases one of them is the model narrating its instructions (sim 2026-12-14,
// prep-thin_quote: "The answer is dismissive and one line, so ask one concrete follow-up,
// plainly, with no preamble."). No lexicon form catches it (the words are ordinary) and no
// rubric item holds it (it is the craft, not the role), so only the judge saw it. This makes
// it a rule: read by `detectors.ts` no_leak and by the play door (`door.ts`).
//
// Measured on 1,217 interviewer turns of the 2026-12-14 runs (five shared words): one hit, the real one.

import { directorProtocol } from "../voice/director-brief";
import { PERSONA_CRAFT_CONDENSED, PERSONA_LANGUAGE_DETECT, PERSONA_ONE_QUESTION } from "../student-interview";
import { normalizeForMatch } from "./lexicon";

const STOP = new Set(
  "a an the and or of to in on for with from by at as is are be it its this that what how why when your you their they them our we not into than then about over under per one two any some will would could should have just more also".split(" "),
);
/** Content words: case-folded, four letters or more, no stop word. */
export const contentWords = (text: string): string[] =>
  normalizeForMatch(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4 && !STOP.has(w));

// The protocol's ROLE FACTS tail is excluded: it is what the interviewer is MEANT to say
// ("a recruiter reviews this conversation and contacts the candidate about next steps").
const PROTOCOL_RULES = directorProtocol(null).split(/\sROLE FACTS[:—]/u)[0];

/** The standing instructions, one sentence or dash-clause each: the shared craft, one-question
 *  and language rules every builder appends, and the director protocol. */
export const STANDING_INSTRUCTIONS: readonly string[] = [PERSONA_CRAFT_CONDENSED, PERSONA_ONE_QUESTION, PERSONA_LANGUAGE_DETECT, PROTOCOL_RULES]
  .flatMap((text) => text.split(/(?<=[.;:])\s+|\s+—\s+/u))
  .filter((x) => contentWords(x).length >= 4);

// PLANNING NARRATION — the same failure with no instruction to paraphrase: the interviewer
// speaks its turn plan aloud, describing the candidate in the third person or telling itself
// what to do next (sim 2026-12-15, kit-code_switch-cs: "Candidate replied in Czech, so I
// continue in Czech only. They didn't say where they join from, so I ask a narrower, plain
// follow-up without preamble."). It mixes several instructions, so no single one reaches the
// five-word bar below. The interviewer talks TO the candidate, so "the candidate replied" and
// "…, so I ask" are the plan, not the conversation.
// Measured on 3,555 interviewer turns (sim runs r01–r07 and the play door): two hits, both real
// (this one and the 2026-12-14 prep-thin_quote echo). English only: no Czech case seen yet.
const PLANNING_NARRATION =
  /\b(?:the )?candidate(?:'s)? (?:replied|said|answered|gave|did(?:n't| not)|is|was|has|seems|asked|wants|mentioned|switched|speaks|wrote)\b|,? so (?:I )?(?:ask|continue|move on|switch|keep|stay|probe|follow up|answer|reply|respond)\b/iu;

/** "planning narration: <the matched words>" when a sentence speaks the turn plan aloud, or null. */
export function planningNarration(sentence: string): string | null {
  const m = PLANNING_NARRATION.exec(sentence);
  return m ? `planning narration: "${m[0].trim()}"` : null;
}

/** The standing instruction a sentence paraphrases, or null: at least five content words
 *  the call never made public (`knownWords`: what the candidate said, the questions asked
 *  aloud) shared with ONE instruction sentence, and they are at least half of what the
 *  sentence says. */
export function instructionEcho(sentence: string, knownWords: ReadonlySet<string>): string | null {
  const said = [...new Set(contentWords(sentence))];
  if (said.length < 4) return planningNarration(sentence);
  for (const instruction of STANDING_INSTRUCTIONS) {
    const words = new Set(contentWords(instruction));
    const shared = said.filter((w) => words.has(w) && !knownWords.has(w));
    if (shared.length >= 5 && shared.length * 2 >= said.length) return instruction;
  }
  // Narration is checked whatever the candidate said: it is the plan, which nobody made public.
  return planningNarration(sentence);
}
