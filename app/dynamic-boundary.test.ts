// Every `next/dynamic` call brings its own Suspense boundary.
//
// next/dynamic wraps the lazy component in <Suspense> only when it is given `loading` or
// `ssr: false` (next/dist/shared/lib/lazy-dynamic/loadable.js, `hasSuspenseBoundary`).
// Without one, a component that mounts after the first paint suspends the nearest boundary
// above it, and React hides everything in there until the chunk lands. In the shell that
// is the whole page. `loading: () => null` is enough.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.dirname(fileURLToPath(import.meta.url));

/** The page itself, rendered by the server: there is nothing around it to hide. */
const EXEMPT = new Set(["LazyFirstRunDataChoice"]);

/** Names of the `const X = dynamic(...)` declarations that pass neither option. */
function unbounded(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/const (\w+) = dynamic(?:<[^(]*>)?\(/g)) {
    const start = m.index + m[0].length;
    let end = start;
    for (let depth = 1; depth > 0 && end < src.length; end += 1) {
      if (src[end] === "(") depth += 1;
      else if (src[end] === ")") depth -= 1;
    }
    if (!/\bloading\b|\bssr:\s*false/.test(src.slice(start, end))) out.push(m[1]);
  }
  return out;
}

test("the probe tells a bounded dynamic() from an unbounded one", () => {
  assert.deepEqual(unbounded(`const A = dynamic(() => import("./A").then((m) => ({ default: m.A })));`), ["A"]);
  assert.deepEqual(unbounded(`const B = dynamic(() => import("./B"), { loading: () => null });`), []);
  assert.deepEqual(unbounded(`const C = dynamic(() => import("./C"), { ssr: false });`), []);
});

test("no dynamic() can suspend the surface around it", () => {
  let seen = 0;
  const bad: string[] = [];
  for (const file of readdirSync(APP, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || file.includes(".test.")) continue;
    const src = readFileSync(path.join(APP, file), "utf8");
    if (!src.includes("next/dynamic")) continue;
    seen += 1;
    for (const name of unbounded(src)) if (!EXEMPT.has(name)) bad.push(`${file.replaceAll("\\", "/")}: ${name}`);
  }
  assert.ok(seen > 20, `only ${seen} files use next/dynamic; the scan is not reading the app`);
  assert.deepEqual(bad, [], "pass `loading: () => null` (or a quiet placeholder) to these");
});
