/*
 * The canvas palette: design tokens resolved to sRGB, read from the lens's own root so its local
 * role tokens (--sky-1, --b-wait, …) resolve with the app's. A token is painted on a 1×1 canvas and
 * read back, because that is what the winner did: every colour (color-mix, oklch, a var of a var)
 * lands as the same 8-bit sRGB the prototype painted, so the fidelity contract compares like with like.
 *
 * Re-read on a theme flip (the app's rail, not a lens control: decision I10), never during a frame.
 */
export type RGB = readonly [number, number, number];
export type Palette<K extends string> = { readonly [P in K]: RGB } & { readonly dark: boolean };

/** `--color-ink` → `ink`, `--k-quiet` → `k-quiet`, `--sky-1` → `sky-1`. */
export const tokenKey = (v: string): string => v.replace(/^--(color-)?/, "");

export function readPalette<K extends string>(root: HTMLElement, vars: readonly string[]): Palette<K> {
  const probe = document.createElement("i");
  probe.setAttribute("aria-hidden", "true");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  root.appendChild(probe);
  const t = document.createElement("canvas");
  t.width = t.height = 1;
  const tc = t.getContext("2d", { willReadFrequently: true });
  const out: Record<string, RGB | boolean> = {};
  for (const v of vars) {
    probe.style.color = "var(" + v + ")";
    if (!tc) { out[tokenKey(v)] = [128, 128, 128]; continue; }
    tc.clearRect(0, 0, 1, 1);
    tc.fillStyle = getComputedStyle(probe).color;
    tc.fillRect(0, 0, 1, 1);
    const d = tc.getImageData(0, 0, 1, 1).data;
    out[tokenKey(v)] = [d[0], d[1], d[2]];
  }
  probe.remove();
  out.dark = document.documentElement.dataset.theme === "dark";
  return out as Palette<K>;
}

/** `rgb(ink)` / `rgba(ink, .34)`, the strings the winner handed the canvas. */
export function paint<K extends string>(c: Palette<K>) {
  return (n: K, a?: number): string => {
    const v = c[n];
    return a == null ? "rgb(" + v.join(",") + ")" : "rgba(" + v.join(",") + "," + a + ")";
  };
}

/** The canvas face: the app's body face, named the way the winner named it. */
export const face = (weight: number, px: number): string => weight + " " + px + 'px Inter, ui-sans-serif, system-ui, "Segoe UI", sans-serif';
