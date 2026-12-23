"use client";

/*
 * The Abacus lens: one wire per role, five stages across, one bead per person
 * (docs/design/one-interface.md). Resting at the left of a stage = inside its limit; pressed
 * against the gate = needs a hand. The engine owns the frame and its beads; this component owns the
 * words around it and renders only when the engine says so.
 */
import "@/app/_components/kit/kit.css";
import "./abacus.css";
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { subscribeTheme } from "@/app/_lib/theme";
import Link from "next/link";
import { aroundLens, inField, takeKeys, type Lens, type OneHome } from "../keys.ts";
import type { ActDoors } from "../acts/truth.ts";
import type { OneModel } from "../model/model.ts";
import type { PersonReads } from "../frame/reads.ts";
import { AskBox } from "../frame/AskBox";
import { K_BTN_GHOST_SM_IC } from "../frame/recipes";
import { useDone } from "../frame/PersonParts";
import { Banners } from "../frame/Banners";
import { ReceiptLine } from "../frame/ReceiptLine";
import { useAbacusCanvasWords, useOneFormat, usePeopleWords } from "../frame/words";
import { Abacus, type AbaFocus } from "./engine.ts";
import { abacusKey, attachInput } from "./input.ts";
import { ask, back, endAsk, focus as focusOn, leaveAsk, moveSuggestion, nearWire, pick, send, suggest, toggleKeys } from "./moves.ts";
import { Asks, Gates, KeysCard, Legend, Live, Say, Wires } from "./AbacusParts";
import { Card } from "./Card";
import { Dossier } from "./Dossier";
import { Tape } from "./Tape";

export type AbacusLensProps = {
  model: OneModel;
  /** Where an act's Yes goes: the app's write doors (acts/app.ts), or the harness's (acts/memory.ts). */
  doors: ActDoors;
  /** The person-in-hand reads, made once per engine with the lens's own redraw (frame/reads.ts). */
  reads: (changed: () => void) => PersonReads;
  /** The lens switch, drawn where the winner drew its theme switch. */
  lensSwitch?: ReactNode;
  onLens?: (l: Lens) => void;
  /** The person in hand when the lens opens (kept across a lens switch). */
  initialFocus?: string | null;
  onFocus?: (id: string | null) => void;
  /** The test-only hook: the engine, once it exists. */
  onEngine?: (k: Abacus | null) => void;
  /** The page frame (`/one`): where the brand and Ctrl/⌘ K lead back to (the workspace). The tab
   *  frame has none: the workspace around it is home, and its palette owns Ctrl/⌘ K. */
  home?: OneHome;
};

const SELECTOR: Record<Exclude<AbaFocus, "canvas">, string> = {
  "card-yes": "[data-yes]:not(:disabled), .slots button",
  "card-act": ".acts .k-btn",
  dossier: "#one-dos-title",
  cut: "#one-cut",
  "walk-1": '[data-walk="-1"]',
  walk1: '[data-walk="1"]',
  ask: "input[role=combobox]",
};
/** Scrolling inside these never opens or closes a level. */
const SCROLLERS = "[data-role=abacus-tape], [data-role=abacus-dossier], [data-role=abacus-card]";

export function AbacusLens({ model: m, doors, reads, lensSwitch, onLens, initialFocus, onFocus, onEngine, home }: AbacusLensProps) {
  const t = useTranslations("one.lens.abacus");
  const tf = useTranslations("one.lens.frame");
  const fmt = useOneFormat(m.TZ, m.NOW);
  const pw = usePeopleWords(fmt);
  const words = useAbacusCanvasWords(pw);
  const done = useDone(m, fmt, pw);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [k, setK] = useState<Abacus | null>(null);

  const rootRef = useRef<HTMLDivElement>(null), boardRef = useRef<HTMLElement>(null), cvRef = useRef<HTMLCanvasElement>(null);
  const sayRef = useRef<HTMLDivElement>(null), cardRef = useRef<HTMLElement>(null), dosRef = useRef<HTMLElement>(null), inputRef = useRef<HTMLInputElement>(null);
  const pending = useRef<AbaFocus | string | null>(null);
  const live = useRef({ words, fmt, onLens, onFocus, doors, reads, initialFocus, onEngine, home });
  useLayoutEffect(() => { live.current = { words, fmt, onLens, onFocus, doors, reads, initialFocus, onEngine, home }; });

  useEffect(() => {
    const root = rootRef.current, board = boardRef.current, cv = cvRef.current;
    // what this engine is made with: the seed focus and the callback that is told it came and went
    const mount = live.current;
    if (!root || !board || !cv) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    const eng: Abacus = new Abacus({
      model: m, fmt: live.current.fmt, canvas: cv, root, words: live.current.words,
      hooks: {
        changed: rerender,
        doors: live.current.doors,
        reads: live.current.reads(rerender),
        focus: (f) => { if (f === "canvas") cv.focus({ preventScroll: true }); else { pending.current = f; rerender(); } },
        reducedMotion: () => calm.matches,
        makeCanvas: () => document.createElement("canvas"),
      },
    });
    const measure = () => { const r = board.getBoundingClientRect(); if (r.width && (Math.abs(r.width - eng.S.w) > 1 || Math.abs(r.height - eng.S.h) > 1)) eng.size(r.width, r.height, window.devicePixelRatio); };
    { const r = board.getBoundingClientRect(); eng.S.w = r.width; eng.S.h = r.height; }
    ask(eng, "needs");
    eng.size(eng.S.w, eng.S.h, window.devicePixelRatio);
    if (mount.initialFocus && m.get(mount.initialFocus)) focusOn(eng, mount.initialFocus);
    eng.arrive();
    const ro = new ResizeObserver(measure); ro.observe(board);
    document.fonts?.ready.then(() => eng.fontsReady());
    const detach = attachInput(eng, board, SCROLLERS);
    const untheme = subscribeTheme(() => eng.retheme());
    const unkeys = takeKeys((ev) => {
      const tg = ev.target instanceof HTMLElement ? ev.target : null;
      if (ev.key === "Escape") {
        if (tg && tg === inputRef.current) { endAsk(eng); cv.focus({ preventScroll: true }); } else back(eng);
        return true;
      }
      const home = live.current.home;
      if (home && (ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === "k") { home.go(); return true; }
      if (inField(tg) || ev.metaKey || ev.altKey || ev.ctrlKey) return false;
      if (ev.key === "/") { inputRef.current?.focus(); return true; }
      if (ev.key === "?") { toggleKeys(eng, !eng.keysOpen); return true; }
      if ((ev.key === "1" || ev.key === "2") && live.current.onLens) { live.current.onLens(ev.key === "1" ? "panorama" : "abacus"); return true; }
      const wire = tg?.dataset.wire;
      if (wire != null && /^Arrow(Up|Down)$/.test(ev.key)) { const j = nearWire(eng, wire, ev.key === "ArrowDown" ? 1 : -1); if (j) { pending.current = "wire:" + j; rerender(); } return true; }
      if (ev.key === "PageDown" || ev.key === "PageUp") return abacusKey(eng, ev.key);
      const inCanvas = !tg || tg === cv || aroundLens(tg, root) || tg.id === "one-dos-title";
      if (!inCanvas) return false;
      return abacusKey(eng, ev.key);
    }, () => rootRef.current);
    setK(eng); mount.onEngine?.(eng);
    // the engine is told gone to the callback that was told it came
    return () => { ro.disconnect(); detach(); untheme(); unkeys(); eng.stop(); mount.onEngine?.(null); };
    // the engine is made once per model; the words and callbacks reach it through `live`
  }, [m]);

  useEffect(() => { k?.setWords(words, fmt); }, [k, words, fmt]);
  const focusId = k?.S.focus ?? null;
  useEffect(() => { live.current.onFocus?.(focusId); }, [focusId]);
  // the person in hand gets their reads once the hand settles (walking past people reads nobody)
  useEffect(() => {
    if (!k || !focusId) return;
    const id = setTimeout(() => k.hooks.reads.open(focusId), 350);
    return () => clearTimeout(id);
  }, [k, focusId]);

  /* after each render: the gates and wires the engine positions, and a focus the engine asked for */
  useLayoutEffect(() => {
    if (!k) return;
    k.setDom(boardRef.current);
    const f = pending.current; pending.current = null;
    if (!f || f === "canvas") return;
    if (f.startsWith("wire:")) { boardRef.current?.querySelector<HTMLElement>(`[data-wire="${CSS.escape(f.slice(5))}"]`)?.focus({ preventScroll: true }); return; }
    const sel = SELECTOR[f as Exclude<AbaFocus, "canvas">], scope = f === "dossier" ? dosRef.current : f === "ask" ? rootRef.current : cardRef.current;
    if (sel) scope?.querySelector<HTMLElement>(sel)?.focus({ preventScroll: true });
  });

  return (
    <div className="one-abacus k-kit" ref={rootRef} data-role="one-root" data-lens="abacus" aria-busy={k ? undefined : true}>
      <a className="skip" href="#one-abacus-cv">{t("skip")}</a>
      <header className="top" data-role="one-topbar">
        {home ? (
          <Link className="brand" href={home.href} aria-label={tf("home")} data-role="one-home">
            <svg viewBox="0 0 34 30" aria-hidden="true"><path className="b-f" d="M2 2v26M32 2v26M2 3h30M2 27h30" /><path className="b-w" d="M3 10h28M3 18h28" /><rect className="b1" x="6" y="6.5" width="4" height="7" rx="2" /><rect className="b1" x="11" y="6.5" width="4" height="7" rx="2" /><rect className="b2" x="25" y="6.5" width="4" height="7" rx="2" /><rect className="b1" x="6" y="14.5" width="4" height="7" rx="2" /><rect className="b3" x="20" y="14.5" width="4" height="7" rx="2" /><rect className="b2" x="25" y="14.5" width="4" height="7" rx="2" /></svg>
            <span data-role="one-brand">{tf("brand")}</span>
          </Link>
        ) : (
          <div className="brand">
            <svg viewBox="0 0 34 30" aria-hidden="true"><path className="b-f" d="M2 2v26M32 2v26M2 3h30M2 27h30" /><path className="b-w" d="M3 10h28M3 18h28" /><rect className="b1" x="6" y="6.5" width="4" height="7" rx="2" /><rect className="b1" x="11" y="6.5" width="4" height="7" rx="2" /><rect className="b2" x="25" y="6.5" width="4" height="7" rx="2" /><rect className="b1" x="6" y="14.5" width="4" height="7" rx="2" /><rect className="b3" x="20" y="14.5" width="4" height="7" rx="2" /><rect className="b2" x="25" y="14.5" width="4" height="7" rx="2" /></svg>
            <span data-role="one-brand">{tf("brand")}</span>
          </div>
        )}
        {k ? (
          <AskBox
            m={m} placeholder={t("placeholder")} sug={k.sug} si={k.si} roleWord="wire" inputRef={inputRef}
            onInput={(q) => suggest(k, q)} onMove={(d) => moveSuggestion(k, d)} onSend={(q) => send(k, q)} onPick={(s) => pick(k, s)}
            onLeave={() => leaveAsk(k)}
          />
        ) : <div className="ask" />}
        {k ? <Asks k={k} /> : <nav className="asks" />}
        <div className="top__end">
          <button type="button" className={K_BTN_GHOST_SM_IC} aria-expanded={!!k?.keysOpen} aria-controls="one-keys" aria-label={tf("keys")} data-role="one-keys-btn" onClick={() => k && toggleKeys(k, !k.keysOpen)}>?</button>
          {lensSwitch}
        </div>
      </header>
      <main className="board" ref={boardRef} data-role="abacus-board">
        <canvas className="cv" id="one-abacus-cv" ref={cvRef} tabIndex={0} role="application" aria-describedby="one-live" data-role="abacus-canvas"
          aria-label={t("canvas", { n: m.entries.length, wires: k?.ROWS.length ?? 0, stages: m.STAGES.length })} />
        {k ? (
          <>
            <Say k={k} sayRef={sayRef} />
            <Gates k={k} />
            <Wires k={k} />
            <Legend k={k} />
            <Card k={k} fmt={fmt} pw={pw} cardRef={cardRef} />
            <Dossier k={k} fmt={fmt} pw={pw} dosRef={dosRef} />
            <Tape k={k} fmt={fmt} pw={pw} />
            <KeysCard k={k} home={!!home} />
            <Live k={k} pw={pw} />
          </>
        ) : null}
        <Banners m={m} />
      </main>
      <ReceiptLine r={k?.receipt ?? null} done={done} />
    </div>
  );
}
