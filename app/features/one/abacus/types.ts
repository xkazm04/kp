/*
 * The Abacus's shapes (docs/design/one-interface.md): one wire per role, five stages across,
 * one bead per person. Resting at the left of a stage = inside its limit; pressed against the gate =
 * needs a hand.
 */
import type { Person, Plan } from "../model/model.ts";
import type { Palette } from "../scene/palette.ts";

/** One bead: where it is drawn (x, y, w, h, a), where it is going (t*), and its drag offset. */
import type { ActPhase } from "../frame/receipt.ts";
export type Bead = {
  e: Person;
  x: number; y: number; w: number; h: number; a: number;
  tx: number; ty: number; tw: number; th: number; ta: number;
  lit: number; plate: boolean; seen: boolean; dx: number; dy: number;
  /** ms left before its arrival run starts. */
  wait: number;
  fall: boolean; vy: number;
};

export type Cell = { rest: Person[]; gate: Person[] };
export type Row = { job: string; all: Person[]; cells: Cell[]; wait: number; late: number; n: number; i: number; per?: number };

/** The frame: x/y edges (current X/Y easing to target tX/tY), the role column, the beam and foot. */
export type Geometry = { x0: number; y0: number; x1: number; y1: number; LW: number; beam: number; foot: number; X: number[]; Y: number[]; tX: number[]; tY: number[] };

/** A line of words the canvas writes inside an open wire (counts, never names). */
export type Note = { x: number; y: number; t: string };

export type AbaAskKey = "needs" | "late" | "arrivals" | "interviews" | "letters" | "outbox" | "funnel" | "real" | "people";
export type AbaAsk = { key: AbaAskKey; order: string[]; ids: Set<string> | null; about: { kind: "match"; q: string; n: number } | { kind: "name"; n: number } | null };
export type TapeKind = "interviews" | "letters" | "outbox" | "funnel";

export type AbaState = {
  row: string | null; col: number | null; person: boolean; focus: string | null; near: string | null; hover: string | null;
  ask: AbaAsk | null; preview: Set<string> | null; sel: Set<string>; armed: ({ plan: Plan } & ActPhase) | null; tape: TapeKind | null;
  sort: "score" | "wait"; cut: number | null; order: Map<string, number> | null; w: number; h: number; dpr: number;
};

/** Where the DOM boxes stand, written by the layout and read by React on the next render. */
export type Boxes = {
  tapeW: number; legendShort: boolean; legendW: number; sayW: number; sayH: number;
  card: { top: number; height: number; width: number } | null;
  dossier: { left: number; top: number; height: number; width: number } | null;
};

export const ABA_VARS = [
  "--wood", "--wood-2", "--wood-line", "--felt", "--felt-2", "--wire", "--b-wait", "--b-wait-d", "--b-late", "--b-late-d", "--b-clock", "--b-clock-d",
  "--b-hired", "--b-hired-d", "--b-dim", "--b-dim-d", "--late-ink", "--color-ink", "--color-paper", "--color-white", "--color-coral", "--color-coral-ink",
  "--color-moss", "--color-steel", "--k-quiet", "--k-raised", "--k-rule-strong", "--k-select",
] as const;
export type AbaColor =
  | "wood" | "wood-2" | "wood-line" | "felt" | "felt-2" | "wire" | "b-wait" | "b-wait-d" | "b-late" | "b-late-d" | "b-clock" | "b-clock-d"
  | "b-hired" | "b-hired-d" | "b-dim" | "b-dim-d" | "late-ink" | "ink" | "paper" | "white" | "coral" | "coral-ink" | "moss" | "steel"
  | "k-quiet" | "k-raised" | "k-rule-strong" | "k-select";
export type AbaPalette = Palette<AbaColor>;

/** Every string the Abacus canvas writes, resolved by the caller in the reader's language. */
export type AbaCanvasWords = {
  colNote: (n: number, stage: string, byScore: boolean) => string;
  atGate: (n: number, below: number) => string;
  nobodyAtGate: string;
  atRest: (n: number) => string;
  hired: (n: number) => string;
  noneHired: string;
  /** A bead's tail: how long it has waited, has left, or is over. */
  left: (short: string) => string;
  over: (short: string) => string;
  dShort: (days: number) => string;
  today: (time: string) => string;
  ready: string;
  /** A message's fate in one word (sent, queued, failed, bounced). */
  mail: (state: "sent" | "queued" | "failed" | "bounced") => string;
  /** "{stage} · {tail}" and the real mark, for the hover label. */
  real: string;
  due: (date: string) => string;
  days: (n: number) => string;
  hiredGhost: string;
};
