// One authority per vocabulary: every closed id the lenses name has its words in the four catalogs,
// and only the lenses' subtree is left there (the sheets One and its core went with their code).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { LETTER_STATES, WITHHELD_REASONS } from "./model/parse.ts";
import { UNREAD_PARTS } from "./model/snapshot.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const one = (locale: string) => JSON.parse(readFileSync(path.join(ROOT, "messages", `${locale}.json`), "utf8")).one;
const LOCALES = ["en", "cs", "de", "fr"];

test("only the lens subtree remains in the catalogs", () => {
  for (const l of LOCALES) assert.deepEqual(Object.keys(one(l)), ["lens"], `${l} one.*`);
});

test("every letter state, withheld reason and unread part has its words in all four locales", () => {
  for (const l of LOCALES) {
    const { people, frame } = one(l).lens;
    for (const s of LETTER_STATES) assert.equal(typeof people.letter.state[s], "string", `${l} letter.state.${s}`);
    for (const r of WITHHELD_REASONS) assert.equal(typeof people.act.confirm.withheld[r], "string", `${l} withheld.${r}`);
    for (const p of UNREAD_PARTS) assert.equal(typeof frame.part[p], "string", `${l} part.${p}`);
  }
});

test("each send says all three truthful delivery claims, in all four locales", () => {
  for (const l of LOCALES) {
    const { done } = one(l).lens.people;
    for (const act of ["approve", "book", "link"]) for (const d of ["Sent", "Queued", "Failed"]) assert.equal(typeof done[act + d], "string", `${l} done.${act}${d}`);
  }
});
