/*
 * What an act's door answered, in the one shape both lenses apply (docs/design/one-interface.md,
 * "Structure"). The lens never guesses where a person lands: an accept can extend a drafted offer, hand an
 * AI scorecard back to the human round or be refused at the offer step, so the bead goes where the
 * server's row says, and only after a 2xx.
 *
 * Pure: no fetch, no React. The doors that produce these live in app.ts (the app's own write doors)
 * and memory.ts (the fixture harness, which has no server).
 */
import type { OneModel, Person, Plan } from "../model/model.ts";

/** A pipeline row as the server left it: the fields the model places a person by. */
export type Truth = {
  id: string;
  stage: string;
  status: string;
  approvalKind: string | null;
  approvalDetail: string | null;
  stageChangedAt: string;
};

/** The truthful delivery claim the send doors answer; "withheld" = deliberately not sent. */
export type Delivery = "sent" | "queued" | "failed" | "withheld";

export type ActDone = {
  ok: true;
  /** One per person the door moved; a person it refused is in `refused` and is not touched. */
  truths: Truth[];
  refused: { id: string; code: string | null }[];
  /** What a send did (a released letter, a booking's confirmation); null = this act sends nothing. */
  delivery: Delivery | null;
  /** People whose accept routed them back to the human round instead of advancing them. */
  routed: number;
  /** A letter the act should have sent (rejection, next step) did not go out. */
  commsFailed: number;
  /** The held letter's state after the act (approve), else null. */
  letterState: string | null;
};

export type ActFailed = {
  ok: false;
  /** The refusal's code, resolved through errors.<CODE> in the reader's language; null = no answer. */
  code: string | null;
  /** The row moved under the act: the lens re-reads instead of saying "failed". */
  stale: boolean;
  /** Rows the refusal carried back (a 409's fresh entry), placed so the view is true again. */
  truths: Truth[];
  /** A letter approved before the release was refused stays approved: say so. */
  letterState: string | null;
};

export type ActResult = ActDone | ActFailed;

export type ActDoors = {
  /** Commit one consented plan. Never throws: every failure is an ActFailed with its code. */
  run(plan: Plan, m: OneModel): Promise<ActResult>;
};

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A pipeline row off the wire (`{ entry }` of the entry and batch doors), or null when it is not one. */
export function parseTruth(raw: unknown): Truth | null {
  if (raw == null || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const id = str(e.id), stage = str(e.stage), status = str(e.status);
  if (!id || !stage || !status) return null;
  return { id, stage, status, approvalKind: str(e.approvalKind), approvalDetail: str(e.approvalDetail), stageChangedAt: str(e.stageChangedAt) ?? "" };
}

/** The person as the model holds them now, in the door's shape. */
export function truthOf(e: Person): Truth {
  return { id: e.id, stage: e.stage, status: e.rejected ? "rejected" : "active", approvalKind: e.gate, approvalDetail: e.gateDetail, stageChangedAt: e.changed };
}

export const fail = (code: string | null, stale = false, truths: Truth[] = [], letterState: string | null = null): ActFailed => ({ ok: false, code, stale, truths, letterState });

export const done = (truths: Truth[], extra: Partial<Omit<ActDone, "ok" | "truths">> = {}): ActDone => ({
  ok: true, truths, refused: [], delivery: null, routed: 0, commsFailed: 0, letterState: null, ...extra,
});
