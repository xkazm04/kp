// GET /api/pipeline says when it stopped reading, and which rows are demo records. The board read is capped at PIPELINE_BOARD_CAP
// (listPipelinePage); the cap stays, but the cut is no longer silent, so a view that draws the
// whole pipeline (One) can say that people are missing. testing/unit-db.ts must stay the first
// project import: these rows go to an isolated throwaway DB.
import { cleanupUnitDb } from "../../_lib/testing/unit-db.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { GET as boardGet } from "./route.ts";
import { ensureDb } from "../../_lib/db/core.ts";
import { PIPELINE_BOARD_CAP } from "../../_lib/db/pipeline.ts";
import { DEFAULT_WORKSPACE_ID } from "../../_lib/db/workspaces.ts";

after(() => cleanupUnitDb());

type Board = { entries: unknown[]; truncated: unknown };
const read = async (): Promise<Board> => {
  const res = await boardGet();
  assert.equal(res.status, 200);
  return (await res.json()) as Board;
};

function seed(from: number, to: number) {
  const insert = ensureDb().prepare(
    `INSERT INTO pipeline_entries (id, candidate_label, job_title, stage, status, workspace_id, stage_changed_at)
     VALUES (?, ?, 'Cut Role', 'Screened', 'active', ?, '2026-01-01T00:00:00.000Z')`
  );
  ensureDb().transaction(() => {
    for (let i = from; i < to; i += 1) insert.run(`cut-${i}`, `Cut ${i}`, DEFAULT_WORKSPACE_ID);
  })();
}

// A fresh unit DB self-seeds the demo corpus, so the counts are taken relative to what is there.
const active = (): number =>
  (ensureDb().prepare(`SELECT COUNT(*) AS n FROM pipeline_entries WHERE status = 'active' AND workspace_id = ?`).get(DEFAULT_WORKSPACE_ID) as { n: number }).n;

test("GET /api/pipeline answers truncated:false when every active entry fits", async () => {
  seed(0, 3);
  const body = await read();
  assert.equal(body.truncated, false, "a boolean, never absent: the reader cannot tell absent from false");
  assert.equal(body.entries.length, active());
});

test("GET /api/pipeline stamps demo: the seeded corpus is demo, a row the workspace adds is not", async () => {
  const body = (await read()) as unknown as { entries: { id: string; demo: unknown }[] };
  const byId = new Map(body.entries.map((e) => [e.id, e.demo]));
  // The demo corpus self-seeds into the unit DB; its ids are the seed file's (data/seed_pipeline).
  assert.equal(byId.get("pe-000"), true, "a seeded demo record");
  assert.equal(byId.get("cut-0"), false, "inserted here, with no seed signature");
  assert.ok(body.entries.every((e) => typeof e.demo === "boolean"));
});

test("GET /api/pipeline answers truncated:true past PIPELINE_BOARD_CAP, and the cap still holds", async () => {
  seed(3, 3 + PIPELINE_BOARD_CAP + 1 - active());
  assert.equal(active(), PIPELINE_BOARD_CAP + 1, "one past the cap");
  const body = await read();
  assert.equal(body.truncated, true);
  assert.equal(body.entries.length, PIPELINE_BOARD_CAP, "the flag reports the cut; it does not lift it");
});
