/*
 * The wires: one per role, each cut into five cells by the stage gates, each cell split into those
 * at rest and those pressing the gate (ported from the winner's buildRows). The most waited-on wire
 * comes first; an open wire freezes the order so nothing jumps under the reader's hand.
 */
import { stateOf, type Person } from "../model/model.ts";
import type { Abacus } from "./engine.ts";
import type { Row } from "./types.ts";

/** Needs a hand: waits on you, or is past the stage's limit. */
export const atGate = (e: Person) => e.waiting || (e.limit != null && e.raw >= e.limit);
export const count = (xs: Person[], f: (e: Person) => boolean) => xs.reduce((n, e) => n + (f(e) ? 1 : 0), 0);

export function buildRows(k: Abacus) {
  const ST = k.m.STAGES, m = new Map<string, Row>(), want = k.S.ask?.ids ?? null;
  k.m.entries.forEach((e) => {
    let r = m.get(e.job);
    if (!r) m.set(e.job, (r = { job: e.job, all: [], cells: ST.map(() => ({ rest: [], gate: [] })), wait: 0, late: 0, n: 0, i: 0 }));
    r.all.push(e); r.cells[ST.indexOf(e.stage)][atGate(e) ? "gate" : "rest"].push(e);
  });
  const rows = [...m.values()];
  rows.forEach((r) => {
    r.wait = count(r.all, (e) => e.waiting); r.late = count(r.all, (e) => stateOf(e) === "late"); r.n = want ? count(r.all, (e) => want.has(e.id)) : r.wait;
    r.cells.forEach((c) => {
      c.rest.sort((a, b) => a.raw - b.raw || (a.id < b.id ? -1 : 1));
      c.gate.sort((a, b) => Number(a.waiting) - Number(b.waiting) || (a.waiting ? a.raw - b.raw : a.raw - (a.limit ?? 0) - (b.raw - (b.limit ?? 0))) || (a.id < b.id ? -1 : 1));
    });
  });
  const o = k.S.order;
  rows.sort((a, b) => (o ? (o.get(a.job) ?? 99) - (o.get(b.job) ?? 99) : 0) || b.n - a.n || b.wait - a.wait || b.all.length - a.all.length || (a.job < b.job ? -1 : 1));
  rows.forEach((r, i) => { r.i = i; });
  k.ROWS = rows;
}

/** An open wire keeps its place while the reader works in it. */
export const freeze = (k: Abacus) => { k.S.order = new Map(k.ROWS.map((r, i) => [r.job, i])); };
export const openIndex = (k: Abacus) => (k.S.row != null ? k.ROWS.findIndex((r) => r.job === k.S.row) : -1);
