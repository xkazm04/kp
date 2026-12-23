/*
 * The One lenses' recipes: every button class string the lenses use, spelled once. The classes
 * are the round-3 winner's own (its kit.css and the lens stylesheets, ported verbatim and held by
 * the fidelity contract), so a lens composes these names instead of re-typing class strings.
 */

/** The kit's buttons, as the winner wrote them (`.k-btn` in app/_components/kit/kit.css). */
export const K_BTN_AFFIRM = "k-btn k-btn--affirm";
export const K_BTN_SECONDARY = "k-btn k-btn--secondary";
export const K_BTN_DANGER = "k-btn k-btn--danger";
export const K_BTN_GHOST = "k-btn k-btn--ghost";
export const K_BTN_GHOST_SM = "k-btn k-btn--ghost k-btn--sm";
/** A square ghost button that carries one glyph ("?"); its name is its aria-label. */
export const K_BTN_GHOST_SM_IC = "k-btn k-btn--ghost k-btn--sm ic";
export const K_BTN_SECONDARY_SM = "k-btn k-btn--secondary k-btn--sm";
export const K_BTN_LINK = "k-btn--link k-btn";
export const K_CHIP = "k-chip";
export const K_BTN_TONE = { affirm: K_BTN_AFFIRM, secondary: K_BTN_SECONDARY, danger: K_BTN_DANGER } as const;

/** An inline link-button inside a sentence (a person's name, "Read as a list"). */
export const LINK_IN_TEXT = "lk";
/** A stage's name standing under its mountain. */
export const MASS_BTN = "mass";
/** An Abacus gate across the wires, and a wire's name at its left end. */
export const GATE_BTN = "gate";
export const ROLE_BTN = "role";
