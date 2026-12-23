/*
 * Where every bead sits (the winner's layout()): rows and columns are two lists of edges, and every
 * bead is placed from them, so a level is only a different set of edges and nobody leaves their
 * wire. Closed, a busy wire is a heavier wire; open, the wire takes what its people need.
 */
import { byNeed, type Person } from "../model/model.ts";
import type { Abacus } from "./engine.ts";
import { atGate, openIndex } from "./rows.ts";

export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

export function seatAll(k: Abacus, jump?: boolean) {
  const S = k.S, G = k.G, ROWS = k.ROWS, ST = k.m.STAGES, sixth = ST.length, W = k.words;
  const n = ROWS.length, open = openIndex(k);
  const tapeW = S.tape && !S.person && (open < 0 || S.w >= 1500) ? Math.round(clamp(S.w * 0.29, 366, 412)) : 0;
  G.LW = Math.round(clamp(S.w * 0.208, 262, 350)); G.x1 = S.w - 14 - tapeW; G.y1 = S.h - 10;
  const top = G.y0 + G.beam, bot = G.y1 - G.foot, H = bot - top;
  /* rows */
  const base = Math.max(15.2, (H / n) * 0.8), mass = ROWS.map((q) => Math.pow(q.all.length, 0.55)), massAll = mass.reduce((a, b) => a + b, 0), slack = Math.max(0, H - base * n);
  const even = ROWS.map((_, i) => (base * n > H ? H / n : base + (slack * mass[i]) / massAll));
  const low = S.col != null && H < 760, thin = S.person || low ? Math.max(3.4, H * 0.0046) : Math.max(4.6, H * 0.0068);
  const hs = ROWS.map((_, i) => (open < 0 ? even[i] : i === open ? 0 : !S.person && Math.abs(i - open) <= (low ? 1 : 2) ? 17 : thin));
  if (open >= 0) {
    const most = H - hs.reduce((a, b) => a + b, 0), q = ROWS[open];
    const big = S.col != null ? Math.ceil((q.cells[S.col].rest.length + q.cells[S.col].gate.length) / 3) : Math.max(...q.cells.map((c) => c.gate.length + (c.rest.length ? 2 : 0)));
    const need = S.person ? most : clamp(big * 24 + 70, Math.min(most, S.col != null ? 470 : 372), most);
    hs[open] = need; const spare = most - need;
    if (spare > 1) { const kk = hs.reduce((a, _h, i) => a + (i === open ? 0 : 1), 0); hs.forEach((h, i) => { if (i !== open) hs[i] = h + spare / kk; }); }
  }
  G.tY = [top]; hs.forEach((h, i) => G.tY.push(G.tY[i] + h));
  const Ho = open >= 0 ? hs[open] : 0, R = open >= 0 ? ROWS[open] : null;
  /* columns */
  const L = G.x0 + G.LW, room = G.x1 - 12 - L, maxN = ST.map((_, c) => Math.max(...ROWS.map((r) => r.cells[c].rest.length + r.cells[c].gate.length), 1));
  const PAD = 24, PH = 24; let ws: number[];
  if (S.col != null) { const side = Math.max(76, room * 0.066); ws = ST.map((_, c) => (c === S.col ? 0 : side)); ws[S.col] = room - ws.reduce((a, b) => a + b, 0); }
  else if (R) {
    const cap = Math.max(4, Math.floor((Ho - 76) / PH)), cols = R.cells.map((c, i) => (i === sixth - 1 ? 0 : Math.max(1, Math.ceil(c.gate.length / cap)))), hired = 112;
    let pw = (room - hired) / cols.reduce((a, b) => a + b, 0);
    while (pw < 160 && Math.max(...cols) > 1) {
      const mx = Math.max(...cols); let pick = -1;
      cols.forEach((kk, i) => { if (kk === mx && (pick < 0 || R.cells[i].gate.length < R.cells[pick].gate.length)) pick = i; });
      cols[pick]--; pw = (room - hired) / cols.reduce((a, b) => a + b, 0);
    }
    const cappd = Math.min(pw, 300); ws = cols.map((kk) => (kk ? kk * cappd : hired)); const left = room - ws.reduce((a, b) => a + b, 0); ws = ws.map((w) => w + left / sixth);
  } else {
    const floors = maxN.map((_, c) => { const f = Math.min(138, (room - 90) / (sixth - 1) - 0.5); return c === sixth - 1 ? Math.min(f, 104) : f; });
    let pitch = (room - PAD * sixth) / maxN.reduce((a, b) => a + b, 0); const fixed = maxN.map(() => false);
    for (let it = 0; it < 4; it++) {
      let used = 0, sum = 0;
      maxN.forEach((mm, c) => { if (mm * pitch + PAD < floors[c]) fixed[c] = true; if (fixed[c]) used += floors[c]; else sum += mm; });
      if (sum) pitch = (room - used - PAD * fixed.filter((f) => !f).length) / sum;
    }
    ws = maxN.map((mm, c) => (fixed[c] ? floors[c] : mm * pitch + PAD)); const over = room - ws.reduce((a, b) => a + b, 0); ws = ws.map((w) => w + over / sixth);
  }
  G.tX = [L]; ws.forEach((w, i) => G.tX.push(G.tX[i] + w));
  /* the pitch every closed wire shares */
  const pitchOf = (c: number) => Math.min(S.col === c ? 15 : 12, (ws[c] - PAD) / maxN[c]);
  k.notes = [];
  const seat = (e: Person, x: number, y: number, w: number, h: number, plate?: boolean) => { const p = k.bOf.get(e.id); if (!p) return; p.tx = x; p.ty = y; p.tw = w; p.th = h; p.plate = !!plate; p.ta = 1; p.seen = true; };
  k.B.forEach((p) => { p.seen = false; });
  ROWS.forEach((r, ri) => r.cells.forEach((c, ci) => {
    const x = G.tX[ci], w = ws[ci], y = G.tY[ri], h = hs[ri];
    if (ri !== open) {
      const pt = pitchOf(ci), bw = Math.max(1.6, pt - (pt > 4 ? 1 : 0.3)), bh = h < 9 ? Math.max(2, h - 1.4) : Math.min(h - 4, 9 + pt * 1.5), yy = y + (h - bh) / 2, end = x + w - 9;
      c.rest.forEach((e, kk) => { const last = ci === sixth - 1; seat(e, last ? end - (c.rest.length - kk) * pt : x + 7 + kk * pt, yy, bw, bh); });
      c.gate.forEach((e, kk) => seat(e, end - (c.gate.length - kk) * pt, yy, bw, bh));
      return;
    }
    if (S.col === ci) {
      const all = c.gate.concat(c.rest).sort((a, b) => (S.sort === "score" ? (b.score ?? -1) - (a.score ?? -1) : Number(atGate(b)) - Number(atGate(a)) || byNeed(a, b)));
      const per = Math.max(3, Math.floor((h - 40) / PH)), kk = Math.max(1, Math.ceil(all.length / per)), pw = Math.min(340, (w - 20) / kk);
      all.forEach((e, j) => seat(e, x + 8 + Math.floor(j / per) * pw, y + 34 + (j % per) * PH, pw - 7, PH - 3, true));
      k.notes.push({ x: x + 10, y: y + 23, t: W.colNote(all.length, k.m.label(ST[ci]), S.sort === "score") }); r.per = per; return;
    }
    /* an open wire: names for those at the gate, a rack of beads for those at rest */
    const narrow = S.col != null, order = c.gate.slice().sort(byNeed), rb = narrow ? 7 : 9, perR = Math.max(1, Math.floor((w - 20) / rb)), rackRows = Math.ceil(c.rest.length / perR), rackH = c.rest.length ? rackRows * 18 + 24 : 0;
    const per = Math.max(1, Math.floor((h - 34 - rackH) / PH)), named = !narrow && order.length ? Math.min(Math.max(1, Math.floor((w - 14) / 148)), Math.ceil(order.length / per)) : 0, cap = named * per, pw = named ? Math.min((w - 16) / named, 320) : 0;
    const shown = order.slice(0, cap), extra = order.slice(cap);
    shown.forEach((e, j) => seat(e, x + w - 8 - (Math.floor(j / per) + 1) * pw + 3, y + 30 + (j % per) * PH, pw - 6, PH - 3, true));
    const rack = extra.concat(c.rest), rr = Math.ceil(rack.length / perR), y2 = y + h - 8 - rr * 18;
    rack.forEach((e, j) => seat(e, x + 10 + (j % perR) * rb, y2 + Math.floor(j / perR) * 18, rb - 1.5, 15));
    if (!narrow) {
      if (order.length) k.notes.push({ x: x + 10, y: y + 20, t: W.atGate(order.length, extra.length) }); else if (ci < sixth - 1) k.notes.push({ x: x + 10, y: y + 20, t: W.nobodyAtGate });
      if (c.rest.length) k.notes.push({ x: x + 10, y: y2 - 8, t: ci === sixth - 1 ? W.hired(c.rest.length) : W.atRest(c.rest.length) }); else if (ci === sixth - 1) k.notes.push({ x: x + 10, y: y + 20, t: W.noneHired });
    }
  }));
  k.B.forEach((p) => { if (!p.seen) p.ta = 0; if (jump) { p.x = p.tx; p.y = p.ty; p.w = p.tw; p.h = p.th; p.a = p.ta; } });
  if (jump || G.X.length !== G.tX.length || G.Y.length !== G.tY.length) { G.X = G.tX.slice(); G.Y = G.tY.slice(); }
  /* the DOM boxes, for React's next render (the winner's placeDom) */
  const y = open >= 0 ? G.tY[open] : 0;
  k.boxes = {
    tapeW, legendShort: !!tapeW && S.w < 1500, legendW: G.x1 - G.x0 - 24, sayW: G.LW - 30, sayH: G.beam - 12,
    card: open >= 0 ? { top: y + 3, height: Ho - 6, width: G.LW - 16 } : null,
    dossier: open >= 0 && S.person ? { left: G.x0 + G.LW + 4, top: y + 6, height: Ho - 12, width: G.x1 - 14 - G.x0 - G.LW - 4 } : null,
  };
  k.moveDom(); k.wake();
}
