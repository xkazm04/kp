/*
 * Names in the sky: the lane solver (ported from the winner's solve()). The sky and the lake are
 * ruled into 21px lanes of 4px cells: 1 = a name is here, 2 = somebody's leader passes, 3 = an
 * obstacle (the headline, the sun, the legend, the keys card, the ghost's plate). Each name climbs
 * from the rock under it to the lowest lane that is free along its whole width and whose leader
 * crosses no name. It runs on a timer (≤10 Hz while the view moves), never inside a frame.
 */
import { clamp, type Panorama } from "./engine.ts";
import type { Label, Pt } from "./types.ts";

type Box = { x0: number; x1: number; y0: number; y1: number };

export function solve(k: Panorama) {
  const { S, LAY } = k; if (!LAY || !S.w) return;
  k.levelWater(false);
  const goal = k.camGoal(), vw = k.viewW(), zoomed = goal.p > k.fitP * 1.05, want = S.preview || (S.ask && S.ask.ids);
  const kGoal = S.kT, W0 = S.waterT, yOf = (el: number) => W0 - k.lift(el, kGoal), gw = k.gwNow();
  const place = (q: Pt): [number, number] => {
    if (q.side === 0) { const tr = clamp(goal.p * 1.15, 2.2, 9); return [S.L + k.avail() / 2 + (q.tx - goal.c) * goal.p + tr, W0 - (tr * 2.4 + 3) - q.tree * (tr * 1.9 + 1)]; }
    return [S.L + k.avail() / 2 + (q.tx - goal.c) * goal.p + Math.min(gw, goal.p) / 2, yOf(q.tel)];
  };
  const terrU = new Float32Array(Math.ceil(vw) + 2).fill(W0), terrD = new Float32Array(Math.ceil(vw) + 2).fill(W0);
  const inView: { q: Pt; X: number; Y: number }[] = [];
  k.P.forEach((q) => {
    if (!q.ta) return; const [X, Y] = place(q); if (X < S.L - 4 || X > vw - 6) return; inView.push({ q, X, Y });
    const pad = goal.p >= 25 && q.side && Math.abs(k.lift(q.tel, kGoal)) <= 24 ? 20 : 0;
    const a = Math.max(0, Math.floor(X - goal.p / 2)), b = Math.min(terrU.length - 1, Math.ceil(X + goal.p / 2));
    for (let i = a; i <= b; i++) { if (q.side >= 0) { if (Y - pad < terrU[i]) terrU[i] = Y - pad; } else if (Y + pad > terrD[i]) terrD[i] = Y + pad; }
  });
  const byId = new Map(inView.map((v) => [v.q.e.id, v]));
  const list: typeof inView = [], seen = new Set<string>(), push = (id: string) => { const v = byId.get(id); if (v && !seen.has(id)) { seen.add(id); list.push(v); } };
  if (S.focus) push(S.focus);
  if (S.sel) S.sel.forEach(push);
  if (S.preview) S.preview.forEach(push); else if (S.ask) S.ask.order.forEach(push);
  if (!want || goal.p > 12) {
    const rest = inView.filter((v) => !seen.has(v.q.e.id) && (v.q.side > 0 || goal.p > 7) && (v.q.side !== 0 || goal.p > 12));
    rest.sort((a, b) => Number(b.q.side > 0) - Number(a.q.side > 0) || Math.abs(b.q.tel) - Math.abs(a.q.tel));
    rest.forEach((v) => push(v.q.e.id));
  }
  const cap = goal.p > 12 ? 90 : zoomed ? 46 : Math.round(vw / 34);
  const LH = 21, Q = 4, topY = 6, botY = S.h - (zoomed ? 84 : 58), nx = Math.ceil(vw / Q) + 2;
  const laneY = (n: number, up: boolean) => (up ? W0 - 6 - (n + 1) * LH : W0 + 6 + n * LH);
  const out: Omit<Label, "a" | "off">[] = [];
  const nUp = Math.floor((W0 - 6 - topY) / LH), nDn = Math.max(0, Math.floor((botY - W0 - 6) / LH));
  const grid = [new Uint8Array(nx * Math.max(1, nUp)), new Uint8Array(nx * Math.max(1, nDn))];
  const cell = (x: number) => clamp(Math.floor(x / Q), 0, nx - 1);
  const block = (r: Box) => {
    for (const up of [true, false]) for (let n = 0; n < (up ? nUp : nDn); n++) {
      const y = laneY(n, up);
      if (y < r.y1 && y + LH > r.y0) grid[up ? 0 : 1].fill(3, n * nx + cell(r.x0), n * nx + cell(r.x1) + 1);
    }
  };
  const v = k.cv.getBoundingClientRect();
  const rectOf = (el: HTMLElement): Box => { const r = el.getBoundingClientRect(); return { x0: r.left - v.left - 8, x1: r.right - v.left + 8, y0: r.top - v.top - 4, y1: r.bottom - v.top + 4 }; };
  k.hooks.obstacles().forEach((el) => { if (el && el.offsetParent) block(rectOf(el)); });
  if (S.armed?.plate) block(S.armed.plate);
  /* the lowest lane that clears the rock under each cell */
  const floorU = new Uint8Array(nx), floorD = new Uint8Array(nx);
  for (let i = 0; i < nx; i++) {
    let u = W0, d = W0;
    for (let j = i * Q; j < i * Q + Q && j < terrU.length; j++) { if (terrU[j] < u) u = terrU[j]; if (terrD[j] > d) d = terrD[j]; }
    floorU[i] = u < W0 ? Math.max(0, Math.ceil((W0 - 6 - u) / LH)) : 0; floorD[i] = d > W0 ? Math.max(0, Math.ceil((d - W0 - 6) / LH)) : 0;
  }
  const passes = goal.p >= 18 ? 2 : 1, got = new Set<(typeof inView)[number]>(), tryMax = 260;
  for (let pass = 0; pass < passes; pass++) {
    let tried = 0;
    for (const vv of list) {
      if (out.length >= cap || tried > tryMax) break; if (got.has(vv)) continue; tried++;
      const q = vv.q, tail = k.tailOf(q), [wn, wt] = k.widthOf(q.e, tail), wd = wn + wt + 6, up = q.side >= 0, g = grid[up ? 0 : 1], N = up ? nUp : nDn, fl = up ? floorU : floorD, xc = cell(vv.X);
      let hit: { n: number; a: number; b: number; flip: number; y0: number; base: number } | null = null;
      for (const flip of vv.X + 6 + wd < vw - 6 ? [0, 1] : [1]) {
        const x0 = flip ? vv.X - 5 - wd : vv.X + 5, x1 = x0 + wd; if (flip && x0 < S.L - 10) continue;
        const a = cell(x0 - 3), b = cell(x1 + 3); let n0 = 0; for (let i = a; i <= b; i++) if (fl[i] > n0) n0 = fl[i];
        /* climb: stop as soon as this person's own leader would cut through a name */
        for (let n = Math.max(n0, 0), base = fl[xc]; n < N; n++) {
          if (hit && n >= hit.n) break; let ok = true;
          for (let i = a; i <= b; i++) if (g[n * nx + i] & (pass ? 1 : 3)) { ok = false; break; }
          if (!ok) continue;
          for (let m = Math.min(base, n); m < n; m++) { const c = g[m * nx + xc]; if (c === 3 || (!pass && c & 1)) { ok = false; break; } }
          if (ok) { hit = { n, a, b, flip, y0: laneY(n, up), base }; break; }
        }
      }
      if (!hit && q.e.id === S.focus) {
        const flip = vv.X + wd + 12 > vw ? 1 : 0, x0 = flip ? vv.X - 5 - wd : vv.X + 5, n = clamp(fl[xc], 0, Math.max(0, N - 1));
        hit = { n, a: cell(x0 - 3), b: cell(x0 + wd + 3), flip, y0: laneY(n, up), base: n };
      }
      if (!hit) continue; got.add(vv);
      for (let i = hit.a; i <= hit.b; i++) g[hit.n * nx + i] |= 1;
      for (let m = Math.min(hit.base, hit.n); m < hit.n; m++) g[m * nx + xc] |= 2;
      out.push({ id: q.e.id, y: hit.y0, flip: hit.flip, wn, wt, tail, up });
    }
  }
  const old = new Map(k.labels.filter((l) => !l.off).map((l) => [l.id, l])), next: Label[] = [];
  out.forEach((n) => {
    const o = old.get(n.id);
    if (o && o.flip === n.flip && Math.abs(o.y - n.y) < 1) { Object.assign(o, n); old.delete(n.id); next.push(o); }
    else next.push({ ...n, a: k.calm ? 1 : 0, off: false });
  });
  old.forEach((o) => { o.off = true; next.push(o); });
  k.labels.filter((l) => l.off && !next.includes(l)).forEach((l) => next.push(l));
  k.labels = next;
  k.placed = out.length;
}
