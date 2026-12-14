// The relay interviewer's brief, remembered from /connect (spark free-interview-link, WP1).
//
// /connect composes the interviewer's PRIVATE brief (the directed build, or the stored
// snapshot) and hands it to the serving adapter's connect(). The relay adapter cannot
// send it anywhere — the engine that uses it runs on later /turn requests — so it is
// remembered here, keyed by the session token, for the turns of that attempt.
//
// A CACHE, never the record: a server restart empties it and relay-engine.ts rebuilds the
// same brief from the DB (the session's stored agenda, kit pin and entry), so a turn is
// always computable without it. Bounded, on globalThis (one map across route bundles).

export type RelayBrief = {
  /** The private interviewer brief (never sent to the browser). */
  instructions: string;
  /** Whether the director's tools ride with it (an agenda AND a brief that describes them). */
  directed: boolean;
};

const MAX_ENTRIES = 64;
const G = globalThis as typeof globalThis & { __kpRelayBriefs?: Map<string, RelayBrief> };

function cache(): Map<string, RelayBrief> {
  if (!G.__kpRelayBriefs) G.__kpRelayBriefs = new Map();
  return G.__kpRelayBriefs;
}

export function rememberRelayBrief(sessionToken: string, brief: RelayBrief): void {
  const c = cache();
  c.delete(sessionToken);
  c.set(sessionToken, brief);
  while (c.size > MAX_ENTRIES) {
    const oldest = c.keys().next().value;
    if (oldest === undefined) break;
    c.delete(oldest);
  }
}

export function recallRelayBrief(sessionToken: string): RelayBrief | null {
  return cache().get(sessionToken) ?? null;
}

export function forgetRelayBrief(sessionToken: string): void {
  cache().delete(sessionToken);
}
