/*
 * The Panorama's engine: the range, its camera, its loop. Framework-free (ported from the round-3
 * winner's panorama.js; docs/design/one-interface.md "Structure"). React renders the words around
 * the canvas from this object's state, and only when `changed()` says so: a pan, a zoom or a sun
 * drag repaints the canvas from here and never renders React (the gesture regime).
 *
 * The one screen↔world authority is `sx`/`ux` with `cam` (c = the unit in the middle of the open
 * view, p = pixels per person). Zoom magnifies people, never days.
 */
import type { OneModel, Person } from "../model/model.ts";
import type { OneFormat } from "../model/format.ts";
import { face, paint as rgbOf, readPalette } from "../scene/palette.ts";
import { createResolver, type Intent } from "../model/resolve.ts";
import { layoutRange } from "./landform.ts";
import type { Suggestion } from "../model/asks.ts";
import type { Receipt } from "./moves.ts";
import { drawRange } from "./paint.ts";
import { solve } from "./lanes.ts";
import { PANO_VARS, type Armed, type Ask, type Cam, type Label, type Layout, type PanoCanvasWords, type PanoColor, type PanoPalette, type PanoState, type Pt } from "./types.ts";

export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
export const MAXP = 46;

import type { ActDoors } from "../acts/truth.ts";
import type { PersonReads } from "../frame/reads.ts";
export type FocusTarget = "canvas" | "dock-yes" | "dock-act" | "pane-title" | "ask" | "day";

export type PanoHooks = {
  /** The write doors an act's Yes reaches (acts/), and the reads a person in hand needs (frame/reads.ts). */
  doors: ActDoors;
  reads: PersonReads;
  /** The elements no name may stand under: the headline, the sun, the legend, the keys card. */
  obstacles: () => (HTMLElement | null)[];
  /** The reading pane's width (0 when it is shut). */
  paneWidth: () => number;
  /** Something React draws changed: re-read the engine. */
  changed: () => void;
  focus: (t: FocusTarget) => void;
  reducedMotion: () => boolean;
  /** The palette, when it is not read from the page (a headless test). */
  palette?: () => PanoPalette;
};

export class Panorama {
  readonly m: OneModel;
  readonly cv: HTMLCanvasElement;
  readonly cx: CanvasRenderingContext2D;
  readonly mini: HTMLCanvasElement;
  readonly mx: CanvasRenderingContext2D;
  readonly root: HTMLElement;
  hooks: PanoHooks;
  words: PanoCanvasWords;
  fmt: OneFormat;

  readonly P: Pt[];
  readonly pOf = new Map<string, Pt>();
  S: PanoState = {
    t: 0, ask: null, focus: null, sel: null, armed: null, pane: null, paneBack: null, hover: null, preview: null, sort: "wait",
    w: 0, h: 0, dpr: 1, water: 0, waterT: 0, k: 8, kT: 8, kd: 8, base: 0, top: 132, L: 76, R: 28, paneW: 0, brush: null,
  };
  LAY: Layout | null = null;
  MIST: [number, number][][][] = [];
  labels: Label[] = [];
  cam: Cam = { c: 0, p: 2 };
  flight: { a: Cam; b: Cam; t: number; ms: number } | null = null;
  fitP = 2;
  C!: PanoPalette;
  rgb!: (n: PanoColor, a?: number) => string;
  /** Mass buttons, positioned here every frame; their words are React's. */
  massEls: HTMLElement[] = [];
  massRoot: HTMLElement | null = null;
  massW = new Map<HTMLElement, { w: number; full?: number }>();
  readonly measure = new Map<string, [number, number]>();
  version = 0;
  keysOpen = false;
  receipt: Receipt | null = null;
  receiptT: ReturnType<typeof setTimeout> | null = null;
  sug: Suggestion[] = [];
  si = -1;
  resolve: (text: string) => Intent;
  private raf = 0;
  private last = 0;
  /** A pending solve: a timer, or "frame" for the next animation frame. Never a bare number, so a
   *  sentinel is never handed to clearTimeout (where it could be someone else's timer id). */
  private solveT: ReturnType<typeof setTimeout> | "frame" | null = null;
  /** Unmounted: nothing wakes the loop again (a late fonts.ready, a pending solve). */
  private stopped = false;
  private solvedAt = 0;
  private crumbKey = "";

  constructor(o: { model: OneModel; fmt: OneFormat; canvas: HTMLCanvasElement; mini: HTMLCanvasElement; root: HTMLElement; hooks: PanoHooks; words: PanoCanvasWords }) {
    this.m = o.model; this.fmt = o.fmt; this.cv = o.canvas; this.mini = o.mini; this.root = o.root; this.hooks = o.hooks; this.words = o.words;
    const cx = this.cv.getContext("2d"), mx = this.mini.getContext("2d");
    if (!cx || !mx) throw new Error("canvas 2d context unavailable");
    this.cx = cx; this.mx = mx;
    this.P = this.m.entries.map((e) => ({ e, x: 0, el: 0, tx: 0, tel: 0, a: 1, ta: 1, lit: 1, side: 1, fly: null, tree: 0 }));
    this.P.forEach((p) => { this.pOf.set(p.e.id, p); });
    this.resolve = createResolver(this.m.entries);
    this.readColors();
  }

  get calm(): boolean { return this.hooks.reducedMotion(); }
  readonly people = (): Person[] => this.P.map((p) => p.e);
  /** People drawn in the last full frame, and names the last solve placed (the trace's counts). */
  drawn = 0;
  placed = 0;

  /** A name's tail on the canvas: how long they have needed you, or how long they have left. */
  tailOf(q: Pt): string {
    const kind = this.kindOf(q), W = this.words;
    return kind === "hired" ? "" : kind === "clock" ? W.left(W.dShort(-q.tel)) : W.dShort(q.tel);
  }
  widthOf(e: Person, tail: string): [number, number] {
    const key = e.id + tail; let v = this.measure.get(key);
    if (!v) { this.cx.font = face(600, 14); const a = this.cx.measureText(e.name).width; v = [a, tail ? this.cx.measureText(tail).width + 6 : 0]; this.measure.set(key, v); }
    return v;
  }

  /* ---------------------------------------------------------------- palette */
  readColors() {
    this.C = this.hooks.palette ? this.hooks.palette() : readPalette<PanoColor>(this.root, PANO_VARS);
    this.rgb = rgbOf(this.C);
  }
  /** The app flipped its theme: new colours, same picture. */
  retheme() { this.readColors(); this.solveSoon(); this.wake(); }

  /* ---------------------------------------------------------------- geometry */
  viewW = () => this.S.w - this.S.paneW;
  avail = () => this.viewW() - this.S.L - this.S.R;
  /** unit → screen. */
  sx = (u: number, c?: Cam) => { const k = c ?? this.cam; return this.S.L + this.avail() / 2 + (u - k.c) * k.p; };
  ux = (px: number) => this.cam.c + (px - this.S.L - this.avail() / 2) / this.cam.p;
  /** Height grows with days^0.6: six weeks still fits, and the first fortnight gets most of the room. */
  lift = (el: number, k?: number) => (el >= 0 ? Math.pow(el, 0.6) * (k ?? this.S.k) : el * this.S.kd);
  sy = (el: number) => this.S.water - this.lift(el);
  fitCam = (): Cam => ({ p: this.fitP, c: (this.LAY?.total ?? 0) / 2 });
  camGoal = (): Cam => (this.flight ? this.flight.b : this.cam);
  gwNow() { const p = this.cam.p; return p < 1.95 ? p : p < 4 ? p - 0.5 : p < 12 ? p - 1 : p - Math.min(6, p * 0.16); }
  kindOf = (p: Pt) => (p.side === 0 ? "hired" : p.side < 0 ? "clock" : p.e.waiting ? "wait" : "late");
  tip(q: Pt, c?: Cam): [number, number] {
    const k = c ?? this.cam, p = k.p;
    if (q.side === 0) { const tr = clamp(p * 1.15, 2.2, 9); return [this.sx(q.x, k) + tr, this.S.water - (tr * 2.4 + 3) - q.tree * (tr * 1.9 + 1)]; }
    return [this.sx(q.x, k) + this.gwNow() / 2, this.sy(q.el)];
  }
  bound(c: Cam): Cam {
    const LAY = this.LAY; if (!LAY) return c;
    const p = clamp(c.p, this.fitP, MAXP), half = this.avail() / 2 / p;
    const lo = Math.min(half, LAY.total / 2), hi = Math.max(LAY.total - half, LAY.total / 2);
    const zoomed = p > this.fitP * 1.02;
    return { p, c: clamp(c.c, zoomed ? lo - 2 : LAY.total / 2, zoomed ? hi + 2 : LAY.total / 2) };
  }
  level(): 0 | 1 | 2 { const p = this.camGoal().p; return p <= this.fitP * 1.05 ? 0 : p < 12 ? 1 : 2; }
  massAt(c: number) { const L = this.LAY!; return L.mass.find((m) => c >= m.x0 - L.gap / 2 && c <= m.x1 + L.gap / 2) ?? L.mass[0]; }

  /* ---------------------------------------------------------------- the landform */
  relayout(jump?: boolean) {
    const S = this.S;
    /* pick a pitch that lands on half pixels so the engraving stays crisp, then let the valleys take the slack */
    const base = layoutRange(this.m, this.people(), S.t, null, 0), people = base.total, room = this.avail(), minGap = 8;
    this.fitP = Math.max(0.5, Math.floor((room / (people + 4 * minGap)) * 2) / 2);
    if (room / (people + 4 * minGap) < 1.5) this.fitP = room / (people + 4 * minGap);
    const gap = Math.max(minGap, Math.floor((room / this.fitP - people) / 4));
    const wasFit = !this.LAY || Math.abs(this.cam.p - this.LAY.fit) < 0.02 || this.cam.p < this.fitP;
    const L = layoutRange(this.m, this.people(), S.t, null, gap);
    this.LAY = { ...L, gap, fit: this.fitP };
    const LAY = this.LAY;
    this.MIST = [7, 3].map((d) => {
      const mm = layoutRange(this.m, this.people(), S.t + d, null, gap);
      return mm.mass.map((ms, i) => {
        const pts: [number, number][] = [];
        mm.at.forEach((v) => { if (v.side === 1 && v.x >= ms.x0 && v.x < ms.x1) pts.push([v.x - ms.c + LAY.mass[i].c, v.el]); });
        return pts.sort((a, b) => a[0] - b[0]);
      });
    });
    this.P.forEach((p) => {
      const v = LAY.at.get(p.e.id);
      if (!v) { p.ta = 0; p.tel = 0; return; }
      p.ta = 1; p.tx = v.x; p.tel = v.el; p.side = v.side; p.tree = v.tree || 0;
      if (jump) { p.x = p.tx; p.el = p.tel; p.a = 1; }
    });
    const top = 132, bottom = 60;
    S.kd = clamp(S.h * 0.0102, 5.4, 10);
    S.base = Math.round(S.h - bottom - 14.6 * S.kd); S.top = top;
    this.levelWater(jump);
    if (wasFit) { const f = this.fitCam(); if (jump) this.cam = f; else this.fly(f, 420); }
    this.solveSoon();
  }
  /** Reading names lifts the waterline a little, so people still on the clock get lanes under it. */
  levelWater(jump?: boolean) {
    const S = this.S;
    S.waterT = S.base - (this.camGoal().p >= 18 ? Math.round(S.h * 0.1) : 0);
    S.kT = (S.waterT - S.top) / Math.pow(Math.max(this.LAY?.peak ?? 10, 40), 0.6);
    if (jump) { S.k = S.kT; S.water = S.waterT; }
  }

  /* ---------------------------------------------------------------- the camera */
  fly(to: Cam, ms?: number) {
    const b = this.bound(to);
    if (this.calm || ms === 0) { this.cam = b; this.flight = null; this.solveSoon(); this.wake(); this.chrome(); return; }
    this.flight = { a: { ...this.cam }, b, t: performance.now(), ms: ms || 760 };
    this.solveSoon(); this.wake(); this.chrome();
  }
  private stepCam(now: number): boolean {
    const f = this.flight; if (!f) return false;
    const u = clamp((now - f.t) / f.ms, 0, 1), k = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
    const { a, b } = f, p = Math.exp(Math.log(a.p) + (Math.log(b.p) - Math.log(a.p)) * k);
    const fr = Math.abs(a.p - b.p) < 0.01 ? k : (1 / a.p - 1 / p) / (1 / a.p - 1 / b.p);
    this.cam = { p, c: a.c + (b.c - a.c) * fr };
    if (u >= 1) { this.cam = b; this.flight = null; }
    return true;
  }
  /** Pan or zoom by hand: no flight, the camera is where the hand puts it. */
  setCam(c: Cam) { this.flight = null; this.cam = this.bound(c); this.solveSoon(); this.chrome(); this.wake(); }
  zoomBy(f: number, px?: number | null) {
    const g = this.camGoal(), p = clamp(g.p * f, this.fitP, MAXP), at = px == null ? g.c : g.c + (px - this.S.L - this.avail() / 2) / g.p;
    this.fly({ p, c: at - (at - g.c) * (g.p / p) }, 260);
  }

  /* ---------------------------------------------------------------- the loop */
  wake = () => { if (!this.raf && !this.stopped) { this.last = performance.now(); this.raf = requestAnimationFrame(this.frame); } };
  private frame = (now: number) => {
    this.raf = 0;
    const S = this.S, calm = this.calm;
    const dt = clamp(now - this.last, 0, 50); this.last = now;
    let busy = this.stepCam(now);
    const f = calm ? 1 : 1 - Math.exp(-dt / 120), lf = calm ? 1 : 1 - Math.exp(-dt / 90);
    if (Math.abs(S.k - S.kT) > 0.01 || Math.abs(S.water - S.waterT) > 0.3) { S.k += (S.kT - S.k) * f; S.water += (S.waterT - S.water) * f; busy = true; } else { S.k = S.kT; S.water = S.waterT; }
    const want = S.preview || (S.ask && S.ask.ids);
    for (const p of this.P) {
      if (p.fly) {
        const u = (now - p.fly.t) / p.fly.ms; busy = true;
        if (u >= 1) { p.x = p.tx; p.el = 0; p.fly = null; }
        continue;
      }
      const dx = p.tx - p.x, de = p.tel - p.el, da = p.ta - p.a;
      if (Math.abs(dx) > 0.01 || Math.abs(de) > 0.01 || Math.abs(da) > 0.01) { p.x += dx * f; p.el += de * f; p.a += da * f; busy = true; } else { p.x = p.tx; p.el = p.tel; p.a = p.ta; }
      const L = !want || want.has(p.e.id) ? 1 : 0, dl = L - p.lit;
      if (Math.abs(dl) > 0.01) { p.lit += dl * lf; busy = true; } else p.lit = L;
    }
    for (const l of this.labels) { const g = l.off ? 0 : 1; if (Math.abs(g - l.a) > 0.02) { l.a += (g - l.a) * lf; busy = true; } else l.a = g; }
    this.labels = this.labels.filter((l) => !(l.off && l.a === 0));
    this.frames++;
    drawRange(this, now);
    if (S.armed && !calm) busy = true; // the ghost's dashes travel while a decision is open
    if (busy) this.raf = requestAnimationFrame(this.frame);
  };
  /** Frames painted since mount (the trace's "no repaint at rest" counter). */
  frames = 0;

  /** Names are re-placed at most ten times a second while the view moves, and once more when it stops. */
  solveSoon = () => {
    if (this.solveT != null || this.stopped) return;
    const wait = 100 - (performance.now() - this.solvedAt);
    const go = () => { this.solveT = null; if (this.stopped) return; this.solvedAt = performance.now(); solve(this); this.wake(); };
    if (wait > 0) this.solveT = setTimeout(go, wait); else { this.solveT = "frame"; requestAnimationFrame(go); }
  };

  /* ---------------------------------------------------------------- React's side */
  emit() { this.version++; this.crumbKey = this.crumbsKey(); this.hooks.changed(); }
  private crumbsKey() { if (!this.LAY) return ""; const lv = this.level(); return lv + "|" + (lv > 0 ? this.massAt(this.camGoal().c).stage : "") + "|" + (this.S.pane ? 1 : 0); }
  /** The crumbs and the zoom classes follow the camera; React hears of it only when they change. */
  chrome() { if (this.crumbsKey() !== this.crumbKey) this.emit(); }

  /* ---------------------------------------------------------------- size */
  size(w: number, h: number, dpr: number) {
    const S = this.S;
    S.w = w; S.h = h; S.dpr = Math.min(2, dpr || 1);
    this.cv.width = Math.round(S.w * S.dpr); this.cv.height = Math.round(S.h * S.dpr);
    this.mini.width = Math.round(S.w * S.dpr); this.mini.height = Math.round(32 * S.dpr);
    if (S.pane) S.paneW = this.hooks.paneWidth();
    const keep = this.LAY && this.cam.p > this.fitP * 1.05 ? { ...this.cam } : null;
    this.relayout(true);
    if (keep) this.cam = this.bound(keep);
    this.massW.clear(); this.solveSoon(); this.wake();
  }
  /** The reader's language changed: new words on the canvas, measured again. */
  setWords(words: PanoCanvasWords, fmt: OneFormat) { this.words = words; this.fmt = fmt; this.measure.clear(); this.solveSoon(); this.wake(); }
  /** The stage-name buttons React drew, in stage order; the loop positions them. */
  setMasses(root: HTMLElement | null) { this.massRoot = root; this.massEls = root ? Array.from(root.querySelectorAll<HTMLElement>(".mass")) : []; }
  /** The fonts arrived: every measured name is measured again. */
  fontsReady() { this.measure.clear(); this.massW.clear(); this.solveSoon(); this.wake(); }

  stop() {
    this.stopped = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.solveT != null && this.solveT !== "frame") clearTimeout(this.solveT);
    this.solveT = null;
    if (this.receiptT) clearTimeout(this.receiptT);
  }
}

export type { Armed, Ask };
