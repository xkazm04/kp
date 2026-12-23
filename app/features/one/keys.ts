/*
 * The One page's keys: ONE registry and ONE document listener (decision 2). Each lens keeps its own
 * meanings for the arrows, Enter, the wheel and drag; `/`, `Esc`, `?`, `1` and `2` are shared. The
 * table below is what the keys card shows and what keys.test.ts checks for two bindings on one key.
 */
import { isAnyModalOpen } from "../../_components/useDialogA11y.ts";

export type Lens = "panorama" | "abacus";

/** A binding as the keys card says it: the keys pressed and what they do (a catalog key). */
export type Binding = { keys: readonly string[]; does: string; mode?: "shift" };

export const SHARED: readonly Binding[] = [
  { keys: ["/"], does: "find" },
  { keys: ["Escape"], does: "back" },
  { keys: ["?"], does: "keys" },
  { keys: ["1"], does: "lensPanorama" },
  { keys: ["2"], does: "lensAbacus" },
];

export const LENS_KEYS: Record<Lens, readonly Binding[]> = {
  panorama: [
    { keys: ["ArrowLeft", "ArrowRight"], does: "neighbours" },
    { keys: ["ArrowUp", "ArrowDown"], does: "walk" },
    { keys: ["ArrowLeft", "ArrowRight"], does: "selectSlope", mode: "shift" },
    { keys: ["+", "-"], does: "zoom" },
    { keys: ["0"], does: "whole" },
    { keys: ["Enter"], does: "closer" },
  ],
  abacus: [
    { keys: ["ArrowLeft", "ArrowRight"], does: "along" },
    { keys: ["ArrowUp", "ArrowDown"], does: "across" },
    { keys: ["PageUp", "PageDown"], does: "walkWire" },
    { keys: ["Enter"], does: "open" },
    { keys: [" "], does: "pick" },
  ],
};

/** Every key bound twice in one lens and one mode, shared keys included: must be empty. */
export function conflicts(shared: readonly Binding[] = SHARED, lenses: Record<Lens, readonly Binding[]> = LENS_KEYS): string[] {
  const out: string[] = [];
  (Object.keys(lenses) as Lens[]).forEach((lens) => {
    const seen = new Map<string, string>();
    for (const b of [...shared, ...lenses[lens]]) for (const key of b.keys) {
      const k = (b.mode ?? "") + ":" + key;
      const was = seen.get(k);
      if (was && was !== b.does) out.push(lens + " " + k + " = " + was + " and " + b.does);
      seen.set(k, b.does);
    }
  });
  return out;
}

export type KeyHandler = (ev: KeyboardEvent) => boolean;

/** Where the page frame leads back to: the brand is a link to `href`, and Ctrl/⌘ K runs `go`. */
export type OneHome = { href: string; go: () => void };

/**
 * Does this press belong to the lens? When focus is inside the lens root, or on something that
 * holds it (the body, the workspace's <main>, which a tab switch focuses, the tab panel): nothing
 * more specific has focus. Never under a dialog, and never once another surface has claimed it.
 * Mounted in the workspace, the lens shares the document with the tab chords, the "?" overlay,
 * the companion and the simulation dock: focus on any of those leaves the key to them.
 */
export function owns(ev: Pick<KeyboardEvent, "defaultPrevented" | "target">, root: Node | null): boolean {
  if (ev.defaultPrevented || !root || isAnyModalOpen()) return false;
  const t = ev.target as Node | null;
  if (t == null) return true;
  return root.contains(t) || (typeof t.contains === "function" && t.contains(root));
}

/** Focus is on the page around the lens (the body, <main>, the tab panel) and on nothing inside it
 *  more specific: a lens treats that like focus on its canvas. */
export const aroundLens = (t: Element | null, root: Element | null): boolean => !t || (root != null && t !== root && t.contains(root));

type Taker = { h: KeyHandler; root: () => Element | null };
let active: Taker | null = null;
let attached = false;
/* The CAPTURE phase, so the lens is asked before the workspace's document listeners; a key it takes
   is marked handled (preventDefault), and those listeners skip a handled key. */
const onKeyDown = (ev: KeyboardEvent) => { const a = active; if (a && owns(ev, a.root()) && a.h(ev)) ev.preventDefault(); };

/** The lens in front takes the keys pressed inside `root`; returns the release. One document listener for the whole page. */
export function takeKeys(h: KeyHandler, root: () => Element | null): () => void {
  const me: Taker = { h, root };
  active = me;
  if (!attached && typeof document !== "undefined") { document.addEventListener("keydown", onKeyDown, true); attached = true; }
  return () => {
    if (active === me) active = null;
    if (!active && attached) { document.removeEventListener("keydown", onKeyDown, true); attached = false; }
  };
}

/** Is the key event typed into a field (the ask box, a slider)? Then only Esc belongs to the page. */
export const inField = (t: EventTarget | null): boolean => t instanceof HTMLElement && t.matches("input, textarea, select");
