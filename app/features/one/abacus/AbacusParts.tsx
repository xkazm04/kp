"use client";

/*
 * The words around the frame (the winner's headline, fillDom, legend, keys list, live line). The
 * gate and wire buttons are drawn here and moved by the engine every frame (they carry no style of
 * React's): their edges ease with the beads.
 */
import { useRef, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { askCount, askMore } from "../model/asks.ts";
import { stateOf, type Person } from "../model/model.ts";
import { useEdges } from "../frame/useEdges.ts";
import { Mark, type MarkKind } from "../frame/Mark";
import { GATE_BTN, LINK_IN_TEXT, ROLE_BTN } from "../frame/recipes";
import { scoreText } from "../frame/PersonParts";
import type { PeopleWords } from "../frame/words";
import type { Abacus } from "./engine.ts";
import { ask, openCol, openRow, toLevel } from "./moves.ts";
import { count } from "./rows.ts";
import type { AbaAskKey } from "./types.ts";

type ChipId = Exclude<AbaAskKey, "people">;
const CHIPS: [ChipId, MarkKind | null][] = [["needs", "wait"], ["late", "late"], ["arrivals", "fresh"], ["interviews", "cal"], ["letters", "letter"], ["outbox", "ring"], ["funnel", "funnel"], ["real", null]];

export function Asks({ k }: { k: Abacus }) {
  const strip = useRef<HTMLElement>(null); useEdges(strip);
  const t = useTranslations("one.lens.abacus.asks");
  const m = k.m, on = k.S.ask?.key;
  return (
    <nav ref={strip} className="asks" aria-label={t("label")} data-role="one-asks">
      {CHIPS.map(([id, mk]) => {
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

/** The headline and the line under it, for the question in force. */
export function Say({ k, sayRef }: { k: Abacus; sayRef: RefObject<HTMLDivElement | null> }) {
  const t = useTranslations("one.lens.abacus.head");
  const S = k.S, m = k.m, a = S.ask, n = a?.order.length ?? 0, top = k.ROWS[0];
  const b = (c: ReactNode) => <b data-role="abacus-headline-count">{c}</b>;
  const go = top ? t.rich("go", { top: (c) => <button type="button" className={LINK_IN_TEXT} data-role="abacus-top" onClick={() => openRow(k, top.job)}>{c}</button> }) : null;
  let head: ReactNode = null, sub: ReactNode = null;
  const key = a?.key ?? "needs";
  if (key === "needs") {
    if (n) { head = t.rich("needsHead", { n, b }); sub = S.row != null ? <button type="button" className={LINK_IN_TEXT} onClick={() => toLevel(k, 0)}>{t("backToAll", { n: k.ROWS.length })}</button> : go; }
    else { head = t("clearHead"); sub = t("clearSub", { n: m.entries.filter((e) => stateOf(e) === "late").length }); }
  } else if (key === "late") { head = t.rich("lateHead", { n, b }); sub = go; }
  else if (key === "arrivals") { head = t.rich("arrivalsHead", { n, b }); sub = t("arrivalsSub", { stage: m.label(m.STAGES[0]) }); }
  else if (key === "interviews") { head = t.rich("interviewsHead", { n: askCount(m, "interviews") || 0, b }); sub = t("interviewsSub"); }
  else if (key === "letters") { head = t.rich("lettersHead", { n, b }); sub = t("lettersSub"); }
  else if (key === "outbox") { const x = m.mailTally(); head = t.rich("outboxHead", { n: x.failed + x.bounced, b }); sub = t("outboxSub", { sent: x.sent, queued: x.queued }); }
  else if (key === "funnel") {
    const F = m.analytics?.funnel;
    if (F && F.length) { head = t("funnelHead", { n: F[0].reached, hired: F[F.length - 1].reached }); sub = t("funnelSub", { days: m.analytics?.windowDays ?? 30 }); } else head = t("funnelMissing");
  } else if (key === "real") { head = t.rich("realHead", { n, b }); sub = t("realSub", { demo: m.entries.length - n }); }
  else {
    const ab = a?.about;
    head = ab?.kind === "match" ? t.rich("matchHead", { n, q: ab.q, b }) : t.rich("nameHead", { n, b });
    sub = n ? go : t("otherSub");
  }
  const box = k.boxes, style: CSSProperties = { width: box.sayW, height: box.sayH };
  return (
    <div className="say" ref={sayRef} style={style}>
      <h1 aria-live="polite" data-role="abacus-headline">{head}</h1>
      <p data-role="abacus-sub">{sub}</p>
    </div>
  );
}

/** The five gates across the wires: their names, and what presses against each. */
export function Gates({ k }: { k: Abacus }) {
  const t = useTranslations("one.lens.abacus.gate");
  const S = k.S, m = k.m, ST = m.STAGES, fun = S.ask?.key === "funnel", F = m.analytics?.funnel ?? [];
  const n = (mk: MarkKind, v: number, w: string) => (v ? <i><Mark k={mk} /><span className="sr">{w} </span>{v}</i> : null);
  return (
    <div className="gates">
      {ST.map((s, c) => {
        const all = m.entries.filter((e) => e.stage === s), f = F[c], lim = m.CAD[s];
        const line = fun ? (f ? (c ? t("reached", { n: f.reached, pct: f.pct ?? "—" }) : t("entered", { n: f.reached })) : null)
          : c === ST.length - 1 ? n("hired", all.length, t("hired"))
          : <>{n("wait", count(all, (e) => e.waiting), t("wait"))}{n("late", count(all, (e) => stateOf(e) === "late"), t("late"))}{n("clock", count(all, (e) => stateOf(e) === "clock"), t("clock"))}</>;
        return (
          <button
            type="button" key={s} className={GATE_BTN} data-gate={c} data-role="abacus-gate" aria-pressed={S.col === c}
            aria-label={t("aria", { stage: m.label(s), limit: lim != null ? String(lim) : "none", n: all.length, open: S.col === c ? "yes" : "no" })}
            onClick={() => openCol(k, S.col === c ? null : c)}
          >
            <b data-role="abacus-gate-name">{m.label(s)}</b><span>{line}</span>
          </button>
        );
      })}
    </div>
  );
}

const shortJob = (j: string) => j.replace(/^Junior /, "Jr ").replace(/^Senior /, "Sr ");

/** A name at the left end of every wire. */
export function Wires({ k }: { k: Abacus }) {
  const t = useTranslations("one.lens.abacus");
  const S = k.S, tab = S.near ?? k.ROWS[0]?.job;
  return (
    <div className="roles" role="group" aria-label={t("roles")}>
      {k.ROWS.map((r) => (
        <button
          type="button" key={r.job} className={ROLE_BTN} data-wire={r.job} data-role="abacus-role" tabIndex={r.job === tab ? 0 : -1}
          aria-label={t("role", { job: r.job, n: r.all.length, wait: r.wait, late: r.late })} onClick={() => openRow(k, r.job)}
        >
          <span data-role="abacus-role-name">{shortJob(r.job)}</span><b className={r.n ? undefined : "z"} data-role="abacus-role-count">{r.n}</b>
        </button>
      ))}
    </div>
  );
}

export function Legend({ k }: { k: Abacus }) {
  const t = useTranslations("one.lens.abacus.legend");
  const m = k.m, box = k.boxes, real = m.entries.length - m.entries.filter((e) => e.demo).length;
  return (
    <p className={"legend" + (box.legendShort ? " is-short" : "")} style={{ width: box.legendW }} data-role="abacus-legend">
      <span><i className="lg lg--clock" />{t("clock")}</span>
      <span><i className="lg lg--late" />{t("late")}</span>
      <span><i className="lg lg--wait" />{t("wait")}</span>
      <span><i className="lg lg--book" />{t("book")}</span>
      <span><i className="lg lg--hired" />{t("hired")}</span>
      {m.demoCount > 0 ? <span><i className="lg lg--real" />{t("real")}</span> : null}
      {m.demoCount > 0 ? <em>{t("realMore", { real, demo: m.entries.length - real })}</em> : null}
    </p>
  );
}

export function KeysCard({ k, home }: { k: Abacus; home: boolean }) {
  const t = useTranslations("one.lens.abacus.keys");
  const kb = (s: string) => <kbd className="kp-kbd">{s}</kbd>;
  return (
    <ul className="k-keys keys" id="one-keys" hidden={!k.keysOpen}>
      <li>{kb("←")}{kb("→")} {t("along")}</li>
      <li>{kb("↑")}{kb("↓")} {t("wire")}</li>
      <li>{kb("Enter")} {t("open")}</li>
      <li>{kb("Esc")} {t("back")}</li>
      <li>{kb("PgDn")}{kb("PgUp")} {t("walk")}</li>
      <li>{kb("Space")} {t("pick")}</li>
      <li>{kb("/")} {t("find")}</li>
      <li>{kb("1")}{kb("2")} {t("lens")}</li>
      <li>{t("drag")}</li>
      {home ? <li>{kb("Ctrl")}/{kb("⌘")}+{kb("K")} {t("home")}</li> : null}
    </ul>
  );
}

/** What a screen reader hears of the person in hand (the winner's speak()). */
export function Live({ k, pw }: { k: Abacus; pw: PeopleWords }) {
  const t = useTranslations("one.lens.abacus");
  const tc = useTranslations("one.lens.abacus.card");
  const tp = useTranslations("one.lens.people.pop");
  const S = k.S, m = k.m, e: Person | undefined = S.focus ? m.get(S.focus) : undefined;
  const score = e ? (e.score == null ? tc("scoreNone") : tc("score", { n: scoreText(e.score) })) : "";
  const text = e
    ? (m.demoCount > 0 ? t("liveDemo", { name: e.name, score, stage: m.label(e.stage), clock: pw.clock(e), pop: e.demo ? tp("demo") : tp("real"), job: e.job }) : t("live", { name: e.name, score, stage: m.label(e.stage), clock: pw.clock(e), job: e.job }))
    : S.near ?? "";
  return <p className="sr" id="one-live" role="status" aria-live="polite">{text}</p>;
}
