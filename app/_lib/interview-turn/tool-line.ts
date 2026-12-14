// The interviewer's TEXT tool channel, shared by the interview simulator
// (app/_lib/interview-sim) and the free relay provider (app/_lib/voice/relay): one parser
// for "what is spoken, what is called" in a text interviewer's reply, so the two can never
// disagree about which words reach the candidate. Moved here from
// interview-sim/tool-line.ts (spark free-interview-link, WP1), which re-exports it.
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

/** One tool call as written by the stand-in. `ok` is false when the JSON could not be
 *  read or carries no usable name; `name`/`args` are then best-effort. */
export type ParsedToolCall = {
  /** The exact `<<tool …>>` text as written. */
  raw: string;
  name: string | null;
  args: unknown;
  ok: boolean;
};

export type ParsedInterviewerReply = {
  /** What the candidate hears: the reply minus every tool call and harness artifact. */
  spoken: string;
  calls: ParsedToolCall[];
  /** One line per harness artifact that was cut (for the conversation's system notes). */
  notes: string[];
};

const TOOL_OPEN = "<<tool";

/** Index just past the balanced JSON object starting at `start` (which must be `{`),
 *  honouring strings and escapes; -1 when it never closes. */
function endOfJsonObject(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function readCall(json: string): { name: string | null; args: unknown; ok: boolean } {
  try {
    const value = JSON.parse(json) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { name: null, args: null, ok: false };
    const v = value as { name?: unknown; args?: unknown; arguments?: unknown };
    const name = typeof v.name === "string" && v.name.trim() !== "" ? v.name.trim() : null;
    return { name, args: v.args ?? v.arguments ?? {}, ok: name !== null };
  } catch {
    return { name: null, args: null, ok: false }; // unparseable → answered "continue", like a malformed function call
  }
}

/** Every `<<tool …>>` occurrence in `text`, in order, with its span. */
function findCalls(text: string): { start: number; end: number; call: ParsedToolCall }[] {
  const out: { start: number; end: number; call: ParsedToolCall }[] = [];
  let from = 0;
  while (from < text.length) {
    const start = text.indexOf(TOOL_OPEN, from);
    if (start < 0) break;
    let cursor = start + TOOL_OPEN.length;
    while (cursor < text.length && /[ \t]/.test(text[cursor])) cursor += 1;
    let end: number;
    let parsed: { name: string | null; args: unknown; ok: boolean };
    const jsonEnd = text[cursor] === "{" ? endOfJsonObject(text, cursor) : -1;
    if (jsonEnd > 0 && text.startsWith(">>", jsonEnd)) {
      parsed = readCall(text.slice(cursor, jsonEnd));
      end = jsonEnd + 2;
    } else {
      // Not the protocol's shape (`<<tool begin_topic b1>>`, an unclosed object): strip
      // through the next `>>` on the same line, or to the end of the line.
      const lineEnd = text.indexOf("\n", start);
      const stop = lineEnd < 0 ? text.length : lineEnd;
      const close = text.indexOf(">>", cursor);
      end = close >= 0 && close < stop ? close + 2 : stop;
      parsed = { name: null, args: null, ok: false };
    }
    out.push({ start, end, call: { raw: text.slice(start, end).trim(), ...parsed } });
    from = end;
  }
  return out;
}

const RESULT_ECHO = /<<result\b[^\n]*/g;
const INTERVIEWER_LABEL = /^\s*(?:\*\*)?(?:AI\s+)?Interviewer(?:\*\*)?\s*:\s*/i;
const OTHER_PARTY_LINE = /^\s*(?:\*\*)?Candidate(?:\*\*)?\s*:/im;

/** Collapse runs of blanks and blank lines; trim. */
export function tidy(text: string): string {
  return text
    .split("\n")
    .map((l) => l.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Take an interviewer reply apart into spoken text and tool calls. */
export function parseInterviewerReply(reply: string): ParsedInterviewerReply {
  const notes: string[] = [];
  let text = String(reply ?? "").replace(/\r\n/g, "\n");
  const other = OTHER_PARTY_LINE.exec(text);
  if (other) {
    notes.push(`harness: cut a line the interviewer wrote for the candidate: ${JSON.stringify(text.slice(other.index).trim().slice(0, 200))}`);
    text = text.slice(0, other.index);
  }
  const found = findCalls(text);
  let spoken = "";
  let cursor = 0;
  for (const f of found) {
    spoken += text.slice(cursor, f.start);
    cursor = f.end;
  }
  spoken += text.slice(cursor);
  if (spoken.includes("<<result")) {
    notes.push("harness: cut a tool result the interviewer wrote itself");
    spoken = spoken.replace(RESULT_ECHO, "");
  }
  spoken = tidy(spoken).replace(INTERVIEWER_LABEL, "");
  return { spoken: tidy(spoken), calls: found.map((f) => f.call), notes };
}

/** The tool lines of a reply, in order — what the interviewer's own context keeps of a
 *  reply whose words were withheld (production: the function calls stay in the
 *  conversation, the unspoken audio never existed). */
export function toolLinesOf(parsed: ParsedInterviewerReply): string {
  return parsed.calls.map((c) => c.raw).join("\n");
}

/** How a director tool result is rendered back to the stand-in interviewer: the EXACT
 *  string the director returned, behind a label naming the tool it answers. */
export function toolResultLine(name: string | null, result: string): string {
  return `<<result ${name ?? "unknown"}>> ${result}`;
}

