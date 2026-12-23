/*
 * The Abacus, painted (the winner's draw, stamp, bead, plate, ghost): one frame of turned wood with
 * felt let into it, a wire per role, a gate per stage, a bead per person. Beads are painted once per
 * look and size, then stamped: a thousand stamps a frame is cheap, a thousand paths is not.
 *
 * One deliberate departure (decision 6): a missing score is written in steel, not in the weak tone.
 */
import { stateOf, type Person } from "../model/model.ts";
import { face as F } from "../scene/palette.ts";
import type { Abacus } from "./engine.ts";
import { openIndex } from "./rows.ts";
import { clamp } from "./seats.ts";
import type { AbaColor, Bead } from "./types.ts";

type Look = "wait" | "late" | "clock" | "hired" | "dim";
const kindOf = (e: Person): Exclude<Look, "dim"> => { const s = stateOf(e); return s === "book" ? "wait" : s; };
const mailState = (m: { bounced: boolean; status: string }) => (m.bounced ? "bounced" : m.status === "queued" ? "queued" : m.status === "failed" ? "failed" : "sent");

function box(cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) { cx.beginPath(); cx.roundRect(x, y, Math.max(0, w), Math.max(0, h), Math.max(0, r)); }

function stamp(k: Abacus, a: Look, real: number, cal: number, lit: number, w: number, h: number): HTMLCanvasElement {
  const key = a + real + cal + lit + "|" + w + "|" + h, S = k.S, rgb = k.rgb, C = k.C;
  let c = k.stamps.get(key); if (c) return c; if (k.stamps.size > 900) k.stamps.clear();
  c = k.hooks.makeCanvas(); c.width = Math.ceil((w + 2) * S.dpr); c.height = Math.ceil((h + 2) * S.dpr);
  const o = c.getContext("2d"); if (!o) return c;
  const r = Math.min(w / 2, h / 2), rr = (x: number, y: number, ww: number, hh: number, q: number) => { o.beginPath(); o.roundRect(x, y, Math.max(0, ww), Math.max(0, hh), Math.max(0, q)); o.fill(); };
  o.scale(S.dpr, S.dpr); o.translate(1, 1);
  o.fillStyle = rgb(("b-" + a + "-d") as AbaColor); rr(0, 0, w, h, r); if (w > 2.4) { o.fillStyle = rgb(("b-" + a) as AbaColor); rr(0, 0, Math.max(1, w * 0.72), h, r); }
  if (w > 4 && h > 8) { o.fillStyle = rgb(C.dark ? "ink" : "white", C.dark ? 0.34 : 0.5); o.fillRect(w * 0.24, h * 0.18, Math.max(0.8, w * 0.16), h * 0.42); }
  if (cal && h > 8) { o.fillStyle = rgb("felt"); rr(w * 0.2, h * 0.36, w * 0.6, h * 0.28, 1.5); }
  if (real && h > 3) { o.fillStyle = rgb("ink", lit ? 1 : 0.45); o.fillRect(-0.6, h * 0.5 - Math.max(1, h * 0.12), w + 1.2, Math.max(1.6, h * 0.24)); }
  k.stamps.set(key, c); return c;
}
/** Banded: a workspace record among demo records (decision 7: only when demo records exist). */
const realOf = (k: Abacus, e: Person) => (k.m.demoCount > 0 && !e.demo ? 1 : 0);

function bead(k: Abacus, p: Pick<Bead, "e" | "x" | "y" | "w" | "h" | "a" | "dx" | "dy" | "lit">, look: Look) {
  const cx = k.cx, S = k.S, lit = p.lit > 0.5, w = Math.max(1, Math.round(p.w * 2) / 2), h = Math.max(1, Math.round(p.h * 2) / 2);
  const c = stamp(k, lit ? look : "dim", realOf(k, p.e), lit && p.e.waiting && p.e.gate === "calendar" ? 1 : 0, lit ? 1 : 0, w, h);
  if (p.a < 1) cx.globalAlpha = Math.max(0, p.a);
  cx.drawImage(c, p.x + p.dx - 1, p.y + p.dy - 1, c.width / S.dpr, c.height / S.dpr);
  if (p.a < 1) cx.globalAlpha = 1;
}
function fit(k: Abacus, e: Person, w: number) {
  const key = e.id + "|" + Math.round(w), had = k.nameFit.get(key); if (had != null) return had;
  let t = e.name;
  if (k.cx.measureText(t).width > w) { const s = e.name.split(" "); t = s[0][0] + ". " + s.slice(1).join(" "); while (k.cx.measureText(t).width > w * 1.14 && t.length > 5) t = t.slice(0, -2) + "…"; }
  k.nameFit.set(key, t); return t;
}
export function tailOf(k: Abacus, e: Person): string {
  const key = k.S.ask?.key, W = k.words, f = k.fmt;
  if (key === "interviews" && e.invite?.slotAt) { const t = Date.parse(e.invite.slotAt); return f.dayKey(t) === f.dayKey(k.m.NOW) ? W.today(f.fmtTime(t)) : f.fmtDay(t); }
  if (key === "outbox" && e.mail.length) return W.mail(mailState(e.mail[0]));
  if (key === "letters" && e.held) return e.letter ? W.ready : e.held.state;
  const s = stateOf(e);
  return s === "clock" ? W.left(W.dShort((e.limit ?? 0) - e.raw)) : s === "late" ? W.over(W.dShort(e.raw - (e.limit ?? 0))) : s === "hired" ? "" : W.dShort(e.raw);
}
const scoreInk = (s: number | null): AbaColor => (s == null ? "steel" : s >= 75 ? "moss" : s >= 50 ? "late-ink" : "coral-ink");

function plate(k: Abacus, p: Bead, look: Look) {
  const cx = k.cx, rgb = k.rgb, C = k.C, S = k.S;
  const x = p.x + p.dx, y = p.y + p.dy, { w, h } = p, lit = p.lit > 0.5, t = clamp((w - 60) / 60, 0, 1), on = S.focus === p.e.id, sel = S.sel.has(p.e.id), e = p.e;
  cx.globalAlpha = p.a; cx.fillStyle = on ? rgb("ink") : sel ? rgb("k-select") : rgb("k-raised"); box(cx, x, y, w, h, C.dark ? 8 : 5); cx.fill();
  cx.lineWidth = on || sel ? 2 : C.dark ? 1.6 : 1; cx.strokeStyle = on || sel ? rgb("ink") : look === "wait" && lit ? rgb("coral") : rgb("k-rule-strong"); cx.stroke();
  const b = { ...p, x: x + 6, y: y + 3, dx: 0, dy: 0, w: 7, h: h - 6 }; bead(k, b, look);
  if (on && realOf(k, e)) { cx.strokeStyle = rgb("paper"); cx.lineWidth = 1; box(cx, b.x - 1, b.y - 1, 9, b.h + 2, 4.5); cx.stroke(); }
  if (t > 0) {
    cx.globalAlpha = p.a * t * (lit ? 1 : 0.62); cx.textBaseline = "middle"; const my = y + h / 2 + 0.5; let rx = x + w - 8;
    cx.textAlign = "right"; cx.font = F(700, 14); cx.fillStyle = on ? rgb("paper") : rgb(scoreInk(e.score)); cx.fillText(e.score == null ? "—" : String(e.score), rx, my); rx -= 25;
    if (w > 206) { const s = tailOf(k, e); cx.font = F(400, 14); cx.fillStyle = on ? rgb("paper", 0.8) : look === "wait" ? rgb("coral-ink") : rgb("k-quiet"); cx.fillText(s, rx, my); rx -= cx.measureText(s).width + 8; }
    // a long surname is set a touch narrower rather than cut
    cx.textAlign = "left"; cx.font = F(on || look === "wait" ? 600 : 500, 14); cx.fillStyle = on ? rgb("paper") : rgb("ink"); cx.fillText(fit(k, e, rx - x - 19), x + 19, my, Math.max(1, rx - x - 19));
  }
  cx.globalAlpha = 1; cx.textBaseline = "alphabetic";
}

export function drawAbacus(k: Abacus, now: number) {
  const cx = k.cx, rgb = k.rgb, C = k.C, S = k.S, G = k.G, ROWS = k.ROWS, ST = k.m.STAGES, sixth = ST.length, drag = k.drag;
  const { x0, y0, x1, y1 } = G, L = G.X[0], top = G.Y[0], bot = G.Y[G.Y.length - 1], open = openIndex(k);
  cx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0); cx.clearRect(0, 0, S.w, S.h);
  /* the frame, one piece of wood, with the felt let into it */
  if (C.dark) { cx.fillStyle = rgb("paper"); box(cx, x0 + 4, y0 + 4, x1 - x0, y1 - y0, 16); cx.fill(); }
  const g = cx.createLinearGradient(0, y0, 0, y1); g.addColorStop(0, rgb("wood")); g.addColorStop(1, rgb("wood-2"));
  cx.fillStyle = g; box(cx, x0, y0, x1 - x0, y1 - y0, C.dark ? 16 : 12); cx.fill(); cx.lineWidth = C.dark ? 2 : 1.2; cx.strokeStyle = rgb("wood-line"); cx.stroke();
  cx.fillStyle = rgb("felt"); box(cx, x0 + 9, top - 4, x1 - x0 - 18, bot - top + 8, 7); cx.fill(); cx.lineWidth = 1; cx.strokeStyle = rgb("wood-line", C.dark ? 0.6 : 0.8); cx.stroke();
  cx.save(); box(cx, x0 + 9, top - 4, x1 - x0 - 18, bot - top + 8, 7); cx.clip();
  if (open >= 0) {
    cx.fillStyle = rgb("felt-2"); cx.fillRect(x0 + 9, G.Y[open], x1 - x0 - 18, G.Y[open + 1] - G.Y[open]);
    cx.fillStyle = rgb("wood-line", 0.55); cx.fillRect(x0 + 9, G.Y[open] - 0.5, x1 - x0 - 18, 1); cx.fillRect(x0 + 9, G.Y[open + 1] - 0.5, x1 - x0 - 18, 1);
  }
  /* the wires; an open one unwinds into strands, one for each line of names */
  ROWS.forEach((r, i) => {
    const a = G.Y[i], h = G.Y[i + 1] - a; cx.strokeStyle = rgb("wire", i === open ? 0.34 : h < 9 ? 0.45 : 0.9); cx.lineWidth = 1; cx.beginPath();
    if (i === open) { for (let y = a + 40; y < a + h - 8; y += 24) { cx.moveTo(L, Math.round(y) + 0.5); cx.lineTo(x1 - 10, Math.round(y) + 0.5); } }
    else { const y = Math.round(a + h / 2) + 0.5; cx.moveTo(L, y); cx.lineTo(x1 - 10, y); if (S.near === r.job && h > 9) { cx.stroke(); cx.strokeStyle = rgb("ink"); cx.beginPath(); cx.moveTo(L, y); cx.lineTo(x1 - 10, y); } }
    cx.stroke();
  });
  cx.restore();
  /* the gates */
  const A = S.armed && S.armed.plan.kind === "advance" ? S.armed.plan.people : [];
  for (let c = 0; c <= sixth - 1; c++) {
    const X = c === 0 ? L - 5 : G.X[c] - 5.5;
    const post = (a: number, b: number, col: AbaColor) => { cx.fillStyle = rgb(col); box(cx, X, a, 5, b - a, 2.5); cx.fill(); };
    const lifted = c ? A.filter((e) => ST.indexOf(e.stage) === c - 1).map((e) => ROWS.findIndex((r) => r.job === e.job)) : [];
    if (!lifted.length) { post(top - 3, bot + 3, "wood-2"); cx.strokeStyle = rgb("wood-line", 0.7); cx.lineWidth = 1; cx.stroke(); }
    else {
      let y = top - 3;
      [...new Set(lifted)].sort((a, b) => a - b).forEach((ri) => {
        const pe = A.find((e) => e.job === ROWS[ri].job && ST.indexOf(e.stage) === c - 1), p = pe ? k.bOf.get(pe.id) : undefined; if (!p) return;
        const mid = ri === open ? p.y + p.h / 2 : (G.Y[ri] + G.Y[ri + 1]) / 2, half = ri === open ? 15 : Math.max(5, (G.Y[ri + 1] - G.Y[ri]) / 2);
        post(y, mid - half, "wood-2"); cx.fillStyle = rgb("moss"); box(cx, X - 1, mid - half - 3, 7, 4, 2); cx.fill(); box(cx, X - 1, mid + half - 1, 7, 4, 2); cx.fill(); y = mid + half;
      });
      post(y, bot + 3, "wood-2");
    }
  }
  ghostLines(k, now);
  /* beads */
  const late: Bead[] = [];
  k.drawn = 0;
  k.B.forEach((p) => { if (p.a < 0.02) return; k.drawn++; if (p.plate || p.w > 40 || (drag && drag.p === p) || p.fall) late.push(p); else bead(k, p, kindOf(p.e)); });
  late.forEach((p) => (p.w > 24 ? plate(k, p, kindOf(p.e)) : bead(k, p, kindOf(p.e))));
  if (open >= 0 && !S.person) {
    cx.font = F(400, 14); cx.textAlign = "left"; cx.fillStyle = rgb("k-quiet");
    const settled = Math.abs(G.Y[open + 1] - G.tY[open + 1]) < 6 && G.X.every((v, i) => Math.abs(v - G.tX[i]) < 6);
    if (settled) k.notes.forEach((o) => cx.fillText(o.t, o.x, o.y));
  }
  S.sel.forEach((id) => { const p = k.bOf.get(id); if (p && p.w < 24 && p.a > 0.5) { cx.strokeStyle = rgb("ink"); cx.lineWidth = 1.6; box(cx, p.x - 1.5, p.y - 1.5, p.w + 3, p.h + 3, 4); cx.stroke(); } });
  /* whoever the pointer or the keys are on is named */
  [S.hover, S.focus].forEach((id) => {
    const p = id ? k.bOf.get(id) : undefined; if (!p || p.a < 0.5 || p.w > 60 || S.person || (drag && drag.moved)) return;
    const e = p.e, on = id === S.focus; cx.strokeStyle = rgb("ink"); cx.lineWidth = 2; box(cx, p.x - 2, p.y - 2, p.w + 4, p.h + 4, Math.min(6, p.w / 2 + 2)); cx.stroke();
    const s2 = k.m.label(e.stage) + " · " + tailOf(k, e) + (realOf(k, e) ? " · " + k.words.real : "");
    cx.font = F(600, 14); const a = cx.measureText(e.name).width, sc = e.score == null ? "—" : String(e.score), b = cx.measureText(sc).width; cx.font = F(400, 14);
    const c = cx.measureText(s2).width, ww = a + b + c + 36, xx = clamp(p.x + p.w / 2 - ww / 2, G.X[0], x1 - ww - 12), yy = p.y - 34 < top - 24 ? p.y + p.h + 8 : p.y - 33;
    cx.fillStyle = rgb(on ? "ink" : "k-raised"); box(cx, xx, yy, ww, 26, C.dark ? 10 : 6); cx.fill(); cx.strokeStyle = rgb("ink"); cx.lineWidth = 1.4; cx.stroke();
    cx.textAlign = "left"; cx.fillStyle = rgb(on ? "paper" : "ink"); cx.font = F(600, 14); cx.fillText(e.name, xx + 10, yy + 18); cx.fillText(sc, xx + 18 + a, yy + 18); cx.font = F(400, 14); cx.fillText(s2, xx + 26 + a + b, yy + 18);
  });
  ghost(k, now);
}

function ghostLines(k: Abacus, now: number) {
  const A = k.S.armed, cx = k.cx, rgb = k.rgb, G = k.G, ST = k.m.STAGES; if (!A || (A.plan.kind !== "advance" && A.plan.kind !== "reject")) return;
  const dash = k.calm ? 0 : -(now / 40) % 12;
  if (A.plan.kind === "reject") { // the way down runs behind the names and comes out under the column
    const floor = G.Y[k.ROWS.findIndex((r) => r.job === k.S.row) + 1] || G.y1 - 20; cx.strokeStyle = rgb("coral-ink"); cx.lineWidth = 2;
    A.plan.people.forEach((e) => {
      const p = k.bOf.get(e.id); if (!p || p.w <= 40) return; const X = p.x + p.w - 22, Y = floor - 8;
      cx.setLineDash([5, 4]); cx.lineDashOffset = dash; cx.beginPath(); cx.moveTo(X, p.y + p.h + 3); cx.lineTo(X, Y); cx.stroke(); cx.setLineDash([]);
      cx.beginPath(); cx.moveTo(X - 6, Y - 7); cx.lineTo(X, Y); cx.lineTo(X + 6, Y - 7); cx.stroke();
    });
    return;
  }
  cx.strokeStyle = rgb("moss"); cx.lineWidth = 2; cx.setLineDash([5, 4]); cx.lineDashOffset = dash;
  A.plan.people.forEach((e) => { const p = k.bOf.get(e.id); if (!p) return; const y = p.y + p.h / 2; cx.beginPath(); cx.moveTo(p.x + p.w + 2, y); cx.lineTo(G.X[ST.indexOf(e.stage) + 1] + 5, y); cx.stroke(); });
  cx.setLineDash([]);
}
function ghost(k: Abacus, now: number) {
  const A = k.S.armed, cx = k.cx, rgb = k.rgb, G = k.G, ST = k.m.STAGES, W = k.words; if (!A) return; const off = k.calm ? 0 : -(now / 40) % 12;
  A.plan.people.forEach((e, i) => {
    const p = k.bOf.get(e.id); if (!p) return; const c = ST.indexOf(e.stage); cx.lineWidth = 2; cx.setLineDash([5, 4]); cx.lineDashOffset = off;
    if (A.plan.kind === "advance") {
      const X = G.X[c + 1] + 5, y = p.y + p.h / 2, bw = p.w > 40 ? Math.min(p.w, G.X[c + 2] - X - 8) : p.w;
      cx.strokeStyle = rgb("moss"); cx.fillStyle = rgb("felt"); box(cx, X, p.y, Math.max(6, bw), p.h, p.w > 40 ? 5 : p.w / 2); cx.fill(); cx.fillStyle = rgb("moss", 0.2); cx.fill(); cx.stroke();
      if (p.w > 40 && bw > 60) {
        const lim = e.next ? k.m.CAD[e.next] ?? null : null; cx.setLineDash([]); cx.font = F(600, 14); cx.fillStyle = rgb("moss"); cx.textAlign = "left"; cx.textBaseline = "middle";
        const t = lim != null ? W.due(k.fmt.fmtDate(k.m.NOW + lim * k.m.DAY)) : W.hiredGhost, t2 = cx.measureText(t).width > bw - 14 ? (lim != null ? W.days(lim) : W.hiredGhost) : t;
        cx.fillText(t2, X + 8, y + 0.5); cx.textBaseline = "alphabetic";
      }
    } else if (A.plan.kind === "reject") {
      cx.strokeStyle = rgb("coral-ink"); box(cx, p.x - 3, p.y - 3, p.w + 6, p.h + 6, 6); cx.stroke(); if (p.w > 40) { cx.setLineDash([]); return; }
      cx.beginPath(); cx.moveTo(p.x + p.w / 2, p.y + p.h + 5); cx.lineTo(p.x + p.w / 2, Math.min(G.y1 - 20, p.y + p.h + 60)); cx.stroke(); cx.setLineDash([]);
      const yy = Math.min(G.y1 - 16, p.y + p.h + 64);
      if (i < 12) { cx.beginPath(); cx.moveTo(p.x + p.w / 2 - 5, yy - 7); cx.lineTo(p.x + p.w / 2, yy); cx.lineTo(p.x + p.w / 2 + 5, yy - 7); cx.stroke(); }
    }
    cx.setLineDash([]);
  });
}
