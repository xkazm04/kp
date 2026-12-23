/*
 * The landform: where every person stands on the range, in units of one person per column.
 * Pure (ported from the winner's layout()): the same people and the same day always give the same
 * range, so the mist (+3 and +7 days) and the ghost of an act are the same function asked again.
 */
import type { OneModel, Person } from "../model/model.ts";
import type { Mass, Seat } from "./types.ts";

type Item = { e: Person; el: number; raw?: number };

/**
 * @param t     days the sun has moved past now
 * @param over  "what if they had already moved": id → the stage they would stand in, or gone
 * @param gapPx the valley between two stages, in people
 */
export function layoutRange(m: OneModel, people: readonly Person[], t: number, over: Map<string, { stage?: string; gone?: boolean }> | null, gapPx: number) {
  const at = new Map<string, Seat>();
  const mass: Mass[] = [];
  const groups = m.STAGES.map((s) => ({ s, wait: [] as Item[], late: [] as Item[], clock: [] as Item[], hired: [] as Item[] }));
  const gi = new Map(groups.map((g) => [g.s, g]));
  people.forEach((e) => {
    if (e.rejected) return;
    const o = over?.get(e.id);
    if (o?.gone) return;
    const stage = o?.stage ?? e.stage;
    const lim = m.CAD[stage] ?? null;
    const raw = (o ? 0 : e.raw) + t;
    const g = gi.get(stage);
    if (!g) return;
    if (lim == null) g.hired.push({ e, el: 0, raw });
    else if (e.waiting && !o) g.wait.push({ e, el: raw });
    else if (raw >= lim) g.late.push({ e, el: raw - lim });
    else g.clock.push({ e, el: raw - lim });
  });
  const id = (a: Item, b: Item) => (a.e.id < b.e.id ? -1 : 1);
  let cur = 0;
  groups.forEach((g, i) => {
    g.wait.sort((a, b) => a.el - b.el || id(a, b));
    g.late.sort((a, b) => b.el - a.el || id(a, b));
    g.clock.sort((a, b) => a.el - b.el || id(a, b)); // most time left first: the middle of the lake
    g.hired.sort((a, b) => (a.raw ?? 0) - (b.raw ?? 0) || id(a, b));
    const nA = g.wait.length + g.late.length, nB = g.clock.length, cols = Math.ceil(g.hired.length / 3), HC = 3;
    const w = Math.max(nA, nB, Math.ceil(cols * HC), 8), x0 = cur, c = x0 + w / 2;
    let a = Math.round(c - nA / 2);
    g.wait.concat(g.late).forEach((o) => { at.set(o.e.id, { x: a++, el: o.el, side: 1 }); });
    const b0 = Math.round(c - nB / 2), mid = Math.floor((nB - 1) / 2);
    g.clock.forEach((o, j) => {
      const off = j === 0 ? 0 : (j % 2 ? 1 : -1) * Math.ceil(j / 2);
      at.set(o.e.id, { x: b0 + mid + off, el: o.el, side: -1 });
    });
    g.hired.forEach((o, j) => {
      const col = Math.floor(j / 3), r = j % 3;
      at.set(o.e.id, { x: x0 + col * HC + (r % 2 ? HC * 0.5 : 0), el: 0, side: 0, tree: r });
    });
    mass.push({
      stage: g.s, x0, x1: x0 + w, c, nWait: g.wait.length, nLate: g.late.length, nClock: nB, nHired: g.hired.length,
      peak: Math.max(g.wait.length ? g.wait[g.wait.length - 1].el : 0, g.late.length ? g.late[0].el : 0),
    });
    cur += w + (i < groups.length - 1 ? gapPx : 0);
  });
  return { at, mass, total: cur, peak: Math.max(...mass.map((x) => x.peak), 10) };
}
