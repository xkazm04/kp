// One key, one meaning per lens (docs/design/one-interface.md, decision 2): each lens keeps
// its own arrows, Enter and drag; `/`, Esc, `?`, `1` and `2` are shared, and nothing is bound twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { conflicts, LENS_KEYS, owns, SHARED, type Binding } from "./keys.ts";

test("no key is bound twice in either lens, the shared keys included", () => {
  assert.deepEqual(conflicts(), []);
});

test("the check sees a double binding (a shared key reused, a lens key reused)", () => {
  const reuseShared: Binding[] = [...LENS_KEYS.panorama, { keys: ["/"], does: "zoomIn" }];
  assert.match(conflicts(SHARED, { panorama: reuseShared, abacus: LENS_KEYS.abacus }).join("\n"), /panorama :\/ = find and zoomIn/);
  const reuseLens: Binding[] = [...LENS_KEYS.abacus, { keys: ["Enter"], does: "pick" }];
  assert.match(conflicts(SHARED, { panorama: LENS_KEYS.panorama, abacus: reuseLens }).join("\n"), /abacus :Enter = open and pick/);
  // the same key in another mode (Shift) is a different binding, not a clash
  assert.deepEqual(conflicts(SHARED, { panorama: [{ keys: ["ArrowLeft"], does: "a" }, { keys: ["ArrowLeft"], does: "b", mode: "shift" }], abacus: [] }), []);
});

test("the shared keys are the ones the page promises", () => {
  assert.deepEqual(SHARED.flatMap((b) => b.keys), ["/", "Escape", "?", "1", "2"]);
});

test("in the workspace a key is the lens's while focus is inside it or on what holds it", () => {
  // a tiny tree: body > main > lens > canvas, and body > rail
  type N = { id: string; kids: N[]; contains: (n: unknown) => boolean };
  const node = (id: string, kids: N[] = []): N => { const n: N = { id, kids, contains: (o) => o === n || kids.some((k) => k.contains(o)) }; return n; };
  const canvas = node("canvas"), lens = node("lens", [canvas]), main = node("main", [lens]), rail = node("rail"), body = node("body", [main, rail]);
  const ev = (target: unknown, defaultPrevented = false) => ({ target: target as EventTarget, defaultPrevented });
  const root = lens as unknown as Node;
  assert.equal(owns(ev(canvas), root), true, "focus inside the lens");
  assert.equal(owns(ev(main), root), true, "a tab switch focuses <main>: nothing more specific has focus");
  assert.equal(owns(ev(body), root), true, "nothing focused: the bare page");
  assert.equal(owns(ev(rail), root), false, "the workspace rail, the companion, the dock: theirs");
  assert.equal(owns(ev(canvas, true), root), false, "a key another surface already took");
  assert.equal(owns(ev(canvas), null), false, "no lens mounted");
});
