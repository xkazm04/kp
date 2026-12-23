"use client";

/*
 * The tape at the right of the frame (the winner's drawTape): the interviews ahead, the held
 * letters, the mail, the funnel. The frame makes room for it; a row opens its person or wire.
 */
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { stateOf, type Person } from "../model/model.ts";
import type { OneFormat } from "../model/format.ts";
import { Mark } from "../frame/Mark";
import { K_BTN_SECONDARY_SM } from "../frame/recipes";
import { FunnelBlock, MailMark } from "../frame/PersonParts";
import type { PeopleWords } from "../frame/words";
import type { Abacus } from "./engine.ts";
import { ask, tapeRow } from "./moves.ts";

const MAIL: ("failed" | "bounced" | "queued" | "sent")[] = ["failed", "bounced", "queued", "sent"];

export function Tape({ k, fmt, pw }: { k: Abacus; fmt: OneFormat; pw: PeopleWords }) {
  const t = useTranslations("one.lens.abacus.tape");
  const tf = useTranslations("one.lens.frame");
  const tp = useTranslations("one.lens.people");
  const S = k.S, m = k.m, kind = S.tape, w = k.boxes.tapeW;
  if (!kind || !w) return null;
  const alive = (e: Person | undefined): e is Person => e != null && !e.rejected;
  const hd = (title: ReactNode, sub?: ReactNode) => (
    <>
      <header>
        <div><h2 id="one-tape-title">{title}</h2></div>
        <button type="button" className={K_BTN_SECONDARY_SM} data-role="abacus-tape-close" onClick={() => ask(k, "needs")}>{tf("close")}</button>
      </header>
      {sub ? <p className="quiet">{sub}</p> : null}
    </>
  );
  const row = (e: Person, mark: ReactNode, right: ReactNode, meta: ReactNode, key: string) => (
    <li key={key}>
      <button type="button" aria-current={S.focus === e.id ? "true" : undefined} data-role="abacus-tape-row" onClick={() => tapeRow(k, e.id)}>
        {mark}
        <b>{e.name}{m.demoCount > 0 ? <> <span className="syn">{e.demo ? tp("pop.demo") : <b>{tp("pop.real")}</b>}</span></> : null}</b>
        <span className="r">{right}</span>
        <span className="m">{meta}</span>
      </button>
    </li>
  );
  /** Rows under headings: one <ul> per group, a heading with its count before each. */
  const sections = <X,>(groups: [string, X[]][], each: (x: X, i: number) => ReactNode) =>
    groups.filter(([, xs]) => xs.length).flatMap(([g, xs]) => [
      <h3 key={"h" + g}>{g}<span>{xs.length}</span></h3>,
      <ul className="rows" key={"u" + g}>{xs.map(each)}</ul>,
    ]);
  let body: ReactNode = null;
  if (kind === "funnel") body = <>{hd(t("funnel", { days: m.analytics?.windowDays ?? 30 }))}<div className="rd"><FunnelBlock m={m} /></div></>;
  else if (kind === "interviews") {
    const xs = m.reads.interviews().filter((i) => alive(m.get(i.entryId))), day = (iso: string | null) => fmt.fmtDate(Date.parse(iso ?? ""));
    const groups: [string, typeof xs][] = [];
    xs.forEach((i) => { const d = day(i.slotAt), g = groups.find(([x]) => x === d); if (g) g[1].push(i); else groups.push([d, [i]]); });
    body = <>{hd(t("interviews"), m.calendarConnected ? t("interviewsSubChecked") : t("interviewsSub"))}{sections(groups, (i, j) => { const e = m.get(i.entryId)!; return row(e, <Mark k={stateOf(e)} />, fmt.fmtTime(Date.parse(i.slotAt ?? "")), e.job, i.entryId + j); })}</>;
  } else if (kind === "letters") {
    const xs = m.heldLetters(), A = xs.filter((l) => m.get(l.entryId)?.letter), B = xs.filter((l) => !m.get(l.entryId)?.letter);
    body = <>{hd(t("letters"), t("lettersSub", { n: A.length }))}{sections([[t("ready"), A], [t("listed"), B]], (l, j) => row(m.get(l.entryId)!, <Mark k="letter" />, pw.letterState(l.state), l.subject, l.entryId + j))}</>;
  } else {
    const xs = m.reads.outbox().filter((x) => m.get(x.ref));
    body = <>{hd(t("outbox"), m.relayOn ? t("outboxSubRelay") : t("outboxSub"))}{sections(MAIL.map((s) => [tp(`mailGroup.${s}`), xs.filter((x) => pw.mailState(x) === s)]), (x, j) => row(m.get(x.ref)!, <MailMark m={x} pw={pw} />, pw.ago(x.createdAt), x.subject, x.ref + j))}</>;
  }
  return (
    <aside className="tape" aria-labelledby="one-tape-title" key={kind} data-role="abacus-tape" style={{ width: w - 12 }}>
      {body}
    </aside>
  );
}
