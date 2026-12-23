/*
 * The marks both lenses share (the winner's parts.js SHAPE table): one shape per state, so colour
 * is never the only carrier. Decorative: the words beside a mark say the same thing.
 */
const SHAPE = {
  wait: <path d="M8 1.8 14.2 8 8 14.2 1.8 8Z" fill="currentColor" />,
  book: <path d="M8 2.6 13.4 8 8 13.4 2.6 8Z" fill="none" stroke="currentColor" strokeWidth="2" />,
  late: <path d="M8 2.2 14 13H2Z" fill="currentColor" />,
  clock: <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeDasharray="2.2 2.2" />,
  hired: <circle cx="8" cy="8" r="5" fill="currentColor" />,
  fail: <path d="m3.5 3.5 9 9m0-9-9 9" strokeLinecap="round" fill="none" stroke="currentColor" strokeWidth="2.4" />,
  bounce: (
    <>
      <circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="m5.6 5.6 4.8 4.8m0-4.8-4.8 4.8" strokeLinecap="round" fill="none" stroke="currentColor" strokeWidth="1.8" />
    </>
  ),
  ring: <circle cx="8" cy="8" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.8" />,
  letter: <path d="M2.5 4h11v8.5h-11z M2.5 4.4 8 9l5.5-4.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />,
  cal: <path d="M3 4.2h10v9H3z M3 7h10 M5.6 2.4v3 M10.4 2.4v3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />,
  funnel: <path d="M2.5 3h11L9.6 8.4v4.4l-3.2-1.6V8.4z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />,
  fresh: <path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />,
} as const;

export type MarkKind = keyof typeof SHAPE;

export function Mark({ k, cls }: { k: MarkKind; cls?: string }) {
  return (
    <span className={"mk mk--" + k + (cls ? " " + cls : "")}>
      <svg viewBox="0 0 16 16" aria-hidden="true">{SHAPE[k]}</svg>
    </span>
  );
}
