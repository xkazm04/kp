// Which board rows are seeded demo records. Its own module because only the two board reads need it:
// in ./pipeline.ts its import would ride along on every route that touches the pipeline store.
import { SEED_SIGNATURE_KIND } from "../calibration-outcomes";
import { DEFAULT_WORKSPACE_ID } from "./workspaces";
import { ensureDb } from "./core";

/** The ids of this workspace's seeded demo entries. The demo seeder (core.ts seedPipeline) is
 *  the only writer of a `matched` event, which is the signature calibration-outcomes.ts already
 *  reads provenance from (SEED_SIGNATURE_KIND); an entry carrying one came from the seed. */
export function seededEntryIds(workspaceId: string = DEFAULT_WORKSPACE_ID): Set<string> {
  const rows = ensureDb()
    .prepare(
      `SELECT DISTINCT ev.entry_id AS id
         FROM pipeline_events ev
         JOIN pipeline_entries p ON p.id = ev.entry_id
        WHERE ev.kind = ? AND p.workspace_id = ?`
    )
    .all(SEED_SIGNATURE_KIND, workspaceId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/** Stamp `demo` on each row, from ONE query for the whole page. */
export function withDemoStamp<T extends { id: string }>(entries: T[], workspaceId: string = DEFAULT_WORKSPACE_ID): (T & { demo: boolean })[] {
  if (entries.length === 0) return [];
  const seeded = seededEntryIds(workspaceId);
  return entries.map((e) => ({ ...e, demo: seeded.has(e.id) }));
}
