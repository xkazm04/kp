"use client";

/*
 * The reading pane (the winner's drawPane): a person, the list of the question in force, the
 * funnel, the interviews ahead, the held letters, the mail. It opens beside the range and the range
 * makes room for it; it never covers the person it is about.
 */
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { stateOf, type Person } from "../model/model.ts";
import type { OneFormat } from "../model/format.ts";
import { Mark } from "../frame/Mark";
import { K_BTN_AFFIRM, K_BTN_SECONDARY_SM } from "../frame/recipes";
import { AnalysisBlock, ContactBlock, FunnelBlock, Lifeline, LetterBlock, MailMark, PopTag, RecordBlock, scoreText, tone } from "../frame/PersonParts";
import type { PeopleWords } from "../frame/words";
import type { Panorama } from "./engine.ts";
import { arm, back, closePane, openRow, sortBy, takeFresh } from "./moves.ts";

const MAIL_ORDER: Record<string, number> = { failed: 0, bounced: 1, queued: 2, sent: 3 };

export function Pane({ k, fmt, pw, paneRef }: { k: Panorama; fmt: OneFormat; pw: PeopleWords; paneRef: RefObject<HTMLElement | null> }) {
  const t = useTranslations("one.lens.range.pane");
  const tf = useTranslations("one.lens.frame");
  const tp = useTranslations("one.lens.people");
  const S = k.S, m = k.m, p = S.pane;
  const scroll = useRef(0);
  /* a fresh pane starts at its top; a re-read keeps the reader's place */
  useLayoutEffect(() => {
    const el = paneRef.current; if (!el) return;
    el.scrollTop = takeFresh(k) ? 0 : scroll.current;
  });
  if (!p) return null;
  const alive = (e: Person | undefined): e is Person => e != null && !e.rejected;
  const close = () => { if (p.kind === "person" && S.paneBack) back(k); else closePane(k); };
  const hd = (title: ReactNode, sub?: ReactNode) => (
    <header>
      <div>
        <h2 id="one-pane-title" tabIndex={-1} data-role="pano-pane-title">{title}</h2>
        {sub ? <p className="line quiet">{sub}</p> : null}
      </div>
      <button type="button" className={K_BTN_SECONDARY_SM} data-role="pano-pane-close" onClick={close}>{tf("close")}</button>
    </header>
  );
  const row = (e: Person, mark: ReactNode, right: ReactNode, meta: ReactNode) => (
    <li key={e.id + String(right)}>
      <button type="button" aria-current={S.focus === e.id ? "true" : undefined} data-role="pano-row" data-person={e.id} onClick={() => openRow(k, e.id)}>
        {mark}
        <b>{e.name}{m.demoCount > 0 ? (e.demo ? <> <span className="syn">{tp("pop.demo")}</span></> : <> <span className="syn"><b>{tp("pop.real")}</b></span></>) : null}</b>
        <span className="r">{right}</span>
        <span className="m">{meta}</span>
      </button>
    </li>
  );
  /** Rows under day or state headings: one <ul> per group, a heading before each. */
  const grouped = <X,>(xs: X[], group: (x: X) => string, title: (g: string) => ReactNode, each: (x: X) => ReactNode) => {
    const out: ReactNode[] = []; let cur: string | null = null, items: ReactNode[] = [];
    const flush = () => { if (cur != null) out.push(<h3 key={"h" + cur}>{title(cur)}<span>{xs.filter((x) => group(x) === cur).length}</span></h3>, <ul className="rows" key={"u" + cur}>{items}</ul>); };
    xs.forEach((x) => { const g = group(x); if (g !== cur) { flush(); cur = g; items = []; } items.push(each(x)); });
    flush();
    return out;
  };

  let body: ReactNode;
  if (p.kind === "person") {
    const e = m.get(p.id ?? "");
    if (!e) return null;
    const releasable = e.letter && e.held && !/released/.test(e.held.state);
    body = (
      <>
        {hd(e.name, <>{e.job}{m.demoCount > 0 ? " · " : null}<PopTag e={e} m={m} /></>)}
        <div className="big">
          <div><b className={tone(e.score)}>{scoreText(e.score)}</b><span>{t("scoreOf")}</span></div>
          <div><b>{e.rejected ? t("rejected") : m.label(e.stage)}</b><span>{t("stage")}</span></div>
        </div>
        <p className="line"><Mark k={stateOf(e)} /> {e.first} {pw.clock(e)}.</p>
        <Lifeline e={e} m={m} fmt={fmt} pw={pw} />
        <h3>{t("analysis")}</h3><AnalysisBlock e={e} a={m.analysisOf(e.id)} fmt={fmt} />
        <h3>{t("letter")}</h3><LetterBlock e={e} pw={pw} />
        {releasable ? <p className="line"><button type="button" className={K_BTN_AFFIRM} data-role="one-act" data-act="approve" onClick={() => arm(k, "approve", [e.id])}>{t("release")}</button></p> : null}
        <h3>{t("contact")}</h3><ContactBlock e={e} m={m} pw={pw} />
        <h3>{t("record")}</h3><RecordBlock e={e} events={m.timelineOf(e.id)} fmt={fmt} />
      </>
    );
  } else if (p.kind === "funnel") {
    body = <>{hd(t("funnel", { days: m.analytics?.windowDays ?? 30 }))}<FunnelBlock m={m} /></>;
  } else if (p.kind === "interviews") {
    const xs = m.reads.interviews().filter((i) => alive(m.get(i.entryId)));
    body = (
      <>
        {hd(t("interviews"), m.calendarConnected ? t("interviewsSubChecked") : t("interviewsSub"))}
        {grouped(xs, (i) => fmt.fmtDate(Date.parse(i.slotAt ?? "")), (g) => g, (i) => {
          const e = m.get(i.entryId)!;
          return row(e, <Mark k={stateOf(e)} />, fmt.fmtTime(Date.parse(i.slotAt ?? "")), t("interviewRow", { job: e.job, stage: m.label(e.stage), score: scoreText(e.score) }));
        })}
      </>
    );
  } else if (p.kind === "letters") {
    const xs = m.heldLetters().sort((a, b) => Number(!!m.get(b.entryId)?.letter) - Number(!!m.get(a.entryId)?.letter) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const withText = xs.filter((l) => m.get(l.entryId)?.letter).length;
    body = (
      <>
        {hd(t("letters"), t("lettersSub", { n: withText }))}
        <ul className="rows">
          {xs.map((l) => { const e = m.get(l.entryId)!; return row(e, <Mark k="letter" />, e.letter ? <b>{tp("rows.ready")}</b> : pw.letterState(l.state), l.subject + " · " + pw.ago(l.createdAt)); })}
        </ul>
      </>
    );
  } else if (p.kind === "outbox") {
    const xs = m.reads.outbox().filter((x) => m.get(x.ref)).sort((a, b) => MAIL_ORDER[pw.mailState(a)] - MAIL_ORDER[pw.mailState(b)] || Date.parse(b.createdAt) - Date.parse(a.createdAt));
    body = (
      <>
        {hd(t("outbox"), m.relayOn ? t("outboxSubRelay") : t("outboxSub"))}
        {grouped(xs, (x) => pw.mailState(x), (g) => tp(`mailGroup.${g as "sent" | "queued" | "failed" | "bounced"}`), (x) => row(m.get(x.ref)!, <MailMark m={x} pw={pw} />, pw.ago(x.createdAt), x.subject))}
      </>
    );
  } else {
    const xs = (S.ask?.order ?? []).map((id) => m.get(id)).filter(alive);
    if (S.sort === "score") xs.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    const about = S.ask?.about;
    const title = about?.kind === "role" ? about.role : about?.kind === "match" ? "“" + about.q + "”" : t("people");
    const sortBtn = (v: "wait" | "score", label: string) => (
      <button type="button" aria-pressed={S.sort === v} data-role="pano-sort" onClick={() => sortBy(k, v)}>{label}</button>
    );
    body = (
      <>
        {hd(title, t("listSub", { n: xs.length }))}
        <div className="k-seg sorts" role="group" aria-label={t("sortBy")}>{sortBtn("wait", t("byClock"))}{sortBtn("score", t("byScore"))}</div>
        <ul className="rows">
          {xs.map((e) => row(e, <Mark k={stateOf(e)} />, <>{m.label(e.stage)} · <b className={tone(e.score)}>{scoreText(e.score)}</b></>, pw.clock(e) + " · " + e.job))}
        </ul>
      </>
    );
  }
  return (
    <aside className="pane" aria-labelledby="one-pane-title" ref={paneRef} data-role="pano-pane" onScroll={(ev) => { scroll.current = ev.currentTarget.scrollTop; }}>
      {body}
    </aside>
  );
}
