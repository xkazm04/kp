"use client";

/*
 * The lenses' acts through the app's EXISTING write doors (acts/doors.ts); no new route.
 *
 *   advance / reject, one person → POST /api/pipeline/[id] {action, expectedStage}; the answer's row
 *   advance / reject, many       → POST /api/pipeline/batch, then the board read for where each landed
 *   approve (a held letter)      → POST …/approve {revision} as the NAMED session, then …/release
 *   link                         → POST /api/schedule/invite {entryId}, then GET /api/pipeline/[id]
 *   book                         → POST /api/schedule {action:"book", dateSlot}, then GET /api/pipeline/[id]
 *                                  (the slots read answers instants; the door takes the dated grid
 *                                  cell "YYYY-MM-DD HH:MM" in the interview zone, isoToDateSlot)
 *
 * Every refusal comes back as its code; the lens says it in the reader's language (errors.<CODE>).
 */
import { isoToDateSlot } from "../../../_lib/schedule-slots.ts";
import { approveLetter, batchAct, BATCH_DOOR_CAP, bookInterview, entryAct, releaseLetter, sendScheduleLink } from "./doors";
import type { Person } from "../model/model.ts";
import { done, fail, parseTruth, truthOf, type ActDoors, type ActResult, type Truth } from "./truth.ts";

async function readJson(url: string): Promise<unknown> {
  try {
    const r = await fetch(url, { headers: { accept: "application/json" } });
    return r.ok ? await r.json() : null;
  } catch {
    // A failed re-read leaves the model's own view; the act itself already answered.
    return null;
  }
}

/** Where these people stand now, from the board read. Absent from it = no longer active. */
async function landed(ids: string[], people: Person[]): Promise<Truth[]> {
  const body = await readJson("/api/pipeline");
  const rows = Array.isArray((body as { entries?: unknown } | null)?.entries) ? ((body as { entries: unknown[] }).entries) : null;
  const byId = new Map<string, Truth>();
  for (const raw of rows ?? []) { const t = parseTruth(raw); if (t) byId.set(t.id, t); }
  return people.filter((e) => ids.includes(e.id)).map((e) => byId.get(e.id) ?? (rows ? { ...truthOf(e), status: "closed" } : truthOf(e)));
}

/** One person's row as the server holds it now; the model's own view when it cannot be read. */
async function freshRow(e: Person): Promise<Truth> {
  return parseTruth((await readJson(`/api/pipeline/${encodeURIComponent(e.id)}`) as { entry?: unknown } | null)?.entry) ?? truthOf(e);
}

async function decide(people: Person[], action: "accept" | "reject"): Promise<ActResult> {
  if (people.length === 1) {
    const e = people[0];
    const r = await entryAct(e.id, action, e.stage);
    if (!r.ok) { const t = parseTruth(r.entry); return fail(r.payload?.code ?? null, r.stale, t ? [t] : []); }
    const t = parseTruth(r.entry) ?? (await landed([e.id], people))[0];
    return done([t], { routed: r.routedToHumanRound ? 1 : 0, commsFailed: r.commsFailed ? 1 : 0 });
  }
  const moved: string[] = [], refused: { id: string; code: string | null }[] = [];
  let routed = 0;
  for (let i = 0; i < people.length; i += BATCH_DOOR_CAP) {
    const chunk = people.slice(i, i + BATCH_DOOR_CAP);
    const r = await batchAct(chunk.map((e) => ({ id: e.id, action, expectedStage: e.stage })));
    if (!r.ok) {
      // A refused call moves nobody in it; the chunks before it stand and are placed.
      if (moved.length === 0) return fail(r.payload?.code ?? null, r.stale);
      chunk.forEach((e) => refused.push({ id: e.id, code: r.payload?.code ?? null }));
      continue;
    }
    for (const x of r.results) {
      if (x.ok) { moved.push(x.id); if (x.routedToHumanRound) routed++; } else refused.push({ id: x.id, code: x.code });
    }
  }
  if (moved.length === 0) return fail(refused[0]?.code ?? null, refused.every((x) => x.code === "PIPELINE_STAGE_CHANGED" || x.code === "PIPELINE_MOVE_CONFLICT"), await landed(people.map((e) => e.id), people));
  return done(await landed(moved, people), { refused, routed });
}

export const appDoors: ActDoors = {
  async run(plan, m) {
    const e = plan.people[0];
    if (!e) return fail(null);
    if (plan.kind === "advance") return decide(plan.people, "accept");
    if (plan.kind === "reject") return decide(plan.people, "reject");
    if (plan.kind === "approve") {
      const held = e.held;
      if (!held) return fail("OUTREACH_LETTER_NOT_FOUND");
      // A letter already approved (its send was refused or did not land) is only released again:
      // the approve door takes a draft and nothing else.
      if (held.state === "drafted") {
        const a = await approveLetter(held.id, held.revision);
        if (!a.ok) return fail(a.payload?.code ?? null);
      }
      const r = await releaseLetter(held.id);
      // Approved, then the release was refused: nothing was sent, and the letter says where it is.
      if (!r.ok) return fail(r.payload?.code ?? null, false, [], r.payload?.code === "OUTREACH_APPROVAL_STALE" ? "drafted" : "approved");
      return done([truthOf(e)], { delivery: r.delivery, letterState: "released" });
    }
    if (plan.kind === "link") {
      const s = await sendScheduleLink(e.id);
      if (!s.ok) { const t = parseTruth(s.entry); return fail(s.payload?.code ?? null, s.stale, t ? [t] : []); }
      return done([await freshRow(e)], { delivery: s.delivery });
    }
    const cell = plan.slot ? isoToDateSlot(plan.slot.value, m.TZ) : null;
    if (!cell) return fail(plan.slot ? "SCHEDULE_SLOT_UNRESOLVED" : null);
    const b = await bookInterview(e.id, cell);
    if (!b.ok) { const t = parseTruth(b.entry); return fail(b.payload?.code ?? null, b.stale, t ? [t] : []); }
    return done([await freshRow(e)], { delivery: b.confirmation?.delivery ?? null });
  },
};
