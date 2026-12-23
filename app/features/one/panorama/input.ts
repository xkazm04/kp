/*
 * The hand on the range (ported from the winner's events): point, drag to pan, Shift-drag to
 * select a slope, wheel to zoom about the pointer, drag the small range to travel. Keys arrive
 * through keys.ts (one keymap), never a listener of the lens's own.
 */
import { clamp, MAXP, type Panorama } from "./engine.ts";
import { closer, focus, neighbour, walk } from "./moves.ts";
import type { Pt } from "./types.ts";

function hitLabel(k: Panorama, x: number, y: number): Pt | null {
  for (const l of k.labels) {
    if (l.off) continue;
    const q = k.pOf.get(l.id); if (!q) continue;
    const [X] = k.tip(q), x0 = l.flip ? X - 11 - l.wn - l.wt : X + 5;
    if (x > x0 && x < x0 + l.wn + l.wt + 8 && y > l.y && y < l.y + 21) return q;
  }
  return null;
}
export function hit(k: Panorama, x: number, y: number): Pt | null {
  const up = y <= k.S.water + 3, p = k.cam.p; let best: Pt | null = null, bd = 1e9;
  for (const q of k.P) {
    if (!q.ta || q.fly) continue; const [X, Y] = k.tip(q); let d: number;
    if (q.side === 0) { if (!up) continue; d = Math.hypot(X - x, Y - y); if (d > 14) continue; }
    else { if ((q.side > 0) !== up) continue; d = Math.abs(X - x); if (d > Math.max(p, 5)) continue; }
    if (d < bd) { bd = d; best = q; }
  }
  return best ?? hitLabel(k, x, y);
}

/** Wires the canvas, the view and the small range; returns the detach. */
export function attachInput(k: Panorama, view: HTMLElement): () => void {
  const cv = k.cv, mini = k.mini, S = k.S;
  let drag: { x: number; y: number; c: number; moved: boolean } | null = null;
  const pos = (ev: { clientX: number; clientY: number }): [number, number] => { const r = cv.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
  const down = (ev: PointerEvent) => {
    const [x, y] = pos(ev); cv.setPointerCapture(ev.pointerId);
    drag = { x, y, c: k.camGoal().c, moved: false };
    if (ev.shiftKey) S.brush = { x0: x, x1: x, up: y <= S.water };
  };
  const move = (ev: PointerEvent) => {
    const [x, y] = pos(ev);
    if (drag) {
      if (Math.abs(x - drag.x) > 4) drag.moved = true;
      if (S.brush) { S.brush.x1 = x; k.wake(); return; }
      if (drag.moved) { cv.classList.add("is-drag"); k.setCam({ p: k.cam.p, c: drag.c - (x - drag.x) / k.cam.p }); }
      return;
    }
    const q = hitLabel(k, x, y) ?? hit(k, x, y), id = q ? q.e.id : null;
    cv.classList.toggle("is-over", !!q);
    if (id !== S.hover) { S.hover = id; k.wake(); }
  };
  const up = (ev: PointerEvent) => {
    const [x, y] = pos(ev), d = drag; drag = null; cv.classList.remove("is-drag");
    if (S.brush) {
      const b = S.brush; S.brush = null; const a = Math.min(b.x0, b.x1), z = Math.max(b.x0, b.x1), want = S.ask?.ids;
      const ids = k.P.filter((q) => q.ta && q.side && (q.side > 0) === b.up && k.tip(q)[0] >= a && k.tip(q)[0] <= z && (!want || want.has(q.e.id))).map((q) => q.e.id);
      if (ids.length > 1) { S.sel = new Set(ids); S.armed = null; k.emit(); k.solveSoon(); }
      k.wake(); return;
    }
    if (!d || d.moved) { if (d?.moved) k.emit(); return; }
    const q = hitLabel(k, x, y) ?? hit(k, x, y);
    if (q) {
      if (ev.shiftKey || ev.ctrlKey) { S.sel = S.sel ?? new Set(); if (S.sel.has(q.e.id)) S.sel.delete(q.e.id); else S.sel.add(q.e.id); k.emit(); k.wake(); }
      else if (S.focus === q.e.id && ev.detail >= 2) closer(k);
      else focus(k, q.e.id);
    }
  };
  const leave = () => { if (S.hover) { S.hover = null; k.wake(); } };
  const dbl = (ev: MouseEvent) => { const [x, y] = pos(ev); if (!hit(k, x, y)) k.zoomBy(2.4, x); };
  const wheel = (ev: WheelEvent) => {
    ev.preventDefault(); const [x] = pos(ev), g = k.camGoal(), m = ev.deltaMode ? 30 : 1;
    if (Math.abs(ev.deltaX) > Math.abs(ev.deltaY) || ev.shiftKey) { const d = (ev.deltaX || ev.deltaY) * m; k.setCam({ p: k.cam.p, c: k.cam.c + d / k.cam.p }); return; }
    const p = clamp(g.p * Math.exp(-ev.deltaY * m * 0.0022), k.fitP, MAXP), at = g.c + (x - S.L - k.avail() / 2) / g.p;
    k.fly({ p, c: at - (at - g.c) * (g.p / p) }, 170);
  };
  let miniDrag = false;
  const goMini = (e2: PointerEvent) => { const r = mini.getBoundingClientRect(); k.setCam({ p: k.cam.p, c: ((e2.clientX - r.left - 24) / (k.viewW() - 48)) * (k.LAY?.total ?? 0) }); };
  const miniDown = (ev: PointerEvent) => { goMini(ev); mini.setPointerCapture(ev.pointerId); miniDrag = true; };
  const miniMove = (ev: PointerEvent) => { if (miniDrag) goMini(ev); };
  const miniUp = () => { miniDrag = false; };
  cv.addEventListener("pointerdown", down); cv.addEventListener("pointermove", move); cv.addEventListener("pointerup", up);
  cv.addEventListener("pointerleave", leave); cv.addEventListener("dblclick", dbl);
  view.addEventListener("wheel", wheel, { passive: false });
  mini.addEventListener("pointerdown", miniDown); mini.addEventListener("pointermove", miniMove); mini.addEventListener("pointerup", miniUp);
  return () => {
    cv.removeEventListener("pointerdown", down); cv.removeEventListener("pointermove", move); cv.removeEventListener("pointerup", up);
    cv.removeEventListener("pointerleave", leave); cv.removeEventListener("dblclick", dbl);
    view.removeEventListener("wheel", wheel);
    mini.removeEventListener("pointerdown", miniDown); mini.removeEventListener("pointermove", miniMove); mini.removeEventListener("pointerup", miniUp);
  };
}

/** The range's own keys, while the canvas (or the page behind it) has the focus. True = handled. */
export function rangeKey(k: Panorama, key: string, shift: boolean): boolean {
  const S = k.S;
  if (key === "ArrowLeft") neighbour(k, -1, shift);
  else if (key === "ArrowRight") neighbour(k, 1, shift);
  else if (key === "ArrowDown") walk(k, 1);
  else if (key === "ArrowUp") walk(k, -1);
  else if (key === "+" || key === "=") { const v = S.focus ? k.LAY?.at.get(S.focus) : undefined; k.zoomBy(1.8, v ? clamp(k.sx(v.x, k.camGoal()), 0, k.viewW()) : null); }
  else if (key === "-" || key === "_") k.zoomBy(1 / 1.8);
  else if (key === "0") k.fly(k.fitCam());
  else if (key === "Enter") closer(k);
  else return false;
  return true;
}
