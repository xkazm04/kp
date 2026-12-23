"use client";

/*
 * The dock: one person, one decision (the winner's dock()). Three faces: the person in hand, a
 * selection, and an act armed and waiting for its yes. An act always shows its consequence first.
 */
import type { RefObject } from "react";
import { ActNote } from "../frame/ActNote";
import { useTranslations } from "next-intl";
import { letterMoved, stateOf } from "../model/model.ts";
import type { OneFormat } from "../model/format.ts";
import { Mark } from "../frame/Mark";
import { K_BTN_GHOST, K_BTN_SECONDARY, K_BTN_TONE, K_CHIP } from "../frame/recipes";
import { PopTag, StagePath, scoreText, tone, useConsequence } from "../frame/PersonParts";
import type { PeopleWords } from "../frame/words";
import type { Panorama } from "./engine.ts";
import { actsFor, arm, clearSel, commit, disarm, openPerson, walk } from "./moves.ts";

export function Dock({ k, fmt, pw, dockRef }: { k: Panorama; fmt: OneFormat; pw: PeopleWords; dockRef: RefObject<HTMLElement | null> }) {
  const t = useTranslations("one.lens.range.dock");
  const ta = useTranslations("one.lens.people.act");
  const tp = useTranslations("one.lens.people");
  const consequence = useConsequence(k.m, fmt, pw);
  const S = k.S, m = k.m, A = S.armed;
  const body = () => {
    if (A) {
      const c = consequence(A.plan), n = A.plan.people.length, book = A.plan.kind === "book";
      return (
        <div className="armed">
          <div>
            <h2 id="one-dock-name" tabIndex={-1} data-role="one-dock-name">{c.title}</h2>
            <p data-role="one-dock-say">{c.say}. <span className="fine">{c.fine}</span></p>
            <ActNote A={A} forecast={k.hooks.reads.forecast(A.plan.ids[0])} cls="fine" />
            {n > 1 ? <p className="names" tabIndex={0} aria-label={ta("everyone")}>{A.plan.people.map((e) => e.name + " " + scoreText(e.score)).join(", ")}</p> : null}
            {book ? (
              <div className="slots" role="group" aria-label={ta("slots")}>
                {m.slots.map((s) => (
                  <button type="button" className={K_CHIP} key={s.value} aria-pressed={A.plan.slot === s} data-role="one-slot" onClick={() => arm(k, "book", A.plan.ids, { slot: s })}>{s.label}</button>
                ))}
              </div>
            ) : null}
          </div>
          <div className="acts">
            <button type="button" className={c.cls === "k-btn--danger" ? K_BTN_TONE.danger : K_BTN_TONE.affirm} data-yes="" data-role="one-act-yes" disabled={(book && !A.plan.slot) || A.busy || letterMoved(A.plan)} onClick={() => commit(k)}>{c.go}</button>
            {book ? <button type="button" className={K_BTN_GHOST} data-role="one-act-link" disabled={A.busy} onClick={() => arm(k, "link", A.plan.ids)}>{ta("linkInstead")}</button> : null}
            <button type="button" className={K_BTN_GHOST} data-role="one-act-no" disabled={A.busy} onClick={() => disarm(k)}>{ta("notYet")}</button>
          </div>
        </div>
      );
    }
    if (S.sel && S.sel.size) {
      const xs = [...S.sel].map((id) => m.get(id)).filter((e) => e != null);
      const sc = xs.map((e) => e.score).filter((s): s is number => s != null), can = xs.filter((e) => e.next).length;
      const stages = [...new Set(xs.map((e) => m.label(e.stage)))].join(", "), waiting = xs.filter((e) => e.waiting).length;
      const ids = xs.map((e) => e.id);
      return (
        <div className="armed">
          <div>
            <h2 id="one-dock-name" data-role="one-dock-name">{t("selected", { n: xs.length })}</h2>
            <p>{sc.length ? t("selLine", { stages, lo: Math.min(...sc), hi: Math.max(...sc), n: waiting }) : t("selLineNoScore", { stages, n: waiting })}</p>
            <p className="names" tabIndex={0} aria-label={t("selected2")}>{xs.map((e) => e.name + " " + scoreText(e.score)).join(", ")}</p>
          </div>
          <div className="acts">
            {can ? (
              <>
                <button type="button" className={K_BTN_TONE.affirm} data-role="one-act" onClick={() => arm(k, "advance", ids)}>{t("advanceN", { n: can })}</button>
                <button type="button" className={K_BTN_TONE.danger} data-role="one-act" onClick={() => arm(k, "reject", ids)}>{t("rejectN", { n: can })}</button>
              </>
            ) : null}
            <button type="button" className={K_BTN_GHOST} data-role="one-act" onClick={() => clearSel(k)}>{t("clear")}</button>
          </div>
        </div>
      );
    }
    const e = S.focus ? m.get(S.focus) : undefined;
    if (!e) return <p id="one-dock-name" className="quiet" data-role="one-dock-name">{t("empty")}</p>;
    const o = S.ask?.order ?? [], i = o.indexOf(e.id);
    const word = (a: "advance" | "reject" | "book" | "letter") => (a === "advance" ? t("advance") : a === "reject" ? t("reject") : a === "book" ? t("book") : t("letter"));
    return (
      <div className="hand">
        <div className="walk">
          <button type="button" className={K_BTN_SECONDARY} aria-label={t("prev")} data-role="one-walk" onClick={() => walk(k, -1)}>↑</button>
          <span><b>{i >= 0 ? i + 1 : "—"}</b>{t("of", { n: o.length })}</span>
          <button type="button" className={K_BTN_SECONDARY} aria-label={t("next")} data-role="one-walk" onClick={() => walk(k, 1)}>↓</button>
        </div>
        <div className="who">
          <h2 id="one-dock-name" data-role="one-dock-name">
            {e.name} <span className={"score " + tone(e.score)} data-role="one-dock-score" aria-label={e.score == null ? t("scoreNone") : t("score", { n: e.score })}>{scoreText(e.score)}</span>
            <PopTag e={e} m={m} role="one-dock-pop" />
          </h2>
          <p data-role="one-dock-role">{e.job}</p>
        </div>
        <div className="state">
          <StagePath e={e} m={m} to={e.next} />
          <p><Mark k={stateOf(e)} /> {pw.upper(pw.clock(e))}{e.booked ? tp("offered", { slot: e.booked }) : ""}</p>
        </div>
        <div className="acts">
          {actsFor(e).map((a) => (
            <button
              type="button" key={a.act} className={K_BTN_TONE[a.tone]} data-act={a.act} data-role="one-act"
              aria-label={a.act === "advance" && e.next ? t("advanceTo", { stage: m.label(e.next) }) : undefined}
              onClick={() => (a.act === "letter" ? openPerson(k, e.id) : arm(k, a.act, [e.id]))}
            >{word(a.act)}</button>
          ))}
          <button type="button" className={K_BTN_GHOST} data-role="one-act" data-act="profile" onClick={() => openPerson(k, e.id)}>{t("profile")}</button>
        </div>
      </div>
    );
  };
  return (
    <section className={"dock" + (A ? " is-armed" : "")} aria-label={t("label")} ref={dockRef} data-role="one-dock">
      {body()}
    </section>
  );
}
