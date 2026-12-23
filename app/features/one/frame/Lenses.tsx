"use client";

/*
 * One page, two lenses (decision 1): the Panorama by default, the Abacus one press away (the top-bar
 * switch, or `1`/`2`), and the person in hand kept across the switch (I9). Both lenses read one
 * model, so an act in one is where the other finds the person.
 */
import { useState } from "react";
import type { ActDoors } from "../acts/truth.ts";
import type { Lens, OneHome } from "../keys.ts";
import type { OneModel } from "../model/model.ts";
import { AbacusLens } from "../abacus/AbacusLens";
import type { Abacus } from "../abacus/engine.ts";
import { PanoramaLens } from "../panorama/PanoramaLens";
import type { Panorama } from "../panorama/engine.ts";
import { LensSwitch } from "./LensSwitch";
import type { PersonReads } from "./reads.ts";

export type LensesProps = {
  model: OneModel;
  doors: ActDoors;
  reads: (changed: () => void) => PersonReads;
  first?: Lens;
  /** The page frame's way back to the workspace (`/one`); absent in the tab. */
  home?: OneHome;
  /** Test-only: each lens's engine as it comes and goes. */
  onPanorama?: (k: Panorama | null) => void;
  onAbacus?: (k: Abacus | null) => void;
};

export function Lenses({ model, doors, reads, first = "panorama", home, onPanorama, onAbacus }: LensesProps) {
  const [lens, setLens] = useState<Lens>(first);
  const [hand, setHand] = useState<string | null>(null);
  const sw = <LensSwitch lens={lens} onLens={setLens} />;
  const shared = { model, doors, reads, home, lensSwitch: sw, onLens: setLens, initialFocus: hand, onFocus: setHand };
  return lens === "panorama" ? <PanoramaLens {...shared} onEngine={onPanorama} /> : <AbacusLens {...shared} onEngine={onAbacus} />;
}
