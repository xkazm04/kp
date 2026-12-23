// The lens code stays small and plain (docs/design/one-interface.md, "Gates"): no file past
// 400 lines, no `any` or double cast, one keyboard listener for the page (keys.ts), and the lens
// stylesheets paint only with tokens and never below the 14px type floor. Comments are prose, so
// they are stripped before matching; each matcher is shown firing on a known-bad sample.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIRS = ["model", "scene", "panorama", "abacus", "acts", "frame"];
const MAX_LINES = 400;

function files(ext: RegExp): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[];
    try { names = readdirSync(d); } catch { return; /* a lens not ported yet has no folder */ }
    for (const n of names) { const p = path.join(d, n); if (statSync(p).isDirectory()) walk(p); else if (ext.test(n) && !/\.test\.tsx?$/.test(n)) out.push(p); }
  };
  DIRS.forEach((d) => walk(path.join(HERE, d)));
  if (ext.test("keys.ts")) out.push(path.join(HERE, "keys.ts"));
  return out;
}
const rel = (p: string) => path.relative(HERE, p).split(path.sep).join("/");
const stripTs = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const stripCss = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");

const RULES = {
  anyType: /(:\s*any\b|\bas\s+any\b|<any>)/,
  doubleCast: /\bas\s+unknown\s+as\b/,
  keydown: /addEventListener\(\s*["'`]keydown["'`]/,
  rawColour: /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/i,
  belowFloor: /font(-size)?\s*:[^;]*?\b(\d+(?:\.\d+)?)px/g,
};

function tsFindings(src: string, name: string): string[] {
  const s = stripTs(src), out: string[] = [];
  if (src.split("\n").length > MAX_LINES) out.push(`${name}: ${src.split("\n").length} lines > ${MAX_LINES}`);
  if (RULES.anyType.test(s)) out.push(`${name}: an \`any\``);
  if (RULES.doubleCast.test(s)) out.push(`${name}: \`as unknown as\``);
  if (name !== "keys.ts" && RULES.keydown.test(s)) out.push(`${name}: a keydown listener outside keys.ts`);
  return out;
}
function cssFindings(src: string, name: string): string[] {
  const s = stripCss(src), out: string[] = [];
  if (src.split("\n").length > MAX_LINES) out.push(`${name}: ${src.split("\n").length} lines > ${MAX_LINES}`);
  const colour = s.match(RULES.rawColour);
  if (colour) out.push(`${name}: a raw colour ${colour[0]}`);
  for (const m of s.matchAll(RULES.belowFloor)) if (parseFloat(m[2]) < 14) out.push(`${name}: type at ${m[2]}px, below the 14px floor`);
  return out;
}

test("the lens code is small, typed and keeps one keyboard listener", () => {
  const found = files(/\.tsx?$/).flatMap((f) => tsFindings(readFileSync(f, "utf8"), rel(f)));
  assert.deepEqual(found, []);
});

test("the lens stylesheets paint with tokens, at 14px or more", () => {
  const css = files(/\.css$/);
  assert.ok(css.length > 0, "the range's stylesheet is found");
  assert.deepEqual(css.flatMap((f) => cssFindings(readFileSync(f, "utf8"), rel(f))), []);
});

test("each rule fires on a known-bad sample, and not on prose", () => {
  assert.equal(tsFindings("const a: any = 1;", "x.ts").length, 1);
  assert.equal(tsFindings("const a = b as unknown as C;", "x.ts").length, 1);
  assert.equal(tsFindings("document.addEventListener('keydown', f);", "x.ts").length, 1);
  assert.equal(tsFindings("document.addEventListener('keydown', f);", "keys.ts").length, 0);
  assert.equal(tsFindings("// casting as unknown as T is banned, as is any\nconst ok = 1;", "x.ts").length, 0);
  assert.equal(tsFindings(Array(MAX_LINES + 2).join("\n"), "x.ts").length, 1);
  assert.equal(cssFindings(".a { color: #fff; }", "x.css").length, 1);
  assert.equal(cssFindings(".a { background: rgba(0, 0, 0, .2); }", "x.css").length, 1);
  assert.equal(cssFindings(".a { font-size: 13px; }", "x.css").length, 1);
  assert.equal(cssFindings(".a { font: 600 12px/1 var(--font-sans); }", "x.css").length, 1);
  assert.equal(cssFindings(".a { font-size: 14px; color: color-mix(in srgb, var(--color-ink) 40%, transparent); } /* #fff */", "x.css").length, 0);
});
