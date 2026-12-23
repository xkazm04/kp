"use client";

// The EXISTING write doors a consented act reaches (acts/app.ts); no new route. Each function
// keeps the failure's body (`{ code }`) so the lens resolves the code in the reader's
// language; the server's English `error` is never carried forward.
import type { ApiErrorPayload } from "@/app/_lib/use-error-message";
import { parseBookingConfirmation, type BookingConfirmation } from "../model/parse";

export type DoorFail = {
  ok: false;
  status: number;
  payload: ApiErrorPayload | null;
  stale: boolean;
  /** The fresh row a 409 carries back (`{ entry }`), so a view can show where the person is now. */
  entry: unknown;
};

/** Codes that mean "the row moved under you" — the card says refresh, not "failed". */
const STALE_CODES = new Set(["PIPELINE_STAGE_CHANGED", "PIPELINE_MOVE_CONFLICT", "PIPELINE_ENTRY_NOT_FOUND", "PIPELINE_NOT_REINSTATABLE"]);

async function post(url: string, body: unknown): Promise<{ ok: boolean; status: number; body: unknown }> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { ok: r.ok, status: r.status, body: await r.json().catch(() => null) };
  } catch {
    // A network failure has no body and no code: the card shows its own localized line.
    return { ok: false, status: 0, body: null };
  }
}

function fail(status: number, body: unknown): DoorFail {
  const code = body != null && typeof body === "object" && typeof (body as { code?: unknown }).code === "string" ? (body as { code: string }).code : null;
  const entry = body != null && typeof body === "object" ? (body as { entry?: unknown }).entry ?? null : null;
  return { ok: false, status, payload: code ? { code } : null, stale: code !== null && STALE_CODES.has(code), entry };
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** POST /api/pipeline/[id] {action, expectedStage} — the board's own decide door. */
export async function entryAct(
  entryId: string,
  action: "accept" | "reject",
  expectedStage: string
): Promise<{ ok: true; commsFailed: boolean; routedToHumanRound: boolean; entry: unknown } | DoorFail> {
  const r = await post(`/api/pipeline/${encodeURIComponent(entryId)}`, { action, expectedStage });
  if (!r.ok) return fail(r.status, r.body);
  const b = (r.body ?? {}) as { commsFailed?: unknown; routedToHumanRound?: unknown; entry?: unknown };
  return { ok: true, commsFailed: b.commsFailed === true, routedToHumanRound: b.routedToHumanRound === true, entry: b.entry ?? null };
}

/** The batch door's own cap (BATCH_CAP in app/api/pipeline/batch/route.ts). */
export const BATCH_DOOR_CAP = 200;

export type BatchItemResult = { id: string; ok: boolean; code: string | null; routedToHumanRound: boolean };

/** POST /api/pipeline/batch {items} — the board's cohort door: each id runs the single door's
 *  guarded transaction with ITS OWN expectedStage, and one refusal never aborts the others. */
export async function batchAct(
  items: { id: string; action: "accept" | "reject"; expectedStage: string }[]
): Promise<{ ok: true; results: BatchItemResult[] } | DoorFail> {
  const r = await post("/api/pipeline/batch", { items });
  if (!r.ok) return fail(r.status, r.body);
  const raw = (r.body as { results?: unknown } | null)?.results;
  if (!Array.isArray(raw)) return fail(r.status, null);
  const results = (raw as Record<string, unknown>[]).flatMap((x) =>
    typeof x?.id === "string"
      ? [{ id: x.id, ok: x.ok === true, code: typeof x.code === "string" ? x.code : null, routedToHumanRound: x.routedToHumanRound === true }]
      : []
  );
  return { ok: true, results };
}

/** The truthful delivery claim the send doors answer (comms-truth deliveryClaim). */
export type Delivery = "sent" | "queued" | "failed";
const delivery = (v: unknown): Delivery => (v === "sent" || v === "queued" ? v : "failed");

/** POST /api/outreach-letters/[id]/approve {revision} — a NAMED person approves the revision
 *  they read; nothing is sent. 403 OUTREACH_APPROVER_UNNAMED, 409 OUTREACH_LETTER_CONFLICT. */
export async function approveLetter(letterId: string, revision: number): Promise<{ ok: true; revision: number; approvedBy: string | null } | DoorFail> {
  const r = await post(`/api/outreach-letters/${encodeURIComponent(letterId)}/approve`, { revision });
  if (!r.ok) return fail(r.status, r.body);
  const l = ((r.body ?? {}) as { letter?: { revision?: unknown; approvedBy?: unknown } }).letter ?? {};
  return { ok: true, revision: n(l.revision) || revision, approvedBy: typeof l.approvedBy === "string" ? l.approvedBy : null };
}

/** POST /api/outreach-letters/[id]/release — the ONE door that sends an approved letter.
 *  409 OUTREACH_APPROVAL_STALE (changed after approval: nothing sent, back to draft). */
export async function releaseLetter(letterId: string): Promise<{ ok: true; delivery: Delivery } | DoorFail> {
  const r = await post(`/api/outreach-letters/${encodeURIComponent(letterId)}/release`, {});
  if (!r.ok) return fail(r.status, r.body);
  return { ok: true, delivery: delivery((r.body as { delivery?: unknown } | null)?.delivery) };
}

/** POST /api/schedule {action:"book", entryId, dateSlot} — the week grid's book door. It also
 *  mails the candidate their confirmation; `confirmation` is what that did (null = not said). */
export async function bookInterview(
  entryId: string,
  dateSlot: string
): Promise<{ ok: true; slot: string | null; confirmation: BookingConfirmation | null } | DoorFail> {
  const r = await post("/api/schedule", { action: "book", entryId, dateSlot });
  if (!r.ok) return fail(r.status, r.body);
  const b = (r.body ?? {}) as { slot?: unknown; confirmation?: unknown };
  return { ok: true, slot: typeof b.slot === "string" ? b.slot : null, confirmation: parseBookingConfirmation(b.confirmation) };
}

/** POST /api/schedule/invite {entryId} — mint a self-scheduling link and mail it. */
export async function sendScheduleLink(entryId: string): Promise<{ ok: true; delivery: Delivery } | DoorFail> {
  const r = await post("/api/schedule/invite", { entryId });
  if (!r.ok) return fail(r.status, r.body);
  return { ok: true, delivery: delivery((r.body as { delivery?: unknown } | null)?.delivery) };
}
