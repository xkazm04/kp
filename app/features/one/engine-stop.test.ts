/*
 * A stopped engine never draws again. Mounted in the workspace, a lens unmounts when the reader
 * switches lenses or tabs, and two things outlive it: the solve timer it had pending, and the
 * fonts.ready promise its mount effect chained (it cannot be cancelled). Either one used to wake
 * the loop and paint a whole frame onto the canvas React had already removed. The tab's contract
 * run caught it: the Panorama's name labels turned up on an off-document canvas after the switch.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryDoors } from "./acts/memory.ts";
import { fixtureReads } from "./frame/reads.ts";
import { createFormat } from "./model/format.ts";
import { createOneModel } from "./model/model.ts";
import { sampleSnapshot } from "./model/sample.ts";
import { tokenKey } from "./scene/palette.ts";
import { Panorama } from "./panorama/engine.ts";
import { PANO_VARS, type PanoCanvasWords, type PanoPalette } from "./panorama/types.ts";
import { Abacus } from "./abacus/engine.ts";
import { ask } from "./abacus/moves.ts";
import { ABA_VARS, type AbaCanvasWords, type AbaPalette } from "./abacus/types.ts";

/** The clock the engines schedule on, held by hand: every frame and timer is visible and runnable. */
function clock() {
  const frames = new Map<number, FrameRequestCallback>(), timers = new Map<number, () => void>();
  let id = 100;
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"].map((k) => [k, g[k]] as const);
  g.requestAnimationFrame = (cb: FrameRequestCallback) => { frames.set(++id, cb); return id; };
  g.cancelAnimationFrame = (n: number) => { frames.delete(n); };
  g.setTimeout = (cb: () => void) => { timers.set(++id, cb); return id; };
  g.clearTimeout = (n: number) => { timers.delete(n); };
  return {
    frames, timers,
    /** Run everything pending once, the way a browser would after an unmount. */
    flush() { const f = [...frames.values()], t = [...timers.values()]; frames.clear(); timers.clear(); t.forEach((cb) => cb()); f.forEach((cb) => cb(0)); },
    restore() { saved.forEach(([k, v]) => { g[k] = v; }); },
  };
}

function ctx() {
  let draws = 0;
  const base: Record<string | symbol, unknown> = { canvas: null, measureText: (s: string) => ({ width: s.length * 7 }), createLinearGradient: () => ({ addColorStop: () => undefined }) };
  const proxy = new Proxy(base, {
    get: (t, p) => (p in t ? t[p] : () => { if (p === "fillText" || p === "fill" || p === "stroke" || p === "fillRect") draws++; }),
    set: (t, p, v) => { t[p] = v; return true; },
  });
  return { ctx: proxy, draws: () => draws };
}
function canvas(c: unknown, w: number, h: number) {
  const rect = { left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 };
  const el: object = { width: 0, height: 0, getContext: () => c, getBoundingClientRect: () => rect, classList: { add() {}, remove() {}, toggle() {} } };
  return el as HTMLCanvasElement;
}
const grey = (vars: readonly string[]) => { const out: Record<string, unknown> = { dark: false }; vars.forEach((v) => { out[tokenKey(v)] = [40, 40, 40]; }); return out; };
const panoWords: PanoCanvasWords = {
  scaleUp: ["1 day", "3 days", "1 week", "2 weeks", "4 weeks", "6 weeks"], in1wk: "in 1 wk", in2wk: "in 2 wk", now: "Now",
  plusDays: (n) => "+" + n + " d", dShort: (d) => Math.round(d) + " d", left: (d) => d + " left", due: (d) => "due " + d, hiredNoClock: "hired",
};
const abaWords: AbaCanvasWords = {
  colNote: (n, s) => n + " at " + s, atGate: (n) => n + " at the gate", nobodyAtGate: "Nobody at the gate", atRest: (n) => n + " at rest",
  hired: (n) => n + " hired", noneHired: "None hired", left: (d) => d + " left", over: (d) => d + " over", dShort: (d) => Math.round(d) + " d",
  today: (t) => "today " + t, ready: "ready", mail: (s) => s, real: "real", due: (d) => "due " + d, days: (n) => n + " d", hiredGhost: "hired",
};

test("the Panorama, stopped with a solve pending, paints nothing more, and a late fonts.ready does not wake it", () => {
  const c = clock();
  try {
    const m = createOneModel(sampleSnapshot(200)), main = ctx(), mini = ctx();
    const k = new Panorama({
      model: m, fmt: createFormat("en", m.TZ, m.NOW), canvas: canvas(main.ctx, 1104, 576), mini: canvas(mini.ctx, 1104, 32), root: {} as HTMLElement, words: panoWords,
      hooks: { obstacles: () => [], paneWidth: () => 0, changed: () => undefined, doors: memoryDoors, reads: fixtureReads, focus: () => undefined, reducedMotion: () => true, palette: () => grey(PANO_VARS) as PanoPalette },
    });
    k.size(1104, 576, 1);
    assert.ok(c.frames.size + c.timers.size > 0, "sizing schedules a frame and a solve");
    k.stop();
    assert.equal(c.timers.size, 0, "stop() clears the pending solve timer");
    const before = main.draws();
    c.flush();
    k.fontsReady();
    k.wake();
    c.flush();
    assert.equal(main.draws(), before, "no frame reached the canvas after stop()");
    assert.equal(c.frames.size + c.timers.size, 0, "and nothing is left scheduled");
  } finally { c.restore(); }
});

test("the Abacus, stopped, is not woken by a late fonts.ready", () => {
  const c = clock();
  try {
    const m = createOneModel(sampleSnapshot(200)), main = ctx();
    const k = new Abacus({
      model: m, fmt: createFormat("en", m.TZ, m.NOW), canvas: canvas(main.ctx, 1104, 700), root: {} as HTMLElement, words: abaWords,
      hooks: { changed: () => undefined, doors: memoryDoors, reads: fixtureReads, focus: () => undefined, reducedMotion: () => true, palette: () => grey(ABA_VARS) as AbaPalette, makeCanvas: () => canvas(ctx().ctx, 0, 0) },
    });
    k.S.w = 1104; k.S.h = 700;
    ask(k, "needs");
    k.size(1104, 700, 1);
    k.stop();
    const before = main.draws();
    c.flush();
    k.fontsReady();
    k.wake();
    c.flush();
    assert.equal(main.draws(), before, "no frame reached the canvas after stop()");
    assert.equal(c.frames.size + c.timers.size, 0, "and nothing is left scheduled");
  } finally { c.restore(); }
});
