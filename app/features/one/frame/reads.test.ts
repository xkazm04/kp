// What a person in hand is read (frame/reads.ts): a letter the bulk read does not list (it lists
// drafts only) is still found, and an analysis matched by name alone says so. Without the first, a
// letter approved and refused its send would be unreachable after a reload.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createOneModel } from "../model/model.ts";
import { sampleSnapshot } from "../model/sample.ts";
import { createAppReads } from "./reads.ts";

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });

function person(letterState: string, labelOnly = false) {
  const snap = sampleSnapshot(200), m = createOneModel(snap), e = m.entries[0];
  e.held = null; e.letter = null; e.gate = null;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    const body = u.includes("by-entry")
      ? { letter: { id: "L9", entryId: e.id, state: letterState, revision: 2, subject: "Hello", createdAt: snap.asOf }, preview: { subject: "Hello", body: "Dear…", recipient: "a@example.com" } }
      : u.includes("/timeline") ? { events: [], items: [{ kind: "analysis", slug: "s1", labelOnly }] }
      : { slug: "s1", analysis: { candidate: { rawText: "CV text" }, strengths: [], gaps: [] } };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { snap, m, e };
}
/** Open the person and wait until both their reads (the letter, the analysis and record) are in. */
async function read(p: ReturnType<typeof person>) {
  let left = 2;
  await new Promise<void>((ok) => { createAppReads(p.snap, p.m, () => { if (--left === 0) ok(); }).open(p.e.id); });
}

test("a letter approved but not sent is in hand, though the drafts read never listed it", async () => {
  for (const state of ["approved", "delivery_failed", "suppressed"]) {
    const p = person(state);
    await read(p);
    assert.equal(p.e.held?.state, state);
    assert.equal(p.e.letter?.body, "Dear…", "with the text a release would send");
  }
});

test("a letter that has left, or was discarded, is not held", async () => {
  for (const state of ["released", "discarded"]) {
    const p = person(state);
    await read(p);
    assert.equal(p.e.held, null, state);
  }
});

test("an analysis matched by name only carries that caution, and the CV text it read", async () => {
  for (const labelOnly of [true, false]) {
    const p = person("released", labelOnly);
    await read(p);
    const a = p.snap.analyses[p.e.id];
    assert.ok(a && a !== "unread");
    assert.equal(a.labelOnly, labelOnly);
    assert.equal(a.cvText, "CV text");
  }
});
