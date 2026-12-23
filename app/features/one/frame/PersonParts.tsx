"use client";

/*
 * The reading blocks both lenses open on a person (the winner's parts.js): the stage path, the
 * lifeline, the CV analysis, the held letter, interviews and mail, the record, the funnel, and the
 * words of an act before and after it happens. Absence is always said in words, and "nothing
 * happened" never reads like "never recorded".
 */
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import type { ActDone } from "../acts/truth.ts";
import type { OneFormat } from "../model/format.ts";
import { DAY, scoreTone, type OneModel, type Person, type Plan } from "../model/model.ts";
import type { SnapshotAnalysis, SnapshotEvent, SnapshotMessage } from "../model/snapshot.ts";
import { Mark } from "./Mark";
import type { PeopleWords } from "./words";

const b = (c: ReactNode) => <b>{c}</b>;
export const tone = (s: number | null) => "tone-" + scoreTone(s);
/** How an absent figure is drawn: a dash, and its reason beside it in words where there is one. */
export const ABSENT = "—";
export const scoreText = (s: number | null) => (s == null ? ABSENT : String(s));

export function PopTag({ e, m, role }: { e: Person; m: OneModel; role?: string }) {
  const t = useTranslations("one.lens.people.pop");
  if (m.demoCount === 0) return null;
  return e.demo
    ? <span className="pop pop--syn" data-role={role}>{t("demo")}</span>
    : <span className="pop pop--real" data-role={role}><i aria-hidden="true" />{t("real")}</span>;
}

export function StagePath({ e, m, to }: { e: Person; m: OneModel; to?: string | null }) {
  const t = useTranslations("one.lens.people");
  const at = m.STAGES.indexOf(e.stage), tt = to ? m.STAGES.indexOf(to) : -1;
  return (
    <ol className="path" aria-label={t("path", { stage: m.label(e.stage) })}>
      {m.STAGES.map((s, i) => (
        <li key={s} className={i < at ? "is-done" : i === at ? "is-at" : i === tt ? "is-to" : ""} aria-current={i === at ? "step" : undefined} data-role="one-path-step">
          <i /><span>{m.label(s)}</span>
        </li>
      ))}
    </ol>
  );
}

/** arrived → entered the stage → limit → now, to scale, every point also written. */
export function Lifeline({ e, m, fmt, pw }: { e: Person; m: OneModel; fmt: OneFormat; pw: PeopleWords }) {
  const t = useTranslations("one.lens.people.life");
  const c = Date.parse(e.created), s = Date.parse(e.changed), now = m.NOW;
  const lim = e.limit != null ? s + e.limit * DAY : null;
  const a = Math.min(c, s, now), z = Math.max(now, lim ?? now);
  const X = (v: number) => (z === a ? 50 : ((v - a) / (z - a)) * 100);
  const late = lim != null && lim < now;
  const seg = (x: number, y: number, cls: string) => <i className={"life__seg " + cls} style={{ left: X(x).toFixed(2) + "%", width: Math.max(0, X(y) - X(x)).toFixed(2) + "%" }} />;
  return (
    <>
      <div className="life" aria-hidden="true">
        {seg(c, s, "is-before")}
        {seg(s, late && lim != null ? lim : now, "is-in")}
        {late && lim != null ? seg(lim, now, "is-late") : lim != null ? seg(now, lim, "is-left") : null}
        <b className="life__now" style={{ left: X(now).toFixed(2) + "%" }} />
      </div>
      <dl className="facts">
        <div><dt>{t("arrived")}</dt><dd>{fmt.fmtDate(c)}</dd></div>
        <div><dt>{t("inSince", { stage: m.label(e.stage) })}</dt><dd>{t("since", { date: fmt.fmtDate(s), d: pw.d1(e.raw) })}</dd></div>
        <div><dt>{t("limit")}</dt><dd>{lim == null ? t("noLimit", { stage: m.label(e.stage) }) : t(late ? "crossed" : "falls", { n: e.limit ?? 0, date: fmt.fmtDate(lim) })}</dd></div>
      </dl>
    </>
  );
}

export function MailMark({ m, pw }: { m: SnapshotMessage; pw: PeopleWords }) {
  const st = pw.mailState(m);
  return <Mark k={m.bounced ? "bounce" : st === "failed" ? "fail" : st === "queued" ? "ring" : "hired"} cls={"mail-" + st} />;
}

export function LetterBlock({ e, pw }: { e: Person; pw: PeopleWords }) {
  const t = useTranslations("one.lens.people.letter");
  if (!e.held) return <p className="none">{t("none")}</p>;
  const L = e.letter;
  const meta = { state: pw.letterState(e.held.state), n: e.held.revision, ago: pw.ago(e.held.createdAt) };
  return (
    <>
      <p className="line"><b>{e.held.subject}</b></p>
      <p className="line quiet">{e.held.demo ? t("metaDemo", meta) : t("meta", meta)}</p>
      {L ? (
        <>
          <blockquote className="letter">
            {L.body.split(/\n\n/).map((para, i) => <p key={i}>{para.split("\n").map((ln, j) => (j ? [<br key={j} />, ln] : ln))}</p>)}
          </blockquote>
          <p className="line quiet">{[L.recipient ? t("to", { recipient: L.recipient }) : null, L.forecastReason].filter(Boolean).join(" ")}</p>
        </>
      ) : <p className="none">{t("noText")}</p>}
    </>
  );
}

export function ContactBlock({ e, m, pw }: { e: Person; m: OneModel; pw: PeopleWords }) {
  const t = useTranslations("one.lens.people.contact");
  const inv = e.invite;
  return (
    <>
      {e.booked ? <p className="line"><Mark k="cal" /> {t.rich("invited", { slot: e.booked, b })}</p> : null}
      {inv ? (
        <p className="line">
          <Mark k="cal" />{" "}
          {inv.status === "confirmed"
            ? t.rich("interview", { when: pw.when(inv.slotAt), rel: inv.slotAt && Date.parse(inv.slotAt) < m.NOW ? t("held") : pw.inHours(inv.slotAt ?? ""), b })
            : inv.slotAt ? t("pending", { when: pw.when(inv.slotAt) }) : t("pendingNoTime")}
          {inv.demo ? <> <span className="quiet">{t("demo")}</span></> : null}
        </p>
      ) : null}
      {e.mail.map((x) => (
        <p className="line" key={x.id}><MailMark m={x} pw={pw} /> <b>{pw.mailWord(x)}</b> · {x.subject} <span className="quiet">{pw.ago(x.createdAt)}</span></p>
      ))}
      {!e.mail.length ? <p className="none">{t("noMail")}</p> : null}
      {!inv && !e.booked ? <p className="none">{t("noInterview")}</p> : null}
    </>
  );
}

export function AnalysisBlock({ e, a, fmt }: { e: Person; a: SnapshotAnalysis | null | "unread" | undefined; fmt: OneFormat }) {
  const t = useTranslations("one.lens.people.analysis");
  if (a === undefined) return <p className="none">{t("loading")}</p>;
  if (a === "unread") return <p className="none">{t("unread")}</p>;
  if (!a) return <p className="none">{t.rich("none", { score: scoreText(e.score), b })}</p>;
  const sc = a.parts;
  const rows: [string, number][] = sc ? [[t("skills"), sc.skills], [t("experience"), sc.experience], [t("roleSeniority"), sc.roleSeniority], [t("education"), sc.education], [t("traits"), sc.traits]] : [];
  const q = a.questions;
  const fit = a.fit, list = (xs: string[]) => xs.join(", ");
  const facts: [string, ReactNode][] = [];
  if (fit?.score != null) facts.push([t("jobFit"), fit.score]);
  if (fit?.matching.length) facts.push([t("matching"), list(fit.matching)]);
  if (fit?.missing.length) facts.push([t("missing"), list(fit.missing)]);
  if (fit?.unproven.length) facts.push([t("unprovenSkills"), list(fit.unproven)]);
  if (a.signals?.length) facts.push([t("signals"), list(a.signals.map((s) => (s.watch ? t("watch") + ": " : "") + s.label))]);
  return (
    <>
      {a.labelOnly ? <p className="line" role="note" data-role="one-analysis-by-name">{t("labelOnly")}</p> : null}
      <p className="line">{a.explanation}</p>
      {sc ? (
        <div className="bars" role="img" aria-label={t("aria", { total: sc.total, parts: rows.map((r) => r[0] + " " + r[1]).join(", ") })}>
          {rows.map((r) => <div className="bars__r" key={r[0]}><span>{r[0]}</span><i style={{ width: (r[1] / 32) * 100 + "%" }} /><b>{r[1]}</b></div>)}
          <div className="bars__r bars__t"><span>{t("total")}</span><em /><b>{sc.total}</b></div>
        </div>
      ) : null}
      {a.score !== e.score ? <p className="line quiet">{t("differ", { a: scoreText(e.score), b: scoreText(a.score) })}</p> : null}
      <div className="cols">
        <div><h4>{t("shows")}</h4><ul>{a.strengths.map((x, i) => <li key={i}>{x}</li>)}</ul></div>
        <div><h4>{t("unproven")}</h4><ul>{a.gaps.map((x, i) => <li key={i}>{x}</li>)}</ul></div>
      </div>
      {facts.length ? <dl className="facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl> : null}
      {a.salary ? (
        <p className="line">
          {t.rich("salary", { min: fmt.num(a.salary.minimum), max: fmt.num(a.salary.maximum), currency: a.salary.currency, period: a.salary.period, confidence: a.salary.confidence, b })}
          {a.salary.rationale ? <> <span className="quiet">{a.salary.rationale}</span></> : null}
        </p>
      ) : null}
      {q.length ? (
        <>
          <h4>{t("askThem")}</h4>
          <ol className="qs">{q.slice(0, 4).map((x, i) => <li key={i}>{x.question}{x.evidenceGap ? <> <span className="quiet">{x.evidenceGap}</span></> : null}</li>)}</ol>
          {q.length > 4 ? <p className="line quiet">{t("firstOf", { n: q.length })}</p> : null}
        </>
      ) : null}
      <p className="line quiet">{a.engine === "deterministic" ? t("byRules", { engine: a.engine }) : t("byModel", { engine: a.engine })}</p>
      {a.cvText ? (
        <details data-role="one-cv">
          <summary>{t("cv")}</summary>
          <p className="line quiet">{t("cvNote")}</p>
          <blockquote className="letter">{a.cvText.split("\n").map((ln, i) => (i ? [<br key={i} />, ln] : ln))}</blockquote>
        </details>
      ) : null}
    </>
  );
}

export function RecordBlock({ e, events, fmt }: { e: Person; events: SnapshotEvent[] | null | "unread" | undefined; fmt: OneFormat }) {
  const t = useTranslations("one.lens.people.record");
  const ta = useTranslations("one.lens.people.archetype");
  const arch = e.archetype === "bau" || e.archetype === "student" || e.archetype === "career_switcher" ? ta(e.archetype) : e.archetype ?? "—";
  return (
    <>
      <dl className="facts">
        <div><dt>{t("background")}</dt><dd>{arch}</dd></div>
        <div><dt>{t("came")}</dt><dd>{e.source ? e.source.replace("_", " ") : <span className="none">{t("never")}</span>}</dd></div>
        <div><dt>{t("record")}</dt><dd>{e.demo ? t("demo", { id: e.id }) : t("real", { id: e.id })}</dd></div>
      </dl>
      {events === undefined ? <p className="none">{t("loading")}</p>
        : events === "unread" ? <p className="none">{t("unread")}</p>
        : events && events.length ? (
          <ul className="ev">
            {events.map((v, i) => (
              <li key={i}><b>{v.kind}</b> {v.toStage ? t("to", { stage: v.toStage }) : ""} <span className="quiet">{fmt.fmtDate(Date.parse(v.createdAt))} · {v.actor ?? t("noActor")}</span></li>
            ))}
          </ul>
        ) : <p className="none">{t("noHistory")}</p>}
    </>
  );
}

export function FunnelBlock({ m }: { m: OneModel }) {
  const t = useTranslations("one.lens.people.funnel");
  const A = m.analytics;
  if (!A || !A.funnel.length) return <p className="none">{t("missing")}</p>;
  const F = A.funnel, max = F[0].reached || 1;
  // the narrowest step after the first: the door the fewest get through
  const steps = F.slice(1).filter((f) => f.pct != null);
  const narrow = steps.length ? steps.reduce((lo, f) => ((f.pct ?? 101) < (lo.pct ?? 101) ? f : lo)) : null;
  const lead = { n: F[0].reached, days: A.windowDays, hired: F[F.length - 1].reached, b };
  return (
    <>
      <p className="line">
        {narrow && A.bottleneck
          ? t.rich("lead", { ...lead, stage: m.label(narrow.stage), pct: narrow.pct ?? 0, avg: A.bottleneck.avgDaysInStage, bottleneck: m.label(A.bottleneck.stage) })
          : t.rich("leadPlain", lead)}
      </p>
      <div className="fun">
        {F.map((f, i) => (
          <div className="fun__r" key={f.stage}>
            <span className="fun__s">{m.label(f.stage)}</span>
            <span className="fun__b"><i style={{ width: (f.reached / max) * 100 + "%" }} /></span>
            <b>{f.reached}</b>
            <span className="quiet">{i ? t("of", { pct: f.pct ?? "—" }) : t("entered")}</span>
          </div>
        ))}
      </div>
      <dl className="facts">
        <div><dt>{t("median")}</dt><dd>{A.medianTimeToHireDays == null ? <span className="none">{ABSENT}</span> : t("medianValue", { n: A.medianTimeToHireDays, samples: A.timeToHireSamples })}</dd></div>
        <div><dt>{t("rejected")}</dt><dd>{A.rejected}</dd></div>
        <div><dt>{t("offers")}</dt><dd>{A.offersExtended === 0 ? t("offersNone", { n: 0 }) : A.offersExtended}</dd></div>
        <div><dt>{t("cost")}</dt><dd><span className="none">{ABSENT} {t("costNone")}</span></dd></div>
      </dl>
      <p className="line quiet">{m.demoCount > 0 ? t("ownDemo", { days: A.windowDays, demo: m.demoCount }) : t("own", { days: A.windowDays })}</p>
    </>
  );
}

/** What an act will do, in words, before it happens. */
export function useConsequence(m: OneModel, fmt: OneFormat, pw: PeopleWords) {
  const t = useTranslations("one.lens.people.act");
  return (p: Plan) => {
    const n = p.people.length, e = p.people[0];
    if (p.kind === "advance") {
      const by = new Map<string, number>();
      p.people.filter((x) => x.next).forEach((x) => { const k = x.stage + "|" + x.next; by.set(k, (by.get(k) ?? 0) + 1); });
      const moves = [...by.entries()].map(([k, c], i) => {
        const [from, to] = k.split("|"), days = m.CAD[to];
        const v = { n: c, from: m.label(from), to: m.label(to), b };
        return <span key={k}>{i ? " · " : ""}{days != null ? t.rich(n > 1 ? "moveMany" : "move", { ...v, days, date: fmt.fmtDate(m.NOW + days * DAY) }) : t.rich(n > 1 ? "moveLastMany" : "moveLast", v)}</span>;
      });
      return { title: n === 1 ? t("advanceOne", { name: e.name }) : t("advanceMany", { n }), say: <>{moves}</>, fine: t("advanceFine"), go: n === 1 ? t("advanceGoOne", { first: e.first }) : t("advanceGoMany", { n }), cls: "k-btn--affirm" };
    }
    if (p.kind === "reject") {
      return {
        title: n === 1 ? t("rejectOne", { name: e.name }) : t("rejectMany", { n }),
        say: n === 1 ? t.rich("rejectSayOne", { stage: m.label(e.stage), job: e.job, b }) : t("rejectSayMany", { stages: [...new Set(p.people.map((x) => m.label(x.stage)))].join(", ") }),
        fine: t("rejectFine"), go: n === 1 ? t("rejectGoOne", { first: e.first }) : t("rejectGoMany", { n }), cls: "k-btn--danger",
      };
    }
    if (p.kind === "approve") {
      const to = m.relayOn ? t("sent") : t("queued"), state = e.held ? pw.letterState(e.held.state) : ABSENT;
      return {
        title: t("approve", { name: e.name }),
        say: e.letter?.recipient ? t.rich("approveSayTo", { state, to, recipient: e.letter.recipient, b }) : t.rich("approveSay", { state, to, b }),
        fine: e.held && e.held.state !== "drafted" ? t("approvedFine") : m.relayOn ? t("approveFineRelay") : t("approveFine"), go: t("approveGo"), cls: "k-btn--affirm",
      };
    }
    if (p.kind === "link") {
      return { title: t("link", { name: e.name }), say: t("linkSay", { name: e.name }), fine: m.relayOn ? t("linkFine") : <>{t("linkFine")} {t("linkLocal")}</>, go: t("linkGo"), cls: "k-btn--affirm" };
    }
    return {
      title: t("book", { name: e.name }),
      say: p.slot ? t.rich("bookSay", { slot: p.slot.label, b }) : t("bookPick", { n: m.slots.length }),
      fine: m.calendarConnected ? t("bookFineChecked") : t("bookFine"), go: p.slot ? t("bookGo", { slot: p.slot.label }) : t("bookGoPick"), cls: "k-btn--affirm",
    };
  };
}

/** What an act did, for the receipt: the act, then what its send did as the door answered it. */
export function useDone(m: OneModel, fmt: OneFormat, pw: PeopleWords) {
  const t = useTranslations("one.lens.people.done");
  return function sentence(p: Plan, r: ActDone): ReactNode {
    const n = p.people.length, e = p.people[0];
    if (p.kind === "advance") return n === 1 ? (e.limit != null ? t.rich("advanceOne", { name: e.name, stage: m.label(e.stage), date: fmt.fmtDate(pw.dueDate(e)), b }) : t.rich("advanceOneLast", { name: e.name, stage: m.label(e.stage), b })) : t.rich("advanceMany", { n: r.truths.length, b });
    if (p.kind === "reject") return n === 1 ? t.rich("rejectOne", { name: e.name, b }) : t.rich("rejectMany", { n: r.truths.length, b });
    if (p.kind === "approve") return t.rich("approve", { name: e.name, state: r.delivery === "sent" ? t("approveSent") : r.delivery === "failed" ? t("approveFailed") : t("approveQueued"), b });
    if (p.kind === "link") return t.rich(r.delivery === "sent" ? "linkSent" : r.delivery === "queued" ? "linkQueued" : "linkFailed", { name: e.name, b });
    const said = r.delivery === "sent" ? t("bookSent") : r.delivery === "queued" ? t("bookQueued") : r.delivery === "failed" ? t("bookFailed") : r.delivery === "withheld" ? t("bookWithheld") : null;
    return <>{t.rich("book", { name: e.name, slot: p.slot?.label ?? ABSENT, b })}{said ? <> {said}</> : null}</>;
  };
}
