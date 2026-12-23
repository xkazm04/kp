// "All 1000 in one view" (the owner's must-keep), for the Abacus: the frame stamps every live person
// as a bead in its first frame, at 1,000 and at 10,000, one wire per role. And decision 6: a missing
// score is written in steel, never in the weak tone (the contest fixture holds no unscored person,
// so the fidelity contract cannot see this; the seeded sample holds ~4%). Headless: a recording canvas.
import { memoryDoors } from "../acts/memory.ts";
import { fixtureReads } from "../frame/reads.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFormat } from "../model/format.ts";
import { createOneModel } from "../model/model.ts";
import { sampleSnapshot } from "../model/sample.ts";
import { tokenKey } from "../scene/palette.ts";
import { Abacus } from "./engine.ts";
import { ask, openCol, openRow } from "./moves.ts";
import { drawAbacus } from "./paint.ts";
import { ABA_VARS, type AbaCanvasWords, type AbaPalette } from "./types.ts";

/** A 2D context that records each string it draws with the fill it was drawn in, and nothing else. */
function recorder() {
  const texts: [string, unknown][] = [];
  const base: Record<string | symbol, unknown> = {
    canvas: null,
    measureText: (s: string) => ({ width: s.length * 7 }),
    createLinearGradient: () => ({ addColorStop: () => undefined }),
    fillText: (s: string) => { texts.push([String(s), base.fillStyle]); },
  };
  const ctx = new Proxy(base, { get: (t, p) => (p in t ? t[p] : () => undefined), set: (t, p, v) => { t[p] = v; return true; } });
  return { ctx, texts };
}
function canvas(ctx: unknown, w: number, h: number) {
  const rect = { left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 };
  const el: object = { width: 0, height: 0, getContext: () => ctx, getBoundingClientRect: () => rect, classList: { add() {}, remove() {}, toggle() {} } };
  return el as HTMLCanvasElement;
}
/** Every token a different grey, so a fill names the token it came from. */
const palette = (): AbaPalette => {
  const out: Record<string, unknown> = { dark: false };
  ABA_VARS.forEach((v, i) => { out[tokenKey(v)] = [i + 1, i + 1, i + 1]; });
  return out as AbaPalette;
};
const ink = (token: string) => { const i = ABA_VARS.findIndex((v) => tokenKey(v) === token); return `rgb(${i + 1},${i + 1},${i + 1})`; };
const words: AbaCanvasWords = {
  colNote: (n, s) => n + " at " + s, atGate: (n, b) => n + " at the gate" + (b ? ", " + b + " below" : ""), nobodyAtGate: "Nobody at the gate",
  atRest: (n) => n + " at rest", hired: (n) => n + " hired", noneHired: "None hired", left: (d) => d + " left", over: (d) => d + " over",
  dShort: (d) => Math.round(d) + " d", today: (t) => "today " + t, ready: "ready", mail: (s) => s, real: "real", due: (d) => "due " + d, days: (n) => n + " d", hiredGhost: "hired",
};

globalThis.requestAnimationFrame ??= () => 0;
globalThis.cancelAnimationFrame ??= () => undefined;

function make(n: number) {
  const m = createOneModel(sampleSnapshot(n)), main = recorder(), root: object = {};
  const k = new Abacus({
    model: m, fmt: createFormat("en", m.TZ, m.NOW), canvas: canvas(main.ctx, 1440, 846), root: root as HTMLElement, words,
    hooks: { changed: () => undefined, doors: memoryDoors, reads: fixtureReads, focus: () => undefined, reducedMotion: () => true, palette, makeCanvas: () => canvas(recorder().ctx, 0, 0) },
  });
  k.S.w = 1440; k.S.h = 846;
  ask(k, "needs");
  k.size(1440, 846, 1);
  return { m, k, main };
}

for (const n of [1000, 10000]) {
  test(`${n} people: the first frame stamps every one of them, one wire per role`, () => {
    const { m, k } = make(n);
    drawAbacus(k, 0);
    assert.equal(k.drawn, m.entries.length, "every live person is a bead");
    assert.equal(k.ROWS.length, new Set(m.entries.map((e) => e.job)).size, "one wire per role");
    assert.equal(k.ROWS.reduce((s, r) => s + r.all.length, 0), m.entries.length, "nobody is on two wires, nobody on none");
    k.stop();
  });
}

test("decision 6: a missing score is written in steel, not in the weak tone", () => {
  const { m, k, main } = make(1000);
  const e = m.entries.find((x) => x.score == null && m.STAGES.indexOf(x.stage) < m.STAGES.length - 1);
  assert.ok(e, "the seeded sample holds an unscored person");
  openRow(k, e.job, e.id); openCol(k, m.STAGES.indexOf(e.stage));
  k.S.focus = null; // the person in hand is drawn in paper on ink; the question is the plain plate
  k.layout(true);
  main.texts.length = 0;
  drawAbacus(k, 0);
  const dashes = main.texts.filter(([s]) => s === "—");
  assert.ok(dashes.length > 0, "the unscored person's plate writes a dash for the score");
  for (const [, fill] of dashes) {
    assert.equal(fill, ink("steel"), "the dash is steel");
    assert.notEqual(fill, ink("coral-ink"), "never the weak score's coral");
  }
  k.stop();
});
