"use client";

/*
 * The Panorama lens: every person in the pipeline drawn as one line of a mountain range, by how
 * long they have needed you (docs/design/one-interface.md). The engine owns the canvas and
 * the camera; this component owns the words around it and renders only when the engine says so.
 */
import "@/app/_components/kit/kit.css";
import "./range.css";
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { subscribeTheme } from "@/app/_lib/theme";
import Link from "next/link";
import { aroundLens, inField, takeKeys, type Lens, type OneHome } from "../keys.ts";
import type { ActDoors } from "../acts/truth.ts";
import type { OneModel } from "../model/model.ts";
import type { PersonReads } from "../frame/reads.ts";
import { AskBox } from "../frame/AskBox";
import { K_BTN_GHOST_SM } from "../frame/recipes";
import { useDone } from "../frame/PersonParts";
import { Banners } from "../frame/Banners";
import { ReceiptLine } from "../frame/ReceiptLine";
import { useOneFormat, usePeopleWords, useRangeCanvasWords } from "../frame/words";
import { Panorama, type FocusTarget } from "./engine.ts";
import { attachInput, rangeKey } from "./input.ts";
import { ask, back, endAsk, leaveAsk, moveSuggestion, pick, send, suggest, toggleKeys } from "./moves.ts";
import { Asks, Key, KeysCard, Masses, Say, Sun } from "./RangeParts";
import { Dock } from "./Dock";
import { Pane } from "./Pane";

export type PanoramaLensProps = {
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
  onEngine?: (k: Panorama | null) => void;
  /** The page frame (`/one`): where the brand and Ctrl/⌘ K lead back to (the workspace). The tab
   *  frame has none: the workspace around it is home, and its palette owns Ctrl/⌘ K. */
  home?: OneHome;
};

const SELECTOR: Record<Exclude<FocusTarget, "canvas">, string> = {
  "dock-yes": "[data-yes]:not(:disabled), .slots button",
  "dock-act": ".acts button",
  "pane-title": "#one-pane-title",
  ask: "input[role=combobox]",
  day: "#one-day",
};

export function PanoramaLens({ model: m, doors, reads, lensSwitch, onLens, initialFocus, onFocus, onEngine, home }: PanoramaLensProps) {
  const t = useTranslations("one.lens.range");
  const tf = useTranslations("one.lens.frame");
  const fmt = useOneFormat(m.TZ, m.NOW);
  const pw = usePeopleWords(fmt);
  const words = useRangeCanvasWords(pw);
  const done = useDone(m, fmt, pw);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [k, setK] = useState<Panorama | null>(null);

  const rootRef = useRef<HTMLDivElement>(null), viewRef = useRef<HTMLElement>(null);
  const cvRef = useRef<HTMLCanvasElement>(null), miniRef = useRef<HTMLCanvasElement>(null);
  const sayRef = useRef<HTMLDivElement>(null), sunRef = useRef<HTMLDivElement>(null), keyRef = useRef<HTMLUListElement>(null);
  const keysRef = useRef<HTMLUListElement>(null), massesRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLElement>(null), dockRef = useRef<HTMLElement>(null), inputRef = useRef<HTMLInputElement>(null);
  const pending = useRef<FocusTarget | null>(null);
  const live = useRef({ words, fmt, onLens, onFocus, doors, reads, initialFocus, onEngine, home });
  useLayoutEffect(() => { live.current = { words, fmt, onLens, onFocus, doors, reads, initialFocus, onEngine, home }; });

  useEffect(() => {
    const root = rootRef.current, view = viewRef.current, cv = cvRef.current, mini = miniRef.current;
    // what this engine is made with: the seed focus and the callback that is told it came and went
    const mount = live.current;
    if (!root || !view || !cv || !mini) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    const eng: Panorama = new Panorama({
      model: m, fmt: live.current.fmt, canvas: cv, mini, root, words: live.current.words,
      hooks: {
        obstacles: () => [sayRef.current, sunRef.current, keyRef.current, keysRef.current],
        /* the pane's CSS width, computed: the engine needs it before React has drawn the pane.
           Below 800px (range.css) the pane covers the view instead of narrowing it. */
        paneWidth: (): number => (eng.S.pane && root.clientWidth > 800 ? Math.round(Math.min(580, Math.max(440, root.clientWidth * 0.36))) : 0),
        changed: rerender,
        doors: live.current.doors,
        reads: live.current.reads(rerender),
        focus: (f) => { if (f === "canvas") cv.focus({ preventScroll: true }); else { pending.current = f; rerender(); } },
        reducedMotion: () => calm.matches,
      },
    });
    eng.setMasses(massesRef.current);
    const measure = () => { const r = cv.getBoundingClientRect(); eng.size(r.width, r.height, window.devicePixelRatio); };
    measure();
    if (mount.initialFocus && m.get(mount.initialFocus)) { ask(eng, "needs", { stay: true, keep: true }); eng.S.focus = mount.initialFocus; }
    else ask(eng, "needs", { stay: true });
    /* the range rises out of the water once, from flat, so the first thing learnt is that height means waiting */
    if (!eng.calm) { eng.P.forEach((p) => { p.el = 0; }); eng.wake(); }
    const ro = new ResizeObserver(measure); ro.observe(view);
    document.fonts?.ready.then(() => eng.fontsReady());
    const detach = attachInput(eng, view);
    const untheme = subscribeTheme(() => eng.retheme());
    const unkeys = takeKeys((ev) => {
      const tg = ev.target instanceof HTMLElement ? ev.target : null;
      if (ev.key === "Escape") {
        if (tg && tg === inputRef.current) { endAsk(eng); eng.solveSoon(); eng.wake(); cv.focus({ preventScroll: true }); } else back(eng);
        return true;
      }
      const home = live.current.home;
      if (home && (ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === "k") { home.go(); return true; }
      if (inField(tg) || ev.metaKey || ev.altKey || ev.ctrlKey) return false;
      if (ev.key === "/") { inputRef.current?.focus(); return true; }
      if (ev.key === "?") { toggleKeys(eng, !eng.keysOpen); return true; }
      if ((ev.key === "1" || ev.key === "2") && live.current.onLens) { live.current.onLens(ev.key === "1" ? "panorama" : "abacus"); return true; }
      const inCanvas = !tg || tg === cv || aroundLens(tg, root) || tg === view || tg.dataset.role === "one-headline";
      if (!inCanvas && !(tg.closest("[data-role=one-dock]") && /^Arrow(Up|Down)$/.test(ev.key))) return false;
      if (ev.key === "Enter" && tg?.tagName === "BUTTON") return false;
      return rangeKey(eng, ev.key, ev.shiftKey);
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

  /* after each render: the masses the engine positions, and a focus the engine asked for */
  useLayoutEffect(() => {
    if (!k) return;
    k.setMasses(massesRef.current);
    const f = pending.current; pending.current = null;
    if (f && f !== "canvas") {
      const scope = f.startsWith("dock") ? dockRef.current : f === "pane-title" ? paneRef.current : rootRef.current;
      scope?.querySelector<HTMLElement>(SELECTOR[f])?.focus({ preventScroll: true });
    }
  });

  const S = k?.S, lv = k && k.LAY ? k.level() : 0;
  const r = k?.receipt;
  return (
    <div className="one-range k-kit" ref={rootRef} data-role="one-root" data-lens="panorama" aria-busy={k ? undefined : true}>
      <a className="skip" href="#one-view">{t("skip")}</a>
      <header className="top" data-role="one-topbar">
        {home ? (
          <Link className="brand" href={home.href} aria-label={tf("home")} data-role="one-home">
            <svg viewBox="0 0 34 30" aria-hidden="true"><path className="brand__far" d="M12 21 L22 7 L33 21Z" /><path className="brand__late" d="M12 21 V4 L24 21Z" /><path className="brand__wait" d="M12 21 V9 L2 21Z" /><path className="brand__water" d="M1 21.6 H33 M6 25 H28 M11 28.4 H22" /></svg>
            <span data-role="one-brand">{tf("brand")}</span>
          </Link>
        ) : (
          <div className="brand">
            <svg viewBox="0 0 34 30" aria-hidden="true"><path className="brand__far" d="M12 21 L22 7 L33 21Z" /><path className="brand__late" d="M12 21 V4 L24 21Z" /><path className="brand__wait" d="M12 21 V9 L2 21Z" /><path className="brand__water" d="M1 21.6 H33 M6 25 H28 M11 28.4 H22" /></svg>
            <span data-role="one-brand">{tf("brand")}</span>
          </div>
        )}
        {k ? (
          <AskBox
            m={m} placeholder={t("placeholder")} sug={k.sug} si={k.si} roleWord="role" inputRef={inputRef}
            onInput={(q) => suggest(k, q)} onMove={(d) => moveSuggestion(k, d)} onSend={(q) => send(k, q)} onPick={(s) => pick(k, s)}
            onLeave={() => leaveAsk(k)}
          />
        ) : <div className="ask" />}
        <div className="top__end">
          <button type="button" className={K_BTN_GHOST_SM} aria-expanded={!!k?.keysOpen} aria-controls="one-keys" data-role="one-keys-btn" onClick={() => k && toggleKeys(k, !k.keysOpen)}>{tf("keys")}</button>
          {lensSwitch}
        </div>
      </header>
      <main className="main">
        <section className={"view" + (lv > 0 ? " is-zoomed" : "") + (S?.pane ? " has-pane" : "")} id="one-view" tabIndex={-1} aria-label={t("region")} ref={viewRef}>
          <canvas className="cv" ref={cvRef} tabIndex={0} role="application" aria-label={t("canvas", { n: m.total })} aria-describedby="one-dock-name" data-role="pano-canvas" />
          {k ? <Say k={k} pw={pw} sayRef={sayRef} /> : <div className="say" ref={sayRef} />}
          {k ? <Sun k={k} sunRef={sunRef} /> : <div className="sun" ref={sunRef} />}
          {k ? <Key k={k} keyRef={keyRef} /> : <ul className="key" ref={keyRef} />}
          {k ? <Masses k={k} rootRef={massesRef} /> : <div className="masses" ref={massesRef} />}
          <canvas className="mini" ref={miniRef} aria-hidden="true" />
          {k ? <KeysCard k={k} keysRef={keysRef} home={!!home} /> : null}
          <Banners m={m} />
        </section>
        {k && S?.pane ? <Pane k={k} fmt={fmt} pw={pw} paneRef={paneRef} /> : null}
      </main>
      {k ? <Asks k={k} /> : <nav className="asks" />}
      {k ? <Dock k={k} fmt={fmt} pw={pw} dockRef={dockRef} /> : <section className="dock" />}
      <ReceiptLine r={r ?? null} done={done} />
    </div>
  );
}
