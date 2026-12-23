/*
 * What a lens says after it acted, the same in both lenses: what the door did, or that someone had
 * moved the person meanwhile, or why nothing happened. `n` makes a repeat of the same sentence a new
 * announcement.
 *
 * There is no undo. Every act the lenses make goes through a door that cannot take it back: an
 * accept can mail the next step's invitation, a reject is sealed (ADR 0017) and queues its letter,
 * a release sends, a booking mails its confirmation.
 */
import type { ActDone } from "../acts/truth.ts";
import type { Plan } from "../model/model.ts";

export type Receipt =
  | { kind: "done"; plan: Plan; result: ActDone; n: number }
  | { kind: "moved"; plan: Plan; n: number }
  | { kind: "noneBelow"; score: number; n: number }
  | { kind: "noDrafts"; n: number }
  | { kind: "unknown"; text: string; n: number };

/** An armed act while its door answers, and what it said when it refused. The card keeps the
 *  refusal (in the reader's language) until the person answers it with "Not yet" or tries again. */
export type ActPhase = {
  busy?: boolean;
  fail?: { code: string | null; letterState: string | null } | null;
};

let count = 0;
export const receiptN = () => ++count;
