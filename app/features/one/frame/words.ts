"use client";

/*
 * The words both lenses say about people, resolved once per language (one.lens.people): how long a
 * clock has run, when an interview is, how a message fared. Plain strings, so the canvas can be
 * handed them; React parts that need bold or links use the translator's rich form directly.
 */
import { useMemo } from "react";
import { useLocale, useTranslations } from "next-intl";
import { createFormat, type OneFormat } from "../model/format.ts";
import { DAY, stateOf, type Person } from "../model/model.ts";
import { LETTER_STATES } from "../model/parse";
import type { SnapshotMessage } from "../model/snapshot.ts";
import type { PanoCanvasWords } from "../panorama/types.ts";
import type { AbaCanvasWords } from "../abacus/types.ts";

export type PeopleWords = ReturnType<typeof usePeopleWords>;

export function useOneFormat(tz: string, now: number): OneFormat {
  const locale = useLocale();
  return useMemo(() => createFormat(locale, tz, now), [locale, tz, now]);
}

export function usePeopleWords(fmt: OneFormat) {
  const t = useTranslations("one.lens.people");
  return useMemo(() => {
    const NOW = fmt.now;
    const d1 = (x: number) => { const r = Math.round(x); return r === 0 && x > 0.05 ? t("underDay") : t("days", { n: r }); };
    const dShort = (x: number) => { const r = Math.round(x); return r < 1 ? t("dShortUnder") : t("dShort", { n: r }); };
    const dueDate = (e: Person) => NOW + ((e.limit ?? 0) - e.raw) * DAY;
    /** The person's clock in one phrase. */
    const clock = (e: Person) => {
      const s = stateOf(e);
      if (s === "wait") return t("clock.wait", { d: d1(e.raw) });
      if (s === "book") return t("clock.book", { d: d1(e.raw) });
      if (s === "late") return t("clock.late", { d: d1(e.raw - (e.limit ?? 0)), limit: e.limit ?? 0 });
      if (s === "clock") return t("clock.clock", { date: fmt.fmtDate(dueDate(e)), d: d1((e.limit ?? 0) - e.raw) });
      return Math.round(e.raw) < 1 ? t("clock.hiredToday") : t("clock.hired", { d: d1(e.raw) });
    };
    const upper = (s: string) => s.replace(/^./u, (c) => c.toLocaleUpperCase());
    const when = (iso: string | null) => {
      const ts = iso ? Date.parse(iso) : NaN; if (!Number.isFinite(ts)) return "—";
      const dk = fmt.dayKey(ts), time = fmt.fmtTime(ts);
      if (dk === fmt.dayKey(NOW)) return t("when.today", { time });
      if (dk === fmt.dayKey(NOW + DAY)) return t("when.tomorrow", { time });
      return t("when.other", { date: fmt.fmtDate(ts), time });
    };
    const ago = (iso: string) => {
      const ts = Date.parse(iso); if (!Number.isFinite(ts)) return "—";
      const h = Math.round((NOW - ts) / 36e5);
      if (h < 1) return t("ago.now");
      if (h < 24) return t("ago.hours", { n: h });
      return t("ago.days", { n: Math.round(h / 24) });
    };
    const inHours = (iso: string) => {
      const h = (Date.parse(iso) - NOW) / 36e5;
      if (h < 0) return t("inHours.past");
      if (h < 1) return t("inHours.min", { n: Math.round(h * 60) });
      if (h < 24) return t("inHours.hours", { n: Math.round(h) });
      return t("inHours.days", { n: Math.round(h / 24) });
    };
    const mailState = (m: SnapshotMessage): "sent" | "queued" | "failed" | "bounced" =>
      m.bounced ? "bounced" : m.status === "queued" ? "queued" : m.status === "failed" ? "failed" : "sent";
    /** A letter's state in the reader's language; a state this page does not know is said as it came. */
    const letterState = (s: string) => { const k = LETTER_STATES.find((x) => x === s); return k ? t(`letter.state.${k}`) : s; };
    return { d1, dShort, dueDate, clock, upper, when, ago, inHours, letterState, mailState, mailWord: (m: SnapshotMessage) => t(`mail.${mailState(m)}`) };
  }, [t, fmt]);
}

/** What the range's canvas draws, in the reader's language. */
export function useRangeCanvasWords(pw: PeopleWords): PanoCanvasWords {
  const t = useTranslations("one.lens.range.canvasWords");
  return useMemo(() => ({
    scaleUp: [t("d1"), t("d3"), t("w1"), t("w2"), t("w4"), t("w6")] as const,
    in1wk: t("in1wk"), in2wk: t("in2wk"), now: t("now"),
    plusDays: (n: number) => t("plus", { n }),
    dShort: pw.dShort,
    left: (d: string) => t("left", { d }),
    due: (date: string) => t("due", { date }),
    hiredNoClock: t("hired"),
  }), [t, pw]);
}

/** What the abacus's canvas writes, in the reader's language. */
export function useAbacusCanvasWords(pw: PeopleWords): AbaCanvasWords {
  const t = useTranslations("one.lens.abacus.canvasWords");
  const tm = useTranslations("one.lens.people.mail");
  return useMemo(() => ({
    colNote: (n: number, stage: string, byScore: boolean) => t("colNote", { n, stage, byScore: byScore ? "yes" : "no" }),
    atGate: (n: number, below: number) => (below ? t("atGateBelow", { n, below }) : t("atGate", { n })),
    nobodyAtGate: t("nobodyAtGate"),
    atRest: (n: number) => t("atRest", { n }),
    hired: (n: number) => t("hired", { n }),
    noneHired: t("noneHired"),
    left: (d: string) => t("left", { d }),
    over: (d: string) => t("over", { d }),
    dShort: pw.dShort,
    today: (time: string) => t("today", { time }),
    ready: t("ready"),
    mail: (state: "sent" | "queued" | "failed" | "bounced") => tm(state),
    real: t("real"),
    due: (date: string) => t("due", { date }),
    days: (n: number) => t("days", { n }),
    hiredGhost: t("hiredGhost"),
  }), [t, tm, pw]);
}
