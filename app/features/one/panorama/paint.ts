/*
 * The Panorama's paint, one full frame (ported verbatim in order and in number from the winner's
 * draw(): the sky, the scale, the mist, the people, the rules, the ridge, the trees, the water,
 * the cairns, the scores, the marks, the ghost, the names, the gutter, NOW, the brush, the masses
 * and the small range). Every string it draws is handed in by the caller (engine.words).
 */
import { face as F } from "../scene/palette.ts";
import { clamp, type Panorama } from "./engine.ts";
import type { Label, PanoColor, Pt } from "./types.ts";

export function drawRange(k: Panorama, now: number) {
  const { S, cx, C, LAY } = k; if (!LAY) return;
  const rgb = k.rgb;
  const w = S.w, h = S.h, y0 = S.water, p = k.cam.p, vw = k.viewW(), calm = k.calm, sx = k.sx, sy = k.sy, lift = k.lift;
  cx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
  let g = cx.createLinearGradient(0, 0, 0, y0); g.addColorStop(0, rgb("sky-1")); g.addColorStop(0.62, rgb("sky-2")); g.addColorStop(1, rgb("sky-3"));
  cx.fillStyle = g; cx.fillRect(0, 0, w, y0);
  g = cx.createLinearGradient(0, y0, 0, h); g.addColorStop(0, rgb("lake-1")); g.addColorStop(1, rgb("lake-2"));
  cx.fillStyle = g; cx.fillRect(0, y0, w, h - y0);

  /* the elevation scale: weeks, said in words */
  cx.font = F(400, 14); cx.textBaseline = "alphabetic"; cx.textAlign = "left"; cx.lineWidth = 1;
  const marksUp = [1, 3, 7, 14, 28, 42];
  marksUp.forEach((d) => { const y = Math.round(sy(d)) + 0.5; if (y < 118) return; cx.strokeStyle = rgb("ink", 0.1); cx.beginPath(); cx.moveTo(S.L - 8, y); cx.lineTo(vw, y); cx.stroke(); });

  /* the same people later, if nobody moves: a week out, then three days out */
  k.MIST.forEach((mm, i) => {
    cx.fillStyle = rgb(i ? "mist-1" : "mist-2");
    mm.forEach((pts) => {
      if (!pts.length) return;
      cx.beginPath(); cx.moveTo(sx(pts[0][0]) - 6, y0);
      pts.forEach((q) => { const X = sx(q[0]); cx.lineTo(X, sy(q[1])); cx.lineTo(X + p, sy(q[1])); });
      cx.lineTo(sx(pts[pts.length - 1][0]) + p + 6, y0); cx.fill();
    });
  });

  /* people */
  const snap = p < 1.95, gw = p < 1.95 ? p : p < 4 ? p - 0.5 : p < 12 ? p - 1 : p - Math.min(6, p * 0.16), rad = p > 9 ? Math.min(5, gw / 3) : 0;
  const ramp = (a: number, b: number, lo: PanoColor, hi: PanoColor) => { const r = cx.createLinearGradient(0, a, 0, b); r.addColorStop(0, rgb(lo)); r.addColorStop(1, rgb(hi)); return r; };
  const fills = { wait: ramp(y0, sy(12), "wait-lo", "wait-hi"), late: ramp(y0, sy(16), "late-lo", "late-hi"), clock: ramp(y0, sy(-14), "clock-lo", "clock-hi") };
  const bar = (q: Pt) => {
    const X = sx(q.x), up = q.el >= 0, hgt = Math.max(1.5, Math.abs(lift(q.el))), Y = up ? y0 - hgt : y0;
    if (snap) { const a = Math.round(X * S.dpr) / S.dpr, b = Math.max(a + 1 / S.dpr, Math.round((X + p) * S.dpr) / S.dpr); cx.fillRect(a, Y, b - a, hgt); return; }
    if (rad) { cx.beginPath(); cx.roundRect(X, Y, gw, hgt, up ? [rad, rad, 0, 0] : [0, 0, rad, rad]); cx.fill(); } else cx.fillRect(X, Y, gw, hgt);
  };
  const lo = -p - 4, hi = vw + 4;
  const vis = k.P.filter((q) => { if (q.fly || q.a < 0.03) return false; const X = sx(q.x); return X > lo && X < hi; });
  k.drawn = 0;
  (["clock", "late", "wait"] as const).forEach((kind) => {
    const mine = vis.filter((q) => q.side && k.kindOf(q) === kind);
    cx.fillStyle = rgb(kind === "clock" ? "dim-lake" : "dim");
    mine.forEach((q) => { if (q.lit < 1) { cx.globalAlpha = q.a; bar(q); } });
    cx.fillStyle = fills[kind];
    mine.forEach((q) => { if (q.lit > 0) { cx.globalAlpha = q.lit * q.a; bar(q); } });
    k.drawn += mine.length;
  });
  cx.globalAlpha = 1;

  /* one paper line a day through the lake, one a week through the rock */
  cx.strokeStyle = rgb("lake-2", 0.75); cx.lineWidth = 1.2; cx.beginPath();
  for (let d = 1; d <= 14; d++) { const y = Math.round(sy(-d)) + 0.5; cx.moveTo(S.L - 8, y); cx.lineTo(vw, y); }
  cx.stroke();
  cx.strokeStyle = rgb("paper", 0.5); cx.lineWidth = 1; cx.beginPath();
  for (const d of [1, 3, 7, 14, 21, 28, 35, 42, 49, 56]) { const y = Math.round(sy(d)) + 0.5; cx.moveTo(0, y); cx.lineTo(vw, y); }
  cx.globalCompositeOperation = "source-atop"; cx.stroke(); cx.globalCompositeOperation = "source-over";

  /* the ridge, drawn as an engraver would, only while people are too thin to have an edge of their own */
  if (p < 14) {
    cx.lineWidth = C.dark ? 1.8 : 1.3; cx.lineJoin = "round";
    LAY.mass.forEach((ms) => {
      ([["wait", "wait-hi"], ["late", "late-hi"]] as const).forEach(([kind, col]) => {
        const xs = vis.filter((q) => q.side > 0 && q.e.stage === ms.stage && k.kindOf(q) === kind && q.lit > 0.5).sort((a, b) => a.x - b.x);
        if (!xs.length) return;
        cx.strokeStyle = C.dark ? rgb(col) : rgb("ink", 0.72); cx.beginPath(); let prev: number | null = null;
        xs.forEach((q) => { const X = sx(q.x), Y = sy(q.el); if (prev == null || q.x - prev > 1.6) cx.moveTo(X, Y); else cx.lineTo(X, Y); cx.lineTo(X + p, Y); prev = q.x; });
        cx.stroke();
      });
    });
  }

  /* hired people stand on the shore: trees, because no clock runs for them */
  const tr = clamp(p * 1.15, 2.2, 9);
  const trees = vis.filter((q) => q.side === 0).sort((a, b) => b.tree - a.tree);
  trees.forEach((q) => {
    const X = sx(q.x) + tr, Y = y0 - (tr * 2.4 + 3) - q.tree * (tr * 1.9 + 1);
    cx.globalAlpha = q.a; cx.strokeStyle = cx.fillStyle = q.lit > 0.5 ? rgb("moss") : rgb("dim"); cx.lineWidth = Math.max(1, tr * 0.28);
    if (p > 4 || q.tree === 0) { cx.beginPath(); cx.moveTo(X, Y); cx.lineTo(X, y0); cx.stroke(); }
    cx.beginPath(); cx.arc(X, Y, tr, 0, 7); cx.fill();
  });
  k.drawn += trees.length;
  cx.globalAlpha = 1;

  /* the waterline is NOW */
  cx.fillStyle = rgb("coral"); cx.fillRect(0, y0 - 1, vw, 2);

  /* a workspace record among demo ones carries a cairn (decision 7: only when demo records exist) */
  if (k.m.demoCount > 0) vis.forEach((q) => {
    if (q.e.demo || q.lit < 0.5) return;
    const [X, Y] = k.tip(q), r = p > 14 ? 4.5 : 2.6;
    cx.beginPath(); cx.arc(X, Y, r + 1.6, 0, 7); cx.fillStyle = rgb("paper"); cx.fill(); cx.beginPath(); cx.arc(X, Y, r, 0, 7); cx.fillStyle = rgb("ink"); cx.fill();
  });

  /* scores, once a column is wide enough to hold one at full size */
  if (p >= 25) {
    cx.font = F(600, 14); cx.textAlign = "center";
    vis.forEach((q) => {
      if (q.side === 0 || q.lit < 0.5) return;
      const X = sx(q.x) + gw / 2, big = Math.abs(lift(q.el)) > 24; cx.fillStyle = q.side < 0 && big ? rgb("paper") : rgb("ink");
      const y = q.side > 0 ? (big ? y0 - 8 : sy(q.el) - 6) : big ? y0 + 18 : sy(q.el) + 17;
      cx.fillText(q.e.score == null ? "—" : String(q.e.score), X, y);
    });
  }

  /* selection, focus, hover */
  if (S.sel) {
    cx.strokeStyle = rgb("ink"); cx.lineWidth = 2;
    S.sel.forEach((id) => {
      const q = k.pOf.get(id); if (!q || q.a < 0.1) return; const [, Y] = k.tip(q); cx.fillStyle = rgb("ink");
      if (p < 6) cx.fillRect(sx(q.x), Y - 5, gw, 4); else { cx.beginPath(); cx.roundRect(sx(q.x) - 1, Math.min(Y, y0), gw + 2, Math.abs(Y - y0), 4); cx.stroke(); }
    });
  }
  [S.hover, S.focus].forEach((id, i) => {
    const q = id ? k.pOf.get(id) : undefined; if (!q || q.fly || q.a < 0.1) return; const [X, Y] = k.tip(q), col = i ? "ink" : "k-quiet";
    cx.fillStyle = rgb(col); cx.strokeStyle = rgb(col);
    if (q.side) {
      cx.lineWidth = 2; cx.beginPath();
      const x1 = sx(q.x) - 1, ww = Math.max(3, gw + 2), top = Math.min(Y, y0) - 1, hh = Math.max(4, Math.abs(Y - y0) + 2);
      if (p < 8) cx.fillRect(X - 1.25, top, 2.5, hh); else { cx.roundRect(x1, top, ww, hh, rad + 1); cx.stroke(); }
    } else { cx.lineWidth = 2; cx.beginPath(); cx.arc(X, Y, tr + 3, 0, 7); cx.stroke(); }
  });

  drawGhost(k, now, false); // the arc runs behind the names, its due date in front
  drawLabels(k);
  drawGhost(k, now, true);
  drawFlights(k, now);

  /* the scale's words, over a clean gutter */
  if (p > k.fitP * 1.05) {
    const sky = cx.createLinearGradient(0, 0, 0, y0); sky.addColorStop(0, rgb("sky-1")); sky.addColorStop(0.62, rgb("sky-2")); sky.addColorStop(1, rgb("sky-3"));
    const lake = cx.createLinearGradient(0, y0, 0, h); lake.addColorStop(0, rgb("lake-1")); lake.addColorStop(1, rgb("lake-2"));
    for (let i = 0; i < 9; i++) { const x = i ? S.L - 16 + (i - 1) * 3 : 0, ww = i ? 3 : S.L - 16; cx.globalAlpha = i ? 1 - i / 9 : 1; cx.fillStyle = sky; cx.fillRect(x, 0, ww, y0 - 1); cx.fillStyle = lake; cx.fillRect(x, y0 + 1, ww, h - y0); }
    cx.globalAlpha = 1;
  }
  const W = k.words;
  cx.font = F(400, 14); cx.textAlign = "left"; cx.fillStyle = rgb("k-quiet");
  marksUp.forEach((d, i) => { const y = sy(d); if (y > 124) cx.fillText(W.scaleUp[i], 24, y + 5); });
  cx.fillText(W.in1wk, 24, sy(-7) + 5); cx.fillText(W.in2wk, 24, sy(-14) + 5);
  cx.font = F(700, 14); cx.fillStyle = rgb("coral"); cx.beginPath(); cx.roundRect(18, y0 - 11, 44, 22, C.dark ? 11 : 4); cx.fill();
  cx.fillStyle = rgb(C.dark ? "paper" : "white"); cx.fillText(S.t > 0.02 ? W.plusDays(Math.round(S.t)) : W.now, 25, y0 + 5);
  if (S.brush) {
    cx.fillStyle = rgb("ink", 0.08); cx.strokeStyle = rgb("ink", 0.6); cx.lineWidth = 1;
    const x = Math.min(S.brush.x0, S.brush.x1), ww = Math.abs(S.brush.x1 - S.brush.x0);
    cx.fillRect(x, S.brush.up ? 118 : y0, ww, S.brush.up ? y0 - 118 : 14.6 * S.kd);
  }
  placeMasses(k); drawMini(k);
  void calm;
}

/* ------------------------------------------------------------------ the ghost: what an act will do */
function drawGhost(k: Panorama, now: number, plate: boolean) {
  const { S, cx, C } = k, G = S.armed?.ghost; if (!G || !S.armed) return;
  const rgb = k.rgb, armed = S.armed, off = -(now / 40) % 12;
  G.forEach((o, i) => {
    const q = k.pOf.get(o.id); if (!q || (plate && (i || o.gone))) return; const [X, Y] = k.tip(q);
    cx.setLineDash([5, 4]); cx.lineDashOffset = k.calm ? 0 : off; cx.lineWidth = 2;
    if (o.gone) { cx.strokeStyle = rgb("coral-ink"); cx.beginPath(); cx.roundRect(k.sx(q.x) - 3, Math.min(Y, S.water) - 3, Math.max(7, k.gwNow() + 6), Math.abs(Y - S.water) + 6, 4); cx.stroke(); }
    else {
      const X2 = k.sx(o.x) + k.gwNow() / 2, y2 = S.water, dep = Math.abs(k.lift(o.el)); cx.strokeStyle = rgb("moss");
      const top = Math.min(Y, S.water - 60) - Math.min(120, Math.abs(X2 - X) * 0.22) - (i % 5) * 4;
      if (!plate && (G.length < 40 || i % 3 === 0)) { cx.beginPath(); cx.moveTo(X, Y); cx.bezierCurveTo(X, Math.max(126, top), X2, Math.max(126, top), X2, y2); cx.stroke(); }
      cx.setLineDash([3, 3]); cx.fillStyle = rgb("moss", 0.22); const ww = Math.max(5, k.gwNow());
      if (plate) cx.setLineDash([]);
      else if (o.el < 0) { cx.fillRect(X2 - ww / 2, y2, ww, dep); cx.strokeRect(X2 - ww / 2, y2, ww, dep); }
      else { cx.beginPath(); cx.arc(X2, y2 - 12, 7, 0, 7); cx.fill(); cx.stroke(); }
      if (plate) {
        const t = o.el < 0 ? k.words.due(k.fmt.fmtDate(k.m.NOW - o.el * k.m.DAY)) : k.words.hiredNoClock; cx.font = F(600, 14);
        const tw = cx.measureText(t).width + 16, tx = clamp(X2 - tw / 2, S.L, k.viewW() - tw - 6), ty = o.el < 0 ? y2 + dep + 6 : y2 - 46;
        armed.plate = { x0: tx - 4, x1: tx + tw + 4, y0: ty - 2, y1: ty + 25 };
        cx.fillStyle = rgb("moss"); cx.beginPath(); cx.roundRect(tx, ty, tw, 23, C.dark ? 11 : 3); cx.fill();
        cx.fillStyle = rgb(C.dark ? "paper" : "white"); cx.textAlign = "left"; cx.fillText(t, tx + 8, ty + 16);
      }
    }
    cx.setLineDash([]);
  });
}

function drawFlights(k: Panorama, now: number) {
  const { S, cx } = k, rgb = k.rgb;
  k.P.forEach((q) => {
    if (!q.fly) return;
    const u = clamp((now - q.fly.t) / q.fly.ms, 0, 1), e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
    const X1 = k.sx(q.fly.x), Y1 = k.sy(q.fly.el), X2 = k.sx(q.tx) + k.gwNow() / 2, Y2 = S.water, top = Math.max(126, Math.min(Y1, Y2 - 60) - Math.min(120, Math.abs(X2 - X1) * 0.22));
    const m = 1 - e, bx = m * m * m * X1 + 3 * m * m * e * X1 + 3 * m * e * e * X2 + e * e * e * X2, by = m * m * m * Y1 + 3 * m * m * e * top + 3 * m * e * e * top + e * e * e * Y2;
    cx.fillStyle = rgb("moss"); cx.beginPath(); cx.arc(bx, by, 6, 0, 7); cx.fill(); cx.strokeStyle = rgb("paper"); cx.lineWidth = 2; cx.stroke();
    if (u > 0.9) { cx.strokeStyle = rgb("moss", (1 - u) * 8); cx.beginPath(); cx.ellipse(X2, Y2, (u - 0.9) * 260, (u - 0.9) * 60, 0, 0, 7); cx.stroke(); }
  });
}

/* ------------------------------------------------------------------ the names, as the solver placed them */
function drawLabels(k: Panorama) {
  const { S, cx, C } = k, rgb = k.rgb, vw = k.viewW(); cx.textBaseline = "alphabetic";
  const one = (l: Label, strong: boolean, part?: 1 | 2) => {
    const q = k.pOf.get(l.id); if (!q || q.fly || q.a < 0.2) return; const [X, Y] = k.tip(q); if (X < S.L - 24 || X > vw + 10) return;
    const kind = k.kindOf(q), x = l.flip ? X - 5 - l.wn - l.wt - 6 : X + 5, y = l.y;
    cx.globalAlpha = l.a;
    if (part !== 2) { cx.strokeStyle = strong ? rgb("ink") : rgb("ink", 0.34); cx.lineWidth = strong ? 1.6 : 1; cx.beginPath(); cx.moveTo(X, Y + (l.up ? -1 : 1)); cx.lineTo(X, l.up ? y + 1 : y + 20); cx.stroke(); }
    if (part === 1) { cx.globalAlpha = 1; return; }
    if (strong) { cx.fillStyle = rgb("ink"); cx.beginPath(); cx.roundRect(l.flip ? x - 7 : X - 0.8, y, l.wn + l.wt + 18, 21, C.dark ? 10 : 3); cx.fill(); }
    else { cx.fillStyle = rgb(l.up ? "sky-2" : "lake-1", k.cam.p > 16 || S.armed ? 0.96 : 0.7); cx.fillRect(x - 2, y + 2, l.wn + l.wt + 4, 17); }
    cx.textAlign = "left"; cx.font = F(600, 14); cx.fillStyle = strong ? rgb("paper") : rgb("ink"); cx.fillText(q.e.name, x + 2, y + 15.5);
    if (l.tail) { cx.fillStyle = strong ? rgb("paper", 0.82) : kind === "wait" ? rgb("coral-ink") : kind === "late" ? rgb("late-ink") : rgb("k-quiet"); cx.fillText(l.tail, x + 2 + l.wn + 6, y + 15.5); }
    cx.globalAlpha = 1;
  };
  ([1, 2] as const).forEach((part) => k.labels.forEach((l) => { if (l.id !== S.focus && l.id !== S.hover) one(l, false, part); }));
  /* what the pointer or the keyboard is on is always named, even where no lane was free */
  [S.hover, S.focus].forEach((id) => {
    if (!id) return; const l = k.labels.find((z) => z.id === id && !z.off); if (l) return one({ ...l, a: 1 }, true);
    const q = k.pOf.get(id); if (!q || !q.ta) return; const t = k.tailOf(q), [wn, wt] = k.widthOf(q.e, t), [X, Y] = k.tip(q), up = q.side >= 0;
    one({ id, y: up ? Math.max(6, Y - 30) : Math.min(S.h - 60, Y + 9), flip: X + wn + wt + 30 > vw ? 1 : 0, wn, wt, tail: t, up, a: 1, off: false }, true);
  });
}

/* ------------------------------------------------------------------ the names of the mountains and the small range */
function placeMasses(k: Panorama) {
  const root = k.massRoot, LAY = k.LAY; if (!root || !LAY || k.massEls.length !== LAY.mass.length) return;
  const vw = k.viewW(), S = k.S; let run: { el: HTMLElement; on: boolean; w: number; c: number }[] = [];
  const meta = (el: HTMLElement) => { let o = k.massW.get(el); if (!o) { o = { w: 0 }; k.massW.set(el, o); } return o; };
  for (let go = 0; go < 2; go++) {
    run = LAY.mass.map((m, i) => {
      const el = k.massEls[i], mm = meta(el), a = k.sx(m.x0), b = k.sx(m.x1), on = b > S.L + 20 && a < vw - 20;
      if (!mm.w) mm.w = el.offsetWidth;
      return { el, on, w: mm.w, c: clamp((Math.max(a, S.L) + Math.min(b, vw - 8)) / 2, S.L + mm.w / 2 - 14, vw - mm.w / 2 - 6) };
    }).filter((o) => { o.el.style.visibility = o.on ? "" : "hidden"; return o.on; });
    const clash = run.some((o, i) => i && o.c - o.w / 2 < run[i - 1].c + run[i - 1].w / 2 - 14), tight = root.classList.contains("is-tight");
    const roomy = run.every((o, i) => !i || o.c - run[i - 1].c > ((meta(o.el).full || 170) + (meta(run[i - 1].el).full || 170)) / 2 + 16);
    if (!tight) run.forEach((o) => { meta(o.el).full = o.w; });
    if (clash && !tight) { root.classList.add("is-tight"); k.massEls.forEach((m) => { meta(m).w = 0; }); }
    else if (tight && roomy) { root.classList.remove("is-tight"); k.massEls.forEach((m) => { meta(m).w = 0; }); }
    else break;
  }
  run.forEach((o) => { o.el.style.transform = "translateX(" + Math.round(o.c - o.w / 2) + "px)"; });
}

function drawMini(k: Panorama) {
  const { cam, mx, S, LAY } = k, rgb = k.rgb; if (!LAY || cam.p <= k.fitP * 1.05) return;
  const vw = k.viewW(), h = 32, L = 24, w = vw - 48, kk = w / LAY.total;
  mx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0); mx.clearRect(0, 0, S.w, h); mx.fillStyle = rgb("paper", 0.92); mx.fillRect(0, 0, vw, h);
  const tone: Record<string, PanoColor> = { wait: "wait-hi", late: "dial-amber", clock: "clock-lo", hired: "moss" };
  k.P.forEach((q) => {
    if (!q.ta) return; mx.fillStyle = q.lit < 0.5 ? rgb("dim") : rgb(tone[k.kindOf(q)]);
    const X = L + q.x * kk, y = 23;
    if (q.side > 0) { const hh = Math.max(1, Math.min(20, q.el * 0.9)); mx.fillRect(X, y - hh, Math.max(1, kk), hh); }
    else if (q.side < 0) mx.fillRect(X, y, Math.max(1, kk), -q.el * 0.45);
    else mx.fillRect(X, y - 4 - q.tree * 3, 2, 2);
  });
  const half = k.avail() / 2 / cam.p, a = L + (cam.c - half) * kk, b = L + (cam.c + half) * kk;
  mx.strokeStyle = rgb("ink"); mx.lineWidth = 2; mx.strokeRect(clamp(a, 2, vw), 2, Math.max(10, b - a), h - 4);
}
