/*
 * Dates as the One lenses write them, in the reader's language and the interview zone. NOW is the
 * read's clock, never the machine's: a picture of the pipeline is a picture of one moment.
 *
 * English is written the way the round-3 winner wrote it ("Mon 14 Dec", 24-hour times), so the
 * fidelity contract compares like with like; the other languages use their own conventions.
 */
export type OneFormat = ReturnType<typeof createFormat>;

/** next-intl locale → the Intl locale the dates are written in. */
const INTL_LOCALE: Record<string, string> = { en: "en-GB", cs: "cs-CZ", de: "de-DE", fr: "fr-FR" };

export function createFormat(locale: string, tz: string, now: number) {
  const loc = INTL_LOCALE[locale] ?? locale;
  const date = new Intl.DateTimeFormat(loc, { timeZone: tz, weekday: "short", day: "numeric", month: "short" });
  const time = new Intl.DateTimeFormat(loc, { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false });
  const day = new Intl.DateTimeFormat(loc, { timeZone: tz, day: "numeric", month: "short" });
  const long = new Intl.DateTimeFormat(loc, { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const key = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const num = new Intl.NumberFormat(loc);
  /** en-GB puts a comma after the weekday ("Mon, 14 Dec") in newer ICU data; the winner wrote none. */
  const fmtDate = (t: number | Date) => date.format(t).replace(/^(\p{L}+)\.?,\s/u, (_m, w: string) => (loc === "en-GB" ? w + " " : _m));
  return {
    now,
    tz,
    fmtDate,
    /** The day without its weekday ("15 Dec"), where a bead has room for little. */
    fmtDay: (t: number | Date) => day.format(t),
    fmtTime: (t: number | Date) => time.format(t),
    fmtLong: (t: number | Date) => long.format(t),
    dayKey: (t: number | Date) => key.format(t),
    num: (n: number) => num.format(n),
  };
}
