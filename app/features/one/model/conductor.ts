/*
 * The conductor: typed words → one intent, or null. Deterministic and keyless (ADR 0004): keyword
 * matching, never the nearest-looking intent. It is the app's phrasing of record for the ask box;
 * model/resolve.ts puts what only a lens knows in front of it (names, thresholds) and maps each
 * intent onto the lens question that answers it.
 */

/** Every intent it can answer with. Exported for the mapping and its test. */
export const INTENTS = [
  "needs",
  "decisions",
  "pipeline",
  "stalled",
  "interviews",
  "funnel",
  "arrivals",
  "drafts",
  "outbox",
  "letters",
  "calendar",
  "openProfile",
  "role",
  "rejectBelow",
  "advanceTop",
  "companionAnalyse",
  "companionJd",
  "companionOutreach",
  "companionDigest",
  "console",
] as const;
export type Intent = (typeof INTENTS)[number];

/** Words after "open" that name a VIEW, not a candidate ("open the pipeline"). */
const VIEW_WORDS = /\b(pipeline|board|calendar|schedule|decisions?|letters?|outbox|console|workspace|funnel|drafts?|interviews?|needs)\b/i;

/** Order matters and is the whole design: the specific (a wave, a companion act) is tested before
 *  the general it contains ("draft a JD" before "drafts", "reject below" before "pipeline"). */
export function matchIntent(raw: string): { intent: Intent; text: string } | null {
  const text = raw.trim();
  if (!text) return null;
  const t = text.toLowerCase();
  if (/\breject\b.*\bbelow\s+\d{1,3}\s*%?/.test(t)) return { intent: "rejectBelow", text };
  if (/\badvance\b.*\btop\s+\d{1,3}\b/.test(t)) return { intent: "advanceTop", text };
  if (/\b(analy[sz]e|screen|re-?run)\b.*\b(cv|resume|candidate|analysis)\b/.test(t)) return { intent: "companionAnalyse", text };
  if (/\b(draft|write|build)\b.*\b(jd|job description|job ad)\b/.test(t)) return { intent: "companionJd", text };
  // A companion draft needs the verb: bare "outreach" is the held letters' view (below).
  if (/\b(draft|write|compose)\b.*\boutreach\b|\b(draft|write)\b.*\b(message|email|letter)\s+to\b/.test(t)) return { intent: "companionOutreach", text };
  if (/\bdigest\b|\bsummar(y|ise|ize)\b.*\b(day|today)\b/.test(t)) return { intent: "companionDigest", text };
  if (/\b(console|workspace|full board|old view)\b/.test(t)) return { intent: "console", text };
  // "open Jana Nováková" / "profile of Jana" — a candidate by name, unless the rest names a view.
  const named = text.match(/^\s*(?:open|profile\s+(?:of|for))\s+(?:the\s+)?(.{2,60}?)[\s.?!]*$/i);
  if (named && !VIEW_WORDS.test(named[1])) return { intent: "openProfile", text: named[1].trim() };
  // Held outreach letters: "emails to approve", "drafts waiting", "letters", "outreach" — but
  // "draft / write outreach to …" is the companion's act (tested above, so it never lands here).
  if (/\b(emails? to approve|drafts? waiting|letters?|outreach)\b/.test(t) && !/\b(draft|write|compose)\b/.test(t)) return { intent: "letters", text };
  if (/\b(decision|decisions|approve|approval|waiting on me|sign[- ]off)\b/.test(t)) return { intent: "decisions", text };
  if (/\b(stalled|stuck|aging|ageing|overdue|slow|past (the|their) limit)\b/.test(t)) return { intent: "stalled", text };
  if (/\b(calendar|schedule|this week|waiting for an? interviews?|book|slots?)\b/.test(t)) return { intent: "calendar", text };
  if (/\b(interview|interviews|scheduled|booked)\b/.test(t)) return { intent: "interviews", text };
  if (/\b(how are we doing|funnel|conversion|analytics|metrics|how is it going)\b/.test(t)) return { intent: "funnel", text };
  if (/\b(new arrivals?|arrived|new applications?|applied|inbound|newcomers?)\b/.test(t)) return { intent: "arrivals", text };
  if (/\b(drafts?|unpublished|to publish|publish)\b/.test(t)) return { intent: "drafts", text };
  if (/\b(sent|outbox|emails?|messages?|comms|mail)\b/.test(t)) return { intent: "outbox", text };
  if (/\b(what needs me|needs me|needs my|attention|what'?s up|today|to do|todo)\b/.test(t)) return { intent: "needs", text };
  if (/\b(pipeline|board|candidates)\b/.test(t)) return { intent: "pipeline", text };
  if (/\b(role|job|position|requisition)\b/.test(t)) return { intent: "role", text };
  return null;
}
