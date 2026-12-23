"use client";

/*
 * The card at the left of an open wire (the winner's drawCard): the wire, then the person in hand,
 * the people picked, or an act armed and waiting for its yes. An act always shows its consequence
 * first; dragging a bead only arms it here (decision 3).
 */
import type { RefObject } from "react";
import { ActNote } from "../frame/ActNote";
import { useTranslations } from "next-intl";
import { letterMoved, stateOf, type Person } from "../model/model.ts";
import type { OneFormat } from "../model/format.ts";
import { Mark } from "../frame/Mark";
import { K_BTN_GHOST, K_BTN_SECONDARY, K_BTN_TONE, K_CHIP, LINK_IN_TEXT } from "../frame/recipes";
import { PopTag, scoreText, tone, useConsequence } from "../frame/PersonParts";
import { bold } from "../frame/Rich";
import type { PeopleWords } from "../frame/words";
import type { Abacus } from "./engine.ts";
import { act, arm, back, clearSel, commit, cutAt, disarm, openPerson, slot, sortBy, toLevel, walk, walkList } from "./moves.ts";

type Act = { act: "advance" | "reject" | "book"; tone: "affirm" | "secondary" | "danger" };
/** The winner's primary(): advance and reject, an offered time first when the gate is a calendar. */
function primary(e: Person): Act[] {
  const b: Act[] = [];
  if (e.next) b.push({ act: "advance", tone: "affirm" }, { act: "reject", tone: "danger" });
  if (e.gate === "calendar") { b.unshift({ act: "book", tone: "affirm" }); if (b[1]) b[1] = { ...b[1], tone: "secondary" }; }
  return b;
}

export function Card({ k, fmt, pw, cardRef }: { k: Abacus; fmt: OneFormat; pw: PeopleWords; cardRef: RefObject<HTMLElement | null> }) {
  const t = useTranslations("one.lens.abacus.card");
  const ta = useTranslations("one.lens.people.act");
  const tp = useTranslations("one.lens.people");
  const consequence = useConsequence(k.m, fmt, pw);
  const S = k.S, m = k.m, A = S.armed, box = k.boxes.card, r = S.row != null ? k.ROWS.find((x) => x.job === S.row) : undefined;
  const names = (xs: Person[]) => xs.map((e) => e.name + " " + scoreText(e.score)).join(", ");
  const body = () => {
    if (!r) return null;
    if (A) {
      const c = consequence(A.plan), n = A.plan.people.length, book = A.plan.kind === "book";
      return (
        <>
          <div className="nm"><span>{c.title}</span></div>
          <p className="ln">{c.say}.</p>
          <p className="ln quiet">{c.fine}</p>
          <ActNote A={A} forecast={k.hooks.reads.forecast(A.plan.ids[0])} cls="ln quiet" />
          {n > 1 ? <p className="names" tabIndex={0} aria-label={ta("everyone")}>{names(A.plan.people)}</p> : null}
          {book ? (
            <div className="slots" role="group" aria-label={ta("slots")}>
              {m.slots.map((s, i) => (
                <button type="button" className={K_CHIP} key={s.value} aria-pressed={A.plan.slot === s} aria-label={s.label} data-role="one-slot" onClick={() => slot(k, i)}>{s.label.replace(/ [A-Z][a-z]{2} ·/, " ·")}</button>
              ))}
            </div>
          ) : null}
          <div className="acts">
            <button type="button" className={c.cls === "k-btn--danger" ? K_BTN_TONE.danger : K_BTN_TONE.affirm} data-yes="" data-role="one-act-yes" disabled={(book && !A.plan.slot) || A.busy || letterMoved(A.plan)} onClick={() => commit(k)}>{c.go}</button>
            {book ? <button type="button" className={K_BTN_GHOST} data-role="one-act-link" disabled={A.busy} onClick={() => arm(k, "link", A.plan.ids)}>{ta("linkInstead")}</button> : null}
            <button type="button" className={K_BTN_GHOST} data-role="one-act-no" disabled={A.busy} onClick={() => disarm(k)}>{ta("notYet")}</button>
          </div>
        </>
      );
    }
    const col = S.col;
    const head = (
      <>
        <div className="trail">
          <button type="button" className={LINK_IN_TEXT} onClick={() => toLevel(k, 0)}>{t("trailAll")}</button>
          {col != null ? <><span>›</span><button type="button" className={LINK_IN_TEXT} onClick={() => toLevel(k, 1)}>{t("trailWire")}</button><span>›</span><span>{m.label(m.STAGES[col])}</span></> : <span>› {t("thisWire")}</span>}
        </div>
        <h2>{r.job}</h2>
        <p className="cnt"><span>{t("people", { n: r.all.length })}</span><span><Mark k="wait" /> {r.wait}</span><span><Mark k="late" /> {r.late}</span></p>
        {col != null && !S.person ? (() => {
          const c = r.cells[col], ps = c.gate.concat(c.rest), can = col < m.STAGES.length - 1;
          return (
            <>
              <div className="acts sorts">
                <button type="button" className={K_CHIP} aria-pressed={S.sort === "score"} onClick={() => sortBy(k, "score")}>{t("sortScore")}</button>
                <button type="button" className={K_CHIP} aria-pressed={S.sort === "wait"} onClick={() => sortBy(k, "wait")}>{t("sortWait")}</button>
              </div>
              {can && ps.length > 1 ? (
                <div className="cut">
                  <label htmlFor="one-cut">{S.cut == null ? t("cutPick") : t.rich("cutFrom", { n: S.cut, b: bold })}</label>
                  <input type="range" id="one-cut" min={0} max={100} value={S.cut ?? 100} onChange={(ev) => cutAt(k, Number(ev.target.value))} />
                </div>
              ) : null}
            </>
          );
        })() : null}
      </>
    );
    if (S.sel.size) {
      const xs = [...S.sel].map((id) => m.get(id)).filter((e): e is Person => e != null), can = xs.filter((e) => e.next).length;
      return (
        <>
          {head}<hr />
          <div className="nm"><span>{t("picked", { n: xs.length })}</span></div>
          <p className="names" tabIndex={0} aria-label={t("pickedLabel")}>{names(xs)}</p>
          {can ? (
            <div className="acts">
              <button type="button" className={K_BTN_TONE.affirm} data-role="one-act" data-act="advance" onClick={() => act(k, "advance")}>{t("advanceN", { n: can })}</button>
              <button type="button" className={K_BTN_TONE.danger} data-role="one-act" data-act="reject" onClick={() => act(k, "reject")}>{t("rejectN", { n: can })}</button>
              <button type="button" className={K_BTN_GHOST} onClick={() => clearSel(k)}>{t("clear")}</button>
            </div>
          ) : null}
        </>
      );
    }
    const e = S.focus ? m.get(S.focus) : undefined;
    if (!e || e.rejected) return <>{head}<p className="ln quiet">{t("nobody")}</p></>;
    const o = walkList(k), i = o.indexOf(e.id), held = e.held && !/released/.test(e.held.state);
    return (
      <>
        {head}<hr />
        <div className="nm"><span>{e.name}</span><span className={tone(e.score)} aria-label={e.score == null ? t("scoreNone") : t("score", { n: e.score })}>{scoreText(e.score)}</span></div>
        <p className="ln">{m.label(e.stage)}{m.demoCount > 0 ? <> · <PopTag e={e} m={m} /></> : null}</p>
        <p className="ln"><Mark k={stateOf(e)} /> {pw.upper(pw.clock(e))}{e.booked ? tp("offered", { slot: e.booked }) : ""}</p>
        <div className="acts">
          {primary(e).map((a) => (
            <button type="button" key={a.act} className={K_BTN_TONE[a.tone]} data-role="one-act" data-act={a.act} aria-label={a.act === "advance" && e.next ? t("advanceTo", { stage: m.label(e.next) }) : undefined} onClick={() => act(k, a.act)}>{t(a.act)}</button>
          ))}
          <button type="button" className={K_BTN_SECONDARY} data-role="one-act" data-act={held ? "letter" : "profile"} onClick={() => (S.person ? back(k) : openPerson(k, e.id))}>{held ? t("letterCv") : t("profile")}</button>
        </div>
        {i >= 0 && o.length > 1 ? (
          <div className="walk">
            <button type="button" className={K_BTN_SECONDARY} data-walk="-1" data-role="one-walk" aria-label={t("walkPrev")} onClick={() => { walk(k, -1); k.hooks.focus("walk-1"); }}>↑</button>
            <button type="button" className={K_BTN_SECONDARY} data-walk="1" data-role="one-walk" aria-label={t("walkNext")} onClick={() => { walk(k, 1); k.hooks.focus("walk1"); }}>↓</button>
            <span>{t("walkOf", { i: i + 1, n: o.length })}</span>
          </div>
        ) : null}
      </>
    );
  };
  return (
    <section
      className={"card" + (A ? " is-armed" : "")} aria-label={t("label")} hidden={!box} ref={cardRef} data-role="abacus-card"
      style={box ? { top: box.top, height: box.height, width: box.width } : undefined}
    >
      {body()}
    </section>
  );
}
