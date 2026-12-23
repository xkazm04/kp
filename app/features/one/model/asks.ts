/*
 * The questions the chips ask, as data. Both lenses ask the same questions of the same people;
 * only their words and order differ (the Panorama says "Waits on you", the Abacus "Waits").
 */
import { byNeed, stateOf, type OneModel, type Person } from "./model.ts";

export type AskId = "needs" | "late" | "clock" | "hired" | "arrivals" | "interviews" | "letters" | "outbox" | "funnel" | "real";

const uniq = (xs: (Person | undefined)[]): Person[] => [...new Set(xs.filter((e): e is Person => e != null && !e.rejected))];

/** Who a chip's question is about, neediest first; null = the question is not about people (funnel). */
export function askPeople(m: OneModel, id: AskId): Person[] | null {
  const live = m.entries;
  switch (id) {
    case "needs": return live.filter((e) => e.waiting).sort(byNeed);
    case "late": return live.filter((e) => stateOf(e) === "late").sort(byNeed);
    case "clock": return live.filter((e) => stateOf(e) === "clock").sort((a, b) => (a.limit ?? 0) - a.raw - ((b.limit ?? 0) - b.raw));
    case "hired": return live.filter((e) => stateOf(e) === "hired").sort((a, b) => a.raw - b.raw);
    case "arrivals": return m.reads.arrivals();
    case "interviews": return uniq(m.reads.interviews().map((i) => m.get(i.entryId)));
    case "letters": return uniq(m.heldLetters().map((l) => m.get(l.entryId))).sort(byNeed);
    case "outbox": return uniq(m.reads.outbox().map((x) => m.get(x.ref)));
    case "funnel": return null;
    case "real": return live.filter((e) => !e.demo).sort(byNeed);
  }
}

/** The figure a chip carries: the people it lights, or for the reading chips what they count. "" = none. */
export function askCount(m: OneModel, id: AskId): number | "" {
  if (id === "interviews") return m.reads.interviews().length;
  if (id === "letters") return m.heldLetters().length;
  if (id === "outbox") return m.reads.outbox().length;
  if (id === "funnel") return "";
  return askPeople(m, id)?.length ?? "";
}

/** The chip's figure is a floor: the read it counts stopped before the end. */
export const askMore = (m: OneModel, id: AskId): boolean => id === "outbox" && m.outboxMore;

/** What the ask box offers while you type: a person, a role (a wire), or everyone who matches. */
export type Suggestion = { e: Person } | { role: string; n: number } | { all: Person[]; q: string };
