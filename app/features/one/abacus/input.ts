/*
 * The hand on the Abacus (ported from the winner's events): point to name a bead, click to open its
 * wire, drag a bead right past its gate to advance it, down to reject it (decision 3: either drag
 * only arms the act and opens its consent; nothing is written until Yes). The wheel opens a level
 * (up) or closes one (down). Keys arrive through keys.ts (one keymap), never a listener of our own.
 */
import type { Abacus } from "./engine.ts";
import { arm, back, closer, openCol, openRow, step, toggleSel, focus, walk } from "./moves.ts";
import type { Bead, Row } from "./types.ts";

export function hit(k: Abacus, x: number, y: number): Bead | null {
  let b: Bead | null = null, bd = 9;
  for (const p of k.B) {
    if (!p.ta || p.fall) continue;
    const dx = Math.max(p.x - x, 0, x - p.x - p.w), dy = Math.max(p.y - y, 0, y - p.y - p.h), d = Math.hypot(dx, dy * 1.6);
    if (d < bd) { bd = d; b = p; }
  }
  return b;
}
const rowAt = (k: Abacus, y: number): Row | undefined => k.ROWS.find((_r, i) => y >= k.G.Y[i] && y < k.G.Y[i + 1]);

/** Wires the canvas and the board; returns the detach. */
export function attachInput(k: Abacus, board: HTMLElement, scrollers: string): () => void {
  const cv = k.cv, S = k.S, G = k.G;
  const pos = (ev: { clientX: number; clientY: number }): [number, number] => { const r = cv.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
  const down = (ev: PointerEvent) => { const [x, y] = pos(ev), p = hit(k, x, y); k.drag = { x, y, p, moved: false }; if (p) cv.setPointerCapture(ev.pointerId); };
  const move = (ev: PointerEvent) => {
    const [x, y] = pos(ev), drag = k.drag;
    if (drag && drag.p) {
      const dx = x - drag.x, dy = y - drag.y; if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      if (!drag.moved) { drag.moved = true; S.focus = drag.p.e.id; S.near = drag.p.e.job; S.hover = null; if (S.row === drag.p.e.job) k.emit(); cv.classList.add("is-drag"); }
      const p = drag.p;
      if (Math.abs(dy) > 26 && dy > Math.abs(dx)) { p.dy = Math.max(0, dy); p.dx = 0; } else { p.dx = Math.max(-12, dx); p.dy = 0; }
      k.wake(); return;
    }
    const p = hit(k, x, y), id = p ? p.e.id : null, r = x < G.X[0] ? undefined : rowAt(k, y);
    cv.classList.toggle("is-over", !!p);
    if (id !== S.hover) { S.hover = id; k.wake(); }
    if (S.row == null && r && r.job !== S.near && !S.focus) { S.near = r.job; k.wake(); }
  };
  const up = (ev: PointerEvent) => {
    const d = k.drag; k.drag = null; cv.classList.remove("is-drag"); if (!d) return;
    const [, y] = pos(ev), p = d.p;
    if (d.moved && p) {
      const c = k.m.STAGES.indexOf(p.e.stage);
      if (p.dy > 46) arm(k, "reject", [p.e.id]);
      else if (p.e.next && p.x + p.dx + p.w > G.X[c + 1] - 2 && p.dx > 12) arm(k, "advance", [p.e.id]);
      k.wake(); return;
    }
    if (p) {
      if (ev.shiftKey || ev.ctrlKey) return toggleSel(k, p.e.id);
      if (S.row !== p.e.job) return openRow(k, p.e.job, p.e.id);
      if (S.focus === p.e.id && ev.detail >= 2) return closer(k);
      return focus(k, p.e.id);
    }
    const r = rowAt(k, y); if (r && r.job !== S.row) openRow(k, r.job);
  };
  const leave = () => { S.hover = null; k.wake(); };
  let wheelAt = 0;
  const wheel = (ev: WheelEvent) => {
    if (ev.target instanceof Element && ev.target.closest(scrollers)) return;
    ev.preventDefault(); const t = performance.now(); if (Math.abs(ev.deltaY) < 8 || t - wheelAt < 420) return; wheelAt = t;
    const [x, y] = pos(ev);
    if (ev.deltaY < 0) {
      const p = hit(k, x, y), r = rowAt(k, y);
      if (S.row == null) { if (r) openRow(k, r.job, p && p.e.job === r.job ? p.e.id : null); }
      else if (S.col == null && r && r.job === S.row) { const c = k.m.STAGES.findIndex((_s, i) => x >= G.X[i] && x < G.X[i + 1]); if (c >= 0) openCol(k, c); }
    } else if (!S.armed && (S.person || S.col != null || S.row != null)) back(k);
  };
  cv.addEventListener("pointerdown", down); cv.addEventListener("pointermove", move); cv.addEventListener("pointerup", up); cv.addEventListener("pointerleave", leave);
  board.addEventListener("wheel", wheel, { passive: false });
  return () => {
    cv.removeEventListener("pointerdown", down); cv.removeEventListener("pointermove", move); cv.removeEventListener("pointerup", up); cv.removeEventListener("pointerleave", leave);
    board.removeEventListener("wheel", wheel);
  };
}

/** The Abacus's own keys, while the canvas (or the dossier's title) has the focus. True = handled. */
export function abacusKey(k: Abacus, key: string): boolean {
  const S = k.S;
  if (key === "PageDown" || key === "PageUp") { walk(k, key === "PageDown" ? 1 : -1); return true; }
  const m = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[key];
  if (m && S.person) { if (m[1]) { walk(k, m[1]); return true; } return false; }
  if (m) { step(k, m[0], m[1]); return true; }
  if (key === "Enter") { closer(k); return true; }
  if (key === " " && S.focus) { toggleSel(k, S.focus); return true; }
  return false;
}
