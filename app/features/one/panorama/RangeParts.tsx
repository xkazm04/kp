"use client";

/*
 * The words around the range (the winner's #say, #sun, #key, #masses, #keys and #asks), each
 * rendered from the engine's state when the engine says it changed. None of them renders while
 * the range is panned, zoomed or the sun is dragged.
 */
import { useRef, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { askCount, askMore, askPeople, type AskId } from "../model/asks.ts";
import { DAY, stateOf } from "../model/model.ts";
import { useEdges } from "../frame/useEdges.ts";
import { Mark, type MarkKind } from "../frame/Mark";
import { K_BTN_LINK, MASS_BTN } from "../frame/recipes";
import { richTags } from "../frame/Rich";
import type { PeopleWords } from "../frame/words";
import type { Panorama } from "./engine.ts";
import { ask, closePane, focus, goStage, readList, setDay } from "./moves.ts";

/** The chips, in the winner's order; null is a rule between groups. */
const CHIPS: (readonly [AskId, MarkKind | ""] | null)[] = [
  ["needs", "wait"], ["late", "late"], ["clock", "clock"], ["hired", "hired"], null,
  ["arrivals", "fresh"], ["interviews", "cal"], ["letters", "letter"], ["outbox", "ring"], ["funnel", "funnel"], null,
  ["real", ""],
];

export function Say({ k, pw, sayRef }: { k: Panorama; pw: PeopleWords; sayRef: RefObject<HTMLDivElement | null> }) {
  const t = useTranslations("one.lens.range");
  const S = k.S, m = k.m, LAY = k.LAY;
  const lv = LAY ? k.level() : 0, person = S.pane?.kind === "person" ? m.get(S.pane.id) : undefined;
  const mass = LAY ? k.massAt(k.camGoal().c) : null;
  const crumb = (label: string, act: (() => void) | null, cur: boolean, key: string) => (
    <li key={key}>{cur ? <span aria-current="page">{label}</span> : <button type="button" onClick={act ?? undefined}>{label}</button>}</li>
  );
  const toAll = () => { if (S.pane) { closePane(k, true); k.fly(k.fitCam()); } else k.fly(k.fitCam()); k.emit(); };
  const toStage = () => { closePane(k, true); if (mass) goStage(k, mass.stage); };
  const [head, sub] = headline(k, pw, t);
  return (
    <div className="say" ref={sayRef}>
      <nav className="k-crumbs" aria-label={t("crumbs.label")}>
        <ol data-role="one-crumbs">
          {crumb(t("crumbs.all", { n: m.entries.filter((e) => !e.rejected).length }), toAll, lv === 0 && !person, "all")}
          {lv > 0 && mass ? crumb(m.label(mass.stage), toStage, lv === 1 && !person, "stage") : null}
          {lv > 1 ? crumb(t("crumbs.names"), () => closePane(k), !person, "names") : null}
          {person ? crumb(person.name, null, true, "person") : null}
        </ol>
      </nav>
      <h1 data-role="one-headline" tabIndex={-1} aria-live="polite">{head}</h1>
      <p data-role="one-sub">{sub}</p>
    </div>
  );
}

type T = ReturnType<typeof useTranslations<"one.lens.range">>;

/** The headline and the line under it, for the question in force (the winner's headline()). */
function headline(k: Panorama, pw: PeopleWords, t: T) {
  const S = k.S, m = k.m, live = m.entries, a = S.ask;
  const o = a ? a.order : [], n = o.length, top = n ? m.get(o[0]) : undefined, key = a?.key;
  const tags = richTags({
    go: () => top && focus(k, top.id, { close: 30 }),
    list: () => readList(k),
    listLabel: t("head.list"), roleGo: "one-sub-link", roleList: "one-sub-link", roleCount: "one-headline-count",
  });
  if (S.t > 0.02) {
    const late = k.P.filter((p) => !p.e.rejected && p.e.limit != null && !p.e.waiting && p.e.raw + S.t >= p.e.limit).length;
    const was = k.P.filter((p) => !p.e.rejected && stateOf(p.e) === "late").length;
    return [t.rich("head.dayHead", { n: late, date: k.fmt.fmtDate(m.NOW + S.t * DAY), ...tags }), t.rich("head.daySub", { n: late - was, ...tags })];
  }
  if (key === "needs") {
    if (!n || !top) return [t("head.clearHead"), t("head.clearSub", { n: askPeople(m, "late")?.length ?? 0 })];
    const d = live.filter((e) => e.gate !== "calendar" && e.waiting).length, b = live.filter((e) => e.gate === "calendar").length;
    return [t.rich("head.needsHead", { n, ...tags }), t.rich("head.needsSub", { d, book: b, name: top.name, wait: pw.d1(top.raw), ...tags })];
  }
  if (!n && key !== "funnel") return [t("head.noneHead"), t("head.noneSub", { n: live.length })];
  if (key === "funnel") return m.analytics ? [t("head.funnelHead"), t("head.funnelSub", { days: m.analytics.windowDays })] : [t("head.funnelHead"), t("head.funnelMissing")];
  if (!top) return [t("head.noneHead"), t("head.noneSub", { n: live.length })];
  if (key === "late") return [t.rich("head.lateHead", { n, ...tags }), t.rich("head.lateSub", { name: top.name, over: pw.d1(top.raw - (top.limit ?? 0)), stage: m.label(top.stage), ...tags })];
  if (key === "clock") {
    const left = (top.limit ?? 0) - top.raw;
    return [t.rich("head.clockHead", { n, ...tags }), left < 1 ? t.rich("head.clockSubToday", { name: top.name, ...tags }) : t.rich("head.clockSub", { name: top.name, d: pw.d1(left), ...tags })];
  }
  if (key === "hired") return [t.rich("head.hiredHead", { n, ...tags }), t.rich("head.hiredSub", tags)];
  if (key === "arrivals") return [t.rich("head.arrivalsHead", { n, ...tags }), t.rich("head.arrivalsSub", { stage: m.label(m.STAGES[0]), ...tags })];
  if (key === "interviews") {
    const all = m.reads.interviews(), today = all.filter((i) => m.NOW && k.fmt.dayKey(Date.parse(i.slotAt ?? "")) === k.fmt.dayKey(m.NOW)).length;
    const demo = all.filter((i) => i.demo).length;
    return [t.rich("head.interviewsHead", { n: all.length, ...tags }), demo ? t("head.interviewsSubDemo", { n: today, demo }) : t("head.interviewsSub", { n: today })];
  }
  if (key === "letters") return [t.rich("head.lettersHead", { n: m.heldLetters().length, ...tags }), t("head.lettersSub")];
  if (key === "outbox") { const x = m.mailTally(); return [t.rich("head.outboxHead", { n: x.failed + x.bounced, ...tags }), t("head.outboxSub", x)]; }
  if (key === "real") return [t.rich("head.realHead", { n, ...tags }), t.rich("head.realSub", { demo: m.demoCount, ...tags })];
  const about = a?.about;
  const h = about?.kind === "role" ? t.rich("head.roleHead", { n, role: about.role, ...tags }) : about?.kind === "match" ? t.rich("head.matchHead", { n, q: about.q, ...tags }) : t.rich("head.nameHead", { n, ...tags });
  return [h, t.rich("head.otherSub", { name: top.name, clock: pw.clock(top), ...tags })];
}

export function Sun({ k, sunRef }: { k: Panorama; sunRef: RefObject<HTMLDivElement | null> }) {
  const t = useTranslations("one.lens.range.sun");
  const S = k.S, f = k.fmt, r = Math.round(S.t);
  const label = S.t < 0.03 ? t("now", { date: f.fmtDate(k.m.NOW), time: f.fmtTime(k.m.NOW) }) : r ? t("later", { date: f.fmtDate(k.m.NOW + S.t * DAY), n: r }) : t("today", { date: f.fmtDate(k.m.NOW + S.t * DAY) });
  return (
    <div className="sun" ref={sunRef} data-role="pano-sun">
      <div className="sun__row">
        <label htmlFor="one-day" data-role="pano-sun-label">{label}</label>
        <button type="button" className={K_BTN_LINK} hidden={S.t < 0.03} onClick={() => { setDay(k, 0); document.getElementById("one-day")?.focus(); }}>{t("back")}</button>
      </div>
      <input
        type="range" id="one-day" min="0" max="14" step="0.05" value={S.t} aria-describedby="one-sun-hint" aria-valuetext={label}
        onChange={(ev) => setDay(k, +ev.target.value)}
        onKeyDown={(ev) => { const s = ({ ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 } as Record<string, number>)[ev.key]; if (s) { ev.preventDefault(); setDay(k, Math.max(0, Math.min(14, Math.round(S.t) + s))); } }}
      />
      <p className="sun__hint" id="one-sun-hint" data-role="pano-sun-hint">{t("hint")}</p>
    </div>
  );
}

export function Key({ k, keyRef }: { k: Panorama; keyRef: RefObject<HTMLUListElement | null> }) {
  const t = useTranslations("one.lens.range.key");
  const m = k.m;
  return (
    <ul className="key" ref={keyRef}>
      <li data-role="pano-key-item"><i className="key__up" aria-hidden="true" />{t("up")}</li>
      {m.demoCount > 0 ? <li data-role="pano-key-item"><i className="key__real" aria-hidden="true" />{t("real", { real: m.total - m.demoCount, demo: m.demoCount })}</li> : null}
      <li data-role="pano-key-item"><i className="key__mist" aria-hidden="true" />{t("mist")}</li>
    </ul>
  );
}

export function Masses({ k, rootRef }: { k: Panorama; rootRef: RefObject<HTMLDivElement | null> }) {
  const t = useTranslations("one.lens.range.mass");
  const LAY = k.LAY;
  const n = (mk: MarkKind, v: number, w: string) => (v ? <i><Mark k={mk} /><span className="sr">{w} </span>{v}</i> : null);
  return (
    <div className="masses" ref={rootRef}>
      {(LAY?.mass ?? []).map((ms) => (
        <button type="button" className={MASS_BTN} data-stage={ms.stage} key={ms.stage} data-role="pano-mass" onClick={() => goStage(k, ms.stage)}>
          <b data-role="pano-mass-name">{k.m.label(ms.stage)}</b>
          <span>
            {k.m.CAD[ms.stage] == null
              ? <>{n("hired", ms.nHired, t("hired"))}{t("noClock")}</>
              : <>{n("wait", ms.nWait, t("wait"))}{n("late", ms.nLate, t("late"))}{n("clock", ms.nClock, t("clock"))}</>}
          </span>
        </button>
      ))}
    </div>
  );
}

export function KeysCard({ k, keysRef, home }: { k: Panorama; home: boolean; keysRef: RefObject<HTMLUListElement | null> }) {
  const t = useTranslations("one.lens.range.keys");
  const kb = (s: string) => <kbd className="kp-kbd">{s}</kbd>;
  return (
    <ul className="k-keys keys" id="one-keys" hidden={!k.keysOpen} ref={keysRef}>
      <li>{kb("←")}{kb("→")} {t("neighbours")}</li>
      <li>{kb("↑")}{kb("↓")} {t("walk")}</li>
      <li>{kb("Shift")}+{kb("←")}{kb("→")} {t("slope")}</li>
      <li>{kb("+")}{kb("−")} {t("zoom")}</li>
      <li>{kb("0")} {t("whole")}</li>
      <li>{kb("Enter")} {t("closer")}</li>
      <li>{kb("Esc")} {t("back")}</li>
      <li>{kb("/")} {t("find")}</li>
      <li>{kb("1")}{kb("2")} {t("lens")}</li>
      {home ? <li>{kb("Ctrl")}/{kb("⌘")}+{kb("K")} {t("home")}</li> : null}
    </ul>
  );
}

export function Asks({ k }: { k: Panorama }) {
  const strip = useRef<HTMLElement>(null); useEdges(strip);
  const t = useTranslations("one.lens.range.asks");
  const m = k.m, on = k.S.ask?.key;
  return (
    <nav ref={strip} className="asks" aria-label={t("label")} data-role="one-asks">
      {CHIPS.map((c, i) => {
        if (!c) return <hr aria-hidden="true" key={"hr" + i} />;
        const [id, mk] = c;
        if (id === "real" && m.demoCount === 0) return null;
        const n = askCount(m, id);
        return (
          <button type="button" key={id} data-ask={id} className={id} aria-pressed={on === id} data-role="one-ask-chip" onClick={() => ask(k, id)}>
            {mk ? <Mark k={mk} /> : <i />}{t(id)}{n === "" ? null : <> <span>{n}{askMore(m, id) ? "+" : ""}</span></>}
          </button>
        );
      })}
    </nav>
  );
}
