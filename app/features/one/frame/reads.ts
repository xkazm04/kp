"use client";

/*
 * What one person's pane, dossier and consent read beyond the bulk reads: their CV analysis, their
 * record, the exact text of a held letter, and who a booking's confirmation would be mailed to.
 * Read when a person is in hand, never for all 1,000 at once (the contest fixture carries them in
 * the snapshot already, so the harness's reads do nothing).
 *
 * The app's reads go through the routes the old One read them from with the same
 * parsers, and fold into the snapshot's per-person maps: absent = reading, null = none on record,
 * "unread" = the read failed. A completed read calls `changed`, and the lens draws again.
 */
import { adaptAnalysis, adaptEvents, adaptLetter } from "../model/adapt.ts";
import type { OneModel } from "../model/model.ts";
import type { OneSnapshot } from "../model/snapshot.ts";
import { parseBookingForecast, parseLetter, parseProfile, parseTimelineAnalysis, profileSlug, type BookingForecast } from "../model/parse";

export type PersonReads = {
  /** Start what this person's pane and consent need. Idempotent: a second call reads nothing. */
  open(id: string): void;
  /** The held letter as it is now: read again after its door refused, whatever was read before. */
  again(id: string): void;
  /** Who a booking's confirmation would go to: undefined = still reading, null = this mode cannot say. */
  forecast(id: string): BookingForecast | "unread" | null | undefined;
};

/** The harness on the contest fixture: everything is in the snapshot already. */
export const fixtureReads: PersonReads = { open() {}, again() {}, forecast: () => null };

/** States a person can still act on: approve a draft, release an approved letter, retry a send. */
const SENDABLE: ReadonlySet<string> = new Set(["drafted", "approved", "delivery_failed", "suppressed"]);

async function get(url: string): Promise<{ ok: boolean; status: number; body: unknown }> {
  try {
    const r = await fetch(url, { headers: { accept: "application/json" } });
    return { ok: r.ok, status: r.status, body: await r.json().catch(() => null) };
  } catch {
    // No answer at all: the part says it was not read, never that it is empty.
    return { ok: false, status: 0, body: null };
  }
}

export function createAppReads(snap: OneSnapshot, m: OneModel, changed: () => void): PersonReads {
  const started = new Set<string>();
  const forecasts = new Map<string, BookingForecast | "unread">();
  const enc = encodeURIComponent;

  async function analysisAndRecord(id: string) {
    const e = m.get(id);
    const tl = await get(`/api/pipeline/${enc(id)}/timeline`);
    const link = tl.ok ? parseTimelineAnalysis(tl.body) : null;
    snap.timelines[id] = tl.ok ? adaptEvents(tl.body) ?? "unread" : "unread";
    const pick = link ? profileSlug(link, e?.cid ?? null) : null;
    if (!tl.ok || !link) snap.analyses[id] = "unread";
    else if (!pick) snap.analyses[id] = null;
    else {
      const an = await get(`/api/analyses/${enc(pick.slug)}`);
      const p = an.ok ? parseProfile(an.body) : null;
      // A seeded slug that is not there is "no analysis", not a failure.
      const missing = !an.ok && (an.body as { code?: unknown } | null)?.code === "ANALYSIS_NOT_FOUND";
      snap.analyses[id] = p ? adaptAnalysis(p, pick.labelOnly) : missing ? null : "unread";
    }
    changed();
  }
  async function letter(id: string) {
    const r = await get(`/api/outreach-letters/by-entry/${enc(id)}`);
    const read = r.ok ? parseLetter(r.body) : null;
    const text = read ? adaptLetter(read) : null;
    if (text) snap.letterText[id] = text;
    const e = m.get(id), l = read?.letter;
    if (e && text) e.letter = text;
    // The held letter as it is now: its revision binds the approval to what was read. The bulk read
    // lists drafts only, so a letter approved and not yet sent is found here, or it would be lost.
    if (e && l && !e.held && SENDABLE.has(l.state)) e.held = { id: l.id, entryId: id, subject: l.subject ?? "", state: l.state, revision: l.revision, createdAt: l.createdAt, demo: e.demo };
    else if (e?.held && l) { e.held.revision = l.revision; e.held.state = l.state; }
    changed();
  }
  async function forecast(id: string) {
    const r = await get(`/api/schedule?confirmTo=${enc(id)}`);
    forecasts.set(id, (r.ok ? parseBookingForecast(r.body) : null) ?? "unread");
    changed();
  }

  return {
    open(id) {
      if (started.has(id) || !m.get(id)) return;
      started.add(id);
      void analysisAndRecord(id);
      void letter(id);
      if (m.get(id)?.gate === "calendar") void forecast(id);
    },
    again(id) { void letter(id); },
    forecast: (id) => forecasts.get(id),
  };
}
