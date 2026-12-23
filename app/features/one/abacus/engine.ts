/*
 * The Abacus's engine: the frame, its beads, its loop (ported from the round-3 winner's abacus.js;
 * docs/design/one-interface.md). Framework-free. React renders the words around the frame
 * from this object's state when `emit()` says so; the gate and wire buttons React draws are moved
 * here, every frame, because their edges ease with the beads.
 *
 * Everything opens inside its own wire: rows and columns are two lists of edges (G), and every bead
 * is placed from them (seats.ts), so a level is only a different set of edges.
 */
import type { OneModel } from "../model/model.ts";
import type { OneFormat } from "../model/format.ts";
import { paint as rgbOf, readPalette } from "../scene/palette.ts";
import { createResolver, type Intent } from "../model/resolve.ts";
import type { Suggestion } from "../model/asks.ts";
import type { Receipt } from "../frame/receipt.ts";
import { drawAbacus } from "./paint.ts";
import { buildRows } from "./rows.ts";
import { clamp, seatAll } from "./seats.ts";
import { ABA_VARS, type AbaCanvasWords, type AbaColor, type AbaPalette, type AbaState, type Bead, type Boxes, type Geometry, type Note, type Row } from "./types.ts";

import type { ActDoors } from "../acts/truth.ts";
import type { PersonReads } from "../frame/reads.ts";
export type AbaFocus = "canvas" | "card-yes" | "card-act" | "dossier" | "cut" | "walk-1" | "walk1" | "ask";

export type AbaHooks = {
  /** The write doors an act's Yes reaches (acts/), and the reads a person in hand needs (frame/reads.ts). */
  doors: ActDoors;
  reads: PersonReads;
  /** Something React draws changed: re-read the engine. */
  changed: () => void;
  focus: (t: AbaFocus) => void;
  reducedMotion: () => boolean;
  /** The palette, when it is not read from the page (a headless test). */
  palette?: () => AbaPalette;
  /** A canvas for a bead stamp (a headless test hands in a fake). */
  makeCanvas: () => HTMLCanvasElement;
};

type DomMark = { y?: string; near?: boolean; x?: string; t?: boolean; n?: boolean };

export class Abacus {
  readonly m: OneModel;
  readonly cv: HTMLCanvasElement;
  readonly cx: CanvasRenderingContext2D;
  readonly root: HTMLElement;
  hooks: AbaHooks;
  words: AbaCanvasWords;
  fmt: OneFormat;

  readonly B: Bead[];
  readonly bOf = new Map<string, Bead>();
  S: AbaState = {
    row: null, col: null, person: false, focus: null, near: null, hover: null, ask: null, preview: null, sel: new Set(), armed: null, tape: null,
    sort: "score", cut: null, order: null, w: 0, h: 0, dpr: 1,
  };
  G: Geometry = { x0: 14, y0: 2, x1: 0, y1: 0, LW: 300, beam: 64, foot: 30, X: [], Y: [], tX: [], tY: [] };
  ROWS: Row[] = [];
  notes: Note[] = [];
  boxes: Boxes = { tapeW: 0, legendShort: false, legendW: 0, sayW: 0, sayH: 0, card: null, dossier: null };
  C!: AbaPalette;
  rgb!: (n: AbaColor, a?: number) => string;
  readonly stamps = new Map<string, HTMLCanvasElement>();
  readonly nameFit = new Map<string, string>();
  drag: { x: number; y: number; p: Bead | null; moved: boolean } | null = null;
  keysOpen = false;
  receipt: Receipt | null = null;
  receiptT: ReturnType<typeof setTimeout> | null = null;
  sug: Suggestion[] = [];
  si = -1;
  resolve: (text: string) => Intent;
  version = 0;
  /** Beads drawn in the last frame, and frames painted since mount (the trace's counters). */
  drawn = 0;
  frames = 0;
  /** The gate and wire buttons React drew; positioned here every frame. */
  private gateEls: HTMLElement[] = [];
  private wireEls = new Map<string, HTMLElement>();
  private marks = new WeakMap<HTMLElement, DomMark>();
  private raf = 0;
  /** Unmounted: nothing wakes the loop again (a late fonts.ready, a read that lands after). */
  private stopped = false;
  private last = 0;

  constructor(o: { model: OneModel; fmt: OneFormat; canvas: HTMLCanvasElement; root: HTMLElement; hooks: AbaHooks; words: AbaCanvasWords }) {
    this.m = o.model; this.fmt = o.fmt; this.cv = o.canvas; this.root = o.root; this.hooks = o.hooks; this.words = o.words;
    const cx = this.cv.getContext("2d");
    if (!cx) throw new Error("canvas 2d context unavailable");
    this.cx = cx;
    this.B = this.m.entries.map((e) => ({ e, x: 0, y: 0, w: 4, h: 10, tx: 0, ty: 0, tw: 4, th: 10, lit: 1, a: 1, ta: 1, plate: false, seen: false, dx: 0, dy: 0, wait: 0, fall: false, vy: 0 }));
    this.B.forEach((p) => { this.bOf.set(p.e.id, p); });
    this.resolve = createResolver(this.m.entries);
    this.readColors();
  }

  get calm(): boolean { return this.hooks.reducedMotion(); }

  /* ---------------------------------------------------------------- palette */
  readColors() {
    this.C = this.hooks.palette ? this.hooks.palette() : readPalette<AbaColor>(this.root, ABA_VARS);
    this.rgb = rgbOf(this.C);
    this.stamps.clear();
  }
  /** The app flipped its theme: new colours, same frame. */
  retheme() { this.readColors(); this.wake(); }

  /* ---------------------------------------------------------------- rows and seats */
  rebuild() { buildRows(this); }
  layout(jump?: boolean) { seatAll(this, jump); }

  /* ---------------------------------------------------------------- the loop */
  wake = () => { if (!this.raf && !this.stopped) { this.last = performance.now(); this.raf = requestAnimationFrame(this.frame); } };
  private frame = (now: number) => {
    this.raf = 0;
    const S = this.S, G = this.G, calm = this.calm, drag = this.drag;
    const dt = clamp(now - this.last, 0, 48); this.last = now; let busy = false;
    const f = calm ? 1 : 1 - Math.exp(-dt / 105), fl = calm ? 1 : 1 - Math.exp(-dt / 80);
    const ease = (cur: number[], to: number[]) => cur.forEach((v, i) => { const d = to[i] - v; if (Math.abs(d) > 0.1) { cur[i] += d * f; busy = true; } else cur[i] = to[i]; });
    ease(G.X, G.tX); ease(G.Y, G.tY);
    const want = S.preview || S.ask?.ids || null;
    for (const p of this.B) {
      if (p.wait > 0) { p.wait -= dt; busy = true; continue; }
      if (p.fall) { p.vy += dt * 0.0042; p.y += p.vy * dt; p.a -= dt / 700; busy = true; if (p.a <= 0) { p.a = 0; p.fall = false; } continue; }
      const dx = p.tx - p.x, dy = p.ty - p.y, dw = p.tw - p.w, dh = p.th - p.h, da = p.ta - p.a;
      if (Math.abs(dx) + Math.abs(dy) + Math.abs(dw) + Math.abs(dh) > 0.1 || Math.abs(da) > 0.02) { p.x += dx * f; p.y += dy * f; p.w += dw * f; p.h += dh * f; p.a += da * f; busy = true; }
      else { p.x = p.tx; p.y = p.ty; p.w = p.tw; p.h = p.th; p.a = p.ta; }
      const l = (!want || want.has(p.e.id) ? 1 : 0) - p.lit; if (Math.abs(l) > 0.02) { p.lit += l * fl; busy = true; } else p.lit += l;
      if (!drag || drag.p !== p) { if (Math.abs(p.dx) + Math.abs(p.dy) > 0.3) { p.dx -= p.dx * f; p.dy -= p.dy * f; busy = true; } else p.dx = p.dy = 0; }
    }
    this.frames++;
    drawAbacus(this, now); this.moveDom();
    if (S.armed && !calm) busy = true; // the ghost's dashes travel while a decision is open
    if (busy) this.raf = requestAnimationFrame(this.frame);
  };

  /** Once, on arrival: the frame is tipped and every bead runs down its wire to where it belongs. */
  arrive() {
    if (this.calm) return;
    const ST = this.m.STAGES, idx = new Map(this.ROWS.map((r, i) => [r.job, i]));
    this.B.forEach((p) => { p.x = this.G.X[0] + 6; p.wait = 120 + (idx.get(p.e.job) ?? 0) * 14 + (ST.length - 1 - ST.indexOf(p.e.stage)) * 90; });
    this.wake();
  }

  /* ---------------------------------------------------------------- the real elements */
  /** The gate and wire buttons React drew, found again after each render. */
  setDom(root: HTMLElement | null) {
    this.gateEls = root ? Array.from(root.querySelectorAll<HTMLElement>("[data-gate]")) : [];
    this.wireEls = new Map(root ? Array.from(root.querySelectorAll<HTMLElement>("[data-wire]")).map((b) => [b.dataset.wire ?? "", b]) : []);
    this.moveDom();
  }
  private mark(b: HTMLElement): DomMark { let v = this.marks.get(b); if (!v) this.marks.set(b, (v = {})); return v; }
  moveDom() {
    const G = this.G, S = this.S, ST = this.m.STAGES;
    this.ROWS.forEach((r, i) => {
      const b = this.wireEls.get(r.job); if (!b) return; const o = this.mark(b);
      const near = S.near === r.job; if (o.near !== near) { o.near = near; b.classList.toggle("is-near", near); }
      const y = G.Y[i], h = G.Y[i + 1] - y, key = y.toFixed(1) + "|" + h.toFixed(1) + "|" + G.LW + "|" + (S.row === r.job ? 1 : 0); if (o.y === key) return; o.y = key;
      const shut = h < 13 || r.job === S.row;
      b.style.cssText = "transform:translate(" + (G.x0 + 12) + "px," + y.toFixed(2) + "px);height:" + h.toFixed(2) + "px;width:" + (G.LW - 24) + "px;opacity:" + (shut ? 0 : 1) + (shut ? ";visibility:hidden" : "");
      b.classList.toggle("is-shut", shut);
    });
    this.gateEls.forEach((b, c) => {
      if (G.X[c + 1] == null) return; const o = this.mark(b);
      const x = G.X[c], w = G.X[c + 1] - x, key = x.toFixed(1) + "|" + w.toFixed(1); if (o.x === key) return; o.x = key;
      b.style.transform = "translateX(" + x.toFixed(1) + "px)"; b.style.width = Math.max(10, w - 6).toFixed(1) + "px";
      const t = w < (c === ST.length - 1 ? 84 : 112); if (t !== o.t) { o.t = t; b.classList.toggle("is-tight", t); }
      const n = !t && w < 136; if (n !== o.n) { o.n = n; b.classList.toggle("is-snug", n); }
    });
  }

  /* ---------------------------------------------------------------- React's side */
  emit() { this.version++; this.hooks.changed(); }

  /* ---------------------------------------------------------------- size */
  size(w: number, h: number, dpr: number) {
    const S = this.S;
    S.w = w; S.h = h; S.dpr = Math.min(2, dpr || 1);
    this.cv.width = Math.round(S.w * S.dpr); this.cv.height = Math.round(S.h * S.dpr);
    this.nameFit.clear(); this.stamps.clear();
    this.layout(true); this.emit();
  }
  /** The reader's language changed: new words on the canvas, measured again. */
  setWords(words: AbaCanvasWords, fmt: OneFormat) { this.words = words; this.fmt = fmt; this.nameFit.clear(); this.layout(); this.wake(); }
  /** The fonts arrived: every fitted name is fitted again. */
  fontsReady() { this.nameFit.clear(); this.wake(); }

  stop() {
    this.stopped = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.receiptT) clearTimeout(this.receiptT);
  }
}
