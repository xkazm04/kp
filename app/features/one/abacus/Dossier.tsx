"use client";

/*
 * The dossier (the winner's drawDossier): the person, opened across their own wire, in three
 * columns — the CV analysis; the held letter, interviews and mail; the time in stage and the record.
 */
import type { RefObject } from "react";
import { useTranslations } from "next-intl";
import type { OneFormat } from "../model/format.ts";
import { K_BTN_AFFIRM, K_BTN_SECONDARY_SM } from "../frame/recipes";
import { AnalysisBlock, ContactBlock, Lifeline, LetterBlock, PopTag, RecordBlock, scoreText, tone } from "../frame/PersonParts";
import type { PeopleWords } from "../frame/words";
import type { Abacus } from "./engine.ts";
import { arm, back } from "./moves.ts";

export function Dossier({ k, fmt, pw, dosRef }: { k: Abacus; fmt: OneFormat; pw: PeopleWords; dosRef: RefObject<HTMLElement | null> }) {
  const t = useTranslations("one.lens.abacus.dossier");
  const tf = useTranslations("one.lens.frame");
  const S = k.S, m = k.m, box = k.boxes.dossier, e = S.focus ? m.get(S.focus) : undefined;
  if (!box || !e || !S.person) return null;
  const releasable = e.letter && e.held && !/released/.test(e.held.state);
  return (
    <section className="dossier" aria-labelledby="one-dos-title" ref={dosRef} data-role="abacus-dossier" style={{ left: box.left, top: box.top, height: box.height, width: box.width }}>
      <header>
        <div><h2 id="one-dos-title" tabIndex={-1}>{e.name} <span className={tone(e.score)}>{scoreText(e.score)}</span></h2></div>
        <PopTag e={e} m={m} />
        <button type="button" className={K_BTN_SECONDARY_SM} data-role="abacus-dossier-close" onClick={() => back(k)}>{tf("close")}</button>
      </header>
      <div className="three">
        <div className="rd"><h3>{t("analysis")}</h3><AnalysisBlock e={e} a={m.analysisOf(e.id)} fmt={fmt} /></div>
        <div className="rd">
          <h3>{t("letter")}</h3><LetterBlock e={e} pw={pw} />
          {releasable ? <p className="line"><button type="button" className={K_BTN_AFFIRM} data-role="one-act" data-act="approve" onClick={() => arm(k, "approve", [e.id])}>{t("release")}</button></p> : null}
          <h3>{t("contact")}</h3><ContactBlock e={e} m={m} pw={pw} />
        </div>
        <div className="rd">
          <h3>{t("timeIn", { stage: m.label(e.stage) })}</h3><Lifeline e={e} m={m} fmt={fmt} pw={pw} />
          <h3>{t("record")}</h3><RecordBlock e={e} events={m.timelineOf(e.id)} fmt={fmt} />
        </div>
      </div>
    </section>
  );
}
