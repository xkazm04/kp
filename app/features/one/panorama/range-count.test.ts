// "All 1000 in one view" (the owner's must-keep): the range draws every live person in its first
// frame, at 1,000 and at 10,000, and says nothing it was not handed in words. Headless: the engine
// runs on a recording canvas, so this holds the count without a browser.
import { memoryDoors } from "../acts/memory.ts";
import { fixtureReads } from "../frame/reads.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFormat } from "../model/format.ts";
import { createOneModel } from "../model/model.ts";
import { sampleSnapshot } from "../model/sample.ts";
import { tokenKey } from "../scene/palette.ts";
import { Panorama } from "./engine.ts";
import { drawRange } from "./paint.ts";
import { solve } from "./lanes.ts";
import { PANO_VARS, type PanoCanvasWords, type PanoPalette } from "./types.ts";

/** A 2D context that records the strings it is asked to draw and does nothing else. */
function recorder() {
  const texts: string[] = [];
  const base: Record<string | symbol, unknown> = {
    canvas: null,
    measureText: (s: string) => ({ width: s.length * 7 }),
    createLinearGradient: () => ({ addColorStop: () => undefined }),
    fillText: (s: string) => { texts.push(String(s)); },
  };
  const ctx = new Proxy(base, { get: (t, p) => (p in t ? t[p] : () => undefined), set: (t, p, v) => { t[p] = v; return true; } });
  return { ctx, texts };
}
function canvas(ctx: unknown, w: number, h: number) {
  const rect = { left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 };
  const el: object = { width: 0, height: 0, getContext: () => ctx, getBoundingClientRect: () => rect, classList: { add() {}, remove() {}, toggle() {} } };
  return el as HTMLCanvasElement;
}
const palette = (): PanoPalette => {
  const out: Record<string, unknown> = { dark: false };
  PANO_VARS.forEach((v) => { out[tokenKey(v)] = [40, 40, 40]; });
  return out as PanoPalette;
};
const words: PanoCanvasWords = {
  scaleUp: ["1 day", "3 days", "1 week", "2 weeks", "4 weeks", "6 weeks"], in1wk: "in 1 wk", in2wk: "in 2 wk", now: "Now",
  plusDays: (n) => "+" + n + " d", dShort: (d) => Math.round(d) + " d", left: (d) => d + " left", due: (d) => "due " + d, hiredNoClock: "hired",
};

globalThis.requestAnimationFrame ??= () => 0;
globalThis.cancelAnimationFrame ??= () => undefined;

for (const n of [1000, 10000]) {
  test(`${n} people: the first frame draws every one of them`, () => {
    const m = createOneModel(sampleSnapshot(n));
    const main = recorder(), mini = recorder();
    const root: object = {};
    const k = new Panorama({
      model: m, fmt: createFormat("en", m.TZ, m.NOW), canvas: canvas(main.ctx, 1440, 704), mini: canvas(mini.ctx, 1440, 32), root: root as HTMLElement, words,
      hooks: { obstacles: () => [], paneWidth: () => 0, changed: () => undefined, doors: memoryDoors, reads: fixtureReads, focus: () => undefined, reducedMotion: () => true, palette },
    });
    k.size(1440, 704, 1);
    solve(k);
    drawRange(k, 0);
    assert.equal(k.drawn, m.entries.length, "every live person is a line, a tree or a dot");
    assert.ok(k.placed > 0, "some names are placed");
    assert.ok(k.placed < 120, `the names stay few at the whole-range level (${k.placed})`);
    for (const w of ["Now", "in 1 wk", "1 week"]) assert.ok(main.texts.includes(w), `the scale says ${w}`);
    k.stop();
  });
}
