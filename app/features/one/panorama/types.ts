/*
 * The Panorama's shapes (docs/design/one-interface.md). One person is one line of the
 * engraving: height above the water = days they have needed you, depth below = days left.
 */
import type { Person, Plan } from "../model/model.ts";
import type { Palette } from "../scene/palette.ts";

/** One person on the range: where they stand now (x, el, a) and where they are going (tx, tel, ta). */
import type { ActPhase } from "../frame/receipt.ts";
export type Pt = {
  e: Person;
  x: number; el: number; tx: number; tel: number; a: number; ta: number; lit: number;
  /** 1 above the water (waits on you, or past the limit), -1 below (on the clock), 0 on the shore (hired). */
  side: number;
  fly: { x: number; el: number; t: number; ms: number } | null;
  tree: number;
};

export type Seat = { x: number; el: number; side: number; tree?: number };

export type Mass = {
  stage: string; x0: number; x1: number; c: number;
  nWait: number; nLate: number; nClock: number; nHired: number; peak: number;
};

export type Layout = { at: Map<string, Seat>; mass: Mass[]; total: number; peak: number; gap: number; fit: number };

export type Cam = { c: number; p: number };

export type Label = { id: string; y: number; flip: number; wn: number; wt: number; tail: string; up: boolean; a: number; off: boolean };

export type Ghost = { id: string; x: number; el: number; gone?: false } | { id: string; gone: true };

export type Armed = { plan: Plan; ghost: Ghost[] | null; cam: Cam; plate?: { x0: number; x1: number; y0: number; y1: number } } & ActPhase;

export type PaneKind = "person" | "list" | "funnel" | "interviews" | "letters" | "outbox";
export type Pane = { kind: PaneKind; id?: string; fresh?: boolean };

export type AskKey = "needs" | "late" | "clock" | "hired" | "arrivals" | "interviews" | "letters" | "outbox" | "funnel" | "real" | "people" | "role";

/** The question in force: who stays lit (ids; null = everybody) and the walk (order). */
export type Ask = {
  key: AskKey;
  order: string[];
  ids: Set<string> | null;
  /** The people the ask was built from (a typed name, a role); null for a chip's own read. */
  list: Person[] | null;
  /** What a role or typed-name ask is about, for the headline. */
  about: { kind: "role"; role: string } | { kind: "match"; q: string } | { kind: "name" } | null;
};

export type PanoState = {
  t: number; ask: Ask | null; focus: string | null; sel: Set<string> | null; armed: Armed | null; pane: Pane | null;
  paneBack: Pane | null; hover: string | null; preview: Set<string> | null; sort: "wait" | "score";
  w: number; h: number; dpr: number; water: number; waterT: number; k: number; kT: number; kd: number;
  base: number; top: number; L: number; R: number; paneW: number;
  brush: { x0: number; x1: number; up: boolean } | null;
};

export const PANO_VARS = [
  "--sky-1", "--sky-2", "--sky-3", "--lake-1", "--lake-2", "--mist-1", "--mist-2", "--wait-lo", "--wait-hi", "--late-lo", "--late-hi",
  "--clock-lo", "--clock-hi", "--dim", "--dim-lake", "--late-ink", "--color-ink", "--color-paper", "--color-coral", "--color-coral-ink",
  "--color-moss", "--color-steel", "--k-quiet", "--k-rule-strong", "--color-dial-amber", "--color-white",
] as const;
export type PanoColor =
  | "sky-1" | "sky-2" | "sky-3" | "lake-1" | "lake-2" | "mist-1" | "mist-2" | "wait-lo" | "wait-hi" | "late-lo" | "late-hi"
  | "clock-lo" | "clock-hi" | "dim" | "dim-lake" | "late-ink" | "ink" | "paper" | "coral" | "coral-ink" | "moss" | "steel"
  | "k-quiet" | "k-rule-strong" | "dial-amber" | "white";
export type PanoPalette = Palette<PanoColor>;

/** Every string the canvas draws, resolved by the caller in the reader's language (never t() in paint). */
export type PanoCanvasWords = {
  /** The elevation scale's six marks: 1, 3, 7, 14, 28 and 42 days. */
  scaleUp: readonly [string, string, string, string, string, string];
  in1wk: string;
  in2wk: string;
  now: string;
  plusDays: (n: number) => string;
  /** A short span of days ("<1 d", "6 d"). */
  dShort: (days: number) => string;
  /** Time left before the limit, written short ("6 d left"). */
  left: (short: string) => string;
  due: (date: string) => string;
  hiredNoClock: string;
};
