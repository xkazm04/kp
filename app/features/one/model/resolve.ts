/*
 * The ask box's resolver: typed words → one intent. Deterministic and keyless (ADR 0004): keyword
 * matching over the people and roles in the read, never a guess at the nearest intent. Words it
 * does not recognise come back as "unknown", and the page says so in its own sentence.
 *
 * Three layers, in this order, and the order is the design:
 *   1. what only the lens knows: the people in the read (a name, then the act named with it),
 *      the hired column, the demo filter, and the score thresholds;
 *   2. the conductor's vocabulary (model/conductor.ts matchIntent, ADR 0004), the app's phrasing
 *      of record, each intent mapped onto the lens question that answers it (CONDUCTOR below);
 *   3. the round-3 winner's own words, for what the conductor has no intent for.
 * (Layers 1 and 3 are ported from the winner's model.js; docs/design/one-interface.md.)
 */
import { matchIntent, type Intent as ConductorIntent } from "./conductor.ts";
import { fold, type Person } from "./model.ts";

export type Intent =
  | { intent: "needs" } | { intent: "decisions" } | { intent: "stalled" } | { intent: "arrivals" } | { intent: "letters" }
  | { intent: "outbox" } | { intent: "interviews" } | { intent: "funnel" } | { intent: "drafts" } | { intent: "hired" } | { intent: "real" }
  | { intent: "rejectBelow"; n: number } | { intent: "advanceTop"; n: number }
  | { intent: "letter" | "book" | "advance" | "reject" | "profile"; id: string }
  | { intent: "people"; ids: string[] }
  | { intent: "role"; role: string }
  | { intent: "unknown"; text: string };

/** Each conductor intent onto the lens question that answers it. `null`: the lens has no answer
 *  of its own (the analysis companion, the old console view), so the winner's words get their turn
 *  and, failing those, the page says it does not know. A person or a threshold never gets here:
 *  layer 1 has taken them. */
type Question = "needs" | "decisions" | "stalled" | "interviews" | "funnel" | "arrivals" | "drafts" | "outbox" | "letters";
export const CONDUCTOR: Record<ConductorIntent, Question | "role" | null> = {
  needs: "needs",
  decisions: "decisions",
  // the lens at rest IS the pipeline, and its home question is what needs you
  pipeline: "needs",
  stalled: "stalled",
  interviews: "interviews",
  calendar: "interviews",
  funnel: "funnel",
  arrivals: "arrivals",
  drafts: "drafts",
  outbox: "outbox",
  letters: "letters",
  openProfile: null,
  role: "role",
  rejectBelow: null,
  advanceTop: null,
  companionAnalyse: null,
  // a JD draft is authored in its own tab (decision 4): the drafts answer says where
  companionJd: "drafts",
  companionOutreach: "letters",
  companionDigest: "needs",
  console: null,
};

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const STOP = ["junior", "senior", "the", "and", "george", "tribe"];

export function createResolver(entries: readonly Person[]) {
  const roleNames = () => [...new Set(entries.map((e) => e.job))];
  function matchRole(t: string): string | null {
    const ft = fold(t);
    // the longest distinctive token run of a role title present in the text
    let best: string | null = null, bestLen = 0;
    roleNames().forEach((r) => {
      const words = fold(r).replace(/[()–—\-/&,]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.includes(w));
      const hits = words.filter((w) => new RegExp("\\b" + escRe(w) + "\\b").test(ft));
      const len = hits.join("").length;
      if (hits.length && len > bestLen) { best = r; bestLen = len; }
    });
    return bestLen >= 3 ? best : null;
  }
  function matchName(t: string): { one: Person } | { many: Person[] } | null {
    const ft = fold(t);
    const hitsOf = (e: Person) => fold(e.name).split(/\s+/).filter((p) => p.length > 1 && new RegExp("\\b" + escRe(p) + "\\b").test(ft)).length;
    let best: Person | null = null, bestScore = 0;
    entries.forEach((e) => {
      const sc = hitsOf(e);
      if (sc > bestScore || (sc === bestScore && sc > 0 && best && e.waiting && !best.waiting)) { best = e; bestScore = sc; }
    });
    if (!best) return null;
    // a name several people share, first or full, is ambiguous: show them all. Picking one would
    // let "reject <name>" arm a reject on somebody nobody chose.
    const same = entries.filter((e) => hitsOf(e) === bestScore);
    return same.length === 1 ? { one: best } : { many: same };
  }
  return function resolve(text: string): Intent {
    const t = fold(text).trim();
    if (!t) return { intent: "needs" };
    if (/\bhired\b/.test(t)) return { intent: "hired" };
    if (/\breal\b/.test(t)) return { intent: "real" };
    let m: RegExpMatchArray | null;
    if ((m = t.match(/reject\b.*?(?:below|under|<)\s*(\d{1,3})/))) return { intent: "rejectBelow", n: +m[1] };
    if ((m = t.match(/advance\b.*?top\s*(\d{1,2})/))) return { intent: "advanceTop", n: +m[1] };
    const nm = matchName(t);
    if (nm && "one" in nm) {
      const id = nm.one.id;
      if (/\b(letter|mail|write|draft)\b/.test(t)) return { intent: "letter", id };
      if (/\b(book|schedule|slot|interview)\b/.test(t)) return { intent: "book", id };
      if (/\b(advance|move|promote|next)\b/.test(t)) return { intent: "advance", id };
      if (/\b(reject|decline|no)\b/.test(t)) return { intent: "reject", id };
      return { intent: "profile", id };
    }
    if (nm && "many" in nm && nm.many.length > 1 && !/\b(stall|decision|arriv|interview|funnel|outbox|letter|draft)/.test(t)) return { intent: "people", ids: nm.many.map((e) => e.id) };
    const said = matchIntent(text), to = said ? CONDUCTOR[said.intent] : null;
    // "the pipeline for the Android role" is that role's question, not the home one
    if (to === "role" || said?.intent === "pipeline") { const r = matchRole(t); if (r) return { intent: "role", role: r }; }
    if (to && to !== "role") return { intent: to };
    if (/\b(decid|decision|waiting on me|approve|gate|verdict)/.test(t)) return { intent: "decisions" };
    if (/\b(stall|stuck|late|overdue|aging|limit|slow)/.test(t)) return { intent: "stalled" };
    if (/\b(new|arriv|applied|inbound|fresh)/.test(t)) return { intent: "arrivals" };
    if (/\b(letter|held|sign|outreach)/.test(t)) return { intent: "letters" };
    if (/\b(outbox|mail|sent|deliver|bounce|queue)/.test(t)) return { intent: "outbox" };
    if (/\b(interview|calendar|week|today|tomorrow|schedule|meeting|slot)/.test(t)) return { intent: "interviews" };
    if (/\b(funnel|analytic|conversion|bottleneck|hire rate|time to hire|how are we|numbers|report)/.test(t)) return { intent: "funnel" };
    if (/\b(draft role|draft|job post)/.test(t)) return { intent: "drafts" };
    const role = matchRole(t);
    if (role) return { intent: "role", role };
    if (/(\bneeds?\b|morning|what now|\bstart|\bhome\b|overview|hello|^hi\b|brief)/.test(t)) return { intent: "needs" };
    return { intent: "unknown", text };
  };
}
